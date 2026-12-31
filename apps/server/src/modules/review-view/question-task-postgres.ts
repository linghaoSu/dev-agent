import type { ChatActivity } from "../../review-question-context.ts";
import { privateQuestionContext, sameQuestionProvider } from "./question-history.ts";
import { sealReviewQuestionImages, type ReviewQuestionImage } from "../../review-question-images.ts";
import { randomUUID } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import { projectCapacityDelay, runningProjectTasks, type ProjectCapacity } from "../../project-capacity.ts";
import { PROJECT_CAPACITY_WAIT_KEY } from "../../runner-route.ts";
import { withTransactionRetry } from "../../transaction-retry.ts";
import type { DockerPrivateEvidenceFailureReceipt, DockerPrivateEvidenceIdentity, DockerPrivateEvidenceResult } from "@ci-agent/runner/src/docker-private-evidence.ts";

import type { DockerPrivateQuestionAdmission, DockerPrivateQuestionLaunch, PrivateQuestionRoute, PrivateReviewQuestionPromptInput, ReviewViewAskSelection } from "../../ports/review-view-question.ts";
import {
  currentReviewQuestionView, pinnedReviewQuestion, postgresReviewViewQuestions,
} from "./ask-store-postgres.ts";
import { ReviewViewQuestionConflictError, type AskScope, type QuestionFailure } from "./ask-store.ts";

class QuestionProducerUnavailable extends Error {}

const binding = Prisma.sql`q."taskId" = t.id AND t."privateReviewQuestion"
  AND t.trigger = 'SESSION_ASK' AND t.agent = 'codex'
  AND t."projectId" = v."projectId" AND t."mergeRequestIid" = v."mergeRequestIid"
  AND q."viewId" = v.id AND t.generation = q.generation AND t."headSha" = q."headSha"`;
const newestReadyView = Prisma.sql`NOT EXISTS (
  SELECT 1 FROM "ReviewView" newer WHERE newer."projectId" = v."projectId"
    AND newer."mergeRequestIid" = v."mergeRequestIid" AND newer.generation = v.generation
    AND newer.status = 'READY' AND (newer."createdAt", newer.id) > (v."createdAt", v.id))`;
const currentBinding = Prisma.sql`${pinnedReviewQuestion} AND ${currentReviewQuestionView}`;
const credentialReleased = Prisma.sql`NOT EXISTS (SELECT 1 FROM "AxCredentialReservation" r WHERE r."taskId" = t.id)`;

// Legacy private questions only had the viewer's own credential. New tasks pin
// the exact project binding and its owner independently of the conversation.
const credentialOwner = Prisma.sql`(
  (t."payloadJson"#>>'{providerResolved,credentialBindingId}' IS NULL
    AND t."payloadJson"#>>'{providerResolved,credentialOwnerGitlabUserId}' IS NULL
    AND c."ownerGitlabUserId" = q."gitlabUserId")
  OR (c."ownerGitlabUserId"::text = t."payloadJson"#>>'{providerResolved,credentialOwnerGitlabUserId}'
    AND EXISTS (SELECT 1 FROM "CredentialBinding" b
      WHERE b.id = t."payloadJson"#>>'{providerResolved,credentialBindingId}' AND b."credentialId" = c.id))
)`;
export const questionSql = { binding, currentBinding, newestReadyView, credentialOwner };

const dueDockerTask = Prisma.sql`${binding}
  AND t.status = 'PENDING' AND t."startedAt" IS NULL AND t."runOwner" IS NULL AND t."runClaimUntil" IS NULL
  AND (t."processAfter" IS NULL OR t."processAfter" <= (clock_timestamp() AT TIME ZONE 'UTC'))
  AND t."runnerExecutionJson" IS NULL AND q.status = 'PENDING' AND q."stagedExecution" IS NULL
  AND q."stagedAnswer" IS NULL AND ${credentialReleased}
  AND t."payloadJson"->>'runnerRoute' = 'docker'
  AND (t."payloadJson" @> '{"providerResolved":{"actual":"custom","gateway":"codex-apikey","nativeMethod":"apiKey"}}'::jsonb
    OR t."payloadJson" @> '{"providerResolved":{"actual":"custom","gateway":"codex-native-oauth","nativeMethod":"oauth"}}'::jsonb
    OR t."payloadJson" @> '{"providerResolved":{"actual":"native","nativeMethod":"oauth"}}'::jsonb)
  AND jsonb_typeof(t."payloadJson"#>'{providerResolved,credentialId}') = 'string'
  AND jsonb_typeof(t."payloadJson"#>'{providerResolved,model}') = 'string'`;
const currentDockerView = Prisma.sql`${currentBinding} AND ${newestReadyView}`;
const pendingDockerBinding = Prisma.sql`${dueDockerTask} AND ${currentDockerView}`;

