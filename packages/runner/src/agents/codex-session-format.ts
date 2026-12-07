/** A Codex conversation rollout is a relative JSONL path under its sessions directory. */
export function isCodexSessionRolloutPath(filename: unknown): filename is string {
  if (typeof filename !== "string" || !filename.startsWith(".codex/sessions/") ||
      !filename.endsWith(".jsonl") || filename.includes("\\") || filename.includes("\0")) return false;
  const parts = filename.split("/");
  return parts.length <= 11 && parts.every(part => part && part !== "." && part !== "..");
}

/** Decode the rollout's records. The caller supplies the byte budget and verifies the session's owner. */
export function parseCodexSessionRollout(content: Buffer): Array<Record<string, any>> | undefined {
  const text = content.toString("utf8");
  if (!Buffer.from(text).equals(content)) return undefined;
  try {
    const records: unknown[] = text.split("\n").filter(line => line.trim()).map(line => JSON.parse(line));
    return records.every((record): record is Record<string, any> =>
      !!record && typeof record === "object" && !Array.isArray(record)) ? records : undefined;
  } catch {
    return undefined;
  }
}

/** Identify the main conversation in a rollout already associated with a source execution. */
export function classifyCodexSessionRollout(content: Buffer, expected: { workspace: string; sessionId: string; nativeAppServerSession?: boolean }):
  | { kind: "invalid" | "secondary" }
  | { kind: "main"; records: NonNullable<ReturnType<typeof parseCodexSessionRollout>>; timestamp: number } {
  const records = parseCodexSessionRollout(content);
  const meta = records?.[0];
  if (!records || meta?.type !== "session_meta" || meta.payload?.cwd !== expected.workspace ||
      meta.payload?.id !== expected.sessionId || typeof expected.sessionId !== "string" ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(expected.sessionId)) return { kind: "invalid" };
  // Subagent conversations can share the workspace of the main conversation.
  if (!["exec", "cli"].includes(meta.payload.source) &&
      !(expected.nativeAppServerSession && meta.payload.source === "vscode")) return { kind: "secondary" };
  const timestamp = Date.parse(meta.timestamp);
  return Number.isFinite(timestamp) ? { kind: "main", records, timestamp } : { kind: "invalid" };
}

/** Rewrite a validated, freshly redacted rollout for its destination session. */
export function rebindCodexSessionRollout(records: Array<Record<string, any>>, options: {
  sourceWorkspace: string;
  workspace: string;
  binding: { sessionId: string; [name: string]: unknown };
  promoteToInteractive?: boolean;
}): Buffer {
  const meta = records[0]!.payload;
  meta.id = options.binding.sessionId;
  meta.cwd = options.workspace;
  if (options.promoteToInteractive) {
    meta.source = "cli";
    meta.originator = "codex-tui";
  }
  delete meta.ci_agent;
  meta.ciAgent = options.binding;
  for (const record of records) {
    if (record.type === "turn_context" && record.payload?.cwd === options.sourceWorkspace) {
      record.payload.cwd = options.workspace;
    }
  }
  return Buffer.from(records.map(record => JSON.stringify(record)).join("\n") + "\n");
}
