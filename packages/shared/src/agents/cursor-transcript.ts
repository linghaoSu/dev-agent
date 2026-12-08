import type { AgentTranscriptItem } from "../agent-transcript.ts";
import { stripAnsi } from "../ansi.ts";
import { compactJsonPreview, isRecord, recordValue, splitCommandInput, stringValue } from "../transcript-format.ts";

/** Cursor Agent `--output-format stream-json` tool lifecycle frames. */
export function cursorToolCallItem(
  event: Record<string, unknown>,
  type: string | undefined,
  timestamp: string,
): AgentTranscriptItem | undefined {
  if (type !== "tool_call") return undefined;
  const toolCall = recordValue(event.tool_call) ?? recordValue(event.toolCall);
  if (!toolCall) return undefined;
  const union = recordValue(toolCall.tool);
  const direct = Object.entries(toolCall).find(([, value]) => isRecord(value));
  const rawName = stringValue(union?.case) ?? direct?.[0] ?? "tool_call";
  const payload = recordValue(union?.value) ?? (direct && isRecord(direct[1]) ? direct[1] : toolCall);
  const tool = rawName === "shellToolCall"
    ? "Bash"
    : rawName.replace(/ToolCall$/, "").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/^./, (char) => char.toUpperCase());
  const args = payload ? payload.args : undefined;
  const result = payload ? payload.result : undefined;
  const resultRecord = recordValue(result);
  const nativeResult = resultRecord
    ? Object.entries(resultRecord).find(([key]) => ["success", "approved", "failure", "rejected"].includes(key))
    : undefined;
  const resultCase = stringValue(resultRecord?.case) ?? nativeResult?.[0];
  const resultValue = resultRecord?.value ?? nativeResult?.[1] ?? result;
  const completed = stringValue(event.subtype) === "completed";
  const failed = completed && Boolean(resultCase && resultCase !== "success" && resultCase !== "approved");
  const id = stringValue(event.call_id) ?? stringValue(event.callId);
  const { command, rest } = splitCommandInput(tool, args);
  return {
    kind: "tool",
    title: tool,
    tool,
    provider: undefined,
    input: compactJsonPreview(rest),
    ...(command ? { command } : {}),
    output: completed ? stripAnsi(compactJsonPreview(resultValue) ?? "") : "",
    status: completed ? failed ? "failed" : "succeeded" : "running",
    timestamp,
    durationMs: undefined,
    ...(id ? {
      id,
      lifecycle: completed ? "completed" as const : "started" as const,
    } : {}),
  };
}

/** Cursor marks a terminal result that aggregates assistant fragments with a request id. */
export function isCursorAggregateResult(event: Record<string, unknown>): boolean {
  return Boolean(stringValue(event.request_id));
}
