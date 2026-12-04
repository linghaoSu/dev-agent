import { beforeAll, describe, expect, it } from "vitest";

import { PrismaTaskStore, type PrismaTaskStoreClient } from "../apps/server/src/prisma-store.ts";
import { defineTaskStoreContract } from "./helpers/task-store-contract.ts";
import { requireSafeTestDatabaseUrl, resetPrismaDatabase, truncateAllTables } from "./helpers/test-database.ts";
import type { RunnerExecutionCheckpoint } from "../packages/shared/src/types.ts";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const describePrisma = testDatabaseUrl ? describe : describe.skip;
const prismaClientModule = "../apps/server/node_modules/@prisma/client/index.js";

type PrismaClientForTest = PrismaTaskStoreClient & {
  $disconnect(): Promise<void>;
  $executeRawUnsafe(query: string, ...values: unknown[]): Promise<number>;
  $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
};

// Give the one-time migration a separate setup budget, while each case
// still starts with empty tables and its own client.
let preparedDatabaseUrl: string | undefined;

async function freshPrismaClient(): Promise<PrismaClientForTest> {
  if (!preparedDatabaseUrl) throw new Error("Prisma parity test database was not prepared");
  const databaseUrl = preparedDatabaseUrl;
  const { PrismaClient } = await import(prismaClientModule) as {
    PrismaClient: PrismaClientConstructorForTest;
  };
  const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
  await truncateAllTables(prisma);
  return prisma;
}
type PrismaClientConstructorForTest = new (options: { datasources: { db: { url: string } } }) => PrismaClientForTest;

describePrisma("PostgreSQL integration", () => {
  beforeAll(async () => {
    const databaseUrl = requireSafeTestDatabaseUrl({ databaseUrl: testDatabaseUrl });
    await resetPrismaDatabase(databaseUrl);
    preparedDatabaseUrl = databaseUrl;
  }, 120_000);

  defineTaskStoreContract({
    name: "prisma",
    // Each of these writes a full redaction page (1000+ rows) one INSERT at a
    // time; against a real PostgreSQL that exceeds the suite's 15s default.
    pagedLogTimeoutMs: 120_000,
    createStore: async () => {
      const prisma = await freshPrismaClient();
      return {
        store: new PrismaTaskStore(prisma),
        // Neither the store nor the schema lets a caller choose `createdAt`
        // (`@default(now())`), so the same-millisecond ordering cases pin it
        // straight through SQL.
        pinAuditCreatedAt: async (ids, iso) => {
          await prisma.$executeRawUnsafe(
            'UPDATE "AuditEvent" SET "createdAt" = $1 WHERE id = ANY($2)',
            new Date(iso),
            [...ids],
          );
        },
        cleanup: () => prisma.$disconnect(),
      };
    },
  });

  describe("AX checkpoint PostgreSQL transactions", () => {
    it("rolls back failed log writes and allows only one competing revision to commit", async () => {
      const prisma = await freshPrismaClient();
      try {
        const store = new PrismaTaskStore(prisma);
        const task = await store.createTask({ trigger: "SLASH_REVIEW", agent: "codex", project: { id: 1, pathWithNamespace: "test/ax" }, payload: {} });
        await store.claimProcessTask({ taskId: task.id, runOwner: "worker-a", now: new Date().toISOString(),
          claimUntil: new Date(Date.now() + 60_000).toISOString(), workerPhase: "EXECUTING" });
        const prepared: RunnerExecutionCheckpoint = { backend: "ax", phase: "prepared", revision: 0, offsets: { stdout: 0, stderr: 0 },
          execution: { executionId: "attempt-1", requestHash: "a".repeat(64), task: { name: "task-1", atespace: "ci-agent" },
            directory: "/workspace/execution", requestPath: "/workspace/input/request.json" },
        };
        const save = (checkpoint: RunnerExecutionCheckpoint, message?: string) => store.checkpointRunnerExecution({ taskId: task.id,
          runOwner: "worker-a", expectedRevision: checkpoint.revision - 1, checkpoint,
          logs: message === undefined ? undefined : [{ stream: "stdout", message }],
        });
        await save(prepared);
        const starting: RunnerExecutionCheckpoint = { ...prepared, phase: "starting", revision: 1 };
        await save(starting);
        const running: RunnerExecutionCheckpoint = { ...starting, revision: 2, phase: "running", processId: "process-1", offsets: { stdout: 5, stderr: 0 } };
        await expect(store.checkpointRunnerExecution({ taskId: task.id, runOwner: "worker-a", expectedRevision: 1,
          checkpoint: running, logs: [{ stream: "stdout", message: null as unknown as string }] })).rejects.toThrow();
        expect((await store.getTask(task.id))?.runnerExecution).toEqual(starting);
        expect(await store.getLogs(task.id)).toHaveLength(0);
        const writes = await Promise.all([save(running, "first"), save(running, "second")]);
        expect(writes.filter(Boolean)).toHaveLength(1);
        expect((await store.getTask(task.id))?.runnerExecution).toEqual(running);
        expect(await store.getLogs(task.id)).toHaveLength(1);
        const exited: RunnerExecutionCheckpoint = { ...running, phase: "exited", revision: 3, exitCode: 0 };
        await save(exited);
        const preparedWorkspace = { headSha: "a".repeat(40), workspacePath: "/workspace/.ci-agent-runtime/repositories/1-mr-1" };
        const metadataInput = { taskId: task.id, runOwner: "worker-a", expectedRevision: 3,
          checkpoint: { ...exited, revision: 4 }, preparedWorkspace };
        await expect(store.checkpointRunnerExecution({ ...metadataInput,
          logs: [{ stream: "stdout", message: null as unknown as string }] })).rejects.toThrow();
        expect((await store.getTask(task.id))?.runnerExecution).toEqual(exited);
        expect((await store.getTask(task.id))?.workspacePath).toBeUndefined();
        expect(await store.checkpointRunnerExecution(metadataInput)).toMatchObject(preparedWorkspace);
      } finally { await prisma.$disconnect(); }
    });
  });
});

