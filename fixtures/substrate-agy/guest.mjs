// This Actor has no outbound network. Relay the adapter's one HTTPS request
// through the disposable cluster's mTLS router to the server fixture.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createTLS } from "node:https";

process.chdir("/workspace");
const uid = readFileSync("/run/ci-agent-identity/actor-uid", "utf8").trim();
const sha = execFileSync("git", ["-c", "safe.directory=/workspace", "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const root = "/run/ci-agent-trust";
mkdirSync(root, { recursive: true });
execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
  "-subj", "/CN=fixture", "-addext", "subjectAltName=IP:127.0.0.1",
  "-keyout", root + "/fixture.key", "-out", root + "/roots.pem"], { stdio: "ignore" });
chmodSync(root, 0o755);
chmodSync(root + "/roots.pem", 0o644);
let state = "ready", pending, answer;
const gateway = createTLS({ cert: readFileSync(root + "/roots.pem"), key: readFileSync(root + "/fixture.key") }, (req, res) => {
  if (state !== "running" || req.method !== "GET" || req.url !== "/internal/substrate/claude/agy/auth" ||
      req.headers.authorization !== "Bearer substrate-egress-placeholder") return res.writeHead(403).end();
  pending = res;
  state = "claim";
});
await once(gateway.listen(8443, "127.0.0.1"), "listening");

async function run() {
  process.argv[2] = sha;
  process.argv[3] = "substrate-issue-plan";
  await import("./verify-substrate.mjs");
  assert.equal(state, "delivered");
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
  state = "completed";
}

createServer(async (req, res) => {
  const path = req.method + " " + req.url;
  if (path === "POST /start" && state === "ready") {
    state = "running";
    void run().catch(() => { state = "failed"; });
  } else if (path === "POST /claim" && state === "claim") {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    state = "delivered";
    pending.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(Buffer.concat(chunks));
  } else if (path !== "GET /status") return res.writeHead(404).end();
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ state, uid, sha, answer }));
}).listen(80, "0.0.0.0");
