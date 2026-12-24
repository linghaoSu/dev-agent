import { readFileSync } from "node:fs";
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

it("binds the running command to one completion, preserves line breaks and excludes unrelated frames", () => {
  const started = command("one", "pnpm -C /workspace/订单 test --filter payments").replace("item.completed", "item.started");
  const output = "line 1\n  line 2\nAuthorization: Bearer api-private-value\nQA=sensitive-fixture\n" +
    "-----BEGIN PRIVATE KEY-----\nprivate-blob\n-----END PRIVATE KEY-----\n" + "x".repeat(9000);
  const done = JSON.parse(command("one", "pnpm", 1));
  done.item.aggregated_output = output;
  const part = reviewActivityResult(completed, started, undefined, ["sensitive-fixture"]);
  expect(part.activity.steps).toEqual([{ tool: "pnpm", status: "running", command: "pnpm -C /workspace/订单 test --filter payments" }]);
  const result = reviewActivityResult(completed, [started, started, JSON.stringify(done), command("one", "duplicate"),
    '{"type":"item.completed","item":{"type":"reasoning","text":"private-reasoning"}}', turn].join("\n"),
    undefined, ["sensitive-fixture"]);
  expect(result.activity.steps).toHaveLength(1);
  expect(result.activity.steps[0]).toMatchObject({ command: part.activity.steps[0].command, exitCode: 1,
    output: expect.stringContaining("line 1\n  line 2\n"), truncated: true, status: "failed" });
  expect(JSON.stringify(result)).not.toMatch(/api-private|sensitive-fixture|private-blob|private-reasoning|duplicate/);
  expect(result.activity.usage).toEqual(usage);
});

it("does not attach orphaned output to a missing or blank command", () => {
  for (const cmd of [undefined, "", "   "]) {
    const raw = JSON.parse(command("one", "cat"));
    raw.item.command = cmd;
    const result = reviewActivityResult(completed, JSON.stringify(raw), undefined, []);
    expect(result.activity.steps).toEqual([{ tool: "shell", exitCode: 0, status: "completed", durationMs: 16 }]);
  }
});

it("preserves ordinary paths and short environment values while hiding credential values", () => {
  const text = "/bin/bash -lc 'test -x node_modules/.bin/rsbuild; echo true 4173'";
  const raw = JSON.parse(command("one", text));
  raw.item.aggregated_output = "preview http://127.0.0.1:4173/ ready true credential=private-test-token";
  const result = reviewActivityResult(completed, JSON.stringify(raw), undefined,
    ["/", "true", "4173", "private-test-token"]);
  expect(result.activity.steps[0]).toMatchObject({ command: text,
    output: "preview http://127.0.0.1:4173/ ready true credential=[REDACTED]" });
});

it("captures Codex agent messages and Claude stream-json tool calls in clean live mode", () => {
  const codexMsg = JSON.stringify({
    type: "item.completed",
    item: { id: "msg-1", type: "agent_message", text: "已定位问题，token=private-secret-value" },
  });
  const codexResult = reviewActivityResult(completed, [codexMsg, turn].join("\n"), undefined, ["private-secret-value"]);
  expect(codexResult.activity.steps).toEqual([
    { tool: "agent", status: "completed", command: "已定位问题，token=[REDACTED]" },
  ]);

  const claudeLines = [
    JSON.stringify({
      type: "assistant",
      message: {
        id: "m1",
        content: [
          { type: "text", text: "开始排查问题" },
          { type: "tool_use", id: "tu-1", name: "Bash", input: { command: "pnpm test" } },
          { type: "tool_use", id: "tu-2", name: "Read", input: { file_path: "src/app.ts" } },
        ],
      },
    }),
    JSON.stringify({
      type: "user",
      message: {
        content: [
          { type: "tool_result", tool_use_id: "tu-1", content: "ok", is_error: false },
          { type: "tool_result", tool_use_id: "tu-2", content: "file content", is_error: false },
        ],
      },
    }),
    JSON.stringify({
      type: "result",
      usage: { input_tokens: 10, cache_read_input_tokens: 200, cache_creation_input_tokens: 50, output_tokens: 30 },
    }),
  ].join("\n");
  const claudeResult = reviewActivityResult(completed, claudeLines, undefined, []);
  expect(claudeResult.activity.steps).toEqual([
    { tool: "agent", status: "completed", command: "开始排查问题" },
    { tool: "pnpm", status: "completed", command: "pnpm test", output: "ok" },
    { tool: "read", status: "completed", command: "Read src/app.ts", output: "file content" },
  ]);
  expect(claudeResult.activity.usage).toEqual({ input_tokens: 260, cached_input_tokens: 200, output_tokens: 30 });
});

describe("Manager live activity packaging and wiring contract", () => {
  it("bundles review-activity.mjs in both review-manager and rebase-manager images", () => {
    const reviewDockerfile = readFileSync("docker/substrate-review-manager.Dockerfile", "utf8");
    const rebaseDockerfile = readFileSync("docker/substrate-rebase-manager.Dockerfile", "utf8");
    expect(reviewDockerfile).toContain("docker/substrate-review/review-activity.mjs");
    expect(rebaseDockerfile).toContain("docker/substrate-review/review-activity.mjs");
  });

  it("wires live activity reporting into every runReview call site in manager.mjs", () => {
    const source = readFileSync("docker/substrate-review/manager.mjs", "utf8");
    const marker = "await runReview(";
    const calls: string[] = [];
    let pos = 0;
    while ((pos = source.indexOf(marker, pos)) !== -1) {
      let depth = 1;
      let i = pos + marker.length;
      while (i < source.length && depth > 0) {
        if (source[i] === "(") depth++;
        else if (source[i] === ")") depth--;
        i++;
      }
      expect(depth).toBe(0);
      calls.push(source.slice(pos + marker.length, i - 1));
      pos = i;
    }
    expect(calls.length).toBeGreaterThanOrEqual(3);
    for (const args of calls) {
      expect(args).toContain("createActivityStarter(");
    }
  });
});
