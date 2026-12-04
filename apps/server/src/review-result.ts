/**
 * A review task's result read back from its logs (consolidation-plan-2026-11 1.2 M8d-4: was modules/review-view/run.ts).
 * The incremental re-review reads the previous review's findings here; the review view reads them for its findings and
 * their lineage. Same extraction and order as the GitLab writeback (reporter.ts).
 */
import {
  finalAssistantMessage,
  parseAgentTranscript,
  parseReviewPayload,
  reviewPayloadTextOf,
  type AgentLog,
} from "@ci-agent/shared";

import { extractReviewCommentsWithDiagnostics, type ReviewComment } from "./reporter.ts";

/** The review's parsed findings (same extraction and order as the GitLab writeback) and its change summary. */
export function reviewResultOfLogs(
  logs: Array<Pick<AgentLog, "message" | "stream" | "timestamp">>,
): { findings: ReviewComment[]; changeSummary?: string } {
  const transcript = parseAgentTranscript(logs);
  const findings = extractReviewCommentsWithDiagnostics(transcript, true).comments;
  const finalMessage = finalAssistantMessage(transcript);
  const payloadText = finalMessage ? reviewPayloadTextOf(finalMessage) : undefined;
  const changeSummary = payloadText ? parseReviewPayload(payloadText)?.changeSummary : undefined;
  return { findings, ...(changeSummary ? { changeSummary } : {}) };
}
