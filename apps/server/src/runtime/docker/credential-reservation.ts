import { Prisma, type PrismaClient } from "@prisma/client";
import type { DisposableCredentialReservation } from "@ci-agent/runner/src/agent-runner.ts";
import { removeDisposableDockerCredentialContainer } from "@ci-agent/runner/src/docker-runner.ts";
import { axNativeCredentialKey } from "../../ax-credential-keys.ts";

interface DockerCredentialClaim {
  credentialId: string;
  taskId: string;
  attemptId: string;
  runOwner: string;
  engineId: string;
}

interface DockerContainerIdentity {
  containerId: string;
  imageId: string;
}

export interface DockerCredentialReservation extends DockerCredentialClaim {
  token: string;
}

const backend = "docker";

export function createDockerDisposableCredentialOwner(db: PrismaClient) {
  return async (claim: DockerCredentialClaim): Promise<DisposableCredentialReservation> => {
    const reservation = await reserveDockerCredential(db, claim);
    if (!reservation) throw new Error("The native Codex credential is already in use");
    return {
      bind: container => bindDockerCredentialContainer(db, reservation, container),
      releaseUnbound: () => releaseUnboundDockerCredential(db, reservation),
      retire: (container, removeAndConfirm) => retireDockerCredentialContainer(db, reservation, container, removeAndConfirm),
    };
  };
}

/** Claim the same key the AX native runner uses, while the task owner is live. */
export async function reserveDockerCredential(db: PrismaClient, claim: DockerCredentialClaim): Promise<DockerCredentialReservation | undefined> {
  try {
    return await db.$transaction(async tx => {
      if (!await lockDockerCredentialTask(tx, claim)) return undefined;
      const saved = await tx.axCredentialReservation.create({ data: {
        key: axNativeCredentialKey("codex", claim.credentialId), backend,
        taskId: claim.taskId, attemptId: claim.attemptId, executionJson: queuedExecution(claim),
      }, select: { token: true } });
      return { ...claim, token: saved.token };
    });
  } catch (error) {
    // A competing AX or Docker Task has a different row lock and may insert first.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") return undefined;
    throw error;
  }
}

/** A Docker create is inert. Only a successful bind may authorize start by ID. */
export async function bindDockerCredentialContainer(db: PrismaClient, claim: DockerCredentialReservation,
  container: DockerContainerIdentity): Promise<boolean> {
  return db.$transaction(async tx => {
    if (!await lockDockerCredentialTask(tx, claim)) return false;
    const saved = await tx.axCredentialReservation.updateMany({
      where: { ...reservationIdentity(claim), executionJson: { equals: queuedExecution(claim) } },
      data: { executionJson: { ...queuedExecution(claim), ...container } },
    });
    return saved.count === 1;
  });
}

export async function releaseUnboundDockerCredential(db: PrismaClient, claim: DockerCredentialReservation): Promise<boolean> {
  // If this wins the compare, a pending docker create still cannot pass bind.
  // If bind won first, the caller must retire the exact container before release.
  const removed = await db.axCredentialReservation.deleteMany({
    where: { ...reservationIdentity(claim), executionJson: { equals: queuedExecution(claim) } },
  });
  return removed.count === 1;
}

export async function retireDockerCredentialContainer(db: PrismaClient, claim: DockerCredentialReservation,
  container: DockerContainerIdentity,
  removeAndConfirm: (engineId: string, containerId: string) => Promise<boolean>): Promise<boolean> {
  const where = { ...reservationIdentity(claim), executionJson: { equals: { ...queuedExecution(claim), ...container } } };
  if (!await db.axCredentialReservation.findFirst({ where, select: { token: true } })) return false;
  // A closed CLI stream or an expired Task lease may leave the container alive.
  // Require removal of this immutable container on its original Docker Engine.
  if (!await removeAndConfirm(claim.engineId, container.containerId)) return false;
  return (await db.axCredentialReservation.deleteMany({ where })).count === 1;
}

/** Retire only attempts orphaned by a lost Task claim. A bound container may
 * still be writing after that claim expires, so stop it before releasing. */
export async function reconcileDockerCredentialReservations(db: PrismaClient): Promise<void> {
  const abandoned = await db.$queryRaw<Array<{ key: string; token: string; executionJson: Prisma.JsonValue }>>`
    SELECT r.key, r.token, r."executionJson"
    FROM "AxCredentialReservation" r
    LEFT JOIN "Task" t ON t.id = r."taskId"
    WHERE r.backend = 'docker' AND (
      t.status IS DISTINCT FROM 'RUNNING' OR t."runClaimUntil" IS NULL OR t."runClaimUntil" <= clock_timestamp()
      OR t."runOwner" IS DISTINCT FROM (r."executionJson"->>'runOwner')
    )
  `;
  for (const row of abandoned) {
    const identity = row.executionJson;
    if (!identity || typeof identity !== "object" || Array.isArray(identity) || typeof identity.engineId !== "string") {
      throw new Error("Disposable Docker credential reservation has no Engine identity");
    }
    if (typeof identity.containerId === "string" &&
      !await removeDisposableDockerCredentialContainer(identity.engineId, identity.containerId)) continue;
    await db.axCredentialReservation.deleteMany({ where: {
      key: row.key, token: row.token, backend, executionJson: { equals: identity },
    } });
  }
}

function reservationIdentity(claim: DockerCredentialReservation) {
  return { key: axNativeCredentialKey("codex", claim.credentialId), backend, taskId: claim.taskId, attemptId: claim.attemptId, token: claim.token };
}

function queuedExecution(claim: DockerCredentialClaim) {
  return { engineId: claim.engineId, runOwner: claim.runOwner };
}

async function lockDockerCredentialTask(tx: Prisma.TransactionClient, claim: DockerCredentialClaim): Promise<boolean> {
  const [task] = await tx.$queryRaw<Array<{ live: boolean }>>`
    WITH locked AS MATERIALIZED (
      SELECT "runClaimUntil" FROM "Task"
      WHERE id = ${claim.taskId} AND "runOwner" = ${claim.runOwner} AND status = 'RUNNING'
      FOR UPDATE
    )
    SELECT "runClaimUntil" > clock_timestamp() AS live FROM locked
  `;
  return task?.live === true;
}
