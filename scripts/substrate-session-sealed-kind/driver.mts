import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { request } from "node:https";
import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { SessionActorChannel } from "../../apps/server/src/runtime/substrate/session-actor-channel.ts";
import { SubstrateControlClient } from "../../packages/runner/src/substrate/control.ts";

import { sessionActorTemplate } from "../../apps/server/src/runtime/substrate/session-template.ts";
import { SUBSTRATE_SESSION_AUDIENCE } from "../../apps/server/src/runtime/substrate/session-boot-intake.ts";
import { deriveSessionIngressCapability } from "../../apps/server/src/runtime/substrate/session-boot-proof.ts";

const host = "receipt.sub-smoke.svc";
const origin = "https://" + host;
const path = "/fixture/" + process.env.SMOKE_NONCE;
const caFile = process.env.SMOKE_CA!;
const ca = readFileSync(caFile);
const cert = readFileSync(process.env.SMOKE_ROUTER_CLIENT!);
const api = new SubstrateControlClient({ address: "127.0.0.1:18443", authority: "api.ate-system.svc",
  caFile, tokenFile: process.env.SMOKE_TOKEN, rpcTimeoutMs: 90_000 });
const atespace = "ci-agent-smoke";
const ref = { atespace, name: "session-proof" };
const signal = AbortSignal.timeout(360_000);

type ProofState = { targetSha: string; modelCalls: number; childSeen?: boolean; actorUid?: string; sessionId?: string;
  generation?: string; gitlabUserId?: number; checkoutStatus?: number;
  gitAdvertisementStatus?: number; gitPackStatus?: number };

function fixture(method: "GET" | "PUT" | "POST", body?: object): Promise<{ status?: number; evidence?: ProofState }> {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: "127.0.0.1", servername: host, port: 17070, ca, path: method === "POST" ? path + "/release-child" : path, method,
      signal, headers: body ? { "content-type": "application/json" } : undefined }, res => {
      const chunks: Buffer[] = [];
      res.on("data", chunk => chunks.push(chunk)).on("error", reject).on("end", () => {
        try {
          const raw = Buffer.concat(chunks).toString("utf8");
          resolve({ status: res.statusCode, evidence: raw ? JSON.parse(raw) : undefined });
        } catch (error) { reject(error); }
      });
    });
    req.on("error", reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

async function until<T>(check: () => Promise<T | undefined>, timeoutMs = 50_000): Promise<T> {
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  for (;;) {
    timeout.throwIfAborted();
    const value = await check();
    if (value !== undefined) return value;
    await delay(400, undefined, { signal: timeout });
  }
}

const { template } = sessionActorTemplate({
  atespace, workerSelector: { "proof.ci-agent.dev/role": "review-manager" },
  resources: { cpuMillicores: 2000, memoryBytes: 2147483648 },
  sessionOrigin: origin, images: { session: process.env.SMOKE_RUNNER!, checkout: process.env.SMOKE_CHECKOUT! },
});
const endpoint = { origin: "https://atenet-router.ate-system.svc:19443", tls: { ca, cert, key: cert } };
const secret = Buffer.from(process.env.SMOKE_SESSION_KEY!, "hex");
function channelBinding(state: ProofState) {
  assert.ok(state.actorUid && state.sessionId && state.generation && state.gitlabUserId);
  const identity = { actorUid: state.actorUid, sessionId: state.sessionId, headSha: state.targetSha, gitlabUserId: state.gitlabUserId };
  return { ...ref, actorName: ref.name, actorUid: state.actorUid, sessionId: state.sessionId, generation: state.generation,
    capability: deriveSessionIngressCapability(secret, identity, state.generation) };
}

async function inspectRouter(operation: "output" | "activity", binding: ReturnType<typeof channelBinding>, signal: AbortSignal) {
  const { actorUid, sessionId, generation, capability } = binding;
  const body = JSON.stringify({ actorUid, sessionId, generation, ...(operation === "output" ? { after: 0 } : {}) });
  return new Promise(resolve => {
    const req = request(endpoint.origin + "/ci-agent/session/" + operation, {
      method: "POST", ...endpoint.tls, signal,
      headers: { "ate-target-actor": atespace + "/" + ref.name, authorization: "Bearer " + capability,
        "content-type": "application/json", "content-length": Buffer.byteLength(body) },
    }, res => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => { if (chunks.length < 8) chunks.push(chunk); });
      res.on("end", () => {
        let result;
        try { result = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { /* Router body is never quoted. */ }
        resolve({ status: res.statusCode, validIdentity: result?.actorUid === actorUid && result?.generation === generation,
          ...(operation === "activity" ? { sequence: result?.sequence } : { exited: result?.exited }) });
      });
      res.on("error", () => resolve("response unavailable"));
    });
    req.on("error", (error: NodeJS.ErrnoException) => resolve({ transportCode: error.code }));
    req.end(body);
  });
}

