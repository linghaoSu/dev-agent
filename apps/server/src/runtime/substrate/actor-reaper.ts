import { isIP } from "node:net";
import { isAbsolute } from "node:path";
import { Prisma, type PrismaClient } from "@prisma/client";
import { TERMINAL_TASK_STATUSES } from "../../prisma-store.ts";
import { activePlanEditor } from "./plannotator-lease.ts";
import type { SubstrateActorService } from "./actor-service.ts";

interface CleanupConfig {
  address: string;
  authority?: string;
  atespace: string;
  caFile?: string;
  tokenFile?: string;
  certFile?: string;
  keyFile?: string;
}

const BATCH_SIZE = 20;
const SWEEP_TIMEOUT_MS = 5_000;
const NAMES = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const FILE_FIELDS = ["caFile", "tokenFile", "certFile", "keyFile"] as const;

export function parseSubstrateConnection(input: unknown): Omit<CleanupConfig, "atespace"> {
  const error = () => new Error("Invalid Substrate Actor cleanup configuration");
  if (typeof input !== "object" || input === null || Array.isArray(input)) throw error();
  const { address, authority, ...files } = input as Record<string, unknown>;
  if (typeof address !== "string" || !/^(?:[a-z0-9.-]+|\[[0-9a-f:]+\]):\d{1,5}$/i.test(address)
    || Number(address.slice(address.lastIndexOf(":") + 1)) <= 0
    || Number(address.slice(address.lastIndexOf(":") + 1)) > 65535) throw error();
  if (authority !== undefined && (typeof authority !== "string" || authority.length > 253 || isIP(authority)
    || !authority.split(".").every(label => NAMES.test(label)))) throw error();
  if (Object.keys(files).some(key => !(FILE_FIELDS as readonly string[]).includes(key))) throw error();
  for (const file of Object.values(files)) {
    if (typeof file !== "string" || !isAbsolute(file) || /[\0\r\n]/.test(file)) throw error();
  }
  if (Boolean(files.certFile) !== Boolean(files.keyFile) || (!files.tokenFile && !files.certFile)) throw error();
  return { address, ...(authority && { authority }), ...files } as Omit<CleanupConfig, "atespace">;
}

export function parseSubstrateCleanupConfig(input: unknown): CleanupConfig {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Invalid Substrate Actor cleanup configuration");
  const { atespace, ...connection } = input as Record<string, unknown>;
  if (typeof atespace !== "string" || !NAMES.test(atespace)) throw new Error("Invalid Substrate Actor cleanup configuration");
  return { ...parseSubstrateConnection(connection), atespace };
}

type ReaperDb = Pick<PrismaClient, "$queryRaw" | "$transaction">;
type Cleanup = Pick<SubstrateActorService, "cleanup"> & Partial<Pick<SubstrateActorService, "parkReview">>;
type CancelledActorReleased = (taskId: string, runId: string) => Promise<void>;
interface CleanupCandidate { runId: string; taskId: string; sessionId: string | null; state: string; revision: number; }

