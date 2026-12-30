import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify from "fastify";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createNativeCodexModelAuthorization } from "../apps/server/src/agents/codex/native-oauth-gateway.ts";
import { loadConfig } from "../apps/server/src/config.ts";
import { createCodexNativeOAuthCredentialDelivery } from "../apps/server/src/credential-delivery.ts";
import { credentialAuditToStoreInput, credentialUsedAuditRecord } from "../apps/server/src/credential-gate.ts";
import { writeCredentialMaterial } from "../apps/server/src/credential-storage.ts";
import { registerCodexApiKeyGateway, registerSubstrateCodexGateway, SUBSTRATE_CODEX_GATEWAY_BASE_PATH } from "../apps/server/src/http/gateway-proxy.ts";
import { createProviderAssembly } from "../apps/server/src/http/provider-assembly.ts";
import { cancelTaskIfActive } from "../apps/server/src/http/task-enqueue.ts";
import { modelRequestEvidence, modelRequestSummary, usageTaskRef, type ModelRequestReceipt } from "../apps/server/src/model-request.ts";
import { PrismaTaskStore } from "../apps/server/src/prisma-store.ts";
import { mergeProviderResolvedPayload } from "../apps/server/src/provider-config.ts";
import { createProxyTaskTokenService } from "../apps/server/src/proxy-task-token.ts";
import { reconcileRetainedDockerReportRetries } from "../apps/server/src/reconciliation.ts";
import { createDockerCredentialProbeOwner, createDockerSessionCredentialOwner, reconcileDockerCredentialReservations } from "../apps/server/src/runtime/docker/credential-reservation.ts";
import { createDockerMrWorkspaceFence, lockDockerMrWorkspace, type DockerWriterStopped } from "../apps/server/src/runtime/docker/mr-workspace-fence.ts";
import { PrismaActorRunStore } from "../apps/server/src/runtime/substrate/actor-run-store.ts";
import { authorizeSubstrateCodexModel } from "../apps/server/src/runtime/substrate/review-model-binding.ts";
import { SubstrateReviewReceipts } from "../apps/server/src/runtime/substrate/review-receipt.ts";
import { writeReviewModelUsage } from "../apps/server/src/runtime/substrate/review-usage.ts";
import { responseStream } from "./helpers/codex-responses-fixture.mjs";
import { credentialsApp } from "./helpers/credentials-api.ts";
import { enforceLaunchGate } from "./helpers/enforce-fixture.ts";
import { deriveTestDatabaseUrl, requireSafeTestDatabaseUrl, resetPrismaDatabase, truncateAllTables } from "./helpers/test-database.ts";

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;
type PrismaClient = Parameters<typeof createDockerSessionCredentialOwner>[0];
integration("Native credential ownership in PostgreSQL", () => {
  let first: PrismaClient;
  let second: PrismaClient;
  let root: string;
  let databaseUrl: string;
  beforeAll(async () => {
    databaseUrl = deriveTestDatabaseUrl(requireSafeTestDatabaseUrl(), "native_reservation");
    await resetPrismaDatabase(databaseUrl);
  }, 60_000);

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "native-refresh-"));
    const modulePath = "../apps/server/node_modules/@prisma/client/index.js";
    const { PrismaClient } = await import(modulePath);
    first = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
    second = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
    await truncateAllTables(first);
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    await Promise.all([first?.$disconnect(), second?.$disconnect(), rm(root, { recursive: true, force: true })]);
  });

  async function claimed(owner: string, mrIid?: number) {
    const store = new PrismaTaskStore(first);
    const task = await store.createTask({ trigger: "SLASH_REVIEW", agent: "codex", project: { id: 1, pathWithNamespace: "test/docker" },
      ...(mrIid ? { mergeRequest: { iid: mrIid, sourceBranch: "feature", targetBranch: "main" } } : {}),
      payload: { providerResolved: { actual: "default", nativeMethod: "oauth" } }, dedupeSuffix: owner });
    await store.claimProcessTask({ taskId: task.id, runOwner: owner, now: new Date().toISOString(),
      claimUntil: new Date(Date.now() + 60_000).toISOString(), workerPhase: "EXECUTING" });
    return { store, task, owner };
  }

  async function commitsWriter(iid: number, scenario: "confirmed" | "missing" | "attempt" | "actor" | "head" | "unconfirmed" = "confirmed",
    backend: "docker" | "substrate" = "docker") {
    const native = backend === "substrate";
    const store = new PrismaTaskStore(first);
    const project = { id: 1, pathWithNamespace: "test/docker" };
    const sourceSha = "a".repeat(40), targetSha = "b".repeat(40), candidateSha = "c".repeat(40);
    const runOwner = randomUUID(), containerName = `writer-${iid}`, workspacePath = path.join(root, containerName);
    const task = await store.createTask({
      trigger: "CI_COMMITS", project, agent: "codex", triggerActor: { gitlabUserId: 7, username: "alice" },
      mergeRequest: { iid, sourceBranch: "feature", targetBranch: "main" }, headSha: sourceSha, generation: 1,
      command: { kind: "ci-commits" }, payload: { ciCommits: { targetProjectId: project.id, targetHeadSha: targetSha },
        ...(native ? { runnerSubstrateReview: true } : {}) },
      ...(native ? {} : { containerId: containerName, workspacePath }),
    });
    await store.claimProcessTask({ taskId: task.id, runOwner, now: new Date().toISOString(),
      claimUntil: new Date(Date.now() + 60_000).toISOString(), workerPhase: "EXECUTING" });
    const writer = scenario === "attempt" ? randomUUID() : runOwner;
    if (!native) expect(await createDockerMrWorkspaceFence(first)(task, writer)).toBeDefined();
    if (!native && scenario !== "missing") {
      expect(await store.recordDockerRetainedExecution({ taskId: task.id, runOwner, containerName, workspacePath, headSha: sourceSha,
        containerId: "d".repeat(64), imageId: `sha256:${"e".repeat(64)}` })).toBe(true);
    }
    expect(await store.setTaskPayloadKeyIfStatus({
      id: task.id, status: "RUNNING", liveRunOwner: runOwner, key: native ? "substrateRebasePublication" : "dockerCommitsPublication", value: {
        taskId: task.id, iid, actorId: scenario === "actor" ? 8 : 7, withRebase: false, generation: 1,
        projectId: project.id, projectPath: project.pathWithNamespace, sourceProjectId: project.id, sourceProjectPath: project.pathWithNamespace,
        sourceBranch: "feature", targetBranch: "main", sourceSha, targetSha, candidateSha,
        candidateTree: "f".repeat(40), bundleSha256: "9".repeat(64), published: scenario !== "unconfirmed",
      },
    })).toBeDefined();
    await store.updateTask(task.id, { status: "COMPLETED", completedAt: new Date().toISOString(), reportableGeneration: 1,
      reportableHeadSha: scenario === "head" ? sourceSha : candidateSha });
    return { store, task, key: "docker-mr-worker:" + writer };
  }

  it.each(["docker", "substrate"] as const)("recovers a lost %s commits report only after its claims lapse", async backend => {
    const { store, task } = await commitsWriter(74, "confirmed", backend);
    const queue = { enqueueReportRetry: vi.fn(async () => undefined) };
    const sweep = async (due: boolean) => {
      queue.enqueueReportRetry.mockClear();
      await reconcileRetainedDockerReportRetries(second, queue);
      expect(queue.enqueueReportRetry).toHaveBeenCalledTimes(due ? 1 : 0);
      if (due) expect(queue.enqueueReportRetry).toHaveBeenCalledWith(task.id, 0, { recover: true });
    };
    await store.updateTask(task.id, { reportStatus: "PENDING" });
    await sweep(false);
    await store.updateTask(task.id, { runOwner: undefined, runClaimUntil: undefined });
    await sweep(true);
    await store.updateTask(task.id, { reportStatus: "SENDING", nextReportAt: new Date(Date.now() + 60_000).toISOString() });
    await sweep(false);
    await store.updateTask(task.id, { nextReportAt: new Date(0).toISOString() });
    await sweep(true);
    await store.updateTask(task.id, { reportStatus: "REPORTED" });
    for (const [index, variant] of (["head", "unconfirmed"] as const).entries()) {
      const other = await commitsWriter(75 + index, variant, backend);
      await store.updateTask(other.task.id, { reportStatus: "PENDING", runClaimUntil: new Date(0).toISOString() });
    }
    await sweep(false);
  });

  it("releases an abandoned preparing writer only for its approved manual retry", async () => {
    const store = new PrismaTaskStore(first);
    const fence = createDockerMrWorkspaceFence(second);
    const claim = async (retryOfTaskId?: string) => {
      const runOwner = randomUUID();
      const task = await store.createTask({ trigger: "MR_FIX_PLAN_APPROVED_IMPLEMENTATION", agent: "codex",
        project: { id: 1, pathWithNamespace: "test/docker" }, dedupeSuffix: runOwner,
        mergeRequest: { iid: 22, sourceBranch: "feature", targetBranch: "main" },
        payload: { approvedPlan: retryOfTaskId ? { retryOfTaskId } : {} } });
      const owner = await store.claimProcessTask({ taskId: task.id, runOwner, now: new Date().toISOString(),
        claimUntil: new Date(Date.now() + 60_000).toISOString(), workerPhase: "PREPARING" });
      expect(owner?.runOwner).toBe(runOwner);
      return { task, release: await fence(task, runOwner) };
    };
    const previous = await claim();
    expect(previous.release).toBeDefined();
    await store.updateTask(previous.task.id, { status: "FAILED" });
    const unrelated = await claim(randomUUID());
    expect(unrelated.release).toBeUndefined();
    await store.updateTask(unrelated.task.id, { status: "FAILED" });
    const retry = await claim(previous.task.id);
    expect(retry.release).toBeDefined();
    await retry.release!();
    expect(await first.axCredentialReservation.count()).toBe(0);
  });

  async function failedMrWriter(legacy = false) {
    const store = new PrismaTaskStore(first);
    const runOwner = randomUUID(), headSha = "a".repeat(40), containerName = "ci-agent-mr-1-22";
    const task = await store.createTask({ trigger: "MR_FIX_PLAN_APPROVED_IMPLEMENTATION", agent: "codex",
      project: { id: 1, pathWithNamespace: "test/docker" }, mergeRequest: { iid: 22, sourceBranch: "feature", targetBranch: "main" },
      containerId: containerName, workspacePath: root, headSha, generation: 1, payload: { approvedPlan: {} } });
    await store.claimProcessTask({ taskId: task.id, runOwner, now: new Date().toISOString(),
      claimUntil: new Date(Date.now() + 60_000).toISOString(), workerPhase: "EXECUTING" });
    expect(await createDockerMrWorkspaceFence(first)(task, runOwner)).toBeDefined();
    const intent = { taskId: task.id, runOwner, headSha, containerName, workspacePath: root,
      containerId: "d".repeat(64), imageId: "sha256:" + "e".repeat(64),
      ...(!legacy && { serverPublishedMr: true as const, engineId: "fixture-engine", execId: "3".repeat(64), commandHash: "4".repeat(64) }) };
    expect(await store.recordDockerRetainedExecution(intent)).toBe(true);
    await store.updateTask(task.id, { status: legacy ? "FAILED" : "CANCELLED", completedAt: new Date().toISOString() });
    return { store, intent, key: "docker-mr-worker:" + runOwner };
  }

  it.each([true, false])("unblocks the same MR review only after confirming the stopped writer (legacy=%s)", async legacy => {
    const { store, intent } = await failedMrWriter(legacy);
    const { task, owner } = await claimed("review", 22);
    const fence = createDockerMrWorkspaceFence(second);
    const probe = vi.fn<DockerWriterStopped>().mockResolvedValue(true);
    await reconcileDockerCredentialReservations(second, probe);
    expect(probe).not.toHaveBeenCalled(); // The original claim is still live.
    await store.updateTask(intent.taskId, { runOwner: undefined, runClaimUntil: undefined });
    probe.mockRejectedValueOnce(new Error("Engine offline")).mockResolvedValueOnce(false);
    for (let i = 0; i < 2; i++) {
      await reconcileDockerCredentialReservations(second, probe);
      expect(await fence(task, owner)).toBeUndefined();
    }
    await reconcileDockerCredentialReservations(second, probe);
    expect(probe).toHaveBeenCalledWith(intent);
    const release = await fence(task, owner);
    expect(release).toBeDefined();
    await release!();
    expect(await first.axCredentialReservation.count()).toBe(0);
  });

  it("rechecks the retained execution after probing Docker outside the MR lock", async () => {
    const { store, intent, key } = await failedMrWriter(true);
    await store.updateTask(intent.taskId, { runOwner: undefined, runClaimUntil: undefined });
    await reconcileDockerCredentialReservations(second, async () => {
      await first.task.update({ where: { id: intent.taskId }, data: {
        dockerRetainedExecutionJson: { ...intent, containerId: "f".repeat(64) },
      } });
      return true;
    });
    expect(await first.axCredentialReservation.findUnique({ where: { key } })).not.toBeNull();
  });

  it("accepts a saved stop only for the bound implementation attempt", async () => {
    const { store, intent, key } = await failedMrWriter();
    await store.updateTask(intent.taskId, { runClaimUntil: new Date(0).toISOString() });
    for (const owner of [randomUUID(), intent.runOwner]) {
      await first.$executeRaw`UPDATE "Task" SET "payloadJson" = "payloadJson" || jsonb_build_object('mrStopped', ${owner}::text)
        WHERE id = ${intent.taskId}`;
      await reconcileDockerCredentialReservations(second);
      expect(await first.axCredentialReservation.count({ where: { key } })).toBe(owner === intent.runOwner ? 0 : 1);
    }
  });

  it("hands off a confirmed stopped MR writer once and retires it after a recovered publication", async () => {
    const store = new PrismaTaskStore(first);
    const project = { id: 1, pathWithNamespace: "test/docker" };
    const mergeRequest = { iid: 22, sourceBranch: "feature", targetBranch: "main" };
    const approvedPlan = { artifactId: randomUUID(), planHash: "a".repeat(64), approvalNoteId: "123" };
    const headSha = "a".repeat(40), publishedSha = "b".repeat(40);
    const task = await store.createTask({ project, mergeRequest, headSha, generation: 1, agent: "codex",
      trigger: "MR_FIX_PLAN_APPROVED_IMPLEMENTATION", approvalActor: { gitlabUserId: 7, username: "alice" },
      containerId: "fixture", workspacePath: root, payload: { approvedPlan } });
    const claim = async (runOwner: string) => store.claimProcessTask({ taskId: task.id, runOwner,
      now: new Date().toISOString(), claimUntil: new Date(Date.now() + 60_000).toISOString(),
      workerPhase: "PREPARING", preserveDockerRetainedPhase: true });
    const preparing = randomUUID(), original = randomUUID(), replacement = randomUUID();
    const intent = { taskId: task.id, runOwner: original, containerName: "fixture", workspacePath: root, headSha,
      serverPublishedMr: true as const, containerId: "d".repeat(64), imageId: "sha256:" + "e".repeat(64),
      execId: "3".repeat(64), commandHash: "4".repeat(64), engineId: "fixture" };
    const fence = createDockerMrWorkspaceFence(second);
    await claim(preparing);
    const abandoned = await fence(task, preparing);
    expect(abandoned).toBeDefined();
    await store.updateTask(task.id, { runClaimUntil: new Date(0).toISOString() });
    expect(await fence(task, original)).toBeUndefined(); // Expiry alone cannot transfer the writer.
    expect((await claim(original))?.workerPhase).toBe("PREPARING");
    expect(await fence(task, original)).toBeDefined();
    await abandoned!();
    await store.updateTask(task.id, { workerPhase: "EXECUTING" });
    expect(await store.recordDockerRetainedExecution({ ...intent, runOwner: preparing })).toBe(false);
    expect(await store.recordDockerRetainedExecution(intent)).toBe(true);
    await store.updateTask(task.id, { runClaimUntil: new Date(0).toISOString() });
    await claim(replacement);
    expect(await fence(task, replacement)).toBeUndefined();
    expect(await fence(task, replacement, intent)).toBeDefined();
    const handoff = () => store.setTaskPayloadKeyIfStatus({ id: task.id, liveRunOwner: replacement,
      status: "RUNNING", key: "mrRecovery", value: { automatic: true, prior: intent }, retireApprovedExecution: intent });
    expect((await handoff())?.workerPhase).toBe("PREPARING");
    expect(await handoff()).toBeUndefined();
    await store.updateTask(task.id, { workerPhase: "EXECUTING" });
    expect(await store.recordDockerRetainedExecution({ ...intent, runOwner: replacement })).toBe(true);
    const publish = () => store.setTaskPayloadKeyIfStatus({ id: task.id, liveRunOwner: replacement, status: "RUNNING",
      key: "mrPublication", ifAbsent: true, value: { ...approvedPlan, ...mergeRequest, approverUserId: 7, taskId: task.id,
        generation: 1, baseSha: headSha, headSha: publishedSha, published: true, projectId: project.id,
        sourceId: project.id, sourcePath: project.pathWithNamespace } });
    expect((await Promise.all([publish(), publish()])).filter(Boolean)).toHaveLength(1);
    await store.updateTask(task.id, { status: "COMPLETED", completedAt: new Date().toISOString(),
      reportableHeadSha: publishedSha, reportableGeneration: 1, runClaimUntil: new Date(0).toISOString() });
    await reconcileDockerCredentialReservations(second);
    expect(await first.axCredentialReservation.count()).toBe(0);
  });

  it("only retires the published Docker commits writer and lets a terminal bind after recovery", async () => {
    const { store, task, key } = await commitsWriter(72);
    const worker = await claimed("other-worker", 73);
    const other = await createDockerMrWorkspaceFence(second)(worker.task, worker.owner);
    await reconcileDockerCredentialReservations(second);
    expect(await first.axCredentialReservation.count()).toBe(2); // The claim is still live.
    const { task: opening } = await claimed("terminal", 72);
    const credential = await store.createCredential({ agent: "codex", method: "oauth", label: "fixture", ownerGitlabUserId: 7, ownerUsername: "alice" });
    const session = await store.createSession(opening.id, "codex", "opening", new Date(Date.now() + 60_000).toISOString());
    await store.bindSessionUser(opening.id, 7, "alice");
    const terminal = await createDockerSessionCredentialOwner(second)({ taskId: opening.id, sessionId: session.id,
      sessionCreatedAt: session.createdAt, credentialId: credential.id, attemptId: randomUUID(), engineId: "fixture-engine",
      gitlabUserId: 7, workspaceOnly: true });
    const identity = { containerId: "a".repeat(64), imageId: `sha256:${"b".repeat(64)}` };
    await expect(terminal.bind(identity, true)).rejects.toThrow("Merge request is busy");
    await store.updateTask(task.id, { runClaimUntil: new Date(0).toISOString() });
    await Promise.all([reconcileDockerCredentialReservations(first), reconcileDockerCredentialReservations(second)]);
    expect(await first.axCredentialReservation.findUnique({ where: { key } })).toBeNull();
    expect(await terminal.bind(identity, true)).toBe(true);
    await reconcileDockerCredentialReservations(first);
    expect(await terminal.ownsBoundSession?.(identity)).toBe(true);
    expect(await first.axCredentialReservation.count()).toBe(2);
    expect(await terminal.retire(identity, async () => true)).toBe(true);
    await other!();
    expect(await first.axCredentialReservation.count()).toBe(0);
  });

  it("keeps unproven, mismatched and unconfirmed Docker writers even after all claims expire", async () => {
    const scenarios = ["missing", "attempt", "actor", "head", "unconfirmed"] as const;
    for (const [index, scenario] of scenarios.entries()) {
      const { store, task } = await commitsWriter(80 + index, scenario);
      await store.updateTask(task.id, { runOwner: undefined, runClaimUntil: undefined });
    }
    await reconcileDockerCredentialReservations(second);
    expect(await first.axCredentialReservation.count()).toBe(scenarios.length);
  });

  it("rechecks the exact writer token after blocking behind another replica on the MR lock", async () => {
    const { store, task, key } = await commitsWriter(91);
    await store.updateTask(task.id, { runOwner: undefined, runClaimUntil: undefined });
    const token = randomUUID();
    let sweep!: Promise<void>;
    await first.$transaction(async tx => {
      await lockDockerMrWorkspace(tx, 1, 91);
      sweep = reconcileDockerCredentialReservations(second);
      await vi.waitFor(async () => {
        const [row] = await tx.$queryRaw<Array<{ blocked: boolean }>>`
          SELECT EXISTS(SELECT 1 FROM pg_locks WHERE locktype = 'advisory'
            AND NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))) AS blocked`;
        expect(row?.blocked).toBe(true);
      }, { timeout: 3_000 });
      await tx.axCredentialReservation.update({ where: { key }, data: { token } });
    });
    await sweep;
    expect(await first.axCredentialReservation.findUnique({ where: { key } })).toMatchObject({ token });
  }, 15_000);

  it("assigns AX to rows written before and by clients unaware of the discriminator", async () => {
    const migration = await readFile(new URL(
      "../apps/server/prisma/migrations/20261205201500_credential_reservation_backend/migration.sql", import.meta.url,
    ), "utf8");
    const insertLegacyRow = (tx: Pick<PrismaClient, "$executeRaw">, key: string) => tx.$executeRaw`
      INSERT INTO "AxCredentialReservation" (key, token, "taskId", "attemptId", "updatedAt")
      VALUES (${key}, ${randomUUID()}, 'legacy', 'legacy-agent', CURRENT_TIMESTAMP)`;
    await first.$transaction(async tx => {
      // Keep the schema round-trip in this isolated transaction. A failure rolls it back.
      await tx.$executeRaw`ALTER TABLE "AxCredentialReservation" DROP COLUMN backend`;
      await insertLegacyRow(tx, "pre-migration");
      await tx.$executeRawUnsafe(migration);
      await insertLegacyRow(tx, "old-client");
      expect(await tx.axCredentialReservation.findMany({ select: { backend: true }, orderBy: { key: "asc" } }))
        .toEqual([{ backend: "ax" }, { backend: "ax" }]);
    });
  });

  it("only releases the exact unbound console probe and leaves a later attempt occupied", async () => {
    const claim = { credentialId: "shared", taskId: "probe", engineId: "fixture-engine" };
    const reserve = createDockerCredentialProbeOwner(first);
    const elsewhere = createDockerCredentialProbeOwner(second);
    const original = await reserve({ ...claim, attemptId: "first" }, 60_000);
    await expect(elsewhere({ ...claim, attemptId: "second" }, 60_000))
      .rejects.toMatchObject({ code: "credential_in_use", statusCode: 409 });
    await expect(original.releaseUnbound()).resolves.toBe(true);
    const successor = await elsewhere({ ...claim, attemptId: "second" }, 60_000);
    await expect(original.releaseUnbound()).resolves.toBe(false);
    await expect(reserve({ ...claim, attemptId: "third" }, 60_000))
      .rejects.toMatchObject({ code: "credential_in_use", statusCode: 409 });
    await expect(successor.releaseUnbound()).resolves.toBe(true);
  });

  it("binds a Docker native credential only while the signed-in owner matches the Session opening", async () => {
    const { store, task } = await claimed("docker-session-opening");
    const session = await store.createSession(task.id, "codex", "opening", new Date(Date.now() + 60_000).toISOString());
    await store.bindSessionUser(task.id, 7, "alice");
    const claim = { taskId: task.id, sessionId: session.id, sessionCreatedAt: session.createdAt,
      credentialId: "shared", attemptId: "docker-session-attempt", engineId: "fixture-engine", gitlabUserId: 7 };
    const reserve = createDockerSessionCredentialOwner(first);
    const identity = { containerId: "a".repeat(64), imageId: `sha256:${"b".repeat(64)}` };
    await expect(reserve({ ...claim, gitlabUserId: 8 })).rejects.toThrow("session has closed");
    const owner = await reserve(claim);
    // Change the persisted attribution between reservation and bind using a second database client.
    await second.agentSession.update({ where: { id: session.id }, data: { gitlabUserId: 8 } });
    await expect(owner.bind(identity)).resolves.toBe(false);
    await expect(owner.releaseUnbound()).resolves.toBe(true);
    const current = await createDockerSessionCredentialOwner(second)({ ...claim, gitlabUserId: 8 });
    await expect(current.bind(identity)).resolves.toBe(true);
    const remove = vi.fn(async () => true);
    await expect(current.retire(identity, remove)).resolves.toBe(true);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledWith(claim.engineId, identity.containerId);
  });

  it("fences a gateway Docker terminal across replicas without locking its shared native OAuth refresh", async () => {
    const { store, task } = await claimed("docker-gateway-session", 71);
    const worker = await claimed("docker-gateway-worker", 71);
    const credential = await store.createCredential({ agent: "codex", method: "oauth", label: "fixture", ownerGitlabUserId: 8, ownerUsername: "bob" });
    const session = await store.createSession(task.id, "codex", "opening", new Date(Date.now() + 60_000).toISOString());
    await store.bindSessionUser(task.id, 7, "alice");
    const owner = await createDockerSessionCredentialOwner(first)({ taskId: task.id, sessionId: session.id,
      sessionCreatedAt: session.createdAt, credentialId: credential.id, attemptId: "gateway-session", engineId: "fixture-engine",
      gitlabUserId: 7, workspaceOnly: true });
    const identity = { containerId: "a".repeat(64), imageId: `sha256:${"b".repeat(64)}` };
    const fence = createDockerMrWorkspaceFence(second);
    const firstWorker = await fence(worker.task, worker.owner);
    expect(firstWorker).toBeDefined();
    await expect(owner.bind(identity, true)).rejects.toThrow("Merge request is busy");
    await firstWorker!();
    await expect(owner.bind(identity, true)).resolves.toBe(true);
    await expect(owner.ownsBoundSession?.(identity)).resolves.toBe(true);
    await expect(owner.renewBoundSession?.(identity)).resolves.toBe(true);
    await expect(fence(worker.task, worker.owner)).resolves.toBeUndefined();
    const probe = await createDockerCredentialProbeOwner(second)({
      credentialId: credential.id, taskId: randomUUID(), attemptId: randomUUID(), engineId: "fixture-engine",
    }, 60_000);
    await expect(probe.releaseUnbound()).resolves.toBe(true);
    await expect(owner.retire(identity, async () => true)).resolves.toBe(true);
    const nextWorker = await fence(worker.task, worker.owner);
    expect(nextWorker).toBeDefined();
    await nextWorker!();
  });

  it("refreshes after a probe releases unchanged material and retries only a pre-connection timeout", async () => {
    const store = new PrismaTaskStore(first);
    const credential = await store.createCredential({
      agent: "codex", method: "oauth", label: "fixture", ownerGitlabUserId: 7, ownerUsername: "alice",
    });
    await writeCredentialMaterial(path.join(root, credential.id), "codex", "json", JSON.stringify({
      auth_mode: "chatgpt", tokens: { access_token: "expired", refresh_token: "fixture-refresh" },
    }));
    const owner = await createDockerCredentialProbeOwner(second)({
      credentialId: credential.id, taskId: "probe", attemptId: "first", engineId: "fixture-engine",
    }, 60_000);
    const timeout = new TypeError("fetch failed", { cause: { code: "UND_ERR_CONNECT_TIMEOUT" } });
    const fetcher = vi.fn<typeof fetch>().mockRejectedValueOnce(timeout)
      .mockResolvedValueOnce(Response.json({ access_token: "replacement", refresh_token: "rotated" }));
    // Observe the actual rejection without replacing methods on Prisma's client proxy.
    const transaction = vi.fn(first.$transaction.bind(first));
    const db = new Proxy(first, {
      get(target, key) { return key === "$transaction" ? transaction : Reflect.get(target, key); },
    });
    const authorize = createNativeCodexModelAuthorization({ config: { credentialsRoot: root }, store, db, fetcher });
    const pending = authorize(credential);
    try {
      await vi.waitFor(() => expect(transaction).toHaveBeenCalled());
      await expect(transaction.mock.results[0]!.value).rejects.toMatchObject({ code: "credential_in_use" });
      expect(fetcher).not.toHaveBeenCalled();
    } finally {
      await owner.releaseUnbound();
    }
    await expect(pending).resolves.toMatchObject({ bearer: "replacement", refreshAfterUnauthorized: expect.any(Function) });
    await expect(authorize(credential)).resolves.toMatchObject({ bearer: "replacement", refreshAfterUnauthorized: expect.any(Function) });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(await first.axCredentialReservation.count()).toBe(0);
  });

  async function waitForRefreshWaiter() {
    await vi.waitFor(async () => {
      const [row] = await first.$queryRaw<Array<{ waiting: boolean }>>`SELECT EXISTS (
        SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'
          AND query LIKE 'INSERT INTO %AxCredentialReservation%' AND cardinality(pg_blocking_pids(pid)) > 0
      ) AS waiting`;
      expect(row?.waiting).toBe(true);
    }, { timeout: 4_000 });
  }

  it.each(["neither", "docker", "substrate"] as const)("shares a legacy OAuth renewal across Docker and Substrate with independent grants and usage receipts (cancel %s)", async cancelled => {
    const config = loadConfig({ CREDENTIALS_ROOT: root, PROVIDER_AUTH_DIR: path.join(root, "empty"), PROVIDER_PROXY_LEGACY_TOKEN: "off" });
    const store = new PrismaTaskStore(first);
    const project = { id: 17, pathWithNamespace: "example/project" };
    const target = { targetKind: "project", targetRef: String(project.id) } as const;
    const credential = await store.createCredential({ agent: "codex", method: "oauth", label: "legacy",
      ownerGitlabUserId: 7, ownerUsername: "user-7" });
    const credentialId = credential.id;
    const binding = await store.createCredentialBinding({ ...target, credentialId, runnerAgent: "codex", boundByUserId: 7 });
    const resolve = () => enforceLaunchGate(store).resolveTargetCredential!("codex", target);
    const access = (generation: number) => "synthetic-access-" + generation;
    const refresh = (generation: number) => "synthetic-refresh-" + generation;
    await writeCredentialMaterial(path.join(root, credentialId), "codex", "json", JSON.stringify({
      auth_mode: "chatgpt", tokens: { access_token: "expired", refresh_token: refresh(0) },
    }));
    const rotated = (generation: number) => Response.json({
      access_token: access(generation), refresh_token: refresh(generation),
    });
    let release!: () => void;
    const renewal = new Promise<void>(resolve => { release = resolve; });
    const exchange = vi.fn<typeof fetch>().mockResolvedValueOnce(rotated(1)).mockImplementationOnce(async () => {
      await renewal;
      return rotated(2);
    });
    const model = "fixture-model";
    // One provider response ID is deliberately reused within and across tasks.
    const wire = responseStream("fixture-answer", model, "same_response");
    const upstream = vi.fn<typeof fetch>(async () => new Response(wire, { headers: { "content-type": "text/plain; charset=utf-8" } }));
    const modelUpstream = { redactionSecrets: [], fetch: (url: string | URL | Request, init?: RequestInit) =>
      String(url) === "https://auth.openai.com/oauth/token" ? exchange(url, init) : upstream(url, init) };
    const tokens = createCodexNativeOAuthCredentialDelivery({ tokens: createProxyTaskTokenService(store), config });
    const task = (iid: number, boundId = credentialId) => store.createTask({ trigger: "SLASH_REVIEW", agent: "codex", project,
      mergeRequest: { iid, sourceBranch: "feature", targetBranch: "main" },
      payload: { providerResolved: { actual: "custom", gateway: "codex-native-oauth", credentialId: boundId } } });
    const actor = "synthetic.review.actor";
    const nativeTask = await task(2);
    let active = true;
    const lines: string[] = [];
    const app = Fastify({ logger: { stream: { write(line: string) { lines.push(line); } } } });
    try {
      await createProviderAssembly({ fastify: app, config, store, credentialDelivery: tokens, modelUpstream,
        injectedCopilotAuth: undefined, nativeCodexRefreshDb: first });
      const replica = new PrismaTaskStore(second);
      await registerSubstrateCodexGateway(app, {
        modelUpstream, recordModelRequest: receipt => replica.recordModelRequest(receipt),
        authorize: authorizeSubstrateCodexModel({
          project, store: replica, verify: async token => token === actor ? { atespace: "ci", name: "review", uid: "fixture" } : undefined,
          receipts: { codexModelState: async () => active ? { runId: "run", taskId: nativeTask.id, credentialId, model,
            targetSha: "a".repeat(40), managerKey: "fixture", native: true, detached: false } : undefined },
          getAuthorization: createNativeCodexModelAuthorization({ config, store: replica, db: second, fetcher: exchange }).withDiagnostics,
          recordUsage: (bound, usage) => writeReviewModelUsage(second, { ...bound, project: bound.project ?? project }, usage),
        }),
      });
      const post = async (url: string, token: string) => {
        const result = await app.inject({ method: "POST", url, headers: { authorization: "Bearer " + token },
          payload: { model, input: "fixture", store: false, stream: true } });
        if (result.statusCode === 200) expect(result.body).toBe(wire);
        lines.push(result.body);
        return result.statusCode;
      };
      const docker = (token: string) => post("/proxy/openai/" + credentialId + "/v1/responses", token);
      const substrate = (token: string) => post(SUBSTRATE_CODEX_GATEWAY_BASE_PATH + "/responses", token);
      const expected = { ok: true, credentialId, bindingId: binding.id, ownerGitlabUserId: 7 };
      expect(await resolve()).toMatchObject(expected);
      const originalTask = await task(1);
      const original = await tokens.issue({ taskId: originalTask.id, credentialId });
      const foreign = await tokens.issue({ taskId: (await task(4, "different-credential")).id, credentialId });
      expect(await docker(foreign.token)).toBe(401);
      expect(await docker(actor)).toBe(401);
      expect(await substrate(original.token)).toBe(401);
      expect(exchange).not.toHaveBeenCalled();
      expect(await docker(original.token)).toBe(200);
      expect(await docker(original.token)).toBe(200);
      await tokens.revoke({ taskId: originalTask.id });
      expect(await docker(original.token)).toBe(401);

      expect(await resolve()).toMatchObject(expected);
      // Both gateways see an upstream 401 for the same generation. Hold Substrate's
      // exchange until Docker really is waiting for that writer in PostgreSQL.
      const waitingTask = await task(5);
      const waiting = await tokens.issue({ taskId: waitingTask.id, credentialId });
      const nativeContinues = cancelled !== "substrate";
      const dockerContinues = cancelled !== "docker";
      upstream.mockResolvedValueOnce(new Response(null, { status: 401 }))
        .mockResolvedValueOnce(new Response(null, { status: 401 }));
      const owner = substrate(actor);
      let waiter: Promise<number> | undefined;
      try {
        await vi.waitFor(() => expect(exchange).toHaveBeenCalledTimes(2), { timeout: 4_000 });
        waiter = docker(waiting.token);
        await waitForRefreshWaiter();
        if (!dockerContinues) await tokens.revoke({ taskId: waitingTask.id });
        if (!nativeContinues) active = false;
        release();
        expect(await Promise.all([owner, waiter])).toEqual([nativeContinues ? 200 : 403, dockerContinues ? 200 : 403]);
      } finally {
        release();
        await Promise.allSettled([owner, waiter]);
      }
      expect(await first.axCredentialReservation.count()).toBe(0);
      if (dockerContinues) await tokens.revoke({ taskId: waitingTask.id });
      expect(await docker(waiting.token)).toBe(401);
      if (nativeContinues) expect(await substrate(actor)).toBe(200);
      active = false;
      expect(await substrate(actor)).toBe(401);
      expect(await resolve()).toMatchObject(expected);
      const rollbackTask = await task(3);
      const rollback = await tokens.issue({ taskId: rollbackTask.id, credentialId });
      expect(await docker(rollback.token)).toBe(200);
      expect(exchange.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).refresh_token))
        .toEqual([refresh(0), refresh(1)]);
      const generations = [1, 1, 1, 1, ...(nativeContinues ? [2, 2] : []), ...(dockerContinues ? [2] : []), 2];
      expect(upstream.mock.calls.map(([url, init]) => [String(url), new Headers(init?.headers).get("authorization")]))
        .toEqual(generations.map(n => ["https://chatgpt.com/backend-api/codex/responses", "Bearer " + access(n)]));

      const audits = await store.listAuditEvents({ projectId: project.id, actions: ["model_request"] });
      expect(audits).toHaveLength(cancelled === "neither" ? 6 : 5);
      const dispatches = await store.listAuditEvents({ projectId: project.id, actions: ["model_dispatch"] });
      expect(dispatches).toHaveLength(2);
      for (const row of [originalTask, rollbackTask]) {
        expect(modelRequestEvidence(row, audits)).toMatchObject([{ gateway: "task_token", outcome: "processed", totalTokens: 15 }]);
        expect(modelRequestSummary(row, [...audits, ...dispatches])).toMatchObject({ retryCount: 0, expiredAuthorizationCount: 0 });
      }
      for (const [row, gateway, continued] of [
        [nativeTask, "substrate_actor", nativeContinues], [waitingTask, "task_token", dockerContinues],
      ] as const) {
        const summary = modelRequestSummary(row, [...audits, ...dispatches]);
        expect(summary).toMatchObject({ retryCount: continued ? 1 : 0, expiredAuthorizationCount: 0 });
        expect(summary.requests).toHaveLength(continued ? 2 : 1);
        expect(summary.requests).toContainEqual(expect.objectContaining({ gateway, outcome: "rejected", totalTokens: null }));
        if (continued) expect(summary.requests).toContainEqual(expect.objectContaining({ gateway, outcome: "processed", totalTokens: 15 }));
      }
      // Docker accounts for its own agent output. Only the native review writes usage here.
      expect(await store.listTokenUsageEvents("2000-01-01T00:00:00.000Z", "2100-01-01T00:00:00.000Z")).toMatchObject(nativeContinues ? [
        { taskId: nativeTask.id, projectId: project.id, model, inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      ] : []);
      for (const secret of [access(1), access(2), refresh(0), refresh(1), refresh(2), actor, original.token, waiting.token, rollback.token, foreign.token]) {
        expect(lines.join("")).not.toContain(secret);
      }
    } finally { await app.close(); }
  }, 15_000);

  it.each(["docker", "substrate"] as const)("reports %s cancellation and failed attempts once despite repeated use records", async backend => {
    const store = new PrismaTaskStore(first);
    const reader = new PrismaTaskStore(second);
    const owner = await credentialsApp({ store: reader, projectAccess: () => 40 });
    const gateway = Fastify();
    try {
      const project = { id: 17, pathWithNamespace: "example/project" };
      const { id: credentialId, label } = await store.createCredential({
        agent: "codex", method: "oauth", label: "shared", ownerGitlabUserId: 7, ownerUsername: "alice",
      });
      await store.createCredentialBinding({ targetKind: "project", targetRef: String(project.id), credentialId,
        runnerAgent: "codex", boundByUserId: 7 });
      const credential = { credentialId, label, ownerUsername: "alice", source: "project" } as const;
      const model = "fixture-model";
      const native = backend === "substrate";
      const receipts = new SubstrateReviewReceipts(first);
      const runs = new PrismaActorRunStore(first);
      const reviewActor = (uid: string) => ({ atespace: "ci", name: "review-" + uid, uid });
      const tokens = createProxyTaskTokenService(store);
      const authorization = { bearer: "synthetic-upstream" };
      const frame = (status: string, output: number | null) => `data: ${JSON.stringify({
        type: "response." + status, response: { id: "resp_" + status, status, model,
          usage: output === null ? null : { input_tokens: 8, output_tokens: output } },
      })}\n\n`;
      const guests = process.env.METER_GUEST_IMAGE
        ? await (await import("../fixtures/metering/guests.mts")).meteringGuests(gateway, backend) : undefined;
      const delta = 'data: {"type":"response.output_text.delta","delta":"partial-answer"}\n\n';
      const replies = [frame("in_progress", 1) + frame("in_progress", 3).repeat(2) + delta,
        frame("in_progress", null) + delta, frame("failed", 4).repeat(2), responseStream("answer", model), frame("incomplete", null)];
      let upstreamCancellations = 0;
      const common = {
        modelUpstream: { fetch: async () => {
          const body = replies.shift();
          if (!body) throw Error("Unexpected model attempt");
          const bytes = new TextEncoder().encode(body);
          return new Response(new ReadableStream<Uint8Array>({
            start(controller) {
              for (let i = 0; i < bytes.length; i += 37) controller.enqueue(bytes.slice(i, i + 37));
              if (!guests || !body.endsWith(delta)) controller.close();
            },
            cancel() { upstreamCancellations++; },
          }), { headers: { "content-type": "text/event-stream" } });
        } },
        recordModelRequest: (receipt: ModelRequestReceipt) => store.recordModelRequest(receipt),
      };
      if (native) {
        await registerSubstrateCodexGateway(gateway, { ...common, authorize: authorizeSubstrateCodexModel({
          project, store, receipts, verify: guests?.verify ?? (async token => reviewActor(token)),
          getAuthorization: async () => authorization,
          recordUsage: (binding, usage) => writeReviewModelUsage(first, { ...binding, project: binding.project ?? project }, usage),
        }) });
      } else {
        await registerCodexApiKeyGateway(gateway, { ...common, store, config: { credentialsRoot: root },
          taskTokens: tokens, getNativeCodexOAuth: async () => authorization });
      }
      await guests?.listen();
      const shanghaiDay = () => new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10);
      const from = shanghaiDay();
      const triggerActor = { gitlabUserId: 8, username: "bob" };
      const headSha = "a".repeat(40), planHash = "c".repeat(64), generation = 1;
      const legacy = await store.createTask({ project: { id: 18, pathWithNamespace: "example/legacy" }, agent: "codex",
        trigger: "SLASH_REVIEW", payload: {}, triggerActor, headSha });
      await store.addLog(legacy.id, "stdout", JSON.stringify({ type: "turn.completed", thread_id: legacy.id,
        usage: { input_tokens: 2, output_tokens: 1 } }));
      await store.updateTask(legacy.id, { status: "COMPLETED", completedAt: new Date().toISOString() });
      const history = () => second.tokenUsageEvent.findMany({ where: { taskId: legacy.id } });
      const before = await history();
      expect(before).toMatchObject([{ totalTokens: 3n }]);
      const expected = [];
      for (const mode of ["cancel", "unknown", "retry"] as const) {
        const approvalActor = mode === "retry" ? { gitlabUserId: 9, username: "carol" } : undefined;
        const actor = approvalActor ?? triggerActor;
        await owner.signInAs({ id: actor.gitlabUserId, username: actor.username });
        const mergeRequest = { iid: 8 + expected.length, sourceBranch: "feature", targetBranch: "main" };
        const review = { agent: "codex" as const, project, mergeRequest, headSha, generation, triggerActor };
        let approvedPlan: { artifactId: string; planHash: string; approvalNoteId: string } | undefined;
        if (approvalActor) {
          const prior = await store.createTask({ ...review, trigger: "MR_FIX_PLAN", payload: {} });
          const plan = await store.createMergeRequestPlanArtifact({ taskId: prior.id, projectId: project.id,
            mergeRequestIid: mergeRequest.iid, sourceBranch: mergeRequest.sourceBranch, targetBranch: mergeRequest.targetBranch,
            headSha, generation, planHash, sourcePath: "/synthetic/plan.md", sourceTokenHash: "fixture",
            publicSourceUrl: "https://example.test/plan", plannotatorUrl: "https://example.test/annotation" });
          await store.updateTask(prior.id, { status: "COMPLETED", completedAt: new Date().toISOString() });
          approvedPlan = { artifactId: plan.id, planHash, approvalNoteId: "42" };
        }
        const task = await store.createTask({
          ...review, approvalActor, trigger: approvalActor ? "MR_FIX_PLAN_APPROVED_IMPLEMENTATION" : "SLASH_REVIEW",
          payload: mergeProviderResolvedPayload({ ...(native && { runnerSubstrateReview: true }), ...(approvedPlan && { approvedPlan }) },
            { provider: "custom", gateway: "codex-native-oauth" }, { model, credential }),
        });
        if (approvedPlan && approvalActor) {
          const result = await store.approveMergeRequestPlanArtifact({ artifactId: approvedPlan.artifactId,
            approvalNoteId: approvedPlan.approvalNoteId, implementationTaskId: task.id, approvalActor, approvedByUsername: actor.username });
          expect(result.status).toBe("approved");
        }
        await store.updateTask(task.id, { status: "RUNNING", runOwner: "owner", runClaimUntil: "2100-01-01T00:00:00Z" });
        const token = native ? randomUUID() : (await tokens.issue({ taskId: task.id, credentialId })).token;
        const bind = async (identity: ReturnType<typeof reviewActor>) => {
          expect(await receipts.stageInput(task.id, "owner", task.id, {
            targetSha: headSha, baseSha: headSha, targetBranch: mergeRequest.targetBranch, prompt: "Fixture review",
            repositoryUrl: "https://git.example.test/example/project.git",
            ...(approvedPlan && { outputKind: "approved-mr-implementation" as const, sourceBranch: mergeRequest.sourceBranch,
              approvedPlan: { ...approvedPlan, approverUserId: actor.gitlabUserId } }),
          })).toBe(true);
          await runs.reserve({ actor: identity, runId: task.id, taskId: task.id, targetSha: headSha, planHash,
            templateVersion: "test", actorTemplate: { atespace: "ci", name: "review-template" } });
          expect(await runs.compareAndSet(task.id, 0, { state: "running", actorUid: identity.uid })).toBeDefined();
          const { publicKey } = generateKeyPairSync("ed25519");
          expect(await receipts.bindManagerKey(task.id, identity, publicKey.export({ format: "jwk" }).x!)).toBe("accepted");
        };
        const used = credentialAuditToStoreInput(credentialUsedAuditRecord({ task, agent: "codex", credential }));
        await store.createAuditEvent(used);
        await store.createAuditEvent(used);
        const url = native ? SUBSTRATE_CODEX_GATEWAY_BASE_PATH + "/responses" : "/proxy/openai/" + credentialId + "/v1/responses";
        const cancel = async () => {
          expect(await cancelTaskIfActive(task.id, store, undefined, undefined, undefined, undefined, {
            revokeProxyTaskTokens: async taskId => { await tokens.revoke({ taskId }); },
          })).toBe(true);
        };
        let usage;
        if (guests) {
          usage = await guests.run(url, model, token, mode, bind, cancel);
          if (!approvalActor) await vi.waitFor(async () => {
            expect(upstreamCancellations).toBe(mode === "cancel" ? 1 : 2);
            expect(await reader.listAuditEvents({ taskId: task.id, actions: ["model_request"] })).toHaveLength(1);
            expect(await reader.listTaskUsageSamples(project.id, task.id)).toMatchObject(mode === "unknown" ? [] : [{ totalTokens: 11 }]);
          }, { timeout: 5000 });
        } else {
          if (native) await bind(reviewActor(token));
          for (const body of replies.slice(0, approvalActor ? 3 : 1)) {
            const response = await gateway.inject({ method: "POST", url, headers: { authorization: "Bearer " + token },
              payload: { model, input: "fixture", store: false, stream: true } });
            expect(response.statusCode).toBe(200);
            expect(response.body).toBe(body);
          }
          if (!approvalActor) await cancel();
          else usage = { input_tokens: 10, output_tokens: 5 };
        }
        if (approvalActor) {
          if (!native) await store.addLog(task.id, "stdout", JSON.stringify({ type: "turn.completed", thread_id: task.id, usage }));
          await store.updateTask(task.id, { status: "COMPLETED", completedAt: new Date().toISOString() });
        }
        const attempts = await owner.app.inject({ url: `/api/token-usage/tasks/${usageTaskRef(task)}?taskId=${task.id}`, headers: owner.headers });
        expect(attempts.statusCode).toBe(200);
        const summary = attempts.json();
        expect(summary).toMatchObject({ status: approvalActor ? "COMPLETED" : "CANCELLED", retryCount: 0 });
        const evidence: ReturnType<typeof modelRequestEvidence> = summary.requests;
        expect(evidence.every(row => row.gateway === (native ? "substrate_actor" : "task_token"))).toBe(true);
        const outcomes = evidence.map(row => [row.outcome, row.totalTokens]).sort();
        expect(outcomes).toEqual(mode === "retry" ? [["processed", 12], ["processed", 15], ["usage_missing", null]]
          : mode === "cancel" ? [["processed", 11]] : [["usage_missing", null]]);
        const totalTokens = mode === "retry" ? 27 : mode === "cancel" ? 11 : null;
        expected.push({ taskId: task.id, mode, actor, totalTokens, outcomes, status: summary.status });
      }
      expect(replies).toEqual([]);
      expect(await reader.listAuditEvents({ credentialId, actions: ["credential_used"] })).toHaveLength(6);
      const events = await reader.listTokenUsageEvents("2000-01-01T00:00:00.000Z", "2100-01-01T00:00:00.000Z", { credentialId });
      expect(events.map(row => row.totalTokens).sort()).toEqual([11, 12, 15]);
      const to = shanghaiDay();
      const result = await owner.app.inject({ method: "GET", headers: owner.headers,
        url: `/api/credentials/${credentialId}/usage?from=${from}&to=${to}` });
      expect(result.statusCode).toBe(200);
      const report = result.json();
      expect(report).toMatchObject({ from, to, totalTokens: 38, unallocatedTaskCount: 0 });
      expect(report.tasks).toHaveLength(2);
      for (const { taskId, actor, totalTokens } of expected) {
        const rows = events.filter(row => row.taskId === taskId);
        const detail = await owner.app.inject({ url: "/api/tasks/" + taskId, headers: owner.headers });
        expect(detail.statusCode).toBe(200);
        if (totalTokens === null) {
          expect(rows).toEqual([]);
          expect(detail.json().tokenUsage.samples).toEqual([]);
          expect(report.tasks).not.toContainEqual(expect.objectContaining({ taskId }));
          continue;
        }
        expect(rows.every(row => row.credentialId === credentialId && row.usageActorGitlabUserId === actor.gitlabUserId)).toBe(true);
        expect(rows.reduce((sum, row) => sum + row.totalTokens, 0)).toBe(totalTokens);
        expect(report.tasks).toContainEqual(expect.objectContaining({ taskId, actorUsername: actor.username,
          projectPath: project.pathWithNamespace, totalTokens, retained: true }));
        expect(detail.json().tokenUsage.total.totalTokens).toBe(totalTokens);
      }
      const dashboard = await owner.app.inject({ url: `/api/token-usage?projectId=${project.id}&from=${from}&to=${to}`, headers: owner.headers });
      expect(dashboard.json().period.total).toMatchObject({ inputTokens: 26, outputTokens: 12, totalTokens: 38 });
      expect(await history()).toEqual(before);
      await guests?.save({ upstreamCancellations, historicalRowUnchanged: true, tasks: expected,
        ledger: events.map(e => e.totalTokens), credential: report.totalTokens,
        unallocated: report.unallocatedTaskCount, project: dashboard.json().period.total, gatewayRetries: 0, clientRetries: 1 });
    } finally { await Promise.all([gateway.close(), owner.cleanup()]); }
  }, process.env.METER_GUEST_IMAGE ? 300_000 : 15_000);

  it("does not replay an exchange when the response may have been lost", async () => {
    const store = new PrismaTaskStore(first);
    const credential = await store.createCredential({
      agent: "codex", method: "oauth", label: "fixture", ownerGitlabUserId: 7, ownerUsername: "alice",
    });
    await writeCredentialMaterial(path.join(root, credential.id), "codex", "json", JSON.stringify({
      auth_mode: "chatgpt", tokens: { access_token: "expired", refresh_token: "fixture-refresh" },
    }));
    const fetcher = vi.fn<typeof fetch>().mockRejectedValue(new TypeError("lost", { cause: { code: "UND_ERR_SOCKET" } }));
    const authorize = createNativeCodexModelAuthorization({ config: { credentialsRoot: root }, store, db: first, fetcher });
    const denied = vi.fn();
    expect(await authorize.withDiagnostics(credential, denied)).toBeUndefined();
    expect(denied.mock.calls).toEqual([["oauth_refresh_failed"]]);
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("diagnoses a rejected renewal without exposing its response or changing Docker authorization", async () => {
    const store = new PrismaTaskStore(first);
    const credential = await store.createCredential({
      agent: "codex", method: "oauth", label: "fixture", ownerGitlabUserId: 7, ownerUsername: "alice",
    });
    const fetcher = vi.fn<typeof fetch>(async () => new Response("private-provider-error", { status: 401 }));
    const authorize = createNativeCodexModelAuthorization({ config: { credentialsRoot: root }, store, db: first, fetcher });
    const denied = vi.fn();
    await writeCredentialMaterial(path.join(root, credential.id), "codex", "json", JSON.stringify({
      auth_mode: "chatgpt", tokens: { access_token: "fixture-expired", refresh_token: "fixture-refresh" },
    }));
    expect(await authorize.withDiagnostics(credential, denied)).toBeUndefined();
    expect(denied.mock.calls).toEqual([["oauth_refresh_rejected"]]);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(await authorize(credential)).toBeUndefined();
    expect(denied).toHaveBeenCalledOnce();
    expect(await first.axCredentialReservation.count()).toBe(0);
  });

  it("exchanges the same expired Codex OAuth generation once across gateway replicas", async () => {
    const store = new PrismaTaskStore(first);
    const credential = await store.createCredential({
      agent: "codex", method: "oauth", label: "fixture", ownerGitlabUserId: 7, ownerUsername: "alice",
    });
    const config = { credentialsRoot: root };
    const directory = path.join(root, credential.id);
    const jwt = (lifetimeSeconds: number) => {
      const exp = Math.floor(Date.now() / 1000) + lifetimeSeconds;
      return `fixture.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.signature`;
    };
    await writeCredentialMaterial(directory, "codex", "json", JSON.stringify({
      auth_mode: "chatgpt",
      tokens: { access_token: jwt(-60), refresh_token: "fixture-refresh-original", account_id: "fixture-workspace" },
    }));
    const replacement = jwt(300);
    let allowRefresh!: () => void;
    const responseGate = new Promise<void>(resolve => { allowRefresh = resolve; });
    const fetcher = vi.fn<typeof fetch>(async () => {
      await responseGate;
      return Response.json({ access_token: replacement, refresh_token: "fixture-refresh-rotated" });
    });
    const authorize = createNativeCodexModelAuthorization({ config, store, db: first, fetcher });
    const authorizeElsewhere = createNativeCodexModelAuthorization({ config, store: new PrismaTaskStore(second), db: second, fetcher });
    const original = authorize(credential);
    let concurrent: ReturnType<typeof authorize> | undefined;
    try {
      await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1), { timeout: 4_000 });
      concurrent = authorizeElsewhere(credential);
      await waitForRefreshWaiter();
      allowRefresh();
      const refreshed = { bearer: replacement, expiresAt: expect.any(Number), accountId: "fixture-workspace", refreshAfterUnauthorized: expect.any(Function) };
      await expect(Promise.all([original, concurrent])).resolves.toEqual([refreshed, refreshed]);
      expect(fetcher).toHaveBeenCalledTimes(1);
      const [, init] = fetcher.mock.calls[0]!;
      expect(JSON.parse(String(init?.body))).toMatchObject({ grant_type: "refresh_token", refresh_token: "fixture-refresh-original" });
      expect(await store.getCredential(credential.id)).toMatchObject({ id: credential.id, fingerprint: expect.any(String) });
      expect(await first.axCredentialReservation.count()).toBe(0);
    } finally {
      allowRefresh();
      await Promise.allSettled([original, concurrent]);
    }
  }, 15_000);
});