function dockerAdmissionMatches(admission: DockerPrivateQuestionAdmission) {
  return Prisma.sql`q.id = ${admission.questionId} AND q."gitlabUserId" = ${admission.gitlabUserId}
    AND q.selection = ${JSON.stringify(admission.selection)}::jsonb
    AND t."payloadJson"#>>'{providerResolved,credentialId}' = ${admission.credentialId}
    AND t."payloadJson"#>>'{providerResolved,credentialBindingId}' IS NOT DISTINCT FROM ${admission.credentialBindingId ?? null}::text
    AND t."payloadJson"#>>'{providerResolved,credentialOwnerGitlabUserId}' IS NOT DISTINCT FROM ${admission.credentialOwnerGitlabUserId ?? null}::text
    AND t."payloadJson"#>>'{providerResolved,model}' = ${admission.model}
    AND t."payloadJson"#>>'{providerResolved,nativeMethod}' = ${admission.oauth ? "oauth" : "apiKey"}`;
}

function claimed(taskId: string, runOwner: string) {
  return Prisma.sql`t.id = ${taskId} AND t."runOwner" = ${runOwner} AND t.status = 'RUNNING'
    AND t."runClaimUntil" > (clock_timestamp() AT TIME ZONE 'UTC') AND ${binding}`;
}

function lockedTask(taskId: string) {
  return Prisma.sql`WITH t AS MATERIALIZED (SELECT * FROM "Task" WHERE id = ${taskId} FOR UPDATE)`;
}

function validDockerLaunch(launch: DockerPrivateQuestionLaunch) {
  if (launch.credentialBindingId !== undefined || launch.credentialOwnerGitlabUserId !== undefined) {
    if (!launch.credentialBindingId || !Number.isSafeInteger(launch.credentialOwnerGitlabUserId) || !launch.credentialOwnerGitlabUserId) return false;
  }
  return /^[A-Za-z0-9_-]{1,128}$/.test(launch.credentialId) && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(launch.model);
}

export function postgresQuestionActivity(db: PrismaClient) {
  return async (taskId: string, gitlabUserId: number, read: () => Promise<ChatActivity>): Promise<ChatActivity> => {
    const where = { taskId, gitlabUserId, status: "PENDING" };
    const load = () => db.reviewViewQuestion.findUniqueOrThrow({ where, select: { activitySnapshot: true } });
    let { activitySnapshot } = await load();
    if (activitySnapshot === null) {
      const data = { activitySnapshot: JSON.stringify(await read()) };
      // Only the first reader sets the snapshot, even across competing workers.
      const updated = await db.reviewViewQuestion.updateMany({ where: { ...where, activitySnapshot: null }, data });
      activitySnapshot = updated.count ? data.activitySnapshot : (await load()).activitySnapshot;
    }
    if (!activitySnapshot) throw new Error("Missing private question activity snapshot");
    return JSON.parse(activitySnapshot);
  };
}

