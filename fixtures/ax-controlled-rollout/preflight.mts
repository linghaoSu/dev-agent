import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";

import { PrismaClient } from "../../apps/server/node_modules/@prisma/client/index.js";
import { loadConfig } from "../../apps/server/src/config.ts";
import { createCopilotCredentialDelivery } from "../../apps/server/src/credential-delivery.ts";
import { PrismaTaskStore, type PrismaTaskStoreClient } from "../../apps/server/src/prisma-store.ts";
import { createProxyTaskTokenService } from "../../apps/server/src/proxy-task-token.ts";
import { loadAxBackend } from "../../apps/server/src/startup-steps.ts";
import { AxSubstrateReadClient } from "../../packages/runner/src/ax/substrate-read.ts";

assert.equal(process.env.GITHUB_ACTIONS, "true");
const config = loadConfig();
assert.equal(config.runnerBackend, "docker");
assert.deepEqual(config.axProjects, ["123"]);
assert(config.taskControl && config.ax?.substrateAddress && config.databaseUrl);
assert.match(config.ax.address, /^127[.]0[.]0[.]1:[0-9]+$/);
assert.match(config.ax.substrateAddress, /^127[.]0[.]0[.]1:[0-9]+$/);
assert.equal(new URL(config.databaseUrl).hostname, "127.0.0.1");
const prisma = new PrismaClient({ datasources: { db: { url: config.databaseUrl } } });
const store = new PrismaTaskStore(prisma as unknown as PrismaTaskStoreClient);
const substrate = new AxSubstrateReadClient({
  address: config.ax.substrateAddress,
  caFile: config.ax.substrateCaFile, tokenFile: config.ax.substrateTokenFile,
  authority: config.ax.substrateAuthority,
});
let backend: Awaited<ReturnType<typeof loadAxBackend>>;
try {
  const credentialDelivery = createCopilotCredentialDelivery({ config, tokens: createProxyTaskTokenService(store) });
  backend = await loadAxBackend(config, store, { credentialDelivery });
  assert(backend?.worker.controlled);
  assert.equal(backend.worker.image, config.ax.image);
  const unused = { atespace: config.ax.atespace, name: "unused-fixture-control-preflight" };
  assert.equal(await backend.worker.client.getTask(unused), undefined);
  assert.equal(await substrate.getActor(unused), undefined);

  const client = backend.worker.client;
  const guest = backend.worker.guest;
  const target = { atespace: config.ax.atespace, name: `observe-${randomUUID().replaceAll("-", "")}` };
  const placement = config.ax.workerOptIn;
  const options = { timeoutMs: config.ax.timeoutMs };
  const sample = "/workspace/ax-observation-proof.txt";
  try {
    await client.ensureTask({ apiVersion: "ax.io/v1alpha1", kind: "Task", metadata: target,
      spec: { image: config.ax.image, command: ["sleep", "infinity"], debug: true, ...(placement ? { workerOptIn: placement } : {}) } });
    await client.resumeTask(target, options);
    const original = await client.waitForReady(target, options);
    assert(original.status?.id && original.metadata.creationTimestamp);
    await guest.writeFile(target, sample, "fixture snapshot retained\n");
    const live = await substrate.getActor(target);
    assert(live?.metadata.uid);
    assert.equal((await client.suspendTask(target, options)).status?.phase, "Suspended");
    const observation = await client.observeTaskBackend(original);
    assert(observation, "AX Control did not project a fresh observation of the same-name Actor");
    assert.equal(await client.observeTaskBackend({
      ...original, metadata: { ...original.metadata, creationTimestamp: { seconds: "1", nanos: 0 } },
    }), undefined);
    assert.equal(observation.actorIdentity, "unknown");
    assert.equal(observation.actorUid, live.metadata.uid);
    assert.equal(observation.actorState, "ACTOR_STATE_SUSPENDED");
    assert(observation.externalSnapshot || observation.localSnapshot, "The sandbox did not retain a completed snapshot");
    assert.equal(observation.assignment, "unknown");
    const ordinary = await client.getTask(target);
    assert.equal(ordinary?.status?.conditions?.some(item => item.type === "BackendActorObservation") ?? false, false);
    const fixtureRead = process.env.FIXTURE_EGRESS_CHECK;
    assert(fixtureRead);
    const restoreSignal = AbortSignal.timeout(options.timeoutMs);
    const { stdout } = await promisify(execFile)(
      fixtureRead, ["--wait-golden", target.name, live.metadata.uid, `${options.timeoutMs}ms`], { signal: restoreSignal },
    );
    if (stdout.trim()) console.log(stdout.trim());
    await client.resumeTask(target, { ...options, signal: restoreSignal });
    await client.waitForReady(target, options);
    const saved: Buffer[] = [];
    for await (const chunk of guest.readFile(target, sample)) saved.push(chunk);
    assert.equal(Buffer.concat(saved).toString(), "fixture snapshot retained\n");
    console.log(`Controlled rollout preflight: same-name Actor observation, identity=${observation.actorIdentity}, assignment=${observation.assignment}, external=${observation.externalSnapshot}, local=${observation.localSnapshot}, and snapshot file restored after read`);
    // Release the live worker through the normal AX lifecycle before retiring the fixture.
    assert.equal((await client.suspendTask(target, options)).status?.phase, "Suspended");
    const stopped = await substrate.getActor(target);
    assert.equal(stopped?.metadata.uid, live.metadata.uid);
    assert(!stopped?.status.workerAssignment?.workerPodUid, "Restored fixture Actor still owns a worker");
  } finally {
    await client.deleteTask(target);
  }
  assert.equal(await client.getTask(target), undefined);
  assert.equal(await substrate.getActor(target), undefined);

  if (process.env.FIXTURE_NATIVE_WEBTTY === "1") {
    // This disposable Task gets its own generated template, like an older
    // controlled review. It has no pinned companion or developer workspace.
    const dedicated = { atespace: config.ax.atespace, name: `ci-agent-${randomUUID().replaceAll("-", "")}00000000` };
    await client.ensureTask({ apiVersion: "ax.io/v1alpha1", kind: "Task", metadata: dedicated,
      spec: { image: config.ax.image, command: ["sleep", "infinity"], debug: true, ...(placement ? { workerOptIn: placement } : {}) } });
    await client.resumeTask(dedicated, options);
    const ready = await client.waitForReady(dedicated, options);
    assert(!ready.spec.pinnedActorTemplateUid);
    const actor = await substrate.getActor(dedicated);
    assert.equal(actor?.status.state, 2);
    const actorUid = actor?.metadata.uid, actorTemplateUid = actor?.status.currentActorTemplateUid;
    const assignment = actor?.status.workerAssignment;
    assert(actorUid && actorTemplateUid && assignment?.worker?.name && assignment.workerPodUid);
    const workerPodUid = assignment.workerPodUid;
    const worker = await substrate.getWorkerForActor(assignment.worker.name, {
      actor: dedicated, actorUid, actorTemplateUid, workerPodUid,
    });
    assert(worker?.metadata.uid && worker.workerPodUid === workerPodUid);
    const identity = { operationId: randomUUID(), actorUid, actorTemplateUid, workerUid: worker.metadata.uid, workerPodUid };
    const stopped = await client.stopTaskBackend(dedicated, identity);
    assert.deepEqual(stopped, { identity, completed: true });
    assert.deepEqual(await client.readBackendStopReceipt(dedicated, identity), stopped);
    assert.equal(await substrate.getActor(dedicated), undefined);
    assert.deepEqual(await client.retireStoppedTask(dedicated, identity), stopped);
    assert.equal(await client.getTask(dedicated), undefined);
    console.log("Controlled rollout preflight: dedicated generated Task stopped and retired with its exact physical receipt");
  }

  const receiptAddress = process.env.FIXTURE_NATIVE_RECEIPT_ADDRESS;
  assert(receiptAddress && /^127[.]0[.]0[.]1:[0-9]+$/.test(receiptAddress));
  const wire = await fetch(`http://${receiptAddress}/receipt`);
  assert(wire.ok);
  assert.deepEqual(await wire.json(), { responseCount: 0 });
  console.log("Controlled rollout preflight: production configuration, PostgreSQL, Redis AX Control and authenticated read-only Substrate are connected");
} finally {
  await backend?.close();
  substrate.close();
  await prisma.$disconnect();
}
