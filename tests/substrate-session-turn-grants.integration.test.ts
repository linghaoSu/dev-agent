import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { SubstrateSessionModelStore } from "../apps/server/src/runtime/substrate/session-model-store.ts";
import { SessionTurnGrants } from "../apps/server/src/runtime/substrate/session-turn-grants.ts";
import { SubstrateSessionIdleStore } from "../apps/server/src/runtime/substrate/session-idle-store.ts";
import { deriveTestDatabaseUrl, requireSafeTestDatabaseUrl, resetPrismaDatabase, truncateAllTables } from "./helpers/test-database.ts";

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;
type Db = ConstructorParameters<typeof SubstrateSessionModelStore>[0] & Parameters<typeof truncateAllTables>[0] & {
  $queryRawUnsafe<T>(query: string): Promise<T>;
  $executeRawUnsafe(query: string, ...params: unknown[]): Promise<number>;
  $disconnect(): Promise<void>;
};

const minute = 60_000;

integration("Private turn reservation for a live Substrate Session", () => {
  let url: string;
  let db: Db, other: Db;
  beforeAll(async () => {
    url = deriveTestDatabaseUrl(requireSafeTestDatabaseUrl(), "sub_turn_grants");
    await resetPrismaDatabase(url);
  }, 120_000);
  beforeEach(async () => {
    const modulePath = "../apps/server/node_modules/@prisma/client/index.js";
    const { PrismaClient } = await import(modulePath);
    db = new PrismaClient({ datasources: { db: { url } } });
    other = new PrismaClient({ datasources: { db: { url } } });
    await truncateAllTables(db);
  });
  afterEach(async () => {
    await Promise.all([db?.$disconnect(), other?.$disconnect()]);
  });

  async function fixture() {
    const [clock] = await db.$queryRawUnsafe<Array<{ now: Date }>>(`SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now`);
    const now = clock!.now.getTime();
    const binding = {
      taskId: randomUUID(), sessionId: randomUUID(), openedAt: new Date(now).toISOString(), gitlabUserId: 7,
      projectId: 42, mergeRequestIid: 9, generation: 1, headSha: "a".repeat(40), inputRevision: 0,
      actorUid: randomUUID(), bootId: randomUUID(), runOwner: randomUUID(), credentialId: "fixture-credential",
      expiresAt: now + 15 * minute, authorizedUntil: now + 10 * minute,
    };
    const { sessionId, taskId, gitlabUserId, headSha, actorUid, credentialId, projectId, mergeRequestIid } = binding;
    const reviewId = randomUUID();
    await db.$transaction(async tx => {
      await tx.task.create({ data: { id: taskId, trigger: "SLASH_REVIEW", agent: "codex", status: "COMPLETED",
        projectId, projectPath: "test/project", mergeRequestIid, generation: 1, headSha, dedupeKey: "fixture",
        payloadJson: { runnerSubstrateReview: true }, substrateReviewRunId: reviewId } });
      await tx.agentSession.create({ data: { id: sessionId, taskId, createdAt: new Date(now), expiresAt: new Date(binding.expiresAt),
        agent: "codex", status: "OPEN", gitlabUserId } });
      await tx.mergeRequestLifecycle.create({ data: { key: "fixture", projectId, mergeRequestIid, status: "OPEN",
        generation: 1, headSha, workspacePath: "", containerId: "" } });
      await tx.agentCredential.create({ data: { id: credentialId, ownerGitlabUserId: gitlabUserId,
        ownerUsername: "fixture", label: "fixture", agent: "codex", method: "oauth" } });
      await tx.substrateReviewReceipt.create({ data: { runId: reviewId, taskId, targetSha: headSha, input: {},
        result: { status: "completed" }, managerKey: "fixture" } });
      await tx.substrateActorRun.create({ data: { runId: sessionId, sessionId, taskId, actorUid, actorName: "fixture",
        atespace: "test", sessionBootId: binding.bootId, targetSha: headSha, templateSpace: "test",
        templateName: "fixture", templateVersion: "fixture", planHash: "fixture", state: "running" } });
    });
    const models = new SubstrateSessionModelStore(db);
    expect(await models.stage({ sessionId, taskId, gitlabUserId, targetSha: headSha,
      model: "fixture", credentialId, authorizedUntil: new Date(binding.authorizedUntil) })).toBe(true);
    expect(await new SubstrateSessionIdleStore(db).claim(binding, binding.bootId, minute)).toBe(true);
    const pin = { binding, approvalId: randomUUID(), threadId: randomUUID(), turnId: randomUUID(),
      digest: "d".repeat(64), confirmBefore: Date.now() + minute };
    return { pin, models, store: new SessionTurnGrants(db), peer: new SessionTurnGrants(other) };
  }

  const note = { noteId: 42, noteDigest: "b".repeat(64) };
  const signal = new AbortController().signal;

  it("serializes two confirmations and two different notes across replicas without granting the second note access", async () => {
    const { pin, models, store, peer } = await fixture();
    const second = { ...pin, approvalId: randomUUID() };
    const result = await Promise.all([store.reserve(pin, signal), peer.reserve(second, signal)]);
    expect(result.filter(Boolean)).toHaveLength(1);
    const { binding, approvalId, threadId, turnId, digest } = result[0] ? pin : second;
    const competing = { ...note, noteId: 43 };
    const bound = await Promise.all([store.bind(binding, approvalId, note, signal), peer.bind(binding, approvalId, competing, signal)]);
    expect(bound.filter(Boolean)).toEqual([{ threadId, turnId, digest }]);
    const winner = bound[0] ? note : competing;
    expect(await store.abandon(binding.sessionId, approvalId)).toBe(false);
    expect(await peer.bind(binding, approvalId, winner, signal)).toEqual({ threadId, turnId, digest });
    expect(await store.bind(binding, approvalId, { ...winner, noteDigest: "e".repeat(64) }, signal)).toBeUndefined();
    const model = await models.active({ uid: binding.actorUid, name: "fixture", atespace: "test" });
    expect(model?.credentialId).toBe(binding.credentialId);
    expect(model).not.toHaveProperty("turnGrant");
    const task = await db.$transaction(tx => tx.task.findUniqueOrThrow({ where: { id: binding.taskId } }));
    expect(task.payloadJson).toEqual({ runnerSubstrateReview: true });
    const stored = await db.$transaction(tx => tx.substrateSessionModel.findUniqueOrThrow({ where: { sessionId: binding.sessionId } }));
    expect(stored.turnGrant).toEqual({ binding, approvalId, threadId, turnId, digest, note: winner });
  });

  it("rejects stale confirmation, cancellation, unexpected text and stale cleanup without extending the grant", async () => {
    const { pin, store, peer } = await fixture();
    const { binding, approvalId } = pin;
    expect(await store.reserve({ ...pin, confirmBefore: Date.now() - 1 }, signal)).toBe(false);
    expect(await store.reserve(pin, AbortSignal.abort())).toBe(false);
    const invalid = { ...pin, prompt: "synthetic" };
    expect(await store.reserve(invalid, signal)).toBe(false);
    expect(await store.reserve(pin, signal)).toBe(true);
    expect(await peer.bind(binding, approvalId, note, AbortSignal.abort())).toBeUndefined();
    expect(await peer.abandon(binding.sessionId, approvalId)).toBe(true);
    expect(await store.reserve(pin, signal)).toBe(false);
    expect(await store.bind(binding, approvalId, note, signal)).toBeUndefined();
    const next = { ...pin, approvalId: randomUUID() };
    expect(await store.reserve(next, signal)).toBe(true);
    expect(await peer.clear(binding.sessionId, approvalId)).toBe(false);
    expect(await peer.bind(binding, next.approvalId, note, signal)).toMatchObject({ digest: pin.digest });
  });

  it("waits for an ambiguous reservation commit before checking its confirmation UUID", async () => {
    const { pin, store, peer } = await fixture();
    const { binding, approvalId, threadId, turnId, digest } = pin;
    let withdrawal!: Promise<boolean>;
    await db.$transaction(async tx => {
      await tx.substrateSessionModel.update({
        where: { sessionId: binding.sessionId }, data: { turnGrant: { binding, approvalId, threadId, turnId, digest } },
      });
      withdrawal = peer.abandon(binding.sessionId, approvalId);
      await vi.waitFor(async () => {
        const [row] = await tx.$queryRaw<{ blocked: boolean }[]>`
          SELECT EXISTS(SELECT 1 FROM pg_locks
            WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))) AS blocked`;
        expect(row?.blocked).toBe(true);
      }, { timeout: 3000 });
    });
    expect(await withdrawal).toBe(true);
    expect(await store.bind(binding, approvalId, note, signal)).toBeUndefined();
    expect(await store.reserve({ ...pin, approvalId: randomUUID() }, signal)).toBe(true);
  });

  it("lets a new foreground lease replace a crashed opening without reviving its approval", async () => {
    const { pin, store, peer } = await fixture();
    const { binding, approvalId } = pin;
    expect(await store.reserve(pin, signal)).toBe(true);
    await db.$executeRawUnsafe(`UPDATE "SubstrateSessionIdle" SET "runClaimUntil" = '2001-01-01'`);
    const resumed = { ...binding, runOwner: randomUUID() };
    expect(await new SubstrateSessionIdleStore(other).claim(resumed, binding.bootId, minute)).toBe(true);
    expect(await peer.bind(binding, approvalId, note, signal)).toBeUndefined();
    expect(await peer.bind(resumed, approvalId, note, signal)).toBeUndefined();
    const fresh = { ...pin, binding: resumed, approvalId: randomUUID() };
    expect(await peer.reserve(fresh, signal)).toBe(true);
    expect(await store.abandon(binding.sessionId, approvalId)).toBe(false);
    expect(await peer.bind(resumed, fresh.approvalId, note, signal)).toMatchObject({ turnId: pin.turnId });
  });

  it("can rotate a lost approval once, but never replace an already-bound note", async () => {
    const { pin, store, peer } = await fixture();
    const { binding, approvalId } = pin;
    const changed = { ...pin, approvalId: randomUUID() };
    expect(await store.reserve(pin, signal)).toBe(true);
    expect(await peer.reserve(changed, signal, randomUUID())).toBe(false);
    expect(await peer.reserve(changed, signal, approvalId)).toBe(true);
    expect(await store.abandon(binding.sessionId, approvalId)).toBe(false);
    expect(await store.bind(binding, approvalId, note, signal)).toBeUndefined();
    expect(await store.bind(binding, changed.approvalId, note, signal)).toMatchObject({ turnId: pin.turnId });
    expect(await peer.reserve({ ...pin, approvalId: randomUUID() }, signal, changed.approvalId)).toBe(false);
    expect(await store.bind(binding, changed.approvalId, note, signal)).toMatchObject({ turnId: pin.turnId });
  });

  it.each([
    `UPDATE "Task" SET "payloadJson" = '{}'`,
    `UPDATE "MergeRequestLifecycle" SET generation = 2`,
    `UPDATE "MergeRequestLifecycle" SET "headSha" = 'moved'`,
    `UPDATE "AgentSession" SET status = 'CLOSED'`,
    `UPDATE "AgentSession" SET "gitlabUserId" = 8`,
    `UPDATE "AgentCredential" SET "ownerGitlabUserId" = 8`,
    `UPDATE "AgentCredential" SET "disabledReason" = 'manual'`,
    `UPDATE "SubstrateSessionModel" SET "authorizedUntil" = '2001-01-01'`,
    `UPDATE "SubstrateActorRun" SET "sessionBootId" = 'restarted'`,
    `UPDATE "SubstrateActorRun" SET state = 'released'`,
    `UPDATE "SubstrateSessionIdle" SET "runOwner" = 'other'`,
    `UPDATE "SubstrateSessionIdle" SET "runClaimUntil" = '2001-01-01'`,
    `UPDATE "SubstrateSessionIdle" SET "suspendReservation" = 'pending'`,
    `UPDATE "SubstrateSessionIdle" SET "checkpointJson" = "checkpointJson" || '{"inputRevision":1}'`,
  ])("rechecks the live identity on a repeated note after %s", async sql => {
    const { pin, store, peer } = await fixture();
    expect(await store.reserve(pin, signal)).toBe(true);
    expect(await peer.bind(pin.binding, pin.approvalId, note, signal)).toMatchObject({ digest: pin.digest });
    expect(await db.$executeRawUnsafe(sql)).toBe(1);
    expect(await store.bind(pin.binding, pin.approvalId, note, signal)).toBeUndefined();
  });
});
