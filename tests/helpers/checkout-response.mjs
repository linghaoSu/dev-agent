// Only the intake transport is simulated. The bytes are the signed-Actor
// request's real server response. The checkout image runs without a network.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";

const input = JSON.parse(readFileSync("/fixture.json", "utf8"));
const session = process.env.CI_AGENT_SESSION_ORIGIN;
const origin = session ?? process.env.CI_AGENT_REVIEW_ORIGIN;
const calls = [];
globalThis.fetch = async (url, options) => {
  assert.equal(options.redirect, "error");
  assert.equal(options.headers.authorization, "Bearer substrate-egress-placeholder");
  calls.push(url);
  if (url === origin + (session ? "/internal/substrate/session/checkout" : "/internal/substrate/run/input")) return Response.json(input);
  assert.equal(url, origin + (session ? "/internal/substrate/session/checkout.pack"
    : "/internal/substrate/runs/" + input.runId + "/checkout.pack"));
  const digest = process.env.EXPECT_LARGE_DIGEST;
  assert.equal(options.headers["x-checkout-budget"], digest ? "large" : undefined);
  const pack = readFileSync("/fixture.pack");
  return new Response(pack, { headers: { ...(digest && { "x-checkout-sha256": digest }), "content-type": "application/octet-stream", "content-length": String(pack.length) } });
};
process.once("beforeExit", () => {
  assert.equal(calls.length, 2);
  const receipt = JSON.parse(readFileSync("/run/ci-agent-checkout/checkout.json", "utf8"));
  assert.equal(receipt.state, "ready");
  assert.equal(receipt.runId, input.runId);
  assert.equal(receipt.checkoutPack, process.env.EXPECT_LARGE_DIGEST ? 2 : 1);
  assert.equal(statSync("/workspace").uid, 1000);
  const git = (...args) => execFileSync("git", args, { cwd: "/workspace", uid: 1000, gid: 1000, encoding: "utf8" }).trim();
  assert.equal(git("rev-parse", "HEAD"), input.targetSha);
  assert.equal(git("rev-parse", "refs/remotes/origin/main"), input.baseSha);
  assert.equal(git("remote"), "");
  if (session) {
    assert.equal(readFileSync("/workspace/reviewed.txt", "utf8"), "private session fixture");
  }
  console.log("Verified bounded checkout " + input.targetSha + (session ? " (Session)" : ""));
});
