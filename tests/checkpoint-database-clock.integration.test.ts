import { afterEach, describe, expect, it, vi } from "vitest";

import { PrismaTaskStore, type PrismaTaskStoreClient } from "../apps/server/src/prisma-store.ts";
import { requireSafeTestDatabaseUrl, resetPrismaDatabase } from "./helpers/test-database.ts";
import type { RunnerExecutionCheckpoint } from "../packages/shared/src/types.ts";

const describePrisma = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const prismaClientModule = "../apps/server/node_modules/@prisma/client/index.js";

type PrismaClientForTest = PrismaTaskStoreClient & {
  $disconnect(): Promise<void>;
  $executeRawUnsafe(query: string, ...values: unknown[]): Promise<number>;
};
type PrismaClientConstructorForTest = new (options: { datasources: { db: { url: string } } }) => PrismaClientForTest;

const prepared: RunnerExecutionCheckpoint = { backend: "ax", phase: "prepared", revision: 0, offsets: { stdout: 0, stderr: 0 },
  execution: { executionId: "attempt-1", requestHash: "a".repeat(64), task: { name: "task-1", atespace: "ci-agent" },
    directory: "/workspace/execution", requestPath: "/workspace/input/request.json" },
};

/** The Worker lease must be judged by PostgreSQL's clock, never by the app
 * process clock, so app/DB clock skew cannot let a stale owner write. */
describePrisma("AX execution checkpoint lease uses the database clock", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  /** Shift only the app process clock; it keeps advancing so driver timeouts behave. */
  function skewAppClock(offsetMs: number) {
    const realNow = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + offsetMs);
  }

  async function seed(leaseOffsetMs: number) {
    const databaseUrl = requireSafeTestDatabaseUrl();
    await resetPrismaDatabase(databaseUrl);
    const { PrismaClient } = await import(prismaClientModule) as { PrismaClient: PrismaClientConstructorForTest };
    const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
    const store = new PrismaTaskStore(prisma);
    const task = await store.createTask({ trigger: "SLASH_REVIEW", agent: "codex", project: { id: 1, pathWithNamespace: "test/ax" }, payload: {} });
    await store.claimProcessTask({ taskId: task.id, runOwner: "worker-a", now: new Date().toISOString(),
      claimUntil: new Date(Date.now() + 60_000).toISOString(), workerPhase: "EXECUTING" });
    // Pin the lease relative to the database's own clock.
    await prisma.$executeRawUnsafe(
      `UPDATE "Task" SET "runClaimUntil" = clock_timestamp() + ($1::int * interval '1 millisecond') WHERE id = $2`,
      leaseOffsetMs, task.id,
    );
    const save = () => store.checkpointRunnerExecution({ taskId: task.id, runOwner: "worker-a", expectedRevision: -1, checkpoint: prepared });
    return { prisma, store, task, save };
  }

  it("rejects a checkpoint once the database says the lease expired, even when the app clock lags", async () => {
    const { prisma, store, task, save } = await seed(-5_000);
    try {
      // App clock 10 minutes behind: locally the lease still looks valid.
      skewAppClock(-10 * 60_000);
      expect(await save()).toBeUndefined();
      vi.restoreAllMocks();
      expect((await store.getTask(task.id))?.runnerExecution).toBeUndefined();
    } finally { await prisma.$disconnect(); }
  });

  it("accepts a checkpoint the database still considers leased, even when the app clock runs ahead", async () => {
    const { prisma, store, task, save } = await seed(60_000);
    try {
      // App clock 10 minutes ahead: locally the lease already looks expired.
      skewAppClock(10 * 60_000);
      expect(await save()).toMatchObject({ id: task.id });
      vi.restoreAllMocks();
      expect((await store.getTask(task.id))?.runnerExecution).toEqual(prepared);
    } finally { await prisma.$disconnect(); }
  });
});
