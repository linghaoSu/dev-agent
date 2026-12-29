import { Prisma, type PrismaClient } from "@prisma/client";
import type { DisposableCredentialReservation } from "@ci-agent/runner/src/agent-runner.ts";
import { removeDisposableDockerCredentialContainer } from "@ci-agent/runner/src/docker-runner.ts";
import { DOCKER_LIVE_TURN_APPROVAL_KEY, DOCKER_SESSION_OPEN_HEAD_KEY } from "../../review-question/public-task.ts";
import { nativeCredentialKey } from "../native-credential-key.ts";
import { dockerSessionWorkspaceKey, hasDockerMrWorkspaceWriter, lockDockerMrWorkspace, reconcileDockerWorkspaceWriters, type DockerWriterStopped } from "./mr-workspace-fence.ts";
import { closeAbandonedDockerSessions } from "./session-owner-lease.ts";

interface DockerCredentialResource {
  credentialId: string;
  taskId: string;
  attemptId: string;
  engineId: string;
}

interface DockerContainerIdentity {
  containerId: string;
  imageId: string;
}

type DockerCredentialClaim = DockerCredentialResource & { runOwner: string };
type DockerSessionClaim = DockerCredentialResource & { sessionId: string; sessionCreatedAt: string; gitlabUserId?: number; workspaceOnly?: true };
type DockerWriterClaim = DockerCredentialClaim | DockerSessionClaim;
type DockerProbeClaim = DockerCredentialResource & { expiresAt: number };
export type DockerCredentialReservation = (DockerWriterClaim | DockerProbeClaim) & { token: string };

const backend = "docker";
const SESSION_OWNER_LEASE_MS = 45_000;

export function createDockerDisposableCredentialOwner(db: PrismaClient) {
  return async (claim: DockerCredentialClaim): Promise<DisposableCredentialReservation> => {
    const reservation = await reserveDockerCredential(db, claim);
    if (!reservation) throw new Error("The native Codex credential is already in use");
    return disposableReservation(db, reservation);
  };
}

