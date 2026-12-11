import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { PrismaActorRunStore } from "../../apps/server/src/runtime/substrate/actor-run-store.ts";
import { readSubstrateDeploymentConfig, readSubstrateSessionRouter } from "../../apps/server/src/runtime/substrate/review-config.ts";
import { SessionActorChannel } from "../../apps/server/src/runtime/substrate/session-actor-channel.ts";
import { deriveSessionIngressCapability } from "../../apps/server/src/runtime/substrate/session-boot-proof.ts";
import { SubstrateSessionBootStore } from "../../apps/server/src/runtime/substrate/session-boot-store.ts";
import type { SessionIdleObservation } from "../../apps/server/src/runtime/substrate/session-idle.ts";
import type { SessionOpening } from "../../apps/server/src/store.ts";
import type { startFixtureServices } from "./services.mts";

type Services = Awaited<ReturnType<typeof startFixtureServices>>;

/** Read the same sealed observation used by the ordinary idle monitor, using only the fixture's current owner binding. */
export async function openFixtureActivity(services: Services, opening: SessionOpening, configFile: string) {
  const { session } = await readSubstrateDeploymentConfig(configFile);
  assert.ok(session, "Native Session router configuration is required in this fixture");
  const router = await readSubstrateSessionRouter(session);
  const run = await new PrismaActorRunStore(services.prisma).get(opening.id);
  assert.ok(run?.taskId === opening.taskId && run.sessionId === opening.id && run.progress.actorUid,
    "The live terminal must have its owned Actor binding");
  const actorUid = run.progress.actorUid;
  const boots = new SubstrateSessionBootStore(services.prisma);
  const initial = await boots.current(opening.taskId, opening.id, actorUid);
  assert.ok(initial && initial.gitlabUserId === opening.gitlabUserId);
  const channel = new SessionActorChannel({ endpoint: router.endpoint, binding: {
    atespace: run.actor.atespace, actorName: run.actor.name, actorUid, sessionId: opening.id,
    generation: initial.bootId, capability: deriveSessionIngressCapability(router.capabilitySecret, initial, initial.bootId),
  }, async assertAccess(operation) {
    assert.equal(operation, "activity");
    const [current, boot] = await Promise.all([services.store.getSession(opening.taskId), boots.current(opening.taskId, opening.id, actorUid)]);
    assert.ok(current?.id === opening.id && current.createdAt === opening.createdAt && current.status === "OPEN" &&
      current.gitlabUserId === initial.gitlabUserId && Date.parse(current.expiresAt) > Date.now() && boot?.bootId === initial.bootId,
    "The fixture's read-only observation lost its exact owner/Actor assertion");
  } });
  let last: SessionIdleObservation | undefined;
  return {
    get last() { return last && { main: last.main, descendants: last.descendants, pendingInput: last.pendingInput, sequence: last.sequence }; },
    async waitFor(matches: (activity: SessionIdleObservation) => boolean, signal: AbortSignal) {
      for (;;) {
        last = await channel.activity(signal);
        if (matches(last)) return last;
        await delay(250, undefined, { signal });
      }
    },
    close() { channel.close(); },
  };
}
