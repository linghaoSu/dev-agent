import { Prisma, type PrismaClient } from "@prisma/client";
import type { Task } from "@ci-agent/shared";
import type { PrismaTaskRow } from "../../prisma-store.ts";
import { mergeRequestLeaseKey } from "../../workspace-lease.ts";
import { readDockerMrPublication } from "./approved-mr.ts";
import { readCommitsPublication } from "../substrate/rebase-publication.ts";

export function dockerSessionWorkspaceKey(attemptId: string): string {
  return `docker-mr-session:${attemptId}`;
}

export async function lockDockerMrWorkspace(tx: Prisma.TransactionClient, projectId: number, iid: number): Promise<void> {
  await tx.$queryRaw`SELECT 1::int FROM pg_advisory_xact_lock(hashtext(${mergeRequestLeaseKey(projectId, iid)}))`;
}

export async function hasDockerMrWorkspaceWriter(tx: Prisma.TransactionClient, projectId: number, iid: number,
  kind: "worker" | "session"): Promise<boolean> {
  const [row] = await tx.$queryRaw<Array<{ busy: boolean }>>`
    SELECT EXISTS (
      SELECT 1 FROM "AxCredentialReservation" r
      WHERE r.backend = 'docker' AND r."dockerWorkspaceProjectId" = ${projectId} AND r."dockerWorkspaceMergeRequestIid" = ${iid}
        AND CASE WHEN ${kind} = 'worker' THEN r."executionJson"->>'workspaceWriter' = 'worker'
          ELSE r."dockerSessionOwnerLeaseUntil" IS NOT NULL END
    ) AS busy`;
  return row?.busy === true;
}

/** Publish each Worker's scope before it can change the shared checkout. */
export function createDockerMrWorkspaceFence(db: PrismaClient) {
  return async (task: Task, runOwner: string, stopped?: { taskId: string; runOwner: string }): Promise<(() => Promise<void>) | undefined> => {
    if (!task.mergeRequest || typeof task.project.id !== "number") return;
    const projectId = task.project.id;
    const iid = task.mergeRequest.iid;
    const identity = { key: `docker-mr-worker:${runOwner}`, backend: "docker", taskId: task.id, attemptId: runOwner };
    const marker = await db.$transaction(async tx => {
      await lockDockerMrWorkspace(tx, projectId, iid);
      if (await hasDockerMrWorkspaceWriter(tx, projectId, iid, "session")) return;
      if (task.trigger === "MR_FIX_PLAN_APPROVED_IMPLEMENTATION") {
        // A replacement claim fences the old owner's dispatch. After dispatch only
        // a confirmed stop can release that attempt, even if its claim expired.
        await tx.$executeRaw`DELETE FROM "AxCredentialReservation" r USING "Task" original, "Task" current_task
          WHERE r.key = ('docker-mr-worker:' || r."attemptId") AND r.backend = 'docker'
            AND r."dockerWorkspaceProjectId" = ${projectId} AND r."dockerWorkspaceMergeRequestIid" = ${iid}
            AND r."executionJson" = '{"workspaceWriter":"worker"}'::jsonb
            AND original.id = r."taskId" AND original.trigger = 'MR_FIX_PLAN_APPROVED_IMPLEMENTATION'
            AND current_task.id = ${task.id} AND current_task.status = 'RUNNING' AND current_task."runOwner" = ${runOwner}
            AND current_task."runClaimUntil" > (clock_timestamp() AT TIME ZONE 'UTC')
            AND ((r."taskId" = ${stopped?.taskId ?? null} AND r."attemptId" = ${stopped?.runOwner ?? null}
                AND original."payloadJson"#>>'{mrImplementation,runOwner}' = r."attemptId")
              OR (r."attemptId" <> current_task."runOwner"
                AND (original.id = current_task.id OR (original.status IN ('FAILED', 'CANCELLED')
                  AND original.id = current_task."payloadJson"#>>'{approvedPlan,retryOfTaskId}'))
                AND (original."workerPhase" = 'PREPARING' OR (original."workerPhase" IS NULL
                  AND original."workspacePath" IS NULL AND original."containerId" IS NULL))
                AND original."runnerExecutionJson" IS NULL AND original."dockerRetainedExecutionJson" IS NULL
                AND original."payloadJson"#>>'{mrImplementation,runOwner}' IS DISTINCT FROM r."attemptId"))`;
      }
      const [busy] = await tx.$queryRaw<Array<{ busy: boolean }>>`SELECT EXISTS (
        SELECT 1 FROM "AxCredentialReservation" r JOIN "Task" t ON t.id = r."taskId"
        WHERE r.backend = 'docker' AND r."dockerWorkspaceProjectId" = ${projectId} AND r."dockerWorkspaceMergeRequestIid" = ${iid}
          AND r."executionJson"->>'workspaceWriter' = 'worker'
          AND (${task.trigger === "MR_FIX_PLAN_APPROVED_IMPLEMENTATION"} OR t.trigger = 'MR_FIX_PLAN_APPROVED_IMPLEMENTATION')
      ) AS busy`;
      if (busy?.busy) return;
      return tx.axCredentialReservation.create({ data: { ...identity, executionJson: { workspaceWriter: "worker" },
        dockerWorkspaceProjectId: projectId, dockerWorkspaceMergeRequestIid: iid }, select: { token: true } });
    });
    if (!marker) return;
    return async () => { await db.axCredentialReservation.deleteMany({ where: { ...identity, token: marker.token } }); };
  };
}