async function boot(prior?: string) {
  return until(async () => {
    const { evidence } = await fixture("GET");
    if (evidence?.generation && evidence.generation !== prior) return evidence;
  }, 90_000);
}

async function readReply(channel: SessionActorChannel): Promise<void> {
  let offset = 0;
  let terminal = "";
  await until(async () => {
    const page = await channel.output(offset, signal).catch(() => undefined);
    if (!page) return;
    offset = page.offset;
    terminal += Buffer.concat(page.chunks).toString("utf8");
    if (stripVTControlCharacters(terminal).includes("Session proof reply from synthetic upstream")) return true;
    if (page.exited) throw new Error("Stock Codex exited before the synthetic response");
  });
}

let actorUid: string | undefined;
let channel: SessionActorChannel | undefined;
let stage = "launch";
let sawFolderConsent = false;
let sawLoginChoice = false;
let revision = 0;
try {
  await api.createActorTemplate(template, signal);
  const created = await api.createActor({ metadata: ref, actorTemplate: template.metadata }, signal);
  actorUid = created.metadata.uid;
  assert.equal((await fixture("PUT", { actorUid, actorName: ref.name, atespace, template: template.metadata.name })).status, 204);
  await api.startActor(created.metadata, [{ https: { hostnames: [host, host + ".cluster.local"],
    ports: { numbers: [443] }, effects: { replaceHeaders: [{ header: "Authorization", prefix: "Bearer ",
      actorJwt: { audiences: [SUBSTRATE_SESSION_AUDIENCE], expirationSeconds: "300" } }] },
  } }], signal);
  stage = "initial-boot";
  const first = await boot();
  const binding = channelBinding(first);
  channel = new SessionActorChannel({ endpoint, binding, assertAccess: async () => {} });
  stage = "initial-census";
  let terminalOffset = 0;
  let startupText = "";
  await until(async () => {
    const state = await channel!.activity(signal).catch(() => undefined);
    if (state?.main === "idle" && state.descendants === "idle") return state;
    const page = await channel!.output(terminalOffset, signal).catch(() => undefined);
    if (!page) return;
    if (page.exited) throw new Error("Stock Codex exited before the initial census");
    terminalOffset = page.offset;
    startupText = (startupText + Buffer.concat(page.chunks).toString("utf8")).slice(-32_768);
    const visible = stripVTControlCharacters(startupText).replace(/\s+/gu, " ");
    sawLoginChoice ||= visible.includes("Sign in with ChatGPT");
    if (!sawFolderConsent && visible.includes("Trust this folder?") && visible.includes("Trust and continue")) {
      // This Actor contains only the pinned, CI-generated fixture repository.
      // Reproduce the explicit trust key a user presses in the terminal.
      assert.equal((await channel!.input(++revision, Buffer.from("\r"), signal)).inputRevision, revision);
      sawFolderConsent = true;
    }
  }, 90_000);

  stage = "terminal-input";
  const visitor = new SessionActorChannel({ endpoint, binding: { ...binding, capability: randomBytes(32).toString("base64url") },
    assertAccess: async () => {} });
  await assert.rejects(visitor.resize(133, 45, signal));
  await assert.rejects(visitor.input(1, Buffer.from("Unexpected visitor message"), signal));
  visitor.close();
  assert.deepEqual(await channel.resize(133, 45, signal), { cols: 133, rows: 45 });
  assert.equal((await channel.activity(signal)).inputRevision, revision);
  assert.equal((await channel.input(++revision, Buffer.from("Session proof message"), signal)).inputRevision, revision);
  assert.equal((await channel.input(++revision, Buffer.from("\r"), signal)).inputRevision, revision);
  await readReply(channel);
  stage = "child-census";
  await until(async () => {
    const state = await channel!.activity(signal);
    const childSeen = (await fixture("GET")).evidence?.childSeen;
    if (childSeen && state.main === "idle" && state.descendants === "active") return true;
  });
  assert.equal((await fixture("POST")).status, 204);
  const completed = await until(async () => {
    const state = await channel!.activity(signal);
    return state.main === "idle" && state.descendants === "idle" && state.inputRevision === revision && !state.pendingInput
      ? state : undefined;
  });
  const modelCalls = (await fixture("GET")).evidence?.modelCalls;
  assert.ok(modelCalls && modelCalls >= 3);
  stage = "suspend-and-restore";
  await channel.stop(signal);
  const suspended = await api.checkpointActor({ ...ref, uid: actorUid }, signal);
  assert.equal(suspended.metadata.uid, actorUid);
  const resumed = await api.resumeActor(ref, signal);
  assert.equal(resumed.actor.metadata.uid, actorUid);
  const second = await boot(first.generation);
  assert.equal(second.sessionId, first.sessionId);
  await assert.rejects(channel.activity(signal));
  channel.close();
  channel = new SessionActorChannel({ endpoint, binding: channelBinding(second), assertAccess: async () => {} });
  // The previous response must come from the restored native root thread.
  await readReply(channel);
  assert.equal((await fixture("GET")).evidence?.modelCalls, modelCalls);
  await channel.stop(signal);
  const final = await api.checkpointActor({ ...ref, uid: actorUid }, signal);
  assert.equal(final.metadata.uid, actorUid);

  writeFileSync(process.env.RUNNER_TEMP + "/substrate-session-sealed-kind.json", JSON.stringify({
    actorUid, inputRevision: completed.inputRevision, ownedTurnIdle: completed.main === "idle",
    rejectedForeignCapability: true, staleBootRejected: true, recoveredOwnedThread: true, mainIdleWhileChildActive: true, modelCalls, sawFolderConsent,
    snapshotGeneration: suspended.status.lastAssignedGeneration,
  }, null, 2));
} catch (error) {
  const probeSignal = AbortSignal.timeout(6000);
  const [state, output, fixtureState, actor] = await Promise.all([
    channel?.activity(probeSignal).catch(() => undefined),
    channel?.output(0, probeSignal).catch(() => undefined),
    fixture("GET").catch(() => undefined),
    api.getActor(ref, probeSignal).catch(() => undefined),
  ]);
  const evidence = fixtureState?.evidence;
  const diagnostics = evidence?.generation ? await Promise.all([
    inspectRouter("activity", channelBinding(evidence), AbortSignal.timeout(6000)),
    inspectRouter("output", channelBinding(evidence), AbortSignal.timeout(6000)),
  ]) : undefined;
  const terminal = stripVTControlCharacters(Buffer.concat(output?.chunks ?? []).toString("utf8"));
  const terminalFailure = terminal.match(/Could not run the private Codex terminal peer (binding|app-server|terminal-relay|terminal)|Private Codex terminal exited (?:[0-9]{1,3})/u)?.[0];
  console.error("Sealed Session proof stage", { stage, terminalFailure, exited: output?.exited, sawFolderConsent, sawLoginChoice,
    main: state?.main, descendants: state?.descendants, modelCalls: evidence?.modelCalls,
    actorState: actor?.status.state, checkoutStatus: evidence?.checkoutStatus,
    gitAdvertisementStatus: evidence?.gitAdvertisementStatus, gitPackStatus: evidence?.gitPackStatus, router: diagnostics });
  if (actorUid && process.env.SMOKE_ATE) {
    for (const container of ["coding-agent", "gitlab-checkout"]) {
      try {
        const logs = execFileSync(process.env.SMOKE_ATE, ["--token-file", process.env.SMOKE_TOKEN!,
          "logs", "actor", ref.name, "--atespace", atespace, "--source", "containers", "--container", container],
        { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] });
        const markers = logs.match(/Substrate Session (?:runner could not start (?:binding|home|workspace|terminal|listener)|PTY allocation failed (?:EACCES|ENOENT|EAGAIN|EPERM|unknown)|PTY exited [0-9]{1,3})|Review checkout failed/gu);
        console.error("Session container diagnostics", { container, markers: [...new Set(markers ?? [])] });
      } catch { console.error("Session container diagnostic receipt unavailable", container); }
    }
  }
  throw error;
} finally {
  channel?.close();
  const remaining = await api.getActor(ref, AbortSignal.timeout(8000));
  if (remaining) {
    assert.equal(remaining.metadata.uid, actorUid);
    await api.deleteActor(remaining.metadata, AbortSignal.timeout(15000));
    assert.equal(await api.getActor(ref, AbortSignal.timeout(8000)), undefined);
  }
  api.close();
}
