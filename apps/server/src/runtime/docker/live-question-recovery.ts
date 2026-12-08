import type { PrismaClient } from "@prisma/client";
import { DOCKER_LIVE_QUESTION_KEY, DOCKER_LIVE_TURN_APPROVAL_KEY } from "../../review-question/public-task.ts";
import type { SessionManager } from "../../session.ts";

const OWNER_RECOVERY_INTERVAL_MS = 1_000;

/** The shared queue can wake any replica. The original Session process also checks its own due work. */
export function startDockerLiveQuestionOwnerRecovery(input: {
  db: Pick<PrismaClient, "$queryRaw">;
  sessions: Pick<SessionManager, "localDockerLiveQuestionOpenings">;
  processTask(taskId: string): Promise<void>;
  onError?: () => void;
}) {
  let stopped = false;
  let pending: Promise<void> | undefined;
  const timer = setInterval(() => {
    if (stopped || pending) return;
    const openings = input.sessions.localDockerLiveQuestionOpenings();
    if (openings.length === 0) return;
    pending = (async () => {
      const [next] = await input.db.$queryRaw<Array<{ id: string }>>`
        WITH local_openings AS (
          SELECT * FROM jsonb_to_recordset(${JSON.stringify(openings)}::jsonb)
            AS opening("taskId" text, id text, "createdAt" text)
        )
        SELECT t.id FROM local_openings o
        JOIN "AgentSession" s ON s.id = o.id AND s."taskId" = o."taskId"
          AND s."createdAt" = (o."createdAt"::timestamptz AT TIME ZONE 'UTC')
        JOIN "Task" origin ON origin.id = s."taskId"
        CROSS JOIN LATERAL (SELECT origin."payloadJson"->(${DOCKER_LIVE_TURN_APPROVAL_KEY}::text) AS approval) a
        JOIN "Task" t ON t."projectId" = origin."projectId" AND t."mergeRequestIid" = origin."mergeRequestIid"
          AND t.trigger = 'SESSION_ASK' AND t.agent = 'codex' AND NOT t."privateReviewQuestion"
        CROSS JOIN LATERAL (SELECT t."payloadJson"->(${DOCKER_LIVE_QUESTION_KEY}::text) AS pin) p
        WHERE s.status = 'OPEN' AND s."expiresAt" > (clock_timestamp() AT TIME ZONE 'UTC')
          AND p.pin->>'sourceTaskId' = o."taskId" AND p.pin->>'sessionId' = o.id
          AND a.approval->>'sessionCreatedAt' = o."createdAt" AND a.approval->>'approvalId' = p.pin->>'approvalId'
          AND p.pin->>'gitlabUserId' = s."gitlabUserId"::text AND p.pin->>'noteId' = a.approval->>'noteId'
          AND t."commandJson"->>'kind' = 'ask' AND split_part(t."commandJson"->>'message', chr(10), 1) =
            ('approved-terminal-turn=' || (p.pin->>'approvalId'))
          AND (t."processAfter" IS NULL OR t."processAfter" <= (clock_timestamp() AT TIME ZONE 'UTC'))
          AND (t.status = 'PENDING' OR (t.status = 'RUNNING' AND
            (t."runClaimUntil" IS NULL OR t."runClaimUntil" <= (clock_timestamp() AT TIME ZONE 'UTC'))))
        ORDER BY t."createdAt", t.id LIMIT 1`;
      if (next && !stopped) await input.processTask(next.id);
    })().catch(() => input.onError?.()).finally(() => { pending = undefined; });
  }, OWNER_RECOVERY_INTERVAL_MS);
  timer.unref();
  return async () => {
    stopped = true;
    clearInterval(timer);
    await pending;
  };
}
