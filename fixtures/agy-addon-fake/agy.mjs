#!/usr/local/bin/node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
const tokenDir = join(process.env.HOME, ".gemini", "antigravity-cli");
const unifiedPath = join(tokenDir, "antigravity-oauth-token-unified");
const marker = unifiedPath + "-session";
const tokenPath = existsSync(marker) ? unifiedPath : join(tokenDir, "antigravity-oauth-token");
const token = { access_token: "synthetic-access", refresh_token: "synthetic-refresh", token_type: "Bearer" };
if (!process.env.GEMINI_API_KEY) {
  assert.equal(process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, "1");
  assert.equal(process.env.GOOGLE_GEMINI_BASE_URL, undefined);
  assert.equal(process.env.GOOGLE_API_KEY, undefined);
  assert.equal(process.env.AGY_ADC_AUTH, undefined);
}
if (args[0] === "login") {
  assert.equal(process.cwd(), process.env.HOME);
  assert.equal(process.env.GEMINI_API_KEY, undefined);
  if (args[1] === "--no-browser") {
    const input = createInterface({ input: process.stdin, terminal: false });
    const answers = input[Symbol.asyncIterator]();
    console.log("Open https://accounts.example.test/authorize");
    process.stdout.write("Paste the code ");
    if ((await answers.next()).value !== "synthetic-code") process.exit(1);
    if (process.stdin.isTTY) {
      process.stdout.write("\nEnter plan number (1-1, or q to cancel): ");
      if ((await answers.next()).value !== "1") process.exit(1);
    }
    input.close();
    mkdirSync(tokenDir, { recursive: true });
    writeFileSync(unifiedPath, JSON.stringify({ auth_method: "consumer", token, unified: true }));
    writeFileSync(marker, "");
    writeFileSync(join(tokenDir, "settings.json"), "synthetic preferences");
    process.exit(0);
  }
  assert.deepEqual(args, ["login", "--status"]);
  const saved = JSON.parse(readFileSync(tokenPath, "utf8"));
  if (saved.unified) assert.equal(statSync(marker).size, 0);
  // A CLI refresh must only affect the temporary copy.
  writeFileSync(tokenPath, "{}");
  console.log("Synthetic status", saved.token.access_token);
  process.exit(saved.token.refresh_token === token.refresh_token ? 0 : 1);
}
if (!process.env.GEMINI_API_KEY) {
  assert.equal(statSync(tokenPath).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(tokenPath, "utf8")).token, token);
}
const input = readFileSync(0, "utf8");
const planning = args[args.indexOf("--mode") + 1] === "plan";
if (planning) {
  assert.equal(args.filter(value => value === "--mode").length, 1);
  assert(!args.includes("--disable-slash-commands"));
  assert(!args.includes("accept-edits"));
  assert(!args.includes("agy-default"));
  const index = Number(process.env.GIT_CONFIG_COUNT) - 1;
  assert.equal(process.env["GIT_CONFIG_KEY_" + index], "safe.directory");
  assert.equal(process.env["GIT_CONFIG_VALUE_" + index], process.cwd());
  if (existsSync(".git")) {
    if (process.env.CI_AGENT_AGY_OAUTH === "1") assert.equal(process.getuid(), 1000);
    assert.match(execFileSync("git", ["rev-parse", "--verify", "HEAD"], { encoding: "utf8" }).trim(), /^[a-f0-9]{40}$/);
  } else {
    // Unit fixtures supply the existing hook configuration and no checkout.
    assert.equal(index, 1);
    assert.equal(process.env.GIT_CONFIG_KEY_0, "core.hooksPath");
    assert.equal(process.env.GIT_CONFIG_VALUE_0, ".git/ci-agent-hooks");
  }
  // One process per isolated home and one input frame per planning process.
  writeFileSync(join(process.env.HOME, ".fixture-plan-started"), "", { flag: "wx" });
  assert.equal(input.trim().split("\n").length, 1);
} else {
  if (args.includes("--input-format")) assert(args.includes("--disable-slash-commands"));
  writeFileSync("invocation.json", JSON.stringify({ args, input, env: process.env }));
}
if (!args.includes("--input-format")) {
  console.log("Interactive session");
} else {
  assert.equal(readFileSync("sum.js", "utf8"), "export const sum = (a, b) => a - b;");
  const { message: { content } } = JSON.parse(input);
  const key = process.env.GEMINI_API_KEY ?? token.refresh_token;
  console.error("Simulated diagnostic", key);
  console.log(JSON.stringify({ event: "init" }));
  console.log(JSON.stringify({ event: "step_update", step_update: { text_delta: key } }));
  const answer = { comments: [{ path: "sum.js", line: 1, title: "Sum subtracts" }] };
  const result = { status: "SUCCESS", response: JSON.stringify(answer) };
  if (planning) {
    const plan = "# Sum plan\n\nInspect sum.js, add the two arguments and run the arithmetic tests.";
    result.response = content === "JSON plan" ? JSON.stringify({ plan }) : plan;
    if (content === "JSON plan") result.usage = {
      input_tokens: 228, cache_read_tokens: 24, output_tokens: 58, thinking_tokens: 16, total_tokens: 286,
    };
  }
  if (content === "canceled") result.status = "CANCELED";
  if (content === "empty") result.response = " ";
  if (content === "leak") result.response = key;
  if (content === "oversize") result.response = "x".repeat(1024 * 1024 + 1);
  if (content === "error") result.error = key;
  if (content === "nonzero") process.exitCode = 1;
  if (content === "rejected") {
    console.error(JSON.stringify({ error: "invalid_grant", error_description: key }));
    process.exitCode = 1;
  }
  if (content === "upstream") result.error = { status: "UNAVAILABLE", message: key };
  const frame = JSON.stringify({ event: "result", result });
  if (content === "duplicate") console.log(frame);
  console.log(content === "malformed" ? "{" : frame);
}