export function createDockerSessionCredentialOwner(db: PrismaClient) {
  return async (claim: DockerSessionClaim): Promise<DisposableCredentialReservation> => {
    const reservation = await reserveDockerCredential(db, claim);
    if (!reservation) throw new Error("The native Codex credential is already in use or the session has closed");
    const { gitlabUserId } = claim;
    const disposable = disposableReservation(db, reservation);
    if (gitlabUserId === undefined) return disposable;
    const identity = reservationIdentity(reservation);
    const boundSession = (container: DockerContainerIdentity) => Prisma.sql`
      FROM "AgentSession" s
      JOIN "AxCredentialReservation" r ON r."taskId" = s."taskId"
      JOIN "AgentCredential" c ON c.id = ${claim.credentialId}
      WHERE s.id = ${claim.sessionId} AND s."taskId" = ${claim.taskId}
        AND s."createdAt" = ${new Date(claim.sessionCreatedAt)}
        AND s."gitlabUserId" = ${gitlabUserId} AND s.status = 'OPEN'
        AND s."expiresAt" > clock_timestamp() AND r.key = ${identity.key}
        AND r.backend = ${identity.backend} AND r."attemptId" = ${identity.attemptId}
        AND r.token = ${identity.token} AND r."executionJson" = ${JSON.stringify({ ...queuedExecution(claim), ...container })}::jsonb
        AND (r."dockerSessionOwnerLeaseUntil" IS NULL OR r."dockerSessionOwnerLeaseUntil" > (clock_timestamp() AT TIME ZONE 'UTC'))
        AND (${claim.workspaceOnly === true} OR c."ownerGitlabUserId" = ${gitlabUserId}) AND c.agent = 'codex' AND c.method = 'oauth'
        AND c."disabledReason" IS NULL
    `;
    return {
      ...disposable,
      async renewBoundSession(container) {
        return db.$transaction(async tx => {
          if (!await lockDockerCredentialWriter(tx, claim)) return false;
          return (await tx.$executeRaw`
            UPDATE "AxCredentialReservation" saved SET "dockerSessionOwnerLeaseUntil" =
              (clock_timestamp() AT TIME ZONE 'UTC') + ${SESSION_OWNER_LEASE_MS} * INTERVAL '1 millisecond'
            WHERE saved.key = ${identity.key} AND saved.token = ${identity.token}
              AND saved."dockerSessionOwnerLeaseUntil" > (clock_timestamp() AT TIME ZONE 'UTC')
              AND EXISTS (SELECT 1 ${boundSession(container)})`) === 1;
        });
      },
      async ownsBoundSession(container) {
        const [row] = await db.$queryRaw<Array<{ owned: boolean }>>`SELECT EXISTS (SELECT 1 ${boundSession(container)}) AS owned`;
        return row?.owned === true;
      },
      async confirmBoundSessionTurn(container, approval) {
        const { approvalId, digest, threadId, turnId, items } = approval;
        if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(approvalId) || !/^[0-9a-f]{64}$/.test(digest)) return false;
        const record = JSON.stringify({ approvalId, digest, threadId, turnId, items, gitlabUserId, credentialId: claim.credentialId,
          taskId: claim.taskId, sessionId: claim.sessionId, sessionCreatedAt: claim.sessionCreatedAt,
          attemptId: claim.attemptId, engineId: claim.engineId, ...container });
        const updated = await db.$executeRaw`
          WITH live AS MATERIALIZED (SELECT s."taskId" ${boundSession(container)} FOR UPDATE OF s, r, c)
          UPDATE "Task" t SET "payloadJson" = jsonb_set(COALESCE(t."payloadJson", '{}'::jsonb), ARRAY[${DOCKER_LIVE_TURN_APPROVAL_KEY}::text],
            CASE WHEN t."payloadJson"->(${DOCKER_LIVE_TURN_APPROVAL_KEY}::text) ->> 'approvalId' = ${approvalId}
              THEN t."payloadJson"->(${DOCKER_LIVE_TURN_APPROVAL_KEY}::text)
              ELSE ${record}::jsonb || jsonb_build_object('projectId', t."projectId", 'mergeRequestIid', t."mergeRequestIid",
                'generation', t.generation, 'headSha', m."headSha") END, true)
          FROM live, "MergeRequestLifecycle" m
          WHERE t.id = live."taskId" AND t.agent = 'codex' AND t.trigger = 'SESSION_OPEN'
            AND m."projectId" = t."projectId" AND m."mergeRequestIid" = t."mergeRequestIid"
            AND m.generation = t.generation AND m.status = 'OPEN'
            AND m."headSha" = t."payloadJson"->>(${DOCKER_SESSION_OPEN_HEAD_KEY}::text)
            AND m."headSha" ~ '^[0-9a-f]{40}$'
            AND jsonb_typeof(COALESCE(t."payloadJson", '{}'::jsonb)) = 'object'
            AND (t."payloadJson"->(${DOCKER_LIVE_TURN_APPROVAL_KEY}::text) ->> 'approvalId' IS DISTINCT FROM ${approvalId}
              OR t."payloadJson"->(${DOCKER_LIVE_TURN_APPROVAL_KEY}::text) ->> 'digest' = ${digest})
        `;
        return updated === 1;
      },
    };
  };
}

/** A live console probe may refresh OAuth even though it does not execute a Task. */
export function createDockerCredentialProbeOwner(db: PrismaClient) {
  return async (claim: DockerCredentialResource, timeoutMs: number): Promise<DisposableCredentialReservation> => {
    try {
      return await db.$transaction(async tx => {
        const reservation = { ...claim, expiresAt: await databaseTimeMs(tx) + timeoutMs };
        const saved = await tx.axCredentialReservation.create({ data: {
          key: nativeCredentialKey("codex", claim.credentialId), backend,
          taskId: claim.taskId, attemptId: claim.attemptId, executionJson: queuedExecution(reservation),
        }, select: { token: true } });
        return disposableReservation(db, { ...reservation, token: saved.token });
      });
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")) throw error;
      throw Object.assign(new Error("凭证正在使用或写入结果未确认，请稍后重试"), { statusCode: 409, code: "credential_in_use" });
    }
  };
}

