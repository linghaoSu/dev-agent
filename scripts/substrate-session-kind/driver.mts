import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { request } from "node:https";
import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { SessionActorChannel } from "../../apps/server/src/runtime/substrate/session-actor-channel.ts";
import { SubstrateControlClient, type SubstrateActorTemplateSpec } from "../../packages/runner/src/substrate/control.ts";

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
const signal = AbortSignal.timeout(240_000);

function fixture(method: "GET" | "PUT", body?: object): Promise<{ status?: number; evidence?: { modelCalls: number; actorUid: string; bindingServed: boolean } }> {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: "127.0.0.1", servername: host, port: 17070, ca, path, method,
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

const directories = ["workspace", "session-home", "session-control"];
const template: SubstrateActorTemplateSpec = {
  metadata: { atespace, name: "session-proof-template" }, workerSelector: { matchLabels: { "proof.ci-agent.dev/role": "review-manager" } },
  resources: { limits: { cpuMillicores: "2000", memoryBytes: "2147483648" } },
  snapshotConfig: { preferredFidelity: 1, goldenSnapshotConfig: { mode: 2 } },
  volumes: [...directories.map(name => ({ name, durableDir: {} })), {
    name: "trust", systemInfo: { dataSources: [{ trustBundle: { names: ["egress-mitm.ate.dev", "system-roots.ate.dev"], path: "roots.pem" } }] },
  }],
  containers: [{
    name: "session", image: process.env.SMOKE_RUNNER!,
    env: [{ name: "NODE_EXTRA_CA_CERTS", value: "/run/ci-agent-trust/roots.pem" }],
    volumeMounts: [
      { name: "workspace", mountPath: "/workspace" },
      { name: "session-home", mountPath: "/run/ci-agent-session-home" },
      { name: "session-control", mountPath: "/run/ci-agent-session-control" },
      { name: "trust", mountPath: "/run/ci-agent-trust" },
    ],
    securityContext: { capabilities: { drop: ["ALL"], add: ["CHOWN", "SETGID", "SETUID", "NET_BIND_SERVICE", "KILL"] } },
  }],
};

let actorUid: string | undefined;
let channel: SessionActorChannel | undefined;
try {
  await api.createActorTemplate(template, signal);
  const created = await api.createActor({ metadata: ref, actorTemplate: template.metadata }, signal);
  actorUid = created.metadata.uid;
  const binding = { actorUid, actorName: ref.name, atespace, sessionId: randomUUID(), generation: randomUUID(),
    capability: randomBytes(32).toString("base64url") };
  assert.equal((await fixture("PUT", { ...binding, name: ref.name, headSha: process.env.SMOKE_HEAD!,
    origin, model: "gpt-5.4", inputRevision: 0 })).status, 204);
  await api.startActor(created.metadata, [{ https: { hostnames: [host, host + ".cluster.local"],
    ports: { numbers: [443] }, effects: { replaceHeaders: [{ header: "Authorization", prefix: "Bearer ",
      actorJwt: { audiences: ["dev-agent-substrate-run-v1"], expirationSeconds: "300" } }] },
  } }], signal);
  const endpoint = { origin: "https://atenet-router.ate-system.svc:19443", tls: { ca, cert, key: cert } };
  channel = new SessionActorChannel({ endpoint, binding, assertAccess: async () => {} });
  let observation: string | undefined;
  try {
    await until(async () => {
      const state = await channel!.activity(signal).catch(() => undefined);
      observation = state ? state.main + "/" + state.descendants : "no activity receipt";
      if (state?.main === "idle" && state.descendants === "idle") return state;
    }, 90_000);
  } catch (error) {
    const actor = await api.getActor(ref, AbortSignal.timeout(8000));
    const receipt = await fixture("GET");
    const direct = async (method: "activity" | "output") => new Promise(resolve => {
      const args = { actorUid, sessionId: binding.sessionId, generation: binding.generation,
        ...(method === "output" ? { after: 0 } : {}) };
      const body = JSON.stringify(args);
      const req = request("https://atenet-router.ate-system.svc:19443/ci-agent/session/" + method, {
        method: "POST", ca, cert, key: cert, signal: AbortSignal.timeout(5000),
        headers: { "ate-target-actor": atespace + "/" + ref.name, authorization: "Bearer " + binding.capability,
          "content-type": "application/json", "content-length": Buffer.byteLength(body) },
      }, res => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => { if (chunks.length < 8) chunks.push(chunk); });
        res.on("end", () => {
          let value;
          try { value = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { /* Router error is never quoted. */ }
          const stdout = typeof value?.chunks?.[0] === "string" ? Buffer.from(value.chunks[0], "base64").toString("utf8") : "";
          resolve({ status: res.statusCode, validIdentity: value?.actorUid === actorUid && value?.generation === binding.generation,
            ...(method === "activity" && value ? { sequence: value.sequence, main: value.main, descendants: value.descendants } : {}),
            ...(method === "output" && value ? { exited: value.exited, knownPeerFailure: stdout.includes("Could not run the private Codex terminal peer") } : {}),
          });
        });
        res.on("error", () => resolve("response unavailable"));
      });
      req.on("error", (error: NodeJS.ErrnoException) => resolve({ transportCode: error.code }));
      req.end(body);
    });
    console.error("Session readiness evidence", {
      actorState: actor?.status.state, bindingServed: receipt.evidence?.bindingServed, observation,
      activity: await direct("activity"), output: await direct("output"),
    });
    if (process.env.SMOKE_ATE) {
      try { execFileSync(process.env.SMOKE_ATE, ["--token-file", process.env.SMOKE_TOKEN!,
        "logs", "actor", ref.name, "--atespace", atespace, "--container", "session"], { timeout: 10_000, stdio: "inherit" }); }
      catch { console.error("Synthetic Session Actor container logs unavailable"); }
    }
    throw error;
  }

  const visitor = new SessionActorChannel({ endpoint, binding: { ...binding, capability: randomBytes(32).toString("base64url") },
    assertAccess: async () => {} });
  await assert.rejects(visitor.input(1, Buffer.from("Unexpected visitor message"), signal));
  visitor.close();
  const sent = await channel.input(1, Buffer.from("Session proof message"), signal);
  assert.equal(sent.inputRevision, 1);
  const submitted = await channel.input(2, Buffer.from("\r"), signal);
  assert.equal(submitted.inputRevision, 2);

  let offset = 0;
  let terminal = "";
  await until(async () => {
    const page = await channel!.output(offset, signal);
    offset = page.offset;
    terminal += Buffer.concat(page.chunks).toString("utf8");
    if (stripVTControlCharacters(terminal).includes("Session proof reply from synthetic upstream")) return true;
  });
  const completed = await until(async () => {
    const state = await channel!.activity(signal);
    return state.main === "idle" && state.descendants === "idle" && state.inputRevision === 2 && !state.pendingInput
      ? state : undefined;
  });
  const upstream = (await fixture("GET")).evidence;
  assert.equal(upstream?.modelCalls, 1);
  assert.equal(upstream?.actorUid, actorUid);
  await channel.stop(signal);
  const suspended = await api.checkpointActor({ ...ref, uid: actorUid }, signal);
  assert.equal(suspended.metadata.uid, actorUid);
  const resumed = await api.resumeActor(ref, signal);
  assert.equal(resumed.actor.metadata.uid, actorUid);
  channel.close();
  channel = new SessionActorChannel({ endpoint, binding, assertAccess: async () => {} });
  await until(async () => {
    const state = await channel!.activity(signal).catch(() => undefined);
    if (state?.main === "idle" && state.descendants === "idle") return state;
  }, 90_000);
  await channel.stop(signal);
  await api.checkpointActor({ ...ref, uid: actorUid }, signal);
  writeFileSync(process.env.RUNNER_TEMP + "/substrate-session-proof.json", JSON.stringify({
    actorUid, inputRevision: completed.inputRevision, ownedTurnIdle: completed.main === "idle",
    rejectedForeignCapability: true, restoredHomeVerified: true, modelCalls: upstream.modelCalls,
    snapshotGeneration: suspended.status.lastAssignedGeneration,
  }, null, 2));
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
