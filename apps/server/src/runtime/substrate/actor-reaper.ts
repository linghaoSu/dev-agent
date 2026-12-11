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

type ReaperDb = Pick<PrismaClient, "$queryRaw">;
type Cleanup = Pick<SubstrateActorService, "cleanup">;
interface CleanupCandidate { runId: string; taskId: string; state: string; revision: number; }

/** Expired active claims are re-enqueued by the worker, never swept as terminal. */
export function createSubstrateActorSweep(db: ReaperDb, service: Cleanup, atespace: string,
  onCleanupError: (runId: string) => void): (signal: AbortSignal) => Promise<void> {
  let after = "";
  return async signal => {
    signal.throwIfAborted();
    const terminal = Prisma.join(TERMINAL_TASK_STATUSES);
    const rows = await db.$queryRaw<CleanupCandidate[]>(Prisma.sql`
      SELECT run."runId", run."taskId", run.state::text AS state, run.revision FROM "SubstrateActorRun" AS run
      LEFT JOIN "Task" AS task ON task.id = run."taskId"
      WHERE run.atespace = ${atespace} AND run.state <> 'released' AND run."runId" > ${after}
        AND (run.state = 'cleanup' OR task.id IS NULL
          OR task.status::text IN (${terminal}))
      ORDER BY run."runId" LIMIT ${BATCH_SIZE}
    `);
    for (const { runId, taskId, revision, state } of rows) {
      if (signal.aborted) return;
      after = runId;
      try {
        if (state !== "cleanup") {
          // Check task eligibility again under its row lock, then fence the run's
          // start path before making a network call. A planned run never sent CreateActor.
          const [claimed] = await db.$queryRaw<{ state: string }[]>(Prisma.sql`
            WITH locked_task AS (SELECT status FROM "Task" WHERE id = ${taskId} FOR UPDATE)
            UPDATE "SubstrateActorRun"
            SET state = (CASE WHEN state = 'planned' THEN 'released' ELSE 'cleanup' END)::"SubstrateActorRunState",
              revision = revision + 1, "updatedAt" = CURRENT_TIMESTAMP
            WHERE "runId" = ${runId} AND revision = ${revision} AND state NOT IN ('released', 'cleanup')
              AND NOT EXISTS (SELECT 1 FROM locked_task WHERE status::text NOT IN (${terminal}))
            RETURNING state::text AS state
          `);
          if (claimed?.state !== "cleanup" || signal.aborted) continue;
        }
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
