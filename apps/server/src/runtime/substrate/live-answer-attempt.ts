import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { PrismaClient } from "@prisma/client";
import { taskFromRow } from "../../prisma-store.ts";
import { dockerAskNoteDedupeKey } from "../../store.ts";
import { nativeAnswerScope, type LiveAnswerAttempt } from "./live-answer-worker.ts";
import { lockBoundSessionTurn } from "./session-turn-grants.ts";

/** Burn before I/O, never after. Even an unknown COMMIT or GitLab response
 * consumes this attempt. Persist only the binding digest and the phase. */
export function postgresLiveAnswerAttempts(db: Pick<PrismaClient, "$transaction">) {
  function transition({ taskId, runId, runOwner, scope }: LiveAnswerAttempt, action: "reserve" | "live" | "publish") {
    const { projectId, mergeRequestIid, noteId } = scope;
    const key = dockerAskNoteDedupeKey(projectId, mergeRequestIid, noteId);
    const digest = createHash("sha256").update(JSON.stringify([taskId, runId, runOwner])).digest("hex");
    return db.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM "Task" WHERE id = ${taskId} FOR UPDATE`;
      const row = await tx.task.findUnique({ where: { id: taskId } });
      if (!row || row.status !== "RUNNING" || !runOwner || row.runOwner !== runOwner || !runId ||
          row.dedupeKey !== key || row.statusNoteId || row.substrateReviewRunId ||
          !isDeepStrictEqual(nativeAnswerScope(taskFromRow(row)), scope)) return false;

      // An old public question can have a generation-specific key. An edit,
      // backend switch or second task must not consume the same GitLab note.
      const prior = await tx.task.findFirst({ where: {
        id: { not: taskId }, projectId, mergeRequestIid, trigger: "SESSION_ASK",
        OR: [{ dedupeKey: key }, { payloadJson: { path: ["axPublicMrQuestion", "noteId"], equals: noteId } }],
      }, select: { id: true } });
      if (prior || !await lockBoundSessionTurn(tx, scope)) return false;

      const marker = (row.payloadJson as Record<string, unknown>)["substrateTurnAttempt"];
      if (action === "reserve" ? marker !== undefined : !isDeepStrictEqual(marker, { digest, phase: "reserved" })) return false;
      if (action === "live") {
        const [current] = await tx.$queryRaw<{ active: boolean }[]>`
          SELECT "runClaimUntil" > (clock_timestamp() AT TIME ZONE 'UTC') AS active FROM "Task" WHERE id = ${taskId}`;
        return current?.active === true;
      }
      const phase = action === "reserve" ? "reserved" : "publishing";
      return await tx.$executeRaw`
        UPDATE "Task" SET "payloadJson" = jsonb_set("payloadJson", '{substrateTurnAttempt}',
          jsonb_build_object('digest', ${digest}::text, 'phase', ${phase}::text))
        WHERE id = ${taskId} AND "runClaimUntil" > (clock_timestamp() AT TIME ZONE 'UTC')` === 1;
    });
  }

  return {
    reserve: (attempt: LiveAnswerAttempt) => transition(attempt, "reserve"),
    live: (attempt: LiveAnswerAttempt) => transition(attempt, "live"),
    claimReply: (attempt: LiveAnswerAttempt) => transition(attempt, "publish"),
  };
}