function claimCleanup(db: ReaperDb, candidate: CleanupCandidate) {
  return db.$transaction(async tx => {
    const { runId, taskId, sessionId, revision, state } = candidate;
    // Session opening and input use this same lock order before a runtime row is changed.
    const [task] = await tx.$queryRaw<{ status: string; agentAddon: string | null }[]>(Prisma.sql`
      SELECT status::text AS status, "agentAddon" FROM "Task" WHERE id = ${taskId} FOR UPDATE
    `);
    if (sessionId) {
      const [opening] = await tx.$queryRaw<{ active: boolean }[]>(Prisma.sql`
        SELECT status = 'OPEN' AND "expiresAt" > (clock_timestamp() AT TIME ZONE 'UTC') AS active
        FROM "AgentSession" WHERE id = ${sessionId} AND "taskId" = ${taskId} FOR UPDATE
      `);
      if (opening?.active) return;
    } else if (state !== "cleanup" && task && !TERMINAL_TASK_STATUSES.some(status => status === task.status)) {
      return;
    }
    const [claimed] = await tx.$queryRaw<{ state: string }[]>(Prisma.sql`
      UPDATE "SubstrateActorRun" run
      SET state = (CASE WHEN state = 'planned' THEN 'released'
          WHEN state = 'running' AND "reviewScope" IS NOT NULL AND "sessionId" IS NULL AND ${task?.status === "COMPLETED"}
            AND EXISTS (SELECT 1 FROM "SubstrateReviewReceipt" receipt WHERE receipt."runId" = ${runId}
              AND receipt."taskId" = ${taskId} AND receipt.result->>'status' = 'completed' AND receipt."managerKey" IS NOT NULL)
          THEN 'parking' ELSE 'cleanup' END)::"SubstrateActorRunState",
        revision = revision + 1, "updatedAt" = CURRENT_TIMESTAMP, "browserSealUntil" = NULL, "browserSeal" = NULL
      WHERE "runId" = ${runId} AND revision = ${revision} AND state <> 'released'
        AND NOT (${activePlanEditor})
        AND NOT EXISTS (SELECT 1 FROM "Task" t JOIN "SubstrateReviewReceipt" receipt ON receipt."taskId" = t.id
          WHERE t.id = ${taskId} AND receipt."runId" = ${runId} AND t.trigger = 'MR_FIX_PLAN_APPROVED_IMPLEMENTATION'
            AND t.status = 'CANCELLED' AND receipt."managerKey" IS NOT NULL AND receipt."mrWorkspace" IS NULL
            AND t."completedAt" > (clock_timestamp() AT TIME ZONE 'UTC') - interval '60 seconds')
        AND ("browserSealUntil" IS NULL OR "browserSealUntil" <= (clock_timestamp() AT TIME ZONE 'UTC'))
        AND "sessionId" IS NOT DISTINCT FROM ${sessionId}::text
        AND ("sessionTeardownUntil" IS NULL OR "sessionTeardownUntil" <= (clock_timestamp() AT TIME ZONE 'UTC'))
      RETURNING state::text AS state
    `);
    if (claimed && sessionId && task?.agentAddon === "addon-agy") {
      // Closing the opening immediately invalidates both model and pack
      // access. Retire only this opening's persisted binding on cleanup.
      await tx.substrateSessionModel.deleteMany({ where: { sessionId, taskId } });
    }
    return claimed && { state: claimed.state, cancelled: !sessionId && task?.status === "CANCELLED" };
  });
}

async function reapCandidate(db: ReaperDb, service: Cleanup, candidate: CleanupCandidate, signal: AbortSignal,
  onReleased?: CancelledActorReleased) {
  const claimed = await claimCleanup(db, candidate);
  if (!claimed) return;
  const { runId, taskId } = candidate;
  if (claimed.state === "parking" && !signal.aborted) await service.parkReview?.(runId, signal);
  const run = claimed.state === "cleanup" && !signal.aborted ? await service.cleanup(runId, signal) : undefined;
  // An unused reservation can go straight from planned to released.
  if (claimed.cancelled && (claimed.state === "released" || run?.progress.state === "released")) {
    await onReleased?.(taskId, runId);
  }
}

/** Expired active claims are re-enqueued by the worker, never swept as terminal. */
export function createSubstrateActorSweep(db: ReaperDb, service: Cleanup, atespace: string,
  onCleanupError: (runId: string) => void, onReleased?: CancelledActorReleased): (signal: AbortSignal) => Promise<void> {
  let after = "";
  return async signal => {
    signal.throwIfAborted();
    const terminal = Prisma.join(TERMINAL_TASK_STATUSES);
    const rows = await db.$queryRaw<CleanupCandidate[]>(Prisma.sql`
      SELECT run."runId", run."taskId", run."sessionId", run.state::text AS state, run.revision FROM "SubstrateActorRun" AS run
      LEFT JOIN "Task" AS task ON task.id = run."taskId"
      LEFT JOIN "AgentSession" AS opening ON opening.id = run."sessionId" AND opening."taskId" = run."taskId"
      WHERE run.atespace = ${atespace} AND run.state <> 'released' AND run."runId" > ${after}
        AND NOT (${activePlanEditor})
        AND (run.state <> 'parked' OR run."updatedAt" <= (clock_timestamp() AT TIME ZONE 'UTC') - interval '1 hour')
        AND (run.state <> 'parking' OR run."updatedAt" <= (clock_timestamp() AT TIME ZONE 'UTC') - interval '30 seconds')
        AND ((run."sessionId" IS NULL AND (run.state = 'cleanup' OR task.id IS NULL OR task.status::text IN (${terminal})))
          OR (run."sessionId" IS NOT NULL AND
            (run."sessionTeardownUntil" IS NULL OR run."sessionTeardownUntil" <= (clock_timestamp() AT TIME ZONE 'UTC'))
            AND (opening.id IS NULL OR opening.status <> 'OPEN'
            OR opening."expiresAt" <= (clock_timestamp() AT TIME ZONE 'UTC'))))
      ORDER BY run."runId" LIMIT ${BATCH_SIZE}
    `);
    for (const candidate of rows) {
      if (signal.aborted) return;
      const { runId } = candidate;
      after = runId;
      try {
        // Recheck the particular opening after taking the Task and Session locks.
        await reapCandidate(db, service, candidate, signal, onReleased);
      } catch {
        if (!signal.aborted) onCleanupError(runId);
      }
    }
    if (rows.length < BATCH_SIZE) after = "";
  };
}

