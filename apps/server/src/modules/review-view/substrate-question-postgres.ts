import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Prisma, type PrismaClient } from "@prisma/client";

import type { PrivateReviewQuestionPromptInput, ReviewViewAskSelection } from "../../ports/review-view-question.ts";
import { isManagerPublicKey } from "../../runtime/substrate/review-manager-proof.ts";
import type { QuestionFailure } from "./ask-store.ts";
import { privateQuestionContext } from "./question-history.ts";
import { claimPrivateQuestion, privateQuestionProducer, questionSql } from "./question-task-postgres.ts";
import type { ProjectCapacity } from "../../project-capacity.ts";

type Actor = { atespace: string; name: string; uid: string };
type Db = Pick<PrismaClient, "$transaction" | "$queryRaw" | "$executeRaw">;
export interface SubstrateQuestionBinding extends PrivateReviewQuestionPromptInput {
  actor: Actor;
  taskId: string;
  questionId: string;
  runId: string;
  runOwner: string;
  gitlabUserId: number;
  selection: ReviewViewAskSelection;
  credentialId: string;
  credentialBindingId?: string;
  credentialOwnerGitlabUserId?: number;
  method: "oauth" | "apikey";
  model: string;
  deadline: string;
  publicKey: string | null;
  inputSha256: string | null;
  consumed: boolean;
  staged: boolean;
}
export type SubstrateQuestionResult = { status: "completed"; answer: string } | { status: "failed" };

interface DirectionOwner {
  gitlabUserId: number;
  projectId: number;
  viewId: string;
  questionId: string;
  credentialId: string;
}
interface Directions {
  requests: string[];
  pending?: { text: string; issued: boolean; ticket: string; confirmed?: boolean };
  applied?: string[];
}
const now = Prisma.sql`(clock_timestamp() AT TIME ZONE 'UTC')`;
const current = Prisma.sql`${questionSql.binding} AND ${questionSql.currentBinding} AND ${questionSql.newestReadyView}
  AND q.status = 'PENDING' AND q."expiresAt" > ${now}`;
const credential = Prisma.sql`c.id = t."payloadJson"#>>'{providerResolved,credentialId}'
  AND ${questionSql.credentialOwner} AND c.agent = 'codex' AND c."disabledReason" IS NULL
  AND ((c.method = 'oauth' AND (t."payloadJson" @> '{"providerResolved":{"actual":"custom","gateway":"codex-native-oauth","nativeMethod":"oauth"}}'::jsonb
    OR t."payloadJson" @> '{"providerResolved":{"actual":"native","nativeMethod":"oauth"}}'::jsonb))
    OR (c.method = 'apikey' AND t."payloadJson" @> '{"providerResolved":{"actual":"custom","gateway":"codex-apikey","nativeMethod":"apiKey"}}'::jsonb))`;

