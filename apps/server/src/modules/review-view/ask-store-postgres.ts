import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";

import type { ReviewViewAskSelection } from "../../ports/review-view-question.ts";
import { PROJECT_CAPACITY_WAIT_KEY, projectCapacityWaitAttempts } from "../../runner-route.ts";
import { questionPageSize, ReviewViewQuestionConflictError, validQuestion, type AskScope, type AskWindow, type ReviewViewQuestionStore, type VisibleQuestion } from "./ask-store.ts";

interface AskDb {
  $queryRaw<T>(query: Prisma.Sql): Promise<T>;
  $executeRaw(query: Prisma.Sql): Promise<number>;
}
const now = Prisma.sql`(CURRENT_TIMESTAMP AT TIME ZONE 'UTC')`;
function questionView(liveHeadForHistory?: string) {
  const status = liveHeadForHistory ? Prisma.sql`v.status IN ('READY', 'SUPERSEDED')` : Prisma.sql`v.status = 'READY'`;
  return Prisma.sql`${status} AND EXISTS (
    SELECT 1 FROM "MergeRequestLifecycle" lifecycle WHERE lifecycle."projectId" = v."projectId"
      AND lifecycle."mergeRequestIid" = v."mergeRequestIid" AND lifecycle.generation = v.generation
      AND lifecycle."headSha" = ${liveHeadForHistory ?? Prisma.sql`v."headSha"`} AND lifecycle.status = 'OPEN')`;
}
export const currentReviewQuestionView = questionView();
export const pinnedReviewQuestion = Prisma.sql`q."viewId" = v.id AND v."viewTaskId" = q."viewTaskId"
  AND v.generation = q.generation AND v."baseSha" = q."baseSha" AND v."startSha" = q."startSha"
  AND v."headSha" = q."headSha" AND q."expiresAt" > ${now}`;

function ownerScope(scope: AskScope) {
  return Prisma.sql`v.id = ${scope.viewId} AND v."projectId" = ${scope.projectId} AND q."gitlabUserId" = ${scope.gitlabUserId}`;
}

