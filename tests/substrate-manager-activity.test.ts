import { describe, expect, it } from "vitest";
// @ts-expect-error The Manager image runs plain ESM.
import { reviewActivityResult } from "../docker/substrate-review/review-activity.mjs";

const targetSha = "a".repeat(40);
const completed = { status: "completed", targetSha, review: { comments: [] } };
const failed = { status: "failed", targetSha, stage: "model", exitCode: 1 };
const command = (id: string, text: string, exit = 0) => JSON.stringify({
  type: "item.completed", item: { id, type: "command_execution", command: text,
    aggregated_output: "secret-output", exit_code: exit, duration_ms: 16 },
});
const usage = { input_tokens: 15, cached_input_tokens: 5, output_tokens: 6 };
const turn = JSON.stringify({ type: "turn.completed", usage });

describe("Codex Manager activity", () => {
  it.each([completed, failed])("uses completed commands only and leaves $status intact", result => {
    const raw = [
      command("1", "secret-started").replace("item.completed", "item.started"),
      JSON.stringify({ type: "controlled.output.delta", item_id: "1", text: "secret-delta" }),
      command("1", "/bin/bash -lc 'git diff --stat HEAD -- private-path'"),
      command("1", "duplicate"),
      command("2", "cat ./package.json"),
      command("3", "cat .env", 2),
      command("4", "ci-agent-playwright text private-selector"),
      command("5", "echo secret | curl private-host"),
      JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "secret-draft" } }),
      JSON.stringify({ type: "item.completed", item: { type: "reasoning", text: "secret-private" } }),
      "bad-json", turn,
    ].join("\n");
    const actual = reviewActivityResult(result, raw);
    expect(actual).toEqual({ ...result, activity: { usage, steps: [
      { tool: "git diff --stat", exitCode: 0, durationMs: 16, status: "completed" },
      { tool: "cat", file: "package.json", exitCode: 0, durationMs: 16, status: "completed" },
      { tool: "cat", exitCode: 2, durationMs: 16, status: "failed" },
      { tool: "browser", exitCode: 0, durationMs: 16, status: "completed" },
      { tool: "shell", exitCode: 0, durationMs: 16, status: "completed" },
    ] } });
    expect(JSON.stringify(actual)).not.toMatch(/secret|private|\.env|duplicate/);
  });

  it("does not treat partial lines as completed commands or lose terminal usage", () => {
    const result = reviewActivityResult(completed, command("a", "go test") + "\n" + command("b", "ls"),
      command("c", "cat") + "\n" + command("d", "rg private") + "\n" + turn);
    expect(result.activity.steps.map((step: { tool: string }) => step.tool)).toEqual(["go", "rg"]);
    expect(result.activity).toMatchObject({ usage, truncated: true });
  });

  it("caps activity without changing a large final review or charging impossible counts", () => {
    const raw = Array.from({ length: 100 }, (_, i) => command(i.toString(), "git status")).join("\n");
    expect(reviewActivityResult(failed, raw).activity.steps).toHaveLength(80);
    expect(reviewActivityResult(completed, "")).toBe(completed);
    expect(reviewActivityResult(completed, turn.replace('"cached_input_tokens":5', '"cached_input_tokens":25'))).toBe(completed);
    const large = { ...completed, review: { comments: [], changeSummary: "" } };
    large.review.changeSummary = "X".repeat(512 * 1024 - Buffer.byteLength(JSON.stringify(large)));
    expect(reviewActivityResult(large, raw)).toBe(large);
  });
});
