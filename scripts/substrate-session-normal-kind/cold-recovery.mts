import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { readSubstrateDeploymentConfig } from "../../apps/server/src/runtime/substrate/review-config.ts";
import { PrismaActorRunStore } from "../../apps/server/src/runtime/substrate/actor-run-store.ts";
import type { SessionOpening } from "../../apps/server/src/store.ts";
import { SubstrateControlClient } from "../../packages/runner/src/substrate/control.ts";
import type { startFixtureServices } from "./services.mts";

type Services = Awaited<ReturnType<typeof startFixtureServices>>;

export async function readColdResume(
  services: Services, opening: SessionOpening, configFile: string, signal: AbortSignal,
  onAssigned: () => Promise<void>,
) {
  const { cleanup: { atespace, ...connection } } = await readSubstrateDeploymentConfig(configFile);
  const control = new SubstrateControlClient({ ...connection, rpcTimeoutMs: 5_000 });
  const runs = new PrismaActorRunStore(services.prisma);
  const bind = async () => {
    for (;;) {
      const run = await runs.get(opening.id);
      if (run?.progress.actorUid && run?.progress.policyUid) {
        assert.equal(run.actor.atespace, atespace);
        assert.equal(run.sessionId, opening.id);
        assert.equal(run.taskId, opening.taskId);
        const actor = await control.getActor(run.actor, signal);
        const worker = actor?.status.workerAssignment;
        if (actor && worker?.worker?.name && worker.workerPodUid) {
          assert.equal(actor.metadata.uid, run.progress.actorUid);
          return { run, uid: actor.metadata.uid, worker, node: actor.status.assignedNode, state: actor.status.state };
        }
      }
      await delay(125, undefined, { signal });
    }
  };
  try {
    const assigned = await bind();
    assert.equal(assigned.state, 1, "Read the original worker assignment before the first Resume returns");
    assert.equal(assigned.run.progress.state, "starting");
    await onAssigned();
    for (;;) {
      const recovered = await bind();
      assert.equal(recovered.uid, assigned.uid);
      assert.deepEqual(recovered.worker, assigned.worker);
      assert.equal(recovered.node, assigned.node);
      assert.equal(recovered.run.progress.policyUid, assigned.run.progress.policyUid);
      if (recovered.run.progress.state === "running") {
        assert.equal(recovered.state, 2);
        assert.equal(recovered.run.revision, assigned.run.revision + 2, "One recovery claim followed by one running transition");
        assert.equal((await services.store.getSession(opening.taskId))?.gitlabUserId, opening.gitlabUserId);
        return true;
      }
      await delay(125, undefined, { signal });
    }
  } finally {
    control.close();
  }
}