export function postgresReviewViewQuestions(db: AskDb): ReviewViewQuestionStore {
  return {
    async create(scope: AskScope, requestId: string, selection: ReviewViewAskSelection, question: string, expiresAt: Date) {
      const text = question.trim();
      if (!validQuestion(scope, requestId, selection, text, expiresAt)) return;
      const id = randomUUID();
      const { position, viewTaskId } = selection;
      const encodedSelection = JSON.stringify(selection);
      const [created] = await db.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        WITH created AS (
        INSERT INTO "ReviewViewQuestion"
          (id, "conversationId", "requestId", "viewId", "gitlabUserId", "viewTaskId", generation, "baseSha", "startSha", "headSha", selection, question,
            "projectPromptSnapshot", "expiresAt")
        SELECT ${id}, COALESCE(parent."conversationId", parent.id, ${id}), ${requestId}, v.id, ${scope.gitlabUserId}, v."viewTaskId", v.generation, v."baseSha", v."startSha", v."headSha",
          ${encodedSelection}::jsonb, ${text},
          (SELECT setting."projectPrompt" FROM "ProjectSetting" setting WHERE setting."projectId" = v."projectId"), ${expiresAt}
        FROM "ReviewView" v
        LEFT JOIN "ReviewViewQuestion" parent ON parent.id = ${selection.replyToQuestionId ?? null}
          AND parent."viewId" = v.id AND parent."gitlabUserId" = ${scope.gitlabUserId}
          AND parent."expiresAt" > ${now}
        WHERE v.id = ${scope.viewId} AND v."projectId" = ${scope.projectId}
          ${selection.replyToQuestionId ? Prisma.sql`AND parent.id IS NOT NULL` : Prisma.empty}
          AND v."mergeRequestIid" = ${selection.iid} AND v.generation = ${selection.generation}
          AND v."viewTaskId" = ${viewTaskId} AND v."baseSha" = ${position.baseSha} AND v."startSha" = ${position.startSha}
          AND v."headSha" = ${position.headSha} AND ${currentReviewQuestionView} AND ${expiresAt} > ${now}
        ON CONFLICT ("viewId", "gitlabUserId", "requestId") DO NOTHING
        RETURNING id, "viewId", "gitlabUserId"
        ), initial_share AS (
          INSERT INTO "ReviewViewQuestionShare" ("viewId", "gitlabUserId", "conversationId")
          SELECT "viewId", "gitlabUserId", id FROM created WHERE ${!selection.replyToQuestionId && !!selection.shareOnCreate}
        ) SELECT id FROM created`);
      if (created) return created;
      // A new statement sees the winning committed row after a concurrent insert.
      const [existing] = await db.$queryRaw<Array<{ id: string; matches: boolean }>>(Prisma.sql`
        SELECT q.id, (q.question = ${text} AND q.selection = ${encodedSelection}::jsonb) AS matches
        FROM "ReviewViewQuestion" q JOIN "ReviewView" v ON v.id = q."viewId"
        WHERE q."requestId" = ${requestId} AND ${ownerScope(scope)} AND ${pinnedReviewQuestion} AND ${currentReviewQuestionView}`);
      if (existing && !existing.matches) throw new ReviewViewQuestionConflictError("requestId is already bound to a different question");
      if (existing) return { id: existing.id };
    },

    async setShared(scope, id, enabled, liveHeadForHistory) {
      const [result] = await db.$queryRaw<{ found: boolean }[]>(Prisma.sql`
        WITH owned AS (
          SELECT v.id AS "viewId", q."gitlabUserId", COALESCE(q."conversationId", q.id) AS "conversationId"
          FROM "ReviewViewQuestion" q JOIN "ReviewView" v ON v.id = q."viewId"
          WHERE q.id = ${id} AND ${ownerScope(scope)} AND ${pinnedReviewQuestion} AND ${questionView(liveHeadForHistory)}
        ), changed AS (
          ${enabled ? Prisma.sql`INSERT INTO "ReviewViewQuestionShare" SELECT * FROM owned ON CONFLICT DO NOTHING`
            : Prisma.sql`DELETE FROM "ReviewViewQuestionShare" s USING owned o
                WHERE s."viewId" = o."viewId" AND s."gitlabUserId" = o."gitlabUserId" AND s."conversationId" = o."conversationId"`}
        ) SELECT EXISTS (SELECT 1 FROM owned) AS found`);
      return result?.found === true;
    },

    /** Call after authenticating the OAuth user and checking live project permission. */
    async listForOwner(scope: AskScope, { before, peek, id, liveHeadForHistory, includeShared }: AskWindow = {}) {
      const shares = Prisma.sql`LEFT JOIN "ReviewViewQuestionShare" s ON s."viewId" = q."viewId"
        AND s."gitlabUserId" = q."gitlabUserId" AND s."conversationId" = COALESCE(q."conversationId", q.id)`;
      const visible = Prisma.sql`v.id = ${scope.viewId} AND v."projectId" = ${scope.projectId}
        AND (q."gitlabUserId" = ${scope.gitlabUserId} ${includeShared ? Prisma.sql`OR s."conversationId" IS NOT NULL` : Prisma.empty})`;
      // Resolve the cursor under the same visibility and version predicates as the page.
      // Use database timestamps directly so tied rows and concurrent inserts are stable.
      const boundary = !before ? Prisma.empty : Prisma.sql`
        JOIN (
          SELECT q.id, q."createdAt" FROM "ReviewViewQuestion" q JOIN "ReviewView" v ON v.id = q."viewId"
          ${shares}
          WHERE q.id = ${before} AND ${visible} AND ${pinnedReviewQuestion}
        ) cursor_row ON q."createdAt" < cursor_row."createdAt"
          OR (q."createdAt" = cursor_row."createdAt" AND q.id > cursor_row.id)`;
      type QuestionRow = VisibleQuestion & { taskId: string | null; processAfter: Date | null; capacityWait: unknown };
      const rows = await db.$queryRaw<QuestionRow[]>(Prisma.sql`
        SELECT q.id, q.question, q.answer, q.selection, COALESCE(q."conversationId", q.id) AS "conversationId",
          s."conversationId" IS NOT NULL AS shared, q."gitlabUserId" <> ${scope.gitlabUserId} AS "readOnly",
          t.id AS "taskId", t."processAfter", t."payloadJson"->${PROJECT_CAPACITY_WAIT_KEY}::text AS "capacityWait",
          COALESCE(t.status = 'FAILED' AND t."startedAt" IS NULL, false) AS "admissionFailed",
          CASE t."errorMessage" WHEN 'private_question_timeout' THEN 'timeout'
            WHEN 'private_question_model_auth' THEN 'model_auth'
            WHEN 'private_question_model_access' THEN 'model_access'
            WHEN 'private_question_model_key' THEN 'model_key'
            WHEN 'private_question_model_limit' THEN 'model_limit'
            WHEN 'private_question_model_http' THEN 'model_http' END AS "failureReason",
          CASE WHEN t."errorMessage" = 'private_question_model_auth' AND q."gitlabUserId" = ${scope.gitlabUserId}
            THEN (SELECT c.label FROM "AgentCredential" c
              WHERE c.id = t."payloadJson"#>>'{providerResolved,credentialId}'
                AND c."ownerGitlabUserId" = q."gitlabUserId" AND c.method = 'oauth')
          END AS "loginLabel",
          t."payloadJson"->>'rateLimitRetryAt' AS "rateLimitRetryAt",
          (t."payloadJson"->'runnerSubstratePrivateQuestion' = 'true'::jsonb
            OR t."payloadJson"->>'runnerRoute' = 'docker') AS "canFollowUp",
          COALESCE(q.status = 'PENDING' AND t.status = 'RUNNING' AND t."runClaimUntil" > ${now}
            AND t."payloadJson"->'runnerSubstratePrivateQuestion' = 'true'::jsonb
            AND q."stagedExecution"->>'runId' = t."substrateReviewRunId"
            AND q."stagedExecution"->>'runOwner' = t."runOwner"
            AND q."stagedExecution"->'consumed' = 'true'::jsonb
            AND q."stagedExecution"->>'status' IS NULL
            AND q."stagedExecution"#>'{directions,pending}' IS NULL
            AND jsonb_array_length(q."stagedExecution"#>'{directions,requests}') < 4, false) AS "canSteer",
          CASE WHEN q.status = 'PENDING' AND t.status IN ('RUNNING', 'CANCELLED', 'FAILED')
            THEN t.status::text ELSE q.status::text END AS status, q."createdAt"
        FROM "ReviewViewQuestion" q JOIN "ReviewView" v ON v.id = q."viewId"
        ${shares}
        ${boundary}
        LEFT JOIN "Task" t ON t.id = q."taskId" AND t."privateReviewQuestion"
        WHERE ${visible} AND ${pinnedReviewQuestion} AND ${questionView(liveHeadForHistory)}
          ${id ? Prisma.sql`AND q.id = ${id}` : Prisma.empty}
        ORDER BY q."createdAt" DESC, q.id LIMIT ${questionPageSize + (peek ? 1 : 0)}`);
      return rows.map(({ taskId, processAfter, capacityWait, ...question }) => {
        if (taskId && projectCapacityWaitAttempts({
          id: taskId, status: question.status, processAfter: processAfter?.toISOString(),
          payload: { [PROJECT_CAPACITY_WAIT_KEY]: capacityWait },
        })) question.waitingReason = "project_capacity";
        return question;
      });
    },

    /** Claim once. An expired run may already have dispatched and requires separate reconciliation. */
    async claim(scope: AskScope, id: string, runOwner: string, claimUntil: Date) {
      if (!runOwner || !Number.isFinite(claimUntil.getTime())) return;
      const [claimed] = await db.$queryRaw<Array<Pick<VisibleQuestion, "question" | "selection">>>(Prisma.sql`
        UPDATE "ReviewViewQuestion" q SET status = 'RUNNING', "runOwner" = ${runOwner}, "claimUntil" = ${claimUntil}
        FROM "ReviewView" v WHERE q.id = ${id} AND ${ownerScope(scope)} AND ${pinnedReviewQuestion} AND ${currentReviewQuestionView}
          AND q.status = 'PENDING' AND ${claimUntil} > ${now}
        RETURNING q.question, q.selection`);
      return claimed;
    },

    async settle(scope: AskScope, id: string, runOwner: string, result: { answer: string } | { failed: true }) {
      const answer = "answer" in result ? result.answer.trim() : null;
      if (answer !== null && (!answer || answer.length > 24_000)) return false;
      return (await db.$executeRaw(Prisma.sql`
        UPDATE "ReviewViewQuestion" q SET status = ${answer === null ? "FAILED" : "COMPLETED"}, answer = ${answer},
          "runOwner" = NULL, "claimUntil" = NULL
        FROM "ReviewView" v WHERE q.id = ${id} AND ${ownerScope(scope)} AND ${pinnedReviewQuestion} AND ${currentReviewQuestionView}
          AND q.status = 'RUNNING' AND q."runOwner" = ${runOwner} AND q."claimUntil" > ${now}`)) === 1;
    },

    async cancel(scope: AskScope, id: string) {
      return (await db.$executeRaw(Prisma.sql`
        UPDATE "ReviewViewQuestion" q SET status = 'CANCELLED', "runOwner" = NULL, "claimUntil" = NULL
        FROM "ReviewView" v WHERE q.id = ${id} AND ${ownerScope(scope)} AND ${pinnedReviewQuestion} AND ${currentReviewQuestionView}
          AND q.status IN ('PENDING', 'RUNNING')`)) === 1;
    },

    retention: {
      key: "reviewView.questions",
      owner: "reviewView",
      async sweep() {
        await db.$executeRaw(Prisma.sql`
          UPDATE "ReviewViewQuestion" SET status = 'FAILED', "runOwner" = NULL, "claimUntil" = NULL WHERE id IN (
            SELECT id FROM "ReviewViewQuestion" WHERE status = 'RUNNING' AND "claimUntil" <= ${now}
            ORDER BY "claimUntil", id LIMIT 100 FOR UPDATE SKIP LOCKED
          )`);
        // Bound orphaned ciphertext lifetime even if a Worker disappeared mid-run.
        await db.$executeRaw(Prisma.sql`
          UPDATE "ReviewViewQuestion" SET images = NULL WHERE id IN (
            SELECT id FROM "ReviewViewQuestion" WHERE images IS NOT NULL
              AND ("expiresAt" <= ${now} OR "createdAt" <= ${now} - INTERVAL '1 hour')
            ORDER BY "createdAt", id LIMIT 100 FOR UPDATE SKIP LOCKED
          )`);
        // Expire never-claimed tasks even if the process can no longer run AX.
        // Active/uncertain tasks keep their binding for the owning Worker's cleanup.
        const removed = await db.$executeRaw(Prisma.sql`
          WITH retired AS (
            UPDATE "Task" SET status = 'CANCELLED', "completedAt" = ${now}
            WHERE id IN (
              SELECT t.id FROM "Task" t
              LEFT JOIN "ReviewViewQuestion" q ON q."taskId" = t.id
              LEFT JOIN "ReviewView" v ON v.id = q."viewId"
              WHERE t."privateReviewQuestion" AND t.status = 'PENDING' AND t."startedAt" IS NULL
                AND t."runnerExecutionJson" IS NULL
                AND (q.id IS NULL OR q."expiresAt" <= ${now} OR v.status = 'EXPIRED')
              ORDER BY t."createdAt", t.id LIMIT 100 FOR UPDATE OF t SKIP LOCKED
            )
            RETURNING id
          )
          DELETE FROM "ReviewViewQuestion" WHERE id IN (
            SELECT q.id FROM "ReviewViewQuestion" q JOIN "ReviewView" v ON v.id = q."viewId"
            LEFT JOIN "Task" t ON t.id = q."taskId"
            WHERE (q."expiresAt" <= ${now} OR v.status = 'EXPIRED')
              AND (t.id IS NULL OR t.status NOT IN ('PENDING', 'RUNNING') OR t.id IN (SELECT id FROM retired))
            ORDER BY q."expiresAt", q.id LIMIT 100 FOR UPDATE OF q SKIP LOCKED
          )`);
        return { removed };
      },
    },
  };
}
