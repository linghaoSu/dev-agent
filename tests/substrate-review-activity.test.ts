import { describe, expect, it } from "vitest";
import { activityLogs, reviewActivity } from "../apps/server/src/runtime/substrate/review-activity.ts";
import { substrateReviewResult } from "../apps/server/src/runtime/substrate/review-receipt.ts";
import { substrateReviewLog } from "../apps/server/src/runtime/substrate/review-dispatch.ts";
import { parseAgentTranscript, parseAgentTokenUsage, finalAssistantMessage } from "../packages/shared/src/agent-transcript.ts";

describe("ordinary review activity", () => {
  const step = { tool: "cat", file: "package.json", status: "completed", exitCode: 0, durationMs: 12 };
  const usage = { input_tokens: 22, cached_input_tokens: 2, output_tokens: 4 };
  const result = { targetSha: "a".repeat(40), status: "completed", review: { comments: [], changeSummary: "Final" } };
  it("keeps existing replies and usage in the normal transcript without raw command output", () => {
    expect(substrateReviewResult.parse(result)).toEqual(result);
    const activity = reviewActivity.parse({ steps: [step], usage, truncated: true });
    expect(substrateReviewResult.safeParse({ ...result, activity }).success).toBe(true);
    const logs = [...activityLogs("t", activity),
      { stream: "stdout", message: substrateReviewLog(result.review, "t") }]
      .map((log, index) => ({ ...log, id: String(index), taskId: "t", stream: log.stream as "stdout" | "system",
        timestamp: "2026-12-13T00:00:00.000Z" }));
    const transcript = parseAgentTranscript(logs);
    expect(transcript.filter(entry => entry.kind === "command")).toMatchObject([
      { command: "cat package.json", exitCode: 0, durationMs: 12, status: "succeeded" },
    ]);
    expect(transcript.some(entry => entry.kind === "event" && entry.label !== "system")).toBe(false);
    expect(finalAssistantMessage(transcript)).toBe(JSON.stringify(result.review));
    expect(parseAgentTokenUsage(logs).total).toMatchObject({ totalTokens: 26, cachedInputTokens: 2 });
  });
  it("rejects free text, extra fields, impossible status, invalid usage and oversized traces", () => {
    for (const bad of [{ tool: "echo SECRET" }, { file: "../.env" }, { output: "SECRET" },
      { reasoning: "private" }, { status: "failed" }, { exitCode: -1 }, { durationMs: -1 }]) {
      expect(reviewActivity.safeParse({ steps: [{ ...step, ...bad }] }).success).toBe(false);
    }
    expect(reviewActivity.safeParse({ steps: [], usage: { ...usage, cached_input_tokens: 23 } }).success).toBe(false);
    expect(reviewActivity.safeParse({ steps: Array(81).fill(step) }).success).toBe(false);
    expect(reviewActivity.safeParse({ steps: [] }).success).toBe(false);
  });

  it("allows activity on non-review results and renders agent messages safely", () => {
    const activity = reviewActivity.parse({
      steps: [{ tool: "agent", status: "completed", command: "已完成修改" }],
      usage,
    });
    expect(substrateReviewResult.safeParse({ targetSha: "a".repeat(40), status: "planned", markdown: "Plan", activity }).success).toBe(true);
    expect(substrateReviewResult.safeParse({ targetSha: "a".repeat(40), status: "answered", markdown: "Answer", activity }).success).toBe(true);
    const logs = activityLogs("t", activity);
    const agentRow = logs.find(row => row.stream === "stdout" && row.message.includes("agent_message"));
    expect(agentRow?.message).not.toContain("已完成修改");
    expect(agentRow?.operatorMessage).toContain("已完成修改");
  });
});