describe("Prisma parity reset safety", () => {
  it("requires an explicit test database name and reset opt-in", () => {
    for (const databaseUrl of [
      "postgresql://localhost/latest",
      "postgresql://localhost/contest",
      "postgresql://localhost/prod_test",
      "postgresql://localhost",
    ]) {
      expect(() =>
        requireSafeTestDatabaseUrl({
          databaseUrl,
          allowReset: true,
        }),
      ).toThrow("ci_agent_test");
    }
    expect(() =>
      requireSafeTestDatabaseUrl({
        databaseUrl: "postgresql://localhost/ci_agent_test",
        allowReset: false,
      }),
    ).toThrow("ALLOW_TEST_DATABASE_RESET=1");
    expect(
      requireSafeTestDatabaseUrl({
        databaseUrl: "postgresql://localhost/ci_agent_test",
        allowReset: true,
      }),
    ).toBe("postgresql://localhost/ci_agent_test");
  });

  it("rejects remote database resets unless explicitly allowed", () => {
    for (const databaseUrl of [
      "postgresql://db.example.com/ci_agent_test",
      "postgresql://localhost:1/ci_agent_test?host=db.example.com",
      "postgresql://localhost:1/ci_agent_test?host=localhost&host=db.example.com",
    ]) {
      expect(() =>
        requireSafeTestDatabaseUrl({
          databaseUrl,
          allowReset: true,
          // Explicit: CI sets ALLOW_REMOTE_TEST_DATABASE_RESET=1 for its
          // database service, and the default would read it.
          allowRemoteReset: false,
        }),
      ).toThrow("ALLOW_REMOTE_TEST_DATABASE_RESET=1");
    }
    expect(
      requireSafeTestDatabaseUrl({
        databaseUrl: "postgresql://db.example.com/ci_agent_test",
        allowReset: true,
        allowRemoteReset: true,
      }),
    ).toBe("postgresql://db.example.com/ci_agent_test");
    expect(
      requireSafeTestDatabaseUrl({
        databaseUrl: "postgresql://localhost/ci_agent_test?host=/var/run/postgresql",
        allowReset: true,
      }),
    ).toBe("postgresql://localhost/ci_agent_test?host=/var/run/postgresql");
  });
});
