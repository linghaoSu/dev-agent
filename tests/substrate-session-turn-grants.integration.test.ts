import { queueSubstratePublicMrQuestion } from "../apps/server/src/http/substrate-public-mr-question.ts";
import { substrateActorName } from "../apps/server/src/runtime/substrate/actor-service.ts";
import { liveAnswerPorts } from "../apps/server/src/runtime/substrate/live-answer-wiring.ts";
import { Worker } from "../apps/server/src/worker.ts";
import { EventEmitter } from "node:events";
import { PrismaTaskStore } from "../apps/server/src/prisma-store.ts";
import { composeNativeTurnAnswers } from "../apps/server/src/runtime/substrate/live-answer-composition.ts";
import { ForegroundSessionTurns, TurnReadWindow } from "../apps/server/src/runtime/substrate/session-turn-foreground.ts";
import type { SessionTurnApproval } from "../apps/server/src/runtime/substrate/session-turn-selection.ts";
import { postgresLiveAnswerAttempts } from "../apps/server/src/runtime/substrate/live-answer-attempt.ts";
import { dockerAskNoteDedupeKey } from "../apps/server/src/store.ts";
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

  async function createAsk(binding: SessionTurnApproval["binding"], approvalId: string) {
    const { projectId, mergeRequestIid, gitlabUserId, generation, credentialId, taskId, sessionId, headSha } = binding;
    const scope = { projectId, mergeRequestIid, gitlabUserId, generation, credentialId, taskId, sessionId, headSha, approvalId, ...note };
    const attempt = { taskId: randomUUID(), runOwner: randomUUID(), runId: randomUUID(), scope };
    const data = {
      id: attempt.taskId, runOwner: attempt.runOwner, runClaimUntil: new Date(binding.authorizedUntil),
      projectId, projectPath: "test/project", mergeRequestIid, generation, headSha,
      trigger: "SESSION_ASK" as const, agent: "codex" as const, status: "RUNNING" as const,
      triggerActorJson: { gitlabUserId, username: "fixture" },
      dedupeKey: dockerAskNoteDedupeKey(projectId, mergeRequestIid, note.noteId),
      commandJson: { kind: "ask", message: "approved-terminal-turn=" + approvalId + "\nWhy?" },
      payloadJson: {
        runnerSubstrateReview: true, substrateTurnNoteDigest: note.noteDigest,
        providerResolved: { actual: "custom", gateway: "codex-native-oauth", credentialId },
        axPublicMrQuestion: { reviewTaskId: taskId, noteId: note.noteId, gitlabUserId, credentialId,
          liveSelection: { sessionId, turnId: approvalId } },
      },
    };
    await db.$transaction(tx => tx.task.create({ data }));
    return { data, attempt };
  }

  async function liveTask() {
    const { pin, store } = await fixture();
    const { binding, approvalId } = pin;
    const { data, attempt } = await createAsk(binding, approvalId);
    const gate = postgresLiveAnswerAttempts(db);
    expect(await store.current(binding)).toBe(true);
    expect(await store.current({ ...binding, inputRevision: 1 })).toBe(false);
    expect(await store.reserve(pin, signal)).toBe(true);
    expect(await gate.reserve(attempt)).toBe(false);
    expect(await store.bind(binding, approvalId, note, signal)).toBeDefined();
    return { attempt, gate, data, binding, store };
  }

  async function foreground() {
    const { pin } = await fixture();
    const { taskId, sessionId, credentialId, gitlabUserId, actorUid, runOwner, openedAt, bootId, authorizedUntil } = pin.binding;
    await db.$transaction(tx => tx.task.update({ where: { id: taskId }, data: {
      groupKey: "mr:42:9", publishedReviewDiscussionsJson: [{ findingIndex: 0, discussionId: "public", noteUrl: "/merge_requests/9#note_15" }],
      reportStatus: "REPORTED", reportableGeneration: pin.binding.generation, reportableHeadSha: pin.binding.headSha,
      startedAt: new Date(openedAt), triggerActorJson: { gitlabUserId, username: "fixture" },
      payloadJson: { runnerSubstrateReview: true,
        providerResolved: { credentialId, actual: "custom", gateway: "codex-native-oauth" } },
    } }));
    const store = new PrismaTaskStore(db as never);
    const task = (await store.getTask(taskId))!;
    const idle = new SubstrateSessionIdleStore(db);
    const runs: Parameters<typeof composeNativeTurnAnswers>[1] = { get: async () => undefined };
    const answers = composeNativeTurnAnswers(db, runs, async () => { throw Error("unused"); });
    const owner = { taskId, sessionId, gitlabUserId, actorUid, runOwner, openedAt };
    const live = new ForegroundSessionTurns(answers, store, idle);
    const process = Object.assign(new EventEmitter(), { write() {}, async terminate() {} });
    const window = new TurnReadWindow();
    let reads = 0;
    live.register(process, { owner, bootId, credentialId, tokenExpiresAt: authorizedUntil, window, channel: {
      supportsTurns: true,
      async readLatestCompletedTurn(deadline, expected) {
        if (!await window.authorize(deadline) || (expected && expected !== pin.turnId)) return;
        reads++;
        return { threadId: pin.threadId, turnId: pin.turnId, preview: { text: "fixture request", answer: "fixture reply" } };
      },
    } });
    const attach = (lifetime: AbortSignal, check?: () => Promise<void>) => live.attach({
      process, task, opening: { id: sessionId, createdAt: openedAt }, gitlabUserId, lifetime,
      redact: value => value, authorizeOwner: async () => { await check?.(); return authorizedUntil; },
    })!;
    return { answers, attach, store, runs, binding: pin.binding, reads: () => reads, idle, owner };
  }

  it("shares a PostgreSQL foreground grant from authenticated admission through one sanitized public answer", async () => {
    const { store, runs, answers, attach, binding } = await foreground();
    const { credentialId, headSha } = binding;
    const selection = attach(signal);
    const preview = await selection.select();
    const approvalId = await selection.confirm(preview!.turnId);
    expect(approvalId).toBeTruthy();
    const message = "approved-terminal-turn=" + approvalId + "\nWhy?";
    const published = { id: 292, author: { id: 7 }, project_id: 42, noteable_id: 80, noteable_iid: 9,
      noteable_type: "MergeRequest", body: "/ask " + message, system: false, internal: false };
    const getMergeRequestNote = async () => published;
    const gitlabForUser = () => ({ getMergeRequestNote, getMergeRequest: async () =>
      ({ id: 80, project_id: 42, iid: 9, state: "opened", sha: headSha }) });
    const userAuth = {
      authenticateUserId: async () => ({ id: 7, username: "fixture", scopes: ["read_api"], accessToken: "synthetic",
        accessTokenExpiresAt: new Date(binding.authorizedUntil).toISOString() }),
      projectAccessLevel: async (): Promise<number> => 30,
    };
    const attribution = { credentialId, label: "fixture", ownerUsername: "fixture", source: "explicit" as const };
    const createMergeRequestNote = vi.fn(async (_request: { body: string }) => ({ id: 700 }));
    const { bridge } = answers;
    const execute = vi.fn<typeof answers.execute>(async ({ runId, taskId, targetSha, assertLive, settle }) => {
      await assertLive();
      const actor = { name: substrateActorName(runId), atespace: "test" }, uid = randomUUID();
      runs.get = async id => id === runId ? { taskId, runId, actor, targetSha, progress: { actorUid: uid, state: "running" },
        actorTemplate: { ...actor, name: "evidence" }, templateVersion: "trusted", revision: 2, planHash: "plan" } : undefined;
      const read = async () => (await bridge.read({ ...actor, uid }, runId))!;
      const exchange = await read();
      const input = await bridge.input(exchange);
      expect(input?.prompt).toContain("fixture reply");
      expect(await bridge.bind(exchange, Buffer.alloc(32, 1).toString("base64url"), input!.inputSha256)).toBe(true);
      expect(await bridge.consume(await read())).toBe(true);
      expect(await bridge.consume(await read())).toBe(false);
      expect(await bridge.stage(await read(), "Safe answer synthetic-bot-credential")).toBe(true);
      expect(await settle()).toBe(true);
    });
    const { nativeTurnAnswers, nativeTurnDispatch } = liveAnswerPorts({ ...answers, execute }, {
      store, userAuth, gitlabForUser, gitlab: { createMergeRequestNote }, secrets: ["synthetic-bot-credential"],
      resolveCredentialAttribution: async () => attribution,
      gate: async () => ({ kind: "allowed", halt: false, attribution,
        resolution: { ...attribution, method: "oauth", ownerGitlabUserId: 7, bindingId: "one", ok: true, exclusions: [] } }),
    });
    const enqueue = vi.fn(async () => {});
    const request = {
      config: { gitlabUrl: "https://gitlab.example.com", webhookSecret: "synthetic" }, webhookAuthenticated: true,
      command: { kind: "ask", message }, turns: nativeTurnAnswers, store, queue: { enqueue },
      payload: { project: { id: 42, path_with_namespace: "test/project" }, user: { id: 7 },
        merge_request: { iid: 9, source_branch: "topic", target_branch: "main", last_commit: { id: headSha } },
        object_attributes: { id: published.id, note: published.body } },
      userAuth, gitlabClient: { getMergeRequestNote, createMergeRequestNote }, gitlabUserClientFactory: gitlabForUser,
      launchGate: { preflight: async () => ({ admit: true, payload: { providerPreResolved: { agent: "codex",
        credentialId, method: "oauth", resolvedAt: new Date().toISOString() } } }) },
    } as unknown as Parameters<typeof queueSubstratePublicMrQuestion>[0];
    const queued = await queueSubstratePublicMrQuestion(request);
    expect(queued.status).toBe("queued");
    expect(enqueue).toHaveBeenCalledWith(queued.taskId);
    expect(createMergeRequestNote).not.toHaveBeenCalled();
    const worker = new Worker(store, {} as ConstructorParameters<typeof Worker>[1],
      {} as ConstructorParameters<typeof Worker>[2], undefined, { nativeTurnDispatch });
    await worker.processTask(String(queued.taskId));
    await worker.processTask(String(queued.taskId));
    const terminal = await store.getTask(String(queued.taskId));
    expect(terminal).toMatchObject({ status: "COMPLETED", reportStatus: "REPORTED",
      payload: { substrateTurnAttempt: { phase: "publishing" } } });
    expect(JSON.stringify(terminal)).not.toMatch(/fixture (request|reply)|Safe answer|synthetic-bot-credential/);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(createMergeRequestNote).toHaveBeenCalledTimes(1);
    expect(createMergeRequestNote.mock.calls[0]![0].body).toBe("Safe answer [REDACTED]");
    expect(createMergeRequestNote.mock.calls[0]![0].body).not.toContain("synthetic-bot-credential");
    expect(await queueSubstratePublicMrQuestion(request)).toMatchObject({ status: "ask_skipped" });
    expect(createMergeRequestNote).toHaveBeenCalledTimes(1);
  });

  it("withdraws an unseen confirmation on disconnect after PostgreSQL reserve and lets the owner reselect", async () => {
    const f = await foreground();
    const first = new AbortController();
    let lost: string | undefined;
    const inspect = () => other.$queryRawUnsafe<{ approval: string | null; spent: string | null }[]>(
      `SELECT "turnGrant"->>'approvalId' AS approval, "turnGrant"->>'spent' AS spent
        FROM "SubstrateSessionModel" WHERE "sessionId" = $1`, f.binding.sessionId);
    const old = f.attach(first.signal, async () => {
      const approval = (await inspect())[0]?.approval;
      if (approval) { lost = approval; first.abort(); }
    });
    const before = await old.select();
    expect(await old.confirm(before!.turnId)).toBeUndefined();
    expect(lost).toBeTruthy();
    expect(await inspect()).toEqual([{ approval: null, spent: lost }]);
    const next = f.attach(signal);
    const preview = await next.select();
    const id = await next.confirm(preview!.turnId);
    expect(id).toBeTruthy();
    expect(id).not.toBe(lost);
    const { attempt } = await createAsk(f.binding, id!);
    const { attachments, attempts } = f.answers;
    expect(await attachments.bind({ ...attempt.scope, approvalId: lost! }, signal)).toBe(false);
    expect(await attachments.bind(attempt.scope, signal)).toBe(true);
    expect(await attempts.reserve(attempt)).toBe(true);
    expect(await attempts.live(attempt)).toBe(true);
    expect(await attachments.read(attempt.scope, signal)).toBeDefined();
    expect(await attachments.read(attempt.scope, signal)).toBeUndefined();
    expect(f.reads()).toBe(5);
    expect(await attempts.claimReply(attempt)).toBe(true);
    expect(await attempts.claimReply(attempt)).toBe(false);
    await attachments.finish(attempt.scope);
  });

  it.each(["owner", "input", "credential"])("blocks the foreground read after a concurrent %s change", async change => {
    const f = await foreground();
    const selection = f.attach(signal);
    const preview = await selection.select();
    const approval = await selection.confirm(preview!.turnId);
    expect(approval).toBeTruthy();
    const { attempt } = await createAsk(f.binding, approval!);
    const { attachments, attempts } = f.answers;
    expect(await attachments.bind(attempt.scope, signal)).toBe(true);
    expect(await attempts.reserve(attempt)).toBe(true);
    if (change === "credential") await other.$executeRawUnsafe(`UPDATE "AgentCredential" SET "disabledReason" = 'revoked'`);
    if (change === "owner") await other.$executeRawUnsafe(`UPDATE "SubstrateSessionIdle" SET "runOwner" = $1`, randomUUID());
    if (change === "input") await other.$executeRawUnsafe(
      `UPDATE "SubstrateSessionIdle" SET "checkpointJson" = jsonb_set("checkpointJson", '{inputRevision}', '1')`);
    expect(await attachments.read(attempt.scope, signal)).toBeUndefined();
    expect(f.reads()).toBe(2);
    expect(await attempts.claimReply(attempt)).toBe(false);
  });

  it("burns the read and reply once across independent owners without persisting content", async () => {
    const { attempt, gate, data } = await liveTask();
    const second = postgresLiveAnswerAttempts(other);
    const next = { ...attempt, runId: randomUUID() };
    expect(await gate.reserve({ ...attempt, runOwner: randomUUID() })).toBe(false);
    expect(await gate.reserve({ ...attempt, scope: { ...attempt.scope, noteDigest: "a".repeat(64) } })).toBe(false);
    const won = await Promise.all([gate.reserve(attempt), second.reserve(next)]);
    expect(won.filter(Boolean)).toHaveLength(1);
    const winner = won[0] ? attempt : next;
    expect(await gate.live(won[0] ? next : attempt)).toBe(false);
    expect(await gate.live(winner)).toBe(true);
    const posted = await Promise.all([gate.claimReply(winner), second.claimReply(winner)]);
    expect(posted.filter(Boolean)).toHaveLength(1);
    expect(await second.live(winner)).toBe(false);
    expect(await second.reserve(winner)).toBe(false);
    expect(await second.claimReply(winner)).toBe(false);
    const row = await db.$transaction(tx => tx.task.findUniqueOrThrow({ where: { id: winner.taskId } }));
    expect(row.payloadJson).toEqual({ ...data.payloadJson,
      substrateTurnAttempt: { digest: expect.stringMatching(/^[a-f0-9]{64}$/), phase: "publishing" } });
  });

  it.each(["detach", "revoked", "owner", "expired", "cancelled", "head"])(
    "rejects a pending reply after %s without permitting another model call", async mode => {
      const { attempt, gate, store, binding } = await liveTask();
      expect(await gate.reserve(attempt)).toBe(true);
      const replacement = randomUUID();
      if (mode === "detach") expect(await store.clear(binding.sessionId, attempt.scope.approvalId)).toBe(true);
      if (mode === "revoked") await db.$executeRawUnsafe(`UPDATE "AgentCredential" SET "disabledReason" = 'revoked'`);
      if (mode === "head") await db.$executeRawUnsafe(`UPDATE "MergeRequestLifecycle" SET generation = 2`);
      if (mode === "owner") await db.$executeRawUnsafe(`UPDATE "Task" SET "runOwner" = $1 WHERE id = $2`, replacement, attempt.taskId);
      if (mode === "expired") await db.$executeRawUnsafe(`UPDATE "Task" SET "runClaimUntil" = '2001-01-01' WHERE id = $1`, attempt.taskId);
      if (mode === "cancelled") await db.$executeRawUnsafe(`UPDATE "Task" SET status = 'CANCELLED' WHERE id = $1`, attempt.taskId);
      expect(await gate.live(attempt)).toBe(false);
      expect(await gate.claimReply(attempt)).toBe(false);
      expect(await gate.reserve({ ...attempt, runOwner: mode === "owner" ? replacement : attempt.runOwner })).toBe(false);
      expect(await gate.claimReply({ ...attempt, runOwner: replacement })).toBe(false);
    });

  it("does not reuse an existing historical public note under a new generation-specific key", async () => {
    const { attempt, gate, data } = await liveTask();
    await db.$transaction(tx => tx.task.create({ data: { ...data, id: randomUUID(), dedupeKey: "previous",
      generation: 0, status: "COMPLETED", payloadJson: { axPublicMrQuestion: { noteId: note.noteId } } } }));
    expect(await gate.reserve(attempt)).toBe(false);
  });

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