export function createSubstrateActorReaper(db: ReaperDb, service: Cleanup, atespace: string,
  onCleanupError: (runId: string) => void, sweepCaches?: (signal: AbortSignal) => Promise<void>,
  onReleased?: CancelledActorReleased) {
  const sweep = createSubstrateActorSweep(db, service, atespace, onCleanupError, onReleased);
  const shutdown = new AbortController();
  let pending: Promise<void> | undefined;
  let timer: NodeJS.Timeout | undefined;
  let sealing: Promise<void> | undefined;
  async function collectSealed() {
    const due = await db.$queryRaw<CleanupCandidate[]>(Prisma.sql`
      SELECT "runId", "taskId", "sessionId", state::text AS state, revision FROM "SubstrateActorRun"
      WHERE atespace = ${atespace} AND "browserSealUntil" IS NOT NULL
        AND "browserSealUntil" <= (clock_timestamp() AT TIME ZONE 'UTC') AND state = 'running'
      ORDER BY "browserSealUntil" LIMIT ${BATCH_SIZE}`);
    const signal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(SWEEP_TIMEOUT_MS)]);
    await Promise.all(due.map(async row => {
      try {
        if (!signal.aborted) await reapCandidate(db, service, row, signal, onReleased);
      } catch { onCleanupError(row.runId); }
    }));
  }
  return {
    // Independent of the normal minute sweep. A crash loses no deadlines.
    watchSeals: () => {
      timer ??= setInterval(() => {
        sealing ??= collectSealed().catch(() => onCleanupError("browser-seal")).finally(() => { sealing = undefined; });
      }, 2000).unref();
    },
    // A follow-up commit can arrive before the minute sweep. Only expedite
    // an already completed review. Never take a running task away from its owner.
    parkPredecessor: async (scope: string, head: string, signal: AbortSignal): Promise<void> => {
      const [row] = await db.$queryRaw<CleanupCandidate[]>(Prisma.sql`
        SELECT run."runId", run."taskId", run."sessionId", run.state::text AS state, run.revision
        FROM "SubstrateActorRun" run JOIN "Task" task ON task.id = run."taskId"
        WHERE run.atespace = ${atespace} AND run."sessionId" IS NULL AND run."reviewScope" = ${scope}
          AND run."targetSha" <> ${head} AND run.state = 'running' AND task.status = 'COMPLETED'
        ORDER BY run."updatedAt" DESC LIMIT 1
      `);
      if (!row || signal.aborted) return;
      if ((await claimCleanup(db, row))?.state === "parking") {
        const bounded = AbortSignal.any([signal, shutdown.signal, AbortSignal.timeout(SWEEP_TIMEOUT_MS)]);
        await service.parkReview?.(row.runId, bounded).catch(() => onCleanupError(row.runId));
      }
    },
    reap: (): Promise<void> => {
      if (shutdown.signal.aborted) return Promise.resolve();
      if (!pending) {
        const signal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(SWEEP_TIMEOUT_MS)]);
        pending = sweep(signal)
          .then(async () => { if (!signal.aborted) await sweepCaches?.(signal); })
          .catch(() => { throw new Error("Substrate Actor cleanup sweep failed"); })
          .finally(() => { pending = undefined; });
      }
      return pending;
    },
    close: async (): Promise<void> => {
      clearInterval(timer);
      shutdown.abort();
      await Promise.all([pending, sealing]);
    },
  };
}
