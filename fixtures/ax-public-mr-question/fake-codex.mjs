#!/usr/bin/env node
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";

if (process.argv.includes("--version")) {
  console.log("codex-cli 0.174.0");
  process.exit(0);
}
assert(process.argv.includes("--ephemeral") && process.argv.includes("read-only"));
assert.equal(process.env.GITLAB_TOKEN, undefined);
assert.equal(process.env.GL_TOKEN, undefined);
assert.deepEqual(readdirSync(process.cwd()), []);
let input = "";
for await (const chunk of process.stdin) input += chunk;
if (input.includes("private-selection-question")) {
  assert(input.includes("src/previous.ts") && input.includes("privateOld"));
  assert(!input.includes("privateNew") && !input.includes("published-finding-marker") && !input.includes("private-only-marker"));
  console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "The selected old-side symbol is privateOld." } }));
  process.exit(0);
}
const noFindings = input.includes("diff-only-marker");
assert.equal(input.includes("published-finding-marker"), !noFindings);
assert(!input.includes("zero-review-summary-marker"));
assert(input.includes("current-diff-marker"));
assert(!input.includes("private-only-marker"));
assert(!input.includes("other-reviewer-marker"));
let answer = noFindings ? "Answer from current-diff-marker alone."
  : "Answer from published-finding-marker and current-diff-marker. Reference: first-public-answer-731.";
if (input.includes("followup-reference-question")) {
  const previous = /^Previous published question and answer: (.+)$/m.exec(input);
  assert(previous, "The follow-up did not receive the earlier published turn");
  const { answer: previousAnswer } = JSON.parse(previous[1]);
  assert(!input.split("\n").find(line => line.startsWith("Question:"))?.includes("first-public-answer-731"));
  const reference = /Reference: (first-public-answer-[0-9]+)\./.exec(previousAnswer);
  assert(reference, "The prior answer reference is missing");
  answer = `Previous reference: ${reference[1]}.`;
}
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: answer } }));
