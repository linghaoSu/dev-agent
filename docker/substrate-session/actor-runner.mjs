import { execFile } from "node:child_process";
import { once } from "node:events";
import { constants } from "node:fs";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import { createSessionServer, turnSelectionEnabled } from "./session-ingress.mjs";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { openPty } from "./pty.mjs";
import { requestSessionBinding } from "./bootstrap.mjs";
import { installSessionInstructions } from "./codex-commands.mjs";

const path = "/run/ci-agent-session-control/binding.json";
const home = "/run/ci-agent-session-home";
const rootPath = "/run/ci-agent-session-control/owned-root.json";
const fingerprint = /^[a-f0-9]{40}$/;
const modelPattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const effortPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/;
const glabHostPattern = /^[a-zA-Z0-9][a-zA-Z0-9.:-]{0,254}$/;
const glabTokenPattern = /^[A-Za-z0-9_.:-]{16,4096}$/;
const capabilityPattern = /^[a-zA-Z0-9_-]{43}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const counter = value => Number.isSafeInteger(value) && value >= 0;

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

async function provisionGlabConfig(rawGlab) {
  if (!rawGlab || typeof rawGlab !== "object") return {};
  const { host, apiHost, apiProtocol, token } = rawGlab;
  if (typeof host !== "string" || !glabHostPattern.test(host) ||
    typeof apiHost !== "string" || !glabHostPattern.test(apiHost) ||
    (apiProtocol !== "http" && apiProtocol !== "https") ||
    typeof token !== "string" || !glabTokenPattern.test(token)) {
    throw new Error("Invalid Session glab configuration");
  }
  const configDir = `${home}/.config/glab-cli`;
  await mkdir(configDir, { recursive: true, mode: 0o700 });
  const content = [
    "git_protocol: https",
    "check_update: false",
    "display_hyperlinks: false",
    "hosts:",
    `  ${host}:`,
    `    token: ${token}`,
    `    api_host: ${apiHost}`,
    `    api_protocol: ${apiProtocol}`,
    "    git_protocol: https",
    "",
  ].join("\n");
  await writeFile(`${configDir}/config.yml`, content, { mode: 0o600 });
  return {
    GLAB_CONFIG_DIR: configDir,
    CI_AGENT_GLAB_PROXY: "1",
    GLAB_NO_PROMPT: "true",
    GITLAB_HOST: host,
    GL_HOST: host,
  };
}

let startupPhase = "binding";

async function run() {
  const bootstrapOrigin = process.env.CI_AGENT_SESSION_ORIGIN;
  const agy = process.env.CI_AGENT_AGY_SESSION === "1";
  if (agy && !bootstrapOrigin) throw new Error("AGY terminal requires a signed bootstrap");
  const raw = bootstrapOrigin ? await requestSessionBinding(bootstrapOrigin) : await waitForBinding();
  const fixed = verifyBinding(raw);
  if (raw.agentAddon !== (agy ? "addon-agy" : undefined) ||
    (agy && [raw.glab, raw.resume, raw.instructions, raw.turnSelectionVersion].some(value => value !== undefined))) {
    throw new Error("Wrong Session role");
  }
  const selection = turnSelectionEnabled(bootstrapOrigin, raw);
  startupPhase = "home";
  const homeInfo = await lstat(home);
  if (!homeInfo.isDirectory()) throw new Error("Session home volume is unavailable");
  startupPhase = "workspace";
  const { actorUid, sessionId, generation, headSha, capability, origin, model, effort, resume, inputRevision } = fixed;
  if (bootstrapOrigin) await waitForCheckout(sessionId, headSha);
  const { stdout } = await promisify(execFile)("/usr/bin/git", ["-c", "safe.directory=/workspace", "rev-parse", "--verify", "HEAD"], {
    cwd: "/workspace", uid: 0, gid: 0, timeout: 5000, env: { PATH: "/usr/bin:/bin", HOME: home },
  });
  if (stdout.trim() !== headSha) throw new Error("Wrong Session workspace revision");
  let ownedRoot = agy ? undefined : await loadOwnedRoot(actorUid, sessionId, headSha);
  if (resume !== undefined && resume !== ownedRoot) throw new Error("Session thread was not observed in this Actor");
  if (!agy && bootstrapOrigin && !ownedRoot) await installSessionInstructions(home, raw.instructions);
  const glabEnv = await provisionGlabConfig(raw.glab);
  startupPhase = "terminal";
  const pty = openPty({ home, agyModel: agy ? model : undefined, selection, resume: ownedRoot, startingRevision: inputRevision,
    async persistRootThread(rootThreadId) {
      if (rootThreadId === ownedRoot) return;
      await storeOwnedRoot({ actorUid, sessionId, headSha, rootThreadId });
      ownedRoot = rootThreadId;
    }, modelEnv: agy ? {
      CI_AGENT_AGY_SESSION: "1", ANTHROPIC_BASE_URL: origin + "/internal/substrate/claude",
      ...(raw.agyOAuth === true && { CI_AGENT_AGY_OAUTH: "1" }),
      ANTHROPIC_AUTH_TOKEN: "substrate-egress-placeholder", SSL_CERT_FILE: "/run/ci-agent-trust/roots.pem",
      NODE_EXTRA_CA_CERTS: "/run/ci-agent-trust/roots.pem",
    } : {
    CI_AGENT_SUBSTRATE_MODEL_ORIGIN: origin, CI_AGENT_SUBSTRATE_MODEL: model, CI_AGENT_SUBSTRATE_MODEL_EFFORT: effort ?? "",
    CODEX_CA_CERTIFICATE: "/run/ci-agent-trust/roots.pem", CODEX_API_KEY: "substrate-egress-placeholder",
    SSL_CERT_FILE: "/run/ci-agent-trust/roots.pem",
    ...glabEnv,
  } });
  const server = createSessionServer({ actorUid, sessionId, generation, capability, pty, selection, currentRoot: () => ownedRoot });
  try {
    // A successful output probe publishes this Actor for live terminal input.
    await pty.ready;
    startupPhase = "listener";
    await once(server.listen(80, "0.0.0.0"), "listening");
  }
  catch (error) { await pty.stop().catch(() => {}); throw error; }
  for (const name of ["SIGTERM", "SIGINT"]) process.once(name, () => {
    server.close();
    void pty.stop().catch(() => { process.exitCode = 1; });
  });
}

try { await run(); }
catch { console.error("Substrate Session runner could not start", startupPhase); process.exitCode = 1; }
