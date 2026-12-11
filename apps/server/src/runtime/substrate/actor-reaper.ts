import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { Prisma, type PrismaClient } from "@prisma/client";
import { SubstrateControlClient } from "@ci-agent/runner/src/substrate/control.ts";
import { TERMINAL_TASK_STATUSES } from "../../prisma-store.ts";
import { PrismaActorRunStore } from "./actor-run-store.ts";
import { SubstrateActorService } from "./actor-service.ts";

interface CleanupConfig {
  address: string;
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

export function parseSubstrateCleanupConfig(input: unknown): CleanupConfig {
  const error = () => new Error("Invalid Substrate Actor cleanup configuration");
  if (typeof input !== "object" || input === null || Array.isArray(input)) throw error();
  const { address, atespace, ...files } = input as Record<string, unknown>;
  if (typeof address !== "string" || !/^(?:[a-z0-9.-]+|\[[0-9a-f:]+\]):\d{1,5}$/i.test(address)
    || Number(address.slice(address.lastIndexOf(":") + 1)) <= 0
    || Number(address.slice(address.lastIndexOf(":") + 1)) > 65535
    || typeof atespace !== "string" || !NAMES.test(atespace)) throw error();
  if (Object.keys(files).some(key => !(FILE_FIELDS as readonly string[]).includes(key))) throw error();
  for (const file of Object.values(files)) {
    if (typeof file !== "string" || !isAbsolute(file) || /[\0\r\n]/.test(file)) throw error();
  }
  if (Boolean(files.certFile) !== Boolean(files.keyFile) || (!files.tokenFile && !files.certFile)) throw error();
  return { address, atespace, ...files } as CleanupConfig;
}

type ReaperDb = Pick<PrismaClient, "$queryRaw" | "$transaction">;
type Cleanup = Pick<SubstrateActorService, "cleanup">;
interface CleanupCandidate { runId: string; taskId: string; sessionId: string | null; state: string; revision: number; }

function claimCleanup(db: ReaperDb, candidate: CleanupCandidate): Promise<string | undefined> {
  return db.$transaction(async tx => {
    const { runId, taskId, sessionId, revision, state } = candidate;
    // Session opening and input use this same lock order before a runtime row is changed.
    const [task] = await tx.$queryRaw<{ status: string }[]>(Prisma.sql`
      SELECT status::text AS status FROM "Task" WHERE id = ${taskId} FOR UPDATE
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
      UPDATE "SubstrateActorRun"
      SET state = (CASE WHEN state = 'planned' THEN 'released' ELSE 'cleanup' END)::"SubstrateActorRunState",
        revision = revision + 1, "updatedAt" = CURRENT_TIMESTAMP
      WHERE "runId" = ${runId} AND revision = ${revision} AND state <> 'released'
        AND "sessionId" IS NOT DISTINCT FROM ${sessionId}::text
        AND ("sessionTeardownUntil" IS NULL OR "sessionTeardownUntil" <= (clock_timestamp() AT TIME ZONE 'UTC'))
      RETURNING state::text AS state
    `);
    return claimed?.state;
  });
}

/** Expired active claims are re-enqueued by the worker, never swept as terminal. */
export function createSubstrateActorSweep(db: ReaperDb, service: Cleanup, atespace: string,
  onCleanupError: (runId: string) => void): (signal: AbortSignal) => Promise<void> {
  let after = "";
  return async signal => {
    signal.throwIfAborted();
    const terminal = Prisma.join(TERMINAL_TASK_STATUSES);
    const rows = await db.$queryRaw<CleanupCandidate[]>(Prisma.sql`
      SELECT run."runId", run."taskId", run."sessionId", run.state::text AS state, run.revision FROM "SubstrateActorRun" AS run
      LEFT JOIN "Task" AS task ON task.id = run."taskId"
      LEFT JOIN "AgentSession" AS opening ON opening.id = run."sessionId" AND opening."taskId" = run."taskId"
      WHERE run.atespace = ${atespace} AND run.state <> 'released' AND run."runId" > ${after}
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
        const claimed = await claimCleanup(db, candidate);
        if (claimed !== "cleanup" || signal.aborted) continue;
        await service.cleanup(runId, signal);
      } catch {
        if (!signal.aborted) onCleanupError(runId);
      }
    }
    if (rows.length < BATCH_SIZE) after = "";
  };
}

export async function loadSubstrateActorCleanup(configFile: string, db: PrismaClient, onCleanupError: (runId: string) => void) {
  let settings: CleanupConfig;
  try {
    settings = parseSubstrateCleanupConfig(JSON.parse(await readFile(configFile, "utf8")));
  } catch {
    throw new Error("Could not load Substrate Actor cleanup configuration");
  }
  const { atespace, ...connection } = settings;
  let client: SubstrateControlClient;
  try {
    client = new SubstrateControlClient(connection);
  } catch {
    throw new Error("Could not initialize Substrate Actor cleanup control client");
  }
  const service = new SubstrateActorService(new PrismaActorRunStore(db), client);
  const sweep = createSubstrateActorSweep(db, service, atespace, onCleanupError);
  const shutdown = new AbortController();
  let pending: Promise<void> | undefined;
  return {
    reap: (): Promise<void> => {
      if (shutdown.signal.aborted) return Promise.resolve();
      return pending ??= sweep(AbortSignal.any([shutdown.signal, AbortSignal.timeout(SWEEP_TIMEOUT_MS)]))
        .catch(() => { throw new Error("Substrate Actor cleanup sweep failed"); })
        .finally(() => { pending = undefined; });
    },
    close: async (): Promise<void> => {
      shutdown.abort();
      try { await pending; } finally { client.close(); }
    },
  };
}
