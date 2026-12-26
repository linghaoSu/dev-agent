import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const settings = JSON.parse(readFileSync(process.env.HOME + "/.gemini/antigravity-cli/settings.json", "utf8"));
const input = readFileSync(0, "utf8");
writeFileSync("invocation.json", JSON.stringify({ args, settings, input, env: process.env }));
if (!args.includes("--input-format")) {
  console.log("Interactive session");
} else {
  assert.equal(readFileSync("sum.js", "utf8"), "export const sum = (a, b) => a - b;");
  const { message: { content } } = JSON.parse(input);
  const key = process.env.GEMINI_API_KEY;
  console.error("Simulated diagnostic", key);
  console.log(JSON.stringify({ event: "init" }));
  console.log(JSON.stringify({ event: "step_update", step_update: { text_delta: key } }));
  const answer = { comments: [{ path: "sum.js", line: 1, title: "Sum subtracts" }] };
  const result = { status: "SUCCESS", response: JSON.stringify(answer) };
  if (content === "canceled") result.status = "CANCELED";
  if (content === "empty") result.response = " ";
  if (content === "leak") result.response = key;
  if (content === "oversize") result.response = "x".repeat(1024 * 1024 + 1);
  if (content === "error") result.error = key;
  if (content === "nonzero") process.exitCode = 1;
  const frame = JSON.stringify({ event: "result", result });
  if (content === "duplicate") console.log(frame);
  console.log(content === "malformed" ? "{" : frame);
}
