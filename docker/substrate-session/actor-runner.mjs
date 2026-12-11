import { execFile } from "node:child_process";
import { timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { constants } from "node:fs";
import { chmod, chown, lstat, open } from "node:fs/promises";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { openPty } from "./pty.mjs";

const path = "/run/ci-agent-session-control/binding.json";
const home = "/run/ci-agent-session-home";
const fingerprint = /^[a-f0-9]{40}$/;
const modelPattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const effortPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/;
const capabilityPattern = /^[a-zA-Z0-9_-]{43}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const counter = value => Number.isSafeInteger(value) && value >= 0;

async function binding() {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.uid !== 0 || (stat.mode & 0o777) !== 0o400 || stat.size > 4096) throw new Error("Invalid Session runner binding");
    const input = JSON.parse(await file.readFile("utf8"));
    const { actorUid, sessionId, generation, headSha, capability, origin, model, effort, resume, inputRevision } = input;
    const url = URL.parse(origin);
    if (![actorUid, sessionId, generation].every(id => typeof id === "string" && uuid.test(id)) ||
      typeof capability !== "string" || !capabilityPattern.test(capability) ||
      typeof headSha !== "string" || !fingerprint.test(headSha) || !counter(inputRevision) ||
      !url || url.protocol !== "https:" || url.origin !== origin ||
      typeof model !== "string" || !modelPattern.test(model) ||
      (effort !== undefined && (typeof effort !== "string" || !effortPattern.test(effort))) ||
      (resume !== undefined && (typeof resume !== "string" || !uuid.test(resume)))) throw new Error("Invalid Session runner binding");
    return { actorUid, sessionId, generation, headSha, capability, origin, model, effort, resume, inputRevision };
  } finally { await file.close(); }
}

async function json(request) {
  if (request.headers["content-type"] !== "application/json") throw new Error("Invalid Session request");
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 96 * 1024) throw new Error("Invalid Session request size");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function waitForBinding() {
  const signal = AbortSignal.timeout(20_000);
  for (;;) {
    try { return await binding(); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    await delay(200, undefined, { signal });
  }
}

let startupPhase = "binding";

async function run() {
  const fixed = await waitForBinding();
  startupPhase = "home";
  const homeInfo = await lstat(home);
  if (!homeInfo.isDirectory()) throw new Error("Session home volume is unavailable");
  if (homeInfo.uid === 0) {
    // The Runner drops CAP_FOWNER. Set the mode before handing off the volume.
    await chmod(home, 0o700);
    await chown(home, 1000, 1000);
  } else if (homeInfo.uid !== 1000 || homeInfo.gid !== 1000 || (homeInfo.mode & 0o777) !== 0o700) {
    throw new Error("Invalid owned Session home volume");
  }
  startupPhase = "workspace";
  const { actorUid, sessionId, generation, headSha, capability, origin, model, effort, resume, inputRevision } = fixed;
  const { stdout } = await promisify(execFile)("/usr/bin/git", ["rev-parse", "--verify", "HEAD"], {
    cwd: "/workspace", uid: 1000, gid: 1000, timeout: 5000, env: { PATH: "/usr/bin:/bin", HOME: home },
  });
  if (stdout.trim() !== headSha) throw new Error("Wrong Session workspace revision");
  startupPhase = "terminal";
  const pty = openPty({ home, resume, startingRevision: inputRevision, modelEnv: {
    CI_AGENT_SUBSTRATE_MODEL_ORIGIN: origin, CI_AGENT_SUBSTRATE_MODEL: model, CI_AGENT_SUBSTRATE_MODEL_EFFORT: effort ?? "",
    CODEX_CA_CERTIFICATE: "/run/ci-agent-trust/roots.pem", CODEX_API_KEY: "substrate-egress-placeholder",
  } });
  const expected = Buffer.from(`Bearer ${capability}`);
  const identity = { actorUid, sessionId, generation };
  const server = createServer({ headersTimeout: 3000, requestTimeout: 4000 }, async (request, response) => {
    const received = Buffer.from(request.headers.authorization ?? "");
    if (received.length !== expected.length || !timingSafeEqual(received, expected)) {
      response.writeHead(401).end();
      return;
    }
    if (request.method !== "POST" || !/^\/ci-agent\/session\/(output|input|activity|stop)$/.test(request.url)) {
      response.writeHead(404).end();
      return;
    }
    try {
      const input = await json(request);
      if (input.actorUid !== actorUid || input.sessionId !== sessionId || input.generation !== generation) {
        response.writeHead(409).end();
        return;
      }
      let result;
      switch (request.url) {
        case "/ci-agent/session/output":
          if (counter(input.after)) result = pty.output(input.after);
          break;
        case "/ci-agent/session/input":
          if (counter(input.inputRevision) && typeof input.data === "string" && /^[A-Za-z0-9+/]+={0,2}$/.test(input.data)
              && Buffer.from(input.data, "base64").length <= 64 * 1024) result = await pty.input(input.inputRevision, input.data);
          break;
        case "/ci-agent/session/activity": result = await pty.activity(); break;
        case "/ci-agent/session/stop": result = await pty.stop(); break;
      }
      if (!result) { response.writeHead(400).end(); return; }
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ...identity, ...result }));
    } catch { response.writeHead(409).end(); }
  });
  startupPhase = "listener";
  try { await once(server.listen(80, "0.0.0.0"), "listening"); }
  catch (error) { await pty.stop().catch(() => {}); throw error; }
  for (const name of ["SIGTERM", "SIGINT"]) process.once(name, () => {
    server.close();
    void pty.stop().catch(() => { process.exitCode = 1; });
  });
}

try { await run(); }
catch { console.error("Substrate Session runner could not start", startupPhase); process.exitCode = 1; }
