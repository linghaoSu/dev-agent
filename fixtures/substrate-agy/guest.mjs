// This Actor has no outbound network. Relay the adapter's one HTTPS request
// through the disposable cluster's mTLS router to the server fixture.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createTLS } from "node:https";
import { googleFixture, plan } from "./google.mjs";
import { withReviewActivity } from "./review-activity.mjs";

process.chdir("/workspace");
const uid = readFileSync("/run/ci-agent-identity/actor-uid", "utf8").trim();
const sha = execFileSync("git", ["-c", "safe.directory=/workspace", "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const root = "/run/ci-agent-trust";
const hosts = ["oauth2.googleapis.com", "www.googleapis.com", "daily-cloudcode-pa.googleapis.com"];
mkdirSync(root, { recursive: true });
execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
  "-subj", "/CN=fixture", "-addext", "subjectAltName=IP:127.0.0.1," + hosts.map(host => "DNS:" + host).join(","),
  "-keyout", root + "/fixture.key", "-out", root + "/roots.pem"], { stdio: "ignore" });
chmodSync(root, 0o755);
chmodSync(root + "/roots.pem", 0o644);
let state = "ready", pending, answer, usage, stage, managerKey, failure;
const tls = { cert: readFileSync(root + "/roots.pem"), key: readFileSync(root + "/fixture.key") };
const gateway = createTLS(tls, (req, res) => {
  if (state !== "running" || req.method !== "GET" || req.url !== "/internal/substrate/claude/agy/auth" ||
      req.headers.authorization !== "Bearer substrate-egress-placeholder") return res.writeHead(403).end();
  pending = res;
  state = "claim";
});
await once(gateway.listen(8443, "127.0.0.1"), "listening");

// Relay the production Manager's key and signed failure to the host intake. Its
// real Runner, output volume and addon all stay inside this isolated Actor.
async function failedPlan(input, google) {
  google.state.rejectRefresh = true;
  mkdirSync("/run/ci-agent-checkout", { recursive: true });
  mkdirSync("/run/ci-agent-manager", { recursive: true });
  writeFileSync("/run/ci-agent-checkout/checkout.json", JSON.stringify({ ...input, state: "ready" }));
  const origin = "https://review.example.test";
  process.env.CI_AGENT_REVIEW_ORIGIN = origin;
  const runPath = origin + "/internal/substrate/runs/" + input.runId;
  const network = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (url.startsWith("http://127.0.0.1:8091/")) return network(url, init);
    if (url === origin + "/internal/substrate/run/input") return Response.json(input);
    if (url === runPath + "/manager-key") managerKey = JSON.parse(init.body).publicKey;
    else if (url === runPath + "/result") {
      const result = JSON.parse(init.body);
      assert.equal(result.status, "failed");
      assert.ok(/^agy-[a-z-]+$/.test(result.stage));
      assert.deepEqual(result, { status: "failed", stage: result.stage, exitCode: 1, targetSha: sha });
      failure = { payload: init.body, signature: init.headers["x-dev-agent-manager-signature"] };
    } else if (url !== runPath + "/activity") throw new Error("Unexpected fixture route");
    return new Response(null, { status: 204 });
  };
  const runner = spawn("/usr/local/bin/ci-agent-runner", ["claude-review"], {
    stdio: "inherit", env: { PATH: process.env.PATH, CI_AGENT_CLAUDE_GATEWAY_ORIGIN: "https://127.0.0.1:8443",
      CI_AGENT_CLAUDE_MODEL: "agy-default", CI_AGENT_AGY_OAUTH: "1", DEV_AGENT_AGY_ISSUE_PLAN: "1" },
  });
  try {
    await import("./manager.mjs");
    stage = "signed failure";
    assert.ok(failure && google.state.denied > 0 && state === "delivered");
    assert.equal(existsSync("/run/ci-agent-output/answer/final.txt"), false);
    assert.equal(readdirSync("/tmp").some(name => name.startsWith("dev-agent-agy-")), false);
    state = "completed";
  } finally {
    runner.kill("SIGTERM");
    globalThis.fetch = network;
  }
}

async function run(input) {
  stage = "loopback DNS";
  appendFileSync("/etc/hosts", "\n127.0.0.1 " + hosts.join(" ") + "\n");
  stage = "Google HTTPS";
  const google = googleFixture(tls);
  await once(google.server.listen(443, "127.0.0.1"), "listening");
  stage = "supervisor";
  if (input.runId) return failedPlan(input, google);
  process.argv[2] = sha;
  process.argv[3] = "substrate-issue-plan";
  await import("./verify-substrate.mjs");
  assert.equal(state, "delivered");
  stage = "read_file";
  assert.equal(google.state.reads, 1);
  assert.equal(google.state.claims, 0);
  stage = "read-only checkout";
  // Probe permissions under the same uid/gid as the planning CLI.
  execFileSync(process.execPath, ["-e", `
    const fs = require("node:fs");
    const assert = require("node:assert/strict");
    for (const path of ["sum.js", ".git", "."]) {
      fs.accessSync(path, fs.constants.R_OK);
      assert.throws(() => fs.accessSync(path, fs.constants.W_OK), { code: "EACCES" });
    }
  `], { uid: 1000, gid: 1000 });
  assert.equal(execFileSync("git", ["-c", "safe.directory=/workspace", "status", "--porcelain"],
    { uid: 1000, gid: 1000, encoding: "utf8" }), "");
  assert.equal(readdirSync("/tmp").some(name => name.startsWith("dev-agent-agy-")), false);
  answer = readFileSync("/run/ci-agent-output/answer/final.txt", "utf8");
  assert.equal(answer.trim(), plan);
  stage = "manager usage";
  const { activity } = await withReviewActivity({}, "/run/ci-agent-output");
  usage = activity?.usage;
  assert.ok(usage);
  state = "completed";
}

createServer(async (req, res) => {
  const path = req.method + " " + req.url;
  if (path === "POST /start" && state === "ready") {
    state = "running";
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    void run(JSON.parse(Buffer.concat(chunks).toString())).catch(() => { state = "failed"; });
  } else if (path === "POST /claim" && state === "claim") {
    // The adapter creates the CLI's home before fetching the credential.
    const homes = readdirSync("/tmp").filter(name => name.startsWith("dev-agent-agy-"));
    assert.equal(homes.length, 1);
    assert.equal(statSync("/tmp/" + homes[0]).uid, 1000);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    stage = "packaged CLI";
    state = "delivered";
    pending.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(Buffer.concat(chunks));
  } else if (path !== "GET /status") return res.writeHead(404).end();
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ state, uid, sha, answer, usage, stage, managerKey, failure }));
}).listen(80, "0.0.0.0");
