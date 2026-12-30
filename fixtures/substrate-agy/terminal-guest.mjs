// The packaged Session runner and CLI use a synthetic checkout, Google service and TLS relay.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { subscribe } from "node:diagnostics_channel";
import { once } from "node:events";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import { googleFixture } from "./google.mjs";
import { checkProfile } from "./session-oauth.mjs";

const intake = "http://session.ate-project-tools.svc.cluster.local:8067";
const origin = "https://127.0.0.1:8443";
const authorization = "Bearer substrate-egress-placeholder";
const trust = "/run/ci-agent-trust";
const hosts = ["oauth2.googleapis.com", "www.googleapis.com", "daily-cloudcode-pa.googleapis.com"];
for (const name of ["trust", "checkout", "session-control", "session-home"]) mkdirSync("/run/ci-agent-" + name, { recursive: true });
const uid = readFileSync("/run/ci-agent-identity/actor-uid", "utf8").trim();
writeFileSync(trust + "/actor-uid", uid);
appendFileSync("/etc/hosts", "\n127.0.0.1 " + hosts.join(" ") + "\n");
execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=fixture",
  "-addext", "subjectAltName=IP:127.0.0.1," + hosts.map(host => "DNS:" + host).join(","),
  "-keyout", trust + "/fixture.key", "-out", trust + "/roots.pem"], { stdio: "ignore" });
chmodSync(trust, 0o755);
chmodSync(trust + "/roots.pem", 0o644);
const tls = { cert: readFileSync(trust + "/roots.pem"), key: readFileSync(trust + "/fixture.key") };
const google = googleFixture(tls);
await once(google.server.listen(443, "127.0.0.1"), "listening");
const relay = createServer(tls, async (req, res) => {
  assert.equal(req.url, "/internal/substrate/claude/agy/auth");
  assert.equal(req.headers.authorization, authorization);
  const reply = await fetch(intake + req.url, { headers: { authorization } });
  res.writeHead(reply.status, { "content-type": "application/json" }).end(Buffer.from(await reply.arrayBuffer()));
});
await once(relay.listen(8443, "127.0.0.1"), "listening");
process.env.CI_AGENT_SESSION_ORIGIN = origin;
const send = globalThis.fetch;
globalThis.fetch = async (url, options) => {
  if (!url.startsWith(origin)) return send(url, options);
  assert.equal(url, origin + "/internal/substrate/session/bootstrap");
  const response = await send(intake + new URL(url).pathname, options);
  if (response.ok) {
    const { sessionId, headSha } = await response.clone().json();
    const head = execFileSync("git", ["-c", "safe.directory=/workspace", "-C", "/workspace", "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    assert.equal(head, headSha);
    writeFileSync("/run/ci-agent-checkout/checkout.json", JSON.stringify({ state: "ready", runId: sessionId, targetSha: head }), { mode: 0o400 });
  }
  return response;
};

let first;
function sample(action) {
  const homes = readdirSync("/tmp").filter(dir => dir.startsWith("dev-agent-agy-session-"));
  if (action === "stop") {
    assert.ok(first && !existsSync("/proc/" + first.pid));
    assert.deepEqual(homes, []);
    return { action, pidGone: true, homes: 0 };
  }
  assert.equal(homes.length, 1);
  const root = "/tmp/" + homes[0];
  const profiles = readdirSync(root).filter(name => name.startsWith("agy-"));
  assert.equal(profiles.length, 1);
  const home = root + "/" + profiles[0];
  checkProfile(home);
  const processes = [];
  for (const pid of readdirSync("/proc").filter(name => /^\d+$/.test(name))) {
    const path = "/proc/" + pid;
    try {
      if (readFileSync(path + "/cmdline", "utf8").split("\0")[0] !== "/usr/local/bin/agy") continue;
      const stat = readFileSync(path + "/stat", "utf8").split(" ");
      if (!readFileSync("/proc/" + stat[3] + "/cmdline", "utf8").split("\0").includes("--substrate-agy")) continue;
      assert.equal(statSync(path).uid, 1000);
      processes.push({ pid, started: stat[21], home });
    } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  assert.equal(processes.length, 1);
  first ??= processes[0];
  assert.deepEqual(processes[0], first);
  return { action, pid: first.pid, started: first.started, homes: homes.length };
}

// Observe the actual PTY receipts before checkpoint. Never forward model or terminal content.
subscribe("http.server.request.start", ({ request, response }) => {
  const action = request.url?.split("/").at(-1);
  if (action !== "resize" && action !== "stop") return;
  response.once("finish", () => {
    if (response.statusCode !== 200) return;
    void send(intake + "/fixture/sample", { method: "POST", headers: { authorization, "content-type": "application/json" },
      body: JSON.stringify({ uid, ...sample(action) }) });
  });
});
await import("/opt/ci-agent/session/actor-runner.mjs");