export function privateQuestionProducer(db: Pick<PrismaClient, "$transaction">, native?: { id: number; pathWithNamespace: string }, imageKey?: Buffer) {
  return async function create(scope: AskScope, requestId: string, selection: ReviewViewAskSelection, question: string, expiresAt: Date,
    route: PrivateQuestionRoute, launch: DockerPrivateQuestionLaunch, images: ReviewQuestionImage[] = []) {
    if ((images.length && !imageKey) || images.length !== (selection.imageHashes?.length ?? 0) ||
        images.some((image, index) => image.sha256 !== selection.imageHashes?.[index])) return;
    if (!route || !validDockerLaunch(launch) || (native && (route.project.id !== native.id || route.project.pathWithNamespace !== native.pathWithNamespace))) return;
    const runner = native ? { runnerSubstratePrivateQuestion: true } : { runnerRoute: "docker" };
    const providerResolved = {
      ...(launch.oauth
        ? { actual: "custom", gateway: "codex-native-oauth", nativeMethod: "oauth" }
        : { actual: "custom", gateway: "codex-apikey", nativeMethod: "apiKey" }),
      model: launch.model, credentialId: launch.credentialId,
      credentialBindingId: launch.credentialBindingId, credentialOwnerGitlabUserId: launch.credentialOwnerGitlabUserId,
    };
    const payload = JSON.stringify({ ...runner, providerResolved });
    const matches = Prisma.sql`(t."payloadJson" @> ${JSON.stringify(runner)}::jsonb AND
      ${sameQuestionProvider(Prisma.sql`t."payloadJson"->'providerResolved'`, Prisma.sql`${JSON.stringify(providerResolved)}::jsonb`)})`;
    if (route.project.id !== selection.projectId || route.mergeRequest.iid !== selection.iid ||
        !route.project.pathWithNamespace || !route.mergeRequest.sourceBranch || !route.mergeRequest.targetBranch) return;
    const fork = route?.mergeRequest.sourceProject;
    return db.$transaction(async tx => {
      const created = await postgresReviewViewQuestions(tx).create(scope, requestId, selection, question, expiresAt);
      if (!created) return;
      const [row] = await tx.$queryRaw<Array<{ taskId: string | null; matches: boolean | null }>>(Prisma.sql`
        SELECT q."taskId", ${matches} AS matches
        FROM "ReviewViewQuestion" q JOIN "ReviewView" v ON v.id = q."viewId"
        LEFT JOIN "Task" t ON ${binding}
        WHERE q.id = ${created.id} AND q."gitlabUserId" = ${scope.gitlabUserId}
          AND v.id = ${scope.viewId} AND v."projectId" = ${scope.projectId}
          AND ${currentBinding} AND ${newestReadyView}
        FOR UPDATE OF q`);
      if (!row) throw new QuestionProducerUnavailable();
      if (row.taskId) {
        if (!row.matches) throw new ReviewViewQuestionConflictError("requestId is already bound to a different execution");
        return { questionId: created.id, taskId: row.taskId };
      }
      if (selection.replyToQuestionId !== undefined) {
        // Bind to exactly the same private owner, version and launcher. The execution
        // side checks the chain again before exposing any history to the model.
        const [parent] = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
          SELECT q.id FROM "ReviewViewQuestion" q JOIN "ReviewView" v ON v.id = q."viewId"
          JOIN "Task" t ON ${binding}
          WHERE q.id = ${selection.replyToQuestionId} AND q."gitlabUserId" = ${scope.gitlabUserId}
            AND v.id = ${scope.viewId} AND v."projectId" = ${scope.projectId} AND ${currentBinding}
            AND q.status IN ('COMPLETED', 'CANCELLED') AND (q.status = t.status::text
              OR (q.status = 'CANCELLED' AND t.status = 'RUNNING' AND t."payloadJson"->>'runnerRoute' = 'docker'
                AND t."runClaimUntil" <= (clock_timestamp() AT TIME ZONE 'UTC')))
            AND ${matches} FOR SHARE OF q`);
        if (!parent) throw new QuestionProducerUnavailable();
      }
      const taskId = randomUUID();
      const count = await tx.$executeRaw(Prisma.sql`
        INSERT INTO "Task" (id, "privateReviewQuestion", trigger, agent, "projectId", "projectPath",
          "projectDefaultBranch", "mergeRequestIid", "sourceBranch", "targetBranch",
          "sourceProjectId", "sourceProjectPath", "sourceProjectWebUrl", "sourceProjectDefaultBranch",
          generation, "headSha", "dedupeKey", "groupKey", "payloadJson")
        SELECT ${taskId}, true, 'SESSION_ASK', 'codex', v."projectId", COALESCE(source."projectPath", ${route?.project.pathWithNamespace ?? null}),
          COALESCE(source."projectDefaultBranch", ${route?.project.defaultBranch ?? null}), v."mergeRequestIid",
          COALESCE(source."sourceBranch", ${route?.mergeRequest.sourceBranch ?? null}),
          COALESCE(source."targetBranch", ${route?.mergeRequest.targetBranch ?? null}),
          COALESCE(source."sourceProjectId", ${fork?.id ?? null}), COALESCE(source."sourceProjectPath", ${fork?.pathWithNamespace ?? null}),
          COALESCE(source."sourceProjectWebUrl", ${fork?.webUrl ?? null}), COALESCE(source."sourceProjectDefaultBranch", ${fork?.defaultBranch ?? null}),
          q.generation, q."headSha", ${`private-question:${created.id}`}, ${`task:${taskId}`}, ${payload}::jsonb
        FROM "ReviewViewQuestion" q JOIN "ReviewView" v ON v.id = q."viewId"
          LEFT JOIN "Task" source ON source.id = v."viewTaskId" AND source."projectId" = v."projectId"
            AND source."mergeRequestIid" = v."mergeRequestIid" AND source."headSha" = v."headSha" AND NOT source."privateReviewQuestion"
        WHERE q.id = ${created.id} AND ${currentBinding}
          AND ${newestReadyView}
          ${native ? Prisma.sql`AND source.trigger = 'MR_REVIEW_VIEW' AND source.status = 'COMPLETED'
            AND source.generation = q.generation AND source."projectPath" = ${native.pathWithNamespace}
            AND source."payloadJson"->'runnerSubstrateReview' = 'true'::jsonb
            AND EXISTS (SELECT 1 FROM "AgentCredential" c WHERE c.id = ${launch.credentialId}
              AND c."ownerGitlabUserId" = ${launch.credentialOwnerGitlabUserId ?? scope.gitlabUserId} AND c.agent = 'codex'
              AND c.method::text = ${launch.oauth ? "oauth" : "apikey"} AND c."disabledReason" IS NULL)` : Prisma.empty}`);
      if (count !== 1) throw new QuestionProducerUnavailable();
      const ciphertext = images.length ? sealReviewQuestionImages(images, imageKey, {
        viewId: scope.viewId, gitlabUserId: scope.gitlabUserId, questionId: created.id,
      }) : null;
      // The parent was checked and locked above. Copy both nullable fields
      // together: an absent instruction must stay absent after settings change.
      const instructions = selection.replyToQuestionId === undefined
        ? Prisma.sql`"promptLanguageSnapshot" = ${launch.promptLanguage ?? null}`
        : Prisma.sql`("projectPromptSnapshot", "promptLanguageSnapshot") = (
            SELECT "projectPromptSnapshot", "promptLanguageSnapshot" FROM "ReviewViewQuestion"
            WHERE id = ${selection.replyToQuestionId}
          )`;
      // Both backends re-create the signed prompt. A repeated request returns the original task above.
      await tx.$executeRaw(Prisma.sql`
        UPDATE "ReviewViewQuestion" SET "taskId" = ${taskId}, images = to_jsonb(${ciphertext}::text),
          ${instructions} WHERE id = ${created.id}`);
      return { questionId: created.id, taskId };
    }).catch(error => {
      if (!(error instanceof QuestionProducerUnavailable)) throw error;
      return undefined;
    });
  };
}

async function dockerPrompt(db: Pick<PrismaClient, "$queryRaw">, scope: DockerQuestionScope,
  condition: Prisma.Sql, imageKey?: Buffer) {
  const [row] = await db.$queryRaw<(PrivateReviewQuestionPromptInput & { encrypted: unknown })[]>(Prisma.sql`
    SELECT q.question, q."projectPromptSnapshot", q."promptLanguageSnapshot", q.images AS encrypted
      FROM "ReviewViewQuestion" q, "ReviewView" v, "Task" t
    WHERE ${dockerScope(scope)} AND ${dockerTokensReleased} AND ${condition}`);
  if (!row) return;
  const { encrypted, ...prompt } = row;
  const context = await privateQuestionContext(db, scope, encrypted, imageKey);
  if (context) return { ...prompt, ...context };
}

type QuestionDb = Pick<PrismaClient, "$transaction" | "$queryRaw" | "$executeRaw">;

/** An optional early check can avoid Docker authorization, but only the transaction
 * containing the backend's complete claim may start a turn. No network calls in retries. */
export async function claimPrivateQuestion(db: QuestionDb, taskId: string, capacity: ProjectCapacity | undefined,
  claim?: Prisma.Sql): Promise<boolean | "deferred"> {
  if (!capacity) return !!claim && (await db.$executeRaw(claim)) === 1;
  return withTransactionRetry(() => db.$transaction(async tx => {
    const [row] = await tx.$queryRaw<Array<{ projectId: number; processAfter: Date | null; payloadJson: Prisma.JsonObject }>>(Prisma.sql`
      SELECT "projectId", "processAfter", "payloadJson" FROM "Task"
      WHERE id = ${taskId} AND "privateReviewQuestion" AND trigger = 'SESSION_ASK' AND status = 'PENDING'
        AND "startedAt" IS NULL AND "runOwner" IS NULL AND "runClaimUntil" IS NULL
        AND ("processAfter" IS NULL OR "processAfter" <= (clock_timestamp() AT TIME ZONE 'UTC'))`);
    if (!row) return false;
    const running = await runningProjectTasks(tx, row.projectId, capacity);
    if (running < capacity.limit) return !!claim && (await tx.$executeRaw(claim)) === 1;

    // A Docker authorization retry can precede any number of capacity waits.
    // Preserve that fact so a delay neither spends nor renews its one retry.
    const wait = row.payloadJson[PROJECT_CAPACITY_WAIT_KEY] as { retryAt?: string; priorDelay?: boolean } | undefined;
    const priorDelay = !!row.processAfter && (wait?.retryAt !== row.processAfter.toISOString() || wait.priorDelay === true);
    const delay = projectCapacityDelay(taskId, row.payloadJson, capacity, priorDelay);
    await tx.task.update({ where: { id: taskId }, data: {
      processAfter: delay.processAfter, payloadJson: delay.payload as Prisma.InputJsonValue,
    } });
    return "deferred" as const;
  }, { isolationLevel: "Serializable" }), { policy: capacity.transactionRetry });
}

export function postgresPrivateQuestionTasks(db: QuestionDb, imageKey?: Buffer): {
  createDocker(scope: AskScope, requestId: string, selection: ReviewViewAskSelection, question: string, expiresAt: Date,
    route: PrivateQuestionRoute, launch: DockerPrivateQuestionLaunch, images?: ReviewQuestionImage[]): Promise<{ questionId: string; taskId: string } | undefined>;
  readPendingDockerAdmission(taskId: string): Promise<DockerPrivateQuestionAdmission | undefined>;
  readClaimedDockerQuestion(scope: DockerQuestionScope): Promise<PrivateReviewQuestionPromptInput | undefined>;
  failUnusableDockerAdmission(taskId: string, admission?: DockerPrivateQuestionAdmission): Promise<void>;
  deferDockerIfFull(taskId: string, capacity: ProjectCapacity): Promise<boolean>;
  claimPendingDockerAdmission(admission: DockerPrivateQuestionAdmission, runOwner: string, claimUntil: Date, runtimeId?: string,
    capacity?: ProjectCapacity): Promise<boolean | "deferred">;
} {
  return {
    createDocker: privateQuestionProducer(db, undefined, imageKey),
    async readPendingDockerAdmission(taskId) {
      const [row] = await db.$queryRaw<Array<Omit<DockerPrivateQuestionAdmission, "oauth"> & { oauth: boolean }>>(Prisma.sql`
        SELECT t.id AS "taskId", q.id AS "questionId", q."gitlabUserId", q.selection,
          t."payloadJson"#>>'{providerResolved,credentialId}' AS "credentialId",
          t."payloadJson"#>>'{providerResolved,credentialBindingId}' AS "credentialBindingId",
          (t."payloadJson"#>>'{providerResolved,credentialOwnerGitlabUserId}')::int AS "credentialOwnerGitlabUserId",
          t."payloadJson"#>>'{providerResolved,model}' AS model,
          t."payloadJson"#>>'{providerResolved,nativeMethod}' = 'oauth' AS oauth
        FROM "ReviewViewQuestion" q JOIN "ReviewView" v ON v.id = q."viewId" JOIN "Task" t ON t.id = q."taskId"
        WHERE t.id = ${taskId} AND ${pendingDockerBinding}`);
      if (!row) return;
      const { oauth, credentialBindingId, credentialOwnerGitlabUserId, ...base } = row;
      const launch = { ...base, ...(credentialBindingId != null || credentialOwnerGitlabUserId != null
        ? { credentialBindingId, credentialOwnerGitlabUserId } : {}) };
      const admission: DockerPrivateQuestionAdmission = oauth ? { ...launch, oauth: true } : launch;
      return validDockerLaunch(admission) ? admission : undefined;
    },
    async readClaimedDockerQuestion(scope) {
      return dockerPrompt(db, scope, Prisma.sql`${newestReadyView}
        AND q."stagedExecution" IS NULL AND q."stagedAnswer" IS NULL`, imageKey);
    },
    async failUnusableDockerAdmission(taskId, admission) {
      // The producer leaves processAfter unset. Permit one delayed recheck of a
      // transient refusal, never a replay of a claimed task or a stale view.
      if (admission && admission.taskId !== taskId) return;
      const retry = admission ? Prisma.sql`(t."processAfter" IS NULL OR
        (t."payloadJson"->'projectCapacityWait'->>'taskId' = t.id AND
          t."payloadJson"->'projectCapacityWait'->>'priorDelay' IS NULL)) AND ${currentDockerView}
        AND EXISTS (SELECT 1 FROM "AgentCredential" c WHERE c.id = ${admission.credentialId}
          AND c."ownerGitlabUserId" = ${admission.credentialOwnerGitlabUserId ?? admission.gitlabUserId} AND c.agent = 'codex'
          AND c.method::text = ${admission.oauth ? "oauth" : "apikey"} AND c."disabledReason" IS NULL)` : Prisma.sql`FALSE`;
      await db.$executeRaw(Prisma.sql`
        WITH candidate AS MATERIALIZED (
          SELECT t.id, q.id AS "questionId", (${retry}) AS retry
          FROM "Task" t JOIN "ReviewViewQuestion" q ON q."taskId" = t.id JOIN "ReviewView" v ON v.id = q."viewId"
          WHERE t.id = ${taskId} AND ${dueDockerTask}
            AND ${admission ? dockerAdmissionMatches(admission) : Prisma.sql`(${currentDockerView}) IS NOT TRUE`}
          FOR UPDATE OF t, q
        ), updated AS (
          UPDATE "Task" t SET status = CASE WHEN c.retry THEN t.status ELSE 'FAILED' END,
            "payloadJson" = t."payloadJson" - 'projectCapacityWait',
            "processAfter" = CASE WHEN c.retry THEN (clock_timestamp() AT TIME ZONE 'UTC') + INTERVAL '30 seconds' END,
            "completedAt" = CASE WHEN c.retry IS NOT TRUE THEN clock_timestamp() AT TIME ZONE 'UTC' END
          FROM candidate c WHERE t.id = c.id RETURNING c."questionId", t.status
        )
        UPDATE "ReviewViewQuestion" q SET status = 'FAILED', images = NULL FROM updated
        WHERE q.id = updated."questionId" AND updated.status = 'FAILED'`);
    },
    async deferDockerIfFull(taskId, capacity) {
      return await claimPrivateQuestion(db, taskId, capacity) === "deferred";
    },
    async claimPendingDockerAdmission(admission, runOwner, claimUntil, runtimeId, capacity) {
      if (!runOwner || !validDockerLaunch(admission) || !Number.isFinite(claimUntil.getTime())) return false;
      return claimPrivateQuestion(db, admission.taskId, capacity, Prisma.sql`
        WITH credential AS MATERIALIZED (
          SELECT id, "ownerGitlabUserId" FROM "AgentCredential"
          WHERE id = ${admission.credentialId} AND agent = 'codex'
            AND method::text = ${admission.oauth ? "oauth" : "apikey"} AND "disabledReason" IS NULL
          FOR SHARE
        )
        UPDATE "Task" t SET status = 'RUNNING', "runOwner" = ${runOwner}, "processAfter" = NULL,
          "payloadJson" = (t."payloadJson" - 'projectCapacityWait') || jsonb_build_object('privateDockerRuntimeId', ${runtimeId ?? null}::text),
          "runClaimUntil" = ${claimUntil}, "startedAt" = clock_timestamp() AT TIME ZONE 'UTC', "workerPhase" = 'PREPARING'
        FROM "ReviewViewQuestion" q JOIN "ReviewView" v ON v.id = q."viewId"
          CROSS JOIN credential c
        WHERE t.id = ${admission.taskId} AND ${dockerAdmissionMatches(admission)} AND ${pendingDockerBinding}
          AND ${credentialOwner}
          AND ${claimUntil} > (clock_timestamp() AT TIME ZONE 'UTC')`);
    },
  };
}

// Kept in the private question row: a generic Task must never contain the
// rendered question, output, or an AX-shaped substitute for a Docker receipt.
export interface DockerQuestionScope {
  taskId: string;
  runOwner: string;
  questionId: string;
  gitlabUserId: number;
  selection: ReviewViewAskSelection;
}

type DockerQuestionReceipt = DockerPrivateEvidenceResult["receipt"];
type DockerQuestionIdentity = DockerPrivateEvidenceIdentity;

function dockerIdentity(execution: DockerQuestionIdentity, scope: DockerQuestionScope) {
  if (execution.backend !== "docker" || execution.taskId !== scope.taskId ||
      !/^[a-zA-Z0-9_-]{1,128}$/.test(execution.attemptId) ||
      !/^[a-f0-9]{64}$/.test(execution.inputSha256) || !/^sha256:[a-f0-9]{64}$/.test(execution.imageId) ||
      !/^[a-f0-9]{64}$/.test(execution.containerId)) return;
  const { backend, taskId, attemptId, inputSha256, imageId, containerId } = execution;
  return { backend, taskId, attemptId, inputSha256, imageId, containerId, runOwner: scope.runOwner };
}

function dockerScope(scope: DockerQuestionScope) {
  return Prisma.sql`${claimed(scope.taskId, scope.runOwner)} AND ${currentBinding}
    AND q.id = ${scope.questionId} AND q."gitlabUserId" = ${scope.gitlabUserId}
    AND q.selection = ${JSON.stringify(scope.selection)}::jsonb AND q.status = 'PENDING'
    AND t."payloadJson"->>'runnerRoute' = 'docker' AND t."runnerExecutionJson" IS NULL
    AND ${credentialReleased}`;
}

const dockerTokensReleased = Prisma.sql`NOT EXISTS (
  SELECT 1 FROM "ProxyTaskToken" token WHERE token."taskId" = t.id AND token."revokedAt" IS NULL
    AND token."expiresAt" > (clock_timestamp() AT TIME ZONE 'UTC'))`;

function claimedDockerExecution(identity: NonNullable<ReturnType<typeof dockerIdentity>>) {
  return JSON.stringify({ ...identity, phase: "claimed" });
}

const releasedResponsesGrant = Prisma.sql`NOT (q."stagedExecution" ? 'responsesGrant')
  OR q."stagedExecution"->'responsesGrant'->'revoked' = 'true'::jsonb
  OR (q."stagedExecution"#>>'{responsesGrant,expiresAt}')::bigint <= floor(extract(epoch FROM clock_timestamp()))`;

/** Stores only an opaque grant fingerprint on the exact claimed execution. */
export function postgresDockerPrivateQuestionGrants(
  db: Pick<PrismaClient, "$queryRaw" | "$executeRaw">, imageKey?: Buffer,
) {
  function match(scope: DockerQuestionScope, execution: DockerQuestionIdentity) {
    const identity = dockerIdentity(execution, scope);
    if (!identity) return;
    return Prisma.sql`q."stagedExecution" - 'responsesGrant' = ${claimedDockerExecution(identity)}::jsonb`;
  }
  return {
    async load(scope: DockerQuestionScope, execution: DockerQuestionIdentity, fingerprint?: string) {
      const condition = match(scope, execution);
      if (!condition) return;
      const grant = fingerprint === undefined ? Prisma.empty : Prisma.sql`
        AND q."stagedExecution"#>>'{responsesGrant,fingerprint}' = ${fingerprint}
        AND q."stagedExecution"#>'{responsesGrant,revoked}' = 'false'::jsonb
        AND (q."stagedExecution"#>>'{responsesGrant,expiresAt}')::bigint > floor(extract(epoch FROM clock_timestamp()))`;
      return dockerPrompt(db, scope, Prisma.sql`${condition} ${grant}`, imageKey);
    },
    async issue(scope: DockerQuestionScope, execution: DockerQuestionIdentity, fingerprint: string) {
      const condition = match(scope, execution);
      if (!condition || !/^[a-f0-9]{64}$/.test(fingerprint)) return false;
      return (await db.$executeRaw(Prisma.sql`
        ${lockedTask(scope.taskId)}
        UPDATE "ReviewViewQuestion" q SET "stagedExecution" = q."stagedExecution" ||
          jsonb_build_object('responsesGrant', jsonb_build_object(
            'fingerprint', ${fingerprint}::text, 'revoked', false,
            'expiresAt', floor(extract(epoch FROM clock_timestamp()))::bigint + 150))
        FROM "ReviewView" v, t WHERE ${dockerScope(scope)} AND ${dockerTokensReleased} AND ${condition}
          AND NOT (q."stagedExecution" ? 'responsesGrant')`)) === 1;
    },
    async revoke(scope: DockerQuestionScope, execution: DockerQuestionIdentity, fingerprint: string) {
      const condition = match(scope, execution);
      if (!condition) return false;
      // Revocation remains effective after claim expiry or MR changes.
      return (await db.$executeRaw(Prisma.sql`
        ${lockedTask(scope.taskId)}
        UPDATE "ReviewViewQuestion" q SET "stagedExecution" =
          jsonb_set(q."stagedExecution", '{responsesGrant,revoked}', 'true'::jsonb)
        FROM t WHERE q."taskId" = t.id AND t."privateReviewQuestion"
          AND q.id = ${scope.questionId} AND q."gitlabUserId" = ${scope.gitlabUserId}
          AND ${condition} AND q."stagedExecution"#>>'{responsesGrant,fingerprint}' = ${fingerprint}`)) === 1;
    },
  };
}

function dockerCompletion(identity: ReturnType<typeof dockerIdentity>, receipt: DockerQuestionReceipt) {
  return identity && receipt.exitCode === 0 && receipt.removed === true
    ? { ...identity, exitCode: 0, removed: true, phase: "exited" }
    : undefined;
}

/** Only internal execution code may supply receipts obtained from the runner.
 * Create an inert container, bind it with claim(), then start only if claim()
 * returned true. A lost claim reply is not evidence that it is safe to start. */
export function postgresDockerPrivateQuestionReceipts(db: Pick<PrismaClient, "$executeRaw" | "$queryRaw">) {
  const expired = (taskId: string, runOwner: string, runtimeId: string) => Prisma.sql`t.id = ${taskId} AND t.status = 'RUNNING'
    AND t."runOwner" = ${runOwner} AND t."runClaimUntil" <= (clock_timestamp() AT TIME ZONE 'UTC')
    AND ${binding} AND t."payloadJson"->>'runnerRoute' = 'docker' AND t."runnerExecutionJson" IS NULL
    AND t."payloadJson"->>'privateDockerRuntimeId' = ${runtimeId}
    AND q.status IN ('PENDING', 'CANCELLED') AND ${credentialReleased} AND ${dockerTokensReleased}
    AND (q."stagedExecution" IS NULL OR (${releasedResponsesGrant}))`;
  return {
    async readExpired(taskId: string, runOwner: string, runtimeId: string) {
      const [row] = await db.$queryRaw<Array<{ execution: (DockerQuestionIdentity & { runOwner: string }) | null }>>(Prisma.sql`
        SELECT q."stagedExecution" AS execution FROM "Task" t
        JOIN "ReviewViewQuestion" q ON q."taskId" = t.id JOIN "ReviewView" v ON v.id = q."viewId"
        WHERE ${expired(taskId, runOwner, runtimeId)}`);
      return row;
    },
    async finishExpired(taskId: string, runOwner: string, runtimeId: string, execution: unknown) {
      const publish = Prisma.sql`q.status = 'PENDING' AND ${currentBinding} AND q."stagedAnswer" IS NOT NULL
        AND q."stagedExecution" @> '{"phase":"exited","removed":true,"exitCode":0}'::jsonb`;
      const [row] = await db.$queryRaw<Array<{ status: "COMPLETED" | "FAILED" }>>(Prisma.sql`
        ${lockedTask(taskId)}, finished AS (
          UPDATE "ReviewViewQuestion" q
          SET status = CASE WHEN q.status = 'CANCELLED' THEN 'CANCELLED' WHEN ${publish} THEN 'COMPLETED' ELSE 'FAILED' END,
            images = NULL, answer = CASE WHEN ${publish} THEN q."stagedAnswer" ELSE NULL END,
            "stagedAnswer" = NULL, "stagedExecution" = NULL
          FROM "ReviewView" v, t WHERE ${expired(taskId, runOwner, runtimeId)}
          AND q."stagedExecution" IS NOT DISTINCT FROM ${execution === null ? null : JSON.stringify(execution)}::jsonb
          RETURNING q."taskId", q.status
        )
        UPDATE "Task" task SET status = finished.status::"TaskStatus", "completedAt" = (clock_timestamp() AT TIME ZONE 'UTC'),
          "runOwner" = NULL, "runClaimUntil" = NULL FROM finished
        WHERE task.id = finished."taskId" RETURNING task.status`);
      return row?.status;
    },
    async claim(scope: DockerQuestionScope, execution: DockerQuestionIdentity): Promise<boolean> {
      const identity = dockerIdentity(execution, scope);
      if (!identity) return false;
      return (await db.$executeRaw(Prisma.sql`
        ${lockedTask(scope.taskId)}
        UPDATE "ReviewViewQuestion" q SET "stagedExecution" = ${JSON.stringify({ ...identity, phase: "claimed" })}::jsonb
        FROM "ReviewView" v, t WHERE ${dockerScope(scope)}
          AND q."stagedExecution" IS NULL AND q."stagedAnswer" IS NULL`)) === 1;
    },
    async stage(scope: DockerQuestionScope, receipt: DockerQuestionReceipt, answer: string): Promise<boolean> {
      const identity = dockerIdentity(receipt, scope);
      const completion = dockerCompletion(identity, receipt);
      const text = answer.trim();
      if (!completion || !identity || !text || text.length > 24_000) return false;
      return (await db.$executeRaw(Prisma.sql`
        ${lockedTask(scope.taskId)}
        UPDATE "ReviewViewQuestion" q
        SET "stagedAnswer" = ${text}, "stagedExecution" = ${JSON.stringify(completion)}::jsonb
        FROM "ReviewView" v, t WHERE ${dockerScope(scope)} AND ${dockerTokensReleased}
          AND ((q."stagedExecution" - 'responsesGrant' = ${claimedDockerExecution(identity)}::jsonb
            AND (${releasedResponsesGrant}) AND q."stagedAnswer" IS NULL)
            OR (q."stagedExecution" = ${JSON.stringify(completion)}::jsonb AND q."stagedAnswer" = ${text}))`)) === 1;
    },
    async fail(scope: DockerQuestionScope, receipt: DockerPrivateEvidenceFailureReceipt, reason?: QuestionFailure): Promise<boolean> {
      const identity = dockerIdentity(receipt, scope);
      if (!identity || receipt.outcome !== "failed" || receipt.removed !== true) return false;
      const failure = typeof reason === "object" ? reason.modelFailure : reason;
      return (await db.$executeRaw(Prisma.sql`
        ${lockedTask(scope.taskId)}, failed AS (
          UPDATE "ReviewViewQuestion" q
          SET status = 'FAILED', images = NULL, "stagedAnswer" = NULL, "stagedExecution" = NULL
          FROM "ReviewView" v, t WHERE ${dockerScope(scope)} AND ${dockerTokensReleased}
            AND q."stagedExecution" - 'responsesGrant' = ${claimedDockerExecution(identity)}::jsonb AND (${releasedResponsesGrant})
          RETURNING q."taskId")
        UPDATE "Task" task SET status = 'FAILED', "completedAt" = (clock_timestamp() AT TIME ZONE 'UTC'),
          "runOwner" = NULL, "runClaimUntil" = NULL,
          ${typeof reason === "object" ? Prisma.sql`"payloadJson" = task."payloadJson" ||
            jsonb_build_object('rateLimitRetryAt', ${reason.rateLimitRetryAt}::text),` : Prisma.empty}
          "errorMessage" = ${failure ? "private_question_" + failure : null}
        FROM failed WHERE task.id = failed."taskId"`)) === 1;
    },
    async settle(scope: DockerQuestionScope, receipt: DockerQuestionReceipt): Promise<boolean> {
      const completion = dockerCompletion(dockerIdentity(receipt, scope), receipt);
      if (!completion) return false;
      return (await db.$executeRaw(Prisma.sql`
        ${lockedTask(scope.taskId)}, finished AS (
          UPDATE "ReviewViewQuestion" q
          SET status = 'COMPLETED', images = NULL, answer = q."stagedAnswer", "stagedAnswer" = NULL, "stagedExecution" = NULL
          FROM "ReviewView" v, t WHERE ${dockerScope(scope)} AND ${dockerTokensReleased}
            AND q."stagedExecution" = ${JSON.stringify(completion)}::jsonb AND q."stagedAnswer" IS NOT NULL
          RETURNING q."taskId")
        UPDATE "Task" task SET status = 'COMPLETED', "completedAt" = (clock_timestamp() AT TIME ZONE 'UTC'),
          "runOwner" = NULL, "runClaimUntil" = NULL
        FROM finished WHERE task.id = finished."taskId"`)) === 1;
    },
  };
}

/** Lock in the same order as settlement. A late model response cannot publish
 * once the owner has stopped the question. The runtime's live check reaps its Actor. */
export function privateQuestionCancellation(db: Pick<PrismaClient, "$executeRaw">) {
  return async (scope: AskScope, id: string) => (await db.$executeRaw(Prisma.sql`
    WITH target AS MATERIALIZED (
      SELECT t.id, q.id AS "questionId",
        t.status = 'RUNNING' AND t."payloadJson"->>'runnerRoute' = 'docker' AS reap
      FROM "Task" t JOIN "ReviewViewQuestion" q ON q."taskId" = t.id
      JOIN "ReviewView" v ON v.id = q."viewId"
      WHERE q.id = ${id} AND q."gitlabUserId" = ${scope.gitlabUserId}
        AND v.id = ${scope.viewId} AND v."projectId" = ${scope.projectId}
        AND ${binding} AND ${currentBinding} AND ${newestReadyView}
        AND (t."payloadJson"->'runnerSubstratePrivateQuestion' = 'true'::jsonb OR t."payloadJson"->>'runnerRoute' = 'docker')
        AND t.status IN ('PENDING', 'RUNNING') AND q.status = 'PENDING'
      FOR UPDATE OF t, q
    ), stopped AS (
      -- Fence the answer immediately. Keep the exact Docker attempt recoverable until its removal is confirmed.
      UPDATE "ReviewViewQuestion" q SET status = 'CANCELLED', images = NULL, "stagedAnswer" = NULL,
        "stagedExecution" = CASE WHEN target.reap THEN q."stagedExecution" END
      FROM target WHERE q.id = target."questionId" RETURNING q."taskId", target.reap
    )
    UPDATE "Task" t SET status = CASE WHEN stopped.reap THEN t.status ELSE 'CANCELLED' END,
      "completedAt" = CASE WHEN NOT COALESCE(stopped.reap, false) THEN clock_timestamp() AT TIME ZONE 'UTC' END,
      -- The native dispatcher has no public Worker finalizer. The slot follows
      -- only its bound, unreleased Actor and never outlives the original claim.
      "payloadJson" = CASE WHEN t.status = 'RUNNING' AND t."substrateReviewRunId" IS NOT NULL
        AND t."payloadJson"->'runnerSubstratePrivateQuestion' = 'true'::jsonb
        THEN jsonb_set(t."payloadJson", '{projectCapacityWait}', jsonb_build_object(
          'taskId', t.id, 'stoppingUntil', (extract(epoch FROM t."runClaimUntil") * 1000)::bigint))
        ELSE t."payloadJson" END,
      "runOwner" = CASE WHEN stopped.reap THEN t."runOwner" END,
      "runClaimUntil" = CASE WHEN stopped.reap THEN clock_timestamp() AT TIME ZONE 'UTC' END, "workerPhase" = NULL
    FROM stopped WHERE stopped."taskId" = t.id`)) === 1;
}