/** Only the private row ever receives the prompt, execution fence or answer. */
export function postgresSubstrateQuestions(db: Db, project: { id: number; pathWithNamespace: string }, imageKey?: Buffer) {
  const pinned = Prisma.sql`t."privateReviewQuestion" AND t.trigger = 'SESSION_ASK' AND t.agent = 'codex'
    AND t."projectId" = ${project.id} AND t."projectPath" = ${project.pathWithNamespace}
    AND t."payloadJson"->'runnerSubstratePrivateQuestion' = 'true'::jsonb
    AND t."payloadJson"->'runnerRoute' IS NULL AND t."payloadJson"->'runnerSubstrateReview' IS NULL
    AND t."runnerExecutionJson" IS NULL`;

  async function lookup(client: Pick<Db, "$queryRaw">, actor: Actor, runId?: string, lock = false) {
    const rows = await client.$queryRaw<(Omit<SubstrateQuestionBinding, "actor" | "deadline" | "images"> & { deadline: Date; encrypted: unknown })[]>(Prisma.sql`
      SELECT t.id AS "taskId", q.id AS "questionId", r."runId", t."runOwner", q."gitlabUserId", q.selection,
        c.id AS "credentialId", c.method::text AS method, t."payloadJson"#>>'{providerResolved,model}' AS model,
        t."payloadJson"#>>'{providerResolved,credentialBindingId}' AS "credentialBindingId",
        (t."payloadJson"#>>'{providerResolved,credentialOwnerGitlabUserId}')::int AS "credentialOwnerGitlabUserId",
        LEAST(t."runClaimUntil", q."expiresAt") AS deadline, q.question, q."projectPromptSnapshot", q."promptLanguageSnapshot",
        q.images AS encrypted,
        q."stagedExecution"->>'publicKey' AS "publicKey", q."stagedExecution"->>'inputSha256' AS "inputSha256",
        coalesce(q."stagedExecution"->'consumed' = 'true'::jsonb, false) AS consumed,
        (q."stagedExecution"->>'status' IS NOT NULL) AS staged
      FROM "SubstrateActorRun" r JOIN "Task" t ON t.id = r."taskId" AND t."substrateReviewRunId" = r."runId"
      JOIN "ReviewViewQuestion" q ON q."taskId" = t.id JOIN "ReviewView" v ON v.id = q."viewId"
      JOIN "AgentCredential" c ON ${credential}
      JOIN "MergeRequestLifecycle" l ON l."projectId" = v."projectId" AND l."mergeRequestIid" = v."mergeRequestIid"
        AND l.generation = v.generation AND l."headSha" = v."headSha" AND l.status = 'OPEN'
      WHERE ${pinned} AND ${current} AND t.status = 'RUNNING' AND t."runOwner" IS NOT NULL AND t."runClaimUntil" > ${now}
        AND r."targetSha" = t."headSha" AND r."reviewScope" IS NULL AND r."sessionId" IS NULL AND r."historyKey" = ''
        AND r.atespace = ${actor.atespace} AND r."actorName" = ${actor.name} AND r."actorUid" = ${actor.uid}
        AND r.state IN ('starting','running') AND (q."stagedExecution" IS NULL OR
          (q."stagedExecution"->>'runId' = r."runId" AND q."stagedExecution"->>'actorUid' = r."actorUid"
            AND q."stagedExecution"->>'runOwner' = t."runOwner"))
        ${runId === undefined ? Prisma.empty : Prisma.sql`AND r."runId" = ${runId}`}
        ${lock ? Prisma.sql`FOR UPDATE OF t,q FOR SHARE OF r,v,c,l` : Prisma.empty}`);
    if (rows.length !== 1) return;
    const { encrypted, ...row } = rows[0]!;
    const context = await privateQuestionContext(client, row, encrypted, imageKey);
    if (context) return { ...row, ...context, actor, deadline: row.deadline.toISOString() };
  }

  // The caller checked the Actor JWT, current GitLab access and the signed body
  // outside this transaction. Never commit against a different scope.
  function change(binding: SubstrateQuestionBinding, action: (tx: Prisma.TransactionClient,
    current: SubstrateQuestionBinding) => Promise<boolean>) {
    return db.$transaction(async tx => {
      const fresh = await lookup(tx, binding.actor, binding.runId, true);
      if (!fresh || !isDeepStrictEqual({ ...binding, staged: fresh.staged }, fresh)) return false;
      return action(tx, fresh);
    });
  }

  // Opt-in happens once at bind, never in response to a viewer request.
  // Keep transient data off the public Task, the binding and owner history.
  function updateDirections(binding: SubstrateQuestionBinding, edit: (state: Directions) => boolean) {
    return change(binding, async (tx, fresh) => {
      if (!fresh.consumed || fresh.staged || !fresh.publicKey || !fresh.inputSha256) return false;
      const [row] = await tx.$queryRaw<{ directions: Directions | null }[]>(Prisma.sql`
        SELECT "stagedExecution"->'directions' AS directions FROM "ReviewViewQuestion" WHERE id = ${fresh.questionId}`);
      if (!row?.directions || !edit(row.directions)) return false;
      return (await tx.$executeRaw(Prisma.sql`UPDATE "ReviewViewQuestion"
        SET "stagedExecution" = jsonb_set("stagedExecution", '{directions}', ${JSON.stringify(row.directions)}::jsonb)
        WHERE id = ${fresh.questionId}`)) === 1;
    });
  }

  // Owner comes from a reauthorized viewer, not from the Actor or request body.
  async function enqueueDirection(binding: SubstrateQuestionBinding, owner: DirectionOwner, requestId: string, text: string) {
    if (owner.gitlabUserId !== binding.gitlabUserId || owner.projectId !== binding.selection.projectId ||
        owner.viewId !== binding.selection.viewId || owner.questionId !== binding.questionId ||
        owner.credentialId !== binding.credentialId || !/^[a-zA-Z0-9_-]{1,128}$/.test(requestId) ||
        !text.trim() || text.length > 4000 || /[\u0000\uD800-\uDFFF]/u.test(text)) return false;
    return updateDirections(binding, state => {
      if (state.pending || state.requests.length >= 4 || state.requests.includes(requestId)) return false;
      state.requests.push(requestId);
      state.pending = { text, issued: false, ticket: randomUUID() };
      return true;
    });
  }

  async function finish(taskId: string, owner: string, mode: "settle" | "fail" | "expire"): Promise<"COMPLETED" | "FAILED" | undefined> {
    const rows = await db.$queryRaw<{ status: "COMPLETED" | "FAILED" }[]>(Prisma.sql`
      WITH t AS MATERIALIZED (
        SELECT * FROM "Task" t WHERE t.id = ${taskId} AND ${pinned}
          AND t.status = 'RUNNING' AND t."runOwner" = ${owner}
          AND ${mode === "expire" ? Prisma.sql`t."runClaimUntil" <= ${now}` : Prisma.sql`t."runClaimUntil" > ${now}`}
          FOR UPDATE
      ), outcome AS (
        SELECT q.id, CASE WHEN q."stagedExecution"->>'status' = 'completed' AND q."stagedAnswer" IS NOT NULL
          AND q."stagedExecution"->>'runId' = t."substrateReviewRunId" AND q."stagedExecution"->>'runOwner' = t."runOwner"
          AND ${current} AND EXISTS (SELECT 1 FROM "AgentCredential" c WHERE ${credential} FOR SHARE)
          THEN 'COMPLETED' ELSE 'FAILED' END AS status, q."stagedExecution"->>'modelFailure' AS failure,
          q."stagedExecution"->>'rateLimitRetryAt' AS retry_at
        FROM t JOIN "ReviewViewQuestion" q ON q."taskId" = t.id JOIN "ReviewView" v ON v.id = q."viewId"
        WHERE q.status = 'PENDING' ${mode === "settle" ? Prisma.sql`AND q."stagedExecution"->>'status' IS NOT NULL` : Prisma.empty}
        FOR UPDATE OF q
      ), done AS (
        UPDATE "ReviewViewQuestion" q SET status = o.status, images = NULL, "stagedExecution" = NULL, "stagedAnswer" = NULL,
          answer = CASE WHEN o.status = 'COMPLETED' THEN q."stagedAnswer" ELSE NULL END
        FROM outcome o WHERE o.id = q.id RETURNING q."taskId", q.status, o.failure, o.retry_at
      )
      UPDATE "Task" task SET status = COALESCE(done.status,'FAILED')::"TaskStatus", "completedAt" = ${now},
        "payloadJson" = CASE WHEN done.status = 'FAILED' AND done.failure = 'model_limit' AND done.retry_at IS NOT NULL
          THEN task."payloadJson" || jsonb_build_object('rateLimitRetryAt', done.retry_at) ELSE task."payloadJson" END,
        "errorMessage" = CASE
          WHEN done.status = 'FAILED' AND done.failure IN ('model_http', 'model_auth', 'model_key', 'model_limit', 'model_access', 'timeout')
            THEN 'private_question_' || done.failure
          ELSE task."errorMessage" END,
        "runOwner" = NULL, "runClaimUntil" = NULL, "workerPhase" = NULL
      FROM t LEFT JOIN done ON done."taskId" = t.id WHERE task.id = t.id
        ${mode === "settle" ? Prisma.sql`AND done.status IS NOT NULL` : Prisma.empty}
      RETURNING task.status`);
    return rows[0]?.status;
  }

  return {
    create: privateQuestionProducer(db, project, imageKey),
    async claim(taskId: string, owner: string, until: Date, runId: string, capacity?: ProjectCapacity) {
      if (!owner || !Number.isFinite(until.getTime()) || !/^[A-Za-z0-9_-]{1,128}$/.test(runId)) return false;
      return claimPrivateQuestion(db, taskId, capacity, Prisma.sql`
        UPDATE "Task" t SET status = 'RUNNING', "runOwner" = ${owner}, "runClaimUntil" = ${until},
          "processAfter" = NULL, "payloadJson" = t."payloadJson" - 'projectCapacityWait',
          "startedAt" = ${now}, "workerPhase" = 'PREPARING', "substrateReviewRunId" = ${runId}
        FROM "ReviewViewQuestion" q JOIN "ReviewView" v ON v.id = q."viewId"
        WHERE t.id = ${taskId} AND ${pinned} AND ${current} AND t.status = 'PENDING'
          AND t."startedAt" IS NULL AND t."runOwner" IS NULL AND t."runClaimUntil" IS NULL
          AND t."substrateReviewRunId" IS NULL AND q."stagedExecution" IS NULL AND q."stagedAnswer" IS NULL
          AND (t."processAfter" IS NULL OR t."processAfter" <= ${now}) AND ${until} > ${now}
          AND EXISTS (SELECT 1 FROM "AgentCredential" c WHERE ${credential} FOR SHARE)`);
    },
    async live(taskId: string, owner: string, runId: string, targetSha: string) {
      const [row] = await db.$queryRaw<{ id: string }[]>(Prisma.sql`
        SELECT t.id FROM "Task" t JOIN "ReviewViewQuestion" q ON q."taskId" = t.id
        JOIN "ReviewView" v ON v.id = q."viewId" JOIN "AgentCredential" c ON ${credential}
        WHERE t.id = ${taskId} AND ${pinned} AND ${current} AND t.status = 'RUNNING'
          AND t."runOwner" = ${owner} AND t."runClaimUntil" > ${now}
          AND t."substrateReviewRunId" = ${runId} AND t."headSha" = ${targetSha}`);
      return Boolean(row);
    },
    // A rejected claim might just have lost to another worker. Retire only
    // pending rows whose original view or owner credential is no longer valid.
    async rejectStale(taskId: string) {
      return (await db.$executeRaw(Prisma.sql`
        WITH stopped AS (
          UPDATE "Task" t SET status = 'FAILED', "completedAt" = ${now}
          WHERE t.id = ${taskId} AND ${pinned} AND t.status = 'PENDING'
            AND t."startedAt" IS NULL AND t."runOwner" IS NULL AND t."runClaimUntil" IS NULL
            AND NOT EXISTS (
              SELECT 1 FROM "ReviewViewQuestion" q JOIN "ReviewView" v ON v.id = q."viewId", "AgentCredential" c
              WHERE ${current} AND ${credential})
          RETURNING t.id
        )
        UPDATE "ReviewViewQuestion" q SET status = 'FAILED', images = NULL FROM stopped
        WHERE q."taskId" = stopped.id AND q.status = 'PENDING'`)) === 1;
    },
    read: (actor: Actor, runId?: string) => lookup(db, actor, runId),
    bind(binding: SubstrateQuestionBinding, publicKey: string, inputSha256: string, control?: "steer-v1") {
      if (!isManagerPublicKey(publicKey) || !/^[a-f0-9]{64}$/.test(inputSha256)) return Promise.resolve(false);
      return change(binding, async (tx, fresh) => {
        if (fresh.consumed || fresh.staged) return false;
        const state = { runId: fresh.runId, actorUid: fresh.actor.uid, runOwner: fresh.runOwner, publicKey, inputSha256,
          ...(control === "steer-v1" ? { directions: { requests: [] } } : {}) };
        if (fresh.publicKey) {
          const [row] = await tx.$queryRaw<{ matches: boolean }[]>(Prisma.sql`
            SELECT "stagedExecution" = ${JSON.stringify(state)}::jsonb AS matches FROM "ReviewViewQuestion" WHERE id = ${fresh.questionId}`);
          return row?.matches === true;
        }
        return (await tx.$executeRaw(Prisma.sql`UPDATE "ReviewViewQuestion"
          SET "stagedExecution" = ${JSON.stringify(state)}::jsonb WHERE id = ${fresh.questionId}`)) === 1;
      });
    },
    consume(binding: SubstrateQuestionBinding) {
      return change(binding, async (tx, fresh) => {
        if (!fresh.publicKey || fresh.consumed || fresh.staged) return false;
        return (await tx.$executeRaw(Prisma.sql`UPDATE "ReviewViewQuestion"
          SET "stagedExecution" = "stagedExecution" || '{"consumed":true}'::jsonb WHERE id = ${fresh.questionId}`)) === 1;
      });
    },
    // Only the relay can record this observation. The signed result still decides the outcome.
    recordModelFailure(binding: SubstrateQuestionBinding, reason: QuestionFailure) {
      return change({ ...binding, consumed: true }, async (tx, fresh) => {
        if (fresh.staged) return false;
        return (await tx.$executeRaw(Prisma.sql`UPDATE "ReviewViewQuestion"
          SET "stagedExecution" = "stagedExecution" || ${JSON.stringify(typeof reason === "string" ? { modelFailure: reason } : reason)}::jsonb
          WHERE id = ${fresh.questionId}`)) === 1;
      });
    },
    enqueueDirection,
    async direct(owner: DirectionOwner, launch: { model: string; method: "oauth" | "apikey" },
      requestId: string, text: string) {
      if (owner.projectId !== project.id) return false;
      // Resolve the private Actor server-side. The browser supplies no execution identifier.
      const rows = await db.$queryRaw<(Actor & { runId: string })[]>(Prisma.sql`
        SELECT r.atespace, r."actorName" AS name, r."actorUid" AS uid, r."runId"
        FROM "ReviewViewQuestion" q JOIN "Task" t ON t.id = q."taskId"
        JOIN "SubstrateActorRun" r ON r."taskId" = t.id AND r."runId" = t."substrateReviewRunId"
        WHERE q.id = ${owner.questionId} AND q."viewId" = ${owner.viewId}
          AND q."gitlabUserId" = ${owner.gitlabUserId} AND q.status = 'PENDING'
          AND ${pinned} AND t.status = 'RUNNING' AND r."actorUid" IS NOT NULL
          AND q."stagedExecution" ? 'directions' AND q."stagedExecution"->>'status' IS NULL`);
      if (rows.length !== 1) return false;
      const { runId, ...actor } = rows[0]!;
      const binding = await lookup(db, actor, runId);
      if (!binding || binding.model !== launch.model || binding.method !== launch.method) return false;
      return enqueueDirection(binding, owner, requestId, text);
    },
    // An empty signed poll can never be reused to obtain a future instruction.
    async directionTicket(binding: SubstrateQuestionBinding, sequence: number) {
      if (!binding.consumed || binding.staged || !binding.inputSha256) return;
      const [row] = await db.$queryRaw<{ ticket: string }[]>(Prisma.sql`
        SELECT q."stagedExecution"#>>'{directions,pending,ticket}' AS ticket
        FROM "ReviewViewQuestion" q WHERE q.id = ${binding.questionId} AND q.status = 'PENDING'
          AND q."stagedExecution"->>'runId' = ${binding.runId}
          AND q."stagedExecution"->>'actorUid' = ${binding.actor.uid}
          AND q."stagedExecution"->>'inputSha256' = ${binding.inputSha256}
          AND q."stagedExecution"#>'{directions,pending,issued}' = 'false'::jsonb
          AND jsonb_array_length(q."stagedExecution"#>'{directions,requests}') = ${sequence}`);
      return row?.ticket;
    },
    // At most one delivery. Ambiguous RPCs must fail closed, never retry on another turn.
    async takeDirection(binding: SubstrateQuestionBinding, sequence: number, ticket: string) {
      let command: { sequence: number; text: string } | undefined;
      const taken = await updateDirections(binding, state => {
        if (!state.pending || state.pending.issued || state.pending.ticket !== ticket || state.requests.length !== sequence) return false;
        state.pending.issued = true;
        command = { sequence: state.requests.length, text: state.pending.text };
        return true;
      });
      if (taken && command) return { ...command, kind: "steer" as const, runId: binding.runId,
        actorUid: binding.actor.uid, inputSha256: binding.inputSha256! };
    },
    confirmDirection(binding: SubstrateQuestionBinding, sequence: number, ticket: string) {
      return updateDirections(binding, state => {
        if (!state.pending?.issued || state.pending.confirmed || state.pending.ticket !== ticket ||
            sequence !== state.requests.length) return false;
        state.pending.confirmed = true;
        return true;
      });
    },
    // Each confirmed turn/steer authorizes exactly one further model request.
    // Use the original viewer text in order, never a transcript supplied by the Actor.
    async consumeDirection(binding: SubstrateQuestionBinding, sequence: number, ticket: string) {
      let applied: string[] | undefined;
      const used = await updateDirections(binding, state => {
        if (!state.pending?.confirmed || state.pending.ticket !== ticket || sequence !== state.requests.length ||
            (state.applied?.length ?? 0) !== sequence - 1) return false;
        applied = [...state.applied ?? [], state.pending.text];
        state.applied = applied;
        delete state.pending;
        return true;
      });
      return used ? applied : undefined;
    },
    stage(binding: SubstrateQuestionBinding, result: SubstrateQuestionResult, applied = 0) {
      return change(binding, async (tx, fresh) => {
        const answer = result.status === "completed" ? result.answer.trim() : null;
        if (!fresh.publicKey || (answer !== null && (!fresh.consumed || !answer || answer.length > 24_000))) return false;
        return (await tx.$executeRaw(Prisma.sql`UPDATE "ReviewViewQuestion"
          SET "stagedExecution" = "stagedExecution" || jsonb_build_object('status', ${result.status}::text),
            "stagedAnswer" = ${answer}
          WHERE id = ${fresh.questionId}
            AND (${result.status === "failed"} OR ("stagedExecution"#>'{directions,pending}' IS NULL
              AND COALESCE(jsonb_array_length("stagedExecution"#>'{directions,requests}'), 0) = ${applied}))
            AND ("stagedExecution"->>'status' IS NULL OR
            ("stagedExecution"->>'status' = ${result.status} AND "stagedAnswer" IS NOT DISTINCT FROM ${answer}))`)) === 1;
      });
    },
    settle: (taskId: string, owner: string) => finish(taskId, owner, "settle"),
    fail: async (taskId: string, owner: string) => Boolean(await finish(taskId, owner, "fail")),
    expire: (taskId: string, owner: string) => finish(taskId, owner, "expire"),
  };
}
