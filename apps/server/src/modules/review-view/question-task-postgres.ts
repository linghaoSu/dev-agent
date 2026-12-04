import { randomUUID } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";

import type { PrivateQuestionExecution, PrivateReviewQuestionTask, ReviewViewAskSelection } from "../../ports/review-view-question.ts";
import {
  currentReviewQuestionView, pinnedReviewQuestion, postgresReviewViewQuestions,
} from "./ask-store-postgres.ts";
import type { AskScope } from "./ask-store.ts";

const binding = Prisma.sql`q."taskId" = t.id AND t."privateReviewQuestion"
  AND t.trigger = 'SESSION_ASK' AND t.agent = 'codex'
  AND t."projectId" = v."projectId" AND t."mergeRequestIid" = v."mergeRequestIid"
  AND t.generation = q.generation AND t."headSha" = q."headSha"
  AND ${pinnedReviewQuestion} AND ${currentReviewQuestionView}`;

function claimed(taskId: string, runOwner: string) {
  return Prisma.sql`t.id = ${taskId} AND t."runOwner" = ${runOwner} AND t.status = 'RUNNING'
    AND t."runClaimUntil" > (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') AND ${binding}`;
}

function lockedTask(taskId: string) {
  return Prisma.sql`WITH t AS MATERIALIZED (SELECT * FROM "Task" WHERE id = ${taskId} FOR UPDATE)`;
}

function executionIdentity(execution: PrivateQuestionExecution) {
  return JSON.stringify({
    task: { atespace: execution.task.atespace, name: execution.task.name },
    executionId: execution.executionId, requestHash: execution.requestHash,
  });
}

function completedExecution(identity: string) {
  return Prisma.sql`t."runnerExecutionJson" @> ${JSON.stringify({
    backend: "ax", phase: "exited", exitCode: 0, execution: JSON.parse(identity),
  })}::jsonb`;
}

export function postgresPrivateQuestionTasks(db: Pick<PrismaClient, "$transaction" | "$queryRaw" | "$executeRaw">): PrivateReviewQuestionTask & {
  create(scope: AskScope, requestId: string, selection: ReviewViewAskSelection, question: string, expiresAt: Date):
    Promise<{ questionId: string; taskId: string } | undefined>;
} {
  return {
    async create(scope, requestId, selection, question, expiresAt) {
      return db.$transaction(async tx => {
        const created = await postgresReviewViewQuestions(tx).create(scope, requestId, selection, question, expiresAt);
        if (!created) return;
        const [row] = await tx.$queryRaw<Array<{ taskId: string | null }>>(Prisma.sql`
          SELECT q."taskId" FROM "ReviewViewQuestion" q JOIN "ReviewView" v ON v.id = q."viewId"
          WHERE q.id = ${created.id} AND q."gitlabUserId" = ${scope.gitlabUserId}
            AND v.id = ${scope.viewId} AND v."projectId" = ${scope.projectId}
            AND ${pinnedReviewQuestion} AND ${currentReviewQuestionView}
          FOR UPDATE OF q`);
        if (!row) throw new Error("Private question view changed during binding");
        if (row.taskId) return { questionId: created.id, taskId: row.taskId };
        const taskId = randomUUID();
        const count = await tx.$executeRaw(Prisma.sql`
          INSERT INTO "Task" (id, "privateReviewQuestion", trigger, agent, "projectId", "projectPath",
            "projectDefaultBranch", "mergeRequestIid", "sourceBranch", "targetBranch",
            generation, "headSha", "dedupeKey", "groupKey", "payloadJson")
          SELECT ${taskId}, true, 'SESSION_ASK', 'codex', v."projectId", source."projectPath",
            source."projectDefaultBranch", v."mergeRequestIid", source."sourceBranch", source."targetBranch",
            q.generation, q."headSha", ${`private-question:${created.id}`}, ${`task:${taskId}`}, '{"runnerRoute":"ax"}'::jsonb
          FROM "ReviewViewQuestion" q JOIN "ReviewView" v ON v.id = q."viewId"
            JOIN "Task" source ON source.id = v."viewTaskId" AND source."projectId" = v."projectId"
              AND source."mergeRequestIid" = v."mergeRequestIid" AND source."headSha" = v."headSha"
          WHERE q.id = ${created.id} AND ${pinnedReviewQuestion} AND ${currentReviewQuestionView}`);
        if (count !== 1) throw new Error("Private question has no current view producer Task");
        await tx.$executeRaw(Prisma.sql`
          UPDATE "ReviewViewQuestion" SET "taskId" = ${taskId} WHERE id = ${created.id}`);
        return { questionId: created.id, taskId };
      });
    },
    async load(taskId, runOwner) {
      const [row] = await db.$queryRaw<Array<{
        questionId: string; gitlabUserId: number; question: string; selection: ReviewViewAskSelection;
      }>>(Prisma.sql`
        SELECT q.id AS "questionId", q."gitlabUserId", q.question, q.selection
        FROM "ReviewViewQuestion" q JOIN "ReviewView" v ON v.id = q."viewId" JOIN "Task" t ON t.id = q."taskId"
        WHERE ${claimed(taskId, runOwner)} AND q.status = 'PENDING'`);
      return row;
    },
    async stage(taskId, runOwner, execution, answer) {
      const text = answer.trim();
      if (!text || text.length > 24_000) return false;
      const identity = executionIdentity(execution);
      return (await db.$executeRaw(Prisma.sql`
        ${lockedTask(taskId)}
        UPDATE "ReviewViewQuestion" q
        SET "stagedAnswer" = ${text}, "stagedExecution" = ${identity}::jsonb
        FROM "ReviewView" v, t WHERE ${claimed(taskId, runOwner)}
          AND q.status = 'PENDING' AND ${completedExecution(identity)}
          AND (q."stagedExecution" IS NULL OR
            (q."stagedExecution" = ${identity}::jsonb AND q."stagedAnswer" = ${text}))`)) === 1;
    },
    async settle(taskId, runOwner, execution) {
      const identity = executionIdentity(execution);
      return (await db.$executeRaw(Prisma.sql`
        ${lockedTask(taskId)}
        UPDATE "ReviewViewQuestion" q
        SET status = 'COMPLETED', answer = q."stagedAnswer", "stagedAnswer" = NULL, "stagedExecution" = NULL
        FROM "ReviewView" v, t WHERE ${claimed(taskId, runOwner)}
          AND q.status = 'PENDING' AND q."stagedExecution" = ${identity}::jsonb AND ${completedExecution(identity)}
          AND (t."payloadJson"#>'{axNativeResult,agentResult,execution}') @> ${identity}::jsonb
          AND NOT EXISTS (SELECT 1 FROM "AxCredentialReservation" r WHERE r."taskId" = t.id)`)) === 1;
    },
  };
}