/**
 * The Worker exports a Docker commits candidate only after the retained Engine Exec
 * exited or the exact credential container stopped. Its server-verified publication
 * is therefore a completion proof for that attempt. A launch record, CLI exit code
 * or an expired lease alone never permits us to release a workspace.
 */
export async function reconcileCompletedDockerWriters(db: PrismaClient): Promise<void> {
  const eligible = Prisma.sql`
    FROM "AxCredentialReservation" r JOIN "Task" t ON t.id = r."taskId"
    WHERE r.backend = 'docker' AND r."executionJson" = '{"workspaceWriter":"worker"}'::jsonb
      AND r."dockerSessionOwnerLeaseUntil" IS NULL AND r."syncOperationToken" IS NULL AND NOT r."syncComplete"
      AND r."dockerWorkspaceProjectId" = t."projectId" AND r."dockerWorkspaceMergeRequestIid" = t."mergeRequestIid"
      AND r.key = ('docker-mr-worker:' || r."attemptId") AND r."attemptId" <> ''
      AND t.status = 'COMPLETED' AND t."completedAt" IS NOT NULL
      AND NOT t."privateReviewQuestion" AND t."runnerExecutionJson" IS NULL
      AND ((t."runOwner" IS NULL AND t."runClaimUntil" IS NULL) OR t."runClaimUntil" <= (clock_timestamp() AT TIME ZONE 'UTC'))
      AND t."dockerRetainedExecutionJson"->>'taskId' = t.id
      AND t."dockerRetainedExecutionJson"->>'runOwner' = r."attemptId"
      AND t."dockerRetainedExecutionJson"->>'containerName' = t."containerId" AND t."containerId" <> ''
      AND t."dockerRetainedExecutionJson"->>'workspacePath' = t."workspacePath" AND t."workspacePath" <> ''
      AND t."dockerRetainedExecutionJson"->>'headSha' = t."headSha"
      AND t."dockerRetainedExecutionJson"->>'containerId' ~ '^[a-f0-9]{64}$'
      AND t."dockerRetainedExecutionJson"->>'imageId' ~ '^sha256:[a-f0-9]{64}$'
      AND ((t.trigger = 'CI_COMMITS' AND t."payloadJson" ? 'dockerCommitsPublication')
        OR (t.trigger = 'MR_FIX_PLAN_APPROVED_IMPLEMENTATION' AND t."payloadJson" ? 'mrPublication'
          AND t."dockerRetainedExecutionJson"->'serverPublishedMr' = 'true'::jsonb
          AND t."dockerRetainedExecutionJson" = t."payloadJson"->'mrImplementation'))`;
  const rows = await db.$queryRaw<Array<{ key: string; token: string; projectId: number; iid: number }>>(Prisma.sql`
    SELECT r.key, r.token, t."projectId", t."mergeRequestIid" AS iid ${eligible}`);
  if (!rows.length) return;
  // Workspace keys are also used by the standalone terminal without a generated database client.
  const { taskFromRow } = await import("../../prisma-store.ts");
  for (const { key, token, projectId, iid } of rows) {
    await db.$transaction(async tx => {
      // A terminal can bind, or a writer can be replaced, while the scan waits.
      await lockDockerMrWorkspace(tx, projectId, iid);
      const [row] = await tx.$queryRaw<PrismaTaskRow[]>(Prisma.sql`
        SELECT t.* ${eligible}
          AND r.key = ${key} AND r.token = ${token} AND t."projectId" = ${projectId} AND t."mergeRequestIid" = ${iid}
        FOR UPDATE OF r, t`);
      if (!row) return;
      const task = taskFromRow(row);
      if (task.trigger === "MR_FIX_PLAN_APPROVED_IMPLEMENTATION") {
        const repair = readDockerMrPublication(task);
        if (!repair?.published || repair.headSha !== row.reportableHeadSha || repair.generation !== row.reportableGeneration) return;
      } else {
        const publication = readCommitsPublication(task);
        if (publication?.key !== "dockerCommitsPublication" || !publication.published ||
            publication.candidateSha !== row.reportableHeadSha || publication.generation !== row.reportableGeneration) return;
      }
      await tx.axCredentialReservation.deleteMany({ where: { key, token } });
    });
  }
}
