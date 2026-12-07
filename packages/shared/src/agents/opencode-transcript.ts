import type { AgentTranscriptItem } from "../agent-transcript.ts";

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

/** Keep a complete reply at the latest part's position, including any interleaved tool or log rows. */
export function mergeOpencodeTextParts(items: UnmergedTranscriptItem[]): AgentTranscriptItem[] {
  if (!items.some((item) => "opencodeText" in item)) return items;
  const merged: Array<AgentTranscriptItem | undefined> = [];
  let previous: { identity: OpencodeTextItem["opencodeText"]; index: number; item: AssistantItem } | undefined;
  for (const item of items) {
    if (!("opencodeText" in item)) {
      if (item.kind === "assistant" || item.kind === "user" || item.kind === "terminal") previous = undefined;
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
