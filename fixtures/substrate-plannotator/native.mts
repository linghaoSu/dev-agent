// The browser supplies a synthetic pending plan. Actor creation, the lease,
// the router identity and teardown use the same clients as the server.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { PrismaClient } from "../../apps/server/node_modules/@prisma/client/index.js";
import { PrismaActorRunStore } from "../../apps/server/src/runtime/substrate/actor-run-store.ts";
import { SubstrateActorService } from "../../apps/server/src/runtime/substrate/actor-service.ts";
import { createPlanActors, type NativePlanActors } from "../../apps/server/src/runtime/substrate/plannotator-runtime.ts";
import { SubstrateControlClient, type SubstrateMetadata } from "../../packages/runner/src/substrate/control.ts";

const holdMs = 155_000;

export async function nativeFixture(project: NativePlanActors["project"]): Promise<{
  actors: NativePlanActors;
  finish(): Promise<void>;
}> {
  const { GITHUB_ACTIONS, RUNNER_TEMP, KUBECTL_CONTEXT, KUBECONFIG, DATABASE_URL, PLAN_ACTOR_IMAGE } = process.env;
  assert.equal(GITHUB_ACTIONS, "true");
  assert.ok(RUNNER_TEMP);
  assert.equal(KUBECTL_CONTEXT, "kind-substrate-project-tools");
  assert.equal(KUBECONFIG, RUNNER_TEMP + "/project-tools.kubeconfig");
  assert.ok(DATABASE_URL && /^postgresql:\/\/postgres:fixture@127\.0\.0\.1:[0-9]+\/plan_editor$/.test(DATABASE_URL));
  assert.ok(PLAN_ACTOR_IMAGE && /^localhost:5001\/fixture\/plannotator@sha256:[a-f0-9]{64}$/.test(PLAN_ACTOR_IMAGE));

  const identity = RUNNER_TEMP + "/tool-identity";
  const tls = {
    ca: await readFile(identity + "/ca.pem"), cert: await readFile(identity + "/client.pem"),
    key: await readFile(identity + "/client.key"), servername: "atenet-router.ate-system.svc",
  };
  const created: SubstrateMetadata[] = [];
  class ObservedControl extends SubstrateControlClient {
    override async createActor(...args: Parameters<SubstrateControlClient["createActor"]>) {
      const actor = await super.createActor(...args);
      created.push(actor.metadata);
      return actor;
    }
  }
  const control = new ObservedControl({ address: "127.0.0.1:17443", authority: "api.ate-system.svc",
    tokenFile: identity + "/token", caFile: identity + "/ca.pem" });
  const db = new PrismaClient({ datasources: { db: { url: DATABASE_URL } } });
  const runs = new PrismaActorRunStore(db);
  const service = new SubstrateActorService(runs, control);
  let opening: string | undefined;
  let cleanupFailed = false;
  const actors = createPlanActors({
    db, project, control, image: PLAN_ACTOR_IMAGE,
    atespace: "ate-demo-counter", workerSelector: { workload: "counter" },
    actors: {
      async start(plan, signal) {
        assert.equal(opening, undefined, "a browser continuation tried to start another Actor");
        opening = plan.runId;
        // Hold the real, already reserved opening beyond the old 150 s budget.
        // This is a controlled delay, not a measurement of the registry.
        console.log("Plan Actor reserved, delaying native start by", holdMs, "ms");
        await delay(holdMs, undefined, { signal });
        return service.start(plan, signal);
      },
      cleanup: service.cleanup.bind(service),
    },
    async readEndpoint() {
      assert.ok(opening);
      const run = await runs.get(opening);
      assert.equal(run?.progress.state, "running");
      assert.equal(run?.progress.actorUid, created[0]?.uid);
      console.log("Native Actor running with a renewed PostgreSQL lease");
      return { origin: "https://127.0.0.1:18443", tls };
    },
    onCleanupError() { cleanupFailed = true; },
  });

  return {
    actors,
    async finish() {
      try {
        await actors.close();
        assert.equal(cleanupFailed, false, "editor cleanup failed");
        assert.equal(created.length, 1, "expected exactly one successful native CreateActor");
        assert.equal(await db.substrateActorRun.count(), 1, "expected a single lease in the disposable database");
        assert.ok(opening);
        const run = await runs.get(opening);
        assert.ok(run && (run.progress.state === "cleanup" || run.progress.state === "released"));
        const [actor] = created;
        assert.ok(actor?.uid);
        assert.equal(run.progress.actorUid, actor.uid);
        // The Control API can acknowledge DeleteActor before the worker has
        // exited. Only reconcile after an independent read confirms removal.
        const limit = AbortSignal.timeout(45_000);
        while (await control.getActor(actor, limit)) await delay(500, undefined, { signal: limit });
        if (run.progress.state === "cleanup") await service.cleanup(opening, limit);
        assert.equal((await runs.get(opening))?.progress.state, "released");
        const receipt = {
          checkout: process.env.GITHUB_SHA, substrate: process.env.SUBSTRATE_REVISION, image: PLAN_ACTOR_IMAGE,
          sandbox: "gVisor", transport: "router mTLS", controlledDelayMs: holdMs, actorCount: created.length,
          actorRemoved: true, lease: "released", reconciledAfterDelete: run.progress.state === "cleanup",
        };
        await writeFile(RUNNER_TEMP + "/plan-native.json", JSON.stringify(receipt, null, 2));
        console.log("Native editor cleanup", receipt);
      } finally {
        control.close();
        await db.$disconnect();
      }
    },
  };
}
