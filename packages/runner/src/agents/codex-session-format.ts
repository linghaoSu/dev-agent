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
