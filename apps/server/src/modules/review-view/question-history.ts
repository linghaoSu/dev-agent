import { Prisma, type PrismaClient } from "@prisma/client";

import { isDeepStrictEqual } from "node:util";
import type { ReviewViewAskSelection } from "../../ports/review-view-question.ts";
import { readReviewQuestionImages } from "../../review-question-images.ts";

type Turn = { id: string; parent: string | null; question: string; answer: string | null };
const maxTurns = 8;
const maxBytes = 16 * 1024;

// Older turns could only use the viewer's own credential. Allow that exact
// choice to continue after the gateway upgrade, without mixing project grants.
export function sameQuestionProvider(previous: Prisma.Sql, current: Prisma.Sql) {
  const unpinned = Prisma.sql`((${current}) - 'credentialBindingId' - 'credentialOwnerGitlabUserId')`;
  return Prisma.sql`((${previous}) = (${current}) OR (
    (${current})->>'credentialOwnerGitlabUserId' = q."gitlabUserId"::text
    AND (${previous}) = CASE WHEN (${current})->>'gateway' = 'codex-native-oauth'
      THEN (${unpinned} - 'gateway') || '{"actual":"native"}'::jsonb
      ELSE ${unpinned} END
  ))`;
}

// Walk only explicit parents. Never infer a conversation from other questions
// in the same view or the order in which parallel requests happened to finish.
export async function privateQuestionContext(db: Pick<PrismaClient, "$queryRaw">,
  scope: { questionId: string; gitlabUserId: number; selection: ReviewViewAskSelection }, encrypted: unknown, key?: Buffer) {
  const { questionId, gitlabUserId, selection } = scope;
  const images = readReviewQuestionImages(encrypted, key, { questionId, gitlabUserId, viewId: selection.viewId });
  if (!images || !isDeepStrictEqual(selection.imageHashes ?? [], images.map(image => image.sha256))) return;
  const attachments = images.length ? { images } : {};
  if (!("replyToQuestionId" in selection)) return attachments;
  const parent = selection.replyToQuestionId;
  if (typeof parent !== "string" || !parent) return;
  const history = await privateHistory(db, questionId, parent);
  if (history) return { ...attachments, history };
}

async function privateHistory(db: Pick<PrismaClient, "$queryRaw">, questionId: string, parentId: string) {
  const rows = await db.$queryRaw<Turn[]>(Prisma.sql`
    WITH RECURSIVE chain AS (
      SELECT q.id, q.selection->>'replyToQuestionId' AS parent, 0 AS depth
      FROM "ReviewViewQuestion" q WHERE q.id = ${questionId}
      UNION ALL
      SELECT p.id, p.selection->>'replyToQuestionId', chain.depth + 1
      FROM chain JOIN "ReviewViewQuestion" p ON p.id = chain.parent
      WHERE chain.depth < ${maxTurns}
    )
    SELECT p.id, chain.parent, p.question, CASE WHEN p.status = 'COMPLETED' THEN p.answer END AS answer
    FROM chain JOIN "ReviewViewQuestion" p ON p.id = chain.id
    JOIN "ReviewViewQuestion" q ON q.id = ${questionId}
    JOIN "Task" previous ON previous.id = p."taskId"
    JOIN "Task" current_task ON current_task.id = q."taskId"
    WHERE chain.depth > 0 AND p."viewId" = q."viewId" AND p."gitlabUserId" = q."gitlabUserId"
      AND p."viewTaskId" = q."viewTaskId" AND p.generation = q.generation
      AND p."headSha" = q."headSha" AND p."baseSha" = q."baseSha" AND p."startSha" = q."startSha"
      AND p."expiresAt" > (clock_timestamp() AT TIME ZONE 'UTC')
      AND (p.status = 'CANCELLED' OR (p.status = 'COMPLETED' AND p.answer IS NOT NULL))
      AND previous."privateReviewQuestion" AND (previous.status::text = p.status
        OR (p.status = 'CANCELLED' AND previous.status = 'RUNNING' AND previous."payloadJson"->>'runnerRoute' = 'docker'
          AND previous."runClaimUntil" <= (clock_timestamp() AT TIME ZONE 'UTC')))
      AND previous.trigger = 'SESSION_ASK' AND previous.agent = 'codex'
      AND previous."projectId" = current_task."projectId" AND previous."mergeRequestIid" = current_task."mergeRequestIid"
      AND previous."headSha" = p."headSha" AND previous.generation = p.generation
      AND ((previous."payloadJson"->'runnerSubstratePrivateQuestion' = 'true'::jsonb
          AND current_task."payloadJson"->'runnerSubstratePrivateQuestion' = 'true'::jsonb)
        OR (previous."payloadJson"->>'runnerRoute' = 'docker' AND current_task."payloadJson"->>'runnerRoute' = 'docker'
          AND previous."payloadJson"->'runnerSubstratePrivateQuestion' IS NULL))
      AND ${sameQuestionProvider(Prisma.sql`previous."payloadJson"->'providerResolved'`, Prisma.sql`current_task."payloadJson"->'providerResolved'`)}
    ORDER BY chain.depth`);
  return encodeHistory(questionId, parentId, rows);
}

export function encodeHistory(questionId: string, parentId: string, rows: Turn[]) {
  const seen = new Set([questionId]);
  let expected: string | null = parentId;
  for (const row of rows) {
    if (row.id !== expected || seen.has(row.id)) return;
    seen.add(row.id);
    expected = row.parent;
  }
  if (!rows.length || rows.length > maxTurns || (expected !== null && (rows.length < maxTurns || seen.has(expected)))) return;
  // Validate the whole chain before choosing evidence. Prioritize the direct
  // parent, then interrupted questions, then older answers.
  const turns = rows.map(({ question, answer }) => ({ question, answer }));
  const complete = JSON.stringify(turns.slice().reverse());
  if (Buffer.byteLength(complete) <= maxBytes) return complete;
  let kept = [0];
  let history = JSON.stringify([turns[0]]);
  if (Buffer.byteLength(history) > maxBytes) {
    const { question, answer } = turns[0]!;
    if (answer === null) return;
    const parent = { question, answer: "", answerTailOmitted: true };
    let remaining = maxBytes - Buffer.byteLength(JSON.stringify([parent]));
    if (remaining < 0) return;
    // Count escaped JSON bytes per Unicode code point, excluding the two quotes.
    for (const char of answer) {
      remaining -= Buffer.byteLength(JSON.stringify(char)) - 2;
      if (remaining < 0) break;
      parent.answer += char;
    }
    return JSON.stringify([parent]);
  }
  for (const interrupted of [true, false]) {
    for (let i = 1; i < turns.length; i++) {
      if ((turns[i]!.answer === null) !== interrupted) continue;
      const order = [...kept, i].sort((a, b) => b - a);
      const candidate = JSON.stringify(order.map((index, offset) => {
        const omittedTurnsBefore = offset ? order[offset - 1]! - index - 1 : 0;
        return omittedTurnsBefore ? { omittedTurnsBefore, ...turns[index] } : turns[index];
      }));
      if (Buffer.byteLength(candidate) > maxBytes) {
        if (interrupted) continue;
        break;
      }
      kept = order;
      history = candidate;
    }
  }
  return history;
}
