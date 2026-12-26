import { describe, expect, it } from "vitest";

import { extractRunnerFailureHint } from "../apps/server/src/runner-failure-hint.ts";

/**
 * The four shapes seen on the test deployment when a model id was wrong. Each
 * one is the ONLY line that explains the exit code — everything around it is
 * ordinary progress output.
 */
describe("extractRunnerFailureHint", () => {
  it("limits review hints to confirmed model errors and never returns the provider message", () => {
    const hint = (line: string) => extractRunnerFailureHint([line], { reviewView: true });
    const denied = "You do not have access to the model [private-model]. private-account";
    for (const line of [denied, JSON.stringify({ type: "error", message: denied }),
      JSON.stringify({ type: "result", is_error: true, result: denied })]) {
      expect(hint(line)).toContain("无权使用");
      expect(hint(line)).not.toContain("private-");
    }
    expect(hint("API Error: model 'private-model' does not exist")).toContain("模型不可用");
    expect(hint("API Error: 504 private-account")).toBeUndefined();
    expect(hint(JSON.stringify({ type: "item.completed", item: { aggregated_output: denied } }))).toBeUndefined();
  });

  it("takes the message out of a Claude Code error result frame", () => {
    expect(extractRunnerFailureHint([
      "{\"type\":\"system\",\"subtype\":\"init\"}",
      "{\"type\":\"result\",\"subtype\":\"error_during_execution\",\"is_error\":true,\"result\":\"The requested model is not available for integrator \\\"vscode-chat\\\".\"}",
    ])).toBe("The requested model is not available for integrator \"vscode-chat\".");
    // A successful result frame is not a failure hint.
    expect(extractRunnerFailureHint(["{\"type\":\"result\",\"is_error\":false,\"result\":\"done\"}"]))
      .toBeUndefined();
  });

  it("takes a Claude assistant turn that carries an API Error, in JSON or plain text", () => {
    expect(extractRunnerFailureHint([
      "{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"API Error: 400 model not available\"}]}}",
    ])).toBe("API Error: 400 model not available");
    expect(extractRunnerFailureHint(["API Error: 401 unauthorized"])).toBe("API Error: 401 unauthorized");
    // An ordinary assistant turn must not be mistaken for a failure.
    expect(extractRunnerFailureHint([
      "{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"Reading the file\"}]}}",
    ])).toBeUndefined();
  });

  it("takes opencode's error frame message", () => {
    expect(extractRunnerFailureHint([
      "{\"type\":\"error\",\"error\":{\"name\":\"UnknownError\",\"data\":{\"message\":\"Unexpected server error\"}}}",
    ])).toBe("Unexpected server error");
    // Without a data message the error name is still better than nothing.
    expect(extractRunnerFailureHint(["{\"type\":\"error\",\"error\":{\"name\":\"UnknownError\"}}"]))
      .toBe("UnknownError");
  });

  it("takes a codex plain-text model complaint but ignores unrelated noise", () => {
    expect(extractRunnerFailureHint(["stream error: model gpt-9 does not exist"]))
      .toBe("stream error: model gpt-9 does not exist");
    expect(extractRunnerFailureHint(["ERROR: model 'x' is unsupported"]))
      .toBe("ERROR: model 'x' is unsupported");
    // "not found" about anything other than a model is somebody else's problem.
    expect(extractRunnerFailureHint(["fatal: pathspec 'src/app.ts' not found"])).toBeUndefined();
  });

  it("returns nothing for ordinary output and prefers the LAST match", () => {
    expect(extractRunnerFailureHint([])).toBeUndefined();
    expect(extractRunnerFailureHint(["installing deps", "{not json", "  ", "done"])).toBeUndefined();
    // The failure that killed the run is at the tail, after any earlier retry.
    expect(extractRunnerFailureHint([
      "API Error: 429 rate limited",
      "retrying",
      "API Error: 400 model not available",
    ])).toBe("API Error: 400 model not available");
  });

  it("scans inside a multi-frame stream chunk", () => {
    // The runner emits raw stdout chunks, not lines: a real failure arrives
    // with several frames glued together by newlines.
    expect(extractRunnerFailureHint([
      '{"type":"system","subtype":"init"}\n{"type":"result","is_error":true,"result":"API Error: 400 model not available"}\n',
    ])).toBe("API Error: 400 model not available");
    expect(extractRunnerFailureHint([
      'thinking...\n{"type":"error","error":{"data":{"message":"Unexpected server error"}}}\n',
    ])).toBe("Unexpected server error");
  });

  it("truncates a hint that is really a log dump", () => {
    const hint = extractRunnerFailureHint([
      JSON.stringify({ type: "result", is_error: true, result: `API Error: ${"x".repeat(900)}` }),
    ]);
    // Bounded because this string ends up in errorMessage and a GitLab note.
    expect(hint).toHaveLength(501);
    expect(hint?.endsWith("…")).toBe(true);
  });
});

describe("extractRunnerFailureHint redaction order", () => {
  it("redacts before truncating so a token cut by the cap cannot leak its prefix", () => {
    const token = "glpat-" + "s".repeat(40);
    // Position the token so it straddles the 500-character boundary.
    const text = `API Error: ${"x".repeat(480)}${token} tail`;
    const hint = extractRunnerFailureHint(
      [JSON.stringify({ type: "result", is_error: true, result: text })],
      { redact: (value) => value.replaceAll(token, "[REDACTED]") },
    );
    // Truncate-then-redact would leave "glpat-ssss…" here; redact-then-truncate
    // leaves at most a clipped "[REDACTED" marker.
    expect(hint).not.toContain("glpat-");
    expect(hint).toContain("[REDACTED");
    expect(hint?.length).toBeLessThanOrEqual(501);
  });
});
