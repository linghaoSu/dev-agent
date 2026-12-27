// This runs only inside the disposable, offline native Session image.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { constants, createPublicKey, publicEncrypt, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

const origin = "https://gateway.example.test";
const actorUid = randomUUID(), sessionId = randomUUID();
const capability = randomBytes(32).toString("base64url");
const privateRoot = process.argv[2] === "private";
const permissions = path => {
  const { uid, gid, mode } = statSync(path);
  return [uid, gid, mode & 0o7777];
};
const original = permissions("/");
const asTerminal = code => execFileSync("/usr/bin/python3", ["-c", code], { cwd: "/workspace", uid: 1000, gid: 1000 });
if (privateRoot) {
  assert.deepEqual(original, [0, 0, 0o700]);
  assert.throws(() => asTerminal("pass"), { code: "EACCES" });
}
const git = (...args) => execFileSync("git", args, { cwd: "/workspace", encoding: "utf8" }).trim();
git("init", "--quiet");
git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--quiet", "--allow-empty", "-m", "fixture");
const headSha = git("rev-parse", "HEAD");
for (const name of ["trust", "checkout", "session-home", "session-control"]) {
  mkdirSync("/run/ci-agent-" + name, { recursive: true });
}
writeFileSync("/run/ci-agent-trust/actor-uid", actorUid);
writeFileSync("/run/ci-agent-checkout/checkout.json", JSON.stringify({ runId: sessionId, targetSha: headSha, state: "ready" }), { mode: 0o400 });
process.env.CI_AGENT_SESSION_ORIGIN = origin;
const local = globalThis.fetch;
let generation;
globalThis.fetch = async (url, options) => {
  assert.equal(url, origin + "/internal/substrate/session/bootstrap");
  const { bootId, publicKey } = JSON.parse(options.body);
  generation = bootId;
  const key = createPublicKey({ key: Buffer.from(publicKey, "base64url"), type: "spki", format: "der" });
  const sealedCapability = publicEncrypt({ key, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" },
    Buffer.from(capability)).toString("base64url");
  return Response.json({ origin, generation, sessionId, actorUid, headSha, sealedCapability, agentAddon: "addon-agy",
    model: "gemini-3.8-flash", inputRevision: 0 });
};
await import("/opt/ci-agent/session/actor-runner.mjs");
assert.ok(generation);
const post = (path, fields = {}, token = capability) => local("http://127.0.0.1/ci-agent/session/" + path, {
  method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json", connection: "close" },
  body: JSON.stringify({ actorUid, sessionId, generation, ...fields }), signal: AbortSignal.timeout(10_000),
});
function cli() {
  for (const pid of readdirSync("/proc").filter(id => /^\d+$/.test(id))) {
    const path = "/proc/" + pid;
    try {
      const [program] = readFileSync(path + "/cmdline", "utf8").split("\0");
      if (program !== "/usr/local/bin/agy") continue;
      const stat = readFileSync(path + "/stat", "utf8").split(" ");
      const parent = "/proc/" + stat[3];
      if (readFileSync(parent + "/stat", "utf8").split(" ")[3] !== String(process.pid)) continue;
      assert.deepEqual(readFileSync(parent + "/cmdline", "utf8").split("\0"), [
        "/usr/bin/python3", "/opt/ci-agent/session/docker-session-pty.py", "--substrate-agy",
        "/usr/local/bin/dev-agent-addon", "session", "--model", "gemini-3.8-flash", "",
      ]);
      return { pid, started: stat[21], uid: statSync(path).uid };
    } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
}
const homes = () => readdirSync("/tmp").filter(dir => dir.startsWith("dev-agent-agy-session-"));
try {
  let output;
  for (let i = 0; i < 300; i++) {
    output = await (await post("output", { after: 0 })).json();
    if (output.chunks.some(chunk => Buffer.from(chunk, "base64").includes("\x1b[")) && cli()) break;
    await delay(50);
  }
  const first = cli();
  assert.equal(first?.uid, 1000);
  assert.deepEqual(permissions("/"), privateRoot ? [0, 1000, 0o710] : original);
  const control = "/run/ci-agent-session-control";
  assert.deepEqual(permissions(control), [0, 0, 0o700]);
  assert.deepEqual(permissions(control + "/boot-key.pem"), [0, 0, 0o400]);
  asTerminal(`
import os
assert os.access("/", os.X_OK)
assert not os.access("/run/ci-agent-session-control/boot-key.pem", os.R_OK)
${privateRoot ? 'assert not os.access("/", os.R_OK) and not os.access("/", os.W_OK)' : ""}
`);
  assert.ok(output.offset > 0 && !output.exited);
  assert.equal(homes().length, 1);
  assert.equal((await post("output", { after: 0 }, "foreign")).status, 401);
  assert.equal((await post("output", { after: 0, sessionId: randomUUID() })).status, 409);
  assert.equal((await post("turn")).status, 404);
  assert.equal((await (await post("activity")).json()).main, "unknown");
  assert.equal((await post("output", { after: output.offset })).status, 200);
  const resized = await (await post("resize", { cols: 98, rows: 31 })).json();
  assert.equal(resized.cols, 98);
  assert.equal(resized.rows, 31);
  assert.deepEqual(cli(), first);
  assert.equal((await (await post("stop")).json()).stopped, true);
  for (let i = 0; i < 100 && existsSync("/proc/" + first.pid); i++) await delay(50);
  assert.equal(existsSync("/proc/" + first.pid), false);
  assert.deepEqual(homes(), []);
  assert.equal((await post("input", { inputRevision: 1, data: "eA==" })).status, 409);
  console.log("Offline AGY Session preserved the unprivileged CLI across reconnect, rejected foreign access and removed its temporary home.",
    privateRoot ? "Private root traversal verified." : "Default root permissions unchanged.");
} finally {
  process.emit("SIGTERM");
}