function disposableReservation(db: PrismaClient, reservation: DockerCredentialReservation): DisposableCredentialReservation {
  return {
    bind: (container, leaseOwner) => bindDockerCredentialContainer(db, reservation, container, leaseOwner),
    releaseUnbound: () => releaseUnboundDockerCredential(db, reservation),
    retire: (container, removeAndConfirm) => retireDockerCredentialContainer(db, reservation, container, removeAndConfirm),
  };
}

/** Claim the same key the AX native runner uses while the task or session owner is live. */
export async function reserveDockerCredential(db: PrismaClient, claim: DockerWriterClaim): Promise<DockerCredentialReservation | undefined> {
  try {
    return await db.$transaction(async tx => {
      if (!await lockDockerCredentialWriter(tx, claim)) return undefined;
      const saved = await tx.axCredentialReservation.create({ data: {
        key: dockerWriterReservationKey(claim), backend,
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
  container: DockerContainerIdentity, leaseOwner?: boolean): Promise<boolean> {
  return db.$transaction(async tx => {
    let workspace: { dockerWorkspaceProjectId: number; dockerWorkspaceMergeRequestIid: number } | undefined;
    if (leaseOwner && "sessionId" in claim && claim.gitlabUserId !== undefined) {
      const task = await tx.task.findUnique({ where: { id: claim.taskId }, select: { projectId: true, mergeRequestIid: true } });
      if (!task?.mergeRequestIid) return false;
      await lockDockerMrWorkspace(tx, task.projectId, task.mergeRequestIid);
      if (await hasDockerMrWorkspaceWriter(tx, task.projectId, task.mergeRequestIid, "worker") ||
          await hasDockerMrWorkspaceWriter(tx, task.projectId, task.mergeRequestIid, "session")) {
        throw new Error("Merge request is busy with another task or session");
      }
      workspace = { dockerWorkspaceProjectId: task.projectId, dockerWorkspaceMergeRequestIid: task.mergeRequestIid };
    }
    const eligible = "expiresAt" in claim
      ? await databaseTimeMs(tx) < claim.expiresAt
      : await lockDockerCredentialWriter(tx, claim);
    if (!eligible) return false;
    const lease = workspace ? new Date(await databaseTimeMs(tx) + SESSION_OWNER_LEASE_MS) : undefined;
    const saved = await tx.axCredentialReservation.updateMany({
      where: { ...reservationIdentity(claim), executionJson: { equals: queuedExecution(claim) } },
      data: { executionJson: { ...queuedExecution(claim), ...container }, ...workspace,
        ...(lease ? { dockerSessionOwnerLeaseUntil: lease } : {}) },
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
  return withLockedDockerCredential(db, where.key, claim.token, async tx => {
    if (!await tx.axCredentialReservation.findFirst({ where, select: { token: true } })) return false;
    if (!await removeAndConfirm(claim.engineId, container.containerId)) return false;
    return (await tx.axCredentialReservation.deleteMany({ where })).count === 1;
  });
}

/** A bound container may still be writing after its owner expires. */
export async function reconcileDockerCredentialReservations(db: PrismaClient, writerStopped?: DockerWriterStopped): Promise<void> {
  await closeAbandonedDockerSessions(db);
  await reconcileDockerWorkspaceWriters(db, writerStopped);
  const abandoned = await db.$queryRaw<Array<{ key: string; token: string; executionJson: Prisma.JsonValue }>>`
    SELECT r.key, r.token, r."executionJson"
    FROM "AxCredentialReservation" r
    LEFT JOIN "Task" t ON t.id = r."taskId"
    LEFT JOIN "AgentSession" s ON s.id = r."executionJson"->>'sessionId' AND s."taskId" = r."taskId"
    WHERE r.backend = 'docker' AND r."executionJson"->>'workspaceWriter' IS DISTINCT FROM 'worker' AND CASE
      WHEN r."executionJson" ? 'expiresAt' THEN
        (r."executionJson"->>'expiresAt')::bigint <= extract(epoch FROM clock_timestamp()) * 1000
      WHEN r."executionJson" ? 'sessionId' THEN
        s.status IS DISTINCT FROM 'OPEN' OR s."expiresAt" <= clock_timestamp()
        OR s."createdAt" IS DISTINCT FROM ((r."executionJson"->>'sessionCreatedAt')::timestamptz AT TIME ZONE 'UTC')
      ELSE t.status IS DISTINCT FROM 'RUNNING' OR t."runClaimUntil" IS NULL OR t."runClaimUntil" <= clock_timestamp()
        OR t."runOwner" IS DISTINCT FROM (r."executionJson"->>'runOwner')
    END
  `;
  for (const row of abandoned) {
    const identity = row.executionJson;
    if (!identity || typeof identity !== "object" || Array.isArray(identity) || typeof identity.engineId !== "string") {
      throw new Error("Disposable Docker credential reservation has no Engine identity");
    }
    const { engineId, containerId } = identity;
    const where = {
      key: row.key, token: row.token, backend, executionJson: { equals: identity },
    };
    await withLockedDockerCredential(db, row.key, row.token, async tx => {
      if (!await tx.axCredentialReservation.findFirst({ where, select: { token: true } })) return false;
      if (typeof containerId === "string" &&
        !await removeDisposableDockerCredentialContainer(engineId, containerId)) return false;
      return (await tx.axCredentialReservation.deleteMany({ where })).count === 1;
    });
  }
}

/** Serialize cleanup before a retained physical container can be started under a new key owner. */
async function withLockedDockerCredential(db: PrismaClient, key: string, token: string,
  finish: (tx: Prisma.TransactionClient) => Promise<boolean>): Promise<boolean> {
  return db.$transaction(async tx => {
    const [row] = await tx.$queryRaw<Array<{ token: string }>>`
      SELECT token FROM "AxCredentialReservation" WHERE key = ${key} AND token = ${token} FOR UPDATE
    `;
    return row ? finish(tx) : false;
  }, { timeout: 60_000 });
}

function dockerWriterReservationKey(claim: DockerWriterClaim | DockerProbeClaim): string {
  // A gateway terminal never mounts the credential. Its checkout fence must not block broker refresh.
  return "workspaceOnly" in claim && claim.workspaceOnly
    ? dockerSessionWorkspaceKey(claim.attemptId) : nativeCredentialKey("codex", claim.credentialId);
}

function reservationIdentity(claim: DockerCredentialReservation) {
  return { key: dockerWriterReservationKey(claim), backend, taskId: claim.taskId, attemptId: claim.attemptId, token: claim.token };
}

function queuedExecution(claim: DockerWriterClaim | DockerProbeClaim): Prisma.InputJsonObject {
  const engine = { engineId: claim.engineId };
  if ("expiresAt" in claim) return { ...engine, expiresAt: claim.expiresAt };
  if ("sessionId" in claim) return { ...engine, sessionId: claim.sessionId, sessionCreatedAt: claim.sessionCreatedAt };
  return { ...engine, runOwner: claim.runOwner };
}

async function databaseTimeMs(tx: Prisma.TransactionClient): Promise<number> {
  const [row] = await tx.$queryRaw<Array<{ time: Date }>>`SELECT clock_timestamp() AS time`;
  return row!.time.getTime();
}

async function lockDockerCredentialWriter(tx: Prisma.TransactionClient, claim: DockerWriterClaim): Promise<boolean> {
  if ("runOwner" in claim) return lockDockerCredentialTask(tx, claim);
  const [session] = await tx.$queryRaw<Array<{ live: boolean }>>`
    WITH locked AS MATERIALIZED (
      SELECT "expiresAt" FROM "AgentSession"
      WHERE id = ${claim.sessionId} AND "taskId" = ${claim.taskId}
        AND "createdAt" = ${new Date(claim.sessionCreatedAt)} AND status = 'OPEN'
        AND (${claim.gitlabUserId ?? null}::integer IS NULL OR "gitlabUserId" = ${claim.gitlabUserId ?? null}::integer)
      FOR UPDATE
    )
    SELECT "expiresAt" > clock_timestamp() AS live FROM locked
  `;
  return session?.live === true;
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
