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
