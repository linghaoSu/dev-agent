#!/usr/bin/env node
// Synthetic model client. Both runtimes receive their endpoint and authorization from the Worker.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { text } from "node:stream/consumers";
import { discoverReview, poll, request } from "./actor-io.mjs";
import { deliverManagerResult } from "./manager-result.mjs";

if (process.argv.includes("--version")) {
  console.log("codex-cli fixture");
  process.exit(0);
}
const native = process.argv[4] === "substrate";
const option = key => process.argv.find(arg => arg.startsWith(key + "="))?.slice(key.length + 1);
const url = native ? process.argv[2] : option("model_providers.ci_agent_chatgpt_oauth.base_url") + "/responses";
const model = native ? process.argv[3] : option("model");
const bearer = native ? "egress-placeholder" : process.env.CODEX_API_KEY;
const origin = new URL(url).origin;
assert.equal(model, "gpt-5.4");
assert.ok(bearer);

let cwd = process.cwd(), finish;
if (native) {
  setInterval(() => {}, 60_000);
  const signal = AbortSignal.timeout(150_000);
  const input = await discoverReview(origin, signal);
  const path = origin + "/internal/substrate/runs/" + input.runId;
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  assert.equal(await poll(() => request(path + "/manager-key", {
    signal, method: "PUT", codeOnly: true, pending: [404],
    body: { publicKey: publicKey.export({ format: "jwk" }).x },
  }), signal), 204);
  cwd = await mkdtemp("/tmp/review-");
  execFileSync("git", ["clone", "-q", "-b", "feature", "/fixture/review.bundle", cwd]);
  finish = review => deliverManagerResult(path, privateKey, input, { status: "completed", targetSha: input.targetSha, review }, signal);
} else {
  assert.ok(process.argv.includes("exec") && (await text(process.stdin)).trim());
  finish = (review, usage) => {
    console.log(JSON.stringify({ type: "thread.started", thread_id: "synthetic-thread" }));
    console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify(review) } }));
    console.log(JSON.stringify({ type: "turn.completed", thread_id: "synthetic-thread", usage }));
  };
}
const sha = ref => execFileSync("git", ["-c", "safe.directory=" + cwd, "rev-parse", ref], { cwd, encoding: "utf8" }).trim();
const identity = { headSha: sha("HEAD"), baseSha: sha("HEAD^"), pid: process.pid };
async function post(target, body) {
  const response = await fetch(target, { method: "POST", redirect: "error",
    headers: { "content-type": "application/json", authorization: "Bearer " + bearer }, body: JSON.stringify(body) });
  assert.equal(response.status, 200);
  return response;
}
const send = () => post(url, { model, input: "fixture", stream: true, store: false });
const events = body => body.split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)));
const reader = (await send()).body.getReader();
let body = "";
while (true) {
  const { done, value } = await reader.read();
  if (done) break;
  body += Buffer.from(value).toString();
  if (body.includes("partial-answer") && body.endsWith("\n\n")) {
    // Even a revoked gateway stream cannot end this process. Only runtime cancellation can.
    setInterval(() => {}, 60_000);
    const frames = events(body).filter(e => e.type === "response.in_progress");
    await post(origin + "/fixture/seen", { ...identity, outputs: frames.map(e => e.response.usage?.output_tokens ?? null) });
    await new Promise(() => {});
  }
}
const failed = events(body);
assert.deepEqual(failed.map(e => e.type), ["response.failed", "response.failed"]);
assert.equal(failed[0].response.id, failed[1].response.id);
const success = events(await (await send()).text()).at(-1);
assert.equal(success.type, "response.completed");
assert.notEqual(success.response.id, failed[0].response.id);
const missing = events(await (await send()).text()).at(-1);
assert.equal(missing.response.usage, null);
await post(origin + "/fixture/seen", { ...identity, retried: true, outputs: [...failed, success, missing].map(e => e.response.usage?.output_tokens ?? null) });
await finish(JSON.parse(success.response.output[0].content[0].text), success.response.usage);
