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

import { claudeFailureHint } from "@ci-agent/runner/src/agents/claude.ts";
import { codexModelFailureHint } from "@ci-agent/runner/src/agents/codex.ts";
import { opencodeFailureHint } from "@ci-agent/runner/src/agents/opencode.ts";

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
  return claudeFailureHint(record) ?? opencodeFailureHint(record);
}

function hintFromPlainLine(line: string): string | undefined {
  if (line.startsWith("API Error:")) {
    return line;
  }
  return codexModelFailureHint(line);
}

function truncate(text: string): string {
  return text.length > MAX_HINT_LENGTH ? `${text.slice(0, MAX_HINT_LENGTH)}…` : text;
}
