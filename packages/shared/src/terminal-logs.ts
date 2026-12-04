import { splitStdout, type AgentLogLike } from "./agent-transcript.ts";

export interface TerminalLogGroup<T extends AgentLogLike> {
  log: T;
  /** Original ordered PTY chunks, without inserted line breaks or ANSI stripping. */
  terminalChunks?: string[];
}

// Colour alone is ordinary command output. Cursor movement, erasing and TUI
// modes require a terminal; stripping these joins unrelated screen positions.
const REDRAW = /(?:\u001b\[|\u009b)(?:[0-9;]*[ABCDEFGHJKLMPSTXdfsu]|\?(?:2026|1049|25)[hl])/;

/**
 * Display-only grouping. The database/API and server report parsers keep their
 * original rows. Pipes are separate, and JSON frames never enter a PTY group.
 * Detection spans chunk boundaries: even ESC and '[' may arrive separately.
 */
export function groupTerminalLogs<T extends AgentLogLike>(logs: readonly T[]): TerminalLogGroup<T>[] {
  const groups: TerminalLogGroup<T>[] = [];
  let run: T[] = [];
  const pendingJson: Partial<Record<"stdout" | "stderr", string>> = {};
  const flush = () => {
    if (run.length === 0) return;
    const chunks = run.map((log) => log.message);
    if (REDRAW.test(chunks.join(""))) {
      groups.push({ log: { ...run[0]!, timestamp: run.at(-1)!.timestamp }, terminalChunks: chunks });
    } else {
      groups.push(...run.map((log) => ({ log })));
    }
    run = [];
  };

  for (const log of logs) {
    if (log.stream !== "stdout" && log.stream !== "stderr") {
      flush();
      groups.push({ log });
      continue;
    }
    // Keep complete and split NDJSON on the normal frame-reassembly path.
    // JSON strings encode ESC as \\u001b; that is data, not a PTY command.
    // A continuation need not start with '{'. Keep it out of a later PTY run,
    // using the same frame boundary rule as the transcript parser.
    const trimmed = log.message.trimStart();
    const pending = pendingJson[log.stream];
    let json = pending !== undefined || trimmed.startsWith("{");
    if (trimmed.startsWith("[")) {
      try { json = Array.isArray(JSON.parse(trimmed)); } catch { /* A split CSI can start with '['. */ }
    }
    if (json) {
      pendingJson[log.stream] = splitStdout(`${pending ?? ""}${log.message}`, log.timestamp).pending?.message;
      flush();
      groups.push({ log });
      continue;
    }
    if (run[0]?.stream !== log.stream) flush();
    run.push(log);
  }
  flush();
  return groups;
}
