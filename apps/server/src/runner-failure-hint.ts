/**
 * Turns a failed runner's own output into one operator-readable sentence.
 *
 * A non-zero exit alone ("Runner exited with code 1") is useless when the cause
 * is a rejected model id: the real message — Copilot's catalog 400, opencode's
 * UnknownError — is buried in stdout that the status note never carries. This
 * extracts JUST the upstream complaint so it can ride along on `errorMessage`.
 *
 * Deliberately narrow: it matches shapes the CLIs actually emit, and returns
 * `undefined` rather than guessing. The result is agent output — the caller
 * must keep redacting it like any other runner text.
 */

/** Beyond this, a "hint" stops being a hint and starts being a log dump. */
const MAX_HINT_LENGTH = 500;

export function extractRunnerFailureHint(
  lines: string[],
  options: {
    /**
     * Applied to the matched text BEFORE the length cap. The cap can split a
     * token across the boundary, and a whole-value redactor downstream would
     * then miss the surviving prefix.
     */
    redact?: (text: string) => string;
  } = {},
): string | undefined {
  // Callers may hand us raw stream chunks rather than lines; split first so a
  // multi-frame chunk still matches. Newest first: the failure that killed the
  // run is at the tail.
  const flattened = lines.flatMap((entry) => entry.split(/\r?\n/));
  for (const line of flattened.reverse()) {
    const hint = hintFromLine(line);
    if (hint) return truncate(options.redact ? options.redact(hint) : hint);
  }
  return undefined;
}

function hintFromLine(raw: string): string | undefined {
  const line = raw.trim();
  if (!line) return undefined;
  return hintFromJsonLine(line) ?? hintFromPlainLine(line);
}

function hintFromJsonLine(line: string): string | undefined {
  if (!line.startsWith("{")) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object") return undefined;
  const record = parsed as Record<string, unknown>;

  // Claude Code stream-json result frame.
  if (record.type === "result" && record.is_error === true && typeof record.result === "string" && record.result.trim()) {
    return record.result.trim();
  }
  // Claude Code assistant turn that carries an "API Error: …" body.
  const assistantText = claudeAssistantText(record);
  if (assistantText?.startsWith("API Error:")) {
    return assistantText;
  }
  // opencode error frame: {"type":"error","error":{"data":{"message":"…"}}}
  if (record.type === "error") {
    const error = record.error;
    if (error && typeof error === "object") {
      const data = (error as Record<string, unknown>).data;
      const message = data && typeof data === "object" ? (data as Record<string, unknown>).message : undefined;
      if (typeof message === "string" && message.trim()) return message.trim();
      const name = (error as Record<string, unknown>).name;
      if (typeof name === "string" && name.trim()) return name.trim();
    }
  }
  return undefined;
}

function claudeAssistantText(record: Record<string, unknown>): string | undefined {
  if (record.type !== "assistant") return undefined;
  const message = record.message;
  const content = message && typeof message === "object" ? (message as Record<string, unknown>).content : undefined;
  if (!Array.isArray(content)) return undefined;
  for (const block of content) {
    if (block && typeof block === "object" && (block as Record<string, unknown>).type === "text") {
      const text = (block as Record<string, unknown>).text;
      if (typeof text === "string" && text.trim()) return text.trim();
    }
  }
  return undefined;
}

function hintFromPlainLine(line: string): string | undefined {
  if (line.startsWith("API Error:")) {
    return line;
  }
  // Codex prints a plain-text upstream rejection; only model complaints are
  // specific enough to be worth surfacing as the task's failure reason.
  const lower = line.toLowerCase();
  if (
    lower.includes("model")
    && (lower.includes("not found") || lower.includes("unsupported") || lower.includes("does not exist"))
  ) {
    return line;
  }
  return undefined;
}

function truncate(text: string): string {
  return text.length > MAX_HINT_LENGTH ? `${text.slice(0, MAX_HINT_LENGTH)}…` : text;
}
