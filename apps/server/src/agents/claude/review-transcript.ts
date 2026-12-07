import type { AgentTranscriptItem } from "@ci-agent/shared";

/** Retain the review reply that preceded a scheduled Claude command. */
export function claudeReviewMessages(
  transcript: readonly AgentTranscriptItem[],
  hasCandidate: (message: string) => boolean,
): { message: string | undefined; precedingResult: string | undefined } {
  let message: string | undefined;
  let beforeWakeup: string | undefined;
  let precedingResult: string | undefined;
  for (const item of transcript) {
    if (item.kind === "assistant") {
      message = item.message;
      precedingResult = beforeWakeup;
      continue;
    }
    const command = claudeCommandStart(item);
    if (command?.wakeup_source === "loop_wakeup") {
      if (beforeWakeup === undefined || (message !== undefined && hasCandidate(message))) {
        beforeWakeup = message;
      }
    } else if (command) {
      beforeWakeup = undefined;
    }
  }
  return { message, precedingResult };
}

function claudeCommandStart(item: AgentTranscriptItem): { wakeup_source?: string } | undefined {
  if (item.kind !== "raw" || item.reason !== "unknown_event" || !item.message.includes("command_lifecycle")) return;
  // Unknown event frames reached this point only after the transcript parsed their JSON.
  const event = JSON.parse(item.message) as { type?: string; state?: string; wakeup_source?: string } | null;
  if (event?.type === "command_lifecycle" && event.state === "started") return event;
}
