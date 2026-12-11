import assert from "node:assert/strict";
import {
  SubstrateControlClient, SubstrateControlError, type SubstrateActor, type SubstrateRef,
} from "../../packages/runner/src/substrate/control.ts";

const atespace = "ci-agent-smoke";
const templateRef = { atespace, name: "capacity-template" };
const api = new SubstrateControlClient({
  address: "127.0.0.1:18443", authority: "api.ate-system.svc", caFile: process.env.SMOKE_CA,
  tokenFile: process.env.SMOKE_TOKEN, rpcTimeoutMs: 180_000,
});
const created: SubstrateActor[] = [];
async function create(name: string) {
  const actor = await api.createActor({ metadata: { atespace, name }, actorTemplate: templateRef });
  created.push(actor);
  assert.equal(actor.status.state, 4, "New Actor is suspended before scheduling");
  assert.ok(actor.metadata.uid);
  return actor;
}

async function running(actor: SubstrateActor) {
  const { metadata: { atespace, name, uid } } = actor;
  const { actor: current } = await api.resumeActor({ atespace, name });
  assert.equal(current.metadata.uid, uid);
  assert.equal(current.status.state, 2);
  assert.ok(current.status.workerAssignment?.workerPodUid);
  return current;
}

async function assertSameWorker(actor: SubstrateActor, ref: SubstrateRef) {
  const current = await api.getActor(ref);
  assert.equal(current?.metadata.uid, actor.metadata.uid);
  assert.equal(current?.status.state, 2);
  assert.deepEqual(current?.status.workerAssignment, actor.status.workerAssignment);
}

try {
  await api.createActorTemplate({
    metadata: templateRef,
    workerSelector: { matchLabels: { "proof.ci-agent.dev/role": "capacity" } },
    resources: { limits: { cpuMillicores: "500", memoryBytes: "268435456" } },
    snapshotConfig: { preferredFidelity: 1, goldenSnapshotConfig: { mode: 2 } },
    containers: [{
      name: "capacity",
      image: "docker.io/library/node@sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498",
      command: ["/usr/local/bin/node", "-e", "setInterval(() => {}, 30000)"],
    }],
  });
  const first = await running(await create("capacity-first"));
  const sibling = await running(await create("capacity-sibling"));
  const waiting = await create("capacity-waiting");
  const firstWorker = first.status.workerAssignment?.workerPodUid;
  assert.equal(sibling.status.workerAssignment?.workerPodUid, firstWorker, "Two Actors occupy the same worker");

  await assert.rejects(api.resumeActor(waiting.metadata),
    error => error instanceof SubstrateControlError && error.code === 8, "Third Actor exceeds CPU capacity");
  const blocked = await api.getActor(waiting.metadata);
  assert.ok(blocked);
  assert.equal(blocked.metadata.uid, waiting.metadata.uid);
  assert.equal(blocked.status.state, 4);
  assert.ok(!blocked.status.workerAssignment?.workerPodUid);

  await api.deleteActor(first.metadata);
  assert.equal(await api.getActor(first.metadata), undefined);
  await assertSameWorker(sibling, sibling.metadata);
  const admitted = await running(waiting);
  assert.equal(admitted.status.workerAssignment?.workerPodUid, firstWorker);
  await assertSameWorker(sibling, sibling.metadata);
  console.log(JSON.stringify({
    event: "multi-actor-worker-capacity-confirmed", workerPodUid: firstWorker,
    cancelledActorUid: first.metadata.uid, siblingActorUid: sibling.metadata.uid,
    admittedActorUid: admitted.metadata.uid, exhaustedCode: 8, siblingStayedRunning: true,
  }));
} finally {
  try {
    for (const actor of created) {
      const current = await api.getActor(actor.metadata);
      if (current) {
        assert.equal(current.metadata.uid, actor.metadata.uid);
        await api.deleteActor(current.metadata);
      }
    }
    const template = await api.getActorTemplate(templateRef);
    if (template) await api.deleteActorTemplate(template.metadata);
  } finally { api.close(); }
}
