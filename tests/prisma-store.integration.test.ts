import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { crc32, deflateSync, gzipSync } from "node:zlib";
import { afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import Fastify from "fastify";

import { createProjectEnvironment } from "../apps/server/src/project-environment.ts";
import { CODEX_USAGE_V2_LOG, codexUsageBaselineLog, parseAgentTranscript } from "../packages/shared/src/agent-transcript.ts";
import { loadConfig } from "../apps/server/src/config.ts";
import { moduleTaskConsoleHooks } from "../apps/server/src/modules/index.ts";
import { moduleRetryReviewStore } from "../apps/server/src/modules/index.ts";
import { waitForReviewStore } from "../apps/server/src/runtime/substrate/review-store-consumer.ts";
import { reviewStoreFor, type ReviewStoreRecipe } from "../apps/server/src/runtime/substrate/review-store-runtime.ts";
import { createReviewViewHoverPrewarmTask, ensureReviewViewHoverTask } from "../apps/server/src/modules/review-view/hover-task.ts";
import { taskEnqueuePort } from "../apps/server/src/module-ports.ts";
import { fileReviewViewHoverDiffStore } from "../apps/server/src/modules/review-view/hover-diff-store.ts";
import { postgresReviewViewHoverDiffStore } from "../apps/server/src/modules/review-view/hover-diff-postgres.ts";
import { reviewViewAskSelection } from "../apps/server/src/modules/review-view/ask-selection.ts";
import { setOauthUser, type AuthenticatedGitLabUser } from "../apps/server/src/http/gitlab-user-auth.ts";
import { registerTaskDetailRoutes } from "../apps/server/src/http/task-detail.ts";
import { registerProjectTestEgressRoutes } from "../apps/server/src/http/project-test-egress.ts";
import { registerRequestGuards } from "../apps/server/src/http/request-guards.ts";
import type { ProjectTestEgressDb } from "../apps/server/src/project-test-egress.ts";
import { createRouteAccess } from "../apps/server/src/http/route-access.ts";
import { registerSubstrateWorkers } from "../apps/server/src/http/substrate-workers.ts";
import { workerPoolSource, type NativeWorkers } from "../apps/server/src/runtime/substrate/worker-pool.ts";
import { cancelTaskIfActive } from "../apps/server/src/http/task-enqueue.ts";
import { cancelledProjectSlot, enqueueProjectSlot, LIMITED_RUN_PREFIX } from "../apps/server/src/project-capacity.ts";
import { isPinnedSubstrateReview } from "../apps/server/src/runner-route.ts";
import { attachReservedPlanStatusNote } from "../apps/server/src/http/plan-chain.ts";
import { composePrivateReviewQuestions } from "../apps/server/src/modules/review-view/private-question-composition.ts";
import { parseReviewQuestionImages, readReviewQuestionImages, sealReviewQuestionImages } from "../apps/server/src/review-question-images.ts";
import { postgresSubstrateQuestions } from "../apps/server/src/modules/review-view/substrate-question-postgres.ts";
import { privateQuestionCancellation, postgresDockerPrivateQuestionGrants, postgresDockerPrivateQuestionReceipts, postgresPrivateQuestionTasks } from "../apps/server/src/modules/review-view/question-task-postgres.ts";
import { buildPrivateReviewQuestionPrompt } from "../apps/server/src/review-question-prompt.ts";
import { postgresReviewViewQuestions } from "../apps/server/src/modules/review-view/ask-store-postgres.ts";
import { purgeHistoricalReviewViewHovers } from "../apps/server/src/modules/review-view/hover.ts";
import { PrismaTaskStore, type PrismaTaskStoreClient } from "../apps/server/src/prisma-store.ts";
import { PLAN_STARTUP_MS, planActorKey, renewPlanEditor, reservePlanEditor } from "../apps/server/src/runtime/substrate/plannotator-lease.ts";
import { SubstrateActorService } from "../apps/server/src/runtime/substrate/actor-service.ts";
import { PrismaActorRunStore } from "../apps/server/src/runtime/substrate/actor-run-store.ts";
import { holdSubstrateSessionTeardown } from "../apps/server/src/runtime/substrate/session-teardown.ts";
import { createSubstrateActorReaper, createSubstrateActorSweep } from "../apps/server/src/runtime/substrate/actor-reaper.ts";
import { SubstrateSessionCheckoutStore } from "../apps/server/src/runtime/substrate/session-checkout.ts";
import { SubstrateDependencyScanReceipts } from "../apps/server/src/runtime/substrate/dependency-scan-receipt.ts";
import { SubstrateReviewIndexReceipts } from "../apps/server/src/runtime/substrate/review-index-receipt.ts";
import { SubstrateSessionModelStore } from "../apps/server/src/runtime/substrate/session-model-store.ts";
import { hoverPreparedCacheKey, SubstrateHoverPreparedCache } from "../apps/server/src/runtime/substrate/hover-prepared-cache.ts";
import { SubstrateViewPrewarmReceipts } from "../apps/server/src/runtime/substrate/view-prewarm-receipt.ts";
import { SubstrateViewHoverReceipts } from "../apps/server/src/runtime/substrate/view-hover-receipt.ts";
import { parseSubstrateViewHoverInput, parseSubstrateViewHoverResult, supportsGoHover } from "../apps/server/src/modules/review-view/hover-workload-contract.ts";
import { SubstrateReviewReceipts, substrateViewRoundRunId, type SubstrateReviewResult } from "../apps/server/src/runtime/substrate/review-receipt.ts";
import { SubstrateViewDiffReceipts } from "../apps/server/src/runtime/substrate/view-diff-receipt.ts";
import { writeReviewModelUsage } from "../apps/server/src/runtime/substrate/review-usage.ts";
import { createNativePlaywrightPreview } from "../apps/server/src/runtime/substrate/browser-preview.ts";
import { createTestEgressRequests } from "../apps/server/src/runtime/substrate/test-egress-requests.ts";
import { nativePreviewNonceHeader } from "../apps/server/src/runtime/substrate/browser-preview-intake.ts";
import { registerSubstrateReviewIntake, SUBSTRATE_REVIEW_AUDIENCE, substrateActorVerifier } from "../apps/server/src/runtime/substrate/review-intake.ts";
import { registerSubstrateAgyOAuth } from "../apps/server/src/runtime/substrate/agy-oauth-intake.ts";
import { signedReviewActor } from "./helpers/signed-substrate-actor.ts";
import { substrateReviewLog } from "../apps/server/src/runtime/substrate/review-dispatch.ts";
import { applyReviewAutoResolve, resolvedDiscussionsOfLogs } from "../apps/server/src/review-auto-resolve.ts";
import { reconcileOpenMergeRequestLifecycles, reconcileReportRetries } from "../apps/server/src/reconciliation.ts";
import type { AuditAction, CreateTaskInput } from "../apps/server/src/store.ts";
import type { DiffSnapshot, Task } from "../packages/shared/src/index.ts";
import { createTaskRedactor, parseAgentTokenUsage } from "../packages/shared/src/index.ts";
import { defineDependencyStoreContract } from "./helpers/dependency-store-contract.ts";
import type { LatestHeadTaskStore } from "./helpers/task-store-contract.ts";
import { defineProfileStoreContract } from "./helpers/profile-store-contract.ts";
import { deriveTestDatabaseUrl, requireSafeTestDatabaseUrl, resetPrismaDatabase, truncateAllTables } from "./helpers/test-database.ts";

/**
 * PrismaTaskStore behaviour cases on a real PostgreSQL, moved here batch by
 * batch from the in-memory fake Prisma client in tests/prisma-store.test.ts
 * (consolidation plan 1.4). They only write through the store and read back,
 * so the database replaces the fake without changing a single assertion.
 * Transaction retry cases live in tests/prisma-store-retry.integration.test.ts.
 */

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const describePrisma = testDatabaseUrl ? describe : describe.skip;
const prismaClientModule = "../apps/server/node_modules/@prisma/client/index.js";

type PrismaClientForTest = PrismaTaskStoreClient & ProjectTestEgressDb & ConstructorParameters<typeof PrismaActorRunStore>[0]
  & Parameters<typeof createSubstrateActorSweep>[0] & ConstructorParameters<typeof SubstrateReviewReceipts>[0]
  & Parameters<typeof writeReviewModelUsage>[0] & Parameters<typeof createProjectEnvironment>[0]
  & ConstructorParameters<typeof SubstrateViewPrewarmReceipts>[0] & ConstructorParameters<typeof SubstrateHoverPreparedCache>[0] & {
  $disconnect(): Promise<void>;
  $executeRawUnsafe(query: string, ...values: unknown[]): Promise<number>;
  $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
};
type PrismaClientConstructorForTest = new (options: { datasources: { db: { url: string } } }) => PrismaClientForTest;

// This file owns its database. Give the one-time migration its own setup
// budget; each test still truncates the tables using its own client.
let preparedDatabaseUrl: string | undefined;
const openClients: PrismaClientForTest[] = [];

if (testDatabaseUrl) {
  beforeAll(async () => {
    const databaseUrl = deriveTestDatabaseUrl(requireSafeTestDatabaseUrl({ databaseUrl: testDatabaseUrl }), "prisma_store");
    await resetPrismaDatabase(databaseUrl);
    preparedDatabaseUrl = databaseUrl;
  }, 120_000);
}

async function freshPrismaClient(options: { truncate: boolean } = { truncate: true }): Promise<PrismaClientForTest> {
  if (!preparedDatabaseUrl) throw new Error("Prisma store test database was not prepared");
  const databaseUrl = preparedDatabaseUrl;
  const { PrismaClient } = await import(prismaClientModule) as { PrismaClient: PrismaClientConstructorForTest };
  const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
  openClients.push(prisma);
  if (options.truncate) await truncateAllTables(prisma);
  return prisma;
}

afterEach(async () => {
  await Promise.all(openClients.splice(0).map((client) => client.$disconnect()));
});

describePrisma("receiver comparison", () => {
  it("reads only observed receipts for the exact configured project and ignores private questions", async () => {
    const { receiverSamples } = await import("../apps/server/src/runtime/substrate/check-receiver.ts");
    const db = await freshPrismaClient();
    const store = new PrismaTaskStore(db);
    const project = { id: 19, pathWithNamespace: "synthetic/target" };
    const create = async (iid: number, hidden: boolean) => {
      const task = await store.createTask({ agent: "codex", trigger: "SLASH_REVIEW", project,
        mergeRequest: { iid, sourceBranch: "feature", targetBranch: "main" }, payload: { runnerSubstrateReview: true } });
      await db.task.update({ where: { id: task.id }, data: { status: "COMPLETED", startedAt: new Date(1000 * iid), privateReviewQuestion: hidden } });
      return task.id;
    };
    const id = await create(1, false);
    const receipt = (taskId: string, projectId: number, result: string) => store.createAuditEvent({
      action: "execution_receipt", source: "system", taskId, projectId, result, detail: "a".repeat(64),
    });
    await receipt(id, 20, "substrate");
    await receipt(await create(2, true), 19, "substrate");
    expect((await receiverSamples(db, [{ project }])).size).toBe(0);
    await receipt(id, 19, "docker");
    expect((await receiverSamples(db, [{ project }])).get(19)?.backend).toBe("docker");
    expect((await receiverSamples(db, [{ project: { ...project, pathWithNamespace: "renamed/target" } }])).size).toBe(0);
    expect((await store.getTask(id))?.status).toBe("COMPLETED");
  });
});

describePrisma("native Plannotator Actor reservations", () => {
  const expiredStartupSeconds = PLAN_STARTUP_MS / 1000 + 16;
  const actorTemplate = { name: "ci-plannotator-test", atespace: "ci" };
  const scope = { artifactId: randomUUID(), projectId: 7, gitlabUserId: 8, planHash: "a".repeat(64) };
  const version = "b".repeat(40);
  it("serializes first opens, excludes active editors from generic orphan cleanup, and retires a crashed owner by UID", async () => {
    const db = await freshPrismaClient();
    const other = await freshPrismaClient({ truncate: false });
    const results = await Promise.allSettled([db, other].map(client => reservePlanEditor(client, scope, actorTemplate, version)));
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    const first = results.find(r => r.status === "fulfilled");
    if (first?.status !== "fulfilled") throw new Error("missing reservation");
    const { plan } = first.value;
    const { runId, taskId } = plan;
    expect(taskId).toBe(planActorKey("ci", scope));
    expect(taskId).not.toContain(scope.artifactId);
    const runs = new PrismaActorRunStore(db);
    const sweep = () => createSubstrateActorSweep(db, { cleanup }, "ci", vi.fn())(new AbortController().signal);
    const actorUid = randomUUID();
    const cleanup = vi.fn(async (id: string) => {
      const r = await runs.get(id);
      expect(r?.progress.actorUid).toBe(actorUid);
      return r && runs.compareAndSet(id, r.revision, { state: "released", actorUid });
    });
    await sweep();
    expect((await runs.get(runId))?.progress.state).toBe("planned");
    const stored = await runs.get(runId);
    const control = { getActor: vi.fn(async () => { throw new Error("fixture interruption"); }) };
    const actors = new SubstrateActorService(runs, control as never);
    await expect(actors.start(plan)).rejects.toThrow("fixture interruption");
    expect(stored?.actorTemplate).toEqual(plan.actorTemplate);
    expect((await runs.get(runId))?.progress.state).toBe("creating");
    await db.substrateActorRun.update({ where: { runId }, data: { state: "starting", actorUid, policyUid: randomUUID() } });
    expect(await renewPlanEditor(db, plan, randomUUID())).toBe(false);
    expect(await renewPlanEditor(db, plan, actorUid)).toBe(true);
    await expect(reservePlanEditor(other, scope, actorTemplate, version)).rejects.toThrow("busy");
    await sweep();
    expect(cleanup).not.toHaveBeenCalled();
    await db.$executeRawUnsafe('UPDATE "SubstrateActorRun" SET "updatedAt" = CURRENT_TIMESTAMP - interval \'31 seconds\' WHERE "runId" = $1', runId);
    expect(await renewPlanEditor(db, plan, actorUid)).toBe(false);
    const next = await reservePlanEditor(other, scope, actorTemplate, version);
    expect(next.retired).toEqual([runId]);
    expect(next.plan.runId).not.toBe(runId);
    expect(await renewPlanEditor(db, plan, actorUid)).toBe(false);
    await sweep();
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect((await runs.get(runId))?.progress.state).toBe("released");
    expect((await runs.get(next.plan.runId))?.progress.state).toBe("planned");
  });

  it("protects a cold pull through the owner's cleanup grace but sweeps an abandoned startup without a reopen", async () => {
    const db = await freshPrismaClient();
    const { plan } = await reservePlanEditor(db, scope, actorTemplate, version);
    const actorUid = randomUUID();
    await db.substrateActorRun.update({ where: { runId: plan.runId }, data: { state: "starting", actorUid, policyUid: randomUUID() } });
    const age = (seconds: number) => db.$executeRawUnsafe(`UPDATE "SubstrateActorRun"
      SET "createdAt" = (clock_timestamp() AT TIME ZONE 'UTC') - $1::double precision * interval '1 second'
      WHERE "runId" = $2`, seconds, plan.runId);
    const cleanup = vi.fn(async () => undefined);
    const sweep = createSubstrateActorSweep(db, { cleanup }, "ci", vi.fn());
    await age(PLAN_STARTUP_MS / 1000 + 1);
    await sweep(new AbortController().signal);
    expect(cleanup).not.toHaveBeenCalled();
    await expect(reservePlanEditor(db, scope, actorTemplate, version)).rejects.toThrow("busy");
    await age(expiredStartupSeconds);
    await sweep(new AbortController().signal);
    expect(cleanup).toHaveBeenCalledWith(plan.runId, expect.anything());
    expect(await renewPlanEditor(db, plan, actorUid)).toBe(false);
  });

  it("isolates owner, artifact, pool, project and revision, with fixed startup and lifetime bounds", async () => {
    const db = await freshPrismaClient();
    const scopes = [scope, { ...scope, artifactId: randomUUID() }, { ...scope, gitlabUserId: 9 },
      { ...scope, planHash: "c".repeat(64) }, { ...scope, projectId: 4 }];
    const reservations = await Promise.all(scopes.map(s => reservePlanEditor(db, s, actorTemplate, version)));
    expect(new Set(reservations.map(r => r.plan.taskId)).size).toBe(scopes.length);
    const { plan } = reservations[0]!;
    expect(planActorKey("other", scope)).not.toBe(plan.taskId);
    await db.$executeRawUnsafe(`UPDATE "SubstrateActorRun"
      SET "createdAt" = CURRENT_TIMESTAMP - $1::double precision * interval '1 second'
      WHERE "runId" = $2`, expiredStartupSeconds, plan.runId);
    const { plan: next } = await reservePlanEditor(db, scope, actorTemplate, version);
    expect((await new PrismaActorRunStore(db).get(plan.runId))?.progress.state).toBe("released");
    const actorUid = randomUUID();
    await db.substrateActorRun.update({ where: { runId: next.runId }, data: { actorUid, state: "running", createdAt: new Date(0) } });
    expect(await renewPlanEditor(db, next, actorUid)).toBe(false);
    const cleanup = vi.fn(async () => undefined);
    await createSubstrateActorSweep(db, { cleanup }, "ci", vi.fn())(new AbortController().signal);
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(cleanup).toHaveBeenCalledWith(next.runId, expect.anything());
  });
});

describePrisma("scoped run preferences", () => {
  it.each([
    { scopeKind: "group", scopeRef: "fe/team" },
    { scopeKind: "project", scopeRef: "7" },
  ] as const)("merges concurrent edits on create and update for $scopeKind without reverting another field", async scope => {
    const one = new PrismaTaskStore(await freshPrismaClient());
    const two = new PrismaTaskStore(await freshPrismaClient({ truncate: false }));
    await Promise.all([
      one.upsertRunPreference(scope, { perAgent: { codex: { effort: "high" } } }),
      two.upsertRunPreference(scope, { perAgent: { codex: { model: "gpt-5" } } }),
    ]);
    expect((await one.getRunPreference(scope))?.perAgent?.codex).toEqual({ model: "gpt-5", effort: "high" });
    await Promise.all([
      one.upsertRunPreference(scope, { perAgent: { codex: { model: null } } }),
      two.upsertRunPreference(scope, { defaultAgent: "claude" }),
    ]);
    expect(await one.getRunPreference(scope)).toMatchObject({ defaultAgent: "claude", perAgent: { codex: { effort: "high" } } });
    expect((await two.getRunPreference(scope))?.perAgent?.codex).not.toHaveProperty("model");
  });
});

describePrisma("Substrate Actor run reservations", () => {
  const intent = {
    runId: "review-actor-run-1", taskId: "review-task-1",
    actor: { atespace: "ci", name: "review-actor-1" },
    actorTemplate: { atespace: "ci", name: "review-codex-v1" },
    planHash: "plan-hash", templateVersion: "v1", targetSha: "head-sha",
  };

  it("shares an identical reservation and protects the immutable launch inputs", async () => {
    const store = new PrismaActorRunStore(await freshPrismaClient());
    const reopened = new PrismaActorRunStore(await freshPrismaClient({ truncate: false }));
    const planned = { ...intent, revision: 0, progress: { state: "planned" } };
    await expect(Promise.all([store.reserve(intent), reopened.reserve(intent)])).resolves.toEqual([planned, planned]);
    await expect(reopened.reserve({ ...intent, targetSha: "changed-head" })).rejects.toThrow("conflicts");
    await expect(reopened.reserve({ ...intent, runId: "review-actor-run-2" })).rejects.toThrow("conflicts");
    expect(await reopened.get(intent.runId)).toEqual(planned);
  });

  it("does not report an old slash review into a reopened generation even at the same HEAD", async () => {
    const tasks = new PrismaTaskStore(await freshPrismaClient());
    const project = { id: 9, pathWithNamespace: "sample/first-slash" };
    const headSha = "a".repeat(40);
    const task = await tasks.createTask({ trigger: "SLASH_REVIEW", agent: "codex", project,
      mergeRequest: { iid: 17, sourceBranch: "topic", targetBranch: "main" },
      generation: 1, headSha, payload: { runnerSubstrateReview: true } });
    await tasks.updateTask(task.id, { status: "RUNNING", runOwner: "owner", runClaimUntil: "2100-01-01T00:00:00.000Z" });
    const reopened = await tasks.upsertMergeRequestLifecycle({ projectId: project.id, mergeRequestIid: 17,
      generation: 2, headSha, status: "OPEN", containerId: "", workspacePath: "" });
    expect(await tasks.finalizeMergeRequestReviewTask({ taskId: task.id, runOwner: "owner",
      status: "COMPLETED", completedAt: new Date().toISOString() }))
      .toMatchObject({ task: { status: "SUPERSEDED" }, shouldReport: false });
    expect(await tasks.getMergeRequestLifecycle(project.id, 17)).toEqual(reopened);
  });

  it("hands a completed stateless review to exactly one new HEAD and preserves the old epoch", async () => {
    const db = await freshPrismaClient();
    const store = new PrismaActorRunStore(db);
    const tasks = new PrismaTaskStore(db);
    const task = await tasks.createTask({ trigger: "SLASH_REVIEW", agent: "codex",
      project: { id: 1, pathWithNamespace: "sample/project" }, payload: {} });
    const previous = { ...intent, taskId: task.id, runId: task.id, reviewScope: "same-owner" };
    const saved = await store.reserve(previous);
    const actorUid = randomUUID(), policyUid = randomUUID();
    await store.compareAndSet(task.id, saved.revision, { state: "running", actorUid, policyUid });
    await db.substrateReviewReceipt.create({ data: { taskId: task.id, runId: task.id, targetSha: previous.targetSha,
      managerKey: "public", input: {}, result: { status: "completed" } } });
    await tasks.updateTask(task.id, { status: "COMPLETED" });
    const cleanup = vi.fn(async (runId: string) => store.get(runId));
    const parkReview = vi.fn(async (runId: string) => {
      const row = (await store.get(runId))!;
      expect(row.progress.state).toBe("parking");
      await store.compareAndSet(runId, row.revision, { state: "parked", actorUid, policyUid });
    });
    const reaper = createSubstrateActorReaper(db, { cleanup, parkReview }, "ci", vi.fn());
    await Promise.all([reaper.reap(), reaper.parkPredecessor("same-owner", "next", new AbortController().signal)]);
    await reaper.reap();
    await reaper.close();
    expect(parkReview).toHaveBeenCalledTimes(1);
    expect(cleanup).not.toHaveBeenCalled();
    const next = (id: string) => ({ ...previous, taskId: id, runId: id, targetSha: id, actor: { atespace: "ci", name: id } });
    expect((await store.reserve({ ...next("other"), reviewScope: "other" })).progress.state).toBe("planned");
    expect((await store.reserve({ ...next("same"), targetSha: previous.targetSha })).progress.state).toBe("planned");
    const candidates = await Promise.all([store.reserve(next("next")), store.reserve(next("parallel"))]);
    expect(candidates.map(row => row.progress.state).sort()).toEqual(["planned", "rotating"]);
    const transferred = candidates.find(row => row.progress.state === "rotating")!;
    expect(transferred.progress).toMatchObject({ actorUid, policyUid });
    expect(await store.reserve(next(transferred.runId))).toEqual(transferred);
    expect((await store.get(previous.runId))?.progress).toEqual({ state: "released", actorUid, policyUid });
    await store.compareAndSet(transferred.runId, transferred.revision, { state: "parked", actorUid, policyUid });
    expect((await store.reserve(next("third"))).progress).toEqual({ state: "rotating", actorUid, policyUid });
  });

  it("keeps actor history without allowing simultaneous ownership", async () => {
    const db = await freshPrismaClient();
    const store = new PrismaActorRunStore(db);
    await store.reserve(intent);
    const next = { ...intent, runId: "review-actor-run-2", taskId: "review-task-2" };
    await expect(store.reserve(next)).rejects.toThrow("conflicts");
    await db.substrateActorRun.update({ where: { runId: intent.runId }, data: { state: "released", historyKey: intent.runId } });
    expect((await store.reserve(next)).actor).toEqual(intent.actor);
    expect((await store.get(intent.runId))?.actor).toEqual(intent.actor);
  });

  it("preserves the assigned Actor across competing progress and cleanup writes", async () => {
    const store = new PrismaActorRunStore(await freshPrismaClient());
    const actorUid = randomUUID();
    const policyUid = randomUUID();
    await store.reserve(intent);
    const creating = await store.compareAndSet(intent.runId, 0, { state: "creating" });
    const candidates = await Promise.all([
      store.compareAndSet(intent.runId, creating!.revision, { state: "policy", actorUid }),
      store.compareAndSet(intent.runId, creating!.revision, { state: "policy", actorUid }),
    ]);
    const updated = candidates.filter(Boolean);
    expect(updated).toHaveLength(1);
    expect(updated[0]).toMatchObject({ revision: 2, progress: { state: "policy", actorUid } });
    const starting = await store.compareAndSet(intent.runId, 2, { state: "starting", policyUid });
    expect(await store.compareAndSet(intent.runId, starting!.revision, { state: "cleanup", actorUid: randomUUID() })).toBeUndefined();
    expect(await store.compareAndSet(intent.runId, starting!.revision, { state: "starting", policyUid: randomUUID() })).toBeUndefined();
    const cleanup = await store.compareAndSet(intent.runId, starting!.revision, { state: "cleanup" });
    expect(cleanup!.progress).toEqual({ state: "cleanup", actorUid, policyUid });
    const released = await store.compareAndSet(intent.runId, cleanup!.revision, { state: "released" });
    expect(await store.compareAndSet(intent.runId, released!.revision, { state: "creating" })).toBeUndefined();
    expect(await store.get(intent.runId)).toEqual(released);
  });

  it("sweeps current-atespace terminal runs and orphans while leaving active claims for the worker", async () => {
    const db = await freshPrismaClient();
    const tasks = new PrismaTaskStore(db);
    const runs = new PrismaActorRunStore(db);
    const createTask = (projectId: number) => tasks.createTask({
      trigger: "SLASH_REVIEW", agent: "codex", project: { id: projectId, pathWithNamespace: `sample/repo-${projectId}` }, payload: {},
    });
    const active = await createTask(1);
    const terminal = await createTask(2);
    await tasks.updateTask(active.id, { status: "RUNNING", runClaimUntil: "2020-01-01T00:00:00.000Z" });
    await tasks.updateTask(terminal.id, { status: "CANCELLED" });
    async function reserve(runId: string, taskId: string, atespace = "ci", advance = true) {
      await runs.reserve({ ...intent, runId, taskId, actor: { atespace, name: runId } });
      if (advance) await runs.compareAndSet(runId, 0, { state: "creating" });
    }
    await reserve("active", active.id);
    await reserve("orphan", "deleted-task");
    await reserve("other-space", terminal.id, "other");
    await reserve("planned", terminal.id, "ci", false);
    await reserve("terminal", terminal.id);
    const cleanup = vi.fn(async (runId: string) => runs.get(runId));
    const onError = vi.fn();
    const sweep = createSubstrateActorSweep(db, { cleanup }, "ci", onError);

    await sweep(new AbortController().signal);

    expect(cleanup.mock.calls.map(([runId]) => runId)).toEqual(["orphan", "terminal"]);
    expect((await runs.get("terminal"))?.progress.state).toBe("cleanup");
    expect((await runs.get("orphan"))?.progress.state).toBe("cleanup");
    expect((await runs.get("active"))?.progress.state).toBe("creating");
    expect((await runs.get("other-space"))?.progress.state).toBe("creating");
    expect((await runs.get("planned"))?.progress.state).toBe("released");
    expect(onError).not.toHaveBeenCalled();
  });
  it("stops only the observed Worker assignment and preserves other tasks on the same pod", async () => {
    const db = await freshPrismaClient();
    const store = new PrismaTaskStore(db);
    const runs = new PrismaActorRunStore(db);
    const pool = { name: "one", namespace: "infra", uid: randomUUID(), readyReplicas: 1, desiredReplicas: 1 };
    const worker = { name: "worker", uid: randomUUID(), podUid: randomUUID(), node: "node", state: "WORKER_STATE_ACTIVE",
      capacity: { actors: 100, cpuMillicores: 4500, memoryBytes: 7000 }, allocated: { actors: 2, cpuMillicores: 3000, memoryBytes: 4000 } };
    const actors = new Map<string, string>();
    const seed = async (id: number) => {
      const task = await store.createTask({ trigger: "SLASH_REVIEW", agent: "codex",
        project: { id, pathWithNamespace: `sample/project-${id}` }, payload: {} });
      await store.updateTask(task.id, { status: "RUNNING", runOwner: "owner", runClaimUntil: "2100-01-01T00:00:00Z" });
      const row = await runs.reserve({ ...intent, taskId: task.id, runId: task.id, actor: { atespace: "ci", name: task.id } });
      const actorUid = randomUUID();
      actors.set(task.id, actorUid);
      await runs.compareAndSet(task.id, row.revision, { state: "running", actorUid });
      return task.id;
    };
    const target = await seed(7);
    const other = await seed(8);
    const control = {
      getActor: async ({ name }: { name: string }) => ({ metadata: { uid: actors.get(name), atespace: "ci", name },
        actorTemplate: intent.actorTemplate, status: { state: 2, lastAssignedGeneration: 0, workerAssignment: {
          worker: { name: worker.name }, workerPodUid: worker.podUid, workerPool: pool.name, workerNamespace: pool.namespace,
        } } }),
      getActorTemplate: async () => ({ resources: { limits: { cpuMillicores: "1500", memoryBytes: "2000" } } }),
    } as unknown as NativeWorkers["control"];
    const source = workerPoolSource("ci", async () => ({ atespace: "ci", pool, workers: [worker], observedAt: new Date().toISOString() }),
      db, control, store, {});
    const app = Fastify();
    let manager = false;
    let level = 20;
    let replace = false;
    app.addHook("onRequest", async request => setOauthUser(request, { id: 1, username: "admin" } as AuthenticatedGitLabUser));
    registerSubstrateWorkers(app, {
      isSystemManager: () => manager,
      hasProjectAccess: async (_request, projectId, required) => projectId === 7 && level >= required,
    }, source, {
      gitlabUrl: "https://git.example.org", store, cancel: async (id, owner) => {
        if (replace) await store.updateTask(id, { runOwner: "replacement" });
        return cancelTaskIfActive(id, store, "Stopped by administrator", undefined, undefined, undefined, {}, owner);
      },
    });
    const url = "/api/system/substrate/worker-pool";
    const stop = async (stopKey: string) => (await app.inject({ method: "POST", url: url + "/stop", payload: { stopKey } })).statusCode;
    const assignments = async () => (await app.inject(url)).json().workers[0].assignments;
    try {
      expect(await stop("a".repeat(64))).toBe(403);
      manager = true;
      const rows = await assignments();
      expect(rows).toHaveLength(1);
      expect(rows[0].task.id).toBe(target);
      expect(rows[0].stopKey).toBeUndefined();
      level = 30;
      const key = (await assignments())[0].stopKey;
      level = 20;
      expect(await stop(key)).toBe(409);
      expect((await store.getTask(target))?.status).toBe("RUNNING");
      level = 30;
      replace = true;
      expect(await stop(key)).toBe(409);
      expect(await store.getTask(target)).toMatchObject({ status: "RUNNING", runOwner: "replacement" });
      replace = false;
      expect(await stop(key)).toBe(409);
      const fresh = (await assignments())[0].stopKey;
      expect(await stop(fresh)).toBe(202);
      expect(await stop(fresh)).toBe(409);
      expect((await store.getTask(target))?.status).toBe("CANCELLED");
      expect((await store.getTask(other))?.status).toBe("RUNNING");
      const events = await store.listAuditEvents({ taskId: target, actions: ["cancel"] });
      expect(events.map(row => row.result).sort()).toEqual(["assignment_changed", "substrate_task_cancelled"]);
    } finally { await app.close(); }
  });

  it("keeps a live Session over its terminal review and retires only closed, expired, or replaced openings", async () => {
    const db = await freshPrismaClient();
    const tasks = new PrismaTaskStore(db);
    const runs = new PrismaActorRunStore(db);
    const createOpening = async (projectId: number, expiresAt = "2100-01-01T00:00:00.000Z") => {
      const task = await tasks.createTask({ trigger: "SLASH_REVIEW", agent: "codex",
        project: { id: projectId, pathWithNamespace: `sample/project-${projectId}` }, payload: {} });
      await tasks.updateTask(task.id, { status: "COMPLETED" });
      return tasks.createSession(task.id, "codex", undefined, expiresAt);
    };
    const open = await createOpening(1);
    const expired = await createOpening(2, "2020-01-01T00:00:00.000Z");
    const closed = await createOpening(3);
    const replaced = await createOpening(4);
    async function reserve(runId: string, taskId: string, sessionId?: string) {
      const actor = { ...intent.actor, name: runId };
      const row = await runs.reserve({ ...intent, runId, taskId, actor, sessionId });
      return runs.compareAndSet(runId, row.revision, { state: "running", actorUid: randomUUID() });
    }
    const saved = await reserve("session-open", open.taskId, open.id);
    await reserve("session-expired", expired.taskId, expired.id);
    await reserve("session-closed", closed.taskId, closed.id);
    await reserve("session-orphan", replaced.taskId, replaced.id);
    await reserve("review-finished", open.taskId);
    await expect(runs.reserve({ ...intent, runId: "session-open", taskId: open.taskId,
      actor: { ...intent.actor, name: "session-open" }, sessionId: expired.id })).rejects.toThrow("conflicts");
    await tasks.closeSession(closed.taskId, closed.id);
    await tasks.closeSession(closed.taskId, closed.id);
    await tasks.closeSession(replaced.taskId, replaced.id);
    // Simulate a superseding Session row independently of the review receipt used to admit new openings.
    const next = await db.agentSession.update({ where: { taskId: replaced.taskId }, data: { id: randomUUID(), status: "OPEN" } });
    await reserve("session-new-owner", next.taskId, next.id);
    const cleanup = vi.fn(async (runId: string) => {
      const run = (await runs.get(runId))!;
      return runs.compareAndSet(runId, run.revision, { ...run.progress, state: "released" });
    });
    const sweep = createSubstrateActorSweep(db, { cleanup }, "ci", vi.fn());
    const signal = new AbortController().signal;
    await sweep(signal);
    await sweep(signal);
    expect(cleanup.mock.calls.map(([runId]) => runId)).toEqual(["review-finished", "session-closed", "session-expired", "session-orphan"]);
    expect((await runs.get("session-open"))?.progress).toEqual(saved?.progress);
    expect((await runs.get("session-new-owner"))?.progress.state).toBe("running");
  });

  it("projects only the native Session owner's frozen model while the original opening remains live", async () => {
    const db = await freshPrismaClient();
    const tasks = new PrismaTaskStore(db);
    const runs = new PrismaActorRunStore(db);
    const models = new SubstrateSessionModelStore(db);
    const targetSha = "a".repeat(40);
    const source = await tasks.createTask({ agent: "codex", trigger: "SLASH_REVIEW", headSha: targetSha,
      project: { id: 9, pathWithNamespace: "sample/review-session" }, payload: {} });
    const opening = await tasks.createSession(source.id, "codex", undefined, "2100-01-01T00:00:00.000Z");
    await db.agentSession.update({ where: { id: opening.id }, data: { gitlabUserId: 17 } });
    const binding = { sessionId: opening.id, taskId: source.id, targetSha, gitlabUserId: 17,
      credentialId: "synthetic-user-binding", model: "fixture-model", authorizedUntil: new Date("2100-01-01T00:00:00.000Z") };
    await expect(models.stage({ ...binding, gitlabUserId: 18 })).resolves.toBe(false);
    await expect(models.stage(binding)).resolves.toBe(true);
    await expect(models.stage({ ...binding, credentialId: "unrelated-user-binding" })).resolves.toBe(false);
    const actor = { ...intent.actor, uid: randomUUID() };
    const run = await runs.reserve({ ...intent, taskId: source.id, sessionId: opening.id, targetSha });
    await runs.compareAndSet(run.runId, 0, { state: "starting", actorUid: actor.uid });
    await expect(models.active(actor)).resolves.toBeUndefined();
    const bootId = randomUUID();
    await db.substrateActorRun.update({ where: { runId: run.runId }, data: { sessionBootId: bootId } });
    await expect(models.active(actor)).resolves.toMatchObject({ ...binding, bootId });
    await expect(models.active({ ...actor, uid: randomUUID() })).resolves.toBeUndefined();
    await tasks.closeSession(source.id, opening.id, 17);
    await expect(models.active(actor)).resolves.toBeUndefined();
  });

  it.each([["codex", "oauth"], ["addon-agy", "apikey"], ["addon-agy", "oauth"]] as const)(
    "leases a completed %s %s review only to the current project-bound Session checkout", async (agent, method) => {
    const { sessionPackLease } = await import("../apps/server/src/runtime/substrate/session-pack-lease.ts");
    const db = await freshPrismaClient();
    const tasks = new PrismaTaskStore(db), runs = new PrismaActorRunStore(db);
    const root = await mkdtemp(path.join(tmpdir(), "checkout-intake-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const git = async (...args: string[]) => (await promisify(execFile)("git",
      ["-c", "core.hooksPath=/dev/null", "-c", "user.name=Test", "-c", "user.email=test@example.test", ...args],
      { cwd: root })).stdout.trim();
    await git("init", "--template=", "--object-format=sha1");
    await git("commit", "--allow-empty", "-m", "base");
    const baseSha = await git("rev-parse", "HEAD");
    await writeFile(path.join(root, "reviewed.txt"), "private session fixture");
    await git("add", "reviewed.txt");
    await git("commit", "-m", "head");
    const targetSha = await git("rev-parse", "HEAD");

    const project = { id: 21, pathWithNamespace: "fixture/secondary" };
    const { sessionActorTemplate } = await import("../apps/server/src/runtime/substrate/session-template.ts");
    const { template, version } = sessionActorTemplate({
      atespace: intent.actor.atespace, packProject: project, sessionOrigin: "https://sessions.example.invalid",
      workerSelector: { sandbox: "gvisor" }, resources: { cpuMillicores: 1000, memoryBytes: 1024 ** 3 },
      images: { session: "ghcr.io/example/session@sha256:" + "a".repeat(64),
        checkout: "ghcr.io/example/checkout@sha256:" + "b".repeat(64) },
    });
    const role = agent === "addon-agy" ? { agentAddon: "addon-agy" as const } : {};
    const route = { ...role, project, gitlabOrigin: "https://fixture.example", templateVersion: version };
    const agyOAuth = agent === "addon-agy" && method === "oauth";
    const credential = await tasks.createCredential({ agent, method, label: "session-fixture",
      ...(agyOAuth && { addonLoginMethod: "interactive" }),
      ownerGitlabUserId: 17, ownerUsername: "tester" });
    const grant = { credentialId: credential.id, runnerAgent: agent, targetKind: "project" as const,
      targetRef: String(project.id), boundByUserId: 17 };
    const original = agent === "addon-agy" ? await tasks.createCredentialBinding(grant) : undefined;
    const source = await tasks.createTask({ agent, trigger: "SLASH_REVIEW", headSha: targetSha,
      generation: 1, project, mergeRequest: { iid: 17, sourceBranch: "topic", targetBranch: "main" },
      payload: { runnerSubstrateReview: true, ...(agent === "addon-agy" && { providerResolved: {
        actual: "custom", gateway: agyOAuth ? "agy-native-oauth" : "gemini-apikey", model: "fixture-model",
        credentialId: credential.id, addonBindingId: original!.id,
      } }) } });
    const taskId = source.id;
    await db.substrateReviewReceipt.create({ data: { runId: taskId, taskId, targetSha, managerKey: "test-key",
      input: { targetSha, baseSha, targetBranch: "main", repositoryUrl: "https://fixture.example/fixture/secondary.git",
        prompt: "must never be returned" }, result: { status: "completed", targetSha } } });
    await db.task.update({ where: { id: taskId }, data: { startedAt: new Date(), status: "COMPLETED", substrateReviewRunId: taskId } });
    const key = "21:17";
    await db.mergeRequestLifecycle.upsert({ where: { key }, update: {}, create: { key, projectId: 21, mergeRequestIid: 17,
      headSha: targetSha, generation: 1, containerId: "", workspacePath: "", status: "OPEN" } });
    const open = (gitlabUserId: number) => tasks.createSession(taskId, agent, undefined, "2100-01-01T00:00:00.000Z", {
      owner: { gitlabUserId, gitlabUsername: "tester" }, substrateSource: { headSha: targetSha, generation: 1 },
    });
    const opening = await open(17);
    const sessionId = opening.id;
    await expect(open(18)).rejects.toMatchObject({ reason: "session_owned_by_other_user" });
    const actor = { ...intent.actor, uid: randomUUID() };
    await runs.reserve({ ...intent, taskId, runId: sessionId, sessionId, targetSha, templateVersion: route.templateVersion,
      actorTemplate: template.metadata });
    await runs.compareAndSet(sessionId, 0, { state: "starting", actorUid: actor.uid });
    const read = () => sessionPackLease(db, actor, route);
    await expect(read()).resolves.toBeUndefined();
    const models = new SubstrateSessionModelStore(db);
    const binding = { ...role, sessionId, taskId, targetSha, gitlabUserId: 17,
      credentialId: credential.id, model: "fixture-model", authorizedUntil: new Date("2100-01-01T00:00:00Z") };
    if (agent === "addon-agy") {
      await expect(models.stage({ ...binding, agentAddon: undefined })).resolves.toBe(false);
      await expect(models.stage({ ...binding, credentialId: "other" })).resolves.toBe(false);
      await expect(models.stage({ ...binding, model: "other" })).resolves.toBe(false);
    }
    await expect(models.stage(binding)).resolves.toBe(true);
    expect((await open(17)).id).toBe(sessionId);
    const lease = { ...role, sessionId, taskId, gitlabUserId: 17, projectId: 21, projectPath: project.pathWithNamespace,
      mergeRequestIid: 17, generation: 1, headSha: targetSha, baseSha, sourceBranch: "topic", targetBranch: "main" };
    await expect(read()).resolves.toEqual(lease);
    await expect(sessionPackLease(db, actor, { ...route, agentAddon: agent === "addon-agy" ? undefined : "addon-agy" })).resolves.toBeUndefined();
    await expect(sessionPackLease(db, { ...actor, uid: randomUUID() }, route)).resolves.toBeUndefined();
    for (const wrong of [{ project: { ...project, id: 22 } }, { project: { ...project, pathWithNamespace: "other/path" } },
      { gitlabOrigin: "https://other.example" }, { templateVersion: "d".repeat(40) }]) {
      await expect(sessionPackLease(db, actor, { ...route, ...wrong })).resolves.toBeUndefined();
    }
    await db.agentSession.update({ where: { id: sessionId }, data: { gitlabUserId: 18 } });
    await expect(read()).resolves.toBeUndefined();
    await db.agentSession.update({ where: { id: sessionId }, data: { gitlabUserId: 17 } });
    await db.mergeRequestLifecycle.update({ where: { key }, data: { generation: 2 } });
    await expect(read()).resolves.toBeUndefined();
    await db.mergeRequestLifecycle.update({ where: { key }, data: { generation: 1 } });
    await expect(read()).resolves.toEqual(lease);
    const { SUBSTRATE_SESSION_AUDIENCE } = await import("../apps/server/src/runtime/substrate/session-boot-intake.ts");
    const { registerSessionPackIntake } = await import("../apps/server/src/runtime/substrate/session-pack-intake.ts");
    const { authorizeChatGptSessionModel } = await import("../apps/server/src/http/route-access.ts");
    const { headers, keySource, issuer, actorKey } = await signedReviewActor(actor, SUBSTRATE_SESSION_AUDIENCE);
    const url = "/internal/substrate/session/checkout.pack";
    const mr = { iid: 17, project_id: 21, target_project_id: 21, source_project_id: 21, source_branch: "topic",
      target_branch: "main", state: "opened", diff_refs: { head_sha: targetSha, base_sha: baseSha } };
    let allowed = true, revoke = false;
    let onFetch: (() => Promise<void>) | undefined;
    const workspace = { prepareVerifiedViewEvidence: vi.fn(async () => {
      const callback = onFetch;
      onFetch = undefined;
      await callback?.();
      const workspacePath = path.join(root, `copy-${randomUUID()}.git`);
      await git("clone", "--bare", "--no-local", root, workspacePath);
      if (revoke) allowed = false;
      return { workspacePath, release: () => rm(workspacePath, { recursive: true, force: true }) };
    }) };
    const authorizeOwner = authorizeChatGptSessionModel(tasks, {
      authenticateUserId: async id => ({ id, scopes: ["api", "write_repository"], username: "tester", accessToken: "fixture",
        accessTokenExpiresAt: "2100-01-01T00:00:00Z" }),
      hasProjectAccess: async (user, id, level) => allowed && user.id === 17 && id === 21 && level === 30,
    }, agent === "addon-agy" ? "substrate-agy" : "substrate");
    const intake = () => {
      const app = Fastify();
      registerSessionPackIntake(app, { issuer, key: keySource, store: tasks, workspace,
        lease: identity => sessionPackLease(db, identity, route),
        authorizeOwner,
        gitlab: { getProject: async () => ({ id: 21, path_with_namespace: project.pathWithNamespace }),
          getMergeRequest: async () => mr },
      });
      onTestFinished(() => app.close());
      return app;
    };
    const app = intake();
    expect((await app.inject({ url, headers: (await signedReviewActor(actor, SUBSTRATE_REVIEW_AUDIENCE, actorKey)).headers })).statusCode).toBe(401);
    expect((await app.inject({ url: url + "?task=other", headers })).statusCode).toBe(404);
    mr.source_project_id = 9;
    expect((await intake().inject({ url, headers })).statusCode).toBe(404);
    expect(workspace.prepareVerifiedViewEvidence).not.toHaveBeenCalled();
    mr.source_project_id = 21;
    let concurrent: unknown;
    onFetch = async () => {
      const busy = await app.inject({ url, headers });
      concurrent = [busy.statusCode, busy.headers["retry-after"], busy.rawPayload.length];
    };
    const response = await app.inject({ url, headers });
    expect(concurrent).toEqual([429, "10", 0]);
    expect(workspace.prepareVerifiedViewEvidence).toHaveBeenCalledTimes(1);
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.rawPayload.subarray(0, 4).toString()).toBe("PACK");
    expect((await app.inject({ url, headers })).statusCode).toBe(429);
    revoke = true;
    const denied = await intake().inject({ url, headers });
    expect(denied.statusCode).toBe(404);
    expect(denied.rawPayload.length).toBe(0);
    expect(workspace.prepareVerifiedViewEvidence).toHaveBeenCalledTimes(2);
    const discovery = new SubstrateSessionCheckoutStore(db);
    const input = await discovery.input(actor);
    expect(input).toEqual({ runId: sessionId, actorUid: actor.uid, targetSha, baseSha, targetBranch: "main",
      repositoryUrl: "https://fixture.example/fixture/secondary.git" });
    allowed = true;
    let afterClose: (() => Promise<void>) | undefined;
    if (agyOAuth) {
      const { writeCredentialMaterial } = await import("../apps/server/src/credential-storage.ts");
      const auth = { agyOAuth: Buffer.from("synthetic-session-login").toString("base64") };
      await writeCredentialMaterial(path.join(root, credential.id), agent, "json", JSON.stringify(auth));
      const endpoint = Fastify();
      onTestFinished(() => endpoint.close());
      registerSubstrateAgyOAuth(endpoint, {
        config: { credentialsRoot: root, codingAgentAddons: [{ id: agent, displayName: "AGY", login: ["interactive"],
          image: "example.test/agy@sha256:" + "1".repeat(64) }] },
        project, store: tasks, receipts: new SubstrateReviewReceipts(db), verify: substrateActorVerifier(issuer, keySource),
        session: { authorizeOwner, verify: substrateActorVerifier(issuer, keySource, SUBSTRATE_SESSION_AUDIENCE),
          active: async identity => await sessionPackLease(db, identity, route) ? models.active(identity) : undefined },
      });
      const request = (authHeaders = headers) => endpoint.inject({ url: "/internal/substrate/claude/agy/auth", headers: authHeaders });
      expect((await request()).statusCode).toBe(403);
      await db.substrateActorRun.update({ where: { runId: sessionId }, data: { sessionBootId: randomUUID() } });
      expect((await request((await signedReviewActor(actor, SUBSTRATE_REVIEW_AUDIENCE, actorKey)).headers)).statusCode).toBe(403);
      const response = await request();
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual(auth);
      expect(response.headers["cache-control"]).toBe("no-store");
      allowed = false;
      expect((await request()).statusCode).toBe(403);
      allowed = true;
      afterClose = async () => { expect((await request()).statusCode).toBe(403); };
    } else if (agent === "addon-agy") {
      const { authorizeSubstrateAgySession } = await import("../apps/server/src/runtime/substrate/session-model-gateway.ts");
      const { authorizeSubstrateClaudeReview } = await import("../apps/server/src/runtime/substrate/review-claude-binding.ts");
      const { registerSubstrateClaudeGateway } = await import("../apps/server/src/http/gateway-proxy.ts");
      const { writeCredentialMaterial } = await import("../apps/server/src/credential-storage.ts");
      const { parseCodingAgentAddons } = await import("../apps/server/src/coding-agent-addons.ts");
      const config = { credentialsRoot: root, codingAgentAddons: parseCodingAgentAddons(JSON.stringify([{
        id: agent, displayName: "AGY", operations: ["review"], login: ["apikey"],
        image: "example.test/docker@sha256:" + "1".repeat(64), substrateGeminiImage: "example.test/review@sha256:" + "2".repeat(64),
        substrateGeminiSession: { projectId: 21, projectPath: project.pathWithNamespace, image: template.containers[0]!.image },
      }])) };
      await writeCredentialMaterial(path.join(root, credential.id), agent, "apiKey", "synthetic-terminal-key");
      const gateway = Fastify();
      onTestFinished(() => gateway.close());
      const upstream = vi.fn<typeof fetch>(async () => Response.json({ candidates: [] }));
      const agySession = authorizeSubstrateAgySession({
        config, credentials: tasks, authorizeOwner, verify: substrateActorVerifier(issuer, keySource, SUBSTRATE_SESSION_AUDIENCE),
        active: async identity => await sessionPackLease(db, identity, route) ? models.active(identity) : undefined,
      });
      const authorize = authorizeSubstrateClaudeReview({
        project, config, store: tasks, verify: substrateActorVerifier(issuer, keySource),
        receipts: new SubstrateReviewReceipts(db), agySession,
      });
      await registerSubstrateClaudeGateway(gateway, { authorize, modelUpstream: { fetch: upstream } });
      const request = (model = "fixture-model", auth = headers) => gateway.inject({
        method: "POST", url: `/internal/substrate/claude/v1beta/models/${model}:generateContent`, headers: auth, payload: { contents: [] },
      });
      expect((await request()).statusCode).toBe(401);
      await db.substrateActorRun.update({ where: { runId: sessionId }, data: { sessionBootId: randomUUID() } });
      expect((await request("other")).statusCode).toBe(403);
      expect((await request("fixture-model", (await signedReviewActor(actor, SUBSTRATE_REVIEW_AUDIENCE, actorKey)).headers)).statusCode).toBe(401);
      allowed = false;
      expect((await request()).statusCode).toBe(401);
      allowed = true;
      expect(upstream).not.toHaveBeenCalled();
      const result = await request();
      expect(result.statusCode).toBe(200);
      expect(result.body).not.toContain("synthetic-terminal-key");
      expect(new Headers(upstream.mock.calls[0]?.[1]?.headers).get("x-goog-api-key")).toBe("synthetic-terminal-key");
      const replacement = await tasks.createCredential({ agent, method: "apikey", label: "replacement",
        ownerGitlabUserId: 17, ownerUsername: "tester" });
      const primary = await tasks.createCredentialBinding({ ...grant, credentialId: replacement.id }, true);
      expect(primary.fallbackIds).toEqual([original!.id]);
      await expect(read()).resolves.toBeDefined();
      expect(await tasks.updateCredentialFallbacks(primary, [])).toBe(true);
      await expect(read()).resolves.toBeUndefined();
      expect((await request()).statusCode).toBe(401);
      expect(upstream).toHaveBeenCalledTimes(1);
      expect(await tasks.updateCredentialFallbacks((await tasks.getCredentialBinding(primary.id))!, [original!.id])).toBe(true);
      await expect(read()).resolves.toBeDefined();
      expect(await tasks.deleteCredentialBinding(original!.id)).toBe(true);
      expect((await tasks.createCredentialBinding(grant)).id).not.toBe(original!.id);
      await expect(read()).resolves.toBeUndefined();
      expect((await request()).statusCode).toBe(401);
      expect(upstream).toHaveBeenCalledTimes(1);
      afterClose = async () => {
        expect((await request()).statusCode).toBe(401);
        expect(upstream).toHaveBeenCalledTimes(1);
      };
    }
    await tasks.closeSession(taskId, sessionId, 17);
    await afterClose?.();
    if (agent === "addon-agy") {
      const cleanup = vi.fn(async (runId: string) => {
        const run = (await runs.get(runId))!;
        return runs.compareAndSet(runId, run.revision, { ...run.progress, state: "released" });
      });
      const sweep = createSubstrateActorSweep(db, { cleanup }, actor.atespace, vi.fn());
      const signal = new AbortController().signal;
      await sweep(signal);
      await sweep(signal);
      expect(cleanup).toHaveBeenCalledTimes(1);
      expect((await runs.get(sessionId))?.progress.state).toBe("released");
      expect(await db.$queryRawUnsafe('SELECT 1 FROM "SubstrateSessionModel" WHERE "sessionId" = $1', sessionId)).toEqual([]);
      expect((await tasks.getCredential(credential.id))?.agent).toBe(agent);
    }
    await expect(read()).resolves.toBeUndefined();
    await expect(discovery.input(actor)).resolves.toBeUndefined();
    const closed = await app.inject({ url, headers });
    expect(closed.statusCode).toBe(404);
    expect(closed.rawPayload.length).toBe(0);
    expect(workspace.prepareVerifiedViewEvidence).toHaveBeenCalledTimes(2);
    if (process.env.GITHUB_ACTIONS === "true") {
      // Replay only the successful response obtained before revocation. No remote or credentials are mounted.
      const checkout = template.containers.find(container => container.name === "gitlab-checkout")!;
      const [entry, ...command] = checkout.command!;
      const docker = (...args: string[]) => promisify(execFile)("docker", args, { timeout: 120_000 });
      await writeFile(path.join(root, "fixture.pack"), response.rawPayload);
      await writeFile(path.join(root, "fixture.json"), JSON.stringify(input));
      const image = "dev-agent-checkout:session";
      await docker("build", "-f", "docker/substrate-review-checkout.Dockerfile", "-t", image, ".");
      const container = await docker("run", "--rm", "--network", "none", "--pull", "never",
        "-v", path.join(root, "fixture.pack") + ":/fixture.pack:ro", "-v", path.join(root, "fixture.json") + ":/fixture.json:ro",
        "-v", path.resolve("tests/helpers/checkout-response.mjs") + ":/fixture.mjs:ro",
        ...checkout.env!.flatMap(item => ["-e", item.name + "=" + item.value]),
        "-e", "NODE_OPTIONS=--import=/fixture.mjs", "--entrypoint", entry!, image, ...command, ...checkout.args!);
      expect(container.stdout).toContain("Verified bounded checkout " + targetSha + " (Session)");
    }
  }, 180_000);

  it("serves only the selected signed review's read-only checkout to the current native Session Actor", async () => {
    const db = await freshPrismaClient();
    const tasks = new PrismaTaskStore(db), runs = new PrismaActorRunStore(db);
    const checkout = new SubstrateSessionCheckoutStore(db);
    const targetSha = "a".repeat(40), baseSha = "b".repeat(40);
    const task = await tasks.createTask({ agent: "codex", trigger: "SLASH_REVIEW", headSha: targetSha,
      project: { id: 21, pathWithNamespace: "fixture/checkout-scope" }, payload: { runnerSubstrateReview: true } });
    const opening = await tasks.createSession(task.id, "codex", undefined, "2100-01-01T00:00:00.000Z");
    await db.agentSession.update({ where: { id: opening.id }, data: { gitlabUserId: 17 } });
    const actor = { ...intent.actor, uid: randomUUID() };
    const run = await runs.reserve({ ...intent, taskId: task.id, sessionId: opening.id, targetSha });
    await runs.compareAndSet(run.runId, run.revision, { state: "starting", actorUid: actor.uid });
    const input = { targetSha, baseSha, targetBranch: "main", repositoryUrl: "https://fixture.example/checkout-scope.git" };
    const review = await db.substrateReviewReceipt.create({ data: { runId: randomUUID(), taskId: task.id, targetSha,
      input: { ...input, prompt: "private synthetic review prompt" }, result: { status: "completed" }, managerKey: "fixture-key" } });
    await expect(checkout.input(actor)).resolves.toBeUndefined();
    await db.task.update({ where: { id: task.id }, data: { status: "COMPLETED", substrateReviewRunId: review.runId } });
    await expect(checkout.input(actor)).resolves.toEqual({ ...input, runId: opening.id, actorUid: actor.uid });
    await expect(checkout.input({ ...actor, uid: randomUUID() })).resolves.toBeUndefined();
    await tasks.closeSession(task.id, opening.id, 17);
    await expect(checkout.input(actor)).resolves.toBeUndefined();
  });

  it("gives the exact close owner time to stop the PTY and save the original Actor before reaping", async () => {
    const db = await freshPrismaClient();
    const tasks = new PrismaTaskStore(db);
    const runs = new PrismaActorRunStore(db);
    const task = await tasks.createTask({ agent: "codex", trigger: "SLASH_REVIEW",
      project: { id: 11, pathWithNamespace: "fixture/teardown" }, payload: {} });
    await tasks.updateTask(task.id, { status: "COMPLETED" });
    const opening = await tasks.createSession(task.id, "codex", undefined, "2100-01-01T00:00:00.000Z");
    await db.agentSession.update({ where: { id: opening.id }, data: { gitlabUserId: 17 } });
    const actorUid = randomUUID();
    const run = await runs.reserve({ ...intent, taskId: task.id, sessionId: opening.id });
    await runs.compareAndSet(run.runId, run.revision, { state: "running", actorUid });
    const bound = { taskId: task.id, sessionId: opening.id, openedAt: opening.createdAt, actorUid, gitlabUserId: 17 };
    await expect(holdSubstrateSessionTeardown(db, { ...bound, actorUid: randomUUID() })).resolves.toBe(false);
    await expect(holdSubstrateSessionTeardown(db, bound)).resolves.toBe(true);
    await tasks.closeSession(task.id, opening.id, 17);
    const cleanup = vi.fn(async (runId: string) => runs.get(runId));
    const onError = vi.fn();
    const sweep = createSubstrateActorSweep(db, { cleanup }, "ci", onError);
    const signal = new AbortController().signal;
    await sweep(signal);
    expect(cleanup).not.toHaveBeenCalled();
    await expect(holdSubstrateSessionTeardown(db, bound)).resolves.toBe(false);
    await db.substrateActorRun.update({ where: { runId: run.runId }, data: { sessionTeardownUntil: new Date(0) } });
    await sweep(signal);
    expect(cleanup).toHaveBeenCalledOnce();
    expect((await runs.get(run.runId))?.progress).toEqual({ state: "cleanup", actorUid });
  });

  it("retains the cleanup intent when a closed opening's native Actor name reports another UID", async () => {
    const db = await freshPrismaClient();
    const runs = new PrismaActorRunStore(db);
    const actorUid = randomUUID();
    const orphan = { ...intent, sessionId: randomUUID() };
    await runs.reserve(orphan);
    await runs.compareAndSet(orphan.runId, 0, { state: "running", actorUid });
    const deleteActor = vi.fn();
    const service = new SubstrateActorService(runs, {
      getActor: vi.fn(async () => ({
        metadata: { ...intent.actor, uid: randomUUID(), version: "1" },
        actorTemplate: intent.actorTemplate,
        status: { state: 2, assignedNode: "" },
      })),
      createActor: vi.fn(), getActorEgressPolicy: vi.fn(), createActorEgressPolicy: vi.fn(), resumeActor: vi.fn(), deleteActor,
    } as ConstructorParameters<typeof SubstrateActorService>[1]);
    const onError = vi.fn();
    await createSubstrateActorSweep(db, service, "ci", onError)(new AbortController().signal);
    expect(deleteActor).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith(orphan.runId);
    expect((await runs.get(orphan.runId))?.progress).toEqual({ state: "cleanup", actorUid });
  });
});

describePrisma("Substrate review intake receipts", () => {
  it.skipIf(process.env.GITHUB_ACTIONS !== "true")("accepts both production Manager profile receipts over TLS in PostgreSQL", async () => {
    const { runProfileManager } = await import("./helpers/profile-manager.ts");
    await promisify(execFile)("docker", ["build", "-f", "docker/substrate-review-manager.Dockerfile", "-t", "dev-agent-profile-manager:test", "."],
      { timeout: 120_000 });
    const db = await freshPrismaClient();
    const tasks = new PrismaTaskStore(db);
    const receipts = new SubstrateReviewReceipts(db);
    const runs = new PrismaActorRunStore(db);
    const targetSha = "c".repeat(40);
    const project = { id: 71, pathWithNamespace: "sample/project", defaultBranch: "trunk" };
    for (const trigger of ["PROFILE_HARVEST", "PROFILE_CHANGE_NOTICE"] as const) {
      const harvest = trigger === "PROFILE_HARVEST";
      const payload = harvest ? { profileHarvest: { manual: false } } : { changeNotice: { mergeRequestIid: 17, manual: true } };
      const task = await tasks.createTask({ trigger, agent: "codex", project, headSha: targetSha, payload });
      await tasks.updateTask(task.id, { status: "RUNNING", runOwner: "owner", runClaimUntil: "2100-01-01T00:00:00.000Z" });
      const contents = harvest ? { version: 1, project: { id: project.id, path: project.pathWithNamespace },
        window: { mergeRequests: [17] }, comments: [], repliesToClassify: [], rejectedFindings: [], rules: [], fixRewrites: [] }
        : { mergeRequest: { iid: 17 }, changes: [] };
      const binding = { projectId: project.id, projectPath: project.pathWithNamespace, inputJson: JSON.stringify(contents) };
      expect(await receipts.stageInput(task.id, "owner", task.id, {
        targetSha, baseSha: targetSha, targetBranch: "trunk", prompt: "Produce " + trigger + " draft",
        workspaceKind: "project-reference", repositoryUrl: "https://git.example.test/sample/project.git",
        ...(harvest ? { profileHarvest: binding } : { changeNotice: { ...binding, mergeRequestIid: 17 } }),
      })).toBe(true);
      const actor = { atespace: "ci", name: harvest ? "harvest" : "notice", uid: randomUUID() };
      await runs.reserve({ actor, runId: task.id, taskId: task.id, targetSha, planHash: "test", templateVersion: "test",
        actorTemplate: { atespace: "ci", name: "project-reference-template" } });
      await runs.compareAndSet(task.id, 0, { state: "starting", actorUid: actor.uid });
      const draft = harvest ? '{"candidates":[]}' : '{"summary":"Migration","items":[]}';
      await runProfileManager(receipts, actor, { file: harvest ? "harvest-input.json" : "change-notice.json", contents, draft });
      expect(await receipts.result(task.id, task.id)).toEqual({ targetSha, status: harvest ? "profile-harvest" : "profile-draft", draft });
    }
  }, 210_000);

  it("binds harvest input and proposal receipts to the project, trigger and running owner", async () => {
    const db = await freshPrismaClient();
    const tasks = new PrismaTaskStore(db);
    const receipts = new SubstrateReviewReceipts(db);
    const runs = new PrismaActorRunStore(db);
    const targetSha = "c".repeat(40);
    const project = { id: 71, pathWithNamespace: "sample/project", defaultBranch: "trunk" };
    const task = await tasks.createTask({ trigger: "PROFILE_HARVEST", agent: "codex", project, headSha: targetSha,
      payload: { profileHarvest: { manual: false } } });
    await tasks.updateTask(task.id, { status: "RUNNING", runOwner: "owner", runClaimUntil: "2100-01-01T00:00:00.000Z" });
    const profileHarvest = { projectId: project.id, projectPath: project.pathWithNamespace,
      inputJson: JSON.stringify({ version: 1, project: { id: project.id, path: project.pathWithNamespace },
        window: { mergeRequests: [17] }, comments: [], repliesToClassify: [], rejectedFindings: [], rules: [], fixRewrites: [] }) };
    const input = { targetSha, baseSha: targetSha, targetBranch: "trunk", prompt: "Collect profile candidates",
      workspaceKind: "project-reference" as const, profileHarvest, repositoryUrl: "https://git.example.test/sample/project.git" };
    expect(() => receipts.stageInput(task.id, "owner", task.id, { ...input,
      profileHarvest: { ...profileHarvest, projectId: 72 } })).toThrow("Invalid project reference");
    expect(await receipts.stageInput(task.id, "owner", task.id, { ...input, targetBranch: "other" })).toBe(false);
    expect(await receipts.stageInput(task.id, "former-owner", task.id, input)).toBe(false);
    expect(await receipts.stageInput(task.id, "owner", task.id, input)).toBe(true);
    const actor = { atespace: "ci", name: "project-reference", uid: randomUUID() };
    await runs.reserve({ actor, runId: task.id, taskId: task.id, targetSha, planHash: "test", templateVersion: "test",
      actorTemplate: { atespace: "ci", name: "project-reference-template" } });
    await runs.compareAndSet(task.id, 0, { state: "starting", actorUid: actor.uid });
    expect(await receipts.input({ ...actor, uid: randomUUID() })).toBeUndefined();
    expect(await receipts.input(actor)).toEqual({ ...input, actorUid: actor.uid, runId: task.id, supportsReviewActivity: true, supportsLiveReviewActivity: true });
    const owner = generateKeyPairSync("ed25519");
    expect(await receipts.bindManagerKey(task.id, actor, owner.publicKey.export({ format: "jwk" }).x!)).toBe("accepted");
    const transport = (result: unknown) => {
      const rawBody = Buffer.from(JSON.stringify(result));
      const prefix = Buffer.from(`ci-agent.substrate.review.result.v1\n${task.id}\n${actor.uid}\n`);
      const signature = sign(null, Buffer.concat([prefix, createHash("sha256").update(rawBody).digest()]),
        owner.privateKey).toString("base64url");
      return { rawBody, signature };
    };
    const notice = { targetSha, status: "profile-draft", draft: '{"items":[]}' } as const;
    const usage = { input_tokens: 21, cached_input_tokens: 4, output_tokens: 8 };
    const proposal = { targetSha, status: "profile-harvest", draft: '{"candidates":[]}', usage,
      activity: { steps: [{ tool: "git status", status: "completed" }], truncated: true, usage },
    } satisfies SubstrateReviewResult;
    expect(await receipts.recordResult(task.id, actor, notice, transport(notice))).toBe("conflict");
    expect(await receipts.recordResult(task.id, actor, proposal, transport(proposal))).toBe("accepted");
    expect(await receipts.result(task.id, task.id)).toEqual(proposal);
    await tasks.addLog(task.id, "stdout", JSON.stringify({ type: "turn.completed", usage, thread_id: task.id }));
    const logs = await tasks.getLogs(task.id);
    expect(logs.map(log => log.id)).toEqual(expect.arrayContaining([`review:${task.id}:0:done`, `review:${task.id}:limit`]));
    expect(parseAgentTokenUsage(logs).total.totalTokens).toBe(29);
  });

  it("only discovers a notice reference with the live Actor, project, branch and source MR", async () => {
    const db = await freshPrismaClient();
    const tasks = new PrismaTaskStore(db);
    const receipts = new SubstrateReviewReceipts(db);
    const runs = new PrismaActorRunStore(db);
    const targetSha = "c".repeat(40);
    const project = { id: 71, pathWithNamespace: "sample/project", defaultBranch: "trunk" };
    const task = await tasks.createTask({ trigger: "PROFILE_CHANGE_NOTICE", agent: "codex", project, headSha: targetSha,
      payload: { changeNotice: { mergeRequestIid: 17, manual: true } } });
    await tasks.updateTask(task.id, { status: "RUNNING", runOwner: "owner", runClaimUntil: "2100-01-01T00:00:00.000Z" });
    const binding = { projectId: project.id, projectPath: project.pathWithNamespace, mergeRequestIid: 17,
      inputJson: JSON.stringify({ mergeRequest: { iid: 17 }, changes: [] }) };
    const input = { targetSha, baseSha: targetSha, targetBranch: "trunk", prompt: "Write the migration notice",
      workspaceKind: "project-reference" as const, changeNotice: binding, repositoryUrl: "https://git.example.test/sample/project.git" };
    expect(() => receipts.stageInput(task.id, "owner", task.id, { ...input, baseSha: "a".repeat(40) })).toThrow("Invalid project reference");
    expect(() => receipts.stageInput(task.id, "owner", task.id, { ...input,
      changeNotice: { ...binding, inputJson: '{"mergeRequest":{"iid":18},"changes":[]}' } })).toThrow("Invalid project reference");
    for (const wrong of [{ ...input, targetBranch: "other" },
      { ...input, changeNotice: { ...binding, projectId: 79 } },
      { ...input, changeNotice: { ...binding, mergeRequestIid: 18, inputJson: '{"mergeRequest":{"iid":18},"changes":[]}' } }]) {
      expect(await receipts.stageInput(task.id, "owner", task.id, wrong)).toBe(false);
    }
    expect(await receipts.stageInput(task.id, "former-owner", task.id, input)).toBe(false);
    expect(await receipts.stageInput(task.id, "owner", task.id, input)).toBe(true);
    const actor = { atespace: "ci", name: "project-reference", uid: randomUUID() };
    await runs.reserve({ actor, runId: task.id, taskId: task.id, targetSha, planHash: "test", templateVersion: "test",
      actorTemplate: { atespace: "ci", name: "project-reference-template" } });
    await runs.compareAndSet(task.id, 0, { state: "starting", actorUid: actor.uid });
    expect(await receipts.input({ ...actor, uid: randomUUID() })).toBeUndefined();
    expect(await receipts.input(actor)).toEqual({ ...input, actorUid: actor.uid, runId: task.id, supportsReviewActivity: true, supportsLiveReviewActivity: true });
    const owner = generateKeyPairSync("ed25519");
    expect(await receipts.bindManagerKey(task.id, actor, owner.publicKey.export({ format: "jwk" }).x!)).toBe("accepted");
    const transport = (result: unknown) => {
      const rawBody = Buffer.from(JSON.stringify(result));
      const prefix = Buffer.from(`ci-agent.substrate.review.result.v1\n${task.id}\n${actor.uid}\n`);
      const signature = sign(null, Buffer.concat([prefix, createHash("sha256").update(rawBody).digest()]),
        owner.privateKey).toString("base64url");
      return { rawBody, signature };
    };
    const draft = { targetSha, status: "profile-draft", draft: '{"summary":"Migration","items":[]}' } as const;
    const review = { targetSha, status: "completed" as const, review: { comments: [] } };
    expect(await receipts.recordResult(task.id, actor, review, transport(review))).toBe("conflict");
    await tasks.updateTask(task.id, { payload: { changeNotice: { mergeRequestIid: 18, manual: true } } });
    expect(await receipts.input(actor)).toBeUndefined();
    expect(await receipts.recordResult(task.id, actor, draft, transport(draft))).toBe("missing");
    await tasks.updateTask(task.id, { payload: { changeNotice: { mergeRequestIid: 17, manual: true } } });
    expect(await receipts.recordResult(task.id, actor, draft, transport(draft))).toBe("accepted");
    expect(await receipts.result(task.id, task.id)).toEqual(draft);
  });

  it.each([
    { agent: "codex", method: "oauth", gateway: "codex-native-oauth", trigger: "MR_UPDATED_REVIEW", allowed: true },
    { agent: "claude", method: "apikey", gateway: "claude-apikey", trigger: "SLASH_REVIEW", allowed: true },
    { agent: "addon-ink", method: "oauth", gateway: "claude-apikey", trigger: "SLASH_REVIEW", allowed: true },
    { agent: "addon-ink", method: "apikey", gateway: "claude-apikey", trigger: "MR_ASSIGNED_REVIEW", allowed: true },
    { agent: "addon-agy", method: "apikey", gateway: "gemini-apikey", trigger: "SLASH_REVIEW", allowed: true },
    { agent: "addon-agy", method: "oauth", gateway: "agy-native-oauth", trigger: "SLASH_REVIEW", allowed: true },
    { agent: "addon-agy", method: "apikey", gateway: "agy-native-oauth", trigger: "SLASH_REVIEW", allowed: false },
    { agent: "addon-agy", method: "oauth", gateway: "gemini-apikey", trigger: "SLASH_REVIEW", allowed: false },
    { agent: "addon-agy", method: "apikey", gateway: "claude-apikey", trigger: "SLASH_REVIEW", allowed: false },
    { agent: "addon-ink", method: "apikey", gateway: "gemini-apikey", trigger: "SLASH_REVIEW", allowed: false },
    { agent: "claude", method: "apikey", gateway: "gemini-apikey", trigger: "SLASH_REVIEW", allowed: false },
    { agent: "addon-agy", method: "apikey", gateway: "gemini-apikey", trigger: "MR_UPDATED_REVIEW", allowed: false },
    { agent: "claude", method: "apikey", gateway: "claude-apikey", trigger: "MR_UPDATED_REVIEW", allowed: false },
  ] as const)("binds $gateway only to admitted $agent $method on $trigger", async ({ agent, method, gateway, trigger, allowed }) => {
    const db = await freshPrismaClient();
    const tasks = new PrismaTaskStore(db);
    const runs = new PrismaActorRunStore(db);
    const receipts = new SubstrateReviewReceipts(db);
    const project = { id: 1, pathWithNamespace: "sample/project" };
    const sha = "f".repeat(40);
    const credential = await tasks.createCredential({ agent, method, label: "native-model-fixture",
      ...(agent === "addon-agy" && method === "oauth" && { addonLoginMethod: "interactive" }),
      ownerGitlabUserId: 1, ownerUsername: "tester" });
    const model = gateway === "agy-native-oauth" ? "agy-default" : gateway === "gemini-apikey"
      ? "gemini-3.8-flash" : gateway === "claude-apikey" ? "claude-sonnet-4-6" : "gpt-5.4";
    const addon = agent.startsWith("addon-") ? { agentAddon: agent } : {};
    const binding = addon.agentAddon ? await tasks.createCredentialBinding({
      credentialId: credential.id, runnerAgent: agent, targetKind: "project", targetRef: String(project.id), boundByUserId: 1,
    }) : undefined;
    const task = await tasks.createTask({ trigger, agent, project, headSha: sha,
      mergeRequest: { iid: 17, sourceBranch: "topic", targetBranch: "main" },
      payload: { ...(addon.agentAddon ? { runnerSubstrateReview: true } : {}),
        providerResolved: { actual: "custom", gateway, model, credentialId: credential.id,
          ...(binding ? { addonBindingId: binding.id } : {}) } } });
    await tasks.updateTask(task.id, { status: "RUNNING", runOwner: "owner", runClaimUntil: "2100-01-01T00:00:00.000Z" });
    const reviewMode = trigger === "MR_UPDATED_REVIEW" ? { reviewMode: "updated" as const } : {};
    expect(await receipts.stageInput(task.id, "owner", task.id, { ...reviewMode, targetSha: sha,
      baseSha: "a".repeat(40), targetBranch: "main", prompt: "Review the change",
      repositoryUrl: "https://git.example.test/sample/project.git" })).toBe(true);
    const actor = { atespace: "ci", name: "review-actor", uid: randomUUID() };
    await runs.reserve({ actor, runId: task.id, taskId: task.id, targetSha: sha, planHash: "test", templateVersion: "test",
      actorTemplate: { atespace: "ci", name: "review-template" } });
    await runs.compareAndSet(task.id, 0, { state: "running", actorUid: actor.uid });
    const { publicKey } = generateKeyPairSync("ed25519");
    expect(await receipts.bindManagerKey(task.id, actor, publicKey.export({ format: "jwk" }).x!)).toBe("accepted");
    expect(await receipts.modelBinding(actor, project, gateway))
      .toEqual(allowed ? { ...addon, runId: task.id, taskId: task.id, model, credentialId: credential.id } : undefined);
    if (gateway === "agy-native-oauth") {
      const { writeCredentialMaterial } = await import("../apps/server/src/credential-storage.ts");
      const credentialsRoot = await mkdtemp(path.join(tmpdir(), "agy-review-"));
      onTestFinished(() => rm(credentialsRoot, { recursive: true, force: true }));
      const auth = { agyOAuth: Buffer.from("synthetic-review-login").toString("base64") };
      await writeCredentialMaterial(path.join(credentialsRoot, credential.id), agent, "json", JSON.stringify(auth));
      const endpoint = Fastify();
      onTestFinished(() => endpoint.close());
      const { headers, verify } = await signedReviewActor(actor);
      registerSubstrateAgyOAuth(endpoint, {
        config: { credentialsRoot, codingAgentAddons: [{ id: agent, displayName: "AGY", login: ["apikey", "interactive"],
          image: "example.test/agy@sha256:" + "1".repeat(64) }] },
        project, store: tasks, receipts, verify,
      });
      const request = () => endpoint.inject({ url: "/internal/substrate/claude/agy/auth", headers });
      const response = await request();
      expect(response.statusCode).toBe(allowed ? 200 : 403);
      if (allowed) expect(response.json()).toEqual(auth);
      else expect(response.body).toBe("");
      await tasks.updateTask(task.id, { runClaimUntil: "2000-01-01T00:00:00.000Z" });
      expect((await request()).statusCode).toBe(403);
      await tasks.updateTask(task.id, { runClaimUntil: "2100-01-01T00:00:00.000Z" });
    }
    if (addon.agentAddon) {
      expect(Boolean(await receipts.checkoutLease(task.id, actor))).toBe(allowed);
      const other = { id: 2, pathWithNamespace: "another/project" };
      expect(Boolean(await receipts.modelBinding(actor, other, gateway, [project]))).toBe(allowed);
    }
    await db.substrateActorRun.update({ where: { runId: task.id }, data: { reviewScope: "stateless" } });
    expect(await receipts.input(actor)).toBeUndefined();
    const stale = { ...actor, epoch: "previous" };
    expect(await receipts.input(stale)).toBeUndefined();
    expect(await receipts.bindManagerKey(task.id, stale, publicKey.export({ format: "jwk" }).x!)).toBe("missing");
    expect(await receipts.modelBinding(stale, project, gateway)).toBeUndefined();
    expect(await receipts.modelBinding({ ...actor, epoch: task.id }, project, gateway))
      .toEqual(allowed ? { ...addon, runId: task.id, taskId: task.id, model, credentialId: credential.id } : undefined);
    await db.substrateActorRun.update({ where: { runId: task.id }, data: { reviewScope: null } });
    if (addon.agentAddon) {
      await db.agentCredential.update({ where: { id: credential.id }, data: { agent: "addon-pen" } });
      expect(await receipts.modelBinding(actor, project, gateway)).toBeUndefined();
      await db.agentCredential.update({ where: { id: credential.id }, data: { agent } });
    }
    if (binding && allowed) {
      const check = async (valid: boolean) => {
        expect(Boolean(await receipts.modelBinding(actor, project, gateway))).toBe(valid);
        expect(Boolean(await receipts.checkoutLease(task.id, actor))).toBe(valid);
      };
      expect(await receipts.modelBinding(actor, { ...project, id: 2 }, gateway)).toBeUndefined();
      expect(await receipts.modelBinding({ ...actor, uid: randomUUID() }, project, gateway)).toBeUndefined();
      await tasks.updateTask(task.id, { payload: { runnerSubstrateReview: true,
        providerResolved: { actual: "custom", gateway, model, credentialId: credential.id } } });
      await check(false);
      await tasks.updateTask(task.id, { payload: task.payload });
      const where = { id: binding.id };
      await db.credentialBinding.update({ where, data: { targetRef: "2" } });
      await check(false);
      await db.credentialBinding.update({ where, data: { targetKind: "group", targetRef: "sam" } });
      await check(false);
      await db.credentialBinding.update({ where, data: { targetRef: "sample", boundByUserId: 2 } });
      await check(false);
      await db.credentialBinding.update({ where, data: { boundByUserId: 1 } });
      await check(true);
      await tasks.deleteCredentialBinding(binding.id);
      await tasks.createCredentialBinding({ credentialId: credential.id, runnerAgent: agent,
        targetKind: "project", targetRef: String(project.id), boundByUserId: 1 });
      await check(false);
    }
    const differentGateway = gateway === "claude-apikey" ? "codex-native-oauth" : "claude-apikey";
    expect(await receipts.modelBinding(actor, project, differentGateway)).toBeUndefined();
    await tasks.updateTask(task.id, { runClaimUntil: "2000-01-01T00:00:00.000Z" });
    expect(await receipts.modelBinding(actor, project, gateway)).toBeUndefined();
    if (agent === "codex") {
      expect(await receipts.codexModelState(actor, project)).toBeUndefined();
      const detach = { runOwner: undefined, runClaimUntil: undefined, workerPhase: undefined };
      await tasks.updateTask(task.id, detach);
      expect(await receipts.codexModelState(actor, project)).toBeUndefined(); // No native route.
      await tasks.updateTask(task.id, { payload: { runnerSubstrateReview: true,
        providerResolved: { actual: "custom", gateway, model, credentialId: credential.id } } });
      const other = { id: 2, pathWithNamespace: "another/project" };
      const admitted = { ...project, allowUpdatedReview: true };
      expect(await receipts.codexModelState(actor, other, [admitted])).toMatchObject({ taskId: task.id, project });
      expect(await receipts.codexModelState(actor, other, [project])).toBeUndefined();
      expect(await receipts.codexModelState(actor, other, [{ ...admitted, id: 9 }])).toBeUndefined();
      expect(await receipts.codexModelState(actor, other, [{ ...admitted, pathWithNamespace: "other/path" }])).toBeUndefined();
      expect(await receipts.codexModelState(stale, other, [admitted])).toBeUndefined();
      const observed = await receipts.codexModelState(actor, project);
      expect(observed).toMatchObject({ detached: true, native: true, targetSha: sha, runId: task.id, taskId: task.id });
      expect(await receipts.modelBinding(actor, project)).toBeUndefined();
      expect(await receipts.codexModelState(stale, project)).toBeUndefined();
      expect(await receipts.codexModelState(actor, { ...project, id: 2 })).toBeUndefined();
      expect(await receipts.codexModelState({ ...actor, uid: randomUUID() }, project)).toBeUndefined();
      await tasks.updateTask(task.id, { runOwner: "unconfirmed" });
      expect(await receipts.codexModelState(actor, project)).toBeUndefined();
      await tasks.updateTask(task.id, { ...detach, processAfter: "2100-01-01T00:00:00.000Z" });
      expect(await receipts.codexModelState(actor, project)).toBeUndefined();
      await tasks.updateTask(task.id, { processAfter: undefined });
      expect(await tasks.claimProcessTask({ taskId: task.id, now: new Date().toISOString(),
        runOwner: "replacement", claimUntil: "2100-01-01T00:00:00.000Z", workerPhase: "PREPARING", substrateReview: true }))
        .toMatchObject({ runOwner: "replacement" });
      expect(await receipts.codexModelState(actor, project)).toEqual({ ...observed, detached: false });
      expect(await receipts.modelBinding(actor, project)).toMatchObject({ taskId: task.id });
      await tasks.updateTask(task.id, { ...detach, status: "CANCELLED" });
      expect(await receipts.codexModelState(actor, project)).toBeUndefined();
    }
  });

  it.each(["SLASH_REVIEW", "MR_UPDATED_REVIEW"] as const)(
    "binds the %s input and result to the active task run and Actor UID", async trigger => {
    const updated = trigger === "MR_UPDATED_REVIEW";
    const db = await freshPrismaClient();
    const tasks = new PrismaTaskStore(db);
    const runs = new PrismaActorRunStore(db);
    const receipts = new SubstrateReviewReceipts(db);
    const sha = "b".repeat(40);
    const task = await tasks.createTask({ trigger, agent: "codex", headSha: sha,
      mergeRequest: { iid: 17, sourceBranch: "topic", targetBranch: "main" },
      project: { id: 1, pathWithNamespace: "sample/project" }, payload: {} });
    await tasks.updateTask(task.id, { status: "RUNNING", runOwner: "owner", runClaimUntil: "2100-01-01T00:00:00.000Z" });
    const common = { targetSha: sha, baseSha: "a".repeat(40), targetBranch: "main", prompt: "Review the change",
      repositoryUrl: "https://git.example.test/group/project.git" };
    const input = updated ? { ...common, reviewMode: "updated" as const } : common;
    const actor = { atespace: "ci", name: "review-actor", uid: randomUUID() };
    const runId = "review-run";
    await expect(receipts.stageInput(task.id, "prior-owner", runId, input)).resolves.toBe(false);
    await expect(receipts.stageInput(task.id, "owner", runId, { ...input, targetBranch: "other" })).resolves.toBe(false);
    expect(() => receipts.stageInput(task.id, "owner", runId, { ...input, prompt: '"'.repeat(600_000) }))
      .toThrow("Input exceeds the Coding Runner request limit");
    await expect(receipts.stageInput(task.id, "owner", runId, updated ? common : { ...common, reviewMode: "updated" })).resolves.toBe(false);
    await expect(receipts.stageInput(task.id, "owner", runId, input)).resolves.toBe(true);
    await expect(receipts.stageInput(task.id, "owner", runId, { ...input, baseSha: "c".repeat(40) })).resolves.toBe(false);
    await expect(receipts.stageInput(task.id, "owner", "other-run", input)).resolves.toBe(false);
    await runs.reserve({ actor, runId, taskId: task.id, targetSha: sha, planHash: "test", templateVersion: "test",
      actorTemplate: { atespace: "ci", name: "review-template" } });
    await runs.compareAndSet(runId, 0, { state: "starting", actorUid: actor.uid });
    expect(await receipts.input({ ...actor, uid: randomUUID() })).toBeUndefined();
    expect(await receipts.input({ ...actor, atespace: "other" })).toBeUndefined();
    expect(await receipts.input({ ...actor, name: "other" })).toBeUndefined();
    expect(await receipts.input(actor, "other-run")).toBeUndefined();
    expect(await receipts.input(actor)).toEqual({ ...input, runId, actorUid: actor.uid, supportsReviewActivity: true, supportsLiveReviewActivity: true });

    const result = { targetSha: sha, status: "completed" as const, review: { comments: [] } };
    const verdict = { ...result, review: { comments: [], resolvedDiscussions: [{ discussionId: "review-thread", evidence: "The new head fixes it" }] } };
    const acceptedResult = updated ? verdict : result;
    const manager = generateKeyPairSync("ed25519");
    const impostor = generateKeyPairSync("ed25519");
    const key = manager.publicKey.export({ format: "jwk" }).x!;
    const falseKey = impostor.publicKey.export({ format: "jwk" }).x!;
    function proof(rawBody: Buffer, keyToSign = manager.privateKey, uid = actor.uid) {
      const context = Buffer.from(`ci-agent.substrate.review.result.v1\n${runId}\n${uid}\n`);
      const signature = sign(null, Buffer.concat([context, createHash("sha256").update(rawBody).digest()]), keyToSign);
      return { rawBody, signature: signature.toString("base64url") };
    }
    const raw = Buffer.from(JSON.stringify(result));
    expect(await receipts.recordResult(runId, actor, result, proof(raw))).toBe("unverified");
    expect(await receipts.bindManagerKey(runId, { ...actor, uid: randomUUID() }, falseKey)).toBe("missing");
    await expect(Promise.all([receipts.bindManagerKey(runId, actor, key), receipts.bindManagerKey(runId, actor, key)]))
      .resolves.toEqual(["accepted", "accepted"]);
    expect(await receipts.bindManagerKey(runId, actor, falseKey)).toBe("conflict");
    await tasks.updateTask(task.id, { runClaimUntil: "2020-01-01T00:00:00.000Z" });
    expect(await receipts.input(actor)).toBeUndefined();
    if (updated) {
      expect(await receipts.recordResult(runId, actor, verdict, proof(Buffer.from(JSON.stringify(verdict))))).toBe("missing");
      await tasks.updateTask(task.id, { runClaimUntil: "2100-01-01T00:00:00.000Z" });
    } else {
      expect(await receipts.recordResult(runId, actor, verdict, proof(Buffer.from(JSON.stringify(verdict))))).toBe("conflict");
    }
    expect(await receipts.recordResult(runId, actor, { ...result, targetSha: "a".repeat(40) }, proof(raw))).toBe("missing");
    expect(await receipts.recordResult(runId, actor, result, proof(raw, impostor.privateKey))).toBe("unverified");
    expect(await receipts.recordResult(runId, actor, result, { ...proof(raw), rawBody: Buffer.concat([raw, Buffer.from(" ")]) }))
      .toBe("unverified");
    expect(await receipts.recordResult(runId, actor, result, proof(raw, manager.privateKey, randomUUID()))).toBe("unverified");
    const taskPlan = { targetSha: sha, status: "planned" as const, markdown: "# Other task plan" };
    expect(await receipts.recordResult(runId, actor, taskPlan, proof(Buffer.from(JSON.stringify(taskPlan))))).toBe("conflict");
    const acceptedRaw = Buffer.from(JSON.stringify(acceptedResult));
    await expect(Promise.all([receipts.recordResult(runId, actor, acceptedResult, proof(acceptedRaw)), receipts.recordResult(runId, actor, acceptedResult, proof(acceptedRaw))]))
      .resolves.toEqual(["accepted", "accepted"]);
    const different = { ...result, review: { comments: [], changeSummary: "Changed" } };
    expect(await receipts.recordResult(runId, actor, different, proof(Buffer.from(JSON.stringify(different))))).toBe("conflict");
    expect(await receipts.input(actor)).toBeUndefined();
    expect(await receipts.result(task.id, runId)).toEqual(acceptedResult);
    await tasks.updateTask(task.id, { status: "SUPERSEDED" });
    expect(await receipts.recordResult(runId, actor, result, proof(raw))).toBe("missing");
  });
  it.each(["SLASH_FIX", "SLASH_BATCH", "ISSUE_PLANNED_IMPLEMENTATION"] as const)("binds original direct write authority for %s", async trigger => {
    const db = await freshPrismaClient();
    const tasks = new PrismaTaskStore(db);
    const receipts = new SubstrateReviewReceipts(db);
    const headSha = "d".repeat(40);
    const user = { gitlabUserId: 79, username: "driver", name: "Driver", email: "driver@example.test" };
    const project = { id: 1, pathWithNamespace: "sample/project" };
    const issue = trigger === "ISSUE_PLANNED_IMPLEMENTATION";
    const task = await tasks.createTask({ trigger, agent: "codex", project, headSha, triggerActor: user,
      ...(issue ? { issue: { iid: 9, title: "Export" }, payload: { substrateIssueBranch: "main", issueAutomation: { intent: "implementation" } } }
        : { mergeRequest: { iid: 9, sourceBranch: "topic", targetBranch: "main" }, generation: 1, approvalActor: user,
          payload: { noPlan: { noteId: "44", headSha, generation: 1 } } }) });
    await tasks.updateTask(task.id, { status: "RUNNING", runOwner: "owner", runClaimUntil: "2100-01-01T00:00:00.000Z" });
    const input = { targetSha: headSha, baseSha: headSha, targetBranch: "main", prompt: "Prepare a candidate",
      repositoryUrl: "https://git.example.test/sample/project.git", directActorId: 79,
      ...(issue ? { outputKind: "direct-issue-implementation" as const, issueIid: 9 }
        : { outputKind: "direct-mr-implementation" as const, sourceBranch: "topic", directNoteId: "44" }) };
    const visual = { ...input, browserArtifactsVersion: 1 as const };
    expect(await receipts.stageInput(task.id, "owner", task.id, visual)).toBe(false);
    if (issue) {
      await tasks.updateTask(task.id, { payload: { ...(task.payload as object), runnerSubstrateReview: true,
        substrateVisualVerification: "enabled", substrateVisualVerificationTrigger: "issueLabels" } });
      Object.assign(input, { browserArtifactsVersion: 1 });
    }
    expect(await receipts.stageInput(task.id, "owner", task.id, { ...input, directActorId: 80 })).toBe(false);
    expect(await receipts.stageInput(task.id, "owner", task.id, { ...input, targetBranch: "other" })).toBe(false);
    expect(await receipts.stageInput(task.id, "owner", task.id, input)).toBe(true);
    expect(await receipts.stagedInput(task.id, "owner", task.id)).toEqual(input);
    await tasks.updateTask(task.id, { payload: {} });
    expect(await receipts.stagedInput(task.id, "owner", task.id)).toBeUndefined();
  });

  it.each(["revoked", "metered"])("binds the explicit AGY Issue plan to its native OAuth account and original project grant (%s)", async scenario => {
    const db = await freshPrismaClient();
    const tasks = new PrismaTaskStore(db);
    const receipts = new SubstrateReviewReceipts(db);
    const runs = new PrismaActorRunStore(db);
    const project = { id: 1, pathWithNamespace: "sample/project" };
    const headSha = "d".repeat(40);
    const agent = "addon-agy";
    const credential = await tasks.createCredential({ agent, method: "oauth", addonLoginMethod: "interactive",
      label: "agy-plan", ownerGitlabUserId: 1, ownerUsername: "tester" });
    const grant = await tasks.createCredentialBinding({ credentialId: credential.id, runnerAgent: agent,
      targetKind: "project", targetRef: "1", boundByUserId: 1 });
    const payload = { runnerSubstrateReview: true, substrateIssueBranch: "main", providerRequest: { agent },
      providerResolved: { actual: "custom", gateway: "agy-native-oauth", model: "agy-default",
        credentialId: credential.id, addonBindingId: grant.id } };
    const triggerActor = { gitlabUserId: 42, username: "alice" };
    const task = await tasks.createTask({ trigger: "ISSUE_ASSIGNED_PLAN", agent, command: { kind: "issue-plan", agent },
      project, headSha, issue: { iid: 9, title: "Plan export" }, triggerActor, payload });
    await tasks.updateTask(task.id, { status: "RUNNING", runOwner: "owner", runClaimUntil: "2100-01-01T00:00:00.000Z" });
    expect(await receipts.stageInput(task.id, "owner", task.id, { targetSha: headSha, baseSha: headSha, targetBranch: "main",
      prompt: "Write an Issue plan", repositoryUrl: "https://git.example.test/sample/project.git",
      outputKind: "issue-plan", issueIid: 9 })).toBe(true);
    const actor = { atespace: "ci", name: "agy-issue", uid: randomUUID() };
    await runs.reserve({ actor, runId: task.id, taskId: task.id, targetSha: headSha, planHash: "test", templateVersion: "test",
      actorTemplate: { atespace: "ci", name: "review-template" } });
    await runs.compareAndSet(task.id, 0, { state: "running", actorUid: actor.uid });
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    expect(await receipts.bindManagerKey(task.id, actor, publicKey.export({ format: "jwk" }).x!)).toBe("accepted");
    const binding = () => receipts.modelBinding(actor, project, "agy-native-oauth");
    expect(await binding()).toMatchObject({ taskId: task.id, agentAddon: agent, credentialId: credential.id, model: "agy-default" });
    expect(await receipts.modelBinding(actor, project, "gemini-apikey")).toBeUndefined();
    await tasks.updateTask(task.id, { payload: { ...payload, providerRequest: { agent, model: "other" } } });
    expect(await binding()).toBeUndefined();
    await tasks.updateTask(task.id, { payload });
    expect(await binding()).toBeDefined();
    if (scenario === "revoked") {
      await tasks.deleteCredentialBinding(grant.id);
      expect(await binding()).toBeUndefined();
      return;
    }
    const usage = { input_tokens: 252, cached_input_tokens: 24, output_tokens: 58 };
    const result = { targetSha: headSha, status: "planned", markdown: "# Issue plan",
      activity: { steps: [], usage } } satisfies SubstrateReviewResult;
    const rawBody = Buffer.from(JSON.stringify(result));
    const context = Buffer.from(`ci-agent.substrate.review.result.v1\n${task.id}\n${actor.uid}\n`);
    const signature = sign(null, Buffer.concat([context, createHash("sha256").update(rawBody).digest()]), privateKey).toString("base64url");
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await receipts.recordResult(task.id, actor, result, { rawBody, signature })).toBe("accepted");
    }
    expect(await receipts.result(task.id, task.id)).toEqual(result);
    // The signed receipt supplies the counters, while the Worker owns the only usage frame.
    expect(parseAgentTokenUsage(await tasks.getLogs(task.id)).samples).toEqual([]);
    await tasks.addLog(task.id, "stdout", JSON.stringify({ type: "turn.completed", usage, thread_id: task.id }));
    expect(parseAgentTokenUsage(await tasks.getLogs(task.id)).total.totalTokens).toBe(310);
    const ledger = await tasks.listTokenUsageEvents("2000-01-01T00:00:00.000Z", "2100-01-01T00:00:00.000Z", { credentialId: credential.id });
    expect(ledger).toMatchObject([{ taskId: task.id, agent, credentialId: credential.id, usageActorGitlabUserId: triggerActor.gitlabUserId,
      inputTokens: 252, cachedInputTokens: 24, outputTokens: 58, totalTokens: 310 }]);
  });

  it.each(["ISSUE_ASSIGNED_PLAN", "ISSUE_PLAN_REVISED"] as const)("requires the pinned Issue and branch claim for %s", async trigger => {
    const db = await freshPrismaClient();
    const tasks = new PrismaTaskStore(db);
    const receipts = new SubstrateReviewReceipts(db);
    const headSha = "d".repeat(40);
    const project = { id: 1, pathWithNamespace: "sample/project" };
    const task = await tasks.createTask({ trigger, agent: "codex", project,
      issue: { iid: 9, title: "Plan export" }, payload: {} });
    await tasks.updateTask(task.id, { status: "RUNNING", runOwner: "owner", runClaimUntil: "2100-01-01T00:00:00.000Z",
      headSha, payload: { substrateIssueBranch: "main" } });
    const input = { targetSha: headSha, baseSha: headSha, targetBranch: "main", prompt: "Write an Issue plan",
      repositoryUrl: "https://git.example.test/sample/project.git", outputKind: "issue-plan" as const, issueIid: 9 };
    expect(await receipts.stageInput(task.id, "former-owner", task.id, input)).toBe(false);
    expect(await receipts.stageInput(task.id, "owner", task.id, { ...input, issueIid: 8 })).toBe(false);
    expect(await receipts.stageInput(task.id, "owner", task.id, { ...input, targetBranch: "stable" })).toBe(false);
    expect(() => receipts.stageInput(task.id, "owner", task.id, { ...input, baseSha: "e".repeat(40) })).toThrow();
    expect(await receipts.stageInput(task.id, "owner", task.id, input)).toBe(true);
    expect(await receipts.stagedInput(task.id, "owner", task.id)).toEqual(input);
    const actor = { atespace: "ci", name: "issue-plan-actor", uid: randomUUID() };
    const runs = new PrismaActorRunStore(db);
    await runs.reserve({ actor, runId: task.id, taskId: task.id, targetSha: headSha, planHash: "test", templateVersion: "test",
      actorTemplate: { atespace: "ci", name: "review-template" } });
    await runs.compareAndSet(task.id, 0, { state: "starting", actorUid: actor.uid });
    expect(await receipts.input(actor)).toMatchObject({ issueIid: 9, actorUid: actor.uid, targetSha: headSha });
    const manager = generateKeyPairSync("ed25519");
    expect(await receipts.bindManagerKey(task.id, actor, manager.publicKey.export({ format: "jwk" }).x!)).toBe("accepted");
    const result = { targetSha: headSha, status: "planned", markdown: "# Issue plan" } as const;
    const rawBody = Buffer.from(JSON.stringify(result));
    const context = Buffer.from(`ci-agent.substrate.review.result.v1\n${task.id}\n${actor.uid}\n`);
    const signature = sign(null, Buffer.concat([context, createHash("sha256").update(rawBody).digest()]),
      manager.privateKey).toString("base64url");
    await tasks.updateTask(task.id, { payload: { substrateIssueBranch: "stable" } });
    expect(await receipts.input(actor)).toBeUndefined();
    expect(await receipts.recordResult(task.id, actor, result, { rawBody, signature })).toBe("missing");
    await tasks.updateTask(task.id, { payload: { substrateIssueBranch: "main" }, runClaimUntil: "2000-01-01T00:00:00.000Z" });
    expect(await receipts.recordResult(task.id, actor, result, { rawBody, signature })).toBe("missing");
    // A shutdown detaches the Worker, not the signed receipt or its Actor.
    await tasks.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", "owner", {
      runOwner: undefined, runClaimUntil: undefined, workerPhase: undefined,
      payload: { substrateIssueBranch: "main", runnerSubstrateReview: true },
    });
    expect(await receipts.recordResult(task.id, actor, result, { rawBody, signature })).toBe("missing");
    expect(await receipts.result(task.id, task.id)).toBeUndefined();
    expect(await tasks.claimProcessTask({
      taskId: task.id, now: new Date().toISOString(), claimUntil: "2100-01-01T00:00:00.000Z",
      runOwner: "replacement", workerPhase: "PREPARING", substrateReview: true,
    })).toMatchObject({ runOwner: "replacement" });
    expect(await receipts.recordResult(task.id, actor, result, { rawBody, signature })).toBe("accepted");
    // A lost response may cause another identical PUT.
    expect(await receipts.recordResult(task.id, actor, result, { rawBody, signature })).toBe("accepted");
    expect(await receipts.result(task.id, task.id)).toEqual(result);
  });
  it.each(["MR_FIX_PLAN", "MR_FIX_PLAN_REVISED"] as const)("binds %s to its typed signed output without approving it", async trigger => {
    const db = await freshPrismaClient();
    const tasks = new PrismaTaskStore(db);
    const runs = new PrismaActorRunStore(db);
    const receipts = new SubstrateReviewReceipts(db);
    const headSha = "b".repeat(40);
    const project = { id: 1, pathWithNamespace: "sample/project" };
    const task = await tasks.createTask({ trigger, agent: "codex", project, headSha,
      mergeRequest: { iid: 17, sourceBranch: "topic", targetBranch: "main" }, payload: {} });
    await tasks.updateTask(task.id, { status: "RUNNING", runOwner: "owner", runClaimUntil: "2100-01-01T00:00:00.000Z" });
    const input = { targetSha: headSha, baseSha: "a".repeat(40), targetBranch: "main", prompt: "Write a repair plan",
      repositoryUrl: "https://git.example.test/sample/project.git" };
    const runId = task.id;
    expect(await receipts.stageInput(task.id, "owner", runId, input)).toBe(false);
    expect(await receipts.stageInput(task.id, "owner", runId, { ...input, outputKind: "mr-fix-plan" })).toBe(true);
    const actor = { atespace: "ci", name: "plan-actor", uid: randomUUID() };
    await runs.reserve({ actor, runId, taskId: task.id, targetSha: headSha, planHash: "test", templateVersion: "test",
      actorTemplate: { atespace: "ci", name: "review-template" } });
    await runs.compareAndSet(runId, 0, { state: "starting", actorUid: actor.uid });
    expect(await receipts.input(actor)).toMatchObject({ outputKind: "mr-fix-plan", runId, actorUid: actor.uid });
    const manager = generateKeyPairSync("ed25519");
    expect(await receipts.bindManagerKey(runId, actor, manager.publicKey.export({ format: "jwk" }).x!)).toBe("accepted");
    const context = Buffer.from(`ci-agent.substrate.review.result.v1\n${runId}\n${actor.uid}\n`);
    const proof = (value: unknown) => {
      const rawBody = Buffer.from(JSON.stringify(value));
      return { rawBody, signature: sign(null, Buffer.concat([context, createHash("sha256").update(rawBody).digest()]),
        manager.privateKey).toString("base64url") };
    };
    const review = { targetSha: headSha, status: "completed" as const, review: { comments: [] } };
    const plan = { targetSha: headSha, status: "planned" as const, markdown: "# MR Fix Plan: Empty list" };
    expect(await receipts.recordResult(runId, actor, review, proof(review))).toBe("conflict");
    expect(await receipts.recordResult(runId, actor, plan, proof(plan))).toBe("accepted");
    expect(await receipts.result(task.id, runId)).toEqual(plan);
    expect(await tasks.getMergeRequestPlanArtifactForTask(task.id)).toBeUndefined();
  });

  it.each(["MR_ASSIGNED_REVIEW", "MR_UPDATED_REVIEW", "large", "MR_FIX_PLAN", "MR_FIX_PLAN_APPROVED_IMPLEMENTATION"] as const)("requires live Actor, admitted template, same-project refs and a current lease through pack delivery (%s)", async scenario => {
    const large = scenario === "large";
    const trigger = scenario === "large" ? "MR_ASSIGNED_REVIEW" : scenario;
    const updated = trigger === "MR_UPDATED_REVIEW";
    const implementation = trigger === "MR_FIX_PLAN_APPROVED_IMPLEMENTATION";
    const { registerReviewCheckoutIntake } = await import("../apps/server/src/runtime/substrate/review-checkout-intake.ts");
    const db = await freshPrismaClient();
    const tasks = new PrismaTaskStore(db);
    const runs = new PrismaActorRunStore(db);
    const project = { id: 17, pathWithNamespace: "sample/project" };
    const credential = await tasks.createCredential({ agent: "codex", method: "oauth", label: "checkout-fixture",
      ownerGitlabUserId: 1, ownerUsername: "tester" });
    const root = await mkdtemp(path.join(tmpdir(), "checkout-intake-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const git = async (...args: string[]) => (await promisify(execFile)("git",
      ["-c", "core.hooksPath=/dev/null", "-c", "user.name=Test", "-c", "user.email=test@example.test", ...args],
      { cwd: root })).stdout.trim();
    await git("init", "--template=", "--object-format=sha1");
    await git("commit", "--allow-empty", "-m", "base");
    const baseSha = await git("rev-parse", "HEAD");
    await git("commit", "--allow-empty", "-m", "head");
    const headSha = await git("rev-parse", "HEAD");
    const mergeRequest = { iid: 17, sourceBranch: "topic", targetBranch: "main" };
    const user = { gitlabUserId: 1, username: "tester" };
    const scope = implementation || trigger === "MR_FIX_PLAN"
      ? { project, mergeRequestIid: mergeRequest.iid, sourceBranch: mergeRequest.sourceBranch, headSha, gitlabUserId: user.gitlabUserId }
      : undefined;
    const receipts = new SubstrateReviewReceipts(db, undefined, scope);
    let approvedPlan: { artifactId: string; planHash: string; approvalNoteId: string } | undefined;
    if (implementation) {
      const prior = await tasks.createTask({ trigger: "MR_FIX_PLAN", agent: "codex", headSha, project, mergeRequest,
        generation: 1, triggerActor: user, payload: {} });
      await tasks.updateTask(prior.id, { status: "COMPLETED" });
      const artifact = await tasks.createMergeRequestPlanArtifact({ taskId: prior.id, projectId: project.id,
        mergeRequestIid: mergeRequest.iid, sourceBranch: "topic", targetBranch: "main", headSha, generation: 1,
        planHash: "c".repeat(64), sourcePath: "/synthetic/source.md", sourceTokenHash: "fixture",
        publicSourceUrl: "https://example.test/plan", plannotatorUrl: "https://example.test/annotation" });
      approvedPlan = { artifactId: artifact.id, planHash: artifact.planHash, approvalNoteId: "42" };
    }
    const task = await tasks.createTask({ trigger, agent: "codex", headSha, project, mergeRequest,
      ...(scope && { generation: 1, triggerActor: user }), ...(implementation && { approvalActor: user }),
      payload: { ...(approvedPlan && { approvedPlan }), runnerSubstrateReview: true, providerResolved: { actual: "custom", gateway: "codex-native-oauth",
        model: "fixture", credentialId: credential.id } } });
    const runId = task.id;
    await tasks.updateTask(runId, { status: "RUNNING", runOwner: "owner", runClaimUntil: "2100-01-01T00:00:00.000Z" });
    const mode = approvedPlan ? { outputKind: "approved-mr-implementation" as const, sourceBranch: "topic",
      approvedPlan: { ...approvedPlan, approverUserId: user.gitlabUserId } }
      : scope ? { outputKind: "mr-fix-plan" as const } : updated ? { reviewMode: "updated" as const } : {};
    const input = { targetSha: headSha, baseSha: implementation ? headSha : baseSha, targetBranch: "main",
      ...mode, prompt: "Review", repositoryUrl: "https://git.example.test/sample/project.git" };
    if (approvedPlan) {
      expect(await receipts.stageInput(runId, "owner", runId, input)).toBe(false);
      await tasks.approveMergeRequestPlanArtifact({ artifactId: approvedPlan.artifactId, approvalNoteId: approvedPlan.approvalNoteId,
        implementationTaskId: runId, approvalActor: user, approvedByUsername: user.username });
    }
    expect(await receipts.stageInput(runId, "owner", runId, input)).toBe(true);
    const actor = { atespace: "ci", name: "checkout-actor", uid: randomUUID() };
    await runs.reserve({ actor, runId, taskId: runId, targetSha: headSha, planHash: "test", templateVersion: "bounded",
      actorTemplate: { atespace: "ci", name: "checkout-template" } });
    await runs.compareAndSet(runId, 0, { state: "running", actorUid: actor.uid });
    const { headers: signed, verify } = await signedReviewActor(actor);
    const headers = { ...signed, ...(large && { "x-checkout-budget": "large" }) };
    const mr = { iid: 17, draft: Boolean(scope), project_id: 17, target_project_id: 17, source_project_id: 17, source_branch: "topic", target_branch: "main",
      state: "opened", diff_refs: { head_sha: headSha, base_sha: baseSha } };
    const gitlab = { getProject: vi.fn(async () => ({ id: 17, path_with_namespace: project.pathWithNamespace })),
      getMergeRequest: vi.fn(async () => mr) };
    const scratch = path.join(root, "ci-agent-review-packs");
    if (large) await mkdir(scratch, { mode: 0o700 });
    let revoke = false;
    const workspace = { prepareVerifiedViewEvidence: vi.fn(async () => {
      const workspacePath = path.join(large ? path.join(scratch, "active") : root, `copy-${randomUUID()}.git`);
      await git("clone", "--bare", "--no-local", root, workspacePath);
      if (revoke) await tasks.updateTask(runId, { runClaimUntil: "2000-01-01T00:00:00.000Z" });
      return { workspacePath, release: () => rm(workspacePath, { recursive: true, force: true }) };
    }) };
    const { parseSubstrateDeploymentConfig } = await import("../apps/server/src/runtime/substrate/review-config.ts");
    const { packCheckoutProject, reviewActorPlan, scopedMrPackOptions } = await import("../apps/server/src/runtime/substrate/review-runtime.ts");
    const pin = (name: string, digest: string) => "registry.test/" + name + "@sha256:" + digest.repeat(64);
    const route = { project, reviewOrigin: "https://review.example.test", workerSelector: { pool: "test" },
      resources: { cpuMillicores: 500, memoryBytes: 1_073_741_824 }, model: { provider: "codex-native-oauth" },
      images: { checkout: pin("checkout", "1"), codex: pin("codex", "2"), manager: pin("manager", "3") } };
    const deployment = parseSubstrateDeploymentConfig({ address: "control.example.test:443", atespace: "ci",
      tokenFile: "/run/test/token", review: { ...route, project: { id: 10, pathWithNamespace: "sample/primary" },
        allowMrFixPlan: true, approvedMrImplementation: { images: { ...route.images, manager: pin("writer", "4") } },
        gitlabCredentialUri: "ate-secret://k8s.io/fixture/primary/read" },
      scopedMrImplementation: scope,
      additionalReviews: scope ? [] : [{ ...route, checkoutSource: "review-pack-v1", allowUpdatedReview: updated, ...(large && { largeReviewScratch: scratch }) }] });
    const secondary = scope ? scopedMrPackOptions(deployment.review!, scope) : deployment.additionalReviews![0]!;
    const control = { getActorTemplate: async () => undefined };
    expect(packCheckoutProject("ci", deployment.review!, control)).toBeUndefined();
    const runtime = reviewActorPlan({ ...control,
      createActorTemplate: async template => ({ ...template, metadata: { ...template.metadata, uid: randomUUID(), version: "1" } }),
    }, "ci", secondary, "https://git.example.test");
    const plan = await runtime.plan(await tasks.getTask(runId), undefined, new AbortController().signal);
    expect(plan.rules).toHaveLength(1);
    expect(plan.rules[0]).toMatchObject({ https: { hostnames: ["review.example.test"] } });
    function intake(allowUpdatedReview = updated) {
      const app = Fastify();
      registerReviewCheckoutIntake(app, { gitlabOrigin: "https://git.example.test", projects: [
        packCheckoutProject("ci", { ...secondary, allowUpdatedReview }, control)!,
      ], receipts, tasks, workspace, gitlab, verify });
      onTestFinished(() => app.close());
      return app;
    }
    const app = intake();
    const url = `/internal/substrate/runs/${runId}/checkout.pack`;
    expect((await app.inject({ url, headers: { authorization: "Bearer invalid" } })).statusCode).toBe(401);
    expect((await app.inject({ url, headers })).statusCode).toBe(404);
    const manager = generateKeyPairSync("ed25519");
    expect(await receipts.bindManagerKey(runId, actor, manager.publicKey.export({ format: "jwk" }).x!)).toBe("accepted");
    const change = (templateVersion: string) => db.substrateActorRun.update({ where: { runId }, data: { templateVersion } });
    await change("other");
    expect((await app.inject({ url, headers })).statusCode).toBe(404);
    await change(plan.templateVersion);
    expect((await app.inject({ url, headers: large ? signed : { ...signed, "x-checkout-budget": "large" } })).statusCode).toBe(404);
    const actorId = (actorUid: string) => db.substrateActorRun.update({ where: { runId }, data: { actorUid } });
    await actorId(randomUUID());
    expect((await app.inject({ url, headers })).statusCode).toBe(404);
    await actorId(actor.uid);
    await db.$executeRawUnsafe('UPDATE "AgentCredential" SET "disabledReason" = $1 WHERE id = $2', "manual", credential.id);
    expect((await app.inject({ url, headers })).statusCode).toBe(404);
    await db.$executeRawUnsafe('UPDATE "AgentCredential" SET "disabledReason" = NULL WHERE id = $1', credential.id);
    expect(gitlab.getProject).not.toHaveBeenCalled();
    if (scope) {
      const primary = deployment.review!.project;
      expect(await receipts.codexModelState(actor, primary)).toMatchObject({ taskId: runId, project });
      for (const denied of [undefined, { ...scope, gitlabUserId: 2 }, { ...scope, mergeRequestIid: 18 },
        { ...scope, headSha: baseSha }, { ...scope, sourceBranch: "other" }, { ...scope, project: primary }]) {
        const other = new SubstrateReviewReceipts(db, undefined, denied);
        expect(await other.checkoutLease(runId, actor)).toBeUndefined();
        expect(await other.codexModelState(actor, primary, [project])).toBeUndefined();
      }
      gitlab.getMergeRequest.mockResolvedValueOnce({ ...mr, draft: false });
      expect((await intake().inject({ url, headers })).statusCode).toBe(404);
      gitlab.getMergeRequest.mockResolvedValueOnce({ ...mr, source_branch: "renamed" });
      expect((await intake().inject({ url, headers })).statusCode).toBe(404);
    }
    if (updated) {
      expect((await intake(false).inject({ url, headers })).statusCode).toBe(404);
      expect(gitlab.getProject).not.toHaveBeenCalled();
      gitlab.getMergeRequest.mockResolvedValueOnce({ ...mr, source_branch: "renamed" });
      expect((await intake().inject({ url, headers })).statusCode).toBe(404);
    }
    const moved = intake();
    gitlab.getProject.mockResolvedValueOnce({ id: 17, path_with_namespace: "other/project" });
    expect((await moved.inject({ url, headers })).statusCode).toBe(404);
    expect((await moved.inject({ url, headers })).statusCode).toBe(429);
    gitlab.getMergeRequest.mockResolvedValueOnce({ ...mr, source_project_id: 42 });
    expect((await intake().inject({ url, headers })).statusCode).toBe(404);
    expect(workspace.prepareVerifiedViewEvidence).not.toHaveBeenCalled();
    let concurrent: number | undefined;
    gitlab.getProject.mockImplementationOnce(async () => {
      concurrent = (await app.inject({ url, headers })).statusCode;
      return { id: project.id, path_with_namespace: project.pathWithNamespace };
    });
    const result = await app.inject({ url, headers });
    expect(concurrent).toBe(429);
    expect(result.statusCode).toBe(200);
    expect(result.rawPayload.subarray(0, 4).toString()).toBe("PACK");
    const sha256 = createHash("sha256").update(result.rawPayload).digest("hex");
    expect(result.headers["x-checkout-sha256"]).toBe(large ? sha256 : undefined);
    const checkout = await mkdtemp(path.join(tmpdir(), "checkout-consumer-"));
    onTestFinished(() => rm(checkout, { recursive: true, force: true }));
    const consumerGit = async (...args: string[]) => (await promisify(execFile)("git", args, { cwd: checkout })).stdout.trim();
    await consumerGit("init", "--template=", "--object-format=sha1");
    // @ts-expect-error The checkout image uses a plain ESM helper.
    const { importReviewPack, importLargeReviewPack } = await import("../docker/substrate-review/checkout-pack.mjs");
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(new Uint8Array(result.rawPayload),
      { headers: { ...(large && { "x-checkout-sha256": sha256 }), "content-type": String(result.headers["content-type"]), "content-length": String(result.headers["content-length"]) } }));
    vi.stubEnv("CI_AGENT_REVIEW_ORIGIN", route.reviewOrigin);
    try {
      await (large ? importLargeReviewPack : importReviewPack)({ ...input, runId }, checkout, AbortSignal.timeout(5_000));
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(fetch).toHaveBeenCalledWith(route.reviewOrigin + url, expect.objectContaining({ redirect: "error" }));
    } finally {
      fetch.mockRestore();
      vi.unstubAllEnvs();
    }
    await consumerGit("fsck", "--connectivity-only", "--no-dangling", headSha);
    await consumerGit("checkout", "--detach", headSha);
    expect(await consumerGit("rev-parse", "HEAD")).toBe(headSha);
    expect(await consumerGit("rev-list", "HEAD")).toBe(implementation ? headSha : headSha + "\n" + baseSha);
    expect(await consumerGit("remote")).toBe("");
    expect(result.headers["cache-control"]).toBe("no-store");
    expect((await app.inject({ url, headers })).statusCode).toBe(429);
    revoke = true;
    const next = intake();
    const rejected = await next.inject({ url, headers });
    expect(rejected.statusCode).toBe(404);
    expect(rejected.rawPayload.length).toBe(0);
    expect((await next.inject({ url, headers })).statusCode).toBe(404);
    expect(workspace.prepareVerifiedViewEvidence).toHaveBeenCalledTimes(2);
    if (process.env.GITHUB_ACTIONS === "true") {
      const docker = (...args: string[]) => promisify(execFile)("docker", args, { timeout: 120_000 });
      await writeFile(path.join(root, "fixture.pack"), result.rawPayload);
      await writeFile(path.join(root, "fixture.json"), JSON.stringify({ runId, actorUid: actor.uid, ...input }));
      const image = "dev-agent-checkout:bounded";
      await docker("build", "-f", "docker/substrate-review-checkout.Dockerfile", "-t", image, ".");
      const container = await docker("run", "--rm", "--network", "none", "--pull", "never",
        "-v", path.join(root, "fixture.pack") + ":/fixture.pack:ro", "-v", path.join(root, "fixture.json") + ":/fixture.json:ro",
        "-v", path.resolve("tests/helpers/checkout-response.mjs") + ":/fixture.mjs:ro",
        "-e", "NODE_OPTIONS=--import=/fixture.mjs", "-e", "CI_AGENT_REVIEW_ORIGIN=" + route.reviewOrigin,
        ...(large ? ["-e", "EXPECT_LARGE_DIGEST=" + sha256] : []),
        image, "--checkout-pack-v1", ...(large ? ["--large-review"] : []));
      expect(container.stdout).toContain("Verified bounded checkout " + headSha);
    }
  }, 180_000);

  it("only serves the pinned project environment to the current signed review manager", async () => {
    const db = await freshPrismaClient();
    const store = new PrismaTaskStore(db);
    const receipts = new SubstrateReviewReceipts(db);
    const runs = new PrismaActorRunStore(db);
    const targetSha = "c".repeat(40);
    const project = { id: 17, pathWithNamespace: "sample/project" };
    const task = await store.createTask({ trigger: "MR_ASSIGNED_REVIEW", agent: "codex", headSha: targetSha,
      mergeRequest: { iid: 17, sourceBranch: "topic", targetBranch: "main" },
      project, payload: { runnerSubstrateReview: true } });
    await store.updateTask(task.id, { status: "RUNNING", runOwner: "owner", runClaimUntil: "2100-01-01T00:00:00.000Z" });
    const runId = task.id;
    const actor = { atespace: "ci", name: "review-actor", uid: randomUUID() };
    const environment = createProjectEnvironment(db, Buffer.alloc(32, 37));
    const values = { SYNTHETIC_VALUE: randomUUID() };
    expect(await environment.set(project.id, "SYNTHETIC_VALUE", values.SYNTHETIC_VALUE)).toBe("saved");
    const revision = (await environment.revision(project.id))!;
    expect(revision).toBeDefined();
    const input = { targetSha, baseSha: "b".repeat(40), targetBranch: "main", projectEnvironmentRevision: revision,
      prompt: "Inspect $SYNTHETIC_VALUE", repositoryUrl: "https://git.example.test/sample/project.git" };
    expect(await receipts.stageInput(task.id, "owner", runId, input)).toBe(true);
    expect(await receipts.stageInput(task.id, "owner", runId, { ...input, projectEnvironmentRevision: randomUUID() })).toBe(false);
    await runs.reserve({ actor, runId, taskId: task.id, targetSha, planHash: "test", templateVersion: "test",
      actorTemplate: { atespace: "ci", name: "review-template" } });
    await runs.compareAndSet(runId, 0, { state: "starting", actorUid: actor.uid });
    const { headers, verify } = await signedReviewActor(actor);
    const manager = generateKeyPairSync("ed25519");
    const route = `/internal/substrate/runs/${runId}`;
    const app = Fastify();
    const read = vi.fn(environment.read);
    const run = vi.fn(async () => ({ stdout: "ok", stderr: "", exitCode: 0 }));
    const enabled = vi.fn((id: string, owner: string) => id === task.id && owner === "owner");
    registerSubstrateReviewIntake(app, receipts, verify, undefined, read, [], undefined, { enabled, run });
    const payload = JSON.stringify({ targetSha, revision });
    const signed = (domain = "task-env", uid: string = actor.uid, content = payload) => {
      const prefix = Buffer.from(`ci-agent.substrate.review.${domain}.v1\n${runId}\n${uid}\n`);
      return sign(null, Buffer.concat([prefix, createHash("sha256").update(content).digest()]), manager.privateKey).toString("base64url");
    };
    const tools = { nonce: randomUUID(), targetSha, command: { op: "list" } };
    const call = (value = tools, domain = "project-tools") => app.inject({ method: "POST", url: route + "/project-tools",
      headers: { ...headers, "x-dev-agent-manager-signature": signed(domain, actor.uid, JSON.stringify(value)) }, payload: value });
    const post = (signature = signed(), body = payload) => app.inject({ method: "POST", url: route + "/task-env",
      headers: { ...headers, "x-dev-agent-manager-signature": signature }, payload: body });
    try {
      expect((await post()).statusCode).toBe(403);
      const bind = (projectEnvironmentRevision?: string) => app.inject({ method: "PUT", url: route + "/manager-key", headers,
        payload: { publicKey: manager.publicKey.export({ format: "jwk" }).x, projectEnvironmentRevision } });
      expect((await bind()).statusCode).toBe(409);
      expect((await bind(randomUUID())).statusCode).toBe(409);
      expect((await bind(revision)).statusCode).toBe(204);
      const discovery = (await app.inject({ url: route + "/input", headers })).json();
      expect(discovery.supportsProjectTools).toBe(true);
      expect(discovery.runOwner).toBeUndefined();
      expect((await call(tools, "task-env")).statusCode).toBe(403);
      expect((await call({ ...tools, targetSha: "0".repeat(40) })).statusCode).toBe(403);
      expect(run).not.toHaveBeenCalled();
      expect((await call()).json()).toEqual({ stdout: "ok", stderr: "", exitCode: 0 });
      expect(run).toHaveBeenCalledWith(task.id, "owner", "substrate", tools.command, expect.any(AbortSignal), tools.nonce);
      expect((await post(signed("result"))).statusCode).toBe(403);
      expect((await post(signed("task-env", randomUUID()))).statusCode).toBe(403);
      expect((await post(signed(), payload + " ")).statusCode).toBe(403);
      expect(read).not.toHaveBeenCalled();
      const result = await post();
      expect(result.statusCode).toBe(200);
      expect(result.headers["cache-control"]).toBe("no-store");
      expect(result.json()).toEqual({ revision, values });
      expect(read).toHaveBeenCalledWith(project.id);
      expect(JSON.stringify(await receipts.input(actor))).not.toContain(values.SYNTHETIC_VALUE);
      expect(await receipts.stagedInput(task.id, "owner", runId)).toEqual(input);
      expect(await environment.set(project.id, "SYNTHETIC_VALUE", randomUUID())).toBe("saved");
      expect((await post()).statusCode).toBe(403);
      expect(await environment.remove(project.id, "SYNTHETIC_VALUE")).toBe("saved");
      expect(await environment.revision(project.id)).toBeUndefined();
      expect((await post()).statusCode).toBe(403);
      read.mockImplementationOnce(async () => {
        await store.updateTask(task.id, { status: "CANCELLED" });
        return { revision, values };
      });
      expect((await post()).statusCode).toBe(403);
      expect((await post()).statusCode).toBe(403);
      expect(read).toHaveBeenCalledTimes(4);
      expect((await call()).statusCode).toBe(403);
      expect(run).toHaveBeenCalledTimes(1);
    } finally { await app.close(); }
  });

  it.each([1, 2, "resources-only"])("binds Playwright %s to a live review and applies project access to saved evidence", async mode => {
    const version = mode === 1 ? 1 : 2;
    const db = await freshPrismaClient();
    const store = new PrismaTaskStore(db);
    const root = await mkdtemp(path.join(tmpdir(), "native-browser-receipt-"));
    const receipts = new SubstrateReviewReceipts(db, root);
    const runs = new PrismaActorRunStore(db);
    const targetSha = "a".repeat(40);
    const task = await store.createTask({ trigger: "MR_UPDATED_REVIEW", agent: "codex", headSha: targetSha,
      mergeRequest: { iid: 17, sourceBranch: "topic", targetBranch: "main" },
      project: { id: 1, pathWithNamespace: "sample/project" }, payload: { runnerSubstrateReview: true } });
    await store.updateTask(task.id, { status: "RUNNING", runOwner: "owner", runClaimUntil: "2100-01-01T00:00:00.000Z" });
    const runId = task.id;
    const actor = { atespace: "ci", name: "review-actor", uid: randomUUID() };
    const input = { targetSha, baseSha: "b".repeat(40), targetBranch: "main", browserArtifactsVersion: 1 as const,
      prompt: "Review", repositoryUrl: "https://git.example.test/sample/project.git", reviewMode: "updated" as const };
    expect(await receipts.stageInput(task.id, "owner", runId, input)).toBe(true);
    await runs.reserve({ actor, runId, taskId: task.id, targetSha, planHash: "test", templateVersion: "test",
      actorTemplate: { atespace: "ci", name: "review-template" } });
    await runs.compareAndSet(runId, 0, { state: "starting", actorUid: actor.uid });
    const { headers, verify } = await signedReviewActor(actor);
    const manager = generateKeyPairSync("ed25519");
    const route = `/internal/substrate/runs/${runId}`;
    const app = Fastify();
    const config = loadConfig({ RUNNER_IMAGE: "runner:latest", BROWSER_ARTIFACT_ROOT: root });
    const { taskForUser, hasProjectAccess } = createRouteAccess({ config, store, userAuth: { enabled: true,
      hasProjectAccess: async (user, project, minimum) => user.id === 7 && project === 1 && minimum === 20 } });
    app.addHook("onRequest", async request => {
      if (request.headers["x-reader"]) setOauthUser(request, { id: Number(request.headers["x-reader"]), scopes: ["read_api"] } as AuthenticatedGitLabUser);
    });
    registerTaskDetailRoutes(app, { config, store, taskForUser, hasProjectAccess, sessions: {}, taskApiOptions: () => ({}),
      taskProfileFiltered: async () => ({}), readSubagentThreads: async () => [], operatorLogRedactor: createTaskRedactor({ secrets: [] }) });
    registerSubstrateReviewIntake(app, receipts, verify);
    const operation = { action: "open", status: "ok", timestamp: "2026-01-01T00:00:00.000Z" };
    function pngChunk(kind: string, bytes: Buffer) {
      const chunk = Buffer.concat([Buffer.alloc(4), Buffer.from(kind), bytes, Buffer.alloc(4)]);
      chunk.writeUInt32BE(bytes.length);
      chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
      return chunk;
    }
    const png = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"),
      pngChunk("IHDR", Buffer.from("00000001000000010802000000", "hex")),
      pngChunk("IDAT", deflateSync(Buffer.from([0, 255, 0, 0]))), pngChunk("IEND", Buffer.alloc(0))]);
    const movie = await readFile(new URL("./fixtures/browser-blue.webm", import.meta.url));
    const recording = { bytes: movie.length, sha256: createHash("sha256").update(movie).digest("hex") };
    const bundle = { version, targetSha, ...(version === 2 && { recording }), operations: [
      { ...operation, ...(version === 2 && { videoTimeMs: 0 }) },
      { action: "text", status: "failed", timestamp: "2026-01-01T00:00:00.001Z" },
      { ...operation, action: "screenshot", timestamp: "2026-01-01T00:00:00.002Z", pngBase64: png.toString("base64") }] };
    function proof(value: unknown, kind = "browser-artifacts", pair = manager) {
      const rawBody = Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value));
      const prefix = Buffer.from(`ci-agent.substrate.review.${kind}.v1\n${runId}\n${actor.uid}\n`);
      return { rawBody, signature: sign(null, Buffer.concat([prefix, createHash("sha256").update(rawBody).digest()]),
        pair.privateKey).toString("base64url") };
    }
    const upload = async ({ rawBody, signature } = proof(bundle), endpoint = "browser-artifacts") =>
      (await app.inject({ method: "PUT", url: route + "/" + endpoint, payload: rawBody,
        headers: { ...headers, "x-dev-agent-manager-signature": signature } })).statusCode;
    const video = proof(movie, "browser-recording");
    const sendVideo = async (signed = video, extra: Record<string, string> = {}) =>
      (await app.inject({ method: "PUT", url: route + "/browser-recording", payload: signed.rawBody,
        headers: { ...headers, "content-type": "video/webm", "x-dev-agent-manager-signature": signed.signature, ...extra } })).statusCode;
    try {
      expect((await app.inject({ url: route + "/input", headers })).json()).toMatchObject({
        browserArtifactsVersion: 1, supportsBrowserRecording: true, supportsBrowserOperationScreenshots: true, supportsBrowserTestResources: true, supportsReviewActivity: true, supportsLiveReviewActivity: true, supportsReviewPreparation: true,
      });
      expect(await sendVideo(video, { authorization: "Bearer invalid" })).toBe(401);
      expect(await sendVideo(video, { "content-type": "application/json" })).toBe(415);
      expect(await sendVideo()).toBe(404);
      expect(await upload()).toBe(403);
      expect(await receipts.bindManagerKey(runId, actor, manager.publicKey.export({ format: "jwk" }).x!)).toBe("accepted");
      const prep = async (reviewStore: unknown, kind = "activity") => {
        const { rawBody, signature } = proof({ targetSha, reviewStore }, kind);
        return (await app.inject({ method: "POST", url: route + "/activity", payload: rawBody,
          headers: { ...headers, "x-dev-agent-manager-signature": signature } })).statusCode;
      };
      if (mode === "resources-only") {
        expect(await prep({ state: "exit", exitCode: 256 })).toBe(400);
        expect(await prep({ state: "unmounted", stderr: "never" })).toBe(400);
        expect(await prep({ state: "skipped" }, "result")).toBe(403);
        expect(await prep({ state: "exit", exitCode: 124 })).toBe(204);
        expect(await prep({ state: "exit", exitCode: 124 })).toBe(204);
        const name = "Temporary item";
        const resources = [{ name, createdAt: operation.timestamp }];
        const noMedia = { version, targetSha, operations: [], resources };
        expect(await upload(proof({ ...noMedia, resources: [{ ...resources[0], url: "https://private.example" }] }))).toBe(400);
        expect(await upload(proof(noMedia, "browser-artifacts", generateKeyPairSync("ed25519")))).toBe(403);
        expect(await upload(proof(noMedia))).toBe(204);
        expect(await upload(proof(noMedia))).toBe(204);
        expect(await sendVideo()).toBe(404);
        expect(await upload(proof({ targetSha, status: "completed", review: { comments: [] } }, "result"), "result")).toBe(204);
        await store.updateTask(task.id, { status: "COMPLETED", completedAt: new Date().toISOString() });
        const detail = "/api/tasks/" + task.id;
        const read = await app.inject({ url: detail, headers: { "x-reader": "7" } });
        expect(read.statusCode).toBe(200);
        expect(read.json().browserArtifacts).toMatchObject({ available: true, operations: [],
          resources: [{ name, status: "created", createdAt: operation.timestamp }] });
        expect(await prep({ state: "unmounted" })).toBe(404);
        const logs = [{ stream: "system", message: "系统预处理 · 浏览器评审依赖：离线安装失败（退出码 124），继续评审" }];
        expect(await store.getLogs(task.id)).toMatchObject(logs);
        expect(read.json().logs).toMatchObject(logs);
        expect((await app.inject({ url: detail, headers: { "x-reader": "8" } })).statusCode).toBe(404);
        return;
      }
      expect(await sendVideo()).toBe(404);
      expect(await sendVideo(proof(movie, "browser-artifacts"))).toBe(403);
      expect(await sendVideo(proof(movie, "browser-recording", generateKeyPairSync("ed25519")))).toBe(403);
      expect(await sendVideo({ ...video, rawBody: Buffer.from("invalid") })).toBe(403);
      expect(await sendVideo(proof(Buffer.alloc(8_388_609), "browser-recording"))).toBe(413);
      expect(await sendVideo(proof(Buffer.from("invalid"), "browser-recording"))).toBe(400);
      expect(await upload(proof(bundle, "result"))).toBe(403);
      expect(await upload(proof(bundle, "browser-artifacts", generateKeyPairSync("ed25519")))).toBe(403);
      expect(await upload({ ...proof(bundle), rawBody: Buffer.from("invalid") })).toBe(403);
      expect(await upload(proof({ ...bundle, targetSha: "b".repeat(40) }))).toBe(404);
      expect(await upload(proof({ ...bundle, secret: "denied" }))).toBe(400);
      expect(await upload(proof("x".repeat(1_572_865)))).toBe(413);
      expect(await upload(proof("x".repeat(524_289)), "result")).toBe(413);
      expect(await upload(proof("x".repeat(524_289)))).toBe(400);
      const unavailable = new SubstrateReviewReceipts(db, "not-absolute");
      expect(await unavailable.recordBrowserArtifacts(runId, actor, proof(bundle), async () => true)).toBe("storage");
      for (const other of [{ ...actor, uid: randomUUID() }, { ...actor, epoch: "previous" }]) {
        expect(await receipts.authorizeBrowserRecording(runId, other)).toBeUndefined();
        expect(await receipts.recordBrowserArtifacts(runId, other, proof(bundle), async () => true)).toBe("missing");
      }
      await db.$executeRawUnsafe('UPDATE "SubstrateReviewReceipt" SET input = input - \'browserArtifactsVersion\' WHERE "runId" = $1', runId);
      expect(await prep({ state: "unmounted" })).toBe(404);
      expect(await upload()).toBe(404);
      expect(await receipts.stageInput(task.id, "owner", runId, input)).toBe(false);
      await db.$executeRawUnsafe('UPDATE "SubstrateReviewReceipt" SET input = $1::jsonb WHERE "runId" = $2', JSON.stringify(input), runId);
      await store.updateTask(task.id, { runClaimUntil: "2000-01-01T00:00:00.000Z" });
      expect(await upload()).toBe(404);
      await store.updateTask(task.id, { runClaimUntil: "2100-01-01T00:00:00.000Z" });
      expect(await receipts.recordBrowserArtifacts(runId, actor, proof(bundle), async () => false)).toBe("missing");
      expect(await readdir(root)).toEqual([]);
      expect((await store.getLogs(task.id)).some(row => row.message.includes("browser_action"))).toBe(false);
      expect(await upload()).toBe(204);
      expect(await upload()).toBe(204);
      expect(await upload(proof({ ...bundle, operations: [...bundle.operations, operation] }))).toBe(409);
      if (version === 2) {
        const receive = await receipts.authorizeBrowserRecording(runId, actor);
        expect(await receive!(video, async () => false)).toBe("missing");
        await store.updateTask(task.id, { runOwner: "next" });
        expect(await receive!(video, async () => true)).toBe("missing");
        const preview = await app.inject({ url: "/api/tasks/" + task.id, headers: { "x-reader": "7" } });
        expect(preview.json().browserArtifacts.operations[0].videoUrl).toBeUndefined();
        expect(preview.json().browserArtifacts.operations.at(-1).screenshotUrl).toBeTruthy();
        expect(await sendVideo()).toBe(204);
        expect(await sendVideo()).toBe(204);
      } else expect(await sendVideo()).toBe(404);
      expect(await readdir(root)).toEqual([task.id]);
      const failure = { targetSha, status: "failed", stage: "browser-artifacts", activity: {
        steps: [{ tool: "git diff", status: "completed", exitCode: 0 }, { tool: "shell", status: "failed", exitCode: 9 }],
        usage: { input_tokens: 45, cached_input_tokens: 10, output_tokens: 5 },
      } };
      expect(await upload(proof(failure, "result", generateKeyPairSync("ed25519")), "result")).toBe(403);
      await store.updateTask(task.id, { runClaimUntil: "2000-01-01T00:00:00.000Z" });
      expect(await upload(proof(failure, "result"), "result")).toBe(404);
      expect(JSON.stringify(await store.getLogs(task.id))).not.toContain("command_execution");
      await store.updateTask(task.id, { runClaimUntil: "2100-01-01T00:00:00.000Z" });
      const step = { tool: "git diff", status: "running", command: "git diff -- src/synthetic.ts" };
      const live = async (value: unknown, domain = "activity") => {
        const { signature, rawBody } = proof({ targetSha, activity: { steps: [value] } }, domain);
        return (await app.inject({ method: "POST", url: route + "/activity", payload: rawBody,
          headers: { ...headers, "x-dev-agent-manager-signature": signature } })).statusCode;
      };
      expect(await live(step, "result")).toBe(403);
      expect(await Promise.all([live(step), live(step)])).toEqual([204, 204]);
      const readLive = async (id: string) => app.inject({ url: "/api/tasks/" + task.id + "/logs", headers: { "x-reader": id } });
      expect((await readLive("8")).statusCode).toBe(404);
      const before = await readLive("7");
      expect(before.statusCode).toBe(200);
      expect(before.body).toContain("git diff -- src/synthetic.ts");
      expect(before.body).toContain("item.started");
      expect(await live({ ...step, status: "completed", exitCode: 0, output: "changed lines" })).toBe(204);
      expect(await live(step)).toBe(204);
      expect((await readLive("7")).body).toContain("changed lines");
      expect(JSON.stringify(await store.getLogs(task.id))).not.toContain("synthetic.ts");
      expect((await store.getTask(task.id))?.status).toBe("RUNNING");
      expect(await Promise.all([1, 2].map(() => upload(proof(failure, "result"), "result")))).toEqual([204, 204]);
      expect(await upload(proof({ ...failure, stage: "process" }, "result"), "result")).toBe(409);
      expect(await upload()).toBe(404);
      expect(await sendVideo()).toBe(404);
      await store.updateTask(task.id, { status: "FAILED", completedAt: new Date().toISOString() });
      const detail = "/api/tasks/" + task.id;
      const reader = { "x-reader": "7" };
      const response = await app.inject({ url: detail, headers: reader });
      expect(response.statusCode).toBe(200);
      const commands = (await store.getLogs(task.id)).filter(log => log.message.includes("command_execution"));
      expect(await live(step)).toBe(404);
      expect(commands.map(log => JSON.parse(log.message).item)).toMatchObject([
        { command: "git diff", status: "running" },
        { command: "git diff", exit_code: 0 }, { command: "执行命令", exit_code: 9 },
      ]);
      expect(response.json().tokenUsage.total).toMatchObject({ totalTokens: 50, cachedInputTokens: 10 });
      const url = response.json().browserArtifacts.operations.find((item: { action: string }) => item.action === "screenshot").screenshotUrl;
      const actions = parseAgentTranscript(response.json().logs).filter(item => item.kind === "browser_action");
      expect(actions).toMatchObject([
        { operationId: "1", action: "open", status: "succeeded", timestamp: operation.timestamp },
        { operationId: "2", action: "text", status: "failed", timestamp: "2026-01-01T00:00:00.001Z" },
        { operationId: "3", action: "screenshot", status: "succeeded", timestamp: "2026-01-01T00:00:00.002Z" },
      ]);
      expect(JSON.stringify(response.json().logs)).not.toContain(png.toString("base64"));
      expect(url).toContain(detail + "/browser-artifacts/file");
      expect((await app.inject({ url, headers: reader })).rawPayload.equals(png)).toBe(true);
      const videoUrl = response.json().browserArtifacts.operations[0].videoUrl;
      if (version === 2) {
        expect(videoUrl).toContain(detail + "/browser-artifacts/file");
        const bytes = await app.inject({ url: videoUrl, headers: { ...reader, range: "bytes=4-19" } });
        expect(bytes.statusCode).toBe(206);
        expect(bytes.headers["content-type"]).toBe("video/webm");
        expect(bytes.headers["content-range"]).toBe("bytes 4-19/" + movie.length);
        expect(bytes.rawPayload).toEqual(movie.subarray(4, 20));
        expect((await app.inject({ url: videoUrl, headers: reader })).rawPayload).toEqual(movie);
        expect((await app.inject({ url: videoUrl, headers: { "x-reader": "8" } })).statusCode).toBe(404);
      } else expect(videoUrl).toBeUndefined();
      for (const path of [url, detail]) {
        expect((await app.inject({ url: path, headers: { "x-reader": "8" } })).statusCode).toBe(404);
      }
    } finally {
      await app.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("feeds a signed HTTP updated verdict through PostgreSQL and the normal discussion publisher", async () => {
    const db = await freshPrismaClient();
    const tasks = new PrismaTaskStore(db);
    const receipts = new SubstrateReviewReceipts(db);
    const runs = new PrismaActorRunStore(db);
    const targetSha = "b".repeat(40);
    const task = await tasks.createTask({ trigger: "MR_UPDATED_REVIEW", agent: "codex", headSha: targetSha,
      mergeRequest: { iid: 17, sourceBranch: "topic", targetBranch: "main" },
      project: { id: 1, pathWithNamespace: "sample/project" }, payload: {} });
    await tasks.updateTask(task.id, { status: "RUNNING", runOwner: "owner", runClaimUntil: "2100-01-01T00:00:00.000Z" });
    const actor = { atespace: "ci", name: "review-actor", uid: randomUUID() };
    const runId = task.id;
    await expect(receipts.stageInput(task.id, "owner", runId, { targetSha, baseSha: "a".repeat(40), targetBranch: "main",
      prompt: "Review the change", repositoryUrl: "https://git.example.test/group/project.git", reviewMode: "updated" })).resolves.toBe(true);
    await runs.reserve({ actor, runId, taskId: task.id, targetSha, planHash: "test", templateVersion: "test",
      actorTemplate: { atespace: "ci", name: "review-template" } });
    await runs.compareAndSet(runId, 0, { state: "starting", actorUid: actor.uid });
    const { jwt, headers, verify } = await signedReviewActor(actor);
    const manager = generateKeyPairSync("ed25519");
    const route = `/internal/substrate/runs/${runId}`;
    const app = Fastify();
    registerSubstrateReviewIntake(app, receipts, verify);
    try {
      expect((await app.inject({ method: "PUT", url: `${route}/manager-key`, headers, payload: {
        publicKey: manager.publicKey.export({ format: "jwk" }).x!,
      } })).statusCode).toBe(204);
      const verdicts = [
        { discussionId: "fixed-thread", evidence: `Verified the fix ${jwt}` },
        { discussionId: "replied-thread", evidence: "An old verdict" },
        { discussionId: "foreign-thread", evidence: "Not presented to this review" },
      ];
      const rawBody = Buffer.from(JSON.stringify({ targetSha, status: "completed", review: { comments: [], resolvedDiscussions: verdicts } }));
      const context = Buffer.from(`ci-agent.substrate.review.result.v1\n${runId}\n${actor.uid}\n`);
      const signature = sign(null, Buffer.concat([context, createHash("sha256").update(rawBody).digest()]),
        manager.privateKey).toString("base64url");
      const signedHeaders = { ...headers, "x-dev-agent-manager-signature": signature };
      expect((await app.inject({ method: "PUT", url: `${route}/result`, headers: signedHeaders,
        payload: Buffer.concat([rawBody, Buffer.from(" ")]) })).statusCode).toBe(403);
      expect((await app.inject({ method: "PUT", url: `${route}/result`, headers: signedHeaders, payload: rawBody })).statusCode).toBe(204);
      const result = await receipts.result(task.id, runId);
      expect(result?.status).toBe("completed");
      if (result?.status !== "completed") throw new Error("Expected a persisted review");
      expect(result.review.resolvedDiscussions).toEqual([{ discussionId: "fixed-thread", evidence: "Verified the fix [REDACTED]" },
        ...verdicts.slice(1)]);
      const log = { id: "result-log", taskId: task.id, stream: "stdout" as const,
        message: substrateReviewLog(result.review, runId), timestamp: new Date().toISOString() };
      const client = {
        listAllMergeRequestDiscussions: async () => [
          { id: "fixed-thread", notes: [{ id: 1 }] },
          { id: "replied-thread", notes: [{ id: 2 }, { id: 3 }] },
          { id: "foreign-thread", notes: [{ id: 4 }] },
        ],
        createMergeRequestDiscussionNote: vi.fn(async () => undefined),
        resolveMergeRequestDiscussion: vi.fn(async () => undefined),
      };
      const verdictsFromLogs = resolvedDiscussionsOfLogs([log]);
      const outcome = await applyReviewAutoResolve({ client, task,
        marker: { headSha: targetSha, candidates: [{ discussionId: "fixed-thread", noteIds: ["1"] },
          { discussionId: "replied-thread", noteIds: ["2"] }] },
        verdicts: verdictsFromLogs, taskUrl: "https://agent.example.test/task" });
      expect(outcome.resolved).toEqual(["fixed-thread"]);
      expect(outcome.skipped.map(({ discussionId }) => discussionId).sort()).toEqual(["foreign-thread", "replied-thread"]);
      expect(client.createMergeRequestDiscussionNote).toHaveBeenCalledTimes(1);
      expect(client.createMergeRequestDiscussionNote).toHaveBeenCalledWith(expect.objectContaining({
        discussionId: "fixed-thread", body: expect.stringContaining("Verified the fix [REDACTED]"),
      }));
      expect(client.resolveMergeRequestDiscussion).toHaveBeenCalledTimes(1);
      expect(client.resolveMergeRequestDiscussion).toHaveBeenCalledWith(task.project.id, 17, "fixed-thread", true);
    } finally { await app.close(); }
  });
});

describePrisma("Substrate review index receipts", () => {
  it("accepts the exact index Actor and current task claim across a reclaim", async () => {
    const db = await freshPrismaClient();
    const store = new PrismaTaskStore(db);
    const actors = new PrismaActorRunStore(db);
    const receipts = new SubstrateReviewIndexReceipts(db, "https://git.example.test");
    const headSha = "d".repeat(40), previousHeadSha = "c".repeat(40);
    const task = await store.createTask({ trigger: "MR_UPDATED_REVIEW", agent: "codex", headSha,
      mergeRequest: { iid: 7, sourceBranch: "topic", targetBranch: "main" },
      project: { id: 1, pathWithNamespace: "group/project" }, payload: { runnerSubstrateReview: true } });
    const claim = { taskId: task.id, runOwner: "first" };
    await store.updateTask(task.id, { status: "RUNNING", runOwner: claim.runOwner, runClaimUntil: "2100-01-01T00:00:00.000Z" });
    const value = { headSha, previousHeadSha, commits: [headSha], repositoryUrl: "https://git.example.test/group/project.git" };
    await expect(receipts.stage({ ...claim, runOwner: "stale" }, value)).resolves.toBeUndefined();
    await expect(receipts.stage(claim, { ...value, headSha: previousHeadSha })).resolves.toBeUndefined();
    const input = (await receipts.stage(claim, value))!;
    expect(input).toMatchObject(value);
    expect(input.runId).not.toBe(task.id);
    await expect(receipts.ownsActiveRun(claim, input)).resolves.toBe(true);
    await expect(receipts.ownsActiveRun(claim, { ...input, headSha: previousHeadSha })).resolves.toBe(false);
    await store.updateTask(task.id, { runClaimUntil: "2000-01-01T00:00:00.000Z" });
    await expect(receipts.ownsActiveRun(claim, input)).resolves.toBe(false);
    await store.updateTask(task.id, { runClaimUntil: "2100-01-01T00:00:00.000Z" });
    const actor = { atespace: "ci", name: "index-fixture", uid: randomUUID() };
    await actors.reserve({ actor, runId: input.runId, taskId: task.id, targetSha: headSha, planHash: "fixture", templateVersion: "fixture",
      actorTemplate: { atespace: "ci", name: "index-template" } });
    await actors.compareAndSet(input.runId, 0, { state: "starting", actorUid: actor.uid });
    expect(await receipts.input({ ...actor, uid: randomUUID() })).toBeUndefined();
    expect(await receipts.input(actor)).toEqual(input);
    const result = { headSha, status: "completed", indexes: [{ sha: headSha, gzip: "Zml4dHVyZQ==" }] };
    await expect(receipts.recordResult(actor, input.runId, { ...result, headSha: previousHeadSha })).resolves.toBe("invalid");
    await store.updateTask(task.id, { runOwner: "second" });
    await expect(receipts.abandon(claim, input.runId)).resolves.toBe(false);
    expect((await actors.get(input.runId))?.progress.state).toBe("starting");
    await expect(receipts.recordResult(actor, input.runId, result)).resolves.toBe("missing");
    const reclaimed = { ...claim, runOwner: "second" };
    await expect(receipts.stage(reclaimed, value)).resolves.toEqual(input);
    await expect(receipts.ownsActiveRun(claim, input)).resolves.toBe(false);
    await expect(receipts.ownsActiveRun(reclaimed, input)).resolves.toBe(true);
    await expect(receipts.recordResult(actor, input.runId, result)).resolves.toBe("accepted");
    await expect(receipts.ownsActiveRun(reclaimed, input)).resolves.toBe(false);
    await expect(receipts.recordResult(actor, input.runId, result)).resolves.toBe("accepted");
    await expect(receipts.result(claim, input)).resolves.toBeUndefined();
    await expect(receipts.result(reclaimed, input)).resolves.toEqual(result);
    await expect(receipts.abandon(reclaimed, input.runId)).resolves.toBe(true);
    expect((await actors.get(input.runId))?.progress).toEqual({ state: "cleanup", actorUid: actor.uid });
    await expect(receipts.result(reclaimed, input)).resolves.toEqual(result);
  });
});

describePrisma("Substrate rebase candidate receipts", () => {
  it("stores only the exact, signed candidate for the live frozen rebase claim", async () => {
    const db = await freshPrismaClient();
    const tasks = new PrismaTaskStore(db);
    const runs = new PrismaActorRunStore(db);
    const receipts = new SubstrateReviewReceipts(db);
    const targetSha = "a".repeat(40), baseSha = "b".repeat(40);
    const project = { id: 1, pathWithNamespace: "sample/project" };
    const credential = await tasks.createCredential({ agent: "codex", method: "oauth", label: "rebase-fixture",
      ownerGitlabUserId: 1, ownerUsername: "tester" });
    const task = await tasks.createTask({ trigger: "CI_REBASE", agent: "codex", project, headSha: targetSha,
      mergeRequest: { iid: 17, sourceBranch: "topic", targetBranch: "main" },
      payload: { providerResolved: { actual: "custom", gateway: "codex-native-oauth", model: "fixture", credentialId: credential.id },
        ciRebase: { targetProjectId: project.id, targetHeadSha: baseSha } } });
    await tasks.updateTask(task.id, { status: "RUNNING", runOwner: "owner", runClaimUntil: "2100-01-01T00:00:00.000Z" });
    const input = { targetSha, baseSha, targetBranch: "main", prompt: "Produce a local rebase candidate",
      repositoryUrl: "https://git.example.test/sample/project.git", outputKind: "rebase" as const, sourceBranch: "topic",
      gitIdentity: { name: "Fixture", email: "fixture@example.test" } };
    const runId = task.id;
    expect(await receipts.stageInput(task.id, "owner", runId, { ...input, baseSha: "c".repeat(40) })).toBe(false);
    expect(await receipts.stageInput(task.id, "owner", runId, { ...input, sourceBranch: "other" })).toBe(false);
    expect(await receipts.stageInput(task.id, "owner", runId, input)).toBe(true);
    const actor = { atespace: "ci", name: "rebase-producer", uid: randomUUID() };
    await runs.reserve({ actor, runId, taskId: task.id, targetSha, planHash: "test", templateVersion: "test",
      actorTemplate: { atespace: "ci", name: "review-template" } });
    await runs.compareAndSet(runId, 0, { state: "running", actorUid: actor.uid });
    const bytes = Buffer.from("fixture bundle bytes");
    const candidate = { baseSha, targetSha, candidateSha: "c".repeat(40), candidateTree: "d".repeat(40),
      bundleSha256: createHash("sha256").update(bytes).digest("hex"), bundle: bytes.toString("base64url") };
    const manager = generateKeyPairSync("ed25519");
    const proof = (value: unknown, type = "git-candidate") => {
      const rawBody = Buffer.from(JSON.stringify(value));
      const context = Buffer.from(`ci-agent.substrate.review.${type}.v1\n${runId}\n${actor.uid}\n`);
      return { rawBody, signature: sign(null, Buffer.concat([context, createHash("sha256").update(rawBody).digest()]),
        manager.privateKey).toString("base64url") };
    };
    expect(await receipts.recordGitCandidate(runId, actor, candidate, proof(candidate))).toBe("unverified");
    expect(await receipts.bindManagerKey(runId, actor, manager.publicKey.export({ format: "jwk" }).x!)).toBe("accepted");
    expect(await receipts.modelBinding(actor, project)).toMatchObject({ taskId: task.id, model: "fixture", credentialId: credential.id });
    expect(await receipts.modelBinding(actor, project, "claude-apikey")).toBeUndefined();
    expect(await receipts.recordGitCandidate(runId, actor, candidate, proof(candidate, "result"))).toBe("unverified");
    expect(await receipts.recordGitCandidate(runId, { ...actor, uid: randomUUID() }, candidate, proof(candidate))).toBe("missing");
    const corrupt = { ...candidate, bundle: Buffer.from("other bytes").toString("base64url") };
    expect(await receipts.recordGitCandidate(runId, actor, corrupt, proof(corrupt))).toBe("invalid");
    expect(await receipts.recordGitCandidate(runId, actor, candidate, proof(candidate))).toBe("accepted");
    expect(await receipts.recordGitCandidate(runId, actor, candidate, proof(candidate))).toBe("accepted");
    expect(await receipts.modelBinding(actor, project)).toBeUndefined();
    const replacement = { ...candidate, candidateTree: "e".repeat(40) };
    expect(await receipts.recordGitCandidate(runId, actor, replacement, proof(replacement))).toBe("conflict");
    expect(await receipts.gitCandidate(task.id, "elsewhere", runId)).toBeUndefined();
    const confirmed = await receipts.gitCandidate(task.id, "owner", runId);
    expect(confirmed).toMatchObject({ targetSha, baseSha, candidateSha: candidate.candidateSha });
    expect(Buffer.from(confirmed!.bytes)).toEqual(bytes);
    await tasks.updateTask(task.id, { payload: { ciRebase: { targetProjectId: 2, targetHeadSha: baseSha } } });
    expect(await receipts.stagedInput(task.id, "owner", runId)).toBeUndefined();
    expect(await receipts.gitCandidate(task.id, "owner", runId)).toBeUndefined();
    expect(await receipts.recordGitCandidate(runId, actor, candidate, proof(candidate))).toBe("missing");
    await tasks.updateTask(task.id, { status: "CANCELLED" });
    expect(await receipts.gitCandidate(task.id, "owner", runId)).toBeUndefined();
    expect(await receipts.recordGitCandidate(runId, actor, candidate, proof(candidate))).toBe("missing");
  });
});

describePrisma("Substrate Plannotator plan actions", () => {
  it.each(["issue", "merge request"] as const)("binds a %s decision to the current plan and serializes conflicting writes", async (kind) => {
    const db = await freshPrismaClient();
    const store = new PrismaTaskStore(db);
    const project = { id: 1, pathWithNamespace: "sample/project" };
    const issue = { iid: 27, title: "Plan fixture", state: "opened" };
    const mr = { mergeRequest: { iid: 17, sourceBranch: "topic", targetBranch: "main" }, headSha: "a".repeat(40), generation: 1 };
    const issueScope = kind === "issue";
    const target = issueScope ? { issue } : mr;
    const baseTask = { ...target, project, agent: "codex", payload: {} } as const;
    const planTask = await store.createTask({ ...baseTask, trigger: issueScope ? "ISSUE_ASSIGNED_PLAN" : "MR_FIX_PLAN" });
    await store.updateTask(planTask.id, { status: "COMPLETED", statusNoteId: "fixture-note",
      reportStatus: "RETRY_SCHEDULED", nextReportAt: "2100-01-01T00:00:00Z" });
    const publish = (planHash: string) => {
      const common = { taskId: planTask.id, projectId: project.id, planHash, sourcePath: "/synthetic/source.md",
        sourceTokenHash: randomUUID(), publicSourceUrl: "https://example.test/plan", plannotatorUrl: "https://example.test/annotation" };
      return issueScope
        ? store.createIssuePlanArtifact({ ...common, issueIid: issue.iid })
        : store.createMergeRequestPlanArtifact({ ...common, mergeRequestIid: mr.mergeRequest.iid, ...mr.mergeRequest,
          headSha: mr.headSha, generation: mr.generation });
    };
    const fromPlan = (plan: { id: string; planHash: string }) => ({ artifactId: plan.id, planHash: plan.planHash });
    const approve = (expected: ReturnType<typeof fromPlan>, implementationTaskId: string) => {
      const input = { artifactId: expected.artifactId, approvalNoteId: "fixture",
        implementationTaskId, expectedPendingPlan: expected };
      return issueScope ? store.approveIssuePlanArtifact(input) : store.approveMergeRequestPlanArtifact(input);
    };
    const revise = (expected: ReturnType<typeof fromPlan>, dedupeSuffix: string) => store.tryCreatePlanRevisionTask(
      issueScope ? { ...baseTask, issue, trigger: "ISSUE_PLAN_REVISED", dedupeSuffix }
        : { ...baseTask, ...mr, trigger: "MR_FIX_PLAN_REVISED", dedupeSuffix },
      expected,
    );
    const old = fromPlan(await publish("b".repeat(64)));
    const current = fromPlan(await publish("c".repeat(64)));
    expect(await revise(old, "stale")).toBeUndefined();
    expect((await approve({ ...current, planHash: old.planHash }, planTask.id)).status).toBe("stale");
    expect(await revise({ ...current, planHash: old.planHash }, "wrong-bytes")).toBeUndefined();

    const competing = await Promise.all([revise(current, "actor-one"), revise(current, "actor-two")]);
    expect(competing.map(result => result?.created).sort()).toEqual([false, true]);
    const admitted = competing.findIndex(result => result?.created);
    const reservation = competing[admitted]!;
    expect(competing[1 - admitted]?.task.id).toBe(reservation.task.id);
    expect((await store.getTask(planTask.id))?.reportStatus).toBe("RETRY_SCHEDULED");
    await attachReservedPlanStatusNote(store, { taskId: planTask.id }, reservation.task.id, async () => undefined);
    expect((await store.getTask(planTask.id))?.reportStatus).toBe("SUPPRESSED");
    expect((await store.getTask(reservation.task.id))?.statusNoteId).toBe("fixture-note");
    expect((await approve(current, planTask.id)).status).toBe("stale");
    await store.updateTask(reservation.task.id, { status: "FAILED" });
    expect((await revise(current, admitted === 0 ? "actor-one" : "actor-two"))?.created).toBe(false);
    const implementation = await store.createTask({ ...baseTask,
      trigger: issueScope ? "ISSUE_PLAN_APPROVED_IMPLEMENTATION" : "MR_FIX_PLAN_APPROVED_IMPLEMENTATION" });
    expect((await approve(current, implementation.id)).status).toBe("approved");
    expect(await revise(current, "late")).toBeUndefined();
    expect((await approve(current, implementation.id)).status).toBe("stale");
    if (!issueScope) {
      const saved = (await store.getMergeRequestPlanArtifact(current.artifactId))!;
      await store.updateTask(implementation.id, { status: "FAILED" });
      const retry = (implementationTaskId: string) => store.retryMergeRequestPlanArtifactImplementation({
        artifactId: saved.id, approvalNoteId: "fixture", implementationTaskId,
        expectedPrevious: { taskId: implementation.id, updatedAt: saved.updatedAt },
      });
      const replacement = await store.createTask({ ...baseTask, trigger: "MR_FIX_PLAN_APPROVED_IMPLEMENTATION", dedupeSuffix: randomUUID() });
      const bindings = await Promise.all([retry(replacement.id), retry(replacement.id)]);
      expect(bindings.filter(Boolean)).toHaveLength(1);
      expect((await store.getMergeRequestPlanArtifact(saved.id))?.implementationTaskId)
        .toBe(bindings.find(Boolean)?.implementationTaskId);
      const original = (await store.getMergeRequestPlanArtifact(saved.id))!;
      const reserve = () => store.tryCreateApprovedMrRetry({
        ...baseTask, trigger: "MR_FIX_PLAN_APPROVED_IMPLEMENTATION", rerunReason: "manual_task_rerun",
      }, original);
      expect(await reserve()).toBeUndefined();
      await store.updateTask(replacement.id, { status: "FAILED", payload: { mrPublication: { published: false } } });
      expect(await reserve()).toBeUndefined();
      await store.updateTask(replacement.id, { payload: {} });
      const results = await Promise.all([reserve(), reserve()]);
      const winners = results.filter(r => r?.created);
      expect(winners).toHaveLength(1);
      expect(await store.getMergeRequestPlanArtifact(saved.id)).toMatchObject({
        implementationTaskId: winners[0]!.task.id, approvalNoteId: original.approvalNoteId,
      });
      expect(await reserve()).toBeUndefined();
    }
  });
});

describePrisma("Substrate approved MR implementation stage", () => {
  it.each(["candidate", "declined", "legacy"])("binds the approved MR %s to the same task and commit", async mode => {
    const db = await freshPrismaClient();
    const tasks = new PrismaTaskStore(db);
    const receipts = new SubstrateReviewReceipts(db);
    const runs = new PrismaActorRunStore(db);
    const project = { id: 1, pathWithNamespace: "sample/project" };
    const mergeRequest = { iid: 17, sourceBranch: "topic", targetBranch: "main" };
    const headSha = "a".repeat(40), planHash = "c".repeat(64), generation = 1;
    const approvalActor = { gitlabUserId: 8, username: "approver" };
    const prior = await tasks.createTask({ project, mergeRequest, headSha, generation, trigger: "MR_FIX_PLAN", agent: "codex", payload: {} });
    const plan = await tasks.createMergeRequestPlanArtifact({ taskId: prior.id, projectId: project.id,
      mergeRequestIid: mergeRequest.iid, sourceBranch: "topic", targetBranch: "main", headSha, generation, planHash,
      sourcePath: "/synthetic/source.md", sourceTokenHash: "fixture", publicSourceUrl: "https://example.test/plan",
      plannotatorUrl: "https://example.test/annotation" });
    const approvedPlan = { artifactId: plan.id, planHash, approvalNoteId: "42" };
    const task = await tasks.createTask({ project, mergeRequest, headSha, generation, approvalActor,
      trigger: "MR_FIX_PLAN_APPROVED_IMPLEMENTATION", agent: "codex", payload: { approvedPlan, runnerSubstrateReview: true } });
    await tasks.updateTask(task.id, { status: "RUNNING", runOwner: "owner", runClaimUntil: "2100-01-01T00:00:00Z" });
    const input = { targetSha: headSha, baseSha: headSha, targetBranch: "main", sourceBranch: "topic",
      repositoryUrl: "https://git.example.test/sample/project.git", prompt: "Apply the approved plan",
      outputKind: "approved-mr-implementation" as const, approvedPlan: { ...approvedPlan, approverUserId: approvalActor.gitlabUserId } };
    expect(await receipts.stageInput(task.id, "owner", task.id, input)).toBe(false);
    await tasks.approveMergeRequestPlanArtifact({ artifactId: plan.id, approvalNoteId: "42", implementationTaskId: task.id,
      approvalActor, approvedByUsername: approvalActor.username });
    expect(await receipts.stageInput(task.id, "owner", task.id, { ...input, sourceBranch: "other" })).toBe(false);
    expect(await receipts.stageInput(task.id, "owner", task.id, input)).toBe(true);
    expect(await receipts.stagedInput(task.id, "owner", task.id)).toEqual(input);
    const actor = { atespace: "ci", name: "approved-mr-producer", uid: randomUUID() };
    await runs.reserve({ actor, runId: task.id, taskId: task.id, targetSha: headSha, planHash, templateVersion: "test",
      actorTemplate: { atespace: "ci", name: "review-template" } });
    await runs.compareAndSet(task.id, 0, { state: "running", actorUid: actor.uid });
    const { headers, verify } = await signedReviewActor(actor);
    const manager = generateKeyPairSync("ed25519");
    const route = `/internal/substrate/runs/${task.id}`;
    const app = Fastify();
    registerSubstrateReviewIntake(app, receipts, verify);
    try {
      const discovery = await app.inject({ method: "GET", url: `${route}/input`, headers: { authorization: headers.authorization } });
      expect(discovery.statusCode).toBe(200);
      expect(discovery.json().approvedPlan).toEqual({ artifactId: plan.id, planHash });
      expect(discovery.json()).toMatchObject({ supportsFinalAnswerFailure: true, finalAnswerDeclineReasonVersion: 1 });
      expect((await app.inject({ method: "PUT", url: `${route}/manager-key`, headers, payload: {
        publicKey: manager.publicKey.export({ format: "jwk" }).x!,
      } })).statusCode).toBe(204);
      const handoff = async (op: string, extra = {}) => {
        const payload = Buffer.from(JSON.stringify({ op, targetSha: headSha, ...extra }));
        const context = Buffer.from(`ci-agent.substrate.review.mr-workspace.v1\n${task.id}\n${actor.uid}\n`);
        const proof = sign(null, Buffer.concat([context, createHash("sha256").update(payload).digest()]),
          manager.privateKey).toString("base64url");
        return app.inject({ method: "POST", url: route + "/mr-workspace",
          headers: { ...headers, "x-dev-agent-manager-signature": proof }, payload });
      };
      if (mode === "declined") {
        const changes = JSON.stringify({ baseSha: headSha, work: null, staged: null });
        const digest = createHash("sha256").update(changes).digest("hex");
        expect((await handoff("save", { changes, digest: "0".repeat(64) })).statusCode).toBe(404);
        expect((await handoff("save", { changes, digest })).json()).toEqual({ saved: true });
        expect((await handoff("save", { changes, digest })).json()).toEqual({ saved: true });
      }
      if (mode === "candidate") {
        expect((await handoff("restart")).json()).toEqual({ waiting: true });
        expect((await tasks.getTask(task.id))?.payload).toMatchObject({ mrRestartRequest: actor.uid });
        await tasks.setTaskPayloadKeyIfStatus({ id: task.id, status: "RUNNING", liveRunOwner: "owner", key: "mrRecovery",
          value: { automatic: true, mode: "inherit", actorUid: actor.uid } });
        expect((await handoff("restart")).json()).toEqual({ recover: true });
      }
      if (mode !== "candidate") {
        const failure = { targetSha: headSha, status: "failed", stage: "final-answer",
          ...(mode === "declined" && { finalAnswerFailure: "declined" }) };
        const payload = Buffer.from(JSON.stringify({ ...failure, ...(mode === "declined" && { declineReason: "verification-failed" }) }));
        const context = Buffer.from(`ci-agent.substrate.review.result.v1\n${task.id}\n${actor.uid}\n`);
        const signature = sign(null, Buffer.concat([context, createHash("sha256").update(payload).digest()]),
          manager.privateKey).toString("base64url");
        const put = () => app.inject({ method: "PUT", url: `${route}/result`,
          headers: { ...headers, "x-dev-agent-manager-signature": signature }, payload });
        expect((await put()).statusCode).toBe(204);
        expect((await put()).statusCode).toBe(204);
        expect(await receipts.result(task.id, task.id)).toEqual(failure);
        expect(await db.agentLog.findMany({ where: { taskId: task.id, stream: "system", message: { startsWith: "Agent 报告未完成实施" } },
          select: { message: true } })).toEqual(mode === "declined" ? [{ message: "Agent 报告未完成实施（必要验证未通过）" }] : []);
        return;
      }
      const bytes = Buffer.from("fixture bundle bytes");
      const candidate = { baseSha: headSha, targetSha: headSha, candidateSha: "c".repeat(40), candidateTree: "d".repeat(40),
        bundleSha256: createHash("sha256").update(bytes).digest("hex"), bundle: bytes.toString("base64url") };
      const rawBody = Buffer.from(JSON.stringify(candidate) + "\n");
      const context = Buffer.from(`ci-agent.substrate.review.git-candidate.v1\n${task.id}\n${actor.uid}\n`);
      const signature = sign(null, Buffer.concat([context, createHash("sha256").update(rawBody).digest()]),
        manager.privateKey).toString("base64url");
      const url = `${route}/git-candidate`;
      const signed = { method: "PUT" as const, url, headers: { ...headers, "x-dev-agent-manager-signature": signature }, payload: rawBody };
      expect((await app.inject({ method: "PUT", url, headers, payload: rawBody })).statusCode).toBe(403);
      expect((await app.inject({ ...signed, payload: Buffer.from(JSON.stringify(candidate)) })).statusCode).toBe(403);
      expect((await app.inject(signed)).statusCode).toBe(204);
      expect((await app.inject(signed)).statusCode).toBe(204);
      expect((await handoff("restart")).statusCode).toBe(404);
      const stored = await receipts.gitCandidate(task.id, "owner", task.id);
      expect(stored).toMatchObject({ candidateSha: candidate.candidateSha, bundleSha256: candidate.bundleSha256 });
      expect(Buffer.from(stored?.bytes ?? [])).toEqual(bytes);
      await tasks.updateTask(task.id, { approvalActor: { ...approvalActor, gitlabUserId: 9 } });
      expect(await receipts.gitCandidate(task.id, "owner", task.id)).toBeUndefined();
      expect((await app.inject(signed)).statusCode).toBe(404);
    } finally {
      await app.close();
    }
    await tasks.updateTask(task.id, { approvalActor, payload: { approvedPlan: { ...approvedPlan, approvalNoteId: "43" } } });
    expect(await receipts.gitCandidate(task.id, "owner", task.id)).toBeUndefined();
    await tasks.updateTask(task.id, { payload: { approvedPlan: { ...approvedPlan, planHash: "f".repeat(64) } } });
    expect(await receipts.stagedInput(task.id, "owner", task.id)).toBeUndefined();
  });
});

async function prepareIssueStage(browser: boolean) {
    const db = await freshPrismaClient();
    const tasks = new PrismaTaskStore(db);
    const browserRoot = await mkdtemp(path.join(tmpdir(), "approved-issue-recording-"));
    onTestFinished(() => rm(browserRoot, { recursive: true, force: true }));
    const receipts = new SubstrateReviewReceipts(db, browserRoot);
    const project = { id: 1, pathWithNamespace: "sample/project" };
    const issue = { iid: 73, title: "Approved scope" };
    const approvalActor = { gitlabUserId: 8, username: "approver" };
    const headSha = "a".repeat(40), planHash = "c".repeat(64);
    const planTask = await tasks.createTask({ project, issue, headSha, trigger: "ISSUE_ASSIGNED_PLAN", agent: "codex", payload: {} });
    const plan = await tasks.createIssuePlanArtifact({ taskId: planTask.id, projectId: project.id, issueIid: issue.iid,
      planHash, sourcePath: "/synthetic/source.md", sourceTokenHash: "fixture", publicSourceUrl: "https://example.test/plan",
      plannotatorUrl: "https://example.test/annotation" });
    const approvedPlan = { artifactId: plan.id, planHash, approvalNoteId: "42" };
    const payload = { approvedPlan, substrateIssueBranch: "main", runnerSubstrateReview: true };
    const task = await tasks.createTask({ project, issue, headSha, approvalActor,
      trigger: "ISSUE_PLAN_APPROVED_IMPLEMENTATION", agent: "codex", payload });
    await tasks.updateTask(task.id, { status: "RUNNING", runOwner: "owner", runClaimUntil: "2100-01-01T00:00:00Z" });
    const input = { targetSha: headSha, baseSha: headSha, targetBranch: "main", issueIid: issue.iid,
      repositoryUrl: "https://git.example.test/sample/project.git", prompt: "Apply the approved plan",
      outputKind: "approved-issue-implementation" as const, approvedPlan: { ...approvedPlan, approverUserId: approvalActor.gitlabUserId },
      ...(browser && { browserArtifactsVersion: 1 as const }) };
    expect(await receipts.stageInput(task.id, "owner", task.id, input)).toBe(false);
    await tasks.approveIssuePlanArtifact({ artifactId: plan.id, approvalNoteId: "42", implementationTaskId: task.id,
      approvalActor, approvedByUsername: approvalActor.username });
    expect(await receipts.stageInput(task.id, "wrong-owner", task.id, input)).toBe(false);
    expect(await receipts.stageInput(task.id, "owner", task.id, { ...input,
      approvedPlan: { ...input.approvedPlan, approvalNoteId: "43" } })).toBe(false);
    expect(await receipts.stageInput(task.id, "owner", task.id, { ...input, targetBranch: "other" })).toBe(false);
    expect(await receipts.stageInput(task.id, "owner", task.id, { ...input, issueIid: 99 })).toBe(false);
    expect(await receipts.stageInput(task.id, "owner", task.id, input)).toBe(true);
    expect(await receipts.stagedInput(task.id, "owner", task.id)).toEqual(input);

    const actor = { atespace: "ci", name: "approved-issue-producer", uid: randomUUID() };
    const runs = new PrismaActorRunStore(db);
    await runs.reserve({ actor, runId: task.id, taskId: task.id, targetSha: headSha, planHash, templateVersion: "test",
      actorTemplate: { atespace: "ci", name: "review-template" } });
    await runs.compareAndSet(task.id, 0, { state: "running", actorUid: actor.uid });
    return { db, tasks, receipts, project, issue, approvalActor, headSha, planHash, plan, approvedPlan, payload, task, input, actor, browserRoot };
}

describePrisma("Substrate signed MR preview", () => {
  async function setup(head?: string, runningActor?: { uid: string; atespace: string; name: string },
    secondProjectDb?: PrismaClientForTest) {
    const db = secondProjectDb ?? await freshPrismaClient();
    const tasks = new PrismaTaskStore(db);
    const root = await mkdtemp(path.join(tmpdir(), "mr-live-preview-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const receipts = new SubstrateReviewReceipts(db, root);
    const targetSha = head ?? "b".repeat(40);
    const payload = { runnerSubstrateReview: true, substrateVisualVerification: "enabled",
      substrateVisualVerificationTrigger: "mrLabels",
      providerResolved: { actual: "custom", gateway: "codex-native-oauth", model: "fixture", credentialId: "synthetic" } };
    const task = await tasks.createTask({ trigger: "MR_UPDATED_REVIEW", agent: "codex", headSha: targetSha,
      mergeRequest: { iid: 17, sourceBranch: "topic", targetBranch: "main" },
      project: secondProjectDb ? { id: 2, pathWithNamespace: "sample/second" } : { id: 1, pathWithNamespace: "sample/project" },
      ...(runningActor && { triggerActor: secondProjectDb ? { gitlabUserId: 8, username: "manager" } : { gitlabUserId: 7, username: "requester" } }),
      payload: head ? { runnerSubstrateReview: true, providerResolved: payload.providerResolved } : payload });
    await tasks.updateTask(task.id, { status: "RUNNING", runOwner: "owner", runClaimUntil: "2100-01-01T00:00:00Z" });
    if (head) {
      const { pinVisualReview } = await import("../apps/server/src/runtime/substrate/visual-review.ts");
      await tasks.updateProjectSettings(task.project.id, { reviewVisualVerification: true, reviewVisualRules: {
        all: false, promptKeywords: [], mrKeywords: [], mrLabels: ["visual-verify"], issueLabels: [],
      } });
      const decision = await pinVisualReview(task, "owner", tasks, {
        getMergeRequest: async (project, iid) => {
          expect([project, iid]).toEqual([1, 17]);
          return { iid, source_project_id: 1, target_project_id: 1, state: "opened", sha: head, labels: ["visual-verify"] };
        },
      }, () => true, new AbortController().signal);
      expect(decision.task.payload).toMatchObject({ substrateVisualVerification: "enabled", substrateVisualVerificationTrigger: "mrLabels" });
    }
    const input = { targetSha, baseSha: "a".repeat(40), targetBranch: "main", browserArtifactsVersion: 1 as const,
      prompt: "Review", repositoryUrl: "https://git.example.test/sample/project.git", reviewMode: "updated" as const };
    expect(await receipts.stageInput(task.id, "owner", task.id, input)).toBe(true);
    const actor = runningActor ?? { atespace: "ci", name: "review-actor", uid: randomUUID() };
    const runs = new PrismaActorRunStore(db);
    await runs.reserve({ actor, runId: task.id, taskId: task.id, targetSha, planHash: "test", templateVersion: "test",
      actorTemplate: { atespace: "ci", name: "review-template" } });
    await runs.compareAndSet(task.id, 0, { state: "running", actorUid: actor.uid });
    const requests = createTestEgressRequests(db, receipts, { project: task.project, reserved: ["control.example.invalid"] });
    return { db, tasks, task, receipts, actor, root, payload, requests };
  }

  type PreviewFixture = Awaited<ReturnType<typeof setup>>;
  function requestConsole({ db, tasks: store, requests }: PreviewFixture) {
    const app = Fastify();
    onTestFinished(() => app.close());
    const origin = "https://console.example.invalid";
    const config = loadConfig({ PUBLIC_BASE_URL: origin, AGENT_AUTH_MANAGER_USERS: "manager" });
    const userAuth = {
      enabled: true,
      authenticate: async (request: import("fastify").FastifyRequest) => {
        const id = Number(request.headers["x-user"]);
        if (id === 7 || id === 8) return { id, username: id === 7 ? "requester" : "manager",
          accessToken: "fixture", accessTokenExpiresAt: "2100-01-01T00:00:00Z", scopes: ["api", "write_repository"] };
      },
      projectAccessLevel: async (user: AuthenticatedGitLabUser, project: number | string) =>
        user.id === 8 && project === 2 ? 30 : 40,
    };
    const { isSystemManager } = createRouteAccess({ config, store, userAuth: { ...userAuth, hasProjectAccess: async () => true } });
    registerRequestGuards(app, { userAuth, config, isReaderPost: () => false });
    registerProjectTestEgressRoutes(app, { db, config, userAuth, isSystemManager, requests });
    return (task: Task, user = 7) => {
      const url = "/api/projects/" + task.project.id + "/tasks/" + task.id + "/test-egress-requests";
      const headers = { origin, "x-user": String(user) };
      return {
        list: () => app.inject({ url, headers }),
        decide: (id: string, decision: string) =>
          app.inject({ method: "POST", url: url + "/" + id + "/decision", headers, payload: { decision } }),
      };
    };
  }

  const blocked = "https://blocked.example.invalid";
  async function denialSignal({ task, receipts, actor, requests }: PreviewFixture) {
    const manager = generateKeyPairSync("ed25519");
    expect(await receipts.bindManagerKey(task.id, actor, manager.publicKey.export({ format: "jwk" }).x!)).toBe("accepted");
    const preview = createNativePlaywrightPreview((id, identity) => receipts.browserPreviewBinding(id, identity, [task.project]), requests.record);
    const nonce = await preview.nonceFor(task.id, actor);
    const domain = Buffer.from(`ci-agent.substrate.review.browser-preview.v1\n${task.id}\n${actor.uid}\n`);
    return async (sequence: number, origins = [blocked], newRound = false) => {
      const rawBody = Buffer.from(JSON.stringify({ kind: "test-api-denials", policy: "preview-masked-v1",
        sequence, nonce: newRound ? await preview.nonceFor(task.id, actor) : nonce, targetSha: task.headSha, origins }));
      const signature = sign(null, Buffer.concat([domain, createHash("sha256").update(rawBody).digest()]),
        manager.privateKey).toString("base64url");
      return preview.receive(task.id, actor, { rawBody, signature }, async () => true);
    };
  }

  it("merges a repeated test API access request for the current requester", async () => {
    const fixture = await setup(undefined, { atespace: "ci", name: "actor-one", uid: randomUUID() });
    const { db, task } = fixture;
    const send = await denialSignal(fixture);
    const owner = requestConsole(fixture)(task);
    expect(await send(1, [blocked + "/private?param=example"])).toBe(400);
    expect((await owner.list()).json().requests).toEqual([]);
    expect(await send(1)).toBe(204);
    expect(await send(2, [blocked, "https://control.example.invalid"])).toBe(204);
    const response = await owner.list();
    expect(response.statusCode).toBe(200);
    expect(response.json().requests).toEqual([expect.objectContaining({ origin: blocked, status: "pending", requesterId: 7 })]);
    const [first] = response.json().requests;
    expect(Date.parse(first.expiresAt) - Date.parse(first.createdAt)).toBe(600_000);
    expect((await owner.decide(first.id, "project")).statusCode).toBe(403);
    expect((await owner.decide(first.id, "personal")).json()).toMatchObject({ decision: "personal", decidedBy: 7,
      projectId: 1, status: "pending_application" });
    expect(await send(3)).toBe(204);
    expect((await owner.decide(first.id, "deny")).statusCode).toBe(409);
    const reopened = await freshPrismaClient({ truncate: false });
    const persisted = createTestEgressRequests(reopened, new SubstrateReviewReceipts(reopened), { project: task.project, reserved: [] });
    expect(await persisted.list({ taskId: task.id, projectId: 1, userId: 7, canWriteProject: false }))
      .toEqual([expect.objectContaining({ id: first.id, decision: "personal", status: "pending_application" })]);
    expect(await db.projectTestEgress.count()).toBe(0);
  });

  it("keeps the same test API access request target separate across people and projects", async () => {
    const first = await setup(undefined, { atespace: "ci", name: "actor-one", uid: randomUUID() });
    const second = await setup(undefined, { atespace: "ci", name: "actor-two", uid: randomUUID() }, first.db);
    for (const fixture of [first, second]) expect(await (await denialSignal(fixture))(1)).toBe(204);
    const projectOne = requestConsole(first);
    const projectTwo = requestConsole(second);
    const manager = projectOne(first.task, 8);
    const owner = projectTwo(second.task, 8);
    const [a] = (await manager.list()).json().requests;
    const [b] = (await owner.list()).json().requests;
    expect([a.origin, a.projectId, a.requesterId, b.origin, b.projectId, b.requesterId]).toEqual([blocked, 1, 7, blocked, 2, 8]);
    expect((await projectTwo(second.task).list()).json().requests).toEqual([]);
    expect((await projectTwo(second.task).decide(b.id, "task")).statusCode).toBe(404);
    expect((await projectOne(second.task, 8).decide(a.id, "project")).statusCode).toBe(404);
    expect((await owner.decide(a.id, "personal")).statusCode).toBe(404);
    expect((await owner.decide(b.id, "project")).statusCode).toBe(403);
    for (const choice of ["deny", "task", "personal"]) expect((await manager.decide(a.id, choice)).statusCode).toBe(403);
    expect((await manager.decide(a.id, "project")).json()).toMatchObject({ id: a.id, decision: "project", decidedBy: 8,
      requesterId: 7, projectId: 1, status: "pending_application" });
    expect((await owner.decide(b.id, "task")).json()).toMatchObject({ id: b.id, decision: "task", status: "pending_application" });
    await second.tasks.updateTask(second.task.id, { status: "COMPLETED" });
    expect((await owner.list()).json().requests[0].status).toBe("expired");
    expect(await first.db.projectTestEgress.count()).toBe(0);
  });

  it("keeps a refused test API access request closed across retries and rejects stale cards after replacement", async () => {
    const fixture = await setup(undefined, { atespace: "ci", name: "actor-one", uid: randomUUID() });
    const { task, db } = fixture;
    const send = await denialSignal(fixture);
    const owner = requestConsole(fixture)(task);
    expect(await send(1, [blocked, blocked + ":8443"])).toBe(204);
    const records = (await owner.list()).json().requests;
    const denied = records.find((row: { origin: string }) => row.origin === blocked);
    const old = records.find((row: { origin: string }) => row.origin !== blocked);
    expect((await owner.decide(denied.id, "deny")).json()).toMatchObject({ decision: "deny", status: "denied" });
    expect(await send(2)).toBe(204);
    expect((await owner.list()).json().requests).toHaveLength(2);
    expect((await owner.decide(denied.id, "task")).statusCode).toBe(409);
    await db.task.update({ where: { id: task.id }, data: { runOwner: "replacement", generation: 2 } });
    expect(await send(3)).toBe(409);
    expect(await send(1, [old.origin], true)).toBe(204);
    expect((await owner.decide(old.id, "personal")).statusCode).toBe(409);
    const next = (await owner.list()).json().requests;
    expect(next).toContainEqual(expect.objectContaining({ id: old.id, status: "expired" }));
    expect(next).toContainEqual(expect.objectContaining({ id: expect.not.stringMatching(old.id), origin: old.origin, status: "pending" }));
  });

  it.each(["CANCELLED", "COMPLETED", "timeout", "lease"] as const)("expires a pending test API access request on %s", async reason => {
    const fixture = await setup(undefined, { atespace: "ci", name: "actor-one", uid: randomUUID() });
    const { db, tasks, task } = fixture;
    const send = await denialSignal(fixture);
    const owner = requestConsole(fixture)(task);
    expect(await send(1)).toBe(204);
    const [row] = (await owner.list()).json().requests;
    if (reason === "timeout") {
      await db.$executeRawUnsafe('UPDATE "TestEgressRequest" SET "createdAt" = now() - interval \'11 minutes\' WHERE id = $1', row.id);
      expect(await send(2)).toBe(204);
    } else if (reason === "lease") {
      await db.task.update({ where: { id: task.id }, data: { runClaimUntil: new Date(0) } });
    } else await tasks.updateTask(task.id, { status: reason });
    expect((await owner.decide(row.id, "project")).statusCode).toBe(403);
    expect((await owner.decide(row.id, "task")).statusCode).toBe(409);
    expect((await owner.list()).json().requests).toEqual([expect.objectContaining({ id: row.id, status: "expired", decision: null })]);
  });

  it.runIf(process.env.GITHUB_ACTIONS && process.env.PREVIEW_PAIR_DIR)(
    "receives a signed gVisor API denial while the same project's Docker owner remains unchanged", async () => {
    const directory = process.env.PREVIEW_PAIR_DIR!;
    const save = (name: string, value: unknown) => writeFile(path.join(directory, name), JSON.stringify(value), { mode: 0o600 });
    const receive = (name: string) => vi.waitFor(async () => JSON.parse(await readFile(path.join(directory, name), "utf8")),
      { timeout: 240_000, interval: 500 });
    const { actor: live, manager } = await receive("identity.json");
    const fixture = await setup(undefined, live);
    const { db, tasks, task, receipts, actor, requests } = fixture;
    const consoleFor = requestConsole(fixture);
    const other = await tasks.createTask({ trigger: "MR_UPDATED_REVIEW", agent: "codex", project: task.project,
      triggerActor: task.triggerActor, headSha: task.headSha, mergeRequest: { ...task.mergeRequest!, iid: 18 }, payload: {} });
    await tasks.updateTask(other.id, { status: "RUNNING", runOwner: "docker", runClaimUntil: "2100-01-01T00:00:00Z" });
    const origin = "http://127.0.0.1:4173";
    const { stdout } = await promisify(execFile)("docker", ["run", "--rm", "--network", "none", "--user", "1000:1000",
      "--entrypoint", "node", "-v", process.cwd() + "/fixtures/substrate-playwright/api-preview.mjs:/tmp/api-preview.mjs:ro",
      "native-playwright:owner", "/opt/ci-agent/playwright-task-owner.mjs", JSON.stringify({ taskId: other.id,
        artifactRoot: "/home/node", origins: [origin], proxyUrl: origin, chromiumSandbox: false, recordVideo: false }),
      "--", "node", "/tmp/api-preview.mjs"], { timeout: 45_000 });
    const docker = JSON.parse(stdout);
    expect(docker).toEqual({ taskId: other.id, result: "rejected,rejected", deniedTestApiOrigins: [] });
    const out = process.env.PLAYWRIGHT_RECEIPT_DIR!;
    await writeFile(path.join(out, "docker-test-api.json"), JSON.stringify({ ...docker,
      projectId: other.project.id, gitlabUserId: other.triggerActor?.gitlabUserId }));

    const { headers, verify } = await signedReviewActor(actor);
    const preview = createNativePlaywrightPreview((id, identity) => receipts.browserPreviewBinding(id, identity, [task.project]), requests.record);
    const receiver = Fastify();
    registerSubstrateReviewIntake(receiver, receipts, verify, preview);
    onTestFinished(() => receiver.close());
    const url = "/internal/substrate/runs/" + task.id;
    const bound = await receiver.inject({ method: "PUT", url: url + "/manager-key", headers, payload: manager });
    expect(bound.statusCode).toBe(204);
    const nonce = bound.headers[nativePreviewNonceHeader];
    expect(nonce).toBeTruthy();
    await save("binding.json", { runId: task.id, actorUid: actor.uid, targetSha: task.headSha, nonce });
    const { body, signature } = await receive("report.json");
    const put = () => receiver.inject({ method: "PUT", url: url + "/browser-preview", payload: Buffer.from(body),
      headers: { ...headers, "x-dev-agent-manager-signature": signature } });
    expect((await put()).statusCode).toBe(204);
    expect((await put()).statusCode).toBe(409);
    const lease = { taskId: task.id, generation: task.generation ?? 1, runOwner: "owner" };
    const observed = await preview.testApiDenials(lease);
    expect(observed).toEqual({ taskId: task.id, runId: task.id, actorUid: live.uid, projectId: other.project.id,
      gitlabUserId: 7, origins: ["https://blocked.example.invalid"] });
    expect(await preview.testApiDenials({ ...lease, taskId: other.id, runOwner: "docker" })).toBeUndefined();
    expect(await tasks.getLogs(task.id)).toEqual([]);
    const dockerRequests = (await consoleFor(other).list()).json().requests;
    expect(dockerRequests).toEqual([]);
    const owner = consoleFor(task);
    const pending = (await owner.list()).json().requests;
    expect(pending).toEqual([expect.objectContaining({ taskId: task.id, projectId: 1, requesterId: 7,
      origin: blocked, status: "pending", decision: null })]);
    const id = pending[0].id;
    const responses = await Promise.all([owner.decide(id, "personal"), consoleFor(task, 8).decide(id, "project")]);
    const codes = responses.map(response => response.statusCode).sort();
    expect(codes).toEqual([200, 409]);
    const winner = responses.find(response => response.statusCode === 200)!.json();
    expect(winner).toMatchObject({ id, status: "pending_application", decidedBy: winner.decision === "project" ? 8 : 7 });
    expect((await owner.list()).json().requests).toEqual([winner]);
    expect((await consoleFor(task, 8).list()).json().requests).toEqual([winner]);
    const rules = await db.projectTestEgress.count();
    expect(rules).toBe(0);
    await writeFile(path.join(out, "test-egress-requests.json"), JSON.stringify({ dockerRequests: dockerRequests.length,
      substrateRequests: pending.length, projectId: winner.projectId, requesterId: winner.requesterId, origin: winner.origin,
      codes, status: winner.status, decision: winner.decision, decidedBy: winner.decidedBy, rules }));
    await db.task.update({ where: { id: task.id }, data: { triggerActorJson: { gitlabUserId: 8, username: "different" } } });
    expect(await preview.testApiDenials(lease)).toBeUndefined();
    expect((await put()).statusCode).toBe(409);
    await tasks.updateTask(task.id, { status: "CANCELLED" });
    expect((await put()).statusCode).toBe(404);
    await writeFile(path.join(out, "live-test-api.json"), JSON.stringify({ ...observed, acceptedWhileRunning: true,
      replay: 409, changedRequester: 409, cancelled: 404 }));
    await save("received.json", {});
  }, 360_000);

  it("consumes an approved signed IP request once and denies stale, cross-project and revoked access", async () => {
    const { registerTestIpIntake } = await import("../apps/server/src/runtime/substrate/test-ip-intake.ts");
    const { db: client, task, actor, receipts } = await setup();
    const db = client as unknown as Parameters<typeof registerTestIpIntake>[1];
    const manager = generateKeyPairSync("ed25519");
    const key = manager.publicKey.export({ format: "jwk" }).x!;
    expect(await receipts.bindManagerKey(task.id, actor, key)).toBe("accepted");
    const { verify, headers } = await signedReviewActor(actor);
    const app = Fastify();
    onTestFinished(() => app.close());
    const reserved = ["127.0.0.1"];
    const config = { project: task.project, reserved };
    registerTestIpIntake(app, db, verify, config, ["control-secret"]);
    const { default: http } = await import("node:http");
    const dial = http.request.bind(http);
    let delivered = 0;
    const upstream = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      if (req.method !== "POST" || req.url !== "/check?q=x" || req.headers.authorization !== "Bearer business" ||
          Buffer.concat(chunks).toString() !== '{"demo":true}') return res.writeHead(400).end();
      delivered++;
      res.writeHead(201, { "set-cookie": "secret", "content-type": "text/plain" }).end("accepted");
    });
    await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => { upstream.close(); });
    const address = upstream.address();
    if (!address || typeof address === "string") throw new Error("Missing fixture port");
    // Keep production URL checks intact. Only redirect the final socket to a local fixture.
    const mock = vi.spyOn(http, "request").mockImplementation(((opts: import("node:http").RequestOptions,
      receive: (res: import("node:http").IncomingMessage) => void) => {
      if (opts.hostname !== "192.168.247.23" || opts.port !== 8181) throw new Error("Unexpected upstream");
      return dial({ ...opts, hostname: "127.0.0.1", port: address.port }, receive);
    }) as typeof http.request);
    onTestFinished(() => mock.mockRestore());
    const projectId = task.project.id;
    const origins = ["http://192.168.247.23:8181"];
    const policyDigest = createHash("sha256").update(JSON.stringify(origins)).digest("hex");
    const input = { nonce: randomUUID(), index: 0, policyDigest, method: "POST", path: "/check?q=x",
      body: Buffer.from('{"demo":true}').toString("base64"), headers: { authorization: "Bearer business" } };
    const send = (data = input, kind = "test-request") => {
      const payload = Buffer.from(JSON.stringify(data));
      const prefix = Buffer.from("ci-agent.substrate.review." + kind + ".v1\n" + task.id + "\n" + actor.uid + "\n");
      const signature = sign(null, Buffer.concat([prefix, createHash("sha256").update(payload).digest()]), manager.privateKey);
      return app.inject({ method: "POST", url: "/internal/substrate/runs/" + task.id + "/test-request", payload,
        headers: { ...headers, "x-dev-agent-manager-signature": signature.toString("base64url") } });
    };
    await db.projectTestEgress.create({ data: { projectId: projectId + 1, origins } });
    expect((await send()).statusCode).toBe(403);
    await db.projectTestEgress.create({ data: { projectId, origins } });
    await db.task.update({ where: { id: task.id }, data: { sourceProjectId: projectId + 1 } });
    expect((await send()).statusCode).toBe(403);
    await db.task.update({ where: { id: task.id }, data: { sourceProjectId: projectId, sourceProjectPath: "another/project" } });
    expect((await send()).statusCode).toBe(403);
    await db.task.update({ where: { id: task.id }, data: { sourceProjectPath: task.project.pathWithNamespace } });
    expect((await send(input, "activity")).statusCode).toBe(403);
    expect((await send({ ...input, policyDigest: "0".repeat(64) })).statusCode).toBe(403);
    expect((await send({ ...input, headers: { authorization: "Bearer control-secret" } })).statusCode).toBe(403);
    reserved.push("unavailable-platform.invalid");
    expect((await send()).statusCode).toBe(503);
    reserved.pop();
    reserved.push("192.168.247.23");
    expect((await send()).statusCode).toBe(403);
    reserved.pop();
    const results = await Promise.all([send(), send()]);
    expect(results.map(row => row.statusCode).sort()).toEqual([200, 409]);
    expect(results.find(row => row.statusCode === 200)!.json()).toEqual({
      status: 201, headers: { "content-type": "text/plain" }, body: Buffer.from("accepted").toString("base64"),
    });
    expect((await send()).statusCode).toBe(409);
    await db.projectTestEgress.delete({ where: { projectId } });
    expect((await send({ ...input, nonce: randomUUID() })).statusCode).toBe(403);
    await db.projectTestEgress.create({ data: { projectId, origins } });
    await db.task.update({ where: { id: task.id }, data: { runClaimUntil: new Date(0) } });
    expect((await send({ ...input, nonce: randomUUID() })).statusCode).toBe(403);
    expect(delivered).toBe(1);
    expect((await db.substrateReviewReceipt.findUniqueOrThrow({ where: { runId: task.id } })).testRequestNonces).toEqual([input.nonce]);
  });

  it("requires a matched live OAuth review and the exact Actor", async () => {
    const { db, task, receipts, actor, payload } = await setup();
    const key = generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" }).x!;
    expect(await receipts.bindManagerKey(task.id, actor, key)).toBe("accepted");
    expect(await receipts.browserPreviewBinding(task.id, actor)).toBeUndefined();
    expect(await receipts.browserPreviewBinding(task.id, { ...actor, uid: randomUUID() }, [task.project])).toBeUndefined();
    expect(await receipts.browserPreviewBinding(task.id, actor, [{ ...task.project, id: 2 }])).toBeUndefined();
    expect(await receipts.browserPreviewBinding(task.id, actor, [{ ...task.project, pathWithNamespace: "sample/other" }])).toBeUndefined();
    const binding = () => receipts.browserPreviewBinding(task.id, actor, [task.project]);
    expect(await binding()).toMatchObject({ taskId: task.id, running: true });
    for (const data of [{ privateReviewQuestion: true }, { runClaimUntil: new Date(0) },
      { payloadJson: { ...payload, substrateVisualVerification: "off" } },
      { payloadJson: { ...payload, substrateVisualVerificationTrigger: null } },
      { payloadJson: { ...payload, providerResolved: { ...payload.providerResolved, gateway: "codex-apikey" } } }]) {
      await db.task.update({ where: { id: task.id }, data });
      expect(await binding()).toBeUndefined();
      await db.task.update({ where: { id: task.id }, data: { privateReviewQuestion: false,
        runClaimUntil: new Date("2100-01-01T00:00:00Z"), payloadJson: payload } });
      expect(await binding()).toBeDefined();
    }
  });

  for (const [rsbuild, ip] of [[false, false], [true, false], [false, true]] as const) it.runIf(process.env.GITHUB_ACTIONS && process.env.ISSUE_PLAN_PLAYBACK_IMAGE)(
    "streams a real loopback Chromium frame on a matched MR" + (rsbuild ? " with offline Rsbuild and Vitest" : ip ? " with approved IP relay" : ""), async () => {
    const { exerciseIssuePreview, offlineMrRunner } = await import("./helpers/issue-preview/hosted.ts");
    const runner = await offlineMrRunner(rsbuild, ip);
    const { db, tasks, task, actor, receipts, root } = await setup(runner.head);
    const { headers, verify } = await signedReviewActor(actor);
    const preview = createNativePlaywrightPreview((id, identity) => receipts.browserPreviewBinding(id, identity, [task.project]));
    const receiver = Fastify();
    registerSubstrateReviewIntake(receiver, receipts, verify, preview);
    onTestFinished(() => receiver.close());
    const { testApiFixture } = await import("./helpers/issue-preview/test-api.ts");
    const api = ip ? await testApiFixture(receiver, db as unknown as Parameters<typeof testApiFixture>[1], verify, task.id) : undefined;
    await exerciseIssuePreview(tasks, task.id, receiver, headers.authorization, preview, root, runner, api);
  }, rsbuild ? 180_000 : 85_000);
});

describePrisma("Substrate signed Issue preview", () => {
  it.runIf(process.env.GITHUB_ACTIONS && process.env.ISSUE_PLAN_PLAYBACK_IMAGE)(
    "streams a real loopback Chromium frame across the two release images", async () => {
    const { db, tasks, task, actor, receipts, browserRoot } = await prepareIssueStage(true);
    const { headers, verify } = await signedReviewActor(actor);
    const preview = createNativePlaywrightPreview(receipts.browserPreviewBinding.bind(receipts));
    const receiver = Fastify();
    registerSubstrateReviewIntake(receiver, receipts, verify, preview);
    onTestFinished(() => receiver.close());
    const { exerciseIssuePreview } = await import("./helpers/issue-preview/hosted.ts");
    await exerciseIssuePreview(tasks, task.id, receiver, headers.authorization, preview, browserRoot);
    const [stored] = await db.$queryRaw<{ empty: boolean }[]>`SELECT "gitCandidate" IS NULL AND result IS NULL AS empty
      FROM "SubstrateReviewReceipt" WHERE "taskId" = ${task.id}`;
    expect(stored.empty).toBe(true);
    expect(await receipts.authorizeBrowserRecording(task.id, actor)).toBeUndefined();
  }, 85_000);
});

describePrisma("Substrate approved Issue implementation stage", () => {
  it("records one bounded refusal diagnostic while preserving the old signed outcome", async () => {
    const { db, tasks, task, actor, receipts, headSha } = await prepareIssueStage(false);
    const { headers, verify } = await signedReviewActor(actor);
    const manager = generateKeyPairSync("ed25519");
    const endpoint = "/internal/substrate/runs/" + task.id;
    const app = Fastify();
    registerSubstrateReviewIntake(app, receipts, verify);
    onTestFinished(() => app.close());
    expect((await app.inject({ url: endpoint + "/input", headers })).json().finalAnswerDeclineReasonVersion).toBe(1);
    const bound = await app.inject({ method: "PUT", url: endpoint + "/manager-key", headers,
      payload: { publicKey: manager.publicKey.export({ format: "jwk" }).x! } });
    expect(bound.statusCode).toBe(204);

    const failure = { targetSha: headSha, status: "failed", stage: "final-answer", finalAnswerFailure: "declined" } as const;
    const result = { ...failure, declineReason: "verification-failed" } as const;
    const proof = (value: object, uid = actor.uid) => {
      const rawBody = Buffer.from(JSON.stringify(value));
      const context = Buffer.from(`ci-agent.substrate.review.result.v1\n${task.id}\n${uid}\n`);
      return { rawBody, signature: sign(null, Buffer.concat([context, createHash("sha256").update(rawBody).digest()]),
        manager.privateKey).toString("base64url") };
    };
    const put = ({ rawBody, signature }: ReturnType<typeof proof>) => app.inject({ method: "PUT", url: endpoint + "/result",
      headers: { ...headers, "x-dev-agent-manager-signature": signature }, payload: rawBody });
    const logs = () => db.agentLog.findMany({
      where: { taskId: task.id, stream: "system", message: { startsWith: "Agent 报告未完成实施" } },
      select: { message: true },
    });
    expect((await put(proof(result, randomUUID()))).statusCode).toBe(403);
    expect(await receipts.recordResult(task.id, { ...actor, uid: randomUUID() }, result, proof(result))).toBe("missing");
    await tasks.updateTask(task.id, { runClaimUntil: "2000-01-01T00:00:00Z" });
    expect((await put(proof(result))).statusCode).toBe(404);
    expect(await logs()).toEqual([]);
    await tasks.updateTask(task.id, { runClaimUntil: "2100-01-01T00:00:00Z" });
    const submissions = await Promise.all([put(proof(result)), put(proof(result))]);
    expect(submissions.map(response => response.statusCode)).toEqual([204, 204]);
    expect((await put(proof({ ...result, declineReason: "unsafe-or-unclear" }))).statusCode).toBe(204);
    expect((await put(proof(failure))).statusCode).toBe(204);
    expect(await logs()).toEqual([{ message: "Agent 报告未完成实施（必要验证未通过）" }]);
    expect(await receipts.result(task.id, task.id)).toEqual(failure);
    expect(await db.substrateReviewReceipt.findUniqueOrThrow({
      where: { runId: task.id }, select: { result: true, gitCandidate: true },
    })).toEqual({ result: failure, gitCandidate: null });
  });

  it.each(["off", "enabled", "not-started", "cancelled", "expired", "changed-owner"])(
    "binds the exact Issue approval and owner with browser mode=%s", async mode => {
    const browser = mode !== "off";
    const { db, tasks, receipts, project, issue, approvalActor, headSha, planHash, plan, approvedPlan, payload, task, input, actor } =
      await prepareIssueStage(browser);
    const manager = generateKeyPairSync("ed25519");
    const { headers, verify } = await signedReviewActor(actor);
    const preview = createNativePlaywrightPreview(receipts.browserPreviewBinding.bind(receipts));
    const receiver = Fastify();
    registerSubstrateReviewIntake(receiver, receipts, verify, preview);
    onTestFinished(() => receiver.close());
    const endpoint = "/internal/substrate/runs/" + task.id;
    const bound = await receiver.inject({ method: "PUT", url: endpoint + "/manager-key", headers,
      payload: { publicKey: manager.publicKey.export({ format: "jwk" }).x! } });
    expect(bound.statusCode).toBe(204);
    const nonce = bound.headers[nativePreviewNonceHeader];
    if (browser) expect(nonce).toMatch(/^[A-Za-z0-9_-]{43}$/);
    else expect(nonce).toBeUndefined();
    const candidate = (body: string) => {
      const bytes = Buffer.from(body);
      return { baseSha: headSha, targetSha: headSha, candidateSha: "d".repeat(40), candidateTree: "e".repeat(40),
        bundleSha256: createHash("sha256").update(bytes).digest("hex"), bundle: bytes.toString("base64url") };
    };
    const proof = (value: unknown, kind = "git-candidate") => {
      const rawBody = Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value));
      const context = Buffer.from(`ci-agent.substrate.review.${kind}.v1\n${task.id}\n${actor.uid}\n`);
      return { rawBody, signature: sign(null, Buffer.concat([context, createHash("sha256").update(rawBody).digest()]),
        manager.privateKey).toString("base64url") };
    };
    const liveFrame = () => preview.source.latestFrame({ taskId: task.id, runOwner: "owner", generation: task.generation ?? 1 },
      new AbortController().signal);
    const jpeg = Buffer.from("ffd8ffe000040000ffc0000b080002000201011100ffda000201ffd9", "hex");
    const signed = proof({ targetSha: headSha, nonce, kind: "frame", sequence: 1,
      policy: "preview-masked-v1", jpegBase64: jpeg.toString("base64") }, "browser-preview");
    const putPreview = () => receiver.inject({ method: "PUT", url: endpoint + "/browser-preview",
      headers: { ...headers, "x-dev-agent-manager-signature": signed.signature }, payload: signed.rawBody });
    expect((await putPreview()).statusCode).toBe(browser ? 204 : 404);
    expect((await liveFrame())?.jpeg).toEqual(browser ? jpeg : undefined);
    const movie = await readFile(new URL("./fixtures/browser-blue.webm", import.meta.url));
    const metadata = { version: 2, targetSha: headSha, recording: { bytes: movie.length,
      sha256: createHash("sha256").update(movie).digest("hex") }, operations: [
      { timestamp: "2026-01-01T00:00:00.000Z", action: "open", status: "ok", videoTimeMs: 0 },
    ] };
    const authentic = async () => true;
    const browserProof = proof(metadata, "browser-artifacts");
    if (!["off", "enabled"].includes(mode)) {
      const app = Fastify();
      onTestFinished(async () => { await app.close(); });
      const { headers, verify } = await signedReviewActor(actor);
      registerSubstrateReviewIntake(app, receipts, verify);
      const route = `/internal/substrate/runs/${task.id}`;
      const started = { targetSha: headSha, started: mode !== "not-started" };
      const seal = proof(started, "browser-seal");
      const pulse = () => app.inject({ method: "PUT", url: route + "/browser-seal", payload: seal.rawBody,
        headers: { ...headers, "x-dev-agent-manager-signature": seal.signature } });
      expect((await app.inject({ url: route + "/input", headers })).json().supportsBrowserSeal).toBe(true);
      expect(await receipts.browserSeal(task.id, actor, proof(started), authentic)).toBe("unverified");
      expect(await receipts.browserSeal(task.id, actor, proof({ ...started, targetSha: "b".repeat(40) }, "browser-seal"), authentic)).toBe("missing");
      expect(await receipts.browserSeal(task.id, actor, seal, async () => false)).toBe("missing");
      expect((await pulse()).statusCode).toBe(204);
      const inFlight = await receipts.authorizeBrowserRecording(task.id, actor);
      expect(inFlight).toBeDefined();
      const patch = { status: "CANCELLED" as const, runOwner: undefined, runClaimUntil: undefined, workerPhase: undefined };
      expect(await tasks.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", "other", patch)).toBeUndefined();
      expect((await pulse()).statusCode).toBe(204);
      if (mode === "changed-owner") await tasks.updateTask(task.id, { runOwner: "new-owner" });
      const cancelled = mode === "cancelled"
        ? await tasks.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", "owner", patch)
        : await tasks.updateTaskIfStatus(task.id, "RUNNING", patch);
      expect(cancelled?.status).toBe("CANCELLED");
      expect(cancelled?.runOwner).toBeUndefined();
      expect(cancelled?.runClaimUntil).toBeUndefined();
      expect(await tasks.isBrowserRecordingPending(task.id)).toBe(mode === "cancelled" || mode === "expired");
      const cleanup = vi.fn(async () => undefined);
      const sweep = () => createSubstrateActorSweep(db, { cleanup }, "ci", vi.fn())(new AbortController().signal);
      if (mode === "not-started" || mode === "changed-owner") {
        expect((await pulse()).statusCode).toBe(404);
        await sweep();
        expect(cleanup).toHaveBeenCalledOnce();
        return;
      }
      const response = await pulse();
      expect(response.statusCode).toBe(202);
      const budget = Number(response.headers["x-dev-agent-browser-seal-ms"]);
      expect(budget).toBeGreaterThan(0);
      expect(budget).toBeLessThanOrEqual(30_000);
      await sweep();
      expect(cleanup).not.toHaveBeenCalled();
      expect(await receipts.input(actor, task.id)).toBeUndefined();
      expect(await receipts.browserPreviewBinding(task.id, actor)).toBeUndefined();
      expect(await liveFrame()).toBeUndefined();
      expect(await receipts.codexModelState(actor, project)).toBeUndefined();
      const rejected = candidate("cancelled");
      expect(await receipts.recordGitCandidate(task.id, actor, rejected, proof(rejected))).toBe("missing");
      const failed = { status: "failed" as const, targetSha: headSha };
      expect(await receipts.recordResult(task.id, actor, failed, proof(failed, "result"))).toBe("missing");
      expect(await receipts.recordBrowserArtifacts(task.id, { ...actor, uid: randomUUID() }, browserProof, authentic)).toBe("missing");
      expect(await receipts.recordBrowserArtifacts(task.id, actor, browserProof, authentic)).toBe("accepted");
      if (mode === "expired") {
        await db.$queryRaw`UPDATE "SubstrateActorRun" SET "browserSealUntil" = TIMESTAMP '2000-01-01'
          WHERE "runId" = ${task.id} RETURNING "runId"`;
        expect(await inFlight?.(proof(movie, "browser-recording"), authentic)).toBe("missing");
      } else {
        expect(await inFlight?.(proof(movie, "browser-recording"), authentic)).toBe("accepted");
      }
      expect((await pulse()).statusCode).toBe(404);
      expect(await receipts.authorizeBrowserRecording(task.id, actor)).toBeUndefined();
      expect(await tasks.isBrowserRecordingPending(task.id)).toBe(false);
      // Recover after restart without relying on the minute sweep or the old browser setting.
      const restarted = createSubstrateActorReaper(db, { cleanup }, "ci", vi.fn());
      restarted.watchSeals();
      try {
        await vi.waitFor(() => expect(cleanup).toHaveBeenCalledOnce(), { timeout: 4000 });
      } finally { await restarted.close(); }
      expect((await tasks.getTask(task.id))?.status).toBe("CANCELLED");
      return;
    }
    expect(await receipts.recordBrowserArtifacts(task.id, { ...actor, uid: randomUUID() }, browserProof, authentic)).toBe("missing");
    expect(await receipts.recordBrowserArtifacts(task.id, actor, browserProof, authentic)).toBe(browser ? "accepted" : "missing");
    const upload = await receipts.authorizeBrowserRecording(task.id, actor);
    if (browser) {
      expect(await upload?.(proof(movie, "browser-recording"), authentic)).toBe("accepted");
    } else expect(upload).toBeUndefined();
    const original = candidate("first signed Issue candidate");
    expect(await receipts.recordGitCandidate(task.id, actor, original, proof(original))).toBe("accepted");
    expect((await putPreview()).statusCode).toBe(404);
    expect(await liveFrame()).toBeUndefined();
    expect(await receipts.recordBrowserArtifacts(task.id, actor, browserProof, authentic)).toBe("missing");
    const originalSaved = await receipts.gitCandidate(task.id, "owner", task.id);
    expect(originalSaved?.bundleSha256).toBe(original.bundleSha256);
    expect(Buffer.from(originalSaved?.bytes ?? [])).toEqual(Buffer.from(original.bundle, "base64url"));
    await tasks.updateTask(task.id, { payload: { ...payload, substrateIssueBranch: "advanced-target" } });
    expect(await receipts.gitCandidate(task.id, "owner", task.id)).toBeUndefined();
    const crossed = candidate("other bytes while Issue target changed");
    expect(await receipts.recordGitCandidate(task.id, actor, crossed, proof(crossed))).toBe("missing");
    await tasks.updateTask(task.id, { payload });
    expect(await receipts.gitCandidate(task.id, "owner", task.id)).toEqual(originalSaved);

    await tasks.updateTask(task.id, { status: "FAILED" });
    const nextApproval = { ...approvedPlan, approvalNoteId: "43" };
    const retry = await tasks.createTask({ project, issue, headSha, approvalActor, trigger: "ISSUE_PLAN_APPROVED_IMPLEMENTATION",
      agent: "codex", dedupeSuffix: "fixture-explicit-retry", payload: { ...payload, approvedPlan: nextApproval } });
    await expect(tasks.retryIssuePlanArtifactImplementation({ artifactId: plan.id, expectedPreviousImplementationTaskId: task.id,
      approvalNoteId: nextApproval.approvalNoteId, approvedByUsername: approvalActor.username, approvalActor, implementationTaskId: retry.id,
    })).resolves.toMatchObject({ id: plan.id, planHash, implementationTaskId: retry.id });
    await tasks.updateTask(retry.id, { status: "RUNNING", runOwner: "retry-owner", runClaimUntil: "2100-01-01T00:00:00Z" });
    expect(await receipts.stagedInput(task.id, "owner", task.id)).toBeUndefined();
    expect(await receipts.gitCandidate(task.id, "owner", task.id)).toBeUndefined();
    expect(await receipts.gitCandidate(retry.id, "retry-owner", retry.id)).toBeUndefined();
    expect(await receipts.stageInput(retry.id, "retry-owner", retry.id, input)).toBe(false);
    expect(await receipts.stageInput(retry.id, "retry-owner", retry.id,
      { ...input, approvedPlan: { ...input.approvedPlan, approvalNoteId: nextApproval.approvalNoteId } })).toBe(true);
  });
});

describePrisma("connected project directory", () => {
  it("includes zero-task receipts and public history, excluding removed projects and private activity", async () => {
    const db = await freshPrismaClient();
    const store = new PrismaTaskStore(db);
    await store.createAuditEvent({
      action: "repo_connect", source: "console", projectId: 10, detail: "sample/zero-tasks", result: "ok member=added hook=created",
    });
    await store.createAuditEvent({
      action: "repo_connect", source: "console", projectId: 12, result: "ok member=added hook=updated",
    });
    await store.createAuditEvent({
      action: "repo_disconnect", source: "console", projectId: 13,
      result: "partial member=failed hook=removed member_error=synthetic",
    });
    const visible = await store.createTask({
      trigger: "SLASH_REVIEW", agent: "codex", project: { id: 11, pathWithNamespace: "sample/first-task" }, payload: {},
    });
    await store.createTask({ trigger: "SLASH_REVIEW", agent: "codex", project: { id: 13, pathWithNamespace: "sample/disconnected" }, payload: {} });
    await store.createTask({ trigger: "PROFILE_DEPENDENCY_SCAN", agent: "codex", project: { id: 14, pathWithNamespace: "sample/dependency-only" }, payload: {} });
    const privateTask = await store.createTask({
      trigger: "SESSION_ASK", agent: "codex", project: { id: 15, pathWithNamespace: "sample/private-question" }, payload: {},
    });
    await db.$executeRawUnsafe('UPDATE "Task" SET "privateReviewQuestion" = TRUE WHERE id = $1', privateTask.id);
    expect(await store.listConnectedProjects()).toEqual([
      { projectId: 10, path: "sample/zero-tasks" },
      { projectId: 11, path: "sample/first-task", lastTask: { status: visible.status, createdAt: visible.createdAt } },
      { projectId: 12 },
    ]);
    expect(await store.listConnectedProjects([10, 13])).toEqual([{ projectId: 10, path: "sample/zero-tasks" }]);
    expect(await store.listConnectedProjects([])).toEqual([]);
  });
});

describePrisma("Coding agent addon identity", () => {
  it("round-trips the exact task and session id and clears it on a built-in reopen", async () => {
    const store = new PrismaTaskStore(await freshPrismaClient());
    const task = await store.createTask({
      trigger: "SLASH_REVIEW", agent: "addon-ink", project: { id: 17, pathWithNamespace: "test/ink" }, payload: {},
    });
    expect((await store.getTask(task.id))?.agent).toBe("addon-ink");
    const expiry = new Date(Date.now() + 60_000).toISOString();
    await store.createSession(task.id, "addon-pen", undefined, expiry);
    expect((await store.getSession(task.id))?.agent).toBe("addon-pen");
    await store.createSession(task.id, "codex", undefined, expiry);
    expect((await store.getSession(task.id))?.agent).toBe("codex");
  });
});

describePrisma("Cursor enum removal migration", () => {
  it("rolls back on a stale preference and preserves existing supported tasks and sessions", async () => {
    const db = await freshPrismaClient();
    const store = new PrismaTaskStore(db);
    const task = await store.createTask({
      trigger: "SLASH_REVIEW", agent: "claude", project: { id: 17, pathWithNamespace: "test/migration" }, payload: {},
    });
    const session = await store.createSession(task.id, "claude", undefined, new Date(Date.now() + 60_000).toISOString());
    const migration = fileURLToPath(new URL(
      "../apps/server/prisma/migrations/20261210090000_remove_cursor_agent/migration.sql", import.meta.url,
    ));
    const applyMigration = () => promisify(execFile)("pnpm", [
      "--filter", "@ci-agent/server", "exec", "prisma", "db", "execute",
      "--schema", "prisma/schema.prisma", "--file", migration,
    ], { env: { ...process.env, DATABASE_URL: preparedDatabaseUrl } });
    const agents = async (client: PrismaClientForTest) => (await client.$queryRawUnsafe<{ agent: string }[]>(
      `SELECT unnest(enum_range(NULL::"AgentName"))::text AS agent`,
    )).map(({ agent }) => agent);

    // The suite starts fully migrated. Restore the preceding enum and seed one
    // removed preference through SQL, since the new application rejects it.
    await db.$executeRawUnsafe(`ALTER TYPE "AgentName" ADD VALUE 'cursor'`);
    await db.$executeRawUnsafe(`INSERT INTO "RunPreference" ("id", "scopeKind", "perAgent", "updatedAt")
      VALUES ('old-preference', 'system', '{"claude":{"model":"supported"},"cursor":{"model":"old"}}', now())`);
    await expect(applyMigration()).rejects.toThrow("Cannot remove Cursor while Cursor");
    expect(await agents(db)).toEqual(["codex", "claude", "opencode", "addon", "cursor"]);
    expect(await db.$queryRawUnsafe(`SELECT "perAgent" FROM "RunPreference" WHERE "id" = 'old-preference'`))
      .toEqual([{ perAgent: { claude: { model: "supported" }, cursor: { model: "old" } } }]);

    await db.$executeRawUnsafe(`UPDATE "RunPreference" SET "perAgent" = "perAgent"::jsonb - 'cursor'
      WHERE "id" = 'old-preference'`);
    await applyMigration();
    // The upgraded app opens a new connection after the enum is replaced.
    const migratedDb = await freshPrismaClient({ truncate: false });
    const migratedStore = new PrismaTaskStore(migratedDb);
    expect(await agents(migratedDb)).toEqual(["codex", "claude", "opencode"]);
    // Restore the later additive enum migration before the next suite.
    await migratedDb.$executeRawUnsafe(`ALTER TYPE "AgentName" ADD VALUE 'addon'`);
    expect(await migratedStore.getTask(task.id)).toMatchObject({ agent: "claude" });
    expect(await migratedStore.getSession(task.id)).toMatchObject({ id: session.id, agent: "claude" });
    expect(await migratedDb.$queryRawUnsafe(`SELECT "perAgent" FROM "RunPreference" WHERE "id" = 'old-preference'`))
      .toEqual([{ perAgent: { claude: { model: "supported" } } }]);
  }, 30_000);
});

describePrisma("process route and lease", () => {
  it("advances the oldest future capacity retry on normal completion without claiming a slot or changing other delays", async () => {
    const store = new PrismaTaskStore(await freshPrismaClient());
    const create = (dedupeSuffix: string) => store.createTask(createReviewInput({ dedupeSuffix }));
    const active = await create("active");
    const waiting = await Promise.all(["a", "b", "c", "d"].map(create));
    waiting.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    const [due, oauth, oldest, later] = waiting.map(row => row.id) as [string, string, string, string];
    const start = Date.now();
    const at = (ms: number) => new Date(start + ms).toISOString();
    const owner = LIMITED_RUN_PREFIX + "owner";
    const claim = (taskId: string, now: number, retry: number) => store.claimProcessTask({
      taskId, now: at(now), claimUntil: at(now + 60_000), runOwner: owner, workerPhase: "EXECUTING", substrateReview: false,
      projectCapacity: { limit: 1, excludedTriggers: [], attempts: 2, retryAt: at(retry) },
    });
    expect(await claim(active.id, 0, 30_000)).toBeDefined();
    for (const row of waiting) expect(await claim(row.id, 1, row.id === due ? 10 : 30_000)).toBeUndefined();
    // A later OAuth wait replaced the original capacity timer.
    await store.updateTask(oauth, { processAfter: at(40_000), awaitingActorOauthUserId: 7 });
    await store.updateTaskIfStatusAndRunOwner(active.id, "RUNNING", owner, {
      status: "COMPLETED", completedAt: at(20), runOwner: undefined, runClaimUntil: undefined, workerPhase: undefined,
    });
    expect(await store.releaseProjectSlot(active.id, owner, new Date(start + 20))).toBe(oldest);
    expect((await store.getTask(due))?.processAfter).toBe(at(10));
    expect((await store.getTask(oauth))?.processAfter).toBe(at(40_000));
    expect((await store.getTask(later))?.processAfter).toBe(at(30_000));
    expect(await store.getTask(oldest)).toMatchObject({ status: "PENDING", processAfter: at(20),
      payload: { projectCapacityWait: { retryAt: at(20), attempts: 2 } } });
    // The existing due delivery can still win. The notified task must count it.
    expect(await claim(due, 21, 35_000)).toBeDefined();
    expect(await claim(oldest, 22, 35_000)).toBeUndefined();
    expect((await store.getTask(oldest))?.processAfter).toBe(at(35_000));
  });

  it.each(["docker", "worker-first", "actor-first"])("holds a cancelled worker's slot through exit and wakes exactly one waiter (%s)", async order => {
    const native = order !== "docker";
    const db = await freshPrismaClient();
    const first = new PrismaTaskStore(db);
    const second = new PrismaTaskStore(await freshPrismaClient({ truncate: false }));
    const active = await first.createTask(createReviewInput({ dedupeSuffix: "active" }));
    const next = await first.createTask(createReviewInput({ dedupeSuffix: "next" }));
    const other = await first.createTask(createReviewInput({ project: { id: 999, pathWithNamespace: "synthetic/other" } }));
    const owner = LIMITED_RUN_PREFIX + "first";
    const start = Date.now();
    const claim = (taskId: string, runOwner: string, ms: number) => ({
      taskId, runOwner, workerPhase: "EXECUTING" as const, substrateReview: native,
      now: new Date(start + ms).toISOString(), claimUntil: new Date(start + ms + 60_000).toISOString(),
      projectCapacity: { limit: 1, excludedTriggers: [], attempts: 1, retryAt: new Date(start + ms + 30_000).toISOString() },
    });
    expect(await first.claimProcessTask(claim(active.id, owner, 0))).toBeDefined();
    if (native) {
      await new PrismaActorRunStore(db).reserve({ taskId: active.id, runId: active.id,
        actor: { atespace: "ci", name: "capacity-actor" }, actorTemplate: { atespace: "ci", name: "capacity" },
        planHash: "plan", templateVersion: "v1", targetSha: "head" });
      await db.substrateActorRun.update({ where: { runId: active.id }, data: { state: "cleanup" } });
      await db.$executeRawUnsafe('UPDATE "Task" SET "substrateReviewRunId" = id WHERE id = $1', active.id);
      expect((await first.cancelMergeRequestReviewTask({ taskId: active.id, completedAt: new Date().toISOString() })).cancelled).toBe(true);
    } else {
      expect(await cancelTaskIfActive(active.id, first)).toBe(true);
    }
    const cancelled = (await second.getTask(active.id))!;
    expect(cancelled.runOwner).toBeUndefined();
    expect(cancelled.runClaimUntil).toBeUndefined();
    const held = { state: "held", at: new Date(start + 60_000).toISOString() };
    expect(await cancelledProjectSlot(second, cancelled, start + 10)).toEqual(held);
    expect(await second.claimProcessTask(claim(next.id, "while-stopping", 10))).toBeUndefined();
    expect(await second.claimProcessTask(claim(other.id, "other", 10))).toBeDefined();
    const enqueue = vi.fn(async () => undefined);
    const exit = new Date(start + 20);
    const actorExit = new Date(start + (order === "actor-first" ? 15 : 40));
    const sweep = createSubstrateActorSweep(db, {
      async cleanup(runId) {
        await db.substrateActorRun.update({ where: { runId }, data: { state: "released", updatedAt: actorExit } });
        return new PrismaActorRunStore(db).get(runId);
      },
    }, "ci", vi.fn(), async (taskId, runId) => {
      await enqueueProjectSlot(await second.releaseActorProjectSlot(taskId, runId, actorExit), enqueue);
    });
    if (order === "actor-first") {
      await sweep(new AbortController().signal);
      expect(enqueue).not.toHaveBeenCalled();
      expect(await cancelledProjectSlot(second, cancelled, actorExit.getTime())).toEqual(held);
    }
    expect(await second.releaseProjectSlot(active.id, "old-owner", exit)).toBeUndefined();
    await enqueueProjectSlot(await first.releaseProjectSlot(active.id, owner, exit), enqueue);
    expect(await first.releaseProjectSlot(active.id, owner, exit)).toBeUndefined();
    const stopped = (await second.getTask(active.id))!;
    if (order === "worker-first") {
      // Do not spend the wakeup while the reaper still owns the Actor.
      expect(enqueue).not.toHaveBeenCalled();
      expect(await cancelledProjectSlot(second, stopped, exit.getTime())).toEqual(held);
      expect((await second.getTask(next.id))?.processAfter).toBe(new Date(start + 30_010).toISOString());
      const incoming = await first.createTask(createReviewInput({ dedupeSuffix: "during-cleanup" }));
      expect(await first.claimProcessTask(claim(incoming.id, "during-cleanup", 25))).toBeUndefined();
      expect(await cancelTaskIfActive(incoming.id, first)).toBe(true);
      await sweep(new AbortController().signal);
    }
    const releasedAt = order === "worker-first" ? actorExit : exit;
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith(next.id, { delayMs: 1, projectSlotHandoff: true });
    expect((await second.getTask(next.id))?.processAfter).toBe(releasedAt.toISOString());
    expect(await cancelledProjectSlot(second, stopped, releasedAt.getTime())).toEqual({ state: "released", at: releasedAt.toISOString() });
    const due = releasedAt.getTime() - start;
    const claims = await Promise.all([first.claimProcessTask(claim(next.id, "one", due)),
      second.claimProcessTask(claim(next.id, "duplicate", due))]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    if (native) {
      const later = await first.createTask(createReviewInput({ dedupeSuffix: "later" }));
      expect(await first.claimProcessTask(claim(later.id, "later-waiter", due + 1))).toBeUndefined();
      expect(await second.releaseActorProjectSlot(active.id, active.id, new Date(start + due + 2))).toBeUndefined();
    }
    expect((await first.getTask(active.id))?.status).toBe("CANCELLED");
  });

  it.each([false, true])("serializes project admission across workers and changes only an unclaimed route (native=%s)", async native => {
    const first = new PrismaTaskStore(await freshPrismaClient());
    const second = new PrismaTaskStore(await freshPrismaClient({ truncate: false }));
    const left = await first.createTask(createReviewInput({ dedupeSuffix: "left" }));
    const right = await second.createTask(createReviewInput({ dedupeSuffix: "right" }));
    const other = await first.createTask(createReviewInput({ project: { id: 999, pathWithNamespace: "synthetic/other" } }));
    const now = Date.now();
    const checkAt = new Date(now + 2_000).toISOString();
    const claim = {
      now: new Date(now).toISOString(), claimUntil: new Date(now + 60_000).toISOString(),
      workerPhase: "PREPARING" as const, substrateReview: native,
      projectCapacity: { limit: 1, excludedTriggers: [], attempts: 1, retryAt: checkAt },
    };
    const attempts = await Promise.all([
      first.claimProcessTask({ ...claim, taskId: left.id, runOwner: "left" }),
      second.claimProcessTask({ ...claim, taskId: right.id, runOwner: "right" }),
    ]);
    expect(attempts.filter(Boolean)).toHaveLength(1);
    const running = attempts.find(Boolean)!;
    const waiting = running.id === left.id ? right : left;
    const persisted = (await first.getTask(waiting.id))!;
    expect(persisted).toMatchObject({ status: "PENDING", processAfter: checkAt });
    expect(persisted.payload).not.toHaveProperty("runnerSubstrateReview");
    expect(await second.claimProcessTask({ ...claim, taskId: other.id, runOwner: "other" })).toMatchObject({ status: "RUNNING" });
    expect(await cancelTaskIfActive(running.id, first)).toBe(true);
    expect(await first.claimProcessTask({ ...claim, taskId: waiting.id, runOwner: "early" })).toBeUndefined();
    const retry = { ...claim, taskId: waiting.id, now: checkAt, substrateReview: !native };
    const callbacks = await Promise.all([first.claimProcessTask({ ...retry, runOwner: "retry" }),
      second.claimProcessTask({ ...retry, runOwner: "duplicate" })]);
    expect(callbacks.filter(Boolean)).toHaveLength(1);
    const resumed = callbacks.find(Boolean)!;
    expect(resumed.processAfter).toBeUndefined();
    expect(resumed.payload).not.toHaveProperty("projectCapacityWait");
    expect(isPinnedSubstrateReview(resumed)).toBe(!native);
    expect(await first.claimProcessTask({ ...claim, taskId: running.id, runOwner: "late" })).toBeUndefined();
    expect(await second.getTask(other.id)).toMatchObject({ status: "RUNNING", runOwner: "other" });
  });

  it("commits the native route with the winning claim and fences a stale Docker claimant", async () => {
    const first = new PrismaTaskStore(await freshPrismaClient());
    const second = new PrismaTaskStore(await freshPrismaClient({ truncate: false }));
    const task = await first.createTask({ ...createReviewInput(), payload: { marker: "keep" } });
    const now = Date.now();
    const claim = {
      taskId: task.id, now: new Date(now).toISOString(), claimUntil: new Date(now + 60_000).toISOString(),
      workerPhase: "PREPARING" as const, substrateReview: true,
    };
    const attempts = await Promise.all([first.claimProcessTask({ ...claim, runOwner: "one" }),
      second.claimProcessTask({ ...claim, runOwner: "two" })]);
    const winners = attempts.filter(Boolean);
    expect(winners).toHaveLength(1);
    const expected = { status: "RUNNING", payload: { marker: "keep", runnerSubstrateReview: true } };
    expect(winners[0]).toMatchObject(expected);
    expect(await second.getTask(task.id)).toMatchObject(expected);
    const recovery = { ...claim, now: new Date(now + 90_000).toISOString(),
      claimUntil: new Date(now + 150_000).toISOString(), runOwner: "recovery" };
    expect(await first.claimProcessTask({ ...recovery, substrateReview: false })).toBeUndefined();
    expect(await second.claimProcessTask(recovery)).toMatchObject({ ...expected, runOwner: "recovery" });
  });
});

describePrisma("ordinary retained Docker execution fence", () => {
  it.each([true, false])("retains prior executing phase across reclaim (intent=%s)", async withIntent => {
    const db = await freshPrismaClient();
    const first = new PrismaTaskStore(db);
    const second = new PrismaTaskStore(await freshPrismaClient({ truncate: false }));
    const task = await first.createTask(createReviewInput());
    const binding = { taskId: task.id, runOwner: "first", containerName: "retained", containerId: "c".repeat(64),
      imageId: `sha256:${"a".repeat(64)}`, workspacePath: "/fixture", headSha: "f".repeat(40) };
    const claim = { taskId: task.id, now: new Date().toISOString(), claimUntil: new Date(Date.now() + 60_000).toISOString(),
      workerPhase: "PREPARING" as const, preserveDockerRetainedPhase: true };
    await expect(first.claimProcessTask({ ...claim, runOwner: "first" })).resolves.toMatchObject({ workerPhase: "PREPARING" });
    await first.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", "first", {
      workerPhase: "EXECUTING", containerId: binding.containerName, workspacePath: binding.workspacePath, headSha: binding.headSha,
    });
    if (withIntent) {
      expect(await second.recordDockerRetainedExecution({ ...binding, runOwner: "not-owner" })).toBe(false);
      expect(await first.recordDockerRetainedExecution(binding)).toBe(true);
      expect(await first.recordDockerRetainedExecution({ ...binding, containerId: "e".repeat(64) })).toBe(false);
      // Ordinary payload updates and a phase change cannot erase private dispatch evidence.
      await first.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", "first", { payload: {}, workerPhase: "PREPARING" });
    }
    expect(await second.claimProcessTask({ ...claim, runOwner: "second" })).toBeUndefined();
    await db.$executeRawUnsafe(`UPDATE "Task" SET "runClaimUntil" = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') - INTERVAL '1 second' WHERE id = $1`, task.id);
    expect(await first.recordDockerRetainedExecution(binding)).toBe(false);
    await expect(second.claimProcessTask({ ...claim, runOwner: "stale", substrateReview: true })).resolves.toBeUndefined();
    await expect(second.claimProcessTask({ ...claim, runOwner: "second", substrateReview: false })).resolves.toMatchObject({
      runOwner: "second", workerPhase: "EXECUTING", containerId: binding.containerName,
    });
    if (withIntent) expect(await second.recordDockerRetainedExecution({ ...binding, runOwner: "second" })).toBe(false);
  });
});

describePrisma("AX MR session note consumption", () => {
  it("allows exactly one replica to consume a note and preserves MR scope", async () => {
    const first = new PrismaTaskStore(await freshPrismaClient());
    const second = new PrismaTaskStore(await freshPrismaClient({ truncate: false }));
    const attempts = await Promise.all([
      first.consumeAxMrSessionNote(7, 3, 4_294_967_296),
      second.consumeAxMrSessionNote(7, 3, 4_294_967_296),
    ]);
    expect(attempts.sort()).toEqual([false, true]);
    expect(await second.consumeAxMrSessionNote(7, 3, 4_294_967_296)).toBe(false);
    expect(await second.consumeAxMrSessionNote(7, 4, 4_294_967_296)).toBe(true);
    expect(await second.consumeAxMrSessionNote(8, 3, 4_294_967_296)).toBe(true);
  });
});

describePrisma("private review view questions", () => {
  it("recovers a completed answer for the same viewer and keeps it private after stale or cancelled writes", async () => {
    const db = await freshPrismaClient();
    const tasks = new PrismaTaskStore(db);
    const questions = postgresReviewViewQuestions({ $queryRaw: db.$queryRaw.bind(db), $executeRaw: db.$executeRaw!.bind(db) });
    const mr = { projectId: 7, mergeRequestIid: 3, generation: 1, headSha: "a".repeat(40) };
    const baseSha = "b".repeat(40);
    const startSha = "c".repeat(40);
    const diff: DiffSnapshot = { headSha: mr.headSha, baseSha, startSha, truncated: false, files: [{
      fileId: "f1", oldPath: "a.ts", newPath: "a.ts", change: "modified", binary: false,
      generated: false, additions: 1, deletions: 1, truncated: false, oldLineCount: 1, newLineCount: 1,
      hunks: [{ hunkId: "f1.h1", oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, header: "",
        lines: [{ kind: "del", oldLine: 1, text: "old" }, { kind: "add", newLine: 1, text: "new" }] }],
    }] };
    await tasks.upsertMergeRequestLifecycle({ ...mr, status: "OPEN", containerId: "", workspacePath: "" });
    // Recreate the previous schema in this suite's disposable database and apply
    // the exact new migration with an existing lifecycle and review view.
    await db.$executeRawUnsafe('DROP TABLE "ReviewViewQuestionShare"');
    await db.$executeRawUnsafe('DROP TABLE "ReviewViewQuestion"');
    await db.$executeRawUnsafe('ALTER TABLE "SystemSetting" DROP COLUMN "promptLanguage"');
    await db.$executeRawUnsafe('ALTER TABLE "GroupSetting" DROP COLUMN "promptLanguage"');
    await db.$executeRawUnsafe('ALTER TABLE "ProjectSetting" DROP COLUMN "promptLanguage"');
    await db.$executeRawUnsafe('ALTER TABLE "Task" DROP COLUMN "privateReviewQuestion"');
    const { view } = await tasks.createReviewView({ ...mr, baseSha, startSha, reviewTaskId: "review", status: "GENERATING" });
    const ready = (await tasks.updateReviewView(view.id, { status: "READY", viewTaskId: "producer", diff }))!;
    for (const name of [
      "20261204055000_review_view_questions",
      "20261204130000_private_review_question_task",
      "20261210150000_private_question_project_prompt",
      "20261215144500_review_question_images",
      "20261226120000_prompt_language",
      "20261228120000_review_question_sharing",
    ]) {
      const migration = await readFile(new URL(`../apps/server/prisma/migrations/${name}/migration.sql`, import.meta.url), "utf8");
      for (const statement of migration.split(";").map(sql => sql.trim()).filter(Boolean)) await db.$executeRawUnsafe(statement);
    }
    expect(await tasks.getReviewView(view.id)).toMatchObject({ status: "READY", headSha: mr.headSha, diff });
    expect(await tasks.getMergeRequestLifecycle(mr.projectId, mr.mergeRequestIid)).toMatchObject({ status: "OPEN", headSha: mr.headSha });
    const selected = reviewViewAskSelection(ready, {
      fileId: "f1", baseSha, headSha: mr.headSha, anchor: { hunkId: "f1.h1", side: "old", line: 1 },
    });
    if (!selected.ok) throw new Error("fixture selection not found");
    const scope = { viewId: view.id, projectId: mr.projectId, gitlabUserId: 31 };
    const peer = { ...scope, gitlabUserId: 32 };
    const deadline = new Date(Date.now() + 60_000);
    const requestId = randomUUID();
    const [accepted, retried] = await Promise.all([
      questions.create(scope, requestId, selected.selection, "Why this line?", deadline),
      questions.create(scope, requestId, selected.selection, "Why this line?", deadline),
    ]);
    expect(accepted).toBeDefined();
    expect(retried).toEqual(accepted);
    const { id } = accepted!;
    await expect(questions.create(scope, requestId, selected.selection, "Changed question", deadline)).rejects.toThrow("already bound");
    await expect(questions.create(scope, requestId, {
      ...selected.selection, anchor: { ...selected.selection.anchor, side: "new" },
    }, "Why this line?", deadline)).rejects.toThrow("already bound");
    expect(await questions.listForOwner(peer)).toEqual([]);
    expect(await questions.listForOwner({ ...scope, projectId: 8 })).toEqual([]);
    expect(await questions.claim(peer, id, "another-user", deadline)).toBeUndefined();
    const claims = await Promise.all([questions.claim(scope, id, "first", deadline), questions.claim(scope, id, "second", deadline)]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    const runOwner = claims[0] ? "first" : "second";
    expect(await questions.settle(scope, id, "stale-owner", { answer: "invalid" })).toBe(false);
    expect(await questions.settle(scope, id, runOwner, { answer: "Because…" })).toBe(true);
    const secondDb = await freshPrismaClient({ truncate: false });
    const reopened = postgresReviewViewQuestions({ $queryRaw: secondDb.$queryRaw.bind(secondDb), $executeRaw: secondDb.$executeRaw!.bind(secondDb) });
    expect(await reopened.listForOwner(scope)).toMatchObject([{ id, status: "COMPLETED", answer: "Because…" }]);
    expect(await reopened.listForOwner(peer)).toEqual([]);

    const cancellationId = (await questions.create(scope, randomUUID(), selected.selection, "Another question", deadline))!.id;
    expect(await questions.claim(scope, cancellationId, runOwner, deadline)).toBeDefined();
    expect(await questions.cancel(scope, cancellationId)).toBe(true);
    expect(await questions.settle(scope, cancellationId, runOwner, { answer: "late answer" })).toBe(false);
    await db.$executeRawUnsafe('UPDATE "ReviewViewQuestion" SET "createdAt" = $1 WHERE "viewId" = $2', new Date(), view.id);
    const [firstId, nextId] = [id, cancellationId].sort();
    expect(await reopened.listForOwner(scope, { before: firstId })).toMatchObject([{ id: nextId }]);
    expect(await reopened.listForOwner(scope, { id: nextId })).toMatchObject([{ id: nextId }]);
    expect(await reopened.listForOwner(peer, { before: firstId })).toEqual([]);
    expect(await reopened.listForOwner(scope, { before: randomUUID() })).toEqual([]);
    const expiredId = (await questions.create(scope, randomUUID(), selected.selection, "Expired question", deadline))!.id;
    expect(await questions.claim(scope, expiredId, "expired-run", deadline)).toBeDefined();
    await db.$executeRawUnsafe(`UPDATE "ReviewViewQuestion" SET "claimUntil" = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') - INTERVAL '1 second' WHERE id = $1`, expiredId);
    expect(await questions.claim(scope, expiredId, "retry-run", deadline)).toBeUndefined();
    expect(await questions.settle(scope, expiredId, "expired-run", { answer: "late answer" })).toBe(false);
    await questions.retention.sweep(new Date(), { log() {} });
    expect(await questions.listForOwner(scope)).toEqual(expect.arrayContaining([expect.objectContaining({ id: expiredId, status: "FAILED" })]));
    expect(await questions.claim(scope, expiredId, "retry-run", deadline)).toBeUndefined();
    await tasks.upsertMergeRequestLifecycle({ ...mr, headSha: "d".repeat(40), status: "OPEN", containerId: "", workspacePath: "" });
    expect(await reopened.listForOwner(scope)).toEqual([]);
    expect(await reopened.create(scope, randomUUID(), selected.selection, "Stale question", deadline)).toBeUndefined();
    const history = { liveHeadForHistory: "d".repeat(40) };
    expect(await reopened.listForOwner(scope, { ...history, id })).toMatchObject([{ id, answer: "Because…" }]);
    await tasks.supersedeReviewViews({ ...mr, currentHeadSha: history.liveHeadForHistory, supersededAt: new Date().toISOString() });
    expect(await reopened.listForOwner(scope, { ...history, id })).toMatchObject([{ id, answer: "Because…" }]);
    expect(await reopened.listForOwner(peer, history)).toEqual([]);
    expect(await reopened.listForOwner(scope, { liveHeadForHistory: "e".repeat(40) })).toEqual([]);
    expect(await reopened.listForOwner(scope)).toEqual([]);
    await db.$executeRawUnsafe(`UPDATE "ReviewViewQuestion" SET "expiresAt" = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') - INTERVAL '1 second' WHERE id = $1`, id);
    expect(await reopened.listForOwner(scope, { ...history, id })).toEqual([]);
  });
  it("binds one hidden Docker task atomically and isolates owner, expiry and usage", async () => {
    const db = await freshPrismaClient();
    const tasks = new PrismaTaskStore(db);
    const productionInputs = {
      db: db as unknown as Parameters<typeof composePrivateReviewQuestions>[0]["db"],
      userAuth: { enabled: true, authenticateUserId: async () => ({
        id: 31, username: "owner", scopes: ["read_api"], accessToken: "synthetic-oauth",
        accessTokenExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      }) },
      gitlab: {
        asUser: () => { throw new Error("Owner without project access cannot read the diff"); },
        projectAccess: async () => 10,
      },
    };
    expect((await composePrivateReviewQuestions(productionInputs)).worker).toBeUndefined();
    expect((await composePrivateReviewQuestions({
      ...productionInputs, userAuth: { ...productionInputs.userAuth, enabled: false },
    })).worker).toBeUndefined();
    const { questions } = await composePrivateReviewQuestions(productionInputs);
    const privateTasks = postgresPrivateQuestionTasks(db as unknown as Parameters<typeof postgresPrivateQuestionTasks>[0]);
    const project = { id: 7, pathWithNamespace: "sample/review" };
    const mergeRequest = { iid: 3, sourceBranch: "feature", targetBranch: "main",
      sourceProject: { id: 8, pathWithNamespace: "sample/fork", webUrl: "https://example.test/sample/fork", defaultBranch: "trunk" },
    };
    const headSha = "a".repeat(40);
    const baseSha = "b".repeat(40);
    const startSha = "c".repeat(40);
    const mr = { projectId: project.id, mergeRequestIid: mergeRequest.iid, generation: 1, headSha };
    await tasks.upsertMergeRequestLifecycle({ ...mr, status: "OPEN", containerId: "", workspacePath: "" });
    const producer = await tasks.createTask({ trigger: "MR_REVIEW_VIEW", agent: "codex", project, mergeRequest,
      generation: mr.generation, headSha, payload: {} });
    const { view } = await tasks.createReviewView({ ...mr, baseSha, startSha, reviewTaskId: producer.id, status: "GENERATING" });
    await tasks.updateReviewView(view.id, { status: "READY", viewTaskId: producer.id });
    const selection = { viewId: view.id, viewTaskId: producer.id, projectId: project.id, generation: mr.generation,
      iid: mergeRequest.iid, fileId: "file",
      anchor: { hunkId: "hunk", side: "old" as const, line: 1 },
      position: { oldPath: "a.ts", newPath: "a.ts", oldLine: 1, baseSha, startSha, headSha },
    };
    const scope = { viewId: view.id, projectId: project.id, gitlabUserId: 31 };
    const requestId = randomUUID();
    const expiresAt = new Date(Date.now() + 60_000);
    const launch = { credentialId: "fixture-id", model: "fixture-model" };
    const createPrivate = (id: string, text: string) =>
      privateTasks.createDocker(scope, id, selection, text, expiresAt, { project, mergeRequest }, launch);
    const create = () => createPrivate(requestId, "Owner-only question");
    const [first, retry] = await Promise.all([create(), create()]);
    expect(first).toBeDefined();
    expect(retry).toEqual(first);
    expect(await create()).toEqual(first);
    const taskId = first!.taskId;
    expect(await tasks.getTask(taskId)).toMatchObject({ privateReviewQuestion: true, payload: { runnerRoute: "docker" }, mergeRequest });
    expect(JSON.stringify(await tasks.getTask(taskId))).not.toContain("Owner-only question");
    expect((await tasks.listTaskPage({ limit: 50 })).tasks.map(task => task.id)).not.toContain(taskId);
    expect(await tasks.listTaskGroupTasks(`task:${taskId}`)).toEqual([]);

    expect((await tasks.listActiveMergeRequestTasks(project.id, mergeRequest.iid)).map(task => task.id)).not.toContain(taskId);
    expect((await tasks.listActiveMergeRequestTasks(project.id, mergeRequest.iid, { includePrivate: true })).map(task => task.id)).toContain(taskId);

    expect(await questions.listForOwner({ ...scope, gitlabUserId: 32 })).toEqual([]);
    const exhausted = (await createPrivate(randomUUID(), "Retry budget exhausted"))!;
    await db.$executeRawUnsafe(`UPDATE "Task" SET status = 'FAILED' WHERE id = $1`, exhausted.taskId);
    expect(await questions.listForOwner(scope)).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: exhausted.questionId, status: "FAILED", answer: null }),
    ]));
    const expiring = (await createPrivate(randomUUID(), "Pending at expiry"))!;
    const orphaned = (await createPrivate(randomUUID(), "Detached at expiry"))!;
    const running = (await createPrivate(randomUUID(), "Running at expiry"))!;
    const live = (await createPrivate(randomUUID(), "Still within budget"))!;
    await db.$executeRawUnsafe('UPDATE "ReviewViewQuestion" SET "expiresAt" = $1 WHERE id IN ($2, $3)',
      new Date(Date.now() - 1_000), expiring.questionId, running.questionId);
    await db.$executeRawUnsafe(`UPDATE "Task" SET status = 'RUNNING', "startedAt" = $2 WHERE id = $1`,
      running.taskId, new Date());
    await db.$executeRawUnsafe('DELETE FROM "ReviewViewQuestion" WHERE id = $1', orphaned.questionId);
    expect(await questions.retention.sweep(new Date(), { log() {} })).toEqual({ removed: 1 });
    expect(await tasks.getTask(expiring.taskId)).toMatchObject({ status: "CANCELLED", privateReviewQuestion: true });
    expect(await tasks.getTask(orphaned.taskId)).toMatchObject({ status: "CANCELLED", privateReviewQuestion: true });
    expect(await tasks.getTask(running.taskId)).toMatchObject({ status: "RUNNING" });
    expect(await tasks.getTask(live.taskId)).toMatchObject({ status: "PENDING" });
    // A full project blocks both the cheap precheck and the post-authorization claim.
    // Move the check time into the past to exercise retries without a wall-clock sleep.
    await tasks.createCredential({ id: launch.credentialId, agent: "codex", method: "apikey",
      label: "private fixture", ownerGitlabUserId: scope.gitlabUserId, ownerUsername: "owner" });
    const capacity = { limit: 1, attempts: 1, excludedTriggers: [], retryAt: new Date(Date.now() - 2_000).toISOString() };
    const admission = (await privateTasks.readPendingDockerAdmission(live.taskId))!;
    expect(await privateTasks.claimPendingDockerAdmission(admission, "waiting", expiresAt, undefined, capacity)).toBe("deferred");
    expect(await privateTasks.deferDockerIfFull(live.taskId, capacity)).toBe(true);
    await privateTasks.failUnusableDockerAdmission(live.taskId, admission);
    const recheck = (await tasks.getTask(live.taskId))!;
    expect(recheck.status).toBe("PENDING");
    expect(Date.parse(recheck.processAfter!)).toBeGreaterThan(Date.now());
    expect(recheck.payload).not.toHaveProperty("projectCapacityWait");
    expect(await privateTasks.deferDockerIfFull(live.taskId, capacity)).toBe(false);
    await db.task.update({ where: { id: live.taskId }, data: { processAfter: new Date(0) } });
    expect(await privateTasks.deferDockerIfFull(live.taskId, capacity)).toBe(true);
    expect(await privateTasks.deferDockerIfFull(live.taskId, capacity)).toBe(true);
    await privateTasks.failUnusableDockerAdmission(live.taskId, admission);
    expect((await tasks.getTask(live.taskId))?.status).toBe("FAILED");
    expect(await db.$queryRawUnsafe('SELECT id FROM "ReviewViewQuestion" WHERE id IN ($1, $2)',
      expiring.questionId, running.questionId)).toEqual([{ id: running.questionId }]);
    await db.$executeRawUnsafe('DELETE FROM "Task" WHERE id = $1', producer.id);
    expect(await privateTasks.createDocker(scope, randomUUID(), selection, "No trusted route", expiresAt,
      { project: { ...project, id: 999 }, mergeRequest }, launch)).toBeUndefined();
    const pending = await createPrivate(randomUUID(), "Authorized retained view");
    expect(pending).toBeDefined();
    expect(await tasks.getTask(pending!.taskId)).toMatchObject({ privateReviewQuestion: true, mergeRequest });
    expect(await cancelTaskIfActive(pending!.taskId, tasks)).toBe(true);
    expect(await questions.listForOwner(scope)).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: pending!.questionId, status: "CANCELLED", answer: null }),
    ]));

    const ordinary = await tasks.createTask({ trigger: "MR_REVIEW_VIEW", agent: "codex", project, mergeRequest,
      generation: mr.generation, headSha: "d".repeat(40), payload: {} });
    const usage = (threadId: string) => JSON.stringify({ type: "turn.completed", thread_id: threadId,
      usage: { input_tokens: 40, output_tokens: 10, total_tokens: 50 },
    }) + "\n";
    const events = () => tasks.listTokenUsageEvents("2000-01-01T00:00:00.000Z", "2100-01-01T00:00:00.000Z");
    await tasks.addLog(taskId, "stdout", usage("unexpected-private-output"));
    expect(await events()).toEqual([]);
    await db.agentLog.create({ data: { taskId: pending!.taskId, stream: "stdout", message: usage("private-backfill") } });
    await db.agentLog.create({ data: { taskId: ordinary.id, stream: "stdout", message: usage("ordinary-backfill") } });
    expect(await tasks.backfillTokenUsage()).toBe(1);
    await db.$executeRawUnsafe('DELETE FROM "Task" WHERE id IN ($1, $2, $3)', taskId, pending!.taskId, ordinary.id);
    expect(await tasks.getTask(ordinary.id)).toBeUndefined();
    expect(await events()).toMatchObject([{ taskId: ordinary.id, totalTokens: 50 }]);
  });

  it.skipIf(!process.env.WEBTTY_TEST_CHROMIUM || !process.env.CODEX_CONTROLLED_BRIDGE_TEST_EXECUTABLE)(
    "drives browser image and live steering through the signed private Actor", async () => {
      const db = await freshPrismaClient();
      const { exercisePrivateQuestion } = await import("./helpers/private-question-assembly.ts");
      await exercisePrivateQuestion(db as unknown as Parameters<typeof composePrivateReviewQuestions>[0]["db"],
        new PrismaTaskStore(db), new PrismaActorRunStore(db), "browser");
    }, 50_000);

  it.each(["oauth", "steer", "apikey", "revoked", "disabled", "docker-apikey", "docker-oauth",
    "docker-language", "substrate-language"] as const)("runs the assembled private %s question through the pinned worker", async mode => {
    const db = await freshPrismaClient();
    const { exercisePrivateQuestion } = await import("./helpers/private-question-assembly.ts");
    await exercisePrivateQuestion(db as unknown as Parameters<typeof composePrivateReviewQuestions>[0]["db"],
      new PrismaTaskStore(db), new PrismaActorRunStore(db), mode);
  }, 20_000);

  it.each([
    ["oauth", 401, "model_auth"],
    ["apikey", 429, "model_limit"],
  ] as const)("returns a specific reason after a signed Substrate %s model HTTP %i failure", async (mode, status, reason) => {
    const db = await freshPrismaClient();
    const { exercisePrivateQuestion } = await import("./helpers/private-question-assembly.ts");
    await exercisePrivateQuestion(db as unknown as Parameters<typeof composePrivateReviewQuestions>[0]["db"],
      new PrismaTaskStore(db), new PrismaActorRunStore(db), mode, { status, reason });
  }, 20_000);

  it.each(["oauth", "apikey", "steering", "cancel-steer", "model_http", "timeout"] as const)("fences private Substrate %s requests to the viewer, run and one model call", async mode => {
    const controls = mode === "steering" || mode === "cancel-steer";
    const method = mode === "apikey" || mode === "timeout" ? "apikey" : "oauth";
    const db = await freshPrismaClient();
    const store = new PrismaTaskStore(db);
    const privateTasks = postgresPrivateQuestionTasks(db as unknown as Parameters<typeof postgresPrivateQuestionTasks>[0]);
    const questions = postgresReviewViewQuestions({ $queryRaw: db.$queryRaw.bind(db), $executeRaw: db.$executeRaw!.bind(db) });
    const project = { id: 7, pathWithNamespace: "sample/review" };
    const mergeRequest = { iid: 3, sourceBranch: "feature", targetBranch: "main" };
    const headSha = "a".repeat(40), baseSha = "b".repeat(40), startSha = "c".repeat(40);
    const mr = { projectId: project.id, mergeRequestIid: mergeRequest.iid, generation: 1, headSha };
    await store.upsertMergeRequestLifecycle({ ...mr, status: "OPEN", containerId: "", workspacePath: "" });
    const producer = await store.createTask({ trigger: "MR_REVIEW_VIEW", agent: "codex", project, mergeRequest,
      generation: mr.generation, headSha, payload: { runnerSubstrateReview: true } });
    await store.updateTask(producer.id, { status: "COMPLETED" });
    const { view } = await store.createReviewView({ ...mr, baseSha, startSha, reviewTaskId: producer.id, status: "GENERATING" });
    await store.updateReviewView(view.id, { status: "READY", viewTaskId: producer.id });
    const selection = { viewId: view.id, viewTaskId: producer.id, projectId: project.id, generation: mr.generation,
      iid: mergeRequest.iid, fileId: "renamed-file", anchor: { hunkId: "hunk", side: "old" as const, line: 12 },
      position: { oldPath: "old.ts", newPath: "new.ts", oldLine: 12, baseSha, startSha, headSha } };
    const viewer = { viewId: view.id, projectId: project.id, gitlabUserId: 31 };
    const expiresAt = new Date(Date.now() + 60_000);
    const question = "Private synthetic question";
    const imageKey = Buffer.alloc(32, 2);
    const native = postgresSubstrateQuestions(db as Parameters<typeof postgresSubstrateQuestions>[0], project, imageKey);
    const credential = await store.createCredential({ agent: "codex", method, label: "owner",
      ownerGitlabUserId: viewer.gitlabUserId, ownerUsername: "viewer" });
    const launch = { credentialId: credential.id, model: method === "oauth" ? "gpt-6.2-sol" : "fixture",
      ...(method === "oauth" ? { oauth: true as const } : {}) };
    const route = { project, mergeRequest };
    const requestId = randomUUID();
    await store.updateProjectSettings(project.id, { projectPrompt: "Original guidance" }, viewer.gitlabUserId);
    const submit = (id = requestId, promptLanguage: "en" | "zh-CN" = "en") =>
      native.create(viewer, id, selection, question, expiresAt, route, { ...launch, promptLanguage });
    const peer = { ...viewer, gitlabUserId: 32 };
    expect(await native.create(peer, requestId, selection, question, expiresAt, route, launch)).toBeUndefined();
    expect(await native.create(viewer, requestId, selection, question, expiresAt,
      { ...route, project: { ...project, pathWithNamespace: "wrong" } }, launch)).toBeUndefined();
    await store.updateTask(producer.id, { status: "RUNNING" });
    expect(await submit()).toBeUndefined();
    await store.updateTask(producer.id, { status: "COMPLETED" });
    const [first, retry] = await Promise.all([submit(), submit()]);
    if (!first) throw new Error("Private creation failed");
    expect(retry).toEqual(first);
    expect(await submit(requestId, "zh-CN")).toEqual(first);
    await expect(privateTasks.createDocker(viewer, requestId, selection, question, expiresAt, route, launch)).rejects.toThrow("already bound");
    await expect(native.create(viewer, requestId, selection, "other", expiresAt, route, launch)).rejects.toThrow("already bound");
    const { taskId } = first;
    expect(await privateTasks.readPendingDockerAdmission(taskId)).toBeUndefined();
    expect(await native.rejectStale(taskId)).toBe(false);
    const task = await store.getTask(taskId);
    expect(task).toMatchObject({ privateReviewQuestion: true, trigger: "SESSION_ASK", payload: { runnerSubstratePrivateQuestion: true } });
    expect(JSON.stringify(task)).not.toContain(question);
    expect((await store.listTaskPage({ limit: 50 })).tasks.map(row => row.id)).not.toContain(taskId);
    expect(await store.listTaskGroupTasks(`task:${taskId}`)).toEqual([]);

    const actor = { atespace: "ci", name: "question", uid: randomUUID() };
    const runId = randomUUID();
    const claims = await Promise.all(["one", "two"].map(owner => native.claim(taskId, owner, expiresAt, runId)));
    expect(claims.filter(Boolean)).toHaveLength(1);
    const owner = claims[0] ? "one" : "two";
    expect(await native.read(actor)).toBeUndefined();
    expect(await native.live(taskId, owner, runId, headSha)).toBe(true);
    expect(await native.live(taskId, "other", runId, headSha)).toBe(false);
    expect(await native.live(taskId, owner, "bad", headSha)).toBe(false);
    expect(await native.live(taskId, owner, runId, baseSha)).toBe(false);
    const runs = new PrismaActorRunStore(db);
    await runs.reserve({ actor, runId, taskId, targetSha: headSha, planHash: "test", templateVersion: "test",
      actorTemplate: { atespace: "ci", name: "question-template" } });
    await runs.compareAndSet(runId, 0, { state: "running", actorUid: actor.uid });
    await store.updateProjectSettings(project.id, { projectPrompt: "Updated guidance" }, viewer.gitlabUserId);
    expect(await native.read({ ...actor, uid: randomUUID() })).toBeUndefined();
    expect(await native.read(actor, "other-run")).toBeUndefined();
    expect(await new SubstrateReviewReceipts(db).modelBinding(actor, project)).toBeUndefined();
    const input = (await native.read(actor))!;
    expect(input).toMatchObject({ question, selection, projectPromptSnapshot: "Original guidance", promptLanguageSnapshot: "en", taskId, runOwner: owner,
      method, credentialId: credential.id, consumed: false, staged: false, publicKey: null, deadline: expiresAt.toISOString() });
    expect(buildPrivateReviewQuestionPrompt(input, "{}")).toContain("in English");
    const key = generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" }).x!;
    const digest = "f".repeat(64);
    const protocol = controls ? "steer-v1" : undefined;
    const scope = { ...viewer, questionId: first.questionId, credentialId: credential.id };
    const direction = "Only explain the concurrency issue";
    const id = randomUUID();
    expect(await native.bind(input, key, digest, protocol)).toBe(true);
    const bound = (await native.read(actor, runId))!;
    expect(await native.bind(bound, key, digest, protocol)).toBe(true);
    expect(await native.bind(bound, key, digest, controls ? undefined : "steer-v1")).toBe(false);
    expect(await native.enqueueDirection(bound, scope, id, direction)).toBe(false);
    expect(await native.bind(bound, key, "e".repeat(64))).toBe(false);
    expect(await native.consume({ ...bound, runOwner: "wrong" })).toBe(false);
    const result = { status: "completed" as const, answer: "only this viewer" };
    expect(await native.stage(bound, result)).toBe(false);
    expect((await Promise.all([native.consume(bound), native.consume(bound)])).filter(Boolean)).toHaveLength(1);
    expect(await native.settle(taskId, owner)).toBeUndefined();
    const used = (await native.read(actor, runId))!;
    if (mode === "model_http" || mode === "timeout") {
      expect(await native.recordModelFailure({ ...bound, runOwner: "other" }, mode)).toBe(false);
      expect(await native.recordModelFailure(bound, mode)).toBe(true);
      expect(await native.settle(taskId, owner)).toBeUndefined();
      expect(await native.stage(used, { status: "failed" })).toBe(true);
      expect(await native.recordModelFailure(bound, "timeout")).toBe(false);
      expect(await native.settle(taskId, owner)).toBe("FAILED");
      expect((await store.getTask(taskId))?.errorMessage).toBe(`private_question_${mode}`);
      expect(await questions.listForOwner(peer)).toEqual([]);
      return;
    }
    if (controls) {
      for (const wrong of [{ gitlabUserId: peer.gitlabUserId }, { projectId: 90 }, { viewId: randomUUID() },
        { questionId: randomUUID() }, { credentialId: randomUUID() }]) {
        expect(await native.enqueueDirection(used, { ...scope, ...wrong }, id, direction)).toBe(false);
      }
      for (const text of [" ", "x".repeat(4001), "\u0000"]) {
        expect(await native.enqueueDirection(used, scope, id, text)).toBe(false);
      }
      const target = { method, model: launch.model } as const;
      for (const wrong of [{ gitlabUserId: 32 }, { viewId: randomUUID() }, { questionId: randomUUID() },
        { credentialId: randomUUID() }, { projectId: 9 }]) {
        expect(await native.direct({ ...scope, ...wrong }, target, id, direction)).toBe(false);
      }
      expect(await native.direct(scope, { ...target, model: "changed" }, id, direction)).toBe(false);
      expect(await native.direct(scope, { ...target, method: "apikey" }, id, direction)).toBe(false);
      const send = () => native.direct(scope, target, id, direction);
      expect((await Promise.all([send(), send()])).filter(Boolean)).toHaveLength(1);
      const ticket = (await native.directionTicket(used, 1))!;
      expect(ticket).toBeTruthy();
      expect(await native.directionTicket(used, 2)).toBeUndefined();
      expect(await native.takeDirection(used, 1, randomUUID())).toBeUndefined();
      expect(await native.takeDirection(used, 2, ticket)).toBeUndefined();
      expect(await native.stage(used, result)).toBe(false);
      expect(await native.confirmDirection(used, 1, ticket)).toBe(false);
      expect(JSON.stringify(await store.getTask(taskId))).not.toContain(direction);
      expect(JSON.stringify(await questions.listForOwner(viewer))).not.toContain(direction);
      expect(await native.takeDirection({ ...used, actor: { ...actor, uid: randomUUID() } }, 1, ticket)).toBeUndefined();
      expect(await native.takeDirection({ ...used, runId: randomUUID() }, 1, ticket)).toBeUndefined();
      if (mode === "cancel-steer") {
        const stop = privateQuestionCancellation(db as Parameters<typeof privateQuestionCancellation>[0]);
        expect(await stop(viewer, first.questionId)).toBe(true);
        expect(await native.takeDirection(used, 1, ticket)).toBeUndefined();
        expect(await send()).toBe(false);
        expect(await native.stage(used, result, 1)).toBe(false);
        return;
      }
      const deliveries = await Promise.all([native.takeDirection(used, 1, ticket), native.takeDirection(used, 1, ticket)]);
      expect(deliveries.filter(Boolean)).toEqual([{ runId, actorUid: actor.uid, inputSha256: digest,
        kind: "steer", sequence: 1, text: direction }]);
      expect(await native.stage(used, result, 1)).toBe(false);
      expect(await native.confirmDirection(used, 2, ticket)).toBe(false);
      expect(await native.consumeDirection(used, 1, ticket)).toBeUndefined();
      expect(await native.confirmDirection(used, 1, ticket)).toBe(true);
      expect(await native.confirmDirection(used, 1, ticket)).toBe(false);
      expect(await native.stage(used, result, 1)).toBe(false);
      expect(await native.consumeDirection(used, 1, randomUUID())).toBeUndefined();
      expect(await native.consumeDirection(used, 2, ticket)).toBeUndefined();
      const model = () => native.consumeDirection(used, 1, ticket);
      expect((await Promise.all([model(), model()])).filter(Boolean)).toEqual([[direction]]);
      expect(await send()).toBe(false);
      const expected = [direction];
      for (let sequence = 2; sequence <= 4; sequence++) {
        expected.push("clarification " + sequence);
        expect(await native.enqueueDirection(used, scope, randomUUID(), expected[sequence - 1]!)).toBe(true);
        const next = (await native.directionTicket(used, sequence))!;
        expect(await native.takeDirection(used, sequence, ticket)).toBeUndefined();
        expect(await native.takeDirection(used, sequence, next)).toMatchObject({ sequence });
        expect(await native.directionTicket(used, sequence)).toBeUndefined();
        expect(await native.confirmDirection(used, sequence, ticket)).toBe(false);
        expect(await native.confirmDirection(used, sequence, next)).toBe(true);
        expect(await native.consumeDirection(used, sequence, next)).toEqual(expected);
        expect(await native.consumeDirection(used, sequence, next)).toBeUndefined();
      }
      expect(await native.enqueueDirection(used, scope, randomUUID(), direction)).toBe(false);
      expect(await native.stage(used, result)).toBe(false);
      expect(await native.stage(used, result, 3)).toBe(false);
      expect(await native.stage(used, result, 4)).toBe(true);
      expect(await native.settle(taskId, owner)).toBe("COMPLETED");
      expect(await questions.listForOwner(peer)).toEqual([]);
      expect(await questions.listForOwner(viewer)).toMatchObject([{ status: "COMPLETED", answer: result.answer }]);
      return;
    }
    expect(await native.enqueueDirection(used, scope, id, direction)).toBe(false);
    expect(await native.direct(scope, { method, model: launch.model }, id, direction)).toBe(false);
    expect(await native.stage(used, { ...result, answer: "x".repeat(24001) })).toBe(false);
    expect(await native.stage(used, result)).toBe(true);
    expect(await native.stage(used, result)).toBe(true);
    expect(await native.stage(used, { status: "failed" })).toBe(false);
    expect(await native.stage(used, { ...result, answer: "overwrite" })).toBe(false);
    expect((await questions.listForOwner(viewer))[0]?.answer).toBeNull();
    expect(await native.settle(taskId, "wrong")).toBeUndefined();
    expect(await native.expire(taskId, owner)).toBeUndefined();
    if (method === "oauth") {
      expect(await native.settle(taskId, owner)).toBe("COMPLETED");
    } else {
      await db.$executeRawUnsafe('UPDATE "Task" SET "runClaimUntil" = LOCALTIMESTAMP - interval \'1 minute\' WHERE id = $1', taskId);
      expect(await native.read(actor)).toBeUndefined();
      expect(await native.expire(taskId, owner)).toBe("COMPLETED");
    }
    expect(await submit()).toEqual(first);
    expect(await native.read(actor)).toBeUndefined();
    expect(await questions.listForOwner(peer)).toEqual([]);
    expect(await questions.listForOwner(viewer)).toMatchObject([{ status: "COMPLETED", answer: result.answer }]);
    expect(JSON.stringify(await store.getTask(taskId))).not.toContain(result.answer);
    const cancel = privateQuestionCancellation(db as Parameters<typeof privateQuestionCancellation>[0]);
    expect(await cancel(viewer, first.questionId)).toBe(false);
    const submitFollowUp = (replyToQuestionId: string, model = launch.model) => native.create(viewer, randomUUID(),
      { ...selection, replyToQuestionId }, "Explain that part", expiresAt, route, { ...launch, model });
    expect(await submitFollowUp(randomUUID())).toBeUndefined();
    expect(await submitFollowUp(first.questionId, "changed-model")).toBeUndefined();
    const active = (await submitFollowUp(first.questionId))!;
    expect(await submitFollowUp(active.questionId)).toBeUndefined();
    const activeRun = randomUUID();
    const capacity = { limit: 1, excludedTriggers: [], attempts: 1, retryAt: expiresAt.toISOString() };
    expect(await native.claim(active.taskId, "active-owner", expiresAt, activeRun, capacity)).toBe(true);
    await runs.reserve({ actor: { atespace: "ci", name: "active-question" }, runId: activeRun, taskId: active.taskId,
      targetSha: headSha, planHash: "test", templateVersion: "test", actorTemplate: { atespace: "ci", name: "question-template" } });
    await runs.compareAndSet(activeRun, 0, { state: "running", actorUid: randomUUID() });
    expect(await cancel(peer, active.questionId)).toBe(false);
    expect(await native.live(active.taskId, "active-owner", activeRun, headSha)).toBe(true);
    expect(await cancel(viewer, active.questionId)).toBe(true);
    expect(await native.live(active.taskId, "active-owner", activeRun, headSha)).toBe(false);
    expect(await native.settle(active.taskId, "active-owner")).toBeUndefined();
    const cancelledQuestion = (await store.getTask(active.taskId))!;
    expect(cancelledQuestion.status).toBe("CANCELLED");
    expect(await cancelledProjectSlot(store, cancelledQuestion)).toBeUndefined();
    expect(await questions.listForOwner(viewer)).toContainEqual(expect.objectContaining({
      id: active.questionId, canFollowUp: true, status: "CANCELLED", answer: null,
      selection: expect.objectContaining({ replyToQuestionId: first.questionId }),
    }));
    const guided = (await submitFollowUp(active.questionId))!;
    expect(await native.claim(guided.taskId, "blocked", expiresAt, randomUUID(), capacity)).toBe("deferred");
    await runs.compareAndSet(activeRun, 1, { state: "released" });
    expect(await cancel(viewer, guided.questionId)).toBe(true);
    expect(await native.claim(guided.taskId, "late", expiresAt, randomUUID())).toBe(false);
    {
      const imageKey = Buffer.alloc(32, 9);
      const withImage = postgresSubstrateQuestions(db as Parameters<typeof postgresSubstrateQuestions>[0], project, imageKey);
      const images = parseReviewQuestionImages([{ mimeType: "image/png", data: "iVBORw0KGgo=" }])!;
      const imageSelection = { ...selection, imageHashes: images.map(item => item.sha256) };
      const imageRequest = randomUUID();
      const attach = () => withImage.create(viewer, imageRequest, imageSelection, "Describe", expiresAt, route, launch, images);
      const attachment = (await attach())!;
      expect(await attach()).toEqual(attachment);
      expect(JSON.stringify(await store.getTask(attachment.taskId))).not.toContain(images[0]!.data);
      const storedImages = async () => (await db.$queryRawUnsafe<{ images: unknown }[]>(
        'SELECT images FROM "ReviewViewQuestion" WHERE id = $1', attachment.questionId))[0]!.images;
      const sealed = await storedImages();
      expect(JSON.stringify(sealed)).not.toContain(images[0]!.data);
      expect(readReviewQuestionImages(sealed, imageKey, { ...viewer, questionId: attachment.questionId })).toEqual(images);
      expect(await cancel(viewer, attachment.questionId)).toBe(true);
      expect(await storedImages()).toBeNull();
      expect(await attach()).toEqual(attachment);
      expect(await storedImages()).toBeNull();
    }
    const other = (await submit(randomUUID()))!;
    expect(await native.claim(other.taskId, "other", expiresAt, randomUUID(), capacity)).toBe(true);
    expect(await native.fail(other.taskId, "wrong")).toBe(false);
    expect(await native.fail(other.taskId, "other")).toBe(true);
    expect((await store.getTask(other.taskId))?.status).toBe("FAILED");
    const images = parseReviewQuestionImages([{ mimeType: "image/jpeg", data: "/9j/" }])!;
    const selectionWithParent = { ...selection, replyToQuestionId: first.questionId };
    const follow = (await native.create(viewer, randomUUID(), selectionWithParent, "And why?", expiresAt, route, launch))!;
    const followRun = randomUUID();
    const followActor = { ...actor, name: "follow", uid: randomUUID() };
    expect(await native.claim(follow.taskId, "follow", expiresAt, followRun)).toBe(true);
    await runs.reserve({ actor: followActor, runId: followRun, taskId: follow.taskId, targetSha: headSha,
      planHash: "test", templateVersion: "test", actorTemplate: { atespace: "ci", name: "question-template" } });
    await runs.compareAndSet(followRun, 0, { state: "running", actorUid: followActor.uid });
    await db.$executeRawUnsafe(`UPDATE "ReviewViewQuestion" SET selection = selection || $1::jsonb WHERE id = $2`,
      JSON.stringify({ imageHashes: images.map(image => image.sha256) }), follow.questionId);
    expect(await native.read(followActor)).toBeUndefined();
    const encrypted = sealReviewQuestionImages(images, imageKey, { ...viewer, questionId: follow.questionId });
    await db.$executeRawUnsafe(`UPDATE "ReviewViewQuestion" SET images = $1::jsonb WHERE id = $2`,
      JSON.stringify(encrypted), follow.questionId);
    const followInput = (await native.read(followActor))!;
    expect(followInput.images).toEqual(images);
    expect(followInput.history).toBe(JSON.stringify([{ question, answer: result.answer }]));
    expect(buildPrivateReviewQuestionPrompt(followInput, "{}")).toContain(result.answer);
    expect(JSON.stringify(await store.getTask(follow.taskId))).not.toContain(result.answer);
    await db.$executeRawUnsafe('UPDATE "ReviewViewQuestion" SET "gitlabUserId" = $1 WHERE id = $2', peer.gitlabUserId, first.questionId);
    expect(await native.read(followActor)).toBeUndefined();
    expect(await native.bind(followInput, key, digest)).toBe(false);
    await db.$executeRawUnsafe('UPDATE "ReviewViewQuestion" SET "gitlabUserId" = $1, "startSha" = $2 WHERE id = $3',
      viewer.gitlabUserId, headSha, first.questionId);
    expect(await native.read(followActor)).toBeUndefined();
    await db.$executeRawUnsafe('UPDATE "ReviewViewQuestion" SET "startSha" = $1 WHERE id = $2', startSha, first.questionId);
    await db.$executeRawUnsafe(`UPDATE "Task" SET status = 'CANCELLED' WHERE id = $1`, taskId);
    await db.$executeRawUnsafe('UPDATE "ReviewViewQuestion" SET status = $1, answer = NULL WHERE id = $2', "CANCELLED", first.questionId);
    expect((await native.read(followActor))?.history).toBe(JSON.stringify([{ question, answer: null }]));
    await db.$executeRawUnsafe('UPDATE "ReviewViewQuestion" SET "expiresAt" = CURRENT_TIMESTAMP WHERE id = $1', first.questionId);
    expect(await native.read(followActor)).toBeUndefined();
    expect(await native.fail(follow.taskId, "follow")).toBe(true);
    expect(await db.$executeRawUnsafe(`UPDATE "ReviewViewQuestion" SET images = NULL WHERE id = $1 AND images IS NOT NULL`,
      follow.questionId)).toBe(0);
    const stale = (await submit(randomUUID()))!;
    await store.upsertMergeRequestLifecycle({ ...mr, headSha: "e".repeat(40), status: "OPEN", containerId: "", workspacePath: "" });
    expect(await native.claim(stale.taskId, owner, expiresAt, randomUUID())).toBe(false);
    expect(await native.rejectStale(stale.taskId)).toBe(true);
  });

  it("binds one Docker container before dispatch and publishes only its exact owner-visible receipt", async () => {
    const db = await freshPrismaClient();
    const secondDb = await freshPrismaClient({ truncate: false });
    const store = new PrismaTaskStore(db);
    const grants = postgresDockerPrivateQuestionGrants(db as Parameters<typeof postgresDockerPrivateQuestionGrants>[0]);
    const firstReplica = postgresDockerPrivateQuestionReceipts(db as Parameters<typeof postgresDockerPrivateQuestionReceipts>[0]);
    const secondReplica = postgresDockerPrivateQuestionReceipts(secondDb as Parameters<typeof postgresDockerPrivateQuestionReceipts>[0]);
    const privateTasks = postgresPrivateQuestionTasks(db as unknown as Parameters<typeof postgresPrivateQuestionTasks>[0]);
    const questions = postgresReviewViewQuestions({ $queryRaw: db.$queryRaw.bind(db), $executeRaw: db.$executeRaw!.bind(db) });
    const project = { id: 7, pathWithNamespace: "sample/review" };
    const mergeRequest = { iid: 3, sourceBranch: "feature", targetBranch: "main" };
    const headSha = "a".repeat(40), baseSha = "b".repeat(40), startSha = "c".repeat(40);
    const mr = { projectId: project.id, mergeRequestIid: mergeRequest.iid, generation: 1, headSha };
    await store.upsertMergeRequestLifecycle({ ...mr, status: "OPEN", containerId: "", workspacePath: "" });
    const producer = await store.createTask({ trigger: "MR_REVIEW_VIEW", agent: "codex", project, mergeRequest,
      generation: mr.generation, headSha, payload: {} });
    const { view } = await store.createReviewView({ ...mr, baseSha, startSha, reviewTaskId: producer.id, status: "GENERATING" });
    await store.updateReviewView(view.id, { status: "READY", viewTaskId: producer.id });
    const selection = { viewId: view.id, viewTaskId: producer.id, projectId: project.id, generation: mr.generation,
      iid: mergeRequest.iid, fileId: "renamed-file", anchor: { hunkId: "hunk", side: "old" as const, line: 12 },
      position: { oldPath: "old.ts", newPath: "new.ts", oldLine: 12, baseSha, startSha, headSha } };
    const viewer = { viewId: view.id, projectId: project.id, gitlabUserId: 31 };
    const expiresAt = new Date(Date.now() + 60_000);
    const question = "Private synthetic question";
    const answer = "Private synthetic answer";
    const originalPrompt = "Original guidance for the Docker answer.";
    const changedPrompt = "New guidance for future Docker answers.";
    await store.updateProjectSettings(project.id, { projectPrompt: originalPrompt }, 31);
    const requestId = randomUUID();
    const submit = (promptLanguage: "en" | "zh-CN") => privateTasks.createDocker(viewer, requestId, selection, question, expiresAt,
      { project, mergeRequest }, { credentialId: "fixture-id", model: "fixture-model", promptLanguage });
    const created = await submit("en");
    await store.updateProjectSettings(project.id, { projectPrompt: changedPrompt }, 31);
    expect(await submit("zh-CN")).toEqual(created);
    if (!created) throw new Error("Could not create the private question fixture");
    const runOwner = "owner";
    const scope = { ...created, runOwner, gitlabUserId: viewer.gitlabUserId, selection };
    const expectedInput = { question, projectPromptSnapshot: originalPrompt, promptLanguageSnapshot: "en" as const };
    const execution = { backend: "docker" as const, taskId: created.taskId, attemptId: "attempt-one",
      inputSha256: createHash("sha256").update(buildPrivateReviewQuestionPrompt(expectedInput, "{}")).digest("hex"),
      imageId: `sha256:${"2".repeat(64)}`, containerId: "3".repeat(64) };
    const receipt = { ...execution, exitCode: 0 as const, removed: true as const };
    await db.$executeRawUnsafe(`UPDATE "Task" SET status = 'RUNNING', "runOwner" = $2, "runClaimUntil" = $3 WHERE id = $1`,
      created.taskId, runOwner, expiresAt);
    await db.$executeRawUnsafe(`UPDATE "Task" SET "payloadJson" = '{}'::jsonb WHERE id = $1`, created.taskId);
    expect(await firstReplica.claim(scope, execution)).toBe(false);
    await db.$executeRawUnsafe(`UPDATE "Task" SET "payloadJson" = '{"runnerRoute":"docker"}'::jsonb WHERE id = $1`, created.taskId);
    const frozen = await privateTasks.readClaimedDockerQuestion(scope);
    expect(frozen).toEqual(expectedInput);
    expect(await firstReplica.claim({ ...scope, gitlabUserId: 32 }, execution)).toBe(false);
    expect(await firstReplica.claim({ ...scope, selection: { ...selection, fileId: "other" } }, execution)).toBe(false);
    expect(await firstReplica.stage(scope, receipt, answer)).toBe(false);
    expect((await Promise.all([firstReplica.claim(scope, execution), secondReplica.claim(scope, execution)])).sort()).toEqual([false, true]);
    expect(await secondReplica.claim(scope, { ...execution, attemptId: "attempt-two" })).toBe(false);
    const authorizedInput = await grants.load(scope, execution);
    expect(authorizedInput).toEqual(frozen);
    expect(createHash("sha256").update(buildPrivateReviewQuestionPrompt(authorizedInput!, "{}")).digest("hex")).toBe(execution.inputSha256);
    expect(await firstReplica.settle(scope, receipt)).toBe(false);
    expect(await firstReplica.stage(scope, { ...receipt, containerId: "4".repeat(64) }, answer)).toBe(false);
    expect(await firstReplica.stage(scope, { ...receipt, inputSha256: "5".repeat(64) }, answer)).toBe(false);
    const unremoved = { ...receipt, removed: false } as unknown as typeof receipt;
    expect(await firstReplica.stage(scope, unremoved, answer)).toBe(false);
    const unsuccessful = { ...receipt, exitCode: 1 } as unknown as typeof receipt;
    expect(await firstReplica.stage(scope, unsuccessful, answer)).toBe(false);
    await db.$executeRawUnsafe(`UPDATE "Task" SET "runOwner" = 'replacement' WHERE id = $1`, created.taskId);
    expect(await firstReplica.stage({ ...scope, runOwner: "replacement" }, receipt, answer)).toBe(false);
    await db.$executeRawUnsafe(`UPDATE "Task" SET "runOwner" = $2, "runClaimUntil" = CURRENT_TIMESTAMP - INTERVAL '1 second' WHERE id = $1`, created.taskId, runOwner);
    expect(await firstReplica.stage(scope, receipt, answer)).toBe(false);
    await db.$executeRawUnsafe(`UPDATE "Task" SET "runClaimUntil" = $2 WHERE id = $1`, created.taskId, expiresAt);

    const token = "6".repeat(64);
    const issueBusinessToken = () => new PrismaTaskStore(secondDb).createProxyTaskToken({
      tokenHash: token, taskId: created.taskId, credentialId: "fixture", expiresAt: expiresAt.toISOString(),
    });
    await expect(issueBusinessToken()).rejects.toThrow("Business tokens are unavailable");
    // A preexisting row still fences publication until revoked.
    await db.$executeRawUnsafe(`INSERT INTO "ProxyTaskToken" ("tokenHash", "taskId", "credentialId", "expiresAt") VALUES ($1, $2, 'fixture', $3)`,
      token, created.taskId, expiresAt);
    expect(await firstReplica.stage(scope, receipt, answer)).toBe(false);
    await store.revokeProxyTaskTokens({ tokenHash: token });
    expect(await firstReplica.stage(scope, receipt, answer)).toBe(true);
    expect(await secondReplica.stage(scope, receipt, answer)).toBe(true);
    expect(await secondReplica.stage(scope, receipt, "Replacement")).toBe(false);
    expect(await questions.listForOwner(viewer)).toMatchObject([{ answer: null, status: "RUNNING" }]);
    await db.$executeRawUnsafe(`UPDATE "MergeRequestLifecycle" SET "headSha" = $3 WHERE "projectId" = $1 AND "mergeRequestIid" = $2`,
      project.id, mergeRequest.iid, "d".repeat(40));
    expect(await firstReplica.settle(scope, receipt)).toBe(false);
    await db.$executeRawUnsafe(`UPDATE "MergeRequestLifecycle" SET "headSha" = $3 WHERE "projectId" = $1 AND "mergeRequestIid" = $2`,
      project.id, mergeRequest.iid, headSha);
    const [settles] = await Promise.all([
      Promise.all([firstReplica.settle(scope, receipt), secondReplica.settle(scope, receipt)]),
      expect(issueBusinessToken()).rejects.toThrow("Business tokens are unavailable"),
    ]);
    expect(settles.sort()).toEqual([false, true]);
    await expect(issueBusinessToken()).rejects.toThrow("Business tokens are unavailable");
    expect((await store.getProxyTaskToken(token))?.revokedAt).toBeDefined();
    const saved = await store.getTask(created.taskId);
    expect(saved).toMatchObject({ privateReviewQuestion: true, status: "COMPLETED", payload: { runnerRoute: "docker" } });
    expect(saved?.runnerExecution).toBeUndefined();
    expect(JSON.stringify(saved)).not.toContain(question);
    expect(JSON.stringify(saved)).not.toContain(answer);
    expect(await questions.listForOwner(viewer)).toMatchObject([{ answer, status: "COMPLETED" }]);
    expect(await questions.listForOwner({ ...viewer, gitlabUserId: 32 })).toEqual([]);
    expect(JSON.stringify(await questions.listForOwner(viewer))).not.toContain(originalPrompt);
    const createDocker = (text: string) => privateTasks.createDocker(viewer, randomUUID(), selection, text, expiresAt, {
      project, mergeRequest,
    }, { credentialId: "fixture", model: "synthetic-model" });
    const stopped = (await createDocker("Stop this turn"))!;
    const stopScope = { ...scope, ...stopped };
    await db.$executeRawUnsafe(`UPDATE "Task" SET status = 'RUNNING', "runOwner" = $2, "runClaimUntil" = $3,
      "payloadJson" = "payloadJson" || '{"privateDockerRuntimeId":"engine"}'::jsonb WHERE id = $1`,
      stopped.taskId, runOwner, expiresAt);
    const active = { ...execution, taskId: stopped.taskId };
    expect(await firstReplica.claim(stopScope, active)).toBe(true);
    const cancel = privateQuestionCancellation(db as Parameters<typeof privateQuestionCancellation>[0]);
    expect(await cancel({ ...viewer, gitlabUserId: 32 }, stopped.questionId)).toBe(false);
    expect(await cancel(viewer, stopped.questionId)).toBe(true);
    expect(await firstReplica.stage(stopScope, { ...active, exitCode: 0, removed: true }, "Late")).toBe(false);
    const retained = await secondReplica.readExpired(stopped.taskId, runOwner, "engine");
    expect(retained?.execution?.containerId).toBe(active.containerId);
    const follow = await privateTasks.createDocker(viewer, randomUUID(), { ...selection, replyToQuestionId: stopped.questionId },
      "Continue", expiresAt, { project, mergeRequest }, { credentialId: "fixture", model: "synthetic-model" });
    expect(follow).toBeDefined();
    expect(await secondReplica.finishExpired(stopped.taskId, runOwner, "engine", retained!.execution)).toBe("CANCELLED");
    expect(await store.getTask(stopped.taskId)).toMatchObject({ status: "CANCELLED" });
    const fresh = (await createDocker("Fresh synthetic question"))!;
    await store.updateProjectSettings(project.id, { projectPrompt: null }, 31);
    const cleared = (await createDocker("Another fresh synthetic question"))!;
    await db.$executeRawUnsafe(`UPDATE "Task" SET status = 'RUNNING', "runOwner" = $3, "runClaimUntil" = $4 WHERE id IN ($1, $2)`,
      fresh.taskId, cleared.taskId, runOwner, expiresAt);
    const latest = await privateTasks.readClaimedDockerQuestion({ ...scope, ...fresh });
    expect(latest).toMatchObject({ projectPromptSnapshot: changedPrompt });
    expect(buildPrivateReviewQuestionPrompt(latest!, "{}")).toContain(changedPrompt);
    const afterClear = await privateTasks.readClaimedDockerQuestion({ ...scope, ...cleared });
    expect(afterClear).toMatchObject({ projectPromptSnapshot: null });
    expect(buildPrivateReviewQuestionPrompt(afterClear!, "{}")).toBe(buildPrivateReviewQuestionPrompt({ question: afterClear!.question }, "{}"));
  });

});

interface RecordedClient {
  client: PrismaClientForTest;
  /** The options of every `$transaction` call. */
  transactionOptions: unknown[];
}

/** Records `$transaction` options on a real client; same proxy as tests/prisma-store-retry.integration.test.ts, minus error injection. */
function recordTransactions(real: PrismaClientForTest): RecordedClient {
  const transactionOptions: unknown[] = [];
  const client = new Proxy(real, {
    get(target, property) {
      if (property === "$transaction") {
        return (arg: unknown, options?: unknown) => {
          transactionOptions.push(options);
          return (target.$transaction as (arg: unknown, options?: unknown) => Promise<unknown>)(arg, options);
        };
      }
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
  return { client, transactionOptions };
}

type AnyAsync = (...args: unknown[]) => Promise<unknown>;

interface ClientStubs {
  /** Wraps every top-level `$transaction` call; `run` performs the real one. */
  transaction?: (run: () => Promise<unknown>) => Promise<unknown>;
  /** Replaces model methods, on the client and inside every interactive transaction. */
  methods?: Record<string, Record<string, (original: AnyAsync) => AnyAsync>>;
}

/**
 * A real client with a few calls stubbed: the PostgreSQL counterpart of the
 * fake client's failure switches and of `vi.spyOn` on its delegates. The fake
 * handed itself to `$transaction` callbacks, so one spy covered both; a real
 * interactive transaction gets its own client, so the stubs are applied there too.
 */
function stubClient<T extends object>(real: T, stubs: ClientStubs): T {
  const bind = (owner: object, value: unknown) => typeof value === "function" ? (value as AnyAsync).bind(owner) : value;
  const withMethods = <C extends object>(client: C): C => new Proxy(client, {
    get(target, property) {
      const value = Reflect.get(target, property, target) as unknown;
      const methods = typeof property === "string" ? stubs.methods?.[property] : undefined;
      if (!methods || !value || typeof value !== "object") return bind(target, value);
      return new Proxy(value, {
        get(delegate, name) {
          const original = Reflect.get(delegate, name, delegate) as unknown;
          const make = typeof name === "string" ? methods[name] : undefined;
          return make && typeof original === "function" ? make((original as AnyAsync).bind(delegate)) : bind(delegate, original);
        },
      });
    },
  });
  const client = withMethods(real);
  return new Proxy(client, {
    get(target, property) {
      if (property !== "$transaction") return Reflect.get(target, property, target) as unknown;
      const transaction = (real as unknown as { $transaction: (arg: unknown, options?: unknown) => Promise<unknown> }).$transaction.bind(real);
      return (arg: unknown, options?: unknown) => {
        const run = () => typeof arg === "function"
          ? transaction((tx: object) => (arg as (tx: object) => Promise<unknown>)(withMethods(tx)), options)
          : transaction(arg, options);
        return stubs.transaction ? stubs.transaction(run) : run();
      };
    },
  });
}

// Task inputs shared by the cases below (moved here from tests/prisma-store.test.ts, consolidation plan 1.4).
function createReviewInput(patch: Partial<CreateTaskInput> = {}): CreateTaskInput {
  return {
    trigger: "MR_ASSIGNED_REVIEW",
    project: {
      id: 123,
      pathWithNamespace: "group/project",
      webUrl: "https://gitlab.example/group/project",
      defaultBranch: "main",
    },
    mergeRequest: {
      iid: 45,
      title: "Add feature",
      sourceBranch: "feature",
      targetBranch: "main",
      sourceProject: {
        id: 456,
        pathWithNamespace: "fork/project",
        webUrl: "https://gitlab.example/fork/project",
        defaultBranch: "main",
      },
      webUrl: "https://gitlab.example/group/project/-/merge_requests/45",
    },
    agent: "codex",
    command: { kind: "review", scope: "diff" },
    payload: { object_kind: "merge_request", nested: { ok: true } },
    headSha: "sha-1",
    containerId: "ci-agent-mr-123-45",
    workspacePath: "/tmp/ci-agent/group/project/mr-45",
    ...patch,
  };
}

function createIssueInput(patch: Partial<CreateTaskInput> = {}): CreateTaskInput {
  return {
    trigger: "ISSUE_ASSIGNED_PLAN",
    project: {
      id: 123,
      pathWithNamespace: "group/project",
      webUrl: "https://gitlab.example/group/project",
      defaultBranch: "main",
    },
    issue: {
      iid: 7,
      title: "Plan agent support",
      description: "Create a plan before coding.",
      state: "opened",
      webUrl: "https://gitlab.example/group/project/-/issues/7",
    },
    agent: "codex",
    payload: { object_kind: "issue", nested: { ok: true } },
    workspacePath: "/tmp/ci-agent/group/project/issue-7",
    ...patch,
  };
}

function createMergeRequest(iid: number): NonNullable<CreateTaskInput["mergeRequest"]> {
  return {
    iid,
    title: `Add feature ${iid}`,
    sourceBranch: `feature-${iid}`,
    targetBranch: "main",
    sourceProject: {
      id: 456,
      pathWithNamespace: "fork/project",
      webUrl: "https://gitlab.example/fork/project",
      defaultBranch: "main",
    },
    webUrl: `https://gitlab.example/group/project/-/merge_requests/${iid}`,
  };
}

describePrisma("PrismaTaskStore", () => {
  it("excludes private review questions from project wait history before applying the sample limit", async () => {
    const db = await freshPrismaClient();
    const store = new PrismaTaskStore(db);
    const project = { id: 71, pathWithNamespace: "sample/web" };
    const created = await store.createTask({ trigger: "SESSION_ASK", project, agent: "codex", payload: {} });
    const startedAt = new Date(Date.now() + 60_000);
    await db.task.update({ where: { id: created.id }, data: { status: "COMPLETED", startedAt } });
    const query = { projectId: project.id, agent: created.agent, trigger: created.trigger,
      since: created.createdAt, before: new Date(Date.now() + 120_000).toISOString(), limit: 1 };
    expect(await store.listProjectQueueHistory(query)).toHaveLength(1);
    await db.task.update({ where: { id: created.id }, data: { privateReviewQuestion: true } });
    expect(await store.listProjectQueueHistory(query)).toEqual([]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("shares temporary hover diffs across connections, fences obsolete view runs, and reclaims expired rows", async () => {
    const writerDb = await freshPrismaClient();
    const readerDb = await freshPrismaClient();
    const store = new PrismaTaskStore(writerDb);
    type HoverDiffDb = Parameters<typeof postgresReviewViewHoverDiffStore>[0];
    const writer = postgresReviewViewHoverDiffStore(writerDb as unknown as HoverDiffDb);
    const reader = postgresReviewViewHoverDiffStore(readerDb as unknown as HoverDiffDb);
    const scope = { projectId: 7, mergeRequestIid: 3, generation: 1, headSha: "h" };
    const { view } = await store.createReviewView({ ...scope, baseSha: "b", startSha: "s", reviewTaskId: "review", status: "GENERATING" });
    const first = { ...scope, viewId: view.id, viewTaskId: "generation-task-a" };
    const next = { ...first, viewTaskId: "generation-task-b" };
    const diff: DiffSnapshot = { headSha: "h", baseSha: "b", startSha: "s", files: [], truncated: false };

    const directory = await mkdtemp(path.join(tmpdir(), "hover-handoff-"));
    try {
      const legacy = fileReviewViewHoverDiffStore(directory);
      const mixed = fileReviewViewHoverDiffStore(directory, reader);
      const incompleteRef = { ...scope, viewId: view.id };
      await expect(legacy.write(first, diff, true)).resolves.toBeUndefined();
      await expect(legacy.write(incompleteRef, diff, false)).resolves.toBeUndefined();
      await expect(mixed.read(first, "file")).resolves.toBeUndefined();
      await expect(mixed.read(first)).resolves.toBeUndefined();
      await writeFile(path.join(directory, `${view.id}.json`), JSON.stringify(diff));
      await expect(mixed.read(first)).resolves.toEqual(diff);
      await expect(mixed.read(first, "postgres")).resolves.toBeUndefined();
      await expect(mixed.read(first, "published")).resolves.toBeUndefined();
      await mixed.remove(first, "postgres");
      await mixed.remove(first, "published");
      await expect(legacy.read(first)).resolves.toEqual(diff);
      await mixed.write(first, diff, false);
      await mixed.write(next, diff, false);
      await mixed.remove(first, "file");
      await expect(mixed.read(first, "file")).resolves.toBeUndefined();
      await expect(mixed.read(next, "file")).resolves.toEqual(diff);
      await mixed.remove(first);
      await expect(legacy.read(first)).resolves.toBeUndefined();
      await expect(mixed.read(next, "file")).resolves.toEqual(diff);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }

    await store.updateReviewView(view.id, { viewTaskId: first.viewTaskId });
    await expect(writer.write(first, diff)).resolves.toBe("stored");
    await expect(reader.read(first)).resolves.toEqual(diff);
    for (const other of [{ ...first, projectId: 99 }, { ...first, mergeRequestIid: 8 },
      { ...first, generation: 2 }, { ...first, headSha: "other-head" }]) {
      await expect(reader.read(other)).resolves.toBeUndefined();
      await expect(writer.write(other, diff)).resolves.toBe("stale");
      await reader.remove(other);
    }
    await expect(reader.read(first)).resolves.toEqual(diff);

    const oldIndex = { status: "ready" as const, summary: {
      status: "ready" as const, source: {}, headSha: "h", newDiagnostics: 0, newDiagnosticsOutsideDiff: 0,
      diagnostics: [], outsideDiffDiagnostics: [], unindexedFiles: [], indexedFileIds: ["old-file"],
    }, files: { "old-file": { tokens: [], diagnostics: [] } } };
    await expect(store.saveReviewViewHover(view.id, oldIndex, first.viewTaskId)).resolves.toBe(true);
    await store.updateReviewView(view.id, { viewTaskId: next.viewTaskId, clearHoverIndex: true }, { viewTaskId: first.viewTaskId });
    await expect(writer.write(first, diff)).resolves.toBe("stale");
    await expect(reader.read(first)).resolves.toBeUndefined();
    await expect(writer.write(next, { ...diff, headSha: "x".repeat(4 * 1024 * 1024) })).resolves.toBe("capacity");
    await expect(store.saveReviewViewHover(view.id, oldIndex, first.viewTaskId)).resolves.toBe(false);
    await expect(store.getReviewViewHoverFile(view.id, "old-file")).resolves.toBeUndefined();
    await expect(writer.write(next, diff)).resolves.toBe("stored");
    expect(await writerDb.$queryRawUnsafe('SELECT "viewTaskId" FROM "ReviewViewHoverHandoff"')).toEqual([{ viewTaskId: next.viewTaskId }]);
    await reader.remove(first);
    await expect(reader.read(next)).resolves.toEqual(diff);

    const consumer = await store.createTask({
      trigger: "MR_REVIEW_VIEW_HOVER", agent: "codex", generation: scope.generation, headSha: scope.headSha,
      project: { id: scope.projectId, pathWithNamespace: "test/hover" },
      mergeRequest: { iid: scope.mergeRequestIid, sourceBranch: "feature", targetBranch: "main" },
      payload: { reviewViewHover: { viewId: view.id, reviewTaskId: "review", viewTaskId: next.viewTaskId, handoff: "postgres" } },
    });
    await writerDb.$executeRawUnsafe(`UPDATE "ReviewViewHoverHandoff"
      SET "expiresAt" = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') - INTERVAL '1 second'`);
    await expect(reader.retention.sweep()).resolves.toEqual({ removed: 0 });
    await expect(reader.read(next)).resolves.toEqual(diff);
    await store.updateTask(consumer.id, { status: "RUNNING" });
    await expect(reader.retention.sweep()).resolves.toEqual({ removed: 0 });
    await expect(reader.read(next)).resolves.toEqual(diff);
    await store.updateTask(consumer.id, { status: "FAILED" });
    await expect(reader.read(next)).resolves.toBeUndefined();
    await expect(reader.retention.sweep()).resolves.toEqual({ removed: 1 });
    await expect(writer.retention.sweep()).resolves.toEqual({ removed: 0 });
  });

  it("console cancellation of a pending old hover only cleans its own PostgreSQL handoff", async () => {
    const db = await freshPrismaClient();
    const store = new PrismaTaskStore(db);
    type HoverDiffDb = Parameters<typeof postgresReviewViewHoverDiffStore>[0];
    const handoffs = postgresReviewViewHoverDiffStore(db as unknown as HoverDiffDb);
    const scope = { projectId: 7, mergeRequestIid: 3, generation: 1, headSha: "h" };
    const target = { project: { id: 7, pathWithNamespace: "test/hover" }, mergeRequest: { iid: 3, sourceBranch: "feature", targetBranch: "main" },
      generation: 1, headSha: "h", agent: "codex" as const };
    await store.upsertMergeRequestLifecycle({ projectId: 7, mergeRequestIid: 3, generation: 1, headSha: "h",
      status: "OPEN", containerId: "test", workspacePath: "/tmp/test" });
    const { view } = await store.createReviewView({ ...scope, baseSha: "b", startSha: "s", reviewTaskId: "review", status: "GENERATING" });
    const old = await store.createTask({ ...target, trigger: "MR_REVIEW_VIEW_HOVER", payload: {
      reviewViewHover: { viewId: view.id, reviewTaskId: "review", viewTaskId: "old-producer", handoff: "postgres" },
    } });
    const fresh = await store.createTask({ ...target, trigger: "MR_REVIEW_VIEW", dedupeSuffix: "regenerate", payload: { runnerRoute: "ax" } });
    await store.updateReviewView(view.id, { viewTaskId: fresh.id });
    // A single Go line is enough to take the real hover queue path.
    const diff: DiffSnapshot = { headSha: "h", baseSha: "b", startSha: "s", truncated: false, files: [{
      fileId: "f1", oldPath: null, newPath: "main.go", change: "added", binary: false, generated: false,
      additions: 1, deletions: 0, truncated: false, oldLineCount: null, newLineCount: 1,
      hunks: [{ hunkId: "f1.h1", oldStart: 0, oldLines: 0, newStart: 1, newLines: 1, header: "",
        lines: [{ kind: "add", newLine: 1, text: "package main" }] }],
    }] };
    const ref = { ...scope, viewId: view.id, viewTaskId: fresh.id };
    await expect(handoffs.write(ref, diff)).resolves.toBe("stored");
    const enqueue = vi.fn(async (_taskId: string) => undefined);
    const tasks = taskEnqueuePort({ store, enqueue });
    const current = await ensureReviewViewHoverTask({ store, tasks, view: (await store.getReviewView(view.id))!,
      diff, sourceTask: fresh, nonce: fresh.id, handoff: "postgres" });
    expect(current).toMatchObject({ created: true, task: { status: "PENDING" } });
    const taskId = current!.task.id;
    await tasks.enqueue(taskId);
    enqueue.mockClear();
    const ports = { tasks } as never;
    const hooks = moduleTaskConsoleHooks({ store, config: loadConfig({ RUNNER_IMAGE: "runner:latest" }), hoverDiffPostgres: handoffs })[0]!;
    const cancel = async () => Boolean(await store.updateTaskIfStatus(old.id, "PENDING", { status: "CANCELLED" }));
    await expect(hooks.cancel!(old, cancel, ports)).resolves.toBe(true);
    await expect(hooks.cancel!(old, cancel, ports)).resolves.toBe(false);
    expect(enqueue).not.toHaveBeenCalled();
    await expect(store.getTask(taskId)).resolves.toMatchObject({ status: "PENDING",
      payload: { reviewViewHover: { viewId: view.id, viewTaskId: fresh.id, handoff: "postgres" } } });
    await expect(handoffs.read(ref)).resolves.toEqual(diff);

    // A head change can supersede a queued task without any worker callback.
    await store.updateTask(fresh.id, { status: "COMPLETED" });
    await store.upsertMergeRequestLifecycle({ projectId: 7, mergeRequestIid: 3, generation: 1, headSha: "next",
      status: "OPEN", containerId: "test", workspacePath: "/tmp/test" });
    const nextScope = { ...scope, projectId: 8, headSha: "next" };
    const nextView = (await store.createReviewView({ ...nextScope, baseSha: "b", startSha: "s", reviewTaskId: "next-review", status: "GENERATING" })).view;
    const nextRef = { ...nextScope, viewId: nextView.id, viewTaskId: "next-producer" };
    await store.updateReviewView(nextView.id, { viewTaskId: nextRef.viewTaskId });
    const nextDiff = { ...diff, headSha: "next" };
    await expect(handoffs.write(nextRef, nextDiff)).resolves.toBe("stored");
    await expect(handoffs.read(ref)).resolves.toEqual(diff);
    await store.updateTask(taskId, { status: "SUPERSEDED" });
    await expect(handoffs.write(nextRef, nextDiff)).resolves.toBe("stored");
    expect(await db.$queryRawUnsafe('SELECT "viewId" FROM "ReviewViewHoverHandoff"')).toEqual([{ viewId: nextView.id }]);
  });

  it("opens a Substrate Session only on the matching completed native source and lets its owner reattach", async () => {
    const db = await freshPrismaClient(), store = new PrismaTaskStore(db);
    const headSha = "a".repeat(40);
    const task = await store.createTask({ trigger: "SLASH_REVIEW", agent: "codex", headSha,
      mergeRequest: { iid: 17, sourceBranch: "topic", targetBranch: "main" },
      project: { id: 33, pathWithNamespace: "sample/native" }, payload: { runnerSubstrateReview: true } });
    await store.updateTask(task.id, { status: "COMPLETED", startedAt: new Date().toISOString() });
    const expires = new Date(Date.now() + 60_000).toISOString();
    const context = { owner: { gitlabUserId: 1, gitlabUsername: "alice" }, substrateSource: { headSha, generation: 1 } };
    await expect(store.findSubstrateMergeRequestSessionSource(33, 17, headSha, 1)).resolves.toBeUndefined();
    await expect(store.createSession(task.id, "codex", undefined, expires, context)).rejects.toMatchObject({ reason: "task_not_resumable" });

    const reviewResult = { targetSha: headSha, status: "completed", review: { comments: [] } };
    await db.substrateReviewReceipt.create({ data: { runId: task.id, taskId: task.id, targetSha: headSha,
      input: {}, managerKey: "validated-fixture-key", result: reviewResult } });
    await expect(store.findSubstrateMergeRequestSessionSource(33, 17, headSha, 1)).resolves.toBeUndefined();
    await db.task.update({ where: { id: task.id }, data: { substrateReviewRunId: "different-run" } });
    await expect(store.findSubstrateMergeRequestSessionSource(33, 17, headSha, 1)).resolves.toBeUndefined();
    await expect(store.createSession(task.id, "codex", undefined, expires, context)).rejects.toMatchObject({ reason: "task_not_resumable" });
    await db.task.update({ where: { id: task.id }, data: { substrateReviewRunId: task.id } });
    await db.substrateReviewReceipt.update({ where: { runId: task.id },
      data: { result: { targetSha: headSha, status: "planned", markdown: "Synthetic fix plan" } } });
    await expect(store.findSubstrateMergeRequestSessionSource(33, 17, headSha, 1)).resolves.toBeUndefined();
    await expect(store.createSession(task.id, "codex", undefined, expires, context)).rejects.toMatchObject({ reason: "task_not_resumable" });
    await db.substrateReviewReceipt.update({ where: { runId: task.id }, data: { result: reviewResult } });
    expect((await store.findSubstrateMergeRequestSessionSource(33, 17, headSha, 1))?.id).toBe(task.id);
    const opening = await store.createSession(task.id, "codex", undefined, expires, context);
    expect((await store.createSession(task.id, "codex", undefined, expires, context)).id).toBe(opening.id);
    await expect(store.createSession(task.id, "codex", undefined, expires, {
      ...context, owner: { gitlabUserId: 2, gitlabUsername: "bob" },
    })).rejects.toMatchObject({ reason: "session_owned_by_other_user" });
    await expect(store.createSession(task.id, "codex", undefined, expires, {
      ...context, substrateSource: { headSha, generation: 2 },
    })).rejects.toMatchObject({ reason: "task_changed" });
    expect(await store.closeSession(task.id, opening.id, 2)).toBeUndefined();
    expect(await store.closeSession(task.id, "stale-uuid", 1)).toBeUndefined();
    expect((await store.getSession(task.id))?.status).toBe("OPEN");
    await expect(store.createSession(task.id, "codex", undefined, expires, { owner: context.owner }))
      .rejects.toMatchObject({ reason: "task_changed" });
    await store.closeSession(task.id, opening.id, 1);
    expect((await store.createSession(task.id, "codex", undefined, expires, context)).id).not.toBe(opening.id);
    expect(await store.closeSession(task.id, opening.id, 1)).toBeUndefined();
  });

  it("upserts the §15.1.7 viewer state field by field and reads the fold overrides back", async () => {
    const prisma = await freshPrismaClient();
    // Viewer state references its view; PostgreSQL enforces the foreign key the fake client did not.
    await prisma.reviewView.create({ data: {
      id: "view-1", projectId: 7, mergeRequestIid: 3, generation: 1, headSha: "h", baseSha: "b", startSha: "s", reviewTaskId: "r", status: "READY",
    } });
    const store = new PrismaTaskStore(prisma);
    expect(await store.getReviewViewViewerState("view-1", 42)).toBeUndefined();
    expect(await store.saveReviewViewViewerState("view-1", 42, { fold: { "f1.h1": "open" } }))
      .toEqual({ viewedHunkIds: [], decidedUnitIds: [], fold: { "f1.h1": "open" }, seenLines: {} });
    await store.saveReviewViewViewerState("view-1", 42, { viewedHunkIds: ["f1.h1"] });
    expect(await store.getReviewViewViewerState("view-1", 42))
      .toEqual({ viewedHunkIds: ["f1.h1"], decidedUnitIds: [], fold: { "f1.h1": "open" }, seenLines: {} });
    expect(await store.getReviewViewViewerState("view-1", 7)).toBeUndefined();
  });

  it("maps task, log, session, skill, and lifecycle records through a Prisma-like client", async () => {
    const recorded = recordTransactions(await freshPrismaClient());
    const prisma = recorded.client;
    const store = new PrismaTaskStore(prisma);

    const first = await store.createTask(createReviewInput());
    const duplicate = await store.createTask(createReviewInput());
    const nextHead = await store.createTask(createReviewInput({ trigger: "MR_UPDATED_REVIEW", headSha: "sha-2" }));
    const issue = await store.createTask(createIssueInput());

    expect(duplicate.id).toBe(first.id);
    expect(nextHead.id).not.toBe(first.id);
    expect(recorded.transactionOptions).toContainEqual({ isolationLevel: "Serializable" });
    expect(await store.getTask(first.id)).toMatchObject({
      id: first.id,
      project: {
        id: 123,
        pathWithNamespace: "group/project",
        webUrl: "https://gitlab.example/group/project",
        defaultBranch: "main",
      },
      mergeRequest: {
        iid: 45,
        title: "Add feature",
        sourceBranch: "feature",
        targetBranch: "main",
        sourceProject: {
          id: 456,
          pathWithNamespace: "fork/project",
          webUrl: "https://gitlab.example/fork/project",
          defaultBranch: "main",
        },
        targetProject: {
          id: 123,
          pathWithNamespace: "group/project",
          webUrl: "https://gitlab.example/group/project",
          defaultBranch: "main",
        },
        webUrl: "https://gitlab.example/group/project/-/merge_requests/45",
      },
      command: { kind: "review", scope: "diff" },
      payload: { object_kind: "merge_request", nested: { ok: true } },
      headSha: "sha-1",
      containerId: "ci-agent-mr-123-45",
      workspacePath: "/tmp/ci-agent/group/project/mr-45",
    });
    expect(await store.getTask(issue.id)).toMatchObject({
      id: issue.id,
      project: {
        id: 123,
        pathWithNamespace: "group/project",
        webUrl: "https://gitlab.example/group/project",
        defaultBranch: "main",
      },
      issue: {
        iid: 7,
        title: "Plan agent support",
        description: "Create a plan before coding.",
        state: "opened",
        webUrl: "https://gitlab.example/group/project/-/issues/7",
      },
      payload: { object_kind: "issue", nested: { ok: true } },
      dedupeKey: "123:issue:7:ISSUE_ASSIGNED_PLAN:auto:codex:no-head",
      workspacePath: "/tmp/ci-agent/group/project/issue-7",
    });

    await store.updateTask(first.id, {
      status: "RUNNING",
      startedAt: new Date(0).toISOString(),
      statusNoteId: "987",
      statusNoteState: "CREATED",
    });
    expect((await store.getTask(first.id))?.statusNoteId).toBe("987");
    expect((await store.getTask(first.id))?.statusNoteState).toBe("CREATED");
    expect((await store.pendingTasks()).map((task) => task.id)).not.toContain(first.id);
    expect((await store.listActiveMergeRequestTasks(123, 45)).map((task) => task.id)).toEqual(
      expect.arrayContaining([first.id, nextHead.id]),
    );
    await expect(
      store.updateTaskIfStatus(nextHead.id, "RUNNING", {
        status: "CANCELLED",
        completedAt: new Date(1).toISOString(),
      }),
    ).resolves.toBeUndefined();
    expect((await store.getTask(nextHead.id))?.status).toBe("PENDING");
    expect((await store.updateTaskIfStatus(nextHead.id, "PENDING", {
      status: "RUNNING",
      startedAt: new Date(2).toISOString(),
    }))?.status).toBe("RUNNING");
    await store.updateTask(nextHead.id, {
      status: "COMPLETED",
      completedAt: new Date(3).toISOString(),
    });
    await expect(
      store.updateTaskIfStatus(nextHead.id, "RUNNING", {
        status: "CANCELLED",
        completedAt: new Date(4).toISOString(),
      }),
    ).resolves.toBeUndefined();
    expect((await store.getTask(nextHead.id))?.status).toBe("COMPLETED");

    const claimedStatusNote = await store.claimStatusNoteCreation(issue.id);
    expect(claimedStatusNote?.statusNoteState).toBe("CREATING");
    await expect(store.claimStatusNoteCreation(issue.id)).resolves.toBeUndefined();

    const log = await store.addLog(first.id, "system", "queued");
    expect(await store.getLogs(first.id)).toEqual([log]);

    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    const session = await store.createSession(first.id, "codex", "hash", expiresAt);
    expect(await store.getSession(first.id)).toEqual(session);
    expect((await store.closeSession(first.id))?.status).toBe("CLOSED");
    await store.createSession(first.id, "codex", "hash", expiresAt);
    await expect(store.bindSessionUser(first.id, 1, "alice")).resolves.toMatchObject({
      gitlabUserId: 1,
      gitlabUsername: "alice",
    });
    await expect(store.setSessionAttachToken(first.id, "cli-token", 1, expiresAt)).resolves.toBeDefined();
    await store.closeSession(first.id);

    const reopenedSession = await store.createSession(first.id, "codex", undefined, expiresAt);
    expect(reopenedSession).toMatchObject({
      attachTokenHash: undefined,
      attachTokenUserId: undefined,
      attachTokenExpiresAt: undefined,
      gitlabUserId: undefined,
      gitlabUsername: undefined,
    });
    await expect(store.bindSessionUser(first.id, 2, "bob")).resolves.toMatchObject({
      gitlabUserId: 2,
      gitlabUsername: "bob",
    });

    const skills = [
      {
        id: "skill-1",
        taskId: first.id,
        name: "review-style",
        source: "global" as const,
        contentHash: "hash",
        content: "Use concise findings.",
        createdAt: new Date(0).toISOString(),
      },
      {
        // #65 / a previous review: the scanner's exact path must survive the
        // round trip, because the prompt index points the agent at it and
        // only the scanner knows which marketplace revision it read.
        id: "skill-2",
        taskId: first.id,
        name: "gl-fetch",
        source: "project" as const,
        contentHash: "hash-2",
        content: "Fetch things.",
        filePath: "/app/legacy-skill-pack/merge-helper/fff999c/skills/gl-fetch/SKILL.md",
        createdAt: new Date(0).toISOString(),
      },
    ];
    await store.setSkills(first.id, skills);
    // toEqual, not toMatchObject: the pathless row must come back with NO
    // `filePath` key at all, or the index renders "undefined" as a path.
    expect(await store.getSkills(first.id)).toEqual(skills);

    const lifecycle = await store.upsertMergeRequestLifecycle({
      projectId: 123,
      mergeRequestIid: 45,
      containerId: "ci-agent-mr-123-45",
      workspacePath: "/tmp/ci-agent/group/project/mr-45",
      headSha: "sha-1",
      status: "OPEN",
    });
    expect(lifecycle.key).toBe("123:45");
    expect((await store.listOpenMergeRequestLifecycles()).map((item) => item.key)).toEqual(["123:45"]);
    const guardedFailure = await store.updateTaskIfStatusAndMergeRequestLifecycleNotClosed(
      first.id,
      "RUNNING",
      123,
      45,
      {
        status: "FAILED",
        completedAt: new Date(5).toISOString(),
        errorMessage: "runner failed",
      },
    );
    expect(guardedFailure?.status).toBe("FAILED");
    expect((await store.closeMergeRequestLifecycle(123, 45))?.status).toBe("CLOSED");
    expect(await store.listOpenMergeRequestLifecycles()).toEqual([]);
    await expect(store.updateTaskIfStatusAndMergeRequestLifecycleNotClosed(
      first.id,
      "FAILED",
      123,
      45,
      {
        status: "CANCELLED",
        completedAt: new Date(6).toISOString(),
      },
    )).resolves.toBeUndefined();
    expect((await store.getTask(first.id))?.status).toBe("FAILED");
    expect((await store.closeMergeRequestLifecycle(999, 45))?.status).toBe("CLOSED");
    expect((await store.upsertMergeRequestLifecycle({
      projectId: 999,
      mergeRequestIid: 45,
      containerId: "ci-agent-mr-999-45",
      workspacePath: "/tmp/ci-agent/group/project/mr-45",
      headSha: "sha-3",
      status: "OPEN",
    })).status).toBe("CLOSED");
  });

  it("merges a payload key written by a concurrent writer while the status CAS holds", async () => {
    const prisma = await freshPrismaClient();
    const store = new PrismaTaskStore(prisma);
    const task = await store.createTask(createReviewInput());

    // The caller read the payload long before this write; whatever landed in
    // between (an aggregated auto-fix source, say) must survive the single-key
    // update, which is why the read happens inside the transaction.
    await store.updateTask(task.id, { payload: { webhook: 1, autoFixSources: ["pipeline-2"] } });
    const bumped = await store.setTaskPayloadKeyIfStatus({
      id: task.id,
      status: "PENDING",
      key: "credentialScopeRetryCount",
      value: 1,
    });

    expect(bumped?.payload).toEqual({ webhook: 1, autoFixSources: ["pipeline-2"], credentialScopeRetryCount: 1 });
    expect(await store.setTaskPayloadKeyIfStatus({
      id: task.id,
      status: "RUNNING",
      key: "credentialScopeRetryCount",
      value: 2,
    })).toBeUndefined();
    expect(((await store.getTask(task.id))?.payload as { credentialScopeRetryCount?: number }).credentialScopeRetryCount)
      .toBe(1);
  });

  it("writes a payload key only under the given claim owner, keeping the rest of the payload (D-72 MR-3)", async () => {
    const prisma = await freshPrismaClient();
    const store = new PrismaTaskStore(prisma);
    const task = await store.createTask(createReviewInput());
    await store.claimProcessTask({ taskId: task.id, runOwner: "retaining-run", now: new Date().toISOString(),
      claimUntil: new Date(Date.now() + 60_000).toISOString(), workerPhase: "EXECUTING" });
    await store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", "retaining-run", { payload: { webhook: 1, runnerSandbox: { backend: "ax" } } });

    // A stale claimant (another owner) writes nothing.
    expect(await store.setTaskPayloadKeyIfStatus({ id: task.id, status: "RUNNING", runOwner: "stale-run",
      key: "axRecoveryRetention", value: { count: 7, revision: -1 } })).toBeUndefined();
    // The claim's own owner writes the key and keeps everything else.
    const counted = await store.setTaskPayloadKeyIfStatus({ id: task.id, status: "RUNNING", runOwner: "retaining-run",
      key: "axRecoveryRetention", value: { count: 1, revision: -1 } });
    expect(counted?.payload).toEqual({ webhook: 1, runnerSandbox: { backend: "ax" }, axRecoveryRetention: { count: 1, revision: -1 } });
    // Without runOwner the status CAS alone applies, as before.
    expect(await store.setTaskPayloadKeyIfStatus({ id: task.id, status: "RUNNING", key: "other", value: true })).toBeDefined();

    const receipt = { id: task.id, status: "RUNNING" as const, liveRunOwner: "retaining-run", key: "runnerSandbox" };
    const incarnation = { id: "ax-task-id", created: { seconds: "1796000000", nanos: 7 } };
    expect((await store.setTaskPayloadKeyIfStatus({ ...receipt, value: { backend: "ax", incarnation } }))?.payload)
      .toMatchObject({ webhook: 1, other: true, runnerSandbox: { incarnation } });
    await store.updateTask(task.id, { runClaimUntil: new Date(0).toISOString() });
    expect(await store.setTaskPayloadKeyIfStatus({ ...receipt, value: null })).toBeUndefined();
    expect((await store.getTask(task.id))?.payload).toMatchObject({ runnerSandbox: { incarnation } });
  });

  it("serializes concurrent status note creation claims", async () => {
    const store = new PrismaTaskStore(await freshPrismaClient());
    const task = await store.createTask(createIssueInput());

    const claims = await Promise.all(Array.from({ length: 5 }, () => store.claimStatusNoteCreation(task.id)));

    expect(claims.filter(Boolean)).toHaveLength(1);
    expect((await store.getTask(task.id))?.statusNoteState).toBe("CREATING");
  });

  it("checks the actual Docker Codex prefix against settled PG receipts even when both successors name the original plan", async () => {
    const prisma = await freshPrismaClient();
    const store = new PrismaTaskStore(prisma);
    const actor = { gitlabUserId: 7, username: "fixture-developer" };
    const providerResolved = { actual: "default", gateway: "codex-native-oauth", credentialId: "fixture-credential" };
    const source = "thread-reused";
    const target = "mr_fix_plan";
    const create = (dedupeSuffix: string, previous?: string) => store.createTask(createReviewInput({
      dedupeSuffix, generation: 2, triggerActor: actor,
      payload: { providerResolved, ...(previous && { runnerContextReuse: { inheritContext: true, target,
        previous: { source: "task", taskId: previous, taskTrigger: "MR_FIX_PLAN", taskStatus: "COMPLETED" } } }) },
    }));
    const totals = (totalTokens: number) => ({ inputTokens: totalTokens - 10, outputTokens: 10, cachedInputTokens: 20,
      totalTokens, reasoningOutputTokens: 2 });
    const settle = async (taskId: string, total: number, prefix?: number, status: "COMPLETED" | "CANCELLED" = "COMPLETED") => {
      await store.addLog(taskId, "system", prefix ? codexUsageBaselineLog(source, totals(prefix)) : CODEX_USAGE_V2_LOG);
      await store.addLog(taskId, "stdout", JSON.stringify({ type: "thread.started", thread_id: source }) + "\n");
      const frame = JSON.stringify({ type: "turn.completed", usage: { input_tokens: total - 10, output_tokens: 10,
        cached_input_tokens: 20, reasoning_output_tokens: 2 } });
      await store.addLog(taskId, "stdout", frame.slice(0, 16));
      await store.addLog(taskId, "stdout", frame.slice(16) + "\n");
      await store.updateTask(taskId, { status, completedAt: new Date().toISOString() });
    };
    const plan = await create("plan");
    await settle(plan.id, 100);
    const resume = await create("resume", plan.id);
    const receipt = { task: resume, source, boundTaskId: plan.id, target, totals: totals(100),
      credentialId: providerResolved.credentialId, gateway: providerResolved.gateway };
    expect(await store.hasCodexUsageReceipt(receipt)).toBe(true);
    // A later cancellation does not revoke a turn that was already recorded.
    await settle(resume.id, 130, 100, "CANCELLED");
    const next = await create("next", plan.id);
    const continued = { ...receipt, task: next, totals: totals(130) };
    expect(await store.hasCodexUsageReceipt(continued)).toBe(true);
    for (const mismatch of [
      { source: "another-thread" }, { target: "mr_review" }, { totals: totals(131) },
      { credentialId: "other-credential" }, { gateway: "codex-apikey" },
      { task: { ...next, generation: 1 } }, { task: { ...next, triggerActor: { ...actor, gitlabUserId: 8 } } },
      { task: { ...next, project: { ...next.project, id: 456 } } },
      { task: { ...next, mergeRequest: { ...next.mergeRequest!, iid: 46 } } },
    ]) expect(await store.hasCodexUsageReceipt({ ...continued, ...mismatch })).toBe(false);
    await settle(next.id, 160, 130);
    const fork = await create("fork", plan.id);
    expect(await store.hasCodexUsageReceipt({ ...receipt, task: fork })).toBe(true);
    await settle(fork.id, 160, 100);
    const events = await store.listTokenUsageEvents("2000-01-01T00:00:00.000Z", "2100-01-01T00:00:00.000Z");
    expect(events).toHaveLength(4);
    expect([plan, resume, next, fork].map(task => events.find(event => event.taskId === task.id)?.totalTokens))
      .toEqual([100, 30, 30, 60]);
    expect(await store.backfillTokenUsage()).toBe(0);
  });

  it("counts each authorized native upstream response once after task cancellation", async () => {
    const prisma = await freshPrismaClient();
    const store = new PrismaTaskStore(prisma);
    const input = createReviewInput({ headSha: "native-usage", triggerActor: { gitlabUserId: 4, username: "fixture-user" },
      approvalActor: { gitlabUserId: 9, username: "approver" } });
    const task = await store.createTask(input);
    await store.updateTask(task.id, { status: "CANCELLED" });

    const binding = { taskId: task.id, runId: task.id, model: "bound-model", project: input.project, credentialId: "bound-credential" };
    const usage = { responseId: "resp_first", model: "actual-model", inputTokens: 18, outputTokens: 6, cachedInputTokens: 3, totalTokens: 24 };
    await Promise.all([writeReviewModelUsage(prisma, binding, usage), writeReviewModelUsage(prisma, binding, usage)]);
    await writeReviewModelUsage(prisma, binding, { ...usage, responseId: "resp_second", model: undefined });
    await writeReviewModelUsage(prisma, { ...binding, project: { ...input.project, id: 999 } }, { ...usage, responseId: "resp_foreign" });

    const events = await store.listTokenUsageEvents("2000-01-01T00:00:00.000Z", "2100-01-01T00:00:00.000Z");
    expect(events).toHaveLength(2);
    for (const event of events) {
      expect(event).not.toHaveProperty("credentialId");
      expect(event).not.toHaveProperty("usageActorGitlabUserId");
    }
    const scoped = await store.listTokenUsageEvents("2000-01-01T00:00:00.000Z", "2100-01-01T00:00:00.000Z",
      { credentialId: binding.credentialId });
    expect(scoped).toHaveLength(2);
    for (const event of scoped) {
      expect(event).toMatchObject({ credentialId: binding.credentialId, usageActorGitlabUserId: 9, triggerActorUsername: "fixture-user" });
    }
    expect(events.map(({ taskId, projectId, agent, triggerActorUsername, model, inputTokens, outputTokens, cachedInputTokens, totalTokens }) =>
      ({ taskId, projectId, agent, triggerActorUsername, model, inputTokens, outputTokens, cachedInputTokens, totalTokens }),
    )).toEqual(expect.arrayContaining(["actual-model", "bound-model"].map(model => ({
      taskId: task.id, projectId: input.project.id, agent: "codex", triggerActorUsername: "fixture-user",
      model, inputTokens: 18, outputTokens: 6, cachedInputTokens: 3, totalTokens: 24,
    }))));
    const samples = await store.listTaskUsageSamples(input.project.id, task.id);
    expect(samples).toEqual(events.map(({ timestamp }) => ({
      timestamp, label: "执行账本", inputTokens: 18, outputTokens: 6, cachedInputTokens: 3, totalTokens: 24,
    })));
    expect(await store.listTaskUsageSamples(999, task.id)).toEqual([]);
  });

  it.each([false, true])("bills exactly the native round total when the second gateway write succeeds = %s", async complete => {
    const prisma = await freshPrismaClient();
    const store = new PrismaTaskStore(prisma);
    const task = await store.createTask(createReviewInput({ trigger: "MR_REVIEW_VIEW", triggerActor: { username: "actor", gitlabUserId: 7 },
      payload: { runnerSubstrateReview: true, providerResolved: { actual: "custom", credentialId: "round-credential" } } }));
    const runId = substrateViewRoundRunId(task.id, "initial");
    const binding = { taskId: task.id, runId, model: "fixture-model", project: task.project, credentialId: "round-credential" };
    await writeReviewModelUsage(prisma, binding, {
      responseId: "resp_a", inputTokens: 21, outputTokens: 8, cachedInputTokens: 4, totalTokens: 29,
    });
    if (complete) await writeReviewModelUsage(prisma, binding, {
      responseId: "resp_b", inputTokens: 10, outputTokens: 2, cachedInputTokens: 3, totalTokens: 12,
    });
    const frame = JSON.stringify({ type: "turn.completed", thread_id: runId,
      usage: { input_tokens: 31, cached_input_tokens: 7, output_tokens: 10 } });
    const log = await store.addLog(task.id, "stdout", frame);
    await store.addLog(task.id, "stdout", frame);
    const rows = await store.listTokenUsageEvents("2000-01-01T00:00:00.000Z", "2100-01-01T00:00:00.000Z");
    expect(rows).toHaveLength(2);
    expect(rows.find(row => row.totalTokens === 12)).toMatchObject({ inputTokens: 10, cachedInputTokens: 3, outputTokens: 2,
      logId: complete ? expect.stringMatching(/^substrate-responses-/) : log.id });
    expect(rows.reduce((total, row) => total + row.totalTokens, 0)).toBe(41);
    const scoped = await store.listTokenUsageEvents("2000-01-01T00:00:00.000Z", "2100-01-01T00:00:00.000Z",
      { credentialId: binding.credentialId });
    expect(scoped.map(event => [event.usageActorGitlabUserId, event.totalTokens])).toEqual(expect.arrayContaining([[7, 29], [7, 12]]));
    await store.createAuditEvent({ source: "system", result: "ok", action: "credential_used",
      projectId: task.project.id, taskId: task.id, credentialId: "other" });
    expect(await store.listTokenUsageEvents("2000-01-01T00:00:00.000Z", "2100-01-01T00:00:00.000Z",
      { credentialId: "other" })).toEqual([]);
  });

  it.each(["MR_REVIEW_VIEW", "MR_REVIEW_VIEW_COMPARE", "PROFILE_HARVEST"] as const)(
    "keeps the native %s transcript without billing the same gateway run twice", async trigger => {
      const prisma = await freshPrismaClient();
      const store = new PrismaTaskStore(prisma);
      const { project, mergeRequest } = createReviewInput();
      const task = await store.createTask({ trigger, agent: "codex", project, payload: { runnerSubstrateReview: true },
        ...(trigger !== "PROFILE_HARVEST" && { mergeRequest }) });
      const view = trigger === "MR_REVIEW_VIEW";
      const runId = view ? substrateViewRoundRunId(task.id, "compare") : task.id;
      const binding = { taskId: task.id, runId, model: "bound-model", project, credentialId: "native-credential" };
      const usage = { responseId: "resp_native", inputTokens: 21, outputTokens: 8, cachedInputTokens: 4, totalTokens: 29 };
      await Promise.all([writeReviewModelUsage(prisma, binding, usage), writeReviewModelUsage(prisma, binding, usage)]);
      const frame = JSON.stringify({ type: "turn.completed", thread_id: runId,
        usage: { input_tokens: 21, cached_input_tokens: 4, output_tokens: 8 } });
      await store.addLog(task.id, "stdout", frame);
      expect(await store.getLogs(task.id)).toMatchObject([{ stream: "stdout", message: frame }]);
      const events = () => store.listTokenUsageEvents("2000-01-01T00:00:00.000Z", "2100-01-01T00:00:00.000Z");
      expect(await events()).toMatchObject([{ taskId: task.id, source: runId, model: binding.model, inputTokens: 21,
        outputTokens: 8, cachedInputTokens: 4, totalTokens: 29, ...(view && { phase: "review_view_compare" }) }]);

      if (view) {
        const initial = substrateViewRoundRunId(task.id, "initial");
        await store.addLog(task.id, "stdout", JSON.stringify({ type: "turn.completed", thread_id: initial,
          usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 2 } }));
        const rows = await events();
        expect(rows.find(row => row.source === initial)?.totalTokens).toBe(12);
        expect(rows.reduce((total, row) => total + row.totalTokens, 0)).toBe(41);
      } else if (trigger === "PROFILE_HARVEST") {
        const { recordEmbeddingUsage } = await import("../apps/server/src/modules/project-profile/embedding-client.ts");
        await recordEmbeddingUsage(store, task.id, { model: "fixture-embedding", promptTokens: 7, credentialId: "embedding" });
        const rows = await events();
        expect(rows.find(row => row.phase === "profile_embedding")).toMatchObject({ model: "fixture-embedding", totalTokens: 7 });
        expect(rows.reduce((total, row) => total + row.totalTokens, 0)).toBe(36);
        const range = ["2000-01-01T00:00:00.000Z", "2100-01-01T00:00:00.000Z"] as const;
        expect(await store.listTokenUsageEvents(...range, { credentialId: "embedding" })).toMatchObject([
          { credentialId: "embedding", phase: "profile_embedding", totalTokens: 7 },
        ]);
        expect(await store.listTokenUsageEvents(...range, { credentialId: binding.credentialId }))
          .toMatchObject([{ credentialId: binding.credentialId, totalTokens: 29 }]);
      }
    },
  );

  /**
   * The backfill replays a task's whole log history, so it hits the same
   * split-frame hazard `getLogs` does: one usage JSON frame delivered as two
   * `addLog` calls landing in the same millisecond. Reading the halves out of
   * order yields malformed JSON and no usage event — and because the ingest
   * state row is written straight afterwards, the loss is permanent.
   */
  it("backfills token usage from a frame split across same-millisecond rows", async () => {
    const prisma = await freshPrismaClient();
    const store = new PrismaTaskStore(prisma);
    const task = await store.createTask(createReviewInput({ headSha: "backfill-split",
      payload: { providerResolved: { actual: "custom", credentialId: "current" } } }));
    const frame = `${JSON.stringify({
      type: "turn.completed",
      thread_id: "session-a",
      usage: { input_tokens: 40, output_tokens: 10, total_tokens: 50 },
    })}\n`;
    const split = Math.floor(frame.length / 2);
    // Written directly, bypassing addLog's inline ingestion, so the task looks
    // like one from before the feature shipped: logs but no ingest state.
    const stamp = new Date("2026-08-27T01:00:00.000Z");
    await prisma.agentLog.create({ data: { taskId: task.id, stream: "stdout", message: frame.slice(0, split), timestamp: stamp } });
    await prisma.agentLog.create({ data: { taskId: task.id, stream: "stdout", message: frame.slice(split), timestamp: stamp } });

    await expect(store.backfillTokenUsage()).resolves.toBe(1);

    const range = ["2026-08-27T00:00:00.000Z", "2026-08-27T02:00:00.000Z"] as const;
    const events = await store.listTokenUsageEvents(...range);
    expect(events).toHaveLength(1);
    expect(events[0]!.totalTokens).toBe(50);
    expect(await store.listTokenUsageEvents(...range, { credentialId: "current" })).toEqual([]);
    const launch = await store.createAuditEvent({ source: "system", result: "ok", action: "credential_used",
      projectId: task.project.id, taskId: task.id, credentialId: "legacy" });
    await prisma.$executeRawUnsafe('UPDATE "AuditEvent" SET "createdAt" = $1 WHERE id = $2', new Date("2026-08-26T12:00:00Z"), launch.id);
    expect(await store.listTokenUsageEvents(...range, { credentialId: "legacy" })).toEqual(events);
  });

  it("finalizes an AX question without recording a review or changing the review slot", async () => {
    const store = new PrismaTaskStore(await freshPrismaClient());
    const reviewInput = createReviewInput({ headSha: "a".repeat(40) });
    const runOwner = "recovered-ask-owner";
    const ask = await store.createTask({ ...reviewInput, trigger: "SESSION_ASK", generation: 1,
      command: { kind: "ask", message: "What changed?" }, payload: { runnerRoute: "ax" } });
    await store.updateTask(ask.id, { status: "RUNNING", runOwner });
    const lifecycle = await store.upsertMergeRequestLifecycle({ projectId: 123, mergeRequestIid: 45,
      generation: 1, status: "OPEN", headSha: reviewInput.headSha, containerId: "", workspacePath: "" });

    await expect(store.finalizeMergeRequestReviewTask({ taskId: ask.id, status: "COMPLETED", runOwner: "stale-owner",
      completedAt: new Date().toISOString() })).resolves.toMatchObject({ task: { status: "RUNNING" }, shouldReport: false });
    await expect(store.finalizeMergeRequestReviewTask({ taskId: ask.id, status: "COMPLETED", runOwner,
      completedAt: new Date().toISOString() })).resolves.toMatchObject({ task: { status: "COMPLETED" }, shouldReport: true });
    expect(await store.getMergeRequestLifecycle(123, 45)).toEqual(lifecycle);
    await expect(store.reserveMergeRequestReviewTask(reviewInput)).resolves.toMatchObject({ status: "enqueue" });
  });

  it("clears reviewed head state when a closed lifecycle reopens to a new generation", async () => {
    const prisma = await freshPrismaClient();
    const store = new PrismaTaskStore(prisma);
    const latestStore: LatestHeadTaskStore = store;
    const first = await latestStore.reserveMergeRequestReviewTask(createReviewInput({
      headSha: "sha-reopen",
      lifecycleEventTime: new Date(10_000).toISOString(),
    }));
    await store.updateTask(first.task?.id ?? "", {
      status: "RUNNING",
      startedAt: new Date(20_000).toISOString(),
    });
    await latestStore.finalizeMergeRequestReviewTask({
      taskId: first.task?.id ?? "",
      status: "COMPLETED",
      completedAt: new Date(30_000).toISOString(),
    });
    await store.closeMergeRequestLifecycle(123, 45, { eventTime: new Date(40_000).toISOString() });

    const reopened = await latestStore.reserveMergeRequestReviewTask(createReviewInput({
      headSha: "sha-reopen",
      lifecycleEventTime: new Date(50_000).toISOString(),
    }));

    expect(reopened.status).toBe("enqueue");
    expect(reopened.enqueueTaskId).toBeDefined();
    const lifecycle = await store.getMergeRequestLifecycle(123, 45);
    expect(lifecycle?.generation).toBe(2);
    expect(lifecycle?.lastReviewedSha).toBeUndefined();

    const duplicate = await latestStore.reserveMergeRequestReviewTask(createReviewInput({
      headSha: "sha-reopen",
      lifecycleEventTime: new Date(55_000).toISOString(),
    }));
    expect(duplicate.reason).not.toBe("head_sha_already_reviewed");
  });

  it.each(["prisma"] as const)("advances a %s lifecycle HEAD only while it still records the expected HEAD", async _kind => {
    const store = new PrismaTaskStore(await freshPrismaClient());
    const base = { projectId: 123, mergeRequestIid: 45, generation: 1, containerId: "", workspacePath: "/workspace/prepared", status: "OPEN" as const };
    const created = await store.upsertMergeRequestLifecycle({ ...base, headSha: "sha-a", activeTaskId: "active-task", activeHeadSha: "sha-a" });

    const stale = await store.upsertMergeRequestLifecycle({ ...base, headSha: "sha-b", onlyIfHeadSha: "sha-other" });
    expect(stale).toEqual(created);
    expect(await store.getMergeRequestLifecycle(123, 45)).toEqual(created);

    const advanced = await store.upsertMergeRequestLifecycle({ ...base, headSha: "sha-b", onlyIfHeadSha: "sha-a" });
    expect(advanced).toMatchObject({ headSha: "sha-b", generation: 1, activeTaskId: "active-task", activeHeadSha: "sha-a", status: "OPEN" });
    expect(advanced).not.toHaveProperty("onlyIfHeadSha");
    expect(await store.getMergeRequestLifecycle(123, 45)).toEqual(advanced);
  });

  it("does not overwrite the lifecycle when a webhook wins a conditional reopen", async () => {
    const store = new PrismaTaskStore(await freshPrismaClient());
    const base = { projectId: 123, mergeRequestIid: 45, containerId: "", workspacePath: "", headSha: "sha-a" };
    const reopen = { ...base, generation: 2, status: "OPEN" as const, reopenFromGeneration: 1 };
    await store.upsertMergeRequestLifecycle({ ...base, generation: 1, status: "CLOSED" });
    await expect(store.upsertMergeRequestLifecycle({ ...reopen, headSha: "stale" })).rejects.toThrow("changed before reopening");
    const winner = await store.upsertMergeRequestLifecycle({ ...reopen, activeTaskId: "new-task" });
    expect(winner).toMatchObject({ generation: 2, status: "OPEN", activeTaskId: "new-task" });
    await expect(store.upsertMergeRequestLifecycle(reopen)).rejects.toThrow("changed before reopening");
    expect(await store.getMergeRequestLifecycle(123, 45)).toEqual(winner);
  });

  it("skips a locked terminal host without stalling the rest of the retention batch", async () => {
    const owner: PrismaTaskStoreClient = await freshPrismaClient();
    const store = new PrismaTaskStore(await freshPrismaClient({ truncate: false }));
    const expired = async (headSha: string) => {
      const task = await store.createTask(createReviewInput({ headSha }));
      await store.updateTask(task.id, { status: "COMPLETED", completedAt: new Date(1_000).toISOString() });
      return task.id;
    };
    const opening = await expired("opening");
    const free = await expired("free");
    const cutoff = new Date(500_000).toISOString();
    const sweep = () => store.applyRetention({
      terminalTaskCompletedBefore: cutoff, closedLifecycleClosedBefore: cutoff,
      closedSessionExpiredBefore: cutoff, promptTextCreatedBefore: cutoff, maxLogsPerTask: 100,
    });
    await owner.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM "Task" WHERE id = ${opening} FOR UPDATE`;
      expect((await sweep()).terminalTasksDeleted).toBe(1);
      expect(await store.getTask(opening)).toBeDefined();
      expect(await store.getTask(free)).toBeUndefined();
    });
    expect((await sweep()).terminalTasksDeleted).toBe(1);
    expect(await store.getTask(opening)).toBeUndefined();
  });

  it.each(["task", "agentSession"])("preserves a terminal reopened after listing expired %s rows", async (delegate) => {
    const prisma = await freshPrismaClient();
    const owner = new PrismaTaskStore(prisma);
    const task = await owner.createTask(createReviewInput({ headSha: "retention-race" }));
    const old = new Date(1_000).toISOString();
    const cutoff = new Date(500_000).toISOString();
    await owner.updateTask(task.id, { status: "COMPLETED", completedAt: delegate === "task" ? old : new Date().toISOString() });
    const log = await owner.addLog(task.id, "system", "terminal host");
    const first = await owner.createSession(task.id, "codex", undefined, old);
    await owner.closeSession(task.id, first.id);
    let reopened = false;
    const cleaner = new PrismaTaskStore(stubClient(prisma, {
      methods: { [delegate]: {
        findMany: (read) => async (...args) => {
          const rows = await read(...args);
          if (!reopened && Array.isArray(rows) && rows.length) {
            reopened = true;
            const session = await owner.createSession(task.id, "codex", undefined, new Date(Date.now() + 60_000).toISOString());
            expect(session.id).toBe(first.id);
          }
          return rows;
        },
      } },
    }));
    const result = await cleaner.applyRetention({
      terminalTaskCompletedBefore: cutoff, closedLifecycleClosedBefore: cutoff,
      closedSessionExpiredBefore: cutoff, promptTextCreatedBefore: cutoff, maxLogsPerTask: 100,
    });
    expect(reopened).toBe(true);
    expect(result).toMatchObject({ terminalTasksDeleted: 0, sessionsDeleted: 0 });
    expect(await owner.getTask(task.id)).toMatchObject({ status: "COMPLETED" });
    expect(await owner.getSession(task.id)).toMatchObject({ id: first.id, status: "OPEN" });
    expect(await owner.getLogs(task.id)).toEqual([log]);
  });

  it("applies retention in the Prisma-backed store without deleting active report work", async () => {
    const prisma = await freshPrismaClient();
    const store = new PrismaTaskStore(prisma);
    const oldCompleted = await store.createTask(createReviewInput({ headSha: "old-completed" }));
    const oldPendingReport = await store.createTask(createReviewInput({ headSha: "old-pending-report" }));
    const oldSendingReport = await store.createTask(createReviewInput({ headSha: "old-sending-report" }));
    const oldRetry = await store.createTask(createReviewInput({ headSha: "old-retry" }));
    const active = await store.createTask(createReviewInput({
      headSha: "active-running",
      mergeRequest: createMergeRequest(46),
    }));
    const recentCompleted = await store.createTask(createReviewInput({
      headSha: "recent-completed",
      mergeRequest: createMergeRequest(47),
    }));
    await store.updateTask(oldCompleted.id, {
      status: "COMPLETED",
      completedAt: new Date("2026-04-01T00:00:00.000Z").toISOString(),
      reportStatus: "REPORTED",
    });
    await store.updateTask(oldPendingReport.id, {
      status: "COMPLETED",
      completedAt: new Date("2026-04-01T00:00:00.000Z").toISOString(),
      reportStatus: "PENDING",
    });
    await store.updateTask(oldSendingReport.id, {
      status: "FAILED",
      completedAt: new Date("2026-04-01T00:00:00.000Z").toISOString(),
      reportStatus: "SENDING",
      nextReportAt: new Date("2026-04-02T00:00:00.000Z").toISOString(),
    });
    await store.updateTask(oldRetry.id, {
      status: "FAILED",
      completedAt: new Date("2026-04-01T00:00:00.000Z").toISOString(),
      reportStatus: "RETRY_SCHEDULED",
      nextReportAt: new Date("2026-04-02T00:00:00.000Z").toISOString(),
    });
    await store.updateTask(active.id, {
      status: "RUNNING",
      startedAt: new Date("2026-03-01T00:00:00.000Z").toISOString(),
    });
    await store.updateTask(recentCompleted.id, {
      status: "FAILED",
      completedAt: new Date("2026-05-20T00:00:00.000Z").toISOString(),
    });
    await store.createSession(oldCompleted.id, "codex", "old-token", new Date("2026-04-02T00:00:00.000Z").toISOString());
    await store.closeSession(oldCompleted.id);
    await store.createSession(
      recentCompleted.id,
      "codex",
      "recent-closed-token",
      new Date("2026-05-01T00:00:00.000Z").toISOString(),
    );
    await store.closeSession(recentCompleted.id);
    await store.setSkills(oldCompleted.id, [
      {
        id: "old-skill",
        taskId: oldCompleted.id,
        name: "review",
        source: "global",
        contentHash: "hash",
        content: "Use concise findings.",
        createdAt: new Date("2026-04-01T00:00:00.000Z").toISOString(),
      },
    ]);
    await store.addLog(oldCompleted.id, "stdout", `${JSON.stringify({
      type: "turn.completed",
      thread_id: "retained-thread",
      usage: { input_tokens: 100, output_tokens: 40, total_tokens: 140 },
    })}\n`);
    await store.addLog(oldPendingReport.id, "stdout", "pending report log");
    await store.addLog(oldSendingReport.id, "stdout", "sending report log");
    await store.addLog(oldRetry.id, "stdout", "retry log");
    await store.addLog(active.id, "stdout", "active log 1");
    await store.addLog(active.id, "stdout", "active log 2");
    await store.addLog(active.id, "stderr", "active log 3");
    await store.closeMergeRequestLifecycle(123, 45, {
      eventTime: new Date("2026-04-01T00:00:00.000Z").toISOString(),
    });
    await store.upsertMergeRequestLifecycle({
      projectId: 123,
      mergeRequestIid: 46,
      containerId: "ci-agent-mr-123-46",
      workspacePath: "/tmp/ci-agent/group/project/mr-46",
      headSha: "active-running",
      status: "OPEN",
    });

    const result = await store.applyRetention({
      terminalTaskCompletedBefore: new Date("2026-04-26T00:00:00.000Z").toISOString(),
      closedLifecycleClosedBefore: new Date("2026-04-26T00:00:00.000Z").toISOString(),
      closedSessionExpiredBefore: new Date("2026-05-19T00:00:00.000Z").toISOString(),
      promptTextCreatedBefore: new Date(0).toISOString(),
      maxLogsPerTask: 2,
    });

    expect(result).toEqual({
      terminalTasksDeleted: 1,
      closedLifecyclesDeleted: 1,
      logsDeleted: 2,
      sessionsDeleted: 2,
      skillSnapshotsDeleted: 1,
      promptBlocksDeleted: 0,
      // No cutoff was passed, so the proxy-token sweep was skipped entirely.
      proxyTaskTokensDeleted: 0,
    });
    await expect(store.getTask(oldCompleted.id)).resolves.toBeUndefined();
    await expect(store.getLogs(oldCompleted.id)).resolves.toEqual([]);
    expect((await store.listTokenUsageEvents(
      "1970-01-01T00:00:00.000Z",
      "2100-01-01T00:00:00.000Z",
    )).map(({ totalTokens }) => totalTokens)).toContain(140);
    await expect(store.getSession(oldCompleted.id)).resolves.toBeUndefined();
    await expect(store.getSkills(oldCompleted.id)).resolves.toEqual([]);
    await expect(store.getTask(oldPendingReport.id)).resolves.toMatchObject({ reportStatus: "PENDING" });
    await expect(store.getTask(oldSendingReport.id)).resolves.toMatchObject({ reportStatus: "SENDING" });
    await expect(store.getTask(oldRetry.id)).resolves.toMatchObject({ reportStatus: "RETRY_SCHEDULED" });
    expect((await store.getLogs(oldPendingReport.id)).map((log) => log.message)).toEqual(["pending report log"]);
    expect((await store.getLogs(oldSendingReport.id)).map((log) => log.message)).toEqual(["sending report log"]);
    expect((await store.getLogs(oldRetry.id)).map((log) => log.message)).toEqual(["retry log"]);
    await expect(store.getTask(active.id)).resolves.toMatchObject({ status: "RUNNING" });
    await expect(store.getTask(recentCompleted.id)).resolves.toMatchObject({ status: "FAILED" });
    await expect(store.getSession(recentCompleted.id)).resolves.toBeUndefined();
    expect((await store.getLogs(active.id)).map((log) => log.message)).toEqual(["active log 2", "active log 3"]);
    await expect(store.getMergeRequestLifecycle(123, 45)).resolves.toBeUndefined();
    await expect(store.getMergeRequestLifecycle(123, 46)).resolves.toMatchObject({ status: "OPEN" });
  });

  /**
   * Retention keeps the NEWEST rows. Ranking them by the random UUID decided
   * arbitrarily between rows written in the same millisecond, so the newer of
   * a pair could be deleted — and if the pair was a split JSON frame, the
   * surviving half renders as malformed JSON.
   */
  it("retains the newest logs by insertion order, not by random id", async () => {
    const prisma = await freshPrismaClient();
    const store = new PrismaTaskStore(prisma);
    const task = await store.createTask(createReviewInput({ headSha: "retention-order" }));
    const stamp = new Date("2026-08-27T01:00:00.000Z");
    // All five share a millisecond, so only `sequence` can order them.
    for (let index = 1; index <= 5; index += 1) {
      await prisma.agentLog.create({
        data: { taskId: task.id, stream: "stdout", message: `log ${index}`, timestamp: stamp },
      });
    }

    await store.applyRetention({
      terminalTaskCompletedBefore: new Date("2020-01-01T00:00:00.000Z").toISOString(),
      closedLifecycleClosedBefore: new Date("2020-01-01T00:00:00.000Z").toISOString(),
      closedSessionExpiredBefore: new Date("2020-01-01T00:00:00.000Z").toISOString(),
      promptTextCreatedBefore: new Date(0).toISOString(),
      maxLogsPerTask: 2,
    });

    const kept = (await store.getLogs(task.id)).map((log) => log.message);
    expect(kept).toEqual(["log 4", "log 5"]);
  });

  // 501 tasks and 503 logs written one by one: the minimum that crosses RETENTION_BATCH_SIZE (500) on a real
  // PostgreSQL, which takes longer than the 15 s default (cf. pagedLogTimeoutMs in store-parity.integration.test.ts).
  it("bounds Prisma retention batches while making progress across sweeps", async () => {
    const prisma = await freshPrismaClient();
    const store = new PrismaTaskStore(prisma);
    const terminalTaskIds: string[] = [];
    for (let index = 0; index < 501; index += 1) {
      const task = await store.createTask(createReviewInput({ headSha: `bounded-terminal-${index}` }));
      await store.updateTask(task.id, {
        status: "COMPLETED",
        completedAt: new Date("2026-04-01T00:00:00.000Z").toISOString(),
        reportStatus: "REPORTED",
      });
      terminalTaskIds.push(task.id);
    }
    const active = await store.createTask(createReviewInput({
      headSha: "bounded-active",
      mergeRequest: createMergeRequest(501),
    }));
    await store.updateTask(active.id, {
      status: "RUNNING",
      startedAt: new Date("2026-04-01T00:00:00.000Z").toISOString(),
    });
    for (let index = 1; index <= 503; index += 1) {
      await store.addLog(active.id, "stdout", `bounded active log ${index}`);
    }

    const firstSweep = await store.applyRetention({
      terminalTaskCompletedBefore: new Date("2026-04-26T00:00:00.000Z").toISOString(),
      closedLifecycleClosedBefore: new Date("2026-04-26T00:00:00.000Z").toISOString(),
      closedSessionExpiredBefore: new Date("2026-05-19T00:00:00.000Z").toISOString(),
      promptTextCreatedBefore: new Date(0).toISOString(),
      maxLogsPerTask: 1,
    });

    expect(firstSweep.terminalTasksDeleted).toBe(500);
    expect(firstSweep.logsDeleted).toBe(500);
    await expect(store.getTask(terminalTaskIds[0] ?? "")).resolves.toBeUndefined();
    await expect(store.getTask(terminalTaskIds[500] ?? "")).resolves.toMatchObject({ status: "COMPLETED" });
    expect(await store.getLogs(active.id)).toHaveLength(3);
    expect((await store.getLogs(active.id)).map((log) => log.message)).toContain("bounded active log 503");

    const secondSweep = await store.applyRetention({
      terminalTaskCompletedBefore: new Date("2026-04-26T00:00:00.000Z").toISOString(),
      closedLifecycleClosedBefore: new Date("2026-04-26T00:00:00.000Z").toISOString(),
      closedSessionExpiredBefore: new Date("2026-05-19T00:00:00.000Z").toISOString(),
      promptTextCreatedBefore: new Date(0).toISOString(),
      maxLogsPerTask: 1,
    });

    expect(secondSweep.terminalTasksDeleted).toBe(1);
    expect(secondSweep.logsDeleted).toBe(2);
    await expect(store.getTask(terminalTaskIds[500] ?? "")).resolves.toBeUndefined();
    expect((await store.getLogs(active.id)).map((log) => log.message)).toEqual(["bounded active log 503"]);
  }, 120_000);

  it("reloads Prisma-backed task state after a server restart for startup reconciliation", async () => {
    const prisma = await freshPrismaClient();
    const beforeRestart = new PrismaTaskStore(prisma);
    const task = await beforeRestart.createTask(createReviewInput({ headSha: "restart-sha" }));
    await beforeRestart.updateTask(task.id, {
      status: "COMPLETED",
      completedAt: new Date("2026-05-26T00:00:00.000Z").toISOString(),
      reportStatus: "RETRY_SCHEDULED",
      reportAttempts: 1,
      nextReportAt: new Date("2026-05-26T00:00:10.000Z").toISOString(),
    });
    await beforeRestart.addLog(task.id, "stdout", "persisted log");
    await beforeRestart.createSession(task.id, "codex", "session-token", new Date("2026-05-26T02:00:00.000Z").toISOString());
    await beforeRestart.setSkills(task.id, [
      {
        id: "restart-skill",
        taskId: task.id,
        name: "review",
        source: "global",
        contentHash: "hash",
        content: "Persist this skill.",
        createdAt: new Date("2026-05-26T00:00:00.000Z").toISOString(),
      },
    ]);
    await beforeRestart.upsertMergeRequestLifecycle({
      projectId: 123,
      mergeRequestIid: 45,
      containerId: "ci-agent-mr-123-45",
      workspacePath: "/tmp/ci-agent/group/project/mr-45",
      headSha: "restart-sha",
      activeTaskId: task.id,
      activeHeadSha: "restart-sha",
      status: "OPEN",
    });

    const afterRestart = new PrismaTaskStore(prisma);
    await expect(afterRestart.getTask(task.id)).resolves.toMatchObject({
      id: task.id,
      reportStatus: "RETRY_SCHEDULED",
      nextReportAt: "2026-05-26T00:00:10.000Z",
    });
    expect((await afterRestart.getLogs(task.id)).map((log) => log.message)).toEqual(["persisted log"]);
    await expect(afterRestart.getSession(task.id)).resolves.toMatchObject({ status: "OPEN" });
    await expect(afterRestart.getSkills(task.id)).resolves.toHaveLength(1);

    const queue = { enqueueReportRetry: vi.fn(async (_taskId: string, _delayMs: number) => undefined) };
    await reconcileReportRetries({
      store: afterRestart,
      queue,
      now: new Date("2026-05-26T00:00:00.000Z"),
    });
    expect(queue.enqueueReportRetry).toHaveBeenCalledWith(task.id, 10_000);

    // Enforce reconciliation reads the retained container's labels first; this
    // one carries no credential label, so it is rebuilt credential-less.
    const runner = {
      ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-45"),
      containerLaunch: vi.fn(async () => ({ image: "runner:latest", running: true, labels: {} })),
    };
    await reconcileOpenMergeRequestLifecycles({
      store: afterRestart,
      runner,
      config: loadConfig({ RUNNER_IMAGE: "runner:latest" }),
    });
    expect(runner.ensurePersistentContainer).toHaveBeenCalledWith(expect.objectContaining({
      containerName: "ci-agent-mr-123-45",
      workspaceHostPath: "/tmp/ci-agent/group/project/mr-45",
    }));
  });

  /**
   * The sweep stops at a row ceiling, and `logScanTruncated` is what tells the
   * operator that secrets may remain in the rows it never read. Landing exactly
   * on the ceiling is ambiguous — a page can be full because more rows follow,
   * or because the count divided evenly — so the pair below pins both answers.
   * Without the second case a "just set the flag whenever we hit the ceiling"
   * implementation passes, and warns about truncation that did not happen.
   */
  it("flags a truncated log sweep only when rows were actually left unread", async () => {
    const SECRET = "ceiling-token-value-0000";
    const sweep = async (rowCount: number): Promise<boolean | undefined> => {
      const store = new PrismaTaskStore(await freshPrismaClient(), {
        redactScanMaxLogs: 4,
        redactScanLogPage: 2,
      });
      const task = await store.createTask(createReviewInput());
      for (let index = 0; index < rowCount; index += 1) {
        await store.addLog(task.id, "stdout", `line ${index} ${SECRET}`);
      }
      const redactor = createTaskRedactor({ secrets: [SECRET], patterns: false });
      const result = await store.redactStoredTaskText(task.id, { text: redactor, snapshot: redactor });
      // Guards against a vacuous pass: the sweep must have done its work.
      expect(result.logs).toBe(Math.min(rowCount, 4));
      return result.logScanTruncated;
    };

    // Exactly the ceiling, which is also an exact multiple of the page size.
    await expect(sweep(4)).resolves.toBeFalsy();
    // One row past it: genuinely truncated.
    await expect(sweep(5)).resolves.toBe(true);
  });

  /**
   * The scan ceiling is not a write ceiling. When the source is the shared
   * global directory (any run that degraded to it), another task's CLI rotating a token makes the diff
   * non-empty and then EVERY row matches — so scanning alone would authorise
   * one serial UPDATE per row while `processTask` holds its queue slot open.
   */
  it("stops rewriting logs at the write ceiling and reports the truncation", async () => {
    const SECRET = "write-ceiling-token-value-0000";
    const store = new PrismaTaskStore(await freshPrismaClient(), {
      redactScanMaxLogs: 100,
      redactScanLogPage: 10,
      redactScanMaxLogWrites: 3,
    });
    const task = await store.createTask(createReviewInput());
    for (let index = 0; index < 20; index += 1) {
      await store.addLog(task.id, "stdout", `line ${index} ${SECRET}`);
    }
    const redactor = createTaskRedactor({ secrets: [SECRET], patterns: false });

    const result = await store.redactStoredTaskText(task.id, { text: redactor, snapshot: redactor });

    expect(result.logs).toBe(3);
    expect(result.logScanTruncated).toBe(true);
    // The rows it did reach are genuinely rewritten, so the cap trades
    // completeness for bounded latency rather than doing nothing.
    const messages = (await store.getLogs(task.id)).map((log) => log.message);
    expect(messages.filter((message) => message.includes("[REDACTED]"))).toHaveLength(3);
  });

  it("keeps an AX runtime discovered after the startup snapshot and closes only legacy Sessions", async () => {
    let axTaskId: string | undefined;
    const prisma = stubClient(await freshPrismaClient(), { methods: { agentSession: { findUnique: (original) => async (...args) => {
      const row = await original(...args) as { id: string; taskId: string } | null;
      return axTaskId !== undefined && row?.taskId === axTaskId ? { ...row, axRuntime: { sessionId: row.id } } : row;
    } } } });
    const store = new PrismaTaskStore(prisma);
    const ax = await store.createTask(createReviewInput({ headSha: "ax-startup" }));
    const legacy = await store.createTask(createReviewInput({ headSha: "legacy-startup" }));
    const expires = new Date(Date.now() + 60_000).toISOString();
    await store.createSession(ax.id, "codex", undefined, expires);
    await store.createSession(legacy.id, "codex", undefined, expires);
    axTaskId = ax.id;
    expect(await store.closeOpenSessions()).toEqual([legacy.id]);
    expect((await store.getSession(ax.id))?.status).toBe("OPEN");
    expect((await store.getSession(legacy.id))?.status).toBe("CLOSED");
  });

  it("does not close a replacement Session created after the startup snapshot", async () => {
    let replaced = false;
    const prisma = stubClient(await freshPrismaClient(), { methods: { agentSession: { findUnique: (original) => async (...args) => {
      const row = await original(...args) as { id: string } | null;
      return replaced && row ? { ...row, id: "replacement-session" } : row;
    } } } });
    const store = new PrismaTaskStore(prisma);
    const task = await store.createTask(createReviewInput());
    await store.createSession(task.id, "codex", undefined, new Date(Date.now() + 60_000).toISOString());
    replaced = true;
    expect(await store.closeOpenSessions()).toEqual([]);
    expect((await store.getSession(task.id))?.status).toBe("OPEN");
  });

  describe("§18.8.3 hover index of historical views", () => {
    const hoverSummary = {
      status: "ready" as const,
      source: {},
      headSha: "h",
      newDiagnostics: 0,
      newDiagnosticsOutsideDiff: 0,
      diagnostics: [],
      outsideDiffDiagnostics: [],
      unindexedFiles: [],
      indexedFileIds: ["f1"],
    };
    /** Created GENERATING, then moved to `status` straight in the table, past the store's own deletes. */
    async function createView(prisma: PrismaClientForTest, store: PrismaTaskStore, headSha: string, status: "READY" | "SUPERSEDED" | "CLOSED") {
      const { view } = await store.createReviewView({
        projectId: 7, mergeRequestIid: 3, generation: 1, headSha, baseSha: "b", startSha: "s", reviewTaskId: "r", status: "GENERATING",
      });
      await prisma.reviewView.updateMany({ where: { id: view.id }, data: { status } });
      return view;
    }
    /** A row left from before the transition deleted it: written past the store's guard. */
    async function seedLeftover(prisma: PrismaClientForTest, viewId: string) {
      await prisma.reviewViewHoverIndex.upsert({
        where: { viewId },
        create: { viewId, status: "pending", summaryJson: { ...hoverSummary, status: "pending" } },
        update: {},
      });
      await prisma.reviewViewHoverFile.createMany({ data: [{ viewId, fileId: "f1", dataJson: { tokens: [], diagnostics: [] } }] });
    }

    it("the batched cleanup deletes every SUPERSEDED / CLOSED view's index with its slices, and nothing else", async () => {
      const prisma = await freshPrismaClient();
      const store = new PrismaTaskStore(prisma);
      const historical: string[] = [];
      for (const [index, status] of (["SUPERSEDED", "CLOSED", "SUPERSEDED", "CLOSED", "SUPERSEDED"] as const).entries()) {
        const view = await createView(prisma, store, `old-${index}`, status);
        await seedLeftover(prisma, view.id);
        historical.push(view.id);
      }
      const current = await createView(prisma, store, "current", "READY");
      expect(await store.saveReviewViewHover(current.id, { status: "ready", summary: hoverSummary, files: { f1: { tokens: [], diagnostics: [] } } })).toBe(true);

      expect(await purgeHistoricalReviewViewHovers(store, 2)).toBe(5);
      for (const viewId of historical) {
        expect(await store.getReviewViewHoverSummary(viewId)).toBeUndefined();
        expect(await store.getReviewViewHoverFile(viewId, "f1")).toBeUndefined();
        // The view itself stays until its TTL.
        expect(await store.getReviewView(viewId)).toBeDefined();
      }
      expect((await store.getReviewViewHoverSummary(current.id))?.status).toBe("ready");
      expect(await store.getReviewViewHoverFile(current.id, "f1")).toBeDefined();
      // Idempotent: a later start finds nothing.
      expect(await purgeHistoricalReviewViewHovers(store, 2)).toBe(0);
    });

    it("does not let another connection overwrite an index after rebinding the same view", async () => {
      const prisma = await freshPrismaClient();
      const currentStore = new PrismaTaskStore(prisma);
      const outgoingStore = new PrismaTaskStore(await freshPrismaClient());
      const view = await createView(prisma, currentStore, "h", "READY");
      await currentStore.updateReviewView(view.id, { viewTaskId: "outgoing" });
      const index = { status: "ready" as const, summary: hoverSummary, files: { f1: { tokens: [], diagnostics: [] } } };
      expect(await outgoingStore.saveReviewViewHover(view.id, index, "outgoing")).toBe(true);
      await currentStore.updateReviewView(view.id, { viewTaskId: "replacement" }, { viewTaskId: "outgoing" });
      expect(await currentStore.saveReviewViewHover(view.id, index, "replacement")).toBe(true);

      await expect(Promise.all([
        outgoingStore.saveReviewViewHover(view.id, { ...index, files: {} }, "outgoing"),
        outgoingStore.deleteReviewViewHover(view.id, "outgoing"),
      ])).resolves.toEqual([false, undefined]);
      await expect(currentStore.getReviewViewHoverFile(view.id, "f1")).resolves.toEqual(index.files.f1);
    });

    it("only clears the index as part of a matching regeneration reset", async () => {
      const prisma = await freshPrismaClient();
      const store = new PrismaTaskStore(prisma);
      const view = await createView(prisma, store, "h", "READY");
      await store.updateReviewView(view.id, { viewTaskId: "current" });
      const index = { status: "ready" as const, summary: hoverSummary, files: { f1: { tokens: [], diagnostics: [] } } };
      expect(await store.saveReviewViewHover(view.id, index, "current")).toBe(true);
      const reset = { status: "GENERATING" as const, viewTaskId: null, clearHoverIndex: true };
      await expect(store.updateReviewView(view.id, reset, { viewTaskId: "stale" })).resolves.toBeUndefined();
      await expect(store.getReviewViewHoverFile(view.id, "f1")).resolves.toEqual(index.files.f1);
      await expect(store.updateReviewView(view.id, reset, { viewTaskId: "current" })).resolves.toMatchObject({ status: "GENERATING" });
      await expect(store.getReviewViewHoverFile(view.id, "f1")).resolves.toBeUndefined();
      await expect(store.saveReviewViewHover(view.id, index, "current")).resolves.toBe(false);
    });

    it.each(["upsert", "deleteMany"] as const)("holds the view row lock through a guarded hover index %s", async (method) => {
      const connection = await freshPrismaClient();
      const anotherConnection = await freshPrismaClient();
      const replacement = new PrismaTaskStore(anotherConnection);
      const view = await createView(anotherConnection, replacement, "h", "READY");
      await replacement.updateReviewView(view.id, { viewTaskId: "outgoing" });
      const index = { status: "ready" as const, summary: hoverSummary, files: { f1: { tokens: [], diagnostics: [] } } };
      expect(await replacement.saveReviewViewHover(view.id, index, "outgoing")).toBe(true);
      let entered!: () => void;
      let release!: () => void;
      const atMutation = new Promise<void>(resolve => { entered = resolve; });
      const canFinish = new Promise<void>(resolve => { release = resolve; });
      const outgoing = new PrismaTaskStore(stubClient(connection, { methods: { reviewViewHoverIndex: {
        [method]: original => async (...args) => {
          entered();
          await canFinish;
          return original(...args);
        },
      } } }));
      const mutation = method === "upsert"
        ? outgoing.saveReviewViewHover(view.id, { ...index, files: {} }, "outgoing")
        : outgoing.deleteReviewViewHover(view.id, "outgoing");
      try {
        await Promise.race([atMutation, mutation.then(() => { throw new Error("Index mutation did not reach the barrier"); })]);
        // A non-key UPDATE on the view needs this lock. NOWAIT proves the conflict without a timing guess.
        await expect(anotherConnection.$queryRawUnsafe('SELECT id FROM "ReviewView" WHERE id = $1 FOR NO KEY UPDATE NOWAIT', view.id))
          .rejects.toMatchObject({ code: "P2010", meta: { code: "55P03" } });
      } finally {
        release();
        await mutation;
      }
      await replacement.updateReviewView(view.id, { viewTaskId: "replacement" }, { viewTaskId: "outgoing" });
      expect(await replacement.saveReviewViewHover(view.id, index, "replacement")).toBe(true);
      await expect(replacement.getReviewViewHoverFile(view.id, "f1")).resolves.toEqual(index.files.f1);
    });

    it("regenerates after an index writer holds the parent view beyond the default transaction timeout", async () => {
      const writerDb = await freshPrismaClient();
      const otherDb = await freshPrismaClient();
      const observer = await freshPrismaClient();
      const store = new PrismaTaskStore(otherDb);
      const view = await createView(otherDb, store, "h", "READY");
      await store.updateReviewView(view.id, { viewTaskId: "outgoing" });
      let entered!: () => void;
      let release!: () => void;
      const atWrite = new Promise<void>(resolve => { entered = resolve; });
      const canFinish = new Promise<void>(resolve => { release = resolve; });
      const writer = new PrismaTaskStore(stubClient(writerDb, { methods: { reviewViewHoverIndex: {
        upsert: original => async (...args) => {
          entered();
          await canFinish;
          return original(...args);
        },
      } } }));
      const write = writer.saveReviewViewHover(view.id, { status: "ready", summary: hoverSummary, files: {} }, "outgoing");
      const reset = atWrite.then(() => store.updateReviewView(view.id, {
        status: "GENERATING", viewTaskId: null, clearHoverIndex: true,
      }, { viewTaskId: "outgoing" })).then(value => ({ value }), (error: unknown) => ({ error }));
      try {
        await Promise.race([atWrite, write.then(() => { throw new Error("Index write did not reach the barrier"); })]);
        await vi.waitFor(async () => {
          const [row] = await observer.$queryRawUnsafe<Array<{ blocked: boolean }>>(`SELECT EXISTS (
            SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'
              AND query LIKE 'UPDATE %ReviewView%' AND cardinality(pg_blocking_pids(pid)) > 0
          ) AS blocked`);
          expect(row?.blocked).toBe(true);
        }, { timeout: 4000, interval: 25 });
        // Now the competing UPDATE is already waiting on the old writer.
        await new Promise<void>(resolve => setTimeout(resolve, 5500));
      } finally {
        release();
        await write;
      }
      await expect(reset).resolves.toMatchObject({ value: { status: "GENERATING" } });
      await expect(store.getReviewViewHoverSummary(view.id)).resolves.toBeUndefined();
    }, 30_000);

    it("a transition committed between the guarded write and its commit cannot leave the index behind", async () => {
      let afterCommit: (() => Promise<unknown>) | undefined;
      const prisma = stubClient(await freshPrismaClient(), { transaction: async (run) => {
        const result = await run();
        const hook = afterCommit;
        afterCommit = undefined;
        if (hook) await hook();
        return result;
      } });
      const store = new PrismaTaskStore(prisma);
      const view = await createView(prisma, store, "h", "READY");
      // The view turns SUPERSEDED right after the write commits, its own delete having run before it.
      afterCommit = () => prisma.reviewView.updateMany({ where: { id: view.id }, data: { status: "SUPERSEDED" } });
      expect(await store.saveReviewViewHover(view.id, { status: "pending", summary: { ...hoverSummary, status: "pending" }, files: {} })).toBe(false);
      expect(await store.getReviewViewHoverSummary(view.id)).toBeUndefined();
    });
  });

  /**
   * The whole point of #82 P4-1's store change: `credentialId`, the action set,
   * the time window, the keyset cursor, the order and the page size have to
   * take effect in the query. These two cases used to assert the arguments
   * handed to the fake Prisma client; on PostgreSQL each clause is asserted
   * by the rows it keeps out (consolidation plan 1.4, F4b).
   */
  it("only reads execution receipts for the selected project task IDs", async () => {
    const store = new PrismaTaskStore(await freshPrismaClient());
    const receipt = { source: "system", projectId: 21, action: "execution_receipt", result: "docker" } as const;
    await store.createAuditEvent({ ...receipt, taskId: "first" });
    await store.createAuditEvent({ ...receipt, taskId: "other" });
    const filter = { projectId: 21, actions: ["execution_receipt"] as const };
    expect((await store.listAuditEvents({ ...filter, taskIds: ["first"] })).map(row => row.taskId)).toEqual(["first"]);
    expect(await store.listAuditEvents({ ...filter, taskIds: [] })).toEqual([]);
  });

  it("applies the credential audit filter, cursor, order and page size on PostgreSQL", async () => {
    const prisma = await freshPrismaClient();
    const store = new PrismaTaskStore(prisma);
    const seed = async (createdAt: string, input: { action: AuditAction; credentialId: string }) => {
      const event = await store.createAuditEvent({ source: "console", result: "success", projectId: 0, ...input });
      await prisma.$executeRawUnsafe('UPDATE "AuditEvent" SET "createdAt" = $1 WHERE id = $2', new Date(createdAt), event.id);
      return event.id;
    };
    const beforeWindow = await seed("2025-12-31T23:59:59.999Z", { action: "credential_used", credentialId: "cred-a" });
    const atWindowStart = await seed("2026-01-01T00:00:00.000Z", { action: "credential_used", credentialId: "cred-a" });
    const denied = await seed("2026-01-15T00:00:00.000Z", { action: "credential_denied", credentialId: "cred-a" });
    const otherAction = await seed("2026-01-20T00:00:00.000Z", { action: "credential_bind", credentialId: "cred-a" });
    const otherCredential = await seed("2026-01-20T00:00:00.000Z", { action: "credential_used", credentialId: "cred-b" });
    const cursorTime = "2026-02-02T00:00:00.000Z";
    await seed(cursorTime, { action: "credential_used", credentialId: "cred-a" });
    await seed(cursorTime, { action: "credential_denied", credentialId: "cred-a" });
    const afterCursor = await seed("2026-03-01T00:00:00.000Z", { action: "credential_used", credentialId: "cred-a" });
    const actions = ["credential_used", "credential_denied"] as const;

    // Two rows share the cursor's millisecond; PostgreSQL's own order decides
    // which is the cursor row and which is "strictly older" by id.
    const sameMillisecond = (await store.listAuditEvents({
      credentialId: "cred-a", actions: [...actions], order: "desc", from: cursorTime, to: cursorTime,
    })).map((event) => event.id);
    expect(sameMillisecond).toHaveLength(2);
    const [cursorId, olderAtCursor] = sameMillisecond as [string, string];

    const filter = {
      credentialId: "cred-a",
      actions: [...actions],
      order: "desc" as const,
      from: "2026-01-01T00:00:00.000Z",
      before: { createdAt: cursorTime, id: cursorId },
    };
    const page = (await store.listAuditEvents({ ...filter, limit: 50 })).map((event) => event.id);
    // Newest first; within the cursor's millisecond only the lower id survives.
    expect(page).toEqual([olderAtCursor, denied, atWindowStart]);
    expect(page).not.toContain(otherCredential);
    expect(page).not.toContain(otherAction);
    expect(page).not.toContain(beforeWindow);
    expect(page).not.toContain(afterCursor);
    expect(page).not.toContain(cursorId);
    // The page size reaches the query: the newest two of the three matching rows.
    expect((await store.listAuditEvents({ ...filter, limit: 2 })).map((event) => event.id)).toEqual([olderAtCursor, denied]);
  });

  it("applies no action filter and no page size when the caller asks for neither", async () => {
    const store = new PrismaTaskStore(await freshPrismaClient());
    const own: string[] = [];
    for (const action of ["credential_used", "rerun", "credential_bind"] as const) {
      own.push((await store.createAuditEvent({ source: "console", result: "success", projectId: 0, taskId: "t-1", action })).id);
    }
    const otherTask = (await store.createAuditEvent({ source: "console", result: "success", projectId: 0, taskId: "t-2", action: "rerun" })).id;

    const events = await store.listAuditEvents({ taskId: "t-1", actions: [] });

    // `actions: []` filters nothing: every action of the task comes back.
    expect(new Set(events.map((event) => event.action))).toEqual(new Set(["credential_used", "rerun", "credential_bind"]));
    // No `limit`: every row of the task, and only the task's.
    expect(events.map((event) => event.id).sort()).toEqual([...own].sort());
    expect(events.map((event) => event.id)).not.toContain(otherTask);
  });

  it("keeps previous skills when replacement insert fails", async () => {
    let failNextSkillCreate = false;
    const prisma = stubClient(await freshPrismaClient(), { methods: { skillSnapshot: { createMany: (original) => async (...args) => {
      if (failNextSkillCreate) {
        failNextSkillCreate = false;
        throw new Error("createMany failed");
      }
      return original(...args);
    } } } });
    const store = new PrismaTaskStore(prisma);
    const task = await store.createTask(createReviewInput());
    const original = [
      {
        id: "skill-1",
        taskId: task.id,
        name: "review-style",
        source: "global" as const,
        contentHash: "hash-1",
        content: "Use concise findings.",
        createdAt: new Date(0).toISOString(),
      },
    ];
    const replacement = [
      {
        id: "skill-2",
        taskId: task.id,
        name: "project-style",
        source: "project" as const,
        contentHash: "hash-2",
        content: "Use project rules.",
        createdAt: new Date(1000).toISOString(),
      },
    ];

    await store.setSkills(task.id, original);
    failNextSkillCreate = true;
    await expect(store.setSkills(task.id, replacement)).rejects.toThrow("createMany failed");

    expect(await store.getSkills(task.id)).toEqual(original);
  });

  // #61 adversarial review (minor): the round-trip test in the store contract
  // only writes well-formed arrays, so the validation in promptCompositionFromJson
  // is the single line standing between a corrupted row and PromptCompositionPanel
  // calling `.map` on a non-array — which takes down the whole task-detail page.
  // Without this test that line could be deleted and the suite would stay green.
  it.each([
    ["not an array", "oops"],
    ["null", null],
    ["an object", { id: "x" }],
    ["an array of null", [null]],
    ["an entry missing reason", [{ id: "x", ownedBy: "s", verdict: "available" }]],
    ["an entry with an unknown verdict", [{ id: "x", reason: "r", ownedBy: "s", verdict: "maybe" }]],
    ["an entry with a non-string id", [{ id: 7, reason: "r", ownedBy: "s", verdict: "available" }]],
  ])("drops a malformed skippedBlocks (%s) instead of surfacing it to the panel", async (_label, skippedBlocks) => {
    const prisma = await freshPrismaClient();
    const store = new PrismaTaskStore(prisma);
    const task = await store.createTask(createReviewInput());

    await store.updateTask(task.id, {
      promptComposition: {
        blocks: [{ id: "header", hash: "a".repeat(64) }],
        promptHash: "c".repeat(64),
        feSkillsSnapshotHit: false,
        skippedBlocks,
      } as unknown as NonNullable<Task["promptComposition"]>,
    });

    const reloaded = await store.getTask(task.id);
    // The rest of the composition survives — only the malformed field is
    // dropped, so provenance degrades to "not recorded" rather than vanishing.
    expect(reloaded?.promptComposition?.promptHash).toBe("c".repeat(64));
    expect(reloaded?.promptComposition?.blocks).toHaveLength(1);
    expect(reloaded?.promptComposition).not.toHaveProperty("skippedBlocks");
  });
});

describePrisma("PrismaTaskStore skill packages", () => {
  it("creates, updates and soft-deletes a package with a reserved name", async () => {
    const store = new PrismaTaskStore(await freshPrismaClient());
    const created = await store.createSkillSource({
      name: "go-skills", owner: "alice", ownerUserId: 2, kind: "git", location: "https://g/s.git", ref: "main",
    });
    expect(created).toMatchObject({ name: "go-skills", owner: "alice", status: "active", visibility: "public", ref: "main" });
    await expect(store.createSkillSource({ name: "go-skills", owner: "bob", kind: "git", location: "https://g/b.git" }))
      .rejects.toThrow("已被占用");

    const synced = await store.updateSkillSource("go-skills", {
      currentSha: "a".repeat(40),
      manifest: { skills: [{ name: "r", path: "skills/r/SKILL.md" }], warnings: [] },
      lastSyncedAt: "2026-10-01T00:00:00.000Z",
      clear: ["ref"],
    });
    expect(synced).toMatchObject({ currentSha: "a".repeat(40), lastSyncedAt: "2026-10-01T00:00:00.000Z" });
    expect(synced?.ref).toBeUndefined();
    expect(synced?.manifest?.skills[0]?.name).toBe("r");

    await store.updateSkillSource("go-skills", { deletedAt: new Date().toISOString() });
    expect(await store.getSkillSource("go-skills")).toBeUndefined();
    expect(await store.getSkillSource("go-skills", { includeDeleted: true })).toMatchObject({ name: "go-skills" });
    expect(await store.listSkillSources()).toEqual([]);
    await expect(store.createSkillSource({ name: "go-skills", owner: "bob", kind: "git", location: "https://g/b.git" }))
      .rejects.toThrow("已被占用");

    await store.updateSkillSource("go-skills", { deletedAt: "2020-01-01T00:00:00.000Z" });
    expect(await store.createSkillSource({ name: "go-skills", owner: "bob", kind: "git", location: "https://g/b.git" }))
      .toMatchObject({ owner: "bob" });
  });

  it("purges a package row, soft-deleted or not, with its imports", async () => {
    const store = new PrismaTaskStore(await freshPrismaClient());
    await store.createSkillSource({ name: "gone", owner: "bob", kind: "git", location: "https://g/b.git" });
    await store.addSkillImport({ scopeKind: "user", scopeRef: "2" }, "gone", 2);
    await store.updateSkillSource("gone", { deletedAt: new Date().toISOString() });
    expect((await store.listSkillSources({ includeDeleted: true })).map((source) => source.name)).toEqual(["gone"]);
    expect(await store.deleteSkillSource("gone")).toBe(true);
    expect(await store.deleteSkillSource("gone")).toBe(false);
    expect(await store.listSkillImports([{ scopeKind: "user", scopeRef: "2" }])).toEqual([]);
    expect(await store.createSkillSource({ name: "gone", owner: "alice", kind: "git", location: "https://g/a.git" }))
      .toMatchObject({ owner: "alice" });
  });

  it("round-trips a group package's owning group", async () => {
    const store = new PrismaTaskStore(await freshPrismaClient());
    const created = await store.createSkillSource({
      name: "fe-helpers", owner: "alice", ownerGroupPath: "sample-infra", kind: "git", location: "https://g/h.git",
    });
    expect(created).toMatchObject({ owner: "alice", ownerGroupPath: "sample-infra" });
    expect(created.ownerUserId).toBeUndefined();
    expect(await store.getSkillSource("fe-helpers")).toMatchObject({ ownerGroupPath: "sample-infra" });
    const personal = await store.createSkillSource({ name: "mine", owner: "bob", ownerUserId: 3, kind: "git", location: "https://g/m.git" });
    expect(personal.ownerGroupPath).toBeUndefined();
    expect(personal.marketplaceName).toBeUndefined();
  });

  it("round-trips a marketplace plugin package and restores a soft-deleted one", async () => {
    const store = new PrismaTaskStore(await freshPrismaClient());
    await store.createSkillSource({
      name: "demo-merge-helper", owner: "alice", ownerGroupPath: "sample-infra", marketplaceName: "sample-marketplace", pluginName: "merge-helper",
      kind: "git", location: "https://g/s.git", subdir: "merge-helper",
    });
    expect(await store.getSkillSource("demo-merge-helper")).toMatchObject({ marketplaceName: "sample-marketplace", pluginName: "merge-helper" });
    await store.updateSkillSource("demo-merge-helper", { deletedAt: new Date().toISOString() });
    expect(await store.getSkillSource("demo-merge-helper")).toBeUndefined();
    await store.updateSkillSource("demo-merge-helper", { clear: ["deletedAt"] });
    expect(await store.getSkillSource("demo-merge-helper")).toMatchObject({ pluginName: "merge-helper" });
  });

  it("imports idempotently per scope and cascades on name reuse", async () => {
    const store = new PrismaTaskStore(await freshPrismaClient());
    await store.createSkillSource({ name: "tools", owner: "bob", kind: "git", location: "https://g/t.git" });
    const scope = { scopeKind: "group" as const, scopeRef: "fe/infra" };
    const first = await store.addSkillImport(scope, "tools", 2);
    expect(await store.addSkillImport(scope, "tools", 2)).toMatchObject({ id: first.id });
    expect(await store.listSkillImports([scope])).toHaveLength(1);
    expect(await store.listSkillImports([])).toEqual([]);
    expect(await store.removeSkillImport(scope, "tools")).toBe(true);
    expect(await store.removeSkillImport(scope, "tools")).toBe(false);
  });
});

describePrisma("PrismaTaskStore skill bindings", () => {
  it("stores one row per scope, including a single system row", async () => {
    const store = new PrismaTaskStore(await freshPrismaClient());
    const roles = { review: { skill: "go-skills:go-review", pinnedSha: "a".repeat(40) } };
    await store.putSkillBinding({ scopeKind: "system" }, { roles, extraSkills: [] }, 1);
    await store.putSkillBinding({ scopeKind: "system" }, { roles: {}, extraSkills: [{ remove: "x:y" }] });
    await store.putSkillBinding({ scopeKind: "group", scopeRef: "fe/infra" }, { roles, extraSkills: [] });
    const rows = await store.listSkillBindings([{ scopeKind: "system" }, { scopeKind: "group", scopeRef: "fe/infra" }, { scopeKind: "project", scopeRef: "7" }]);
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.scopeKind === "system")).toMatchObject({ roles: {}, extraSkills: [{ remove: "x:y" }], updatedByUserId: 1 });
    expect(rows.find((row) => row.scopeKind === "group")?.roles).toEqual(roles);
    expect((await store.listAllSkillBindings()).map((row) => row.scopeKind).sort()).toEqual(["group", "system"]);
    expect(await store.deleteSkillBinding({ scopeKind: "group", scopeRef: "fe/infra" })).toBe(true);
    expect(await store.listSkillBindings([])).toEqual([]);
  });
});

defineDependencyStoreContract({
  name: "PrismaTaskStore",
  describeFn: describePrisma,
  createStore: async () => new PrismaTaskStore(await freshPrismaClient()),
});

describePrisma("Profile Harvest quota accounting", () => {
  it("settles a Profile Harvest task once across replicas and rolls back its marker on failure", async () => {
    const first = new PrismaTaskStore(await freshPrismaClient());
    const second = new PrismaTaskStore(await freshPrismaClient({ truncate: false }));
    const project = createReviewInput().project;
    const task = await first.createTask({ trigger: "PROFILE_HARVEST", project, agent: "codex", payload: { existing: true } });
    const month = "2026-11";
    await first.updateProfileHarvestState(project.id, { monthKey: month, monthTokens: 2_147_483_640 });
    await expect(first.settleProfileHarvestTokens(project.id, task.id, month, 40)).rejects.toThrow();
    expect((await first.getTask(task.id))?.payload).toEqual({ existing: true });
    expect((await first.getProfileHarvestState(project.id)).monthTokens).toBe(2_147_483_640);

    await first.updateProfileHarvestState(project.id, { monthTokens: 100 });
    await Promise.all([first, second].map(store => store.settleProfileHarvestTokens(project.id, task.id, month, 40)));
    expect((await first.getProfileHarvestState(project.id)).monthTokens).toBe(140);
    expect((await first.getTask(task.id))?.payload).toEqual({ existing: true, profileHarvestTokensSettled: 40 });

    await first.rollProfileHarvestMonth("2026-12");
    const late = await first.createTask({ trigger: "PROFILE_HARVEST", project, agent: "codex", payload: {}, dedupeSuffix: "old" });
    await second.settleProfileHarvestTokens(project.id, late.id, month, 40);
    expect(await first.getProfileHarvestState(project.id)).toMatchObject({ monthKey: "2026-12", monthTokens: 0 });
    expect((await first.getTask(late.id))?.payload).toEqual({});
  });
});

defineProfileStoreContract({
  name: "PrismaTaskStore",
  describeFn: describePrisma,
  createStore: async () => new PrismaTaskStore(await freshPrismaClient()),
});


describePrisma("Substrate dependency scan receipts", () => {
  it("binds a frozen Go scan to the live claim, original Actor UID and exact commit", async () => {
    const db = await freshPrismaClient();
    const tasks = new PrismaTaskStore(db);
    const runs = new PrismaActorRunStore(db);
    const origin = "https://git.example.test";
    const receipts = new SubstrateDependencyScanReceipts(db, origin);
    const task = await tasks.createTask({
      trigger: "PROFILE_DEPENDENCY_SCAN", agent: "codex", project: { id: 1, pathWithNamespace: "sample/project" },
      payload: { profileDependencyScan: { kind: "symbols" } },
    });
    const claim = { taskId: task.id, runOwner: "owner-A" };
    const resume = { ...claim, runOwner: "owner-B" };
    const previous = "a".repeat(40);
    const input = { targetSha: previous, repositoryUrl: origin + "/sample/project.git", modules: ["example.test/api"] };
    await tasks.updateTask(task.id, { status: "RUNNING", runOwner: claim.runOwner, runClaimUntil: "2100-01-01T00:00:00.000Z" });
    const staged = await receipts.stage(claim, input);
    expect(staged).toMatchObject(input);
    expect(staged).toBeDefined();
    const runId = staged!.runId;
    const actor = { atespace: "ci", name: "scan-actor", uid: randomUUID() };
    await runs.reserve({
      runId, taskId: task.id, actor: { atespace: actor.atespace, name: actor.name },
      actorTemplate: { atespace: "ci", name: "go-symbols" }, planHash: "plan-hash", templateVersion: "v1", targetSha: previous,
    });
    await runs.compareAndSet(runId, 0, { actorUid: actor.uid, state: "starting" });
    expect(await receipts.input(actor)).toEqual(staged);
    expect(await receipts.input({ ...actor, uid: randomUUID() })).toBeUndefined();
    await tasks.updateTask(task.id, { runOwner: resume.runOwner });
    expect(await receipts.input(actor)).toBeUndefined();
    expect(await receipts.stage(claim, input)).toBeUndefined();
    expect(await receipts.staged(resume)).toEqual(staged);
    expect(await receipts.stage(resume, { ...input, targetSha: "b".repeat(40) })).toBeUndefined();
    expect(await receipts.stage(resume, input)).toEqual(staged);
    const result = {
      targetSha: previous, status: "completed" as const,
      files: { "client.go": [{ spec: "example.test/api/v1", name: "List", line: 3 }] },
    };
    expect(await receipts.recordResult(actor, runId, { ...result, targetSha: "b".repeat(40) })).toBe("missing");
    expect(await receipts.recordResult(actor, runId, result)).toBe("accepted");
    expect(await receipts.recordResult(actor, runId, result)).toBe("accepted");
    expect(await receipts.recordResult(actor, runId, { ...result, files: {} })).toBe("conflict");
    expect(await receipts.result(resume, runId)).toEqual(result);
    expect(await receipts.result(claim, runId)).toBeUndefined();
    const scannedAt = "2026-12-11T00:00:00.000Z";
    await tasks.upsertDependencyScanProject({
      projectId: 1, pathWithNamespace: "sample/project", scopeGroup: "sample", visibility: "internal",
      repositoryAccess: "enabled", forkedFromId: null, defaultBranch: "main", manifestStatus: "ok", manifestSha: previous,
      manifestScannedAt: scannedAt, rawDeps: [], resolvedCatalogVersion: null, symbolStatus: null, symbolSha: null,
      symbolScannedAt: null, lastError: null,
    });
    const scan = { symbolStatus: "ok" as const, symbolSha: previous, symbolScannedAt: scannedAt };
    expect(await tasks.replaceDependencySymbolUsage(1, [], scan, { expectedManifestSha: previous, claim })).toBe(false);
    expect(await tasks.replaceDependencySymbolUsage(1, [], scan, { expectedManifestSha: previous, claim: resume })).toBe(true);
    await tasks.updateTask(task.id, { status: "CANCELLED" });
    expect(await tasks.replaceDependencySymbolUsage(1, [], scan, { expectedManifestSha: previous, claim: resume })).toBe(false);
    expect(await receipts.recordResult(actor, runId, result)).toBe("missing");
  });
});

describePrisma("Substrate comparison diff receipts", () => {
  it("accepts exactly one current Actor outcome and publishes into the existing view diff row", async () => {
    const db = await freshPrismaClient();
    const tasks = new PrismaTaskStore(db);
    const runs = new PrismaActorRunStore(db);
    const origin = "https://git.example.test";
    const receipts = new SubstrateViewDiffReceipts(db, origin);
    const project = { id: 7, pathWithNamespace: "sample/project" };
    const mergeRequest = { iid: 9, sourceBranch: "feature", targetBranch: "main" };
    const baseSha = "a".repeat(40);
    const headSha = "b".repeat(40);
    const startSha = baseSha;
    const generation = 1;
    const { view } = await tasks.createReviewView({
      projectId: project.id, mergeRequestIid: mergeRequest.iid, generation, baseSha, startSha, headSha,
      reviewTaskId: "view-review", status: "GENERATING",
    });
    const full = { baseSha, startSha, headSha, files: [], truncated: false };
    await tasks.updateReviewView(view.id, { status: "READY", diff: full });
    const key = `range:${baseSha}..${headSha}`;
    const range = { viewId: view.id, key, fromSha: baseSha, toSha: headSha };
    await tasks.claimReviewViewDiff(range);
    const task = await tasks.createTask({ trigger: "MR_REVIEW_VIEW_HOVER", agent: "codex", project, mergeRequest, generation, headSha,
      payload: { reviewViewDiff: { ...range, reviewTaskId: view.reviewTaskId } } });
    const claim = { taskId: task.id, runOwner: "owner" };
    await tasks.updateTask(task.id, { status: "RUNNING", runOwner: claim.runOwner, runClaimUntil: "2100-01-01T00:00:00.000Z" });
    const value = { fromSha: baseSha, toSha: headSha, full, repositoryUrl: origin + "/sample/project.git" };
    const input = await receipts.stage(claim, value);
    expect(input).toMatchObject(value);
    const runId = input!.runId;
    const actor = { atespace: "ci", name: "view-diff-actor", uid: randomUUID() };
    await runs.reserve({
      runId, taskId: task.id, actor: { atespace: actor.atespace, name: actor.name }, actorTemplate: { atespace: "ci", name: "view-diff" },
      planHash: "plan-hash", templateVersion: "v1", targetSha: headSha,
    });
    await runs.compareAndSet(runId, 0, { actorUid: actor.uid, state: "running" });
    expect(await receipts.input(actor)).toEqual(input);
    const result = { headSha, fromSha: baseSha, toSha: headSha, status: "ready", diff: full, map: {} };
    expect(await receipts.record({ ...actor, uid: randomUUID() }, runId, result)).toBe("missing");
    expect(await receipts.record(actor, runId, { ...result, toSha: "c".repeat(40) })).toBe("invalid");
    await tasks.updateReviewView(view.id, { diff: { ...full, truncated: true } });
    expect(await receipts.record(actor, runId, result)).toBe("missing");
    expect((await tasks.getReviewViewDiff(view.id, key))?.status).toBe("PENDING");
    await tasks.updateReviewView(view.id, { diff: full });
    expect(await receipts.record(actor, runId, result)).toBe("accepted");
    expect(await receipts.record(actor, runId, result)).toBe("accepted");
    expect(await receipts.record(actor, runId, { ...result, status: "failed" })).toBe("conflict");
    expect(await tasks.getReviewViewDiff(view.id, key)).toMatchObject({ status: "READY", diff: full, map: {} });
    expect(await receipts.outcome(claim, runId)).toEqual({ status: "ready", fileCount: 0 });
    await tasks.updateTask(task.id, { status: "CANCELLED" });
    expect(await receipts.record(actor, runId, result)).toBe("missing");
  });
});

describePrisma("Substrate dependency scan index artifacts", () => {
  it("persists only the same live Actor's gzip artifact before it can report a ready index", async () => {
    const db = await freshPrismaClient();
    const tasks = new PrismaTaskStore(db);
    const runs = new PrismaActorRunStore(db);
    const origin = "https://git.example.test";
    const receipts = new SubstrateDependencyScanReceipts(db, origin);
    const task = await tasks.createTask({
      trigger: "PROFILE_DEPENDENCY_SCAN", agent: "codex", project: { id: 1, pathWithNamespace: "sample/project" },
      payload: { profileDependencyScan: { kind: "symbols" } },
    });
    const claim = { taskId: task.id, runOwner: "owner" };
    const targetSha = "a".repeat(40);
    await tasks.updateTask(task.id, { status: "RUNNING", runOwner: claim.runOwner, runClaimUntil: "2100-01-01T00:00:00.000Z" });
    const staged = await receipts.stage(claim, {
      targetSha, repositoryUrl: origin + "/sample/project.git", modules: [], analysis: "typescript",
    });
    expect(staged?.analysis).toBe("typescript");
    const runId = staged!.runId;
    const actor = { atespace: "ci", name: "index-actor", uid: randomUUID() };
    await runs.reserve({
      runId, taskId: task.id, actor: { atespace: actor.atespace, name: actor.name },
      actorTemplate: { atespace: "ci", name: "index-symbols" }, planHash: "plan-hash", templateVersion: "v1", targetSha,
    });
    await runs.compareAndSet(runId, 0, { actorUid: actor.uid, state: "running" });
    const report = { targetSha, analysis: "typescript", status: "completed", index: "ready" } as const;
    const index = gzipSync('{"version":9,"files":{}}');
    expect(await receipts.recordResult(actor, runId, report)).toBe("conflict");
    expect(await receipts.recordIndex({ ...actor, uid: randomUUID() }, runId, targetSha, index)).toBe("missing");
    expect(await receipts.recordIndex(actor, runId, "b".repeat(40), index)).toBe("missing");
    expect(await receipts.recordIndex(actor, runId, targetSha, index)).toBe("accepted");
    expect(await receipts.recordIndex(actor, runId, targetSha, index)).toBe("accepted");
    expect(await receipts.recordIndex(actor, runId, targetSha, gzipSync("different"))).toBe("conflict");
    expect(await receipts.recordResult(actor, runId, report)).toBe("accepted");
    expect(await receipts.result(claim, runId)).toBeUndefined();
    expect(await receipts.indexResult(claim, runId, "typescript")).toEqual({ result: report, index });
    await tasks.updateTask(task.id, { status: "CANCELLED" });
    expect(await receipts.indexResult(claim, runId, "typescript")).toBeUndefined();
  });
});

describePrisma("native bundled TypeScript hover receipts", () => {
  it("rejects a stale view, changed diff, transferred claim or another Actor without changing the stored result", async () => {
    const db = await freshPrismaClient();
    const tasks = new PrismaTaskStore(db);
    const runs = new PrismaActorRunStore(db);
    const origin = "https://git.example.test";
    const receipts = new SubstrateViewHoverReceipts(db, origin, {
      parseInput: (value, origin) => parseSubstrateViewHoverInput(value, origin)
        ?? parseSubstrateViewHoverInput(value, origin, supportsGoHover),
      parseResult: parseSubstrateViewHoverResult,
    });
    const project = { id: 7, pathWithNamespace: "sample/project" };
    const mergeRequest = { iid: 9, sourceBranch: "feature", targetBranch: "main" };
    const baseSha = "a".repeat(40), headSha = "b".repeat(40), generation = 1;
    const diff = { baseSha, startSha: baseSha, headSha, files: [], truncated: false };
    await tasks.upsertMergeRequestLifecycle({ projectId: project.id, mergeRequestIid: mergeRequest.iid,
      generation, headSha, status: "OPEN", containerId: "", workspacePath: "" });
    const { view } = await tasks.createReviewView({ projectId: project.id, mergeRequestIid: mergeRequest.iid, generation,
      baseSha, startSha: baseSha, headSha, reviewTaskId: "review", status: "GENERATING" });
    await tasks.updateReviewView(view.id, { status: "READY", diff, viewTaskId: "view-generator" });
    const task = await tasks.createTask({ trigger: "MR_REVIEW_VIEW_HOVER", agent: "codex", project, mergeRequest, generation, headSha,
      payload: { reviewViewHover: { viewId: view.id, reviewTaskId: "review", viewTaskId: "view-generator" } } });
    const claim = { taskId: task.id, runOwner: "owner" };
    await tasks.updateTask(task.id, { status: "RUNNING", runOwner: claim.runOwner, runClaimUntil: "2100-01-01T00:00:00.000Z" });
    const { runId } = (await receipts.stage(claim, { baseSha, headSha, budgetMs: 1000, maxTokensPerFile: 400, fullFileMaxLines: 0,
      repositoryUrl: origin + "/sample/project.git", targets: [
        { fileId: "file", path: "source.ts", oldPath: null, addedLines: [1], deletedLines: [], lines: [1] },
      ],
    }, diff, "ts"))!;
    const goInput = { baseSha, headSha, budgetMs: 1000, maxTokensPerFile: 400, fullFileMaxLines: 0,
      repositoryUrl: origin + "/sample/project.git", targets: [
        { fileId: "other-file", path: "source.go", oldPath: null, addedLines: [1], deletedLines: [], lines: [1] },
      ],
    };
    const parallel = (await receipts.stage(claim, goInput, diff, "go"))!;
    expect(parallel.runId).not.toBe(runId);
    const actor = { atespace: "ci", name: "view-hover-actor", uid: randomUUID() };
    await runs.reserve({ runId, taskId: task.id, actor, actorTemplate: { atespace: "ci", name: "view-hover" },
      planHash: "plan-hash", templateVersion: "v1", targetSha: headSha });
    await runs.compareAndSet(runId, 0, { actorUid: actor.uid, state: "running" });
    const goActor = { atespace: "ci", name: "view-hover-go-actor", uid: randomUUID() };
    await runs.reserve({ runId: parallel.runId, taskId: task.id, actor: goActor, actorTemplate: { atespace: "ci", name: "view-hover-go" },
      planHash: "go-plan-hash", templateVersion: "go-v1", targetSha: headSha });
    await runs.compareAndSet(parallel.runId, 0, { actorUid: goActor.uid, state: "running" });
    expect(await receipts.input(actor)).toMatchObject({ runId, headSha, baseSha, targets: [{ path: "source.ts" }] });
    expect(await receipts.input(goActor)).toMatchObject({ runId: parallel.runId, headSha, baseSha, targets: [{ path: "source.go" }] });
    const result = { headSha, baseSha, status: "workspace-dependencies-required" };
    expect(await receipts.record({ ...actor, uid: randomUUID() }, runId, result)).toBe("missing");
    expect(await receipts.record(actor, runId, { ...result, baseSha: "c".repeat(40) })).toBe("invalid");
    expect(await receipts.record(goActor, runId, result)).toBe("missing");
    expect(await receipts.record(actor, parallel.runId, result)).toBe("missing");
    const go = { go: { version: "go1.27.1" }, head: { files: { "source.go": { tokens: [] } }, diagnostics: [], unindexed: [] } };
    expect(await receipts.record(goActor, parallel.runId, { ...result, status: "ready", result: go })).toBe("accepted");
    expect(await receipts.read(claim, parallel.runId)).toEqual({ result: { status: "ready", result: go } });
    await tasks.updateReviewView(view.id, { viewTaskId: "newer-generator" });
    expect(await receipts.input(actor)).toBeUndefined();
    await tasks.updateReviewView(view.id, { viewTaskId: "view-generator", diff: { ...diff, truncated: true } });
    expect(await receipts.record(actor, runId, result)).toBe("missing");
    await tasks.updateReviewView(view.id, { diff });
    expect(await receipts.record(actor, runId, result)).toBe("accepted");
    expect(await receipts.record(actor, runId, result)).toBe("accepted");
    expect(await receipts.record(actor, runId, { ...result, status: "failed" })).toBe("conflict");
    expect(await receipts.read(claim, runId)).toEqual({ result: { status: result.status } });
    await tasks.updateTask(task.id, { runOwner: "other-worker" });
    expect(await receipts.record(actor, runId, result)).toBe("missing");
    expect(await receipts.read(claim, runId)).toBeUndefined();
  });
});

describePrisma("Substrate manual review-view explanation scope", () => {
  it("admits only the bound generating comparison and its exact newer view", async () => {
    const db = await freshPrismaClient();
    const tasks = new PrismaTaskStore(db);
    const receipts = new SubstrateReviewReceipts(db);
    const project = { id: 13, pathWithNamespace: "sample/compare" };
    const mergeRequest = { iid: 3, sourceBranch: "topic", targetBranch: "main" };
    const older = "a".repeat(40), newer = "b".repeat(40), baseSha = "c".repeat(40), generation = 1;
    const scope = { projectId: project.id, mergeRequestIid: mergeRequest.iid, generation,
      baseSha, startSha: baseSha, status: "GENERATING" as const };
    const { view: from } = await tasks.createReviewView({ ...scope, headSha: older, reviewTaskId: "older-review" });
    const { view: to } = await tasks.createReviewView({ ...scope, headSha: newer, reviewTaskId: "newer-review" });
    const { comparison } = await tasks.createReviewViewComparison({ projectId: project.id, mergeRequestIid: mergeRequest.iid,
      fromViewId: from.id, toViewId: to.id, kind: "manual", status: "GENERATING" });
    const task = await tasks.createTask({ project, mergeRequest, generation, headSha: newer, agent: "codex",
      trigger: "MR_REVIEW_VIEW_COMPARE", payload: { reviewViewCompare: {
        comparisonId: comparison.id, fromViewId: from.id, toViewId: to.id,
      } } });
    await tasks.updateTask(task.id, { status: "RUNNING", runOwner: "owner", runClaimUntil: "2100-01-01T00:00:00Z" });
    const viewExplanation = { fromId: from.id, toId: to.id,
      text: JSON.stringify({ from: { viewId: from.id }, to: { viewId: to.id, headSha: newer } }) };
    const input = { targetSha: newer, baseSha: newer, targetBranch: "main", repositoryUrl: "https://git.example.test/sample/compare.git",
      prompt: "Explain the saved comparison", outputKind: "view-explanation" as const, viewExplanation };
    expect(await receipts.stageInput(task.id, "owner", task.id, input)).toBe(false);
    await tasks.updateReviewViewComparison(comparison.id, { taskId: task.id });
    expect(await receipts.stageInput(task.id, "owner", task.id, { ...input,
      viewExplanation: { ...viewExplanation, fromId: "unbound" } })).toBe(false);
    expect(await receipts.stageInput(task.id, "owner", task.id, input)).toBe(true);
    const guard = { statuses: ["GENERATING" as const], taskId: task.id, liveRunOwner: "owner" };
    expect(await tasks.updateReviewViewComparison(comparison.id, { status: "FAILED" }, { ...guard, liveRunOwner: "old-owner" })).toBeUndefined();
    expect(await tasks.updateReviewViewComparison(comparison.id, { status: "FAILED" }, guard)).toMatchObject({ status: "FAILED" });
    expect(await receipts.stagedInput(task.id, "owner", task.id)).toBeUndefined();
  });
});

describePrisma("Substrate review-view generation rounds", () => {
  it("keeps multiple immutable receipts under one live generation and isolates their signed results", async () => {
    const db = await freshPrismaClient();
    const tasks = new PrismaTaskStore(db);
    const runs = new PrismaActorRunStore(db);
    const receipts = new SubstrateReviewReceipts(db);
    const project = { id: 15, pathWithNamespace: "sample/view" };
    const mergeRequest = { iid: 18, sourceBranch: "topic", targetBranch: "main" };
    const baseSha = "a".repeat(40), headSha = "b".repeat(40), reviewTaskId = "original-review";
    const { view } = await tasks.createReviewView({ projectId: project.id, mergeRequestIid: mergeRequest.iid,
      generation: 1, baseSha, startSha: baseSha, headSha, status: "GENERATING", reviewTaskId });
    const task = await tasks.createTask({ project, mergeRequest, generation: 1, headSha, agent: "codex", trigger: "MR_REVIEW_VIEW",
      payload: { reviewView: { viewId: view.id, reviewTaskId, coldStart: true } } });
    await tasks.updateTask(task.id, { status: "RUNNING", runOwner: "owner", runClaimUntil: "2100-01-01T00:00:00Z" });
    const input = { targetSha: headSha, baseSha, targetBranch: "main", repositoryUrl: "https://git.example.test/sample/view.git",
      prompt: "Plan the view", outputKind: "view-round" as const, viewRound: { viewId: view.id, attempt: "plan", files: { "plan-manifest.json": "{}" } } };
    const planId = substrateViewRoundRunId(task.id, "plan");
    const groupId = substrateViewRoundRunId(task.id, "group-0");
    await expect(receipts.stageInput(task.id, "owner", planId, input)).resolves.toBe(false);
    await tasks.updateReviewView(view.id, { viewTaskId: task.id });
    await expect(receipts.stageInput(task.id, "owner", groupId, input)).resolves.toBe(false);
    await expect(receipts.stageInput(task.id, "owner", planId, { ...input, baseSha: headSha })).resolves.toBe(false);
    await expect(receipts.stageInput(task.id, "owner", planId, input)).resolves.toBe(true);
    await expect(receipts.stageInput(task.id, "owner", planId, { ...input, prompt: "Different plan" })).resolves.toBe(false);
    const groupInput = { ...input, prompt: "Generate group zero", viewRound: { ...input.viewRound, attempt: "group-0" } };
    await expect(receipts.stageInput(task.id, "owner", groupId, groupInput)).resolves.toBe(true);
    await expect(receipts.stagedInput(task.id, "owner", planId)).resolves.toEqual(input);
    await expect(receipts.stagedInput(task.id, "owner", groupId)).resolves.toEqual(groupInput);

    const actor = { atespace: "ci", name: "view-plan", uid: randomUUID() };
    await runs.reserve({ actor, runId: planId, taskId: task.id, targetSha: headSha, planHash: "test", templateVersion: "test",
      actorTemplate: { atespace: "ci", name: "review-template" } });
    await runs.compareAndSet(planId, 0, { state: "starting", actorUid: actor.uid });
    await expect(receipts.input(actor)).resolves.toEqual({ ...input, runId: planId, actorUid: actor.uid, supportsReviewActivity: true, supportsLiveReviewActivity: true });
    await expect(receipts.input(actor, groupId)).resolves.toBeUndefined();
    const manager = generateKeyPairSync("ed25519");
    const key = manager.publicKey.export({ format: "jwk" }).x!;
    await expect(receipts.bindManagerKey(groupId, actor, key)).resolves.toBe("missing");
    await expect(receipts.bindManagerKey(planId, actor, key)).resolves.toBe("accepted");
    const result = { targetSha: headSha, status: "view-round-completed" as const, answer: "{\"groups\":[]}" };
    const rawBody = Buffer.from(JSON.stringify(result));
    const context = Buffer.from(`ci-agent.substrate.review.result.v1\n${planId}\n${actor.uid}\n`);
    const signature = sign(null, Buffer.concat([context, createHash("sha256").update(rawBody).digest()]), manager.privateKey).toString("base64url");
    const proof = { rawBody, signature };
    await tasks.updateTask(task.id, { runClaimUntil: "2020-01-01T00:00:00Z" });
    await expect(receipts.recordResult(planId, actor, result, proof)).resolves.toBe("missing");
    await tasks.updateTask(task.id, { runOwner: "new-owner", runClaimUntil: "2100-01-01T00:00:00Z" });
    await expect(receipts.stagedInput(task.id, "owner", planId)).resolves.toBeUndefined();
    await expect(receipts.stagedInput(task.id, "new-owner", planId)).resolves.toEqual(input);
    await expect(receipts.recordResult(groupId, actor, result, proof)).resolves.toBe("missing");
    await expect(receipts.recordResult(planId, actor, result, proof)).resolves.toBe("accepted");
    await expect(receipts.recordResult(planId, actor, result, proof)).resolves.toBe("accepted");
    await expect(receipts.result(task.id, planId)).resolves.toEqual(result);
    await expect(receipts.result(task.id, groupId)).resolves.toBeUndefined();
    await tasks.updateReviewView(view.id, { status: "SUPERSEDED" });
    await expect(receipts.stagedInput(task.id, "new-owner", groupId)).resolves.toBeUndefined();
    await expect(receipts.recordResult(planId, actor, result, proof)).resolves.toBe("missing");
  });
});

describePrisma("Substrate early view dependency prewarm", () => {
  it("yields to live native reviews on shared Workers until allocation or claim expiry", async () => {
    const db = await freshPrismaClient();
    const tasks = new PrismaTaskStore(db);
    const receipts = new SubstrateViewPrewarmReceipts(db, "https://git.example.test");
    const project = { id: 114, pathWithNamespace: "sample/priority" };
    const headSha = "a".repeat(40);
    const review = await tasks.createTask({ project, generation: 1, agent: "codex", headSha,
      mergeRequest: { iid: 3, sourceBranch: "topic", targetBranch: "main" },
      trigger: "MR_ASSIGNED_REVIEW", payload: { runnerSubstrateReview: true } });
    const waiting = () => receipts.hasWaitingReview([project.id]);
    await tasks.updateTask(review.id, { status: "RUNNING", runOwner: "worker", runClaimUntil: "2100-01-01T00:00:00Z" });
    await expect(waiting()).resolves.toBe(true);
    await expect(receipts.hasWaitingReview([115])).resolves.toBe(false);
    const runs = new PrismaActorRunStore(db);
    await runs.reserve({ runId: review.id, taskId: review.id, targetSha: headSha, actor: { atespace: "ci", name: "primary" },
      actorTemplate: { atespace: "ci", name: "review" }, planHash: "test", templateVersion: "test" });
    await runs.compareAndSet(review.id, 0, { state: "starting", actorUid: randomUUID() });
    await expect(waiting()).resolves.toBe(true);
    await tasks.updateTask(review.id, { runClaimUntil: "2000-01-01T00:00:00Z" });
    await expect(waiting()).resolves.toBe(false);
    await tasks.updateTask(review.id, { runClaimUntil: "2100-01-01T00:00:00Z" });
    await runs.compareAndSet(review.id, 1, { state: "running" });
    await expect(waiting()).resolves.toBe(false);
  });

  it("builds a browser-only store once without an earlier hover task or enabled review view", async () => {
    const db = await freshPrismaClient();
    const tasks = new PrismaTaskStore(db);
    const receipts = new SubstrateViewPrewarmReceipts(db, "https://git.example.test");
    const project = { id: 113, pathWithNamespace: "sample/visual" };
    const mergeRequest = { iid: 3, sourceBranch: "topic", targetBranch: "main" };
    const headSha = "a".repeat(40), baseSha = "b".repeat(40), startSha = "c".repeat(40);
    const review = await tasks.createTask({ project, mergeRequest, generation: 1, agent: "codex", headSha,
      trigger: "MR_ASSIGNED_REVIEW", payload: { runnerSubstrateReview: true, substrateVisualVerification: "enabled" } });
    await tasks.updateProjectSettings(project.id, { reviewViewMode: "off" }, 31);
    await tasks.upsertMergeRequestLifecycle({ projectId: project.id, mergeRequestIid: mergeRequest.iid, generation: 1,
      status: "OPEN", headSha, containerId: "", workspacePath: "" });
    await tasks.updateTask(review.id, { status: "RUNNING", runOwner: "worker", runClaimUntil: "2100-01-01T00:00:00Z" });
    const claim = { taskId: review.id, runOwner: "worker" };
    await expect(receipts.reviewStoreRetryAfter({ ...claim, runOwner: "lost" }, review)).resolves.toBeUndefined();
    const key = await receipts.reviewStoreRetryAfter(claim, review);
    expect(key).toBe("initial");
    const config = loadConfig({ RUNNER_IMAGE: "runner:latest", REVIEW_VIEW_HOVER_ENABLED: "true" });
    const enqueue = vi.fn(async (_id: string) => {});
    const port = taskEnqueuePort({ store: tasks, enqueue });
    const build = () => moduleRetryReviewStore({ store: tasks, config }, port, review, { baseSha, startSha }, key!, new AbortController().signal);
    await Promise.all([build(), build()]);
    expect(enqueue).toHaveBeenCalledOnce();
    expect(await tasks.getTask(enqueue.mock.calls[0]![0])).toMatchObject({ payload: { reviewViewHover: {
      reviewTaskId: review.id, prewarm: { baseSha, startSha, reviewStoreOnly: true } } } });
    await expect(receipts.reviewStoreRetryAfter(claim, review)).resolves.toBeUndefined();
  });

  it("publishes separate browser stores for identical refs across MRs and reopens, and reuses each within its generation", async () => {
    const db = await freshPrismaClient();
    const tasks = new PrismaTaskStore(db), runs = new PrismaActorRunStore(db);
    const origin = "https://git.example.test", project = { id: 115, pathWithNamespace: "sample/visual" };
    const receipts = new SubstrateViewPrewarmReceipts(db, origin), cache = new SubstrateHoverPreparedCache(db);
    const pin = (name: string, digest: string) => "registry.test/" + name + "@sha256:" + digest.repeat(64);
    const common = { project, workerSelector: { pool: "test" }, resources: { cpuMillicores: 1000, memoryBytes: 1073741824 } };
    const recipe = (task: Task) => reviewStoreFor(task, { ...common, reviewOrigin: "https://review.example.test",
      images: { codex: pin("codex", "1"), checkout: pin("checkout", "2"), manager: pin("manager", "3") },
      model: { provider: "codex-native-oauth" }, playwright: { image: pin("browser", "4"), codexImage: pin("browser-codex", "5"),
        previewOrigin: "http://127.0.0.1:4173", preparedVueStore: true } }, { ...common, language: "vue",
      viewHoverOrigin: "https://review.example.test", gitlabReadCredentialUri: "ate-secret://provider/example/read",
      vueRegistry: "https://packages.example.test", durableVueCache: { preparerDigest: "f".repeat(64) },
      image: pin("dev-agent-substrate-vue-hover-durable", "6") }, "ci", origin)!;
    const headSha = "a".repeat(40), baseSha = "b".repeat(40), startSha = "c".repeat(40);
    const dependencyDigest = "d".repeat(64), templateUid = randomUUID();
    const live = { status: "RUNNING" as const, runOwner: "worker", runClaimUntil: "2100-01-01T00:00:00Z" };
    for (const [iid, generation] of [[3, 1], [4, 1], [4, 2]] as const) {
      const lifecycle = { projectId: project.id, mergeRequestIid: iid, headSha, containerId: "", workspacePath: "" };
      if (generation === 2) await tasks.upsertMergeRequestLifecycle({ ...lifecycle, status: "CLOSED", generation: 1 });
      await tasks.upsertMergeRequestLifecycle({ ...lifecycle, status: "OPEN", generation });
      const source = { project, agent: "codex" as const, generation, headSha, mergeRequest: { iid, sourceBranch: "topic", targetBranch: "main" } };
      const review = async () => {
        const row = await tasks.createTask({ ...source, trigger: "SLASH_REVIEW", dedupeSuffix: randomUUID(),
          payload: { runnerSubstrateReview: true, substrateVisualVerification: "enabled",
            providerResolved: { actual: "custom", gateway: "codex-native-oauth", model: "fixture", credentialId: "fixture" } } });
        return tasks.updateTask(row.id, live);
      };
      const parent = await review();
      const producer = await tasks.createTask({ ...source, trigger: "MR_REVIEW_VIEW_HOVER", dedupeSuffix: "prewarm",
        payload: { reviewViewHover: { reviewTaskId: parent.id, prewarm: { baseSha, startSha, reviewStoreOnly: true } } } });
      await tasks.updateTask(producer.id, live);
      const claim = { taskId: producer.id, runOwner: live.runOwner };
      const input = { language: "vue" as const, baseSha, startSha, headSha };
      const { runId } = (await receipts.stage(claim, { ...input, budgetMs: 30_000, repositoryUrl: origin + "/sample/visual.git" }, "reviewVue"))!;
      const actor = { atespace: "ci", name: "store-" + iid + "-" + generation, uid: randomUUID() };
      const { imageDigest, preparerDigest, networkDigest, template, templateVersion } = recipe(parent);
      await runs.reserve({ runId, taskId: producer.id, actor, targetSha: headSha, actorTemplate: template.metadata, templateVersion, planHash: "test" });
      await runs.compareAndSet(runId, 0, { state: "running", actorUid: actor.uid });
      await expect(receipts.record(actor, runId, { headSha, baseSha, startSha, status: "prewarmed", preparedRoots: 1, dependencyDigest })).resolves.toBe("accepted");
      const scope = { ...input, projectId: project.id, projectPath: project.pathWithNamespace, dependencyDigest, imageDigest, preparerDigest, networkDigest };
      const intent = await cache.reserve({ key: hoverPreparedCacheKey(scope), atespace: actor.atespace, sourceRunId: runId,
        sourceActorName: actor.name, sourceActorUid: actor.uid, templateUid, expiresAt: new Date("2099-01-01T00:00:00Z") });
      expect(intent?.sourceRunId).toBe(runId);
      const metadata = { atespace: actor.atespace, name: intent!.tagName, uid: randomUUID(), version: "1" };
      await expect(cache.recordReadyForClaim({ ...claim, runId, scope }, actor.uid, { metadata, sourceActor: actor, scope: 1,
        status: { actorTemplateUid: templateUid, snapshot: { uuid: randomUUID(), generation: 1, owner: 2, fidelity: 1, durableSnapshot: { state: 2 } } },
      })).resolves.toBe(true);
      await tasks.updateTask(producer.id, { status: "COMPLETED" });
      const rerun = await review();
      await expect(waitForReviewStore({ receipts, cache, recipe }, recipe(rerun), rerun,
        { runOwner: live.runOwner, baseSha, startSha }, templateUid, new AbortController().signal)).resolves.toMatchObject({ uid: metadata.uid });
    }
  });

  it("binds the pre-view receipt to the source review and exact live pin across claims", async () => {
    const db = await freshPrismaClient();
    const tasks = new PrismaTaskStore(db);
    const runs = new PrismaActorRunStore(db);
    const origin = "https://git.example.test";
    const receipts = new SubstrateViewPrewarmReceipts(db, origin);
    const project = { id: 111, pathWithNamespace: "sample/prewarm" };
    const mergeRequest = { iid: 2, sourceBranch: "topic", targetBranch: "main" };
    const generation = 1;
    const headSha = "a".repeat(40), baseSha = "b".repeat(40), startSha = "c".repeat(40);
    const source = await tasks.createTask({ project, mergeRequest, generation, agent: "codex", headSha,
      trigger: "MR_ASSIGNED_REVIEW", payload: {} });
    const task = await tasks.createTask({ project, mergeRequest, generation, agent: "codex", headSha,
      trigger: "MR_REVIEW_VIEW_HOVER", dedupeSuffix: "prewarm", payload: { reviewViewHover: { reviewTaskId: source.id, prewarm: { baseSha, startSha } } } });
    await tasks.upsertMergeRequestLifecycle({ projectId: project.id, mergeRequestIid: mergeRequest.iid, generation,
      status: "OPEN", headSha, containerId: "", workspacePath: "" });
    await tasks.updateTask(task.id, { status: "RUNNING", runOwner: "owner", runClaimUntil: "2100-01-01T00:00:00Z" });
    const claim = { taskId: task.id, runOwner: "owner" };
    const input = { language: "go" as const, headSha, baseSha, startSha, budgetMs: 30_000, repositoryUrl: `${origin}/sample/prewarm.git` };
    await expect(receipts.stage({ ...claim, runOwner: "stale" }, input)).resolves.toBeUndefined();
    await expect(receipts.stage(claim, { ...input, startSha: baseSha })).resolves.toBeUndefined();
    const saved = (await receipts.stage(claim, input, "go"))!;
    const vueWarm = (await receipts.stage(claim, { ...input, language: "vue" }, "vue"))!;
    expect(vueWarm.runId).not.toBe(saved.runId);
    await expect(receipts.stage(claim, { ...input, language: "vue" }, "go")).resolves.toBeUndefined();
    expect(saved).toMatchObject({ ...input, mode: "prewarm" });
    await expect(receipts.stage(claim, { ...input, language: "vue" }, "go")).resolves.toBeUndefined();
    const vueActor = { atespace: "ci", name: "warm-vue", uid: randomUUID() };
    await runs.reserve({ actor: vueActor, runId: vueWarm.runId, taskId: task.id, targetSha: headSha, planHash: "test",
      templateVersion: "test", actorTemplate: { atespace: "ci", name: "warm-vue-template" } });
    await runs.compareAndSet(vueWarm.runId, 0, { state: "running", actorUid: vueActor.uid });
    await expect(receipts.input(vueActor)).resolves.toEqual(vueWarm);
    const actor = { atespace: "ci", name: "warm", uid: randomUUID() };
    await runs.reserve({ actor, runId: saved.runId, taskId: task.id, targetSha: headSha, planHash: "test", templateVersion: "test",
      actorTemplate: { atespace: "ci", name: "warm-template" } });
    await runs.compareAndSet(saved.runId, 0, { state: "starting", actorUid: actor.uid });
    await expect(receipts.input(actor)).resolves.toEqual(saved);
    await expect(receipts.input({ ...actor, uid: randomUUID() })).resolves.toBeUndefined();
    const dependencyDigest = "d".repeat(64);
    const outcome = { headSha, baseSha, startSha, status: "prewarmed", preparedRoots: 2, dependencyDigest };
    await tasks.updateTask(task.id, { runOwner: "reclaimed", runClaimUntil: "2100-01-01T00:00:00Z" });
    await expect(receipts.record(actor, saved.runId, outcome)).resolves.toBe("missing");
    const reclaimed = { ...claim, runOwner: "reclaimed" };
    await expect(receipts.stage(reclaimed, { ...input, budgetMs: 20_000 }, "go")).resolves.toEqual(saved);
    await expect(receipts.stage(reclaimed, { ...input, language: "vue" }, "vue")).resolves.toEqual(vueWarm);
    await expect(receipts.record(vueActor, saved.runId, outcome)).resolves.toBe("missing");
    const partial = { headSha, baseSha, startSha, status: "partial", preparedRoots: 1, vueFailure: "base-registry" };
    await expect(receipts.record(actor, saved.runId, partial)).resolves.toBe("invalid");
    await expect(receipts.record(vueActor, vueWarm.runId, { ...partial, vueFailure: "private path" })).resolves.toBe("invalid");
    await expect(receipts.record(vueActor, vueWarm.runId, { ...outcome, vueFailure: "base-timeout" })).resolves.toBe("invalid");
    await expect(receipts.record(vueActor, vueWarm.runId, { ...outcome, dependencyDigest: "0".repeat(64) })).resolves.toBe("accepted");
    await expect(receipts.record(actor, saved.runId, { ...outcome, startSha: baseSha })).resolves.toBe("invalid");
    await expect(receipts.record(actor, saved.runId, outcome)).resolves.toBe("accepted");
    await expect(receipts.record(actor, saved.runId, outcome)).resolves.toBe("accepted");
    await expect(receipts.record(actor, saved.runId, { ...outcome, preparedRoots: 3 })).resolves.toBe("conflict");
    await expect(receipts.read(reclaimed, saved.runId)).resolves.toEqual({ result: { status: "prewarmed", preparedRoots: 2, dependencyDigest } });

    const cache = new SubstrateHoverPreparedCache(db);
    const scope = { projectId: project.id, projectPath: project.pathWithNamespace, language: "go" as const,
      baseSha, startSha, headSha, dependencyDigest, imageDigest: "1".repeat(64), preparerDigest: "2".repeat(64), networkDigest: "3".repeat(64) };
    const key = hoverPreparedCacheKey(scope), templateUid = randomUUID();
    const intent = (await cache.reserve({ key, atespace: actor.atespace, sourceRunId: saved.runId,
      sourceActorName: actor.name, sourceActorUid: actor.uid, templateUid, expiresAt: new Date("2099-01-01T00:00:00Z") }))!;
    const tag = { metadata: { atespace: actor.atespace, name: intent.tagName, uid: randomUUID(), version: "1" },
      sourceActor: actor, scope: 1, status: { actorTemplateUid: templateUid,
        snapshot: { uuid: randomUUID(), generation: 1, owner: 2, fidelity: 1, durableSnapshot: { state: 2 } } } };
    await runs.compareAndSet(saved.runId, 1, { state: "running", actorUid: actor.uid });
    await expect(cache.recordReadyForClaim({ ...claim, scope, runId: saved.runId }, actor.uid, tag)).resolves.toBe(false);
    await expect(cache.recordReadyForClaim({ ...reclaimed, scope, runId: saved.runId }, actor.uid, tag)).resolves.toBe(true);
    await expect(receipts.stage(reclaimed, input, "reviewVue")).resolves.toBeUndefined();
    const storeWarm = (await receipts.stage(reclaimed, { ...input, language: "vue" }, "reviewVue"))!;
    expect(storeWarm.runId).not.toBe(vueWarm.runId);
    const storeActor = { atespace: "ci", name: "review-warm", uid: randomUUID() };
    await runs.reserve({ actor: storeActor, runId: storeWarm.runId, taskId: task.id, targetSha: headSha, planHash: "test",
      templateVersion: "test", actorTemplate: { atespace: "ci", name: "review-store-template" } });
    await runs.compareAndSet(storeWarm.runId, 0, { state: "running", actorUid: storeActor.uid });
    await expect(receipts.record(vueActor, storeWarm.runId, outcome)).resolves.toBe("missing");
    await expect(receipts.record(storeActor, storeWarm.runId, outcome)).resolves.toBe("accepted");
    const reviewScope = { ...scope, language: "vue" as const };
    const reviewIntent = (await cache.reserve({ key: hoverPreparedCacheKey(reviewScope), atespace: storeActor.atespace,
      sourceRunId: storeWarm.runId, sourceActorName: storeActor.name, sourceActorUid: storeActor.uid, templateUid,
      expiresAt: new Date("2099-01-01T00:00:00Z") }))!;
    const reviewTag = { ...tag, sourceActor: storeActor, metadata: { ...tag.metadata, name: reviewIntent.tagName, uid: randomUUID() } };
    await expect(cache.recordReadyForClaim({ ...reclaimed, scope: reviewScope, runId: storeWarm.runId }, storeActor.uid, reviewTag)).resolves.toBe(true);
    const reviewClaim = { taskId: source.id, runOwner: "review" };
    await tasks.updateTask(source.id, { status: "RUNNING", runOwner: "review", runClaimUntil: "2100-01-01T00:00:00Z" });
    await expect(receipts.reviewStorePending(reviewClaim, input)).resolves.toBe("preparing");
    await expect(receipts.reviewStorePending({ ...reviewClaim, runOwner: "stale" }, input)).resolves.toBeUndefined();
    await expect(receipts.reviewStorePending(reviewClaim, { ...input, startSha: baseSha })).resolves.toBeUndefined();
    await expect(receipts.reviewStoreDigest(reviewClaim, input, templateUid)).resolves.toBeUndefined();
    await tasks.updateTask(task.id, { status: "COMPLETED" });
    await expect(receipts.reviewStorePending(reviewClaim, input)).resolves.toBeUndefined();
    await expect(receipts.reviewStoreDigest(reviewClaim, input, templateUid)).resolves.toBe(dependencyDigest);
    await expect(receipts.reviewStoreDigest(reviewClaim, input, randomUUID())).resolves.toBeUndefined();
    await expect(receipts.reviewStoreDigest(reviewClaim, { ...input, startSha: baseSha }, templateUid)).resolves.toBeUndefined();
    await expect(receipts.reviewStoreDigest({ ...reviewClaim, runOwner: "stale" }, input, templateUid)).resolves.toBeUndefined();
    // A second review of the same head consumes the valid Tag. After expiry
    // concurrent callers elect one browser-only retry, never another ordinary job.
    const config = loadConfig({ RUNNER_IMAGE: "runner:latest", REVIEW_VIEW_HOVER_ENABLED: "true" });
    await tasks.updateProjectSettings(project.id, { reviewViewMode: "on" }, 31);
    const enqueue = vi.fn(async (_id: string) => {});
    const port = taskEnqueuePort({ store: tasks, enqueue });
    const retry = moduleRetryReviewStore.bind(undefined, { store: tasks, config }, port);
    const recipe = { imageDigest: scope.imageDigest, preparerDigest: scope.preparerDigest, networkDigest: scope.networkDigest } as ReviewStoreRecipe;
    const next = async () => {
      const row = await tasks.createTask({ project, mergeRequest, generation, agent: "codex", headSha, dedupeSuffix: randomUUID(),
        trigger: "SLASH_REVIEW", payload: { runnerSubstrateReview: true, substrateVisualVerification: "enabled" } });
      await tasks.updateTask(row.id, { status: "RUNNING", runOwner: "current", runClaimUntil: "2100-01-01T00:00:00Z" });
      return (await tasks.getTask(row.id))!;
    };
    const rerun = await next(), competitor = await next();
    const owner = { runOwner: "current", taskId: rerun.id };
    const consume = () => waitForReviewStore({ receipts, cache, retry, recipe: () => recipe }, recipe, rerun,
      { ...owner, baseSha, startSha }, templateUid, new AbortController().signal);
    await expect(consume()).resolves.toMatchObject({ uid: reviewTag.metadata.uid });
    expect(enqueue).not.toHaveBeenCalled();
    await db.substrateHoverCache.updateMany({ where: { key: hoverPreparedCacheKey(reviewScope) }, data: { expiresAt: new Date(0) } });
    await expect(receipts.reviewStoreDigest(owner, input, templateUid)).resolves.toBeUndefined();
    await expect(receipts.reviewStoreRetryAfter({ ...owner, runOwner: "lost" }, rerun)).resolves.toBeUndefined();
    await expect(receipts.reviewStoreRetryAfter(owner, competitor)).resolves.toBeUndefined();
    await expect(receipts.reviewStoreRetryAfter(owner, { ...rerun, generation: 2 })).resolves.toBeUndefined();
    await expect(receipts.reviewStoreRetryAfter(owner, rerun)).resolves.toBe(task.id);
    await Promise.all([consume(), consume()]);
    expect(enqueue).toHaveBeenCalledOnce();
    const retryId = enqueue.mock.calls[0]![0];
    expect(await tasks.getTask(retryId)).toMatchObject({ status: "PENDING", payload: { reviewViewHover: {
      reviewTaskId: rerun.id, prewarm: { baseSha, startSha, reviewStoreOnly: true } } } });
    const other = { ...owner, taskId: competitor.id };
    await expect(receipts.reviewStoreRetryAfter(other, competitor)).resolves.toBeUndefined();
    await tasks.updateTask(retryId, { status: "RUNNING", runOwner: "preparing", runClaimUntil: "2100-01-01T00:00:00Z" });
    await expect(receipts.reviewStoreRetryAfter(other, competitor)).resolves.toBeUndefined();
    await expect(receipts.reviewStorePending(owner, input)).resolves.toBe("starting");
    await expect(receipts.reviewStorePending(other, input)).resolves.toBeUndefined();
    await tasks.updateTask(retryId, { status: "COMPLETED" }); // no dedicated receipt
    await expect(receipts.reviewStoreRetryAfter(owner, rerun)).resolves.toBeUndefined();
    await expect(receipts.reviewStoreRetryAfter(other, competitor)).resolves.toBe(retryId);
    // A missed 20s decision window can skip the original producer entirely.
    // A same-parent retry is allowed only before a dedicated attempt.
    const missed = await tasks.createTask({ project, mergeRequest, generation, headSha, agent: "codex",
      trigger: "MR_REVIEW_VIEW_HOVER", dedupeSuffix: "skipped",
      payload: { reviewViewHover: { reviewTaskId: competitor.id, prewarm: { baseSha, startSha } } } });
    await tasks.updateTask(missed.id, { status: "COMPLETED" });
    await expect(receipts.reviewStoreRetryAfter(other, competitor)).resolves.toBe(missed.id);
    await tasks.updateTask(missed.id, { payload: { ...(missed.payload as object), substrateReviewPrewarmVue: { input: {} } } });
    await expect(receipts.reviewStoreRetryAfter(other, competitor)).resolves.toBeUndefined();
    await expect(createReviewViewHoverPrewarmTask({ tasks: port, review: rerun, baseSha, startSha })).resolves.toBeUndefined();

    const { view } = await tasks.createReviewView({ projectId: project.id, mergeRequestIid: mergeRequest.iid, generation,
      headSha, baseSha, startSha, reviewTaskId: source.id, status: "GENERATING" });
    const diff = { headSha, baseSha, startSha, files: [], truncated: false };
    await tasks.updateReviewView(view.id, { status: "READY", diff, viewTaskId: "generator" });
    const hover = await tasks.createTask({ project, mergeRequest, generation, headSha, agent: "codex", trigger: "MR_REVIEW_VIEW_HOVER",
      dedupeSuffix: "published", payload: { reviewViewHover: { viewId: view.id, reviewTaskId: source.id, viewTaskId: "generator" } } });
    const borrowedClaim = { taskId: hover.id, runOwner: "borrower" };
    await tasks.updateTask(hover.id, { status: "RUNNING", runOwner: borrowedClaim.runOwner, runClaimUntil: "2100-01-01T00:00:00Z" });
    const hoverReceipts = new SubstrateViewHoverReceipts(db, origin, {
      parseInput: (value, origin) => parseSubstrateViewHoverInput(value, origin, supportsGoHover), parseResult: parseSubstrateViewHoverResult,
    });
    const borrower = (await hoverReceipts.stage(borrowedClaim, { ...input, maxTokensPerFile: 100, fullFileMaxLines: 0,
      targets: [{ fileId: "changed", path: "native.go", oldPath: null, lines: [1], addedLines: [1], deletedLines: [] }],
    }, diff))!;
    await expect(hoverReceipts.preparedDependencyDigest(borrowedClaim, borrower.runId, "go", { ...diff, startSha: baseSha })).resolves.toBeUndefined();
    await expect(hoverReceipts.preparedDependencyDigest(borrowedClaim, borrower.runId, "go", diff)).resolves.toBe(dependencyDigest);
    const second = { atespace: actor.atespace, name: "cache-borrower", uid: randomUUID() };
    await runs.reserve({ actor: second, runId: borrower.runId, taskId: hover.id, targetSha: headSha,
      planHash: "test", templateVersion: "test", actorTemplate: { atespace: "ci", name: "warm-template" }, sourceCache: await cache.get(key, templateUid) });
    await runs.compareAndSet(borrower.runId, 0, { state: "starting", actorUid: second.uid });
    await expect(hoverReceipts.input(second)).resolves.toMatchObject({ preparedCache: { language: "go", startSha, dependencyDigest } });
    await expect(hoverReceipts.input({ ...second, uid: actor.uid })).resolves.toBeUndefined();
    await tasks.upsertMergeRequestLifecycle({ projectId: project.id, mergeRequestIid: mergeRequest.iid, generation,
      status: "OPEN", headSha: "d".repeat(40), containerId: "", workspacePath: "" });
    await expect(receipts.read(reclaimed, saved.runId)).resolves.toBeUndefined();
  }, 15_000);
});

describePrisma("native dependency cache borrowers", () => {
  it("releases an expired unpublished cache key only after its producer has been released", async () => {
    const db = await freshPrismaClient();
    const cache = new SubstrateHoverPreparedCache(db), runs = new PrismaActorRunStore(db);
    const sourceActorUid = randomUUID(), key = "9".repeat(64), now = new Date();
    const source = { key, atespace: "ci", sourceRunId: "abandoned", sourceActorUid,
      sourceActorName: "abandoned", templateUid: randomUUID(), expiresAt: new Date("2000-01-01T00:00:00Z") };
    const saved = (await cache.reserve(source))!;
    await runs.reserve({ runId: source.sourceRunId, taskId: "prewarm", actor: { atespace: "ci", name: source.sourceActorName },
      targetSha: "a".repeat(40), actorTemplate: { atespace: "ci", name: "template" }, planHash: "fixture", templateVersion: "v1" });
    await runs.compareAndSet(source.sourceRunId, 0, { state: "running", actorUid: sourceActorUid });
    expect(await cache.expired("ci", now, "", 10)).toContain(key);
    await expect(cache.unpublished(key, now)).resolves.toBeUndefined();
    await cache.retireUnpublished(key, source.sourceRunId, now);
    expect((await db.substrateHoverCache.findUnique({ where: { key } }))?.state).toBe("preparing");
    await runs.compareAndSet(source.sourceRunId, 1, { state: "released" });
    await expect(cache.unpublished(key, new Date("1999-01-01T00:00:00Z"))).resolves.toBeUndefined();
    await expect(cache.unpublished(key, now)).resolves.toEqual({ atespace: "ci", name: saved.tagName, sourceRunId: source.sourceRunId });
    await cache.retireUnpublished(key, "replacement", now);
    expect((await db.substrateHoverCache.findUnique({ where: { key } }))?.state).toBe("preparing");
    await cache.retireUnpublished(key, source.sourceRunId, now);
    await expect(cache.reserve({ ...source, sourceRunId: "replacement", sourceActorUid: randomUUID(),
      sourceActorName: "replacement", expiresAt: new Date("2100-01-01T00:00:00Z") }))
      .resolves.toMatchObject({ state: "preparing", sourceRunId: "replacement", tagUid: null });
    await cache.retireUnpublished(key, source.sourceRunId, now);
    expect((await db.substrateHoverCache.findUnique({ where: { key } }))?.sourceRunId).toBe("replacement");
  });

  it("holds private cache retirement while a fenced Actor reservation can still borrow it", async () => {
    const db = await freshPrismaClient();
    const cache = new SubstrateHoverPreparedCache(db);
    const runs = new PrismaActorRunStore(db);
    const scope = { projectId: 71, projectPath: "sample/cache", language: "go" as const, baseSha: "a".repeat(40),
      startSha: "b".repeat(40), headSha: "c".repeat(40), dependencyDigest: "d".repeat(64),
      imageDigest: "e".repeat(64), preparerDigest: "f".repeat(64), networkDigest: "0".repeat(64) };
    const key = hoverPreparedCacheKey(scope);
    for (const changed of [{ startSha: "1".repeat(40) }, { projectId: 72 }, { dependencyDigest: "1".repeat(64) },
      { imageDigest: "1".repeat(64) }, { preparerDigest: "1".repeat(64) }, { networkDigest: "1".repeat(64) }]) {
      expect(hoverPreparedCacheKey({ ...scope, ...changed })).not.toBe(key);
    }
    const templateUid = randomUUID(), sourceActorUid = randomUUID();
    const source = { key, atespace: "ci", sourceRunId: "prewarm-one", sourceActorUid, sourceActorName: "prewarm-one",
      templateUid, expiresAt: new Date("2099-01-01T00:00:00Z") };
    const reserved = (await cache.reserve(source))!;
    await expect(cache.reserve({ ...source, sourceActorUid: randomUUID() })).resolves.toBeUndefined();
    const tag = { metadata: { atespace: "ci", name: reserved.tagName, uid: randomUUID(), version: "32" },
      scope: 1, sourceActor: { atespace: "ci", name: source.sourceActorName },
      status: { actorTemplateUid: templateUid, snapshot: { uuid: "snapshot", generation: 1, owner: 2, fidelity: 1,
        actorTemplateUid: templateUid, durableSnapshot: { state: 2 } } } };
    await expect(cache.recordReady(key, sourceActorUid, { ...tag, scope: 2 })).resolves.toBe(false);
    await expect(cache.recordReady(key, sourceActorUid, { ...tag, sourceActor: { atespace: "ci", name: "substitution" } })).resolves.toBe(false);
    await expect(cache.get(key, templateUid)).resolves.toBeUndefined();
    await expect(cache.recordReady(key, sourceActorUid, tag)).resolves.toBe(true);
    await expect(cache.get(key, randomUUID())).resolves.toBeUndefined();
    const sourceCache = (await cache.get(key, templateUid))!;
    const borrower = { runId: "borrowed-one", taskId: "borrower", actor: { atespace: "ci", name: "borrow-one" },
      targetSha: scope.headSha, actorTemplate: { atespace: "ci", name: "hover-v1" }, planHash: "fixture", templateVersion: "v1", sourceCache };
    await expect(runs.reserve({ ...borrower, sourceCache: { ...sourceCache, uid: randomUUID() } })).rejects.toThrow("cache is no longer available");
    await expect(runs.reserve(borrower)).resolves.toMatchObject({ sourceCache, progress: { state: "planned" } });
    const expired = new Date("2100-01-01T00:00:00Z");
    await expect(cache.beginRetirement(key, expired)).resolves.toBeUndefined();
    await expect(runs.reserve(borrower)).resolves.toMatchObject({ sourceCache });
    await runs.compareAndSet(borrower.runId, 0, { state: "released" });
    await expect(cache.beginRetirement(key, expired)).resolves.toEqual(tag.metadata);
    await expect(runs.reserve({ ...borrower, runId: "borrowed-two", actor: { atespace: "ci", name: "borrow-two" } }))
      .rejects.toThrow("cache is no longer available");
    await expect(cache.confirmRetirement(key, randomUUID())).resolves.toBe(false);
    await expect(cache.confirmRetirement(key, tag.metadata.uid)).resolves.toBe(true);
    await expect(cache.get(key, templateUid)).resolves.toBeUndefined();
    const nextSource = { ...source, sourceRunId: "prewarm-new", sourceActorName: "prewarm-new", sourceActorUid: randomUUID() };
    const renewed = await cache.reserve(nextSource);
    expect(renewed).toMatchObject({ state: "preparing", tagUid: null });
    expect(renewed?.tagName).not.toBe(reserved.tagName);
    await expect(cache.recordReady(key, sourceActorUid, tag)).resolves.toBe(false);
    await expect(cache.reserve(source)).resolves.toBeUndefined();
    await expect(runs.reserve(borrower)).resolves.toMatchObject({ sourceCache, progress: { state: "released" } });
  });
});
