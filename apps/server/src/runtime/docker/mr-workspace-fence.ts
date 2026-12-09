import type { Prisma, PrismaClient } from "@prisma/client";
import type { Task } from "@ci-agent/shared";
import { mergeRequestLeaseKey } from "../../workspace-lease.ts";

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
  return async (task: Task, runOwner: string): Promise<(() => Promise<void>) | undefined> => {
    if (!task.mergeRequest || typeof task.project.id !== "number") return;
    const projectId = task.project.id;
    const iid = task.mergeRequest.iid;
    const identity = { key: `docker-mr-worker:${runOwner}`, backend: "docker", taskId: task.id, attemptId: runOwner };
    const marker = await db.$transaction(async tx => {
      await lockDockerMrWorkspace(tx, projectId, iid);
      if (await hasDockerMrWorkspaceWriter(tx, projectId, iid, "session")) return;
      return tx.axCredentialReservation.create({ data: { ...identity, executionJson: { workspaceWriter: "worker" },
        dockerWorkspaceProjectId: projectId, dockerWorkspaceMergeRequestIid: iid }, select: { token: true } });
    });
    if (!marker) return;
    return async () => { await db.axCredentialReservation.deleteMany({ where: { ...identity, token: marker.token } }); };
  };
}
