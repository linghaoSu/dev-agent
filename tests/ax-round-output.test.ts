// !662 review: the bounded collection of an AX round's output for its parser (apps/server/src/runtime/ax/execution/round-output.ts).
import { describe, expect, it } from "vitest";

import { AX_ROUND_OUTPUT_MAX_BYTES, AxRoundOutput } from "../apps/server/src/runtime/ax/execution/round-output.ts";

const ANSWER = `${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "final answer" } })}\n`;

describe("AxRoundOutput", () => {
  it("keeps both streams in arrival order while within bounds", () => {
    const output = new AxRoundOutput();
    output.push("stdout", "a\n");
    output.push("stderr", "warn\n");
    output.push("stdout", ANSWER);
    expect(output.entries().map((entry) => [entry.stream, entry.message])).toEqual([["stdout", "a\n"], ["stderr", "warn\n"], ["stdout", ANSWER]]);
    expect(output.droppedNotice()).toBeUndefined();
  });

  it("keeps the stdout answer however much stderr follows it: each stream has its own bound", () => {
    const output = new AxRoundOutput();
    output.push("stdout", ANSWER);
    for (let i = 0; i < 8; i += 1) output.push("stderr", `${"e".repeat(1024 * 1024)}\n`);
    expect(output.entries().filter((entry) => entry.stream === "stdout").map((entry) => entry.message)).toEqual([ANSWER]);
    const stderrBytes = output.entries().filter((entry) => entry.stream === "stderr").reduce((total, entry) => total + Buffer.byteLength(entry.message), 0);
    expect(stderrBytes).toBeLessThanOrEqual(AX_ROUND_OUTPUT_MAX_BYTES.stderr);
    // Cutting stderr is not worth a log line: the parser never reads it.
    expect(output.droppedNotice()).toBeUndefined();
  });

  it("keeps the latest stdout within its bound, the final answer included, and says it was cut", () => {
    const output = new AxRoundOutput();
    const big = `${"x".repeat(AX_ROUND_OUTPUT_MAX_BYTES.stdout / 2)}\n`;
    for (const chunk of [`first ${big}`, `second ${big}`, `third ${big}`, ANSWER]) output.push("stdout", chunk);
    const kept = output.entries().map((entry) => entry.message);
    expect(kept.some((message) => message.startsWith("first "))).toBe(false);
    expect(kept.at(-1)).toBe(ANSWER);
    expect(kept.reduce((total, message) => total + Buffer.byteLength(message), 0)).toBeLessThanOrEqual(AX_ROUND_OUTPUT_MAX_BYTES.stdout);
    expect(output.droppedNotice()).toContain("AX round output exceeded 16 MiB on stdout");
  });
});
