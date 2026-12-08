import type { AgentTranscriptItem } from "../agent-transcript.ts";
import { stripAnsi } from "../ansi.ts";
import { compactJsonPreview, isRecord, normalizedType, numberValue, splitCommandInput, stringValue } from "../transcript-format.ts";

type AssistantItem = Extract<AgentTranscriptItem, { kind: "assistant" }>;

type OpencodeTextItem = AssistantItem & {
  opencodeText: { sessionId: string; messageId: string };
};

export type UnmergedTranscriptItem = AgentTranscriptItem | OpencodeTextItem;

/** OpenCode `run --format json` emits one frame per completed text part. */
export function opencodeTextItem(event: Record<string, unknown>, timestamp: string): OpencodeTextItem | undefined {
  if (event.type !== "text" || !event.part || typeof event.part !== "object") return undefined;
  const { type, sessionID, messageID, text } = event.part as Record<string, unknown>;
  if (type !== "text" || typeof sessionID !== "string" || !sessionID || sessionID !== event.sessionID
    || typeof messageID !== "string" || !messageID || typeof text !== "string" || !text) return undefined;
  return { kind: "assistant", timestamp, message: text, opencodeText: { sessionId: sessionID, messageId: messageID } };
}

/**
 * OpenCode wraps tool calls, reasoning, and step boundaries in a `part`.
 * Step rows display the completion reason while the usage parser reads tokens.
 * A stable `callID` lets the shared lifecycle reducer merge running and completed rows.
 */
export function opencodePartItem(
  event: Record<string, unknown>,
  type: string | undefined,
  timestamp: string,
): AgentTranscriptItem | undefined {
  const part = isRecord(event.part) ? event.part : undefined;
  if (!part) {
    return undefined;
  }
  if (type === "step_start" || type === "step_finish") {
    return {
      kind: "event",
      label: type === "step_start" ? "step.start" : "step.finish",
      message: type === "step_start"
        ? "step.start"
        : `step.finish${stringValue(part.reason) ? ` · ${stringValue(part.reason)}` : ""}`,
      stream: "stdout",
      timestamp,
    };
  }
  if (type === "reasoning") {
    const text = stringValue(part.text)?.trim();
    return text ? { kind: "reasoning", text, timestamp } : undefined;
  }
  if (type === "tool_use" || normalizedType(part.type) === "tool") {
    const state = isRecord(part.state) ? part.state : {};
    const tool = stringValue(part.tool) ?? "tool_call";
    const id = stringValue(part.callID) ?? stringValue(part.callId) ?? stringValue(part.id);
    const status = stringValue(state.status);
    const error = stringValue(state.error);
    const time = isRecord(state.time) ? state.time : undefined;
    const start = time ? numberValue(time.start) : undefined;
    const end = time ? numberValue(time.end) : undefined;
    const decided = status === "completed" || status === "error";
    const { command, rest } = splitCommandInput(tool, state.input);
    return {
      kind: "tool",
      // opencode sets `state.title` to the whole invocation for shell calls;
      // once the command is lifted out it is rendered as its own block, so the
      // header keeps the tool name instead of wrapping the command twice.
      title: command ? tool : stringValue(state.title) ?? tool,
      tool,
      provider: undefined,
      input: compactJsonPreview(rest),
      ...(command ? { command } : {}),
      output: stripAnsi(error || (stringValue(state.output) ?? "")),
      status: status === "error" || error ? "failed" : status === "completed" ? "succeeded" : status ? "running" : "unknown",
      timestamp,
      durationMs: start !== undefined && end !== undefined ? end - start : undefined,
      ...(id ? { id, lifecycle: decided ? "completed" as const : "started" as const } : {}),
    };
  }
  return undefined;
}

/** Keep a complete reply at the latest part's position, including any interleaved tool or log rows. */
export function mergeOpencodeTextParts(items: UnmergedTranscriptItem[]): AgentTranscriptItem[] {
  if (!items.some((item) => "opencodeText" in item)) return items;
  const merged: Array<AgentTranscriptItem | undefined> = [];
  let previous: { identity: OpencodeTextItem["opencodeText"]; index: number; item: AssistantItem } | undefined;
  for (const item of items) {
    if (!("opencodeText" in item)) {
      if (item.kind === "assistant" || item.kind === "user") previous = undefined;
      merged.push(item);
      continue;
    }
    const { opencodeText: identity, ...reply } = item;
    if (previous && previous.identity.sessionId === identity.sessionId && previous.identity.messageId === identity.messageId) {
      reply.message = previous.item.message + reply.message;
      merged[previous.index] = undefined;
    }
    previous = { identity, index: merged.length, item: reply };
    merged.push(reply);
  }
  return merged.filter((item): item is AgentTranscriptItem => item !== undefined);
}
