import { execFile } from "node:child_process";
import { timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { constants } from "node:fs";
import { randomUUID } from "node:crypto";
import { chmod, chown, lstat, open, rename, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { openPty } from "./pty.mjs";
import { requestSessionBinding } from "./bootstrap.mjs";

const path = "/run/ci-agent-session-control/binding.json";
const home = "/run/ci-agent-session-home";
const rootPath = "/run/ci-agent-session-control/owned-root.json";
const fingerprint = /^[a-f0-9]{40}$/;
const modelPattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const effortPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/;
const capabilityPattern = /^[a-zA-Z0-9_-]{43}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const counter = value => Number.isSafeInteger(value) && value >= 0;
const dimension = (value, limit) => Number.isSafeInteger(value) && value >= 2 && value <= limit;

async function binding() {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.uid !== 0 || (stat.mode & 0o777) !== 0o400 || stat.size > 4096) throw new Error("Invalid Session runner binding");
    return JSON.parse(await file.readFile("utf8"));
  } finally { await file.close(); }
}

function verifyBinding(input) {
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
}

async function loadOwnedRoot(actorUid, sessionId, headSha) {
  const file = await open(rootPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(error => { if (error.code !== "ENOENT") throw error; });
  if (!file) return;
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.uid !== 0 || (stat.mode & 0o777) !== 0o400 || stat.size > 512) {
      throw new Error("Invalid durable Session thread");
    }
    const receipt = JSON.parse(await file.readFile("utf8"));
    if (receipt.actorUid !== actorUid || receipt.sessionId !== sessionId || receipt.headSha !== headSha ||
      typeof receipt.rootThreadId !== "string" || !uuid.test(receipt.rootThreadId)) throw new Error("Invalid durable Session owner");
    return receipt.rootThreadId;
  } finally { await file.close(); }
}

async function storeOwnedRoot(receipt) {
  const temporary = rootPath + "." + randomUUID();
  try {
    const file = await open(temporary, "wx", 0o400);
    try { await file.writeFile(JSON.stringify(receipt)); await file.sync(); }
    finally { await file.close(); }
    await rename(temporary, rootPath);
    const directory = await open("/run/ci-agent-session-control", "r");
    try { await directory.sync(); } finally { await directory.close(); }
  } finally { await rm(temporary, { force: true }); }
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

async function waitForCheckout(sessionId, targetSha) {
  const signal = AbortSignal.timeout(120_000);
  for (;;) {
    let receipt;
    try {
      const file = await open("/run/ci-agent-checkout/checkout.json", constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.uid !== 0 || stat.size > 8192 || (stat.mode & 0o777) !== 0o400) {
          throw new Error("Invalid Session checkout receipt");
        }
        receipt = JSON.parse(await file.readFile("utf8"));
      } finally { await file.close(); }
    } catch (error) { if (error.code !== "ENOENT") throw error; }
    if (receipt) {
      if (receipt.runId !== sessionId || receipt.targetSha !== targetSha || receipt.state !== "ready") {
        throw new Error("Session checkout differs from the pinned workspace");
      }
      return;
    }
    await delay(500, undefined, { signal });
  }
}

let startupPhase = "binding";

async function run() {
  const bootstrapOrigin = process.env.CI_AGENT_SESSION_ORIGIN;
  const fixed = verifyBinding(bootstrapOrigin ? await requestSessionBinding(bootstrapOrigin) : await waitForBinding());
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
  if (bootstrapOrigin) await waitForCheckout(sessionId, headSha);
  const { stdout } = await promisify(execFile)("/usr/bin/git", ["rev-parse", "--verify", "HEAD"], {
    cwd: "/workspace", uid: 1000, gid: 1000, timeout: 5000, env: { PATH: "/usr/bin:/bin", HOME: home },
  });
  if (stdout.trim() !== headSha) throw new Error("Wrong Session workspace revision");
  let ownedRoot = await loadOwnedRoot(actorUid, sessionId, headSha);
  if (resume !== undefined && resume !== ownedRoot) throw new Error("Session thread was not observed in this Actor");
  startupPhase = "terminal";
  const pty = openPty({ home, resume: ownedRoot, startingRevision: inputRevision,
    async persistRootThread(rootThreadId) {
      if (rootThreadId === ownedRoot) return;
      await storeOwnedRoot({ actorUid, sessionId, headSha, rootThreadId });
      ownedRoot = rootThreadId;
    }, modelEnv: {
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
    if (request.method !== "POST" || !/^\/ci-agent\/session\/(output|input|activity|resize|stop)$/.test(request.url)) {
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
        case "/ci-agent/session/resize":
          if (dimension(input.cols, 500) && dimension(input.rows, 400)) result = await pty.resize(input.cols, input.rows);
          break;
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
