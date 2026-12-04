import { describe, expect, it } from "vitest";

import { API_LOG_OUTPUT_FIELD_LIMIT, logsForOperatorApi } from "../apps/server/src/http/operator-api.ts";
import { createTaskRedactor } from "../packages/shared/src/index.ts";
import type { AgentLog } from "../packages/shared/src/index.ts";

let ordinal = 0;

function log(stream: AgentLog["stream"], message: string): AgentLog {
  ordinal += 1;
  return {
    id: `log-${ordinal}`,
    taskId: "task-1",
    stream,
    message,
    timestamp: new Date(ordinal * 1000).toISOString(),
  };
}

function messages(logs: AgentLog[]): string[] {
  return logsForOperatorApi(logs).map((entry) => entry.message);
}

/**
 * Baseline for the un-redacted behaviour. The redactor parameter is optional
 * precisely so existing callers keep today's output byte for byte; these cases
 * are what "byte for byte" means.
 */
describe("logsForOperatorApi without a redactor", () => {
  it("passes non-stdout rows through the plain compactor", () => {
    expect(messages([log("system", "Starting issue with codex"), log("stderr", "warn: slow")])).toEqual([
      "Starting issue with codex",
      "warn: slow",
    ]);
  });

  it("reassembles a JSON frame split across two stdout rows onto the first row", () => {
    const frame = JSON.stringify({ type: "item.completed", text: "hello world" });
    const split = Math.floor(frame.length / 2);
    const out = logsForOperatorApi([
      log("stdout", frame.slice(0, split)),
      log("stdout", `${frame.slice(split)}\n`),
    ]);
    expect(out[0]!.message).toContain("hello world");
    expect(out[1]!.message).toBe("");
  });

  it("keeps a stderr row from flushing a frame buffered on stdout", () => {
    const frame = JSON.stringify({ type: "item.completed", text: "spanning" });
    const split = Math.floor(frame.length / 2);
    const out = logsForOperatorApi([
      log("stdout", frame.slice(0, split)),
      log("stderr", "unrelated"),
      log("stdout", `${frame.slice(split)}\n`),
    ]);
    expect(out[0]!.message).toContain("spanning");
    expect(out[1]!.message).toBe("unrelated");
  });

  it("emits a frame that never terminated rather than dropping it", () => {
    const out = logsForOperatorApi([log("stdout", '{"type":"item.started"')]);
    expect(out[0]!.message).toContain("item.started");
  });

  it("returns an empty list unchanged", () => {
    expect(logsForOperatorApi([])).toEqual([]);
  });
});

describe("logsForOperatorApi with a redactor", () => {
  const TOKEN = "glpat-AbCdEf1234567890xyz";

  it("redacts known secret values out of the response", () => {
    const redactor = createTaskRedactor({ secrets: [TOKEN], patterns: false });
    const out = logsForOperatorApi([log("stderr", `clone failed for ${TOKEN}`)], redactor);
    expect(out[0]!.message).toBe("clone failed for [REDACTED]");
  });

  it("is byte-for-byte identical to the no-redactor call when nothing matches", () => {
    const rows = [log("system", "Starting issue with codex"), log("stdout", '{"type":"x"}\n')];
    const redactor = createTaskRedactor({ secrets: [TOKEN], patterns: true });
    expect(logsForOperatorApi(rows, redactor)).toEqual(logsForOperatorApi(rows));
  });

  /**
   * The reason redaction runs after frame reassembly: a token split across two
   * stdout chunks matches neither half, so redacting per-row would let it out.
   */
  it("catches a token split across two stdout chunks", () => {
    const frame = JSON.stringify({ type: "item.completed", text: `token ${TOKEN} end` });
    const split = frame.indexOf(TOKEN) + 8;
    const redactor = createTaskRedactor({ secrets: [TOKEN], patterns: false });
    const out = logsForOperatorApi(
      [log("stdout", frame.slice(0, split)), log("stdout", `${frame.slice(split)}\n`)],
      redactor,
    );
    expect(out.map((entry) => entry.message).join("")).not.toContain(TOKEN);
  });

  it("applies the pattern fallback to values no caller could have listed", () => {
    const jwt = `eyJhbGciOiJIUzI1NiJ9.${"a".repeat(30)}.${"b".repeat(30)}`;
    const out = logsForOperatorApi([log("stderr", `auth: ${jwt}`)], createTaskRedactor({ secrets: [] }));
    expect(out[0]!.message).toBe("auth: [REDACTED]");
  });

  /**
   * The other ordering constraint. `compactCodexOutputFields` caps an output
   * field at `API_LOG_OUTPUT_FIELD_LIMIT`; a token straddling that boundary is
   * already halved by the time a value redactor sees it, so redacting after
   * compaction leaves a readable prefix — and the pattern fallback cannot save
   * it either, since the surviving half is below the length every pattern
   * demands.
   */
  it("redacts a token that straddles the output-field truncation boundary", () => {
    const BOUNDARY_TOKEN = `glpat-${"Z".repeat(40)}`;
    const filler = "x".repeat(API_LOG_OUTPUT_FIELD_LIMIT - 20);
    const frame = JSON.stringify({ type: "item.completed", output: `${filler}${BOUNDARY_TOKEN} tail` });
    const out = logsForOperatorApi(
      [log("stdout", `${frame}\n`)],
      createTaskRedactor({ secrets: [BOUNDARY_TOKEN], patterns: false }),
    );
    const body = out.map((entry) => entry.message).join("");
    expect(body).not.toContain(BOUNDARY_TOKEN.slice(0, 12));
  });

  /**
   * A sanity guard, NOT a performance target: it exists to fail loudly if a
   * pattern ever acquires catastrophic backtracking. Do not tune the threshold
   * to track machine speed — if this trips, fix the regex.
   */
  it("stays far below a sanity ceiling on 10k rows", () => {
    const rows = Array.from({ length: 10_000 }, (_, index) => log("stderr", `line ${index} of runner output`));
    const started = Date.now();
    logsForOperatorApi(rows, createTaskRedactor({ secrets: [TOKEN] }));
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
