import { afterEach, describe, expect, it, vi } from "vitest";

import {
  PrismaTaskStore,
  SNAPSHOT_WRITE_TIMEOUT_MS,
  type PrismaTaskStoreClient,
} from "../apps/server/src/prisma-store.ts";
import type { CreateTaskInput } from "../apps/server/src/store.ts";
import type { LatestHeadTaskStore } from "./helpers/task-store-contract.ts";
import { deriveTestDatabaseUrl, requireSafeTestDatabaseUrl, resetPrismaDatabase, truncateAllTables } from "./helpers/test-database.ts";

/**
 * Transaction retry, backoff and transaction-option cases of PrismaTaskStore,
 * run against a real PostgreSQL. A real database cannot be made to abort the
 * Nth transaction on demand, so each case wraps the real client in a thin
 * proxy (`recordTransactions`) that throws queued errors from `$transaction`
 * before the callback runs and records every call's options; every other
 * call, and every transaction that is let through, goes to PostgreSQL.
 *
 * Moved from the in-memory fake Prisma client in prisma-store.test.ts
 * (consolidation plan 1.4, batch F1).
 */

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const describePrisma = testDatabaseUrl ? describe : describe.skip;
const prismaClientModule = "../apps/server/node_modules/@prisma/client/index.js";

type PrismaClientForTest = PrismaTaskStoreClient & {
  $disconnect(): Promise<void>;
  $executeRawUnsafe(query: string, ...values: unknown[]): Promise<number>;
  $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
};
type PrismaClientConstructorForTest = new (options: { datasources: { db: { url: string } } }) => PrismaClientForTest;

// Its own database (test-database.ts: files that force-reset must not share
// one), migrated once per file; every table is emptied before each case.
let migrated: Promise<string> | undefined;
const openClients: PrismaClientForTest[] = [];

async function freshPrismaClient(): Promise<PrismaClientForTest> {
  migrated ??= (async () => {
    const databaseUrl = deriveTestDatabaseUrl(requireSafeTestDatabaseUrl(), "prisma_store_retry");
    await resetPrismaDatabase(databaseUrl);
    return databaseUrl;
  })();
  const databaseUrl = await migrated;
  const { PrismaClient } = await import(prismaClientModule) as { PrismaClient: PrismaClientConstructorForTest };
  const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
  openClients.push(prisma);
  await truncateAllTables(prisma);
  return prisma;
}

interface RecordedClient {
  client: PrismaClientForTest;
  /** Thrown one per `$transaction` call, before its callback runs. */
  injectedTransactionErrors: unknown[];
  /** The options of every `$transaction` call, injected failures included. */
  transactionOptions: unknown[];
}

function recordTransactions(real: PrismaClientForTest): RecordedClient {
  const injectedTransactionErrors: unknown[] = [];
  const transactionOptions: unknown[] = [];
  const client = new Proxy(real, {
    get(target, property) {
      if (property === "$transaction") {
        return (arg: unknown, options?: unknown) => {
          transactionOptions.push(options);
          if (injectedTransactionErrors.length > 0) {
            return Promise.reject(injectedTransactionErrors.shift());
          }
          return (target.$transaction as (arg: unknown, options?: unknown) => Promise<unknown>)(arg, options);
        };
      }
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
  return { client, injectedTransactionErrors, transactionOptions };
}

async function recordedClient(): Promise<RecordedClient> {
  return recordTransactions(await freshPrismaClient());
}

function serializationConflict(): Error {
  return Object.assign(new Error("serialization conflict"), { code: "P2034" });
}

function countSerializableTransactions(recorded: RecordedClient): number {
  return recorded.transactionOptions.filter((options) =>
    JSON.stringify(options) === JSON.stringify({ isolationLevel: "Serializable" }),
  ).length;
}

class NoSleepPrismaTaskStore extends PrismaTaskStore {
  readonly sleeps: number[] = [];

  protected override async sleep(ms: number): Promise<void> {
    this.sleeps.push(ms);
  }
}

function createReviewInput(patch: Partial<CreateTaskInput> = {}): CreateTaskInput {
  return {
    trigger: "MR_ASSIGNED_REVIEW",
    project: {
      id: 123,
      pathWithNamespace: "group/project",
      webUrl: "https://gitlab.example/group/project",
      defaultBranch: "main",
    },
    mergeRequest: {
      iid: 45,
      title: "Add feature",
      sourceBranch: "feature",
      targetBranch: "main",
      sourceProject: {
        id: 456,
        pathWithNamespace: "fork/project",
        webUrl: "https://gitlab.example/fork/project",
        defaultBranch: "main",
      },
      webUrl: "https://gitlab.example/group/project/-/merge_requests/45",
    },
    agent: "codex",
    command: { kind: "review", scope: "diff" },
    payload: { object_kind: "merge_request", nested: { ok: true } },
    headSha: "sha-1",
    containerId: "ci-agent-mr-123-45",
    workspacePath: "/tmp/ci-agent/group/project/mr-45",
    ...patch,
  };
}

function createIssueInput(patch: Partial<CreateTaskInput> = {}): CreateTaskInput {
  return {
    trigger: "ISSUE_ASSIGNED_PLAN",
    project: {
      id: 123,
      pathWithNamespace: "group/project",
      webUrl: "https://gitlab.example/group/project",
      defaultBranch: "main",
    },
    issue: {
      iid: 7,
      title: "Plan agent support",
      description: "Create a plan before coding.",
      state: "opened",
      webUrl: "https://gitlab.example/group/project/-/issues/7",
    },
    agent: "codex",
    payload: { object_kind: "issue", nested: { ok: true } },
    workspacePath: "/tmp/ci-agent/group/project/issue-7",
    ...patch,
  };
}

describePrisma("PrismaTaskStore transactions (PostgreSQL)", () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(openClients.splice(0).map((client) => client.$disconnect()));
  });

  it("gives the skill and prompt-block snapshot writes their own transaction timeout", async () => {
    const prisma = await recordedClient();
    const store = new PrismaTaskStore(prisma.client);
    const task = await store.createTask(createIssueInput());
    prisma.transactionOptions.length = 0;

    await store.setSkills(task.id, [{
      id: "skill-timeout",
      taskId: task.id,
      name: "project-style",
      source: "project" as const,
      contentHash: "hash-timeout",
      content: "Use project rules.",
      createdAt: new Date(0).toISOString(),
    }]);
    await store.setPromptBlocks(task.id, [{ ordinal: 0, blockId: "role", contentHash: "hash-block", content: "Role." }]);

    // Prisma's default 5 s expired on the test host's slow disk (SNAPSHOT_WRITE_TIMEOUT_MS in prisma-store.ts).
    expect(SNAPSHOT_WRITE_TIMEOUT_MS).toBeGreaterThan(5_000);
    expect(prisma.transactionOptions).toEqual([
      { isolationLevel: "Serializable", timeout: SNAPSHOT_WRITE_TIMEOUT_MS },
      { isolationLevel: "Serializable", timeout: SNAPSHOT_WRITE_TIMEOUT_MS },
    ]);
  });

  // Production defect, from the live webhook delivery log (hook 2062, project
  // 1002). GitLab emits both `action:"close"` and `action:"update"` for a single
  // MR close and `shouldCloseMergeRequestLifecycle` accepts a bare
  // `state === "closed"`, so both deliveries take the close arm ~100-500ms apart
  // and open a Serializable transaction on the same (projectId, mergeRequestIid).
  // For a merge request that never had a task queued there is no lifecycle row,
  // so both take the `upsert` create branch and collide. In the log, 20 of 21
  // P2034 deliveries had their same-MR sibling fail too, and both siblings
  // 500'd — GitLab never retries a 5xx, so the CLOSED row was never written.
  it("closes the lifecycle when sibling close deliveries for one merge request arrive concurrently", async () => {
    const store = new PrismaTaskStore(await freshPrismaClient());

    const [first, second] = await Promise.all([
      store.closeMergeRequestLifecycle(7, 2799, { eventTime: "2026-08-27T16:22:53.131Z" }),
      store.closeMergeRequestLifecycle(7, 2799, { eventTime: "2026-08-27T16:22:53.641Z" }),
    ]);

    expect(first?.status).toBe("CLOSED");
    expect(second?.status).toBe("CLOSED");
    // A lost close leaves the row OPEN at generation 1, which is the state that
    // lets an agent keep working on a merge request a human already closed.
    expect(first?.generation).toBe(1);
  });

  // 2026-11-06: four merge requests of one project (!163–!166) were pushed at
  // once; !166's reservation aborted with P2034 three times inside 0–75 ms of
  // backoff — shorter than one reservation transaction — and the webhook 500'd.
  // Every SQLSTATE that means "serialization failed, try again" has to retry,
  // whichever shape Prisma wraps it in.
  describe("transaction conflict retry", () => {
    const conflicts = [
      ["P2034", () => Object.assign(new Error("Transaction failed due to a write conflict or a deadlock"), { code: "P2034" })],
      ["40001 via $queryRaw (P2010)", () => Object.assign(new Error("could not serialize access due to read/write dependencies"), {
        code: "P2010",
        meta: { code: "40001" },
      })],
      ["40P01", () => Object.assign(new Error("deadlock detected"), { code: "40P01" })],
    ] as const;

    it.each(conflicts)("reserves exactly one task after five %s aborts", async (_label, makeError) => {
      const prisma = await recordedClient();
      prisma.injectedTransactionErrors.push(...Array.from({ length: 5 }, makeError));
      const store = new NoSleepPrismaTaskStore(prisma.client);

      const reserved = await store.reserveMergeRequestReviewTask(createReviewInput({ headSha: "sha-retry" }));

      expect(reserved.status).toBe("enqueue");
      expect(await store.listTasks()).toHaveLength(1);
      expect(countSerializableTransactions(prisma)).toBe(6);
      expect(store.sleeps).toHaveLength(5);
    });

    it.each(conflicts)("gives up after the default six attempts on persistent %s aborts", async (_label, makeError) => {
      const prisma = await recordedClient();
      prisma.injectedTransactionErrors.push(...Array.from({ length: 20 }, makeError));
      const store = new NoSleepPrismaTaskStore(prisma.client);

      await expect(store.tryCreateTask(createReviewInput())).rejects.toMatchObject({ code: makeError().code });
      expect(countSerializableTransactions(prisma)).toBe(6);
      expect(await store.listTasks()).toEqual([]);
    });

    it("backs off with jitter that grows per attempt and stays under the policy cap", async () => {
      const prisma = await recordedClient();
      prisma.injectedTransactionErrors.push(...Array.from({ length: 5 }, () => Object.assign(new Error("conflict"), { code: "P2034" })));
      const store = new NoSleepPrismaTaskStore(prisma.client, { transactionRetry: { maxAttempts: 6, baseDelayMs: 100, maxDelayMs: 300 } });
      const random = vi.spyOn(Math, "random").mockReturnValue(0.999);
      try {
        await store.tryCreateTask(createReviewInput());
      } finally {
        random.mockRestore();
      }
      expect(store.sleeps).toEqual([99, 199, 299, 299, 299]);
    });

    it("honours a configured attempt budget", async () => {
      const prisma = await recordedClient();
      prisma.injectedTransactionErrors.push(...Array.from({ length: 5 }, () => Object.assign(new Error("conflict"), { code: "P2034" })));
      const store = new NoSleepPrismaTaskStore(prisma.client, { transactionRetry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 1 } });

      await expect(store.tryCreateTask(createReviewInput())).rejects.toMatchObject({ code: "P2034" });
      expect(countSerializableTransactions(prisma)).toBe(2);
    });

    it("does not retry an error that is not a transaction conflict", async () => {
      const prisma = await recordedClient();
      prisma.injectedTransactionErrors.push(Object.assign(new Error("Unique constraint failed"), { code: "P2002" }));
      const store = new NoSleepPrismaTaskStore(prisma.client);

      await expect(store.tryCreateTask(createReviewInput())).rejects.toMatchObject({ code: "P2002" });
      expect(countSerializableTransactions(prisma)).toBe(1);
    });

    // SSI predicate locks are per btree page, so reservations of neighbouring
    // merge requests conflict although they share no row. In one process they
    // are queued per project instead of being left to abort each other.
    it("never overlaps two latest-head reservations of one project", async () => {
      const store = new NoSleepPrismaTaskStore(await freshPrismaClient(), { transactionRetry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1 } });

      const results = await Promise.all([163, 164, 165, 166].map((iid) =>
        store.reserveMergeRequestReviewTask(createReviewInput({
          headSha: `sha-${iid}`,
          mergeRequest: { ...createReviewInput().mergeRequest!, iid },
        }))));

      expect(results.map((result) => result.status)).toEqual(["enqueue", "enqueue", "enqueue", "enqueue"]);
      expect(await store.listTasks()).toHaveLength(4);
    });
  });

  it("retries createTask after a serializable transaction conflict", async () => {
    const prisma = await recordedClient();
    prisma.injectedTransactionErrors.push(serializationConflict());
    const store = new PrismaTaskStore(prisma.client);

    const task = await store.createTask(createReviewInput());
    const duplicate = await store.createTask(createReviewInput());

    expect(duplicate.id).toBe(task.id);
    expect(prisma.transactionOptions.filter((options) =>
      JSON.stringify(options) === JSON.stringify({ isolationLevel: "Serializable" }),
    )).toHaveLength(3);
  });

  it("retries latest-head reservation after a serializable transaction conflict", async () => {
    const prisma = await recordedClient();
    prisma.injectedTransactionErrors.push(serializationConflict());
    const store = new PrismaTaskStore(prisma.client);
    const latestStore: LatestHeadTaskStore = store;

    const reserved = await latestStore.reserveMergeRequestReviewTask(createReviewInput({ headSha: "sha-retry" }));

    expect(reserved.status).toBe("enqueue");
    expect(reserved.enqueueTaskId).toBe(reserved.task?.id);
    expect(countSerializableTransactions(prisma)).toBeGreaterThanOrEqual(2);
  });

  it("retries stale latest-head finalization after a serializable transaction conflict", async () => {
    const prisma = await recordedClient();
    const store = new PrismaTaskStore(prisma.client);
    const latestStore: LatestHeadTaskStore = store;
    const active = await latestStore.reserveMergeRequestReviewTask(createReviewInput({ trigger: "SLASH_REVIEW", headSha: "sha-a" }));
    const pending = await latestStore.reserveMergeRequestReviewTask(createReviewInput({
      trigger: "MR_UPDATED_REVIEW",
      headSha: "sha-c",
      rerunReason: "head_sha_changed",
    }));
    await store.updateTask(active.task?.id ?? "", {
      status: "RUNNING",
      startedAt: new Date(0).toISOString(),
    });
    prisma.transactionOptions.length = 0;
    prisma.injectedTransactionErrors.push(serializationConflict());

    const finalized = await latestStore.finalizeMergeRequestReviewTask({
      taskId: active.task?.id ?? "",
      status: "FAILED",
      completedAt: new Date(1).toISOString(),
      errorMessage: "runner failed",
    });

    expect(finalized.task.status).toBe("SUPERSEDED");
    expect(finalized.shouldReport).toBe(false);
    expect(finalized.followUpTaskId).toBe(pending.task?.id);
    expect(countSerializableTransactions(prisma)).toBeGreaterThanOrEqual(2);
  });

  it("retries MR review cancellation after a serializable transaction conflict", async () => {
    const prisma = await recordedClient();
    const store = new PrismaTaskStore(prisma.client);
    const active = await store.reserveMergeRequestReviewTask(createReviewInput({ headSha: "sha-cancel" }));
    prisma.transactionOptions.length = 0;
    prisma.injectedTransactionErrors.push(serializationConflict());

    const cancelled = await store.cancelMergeRequestReviewTask({
      taskId: active.task?.id ?? "",
      completedAt: new Date(1).toISOString(),
    });

    expect(cancelled.cancelled).toBe(true);
    expect(cancelled.task.status).toBe("CANCELLED");
    expect(countSerializableTransactions(prisma)).toBeGreaterThanOrEqual(2);
  });

  it("retries missing-only lifecycle insertion and preservation in serializable transactions", async () => {
    const prisma = await recordedClient();
    const store = new PrismaTaskStore(prisma.client);
    const input = {
      projectId: 123,
      mergeRequestIid: 45,
      generation: 1,
      generationStartedAt: new Date(10).toISOString(),
      containerId: "",
      workspacePath: "/workspace/prepared",
      headSha: "sha-prepared",
      status: "OPEN" as const,
      onlyIfMissing: true,
    };
    prisma.injectedTransactionErrors.push(serializationConflict());

    const created = await store.upsertMergeRequestLifecycle(input);
    const existing = structuredClone(created);
    const insertTransactions = countSerializableTransactions(prisma);
    expect(insertTransactions).toBeGreaterThanOrEqual(2);
    expect(await store.getMergeRequestLifecycle(123, 45)).toEqual(existing);

    prisma.injectedTransactionErrors.push(serializationConflict());
    const preserved = await store.upsertMergeRequestLifecycle({
      ...input,
      generation: 2,
      workspacePath: "/workspace/other",
      headSha: "sha-other",
    });

    expect(countSerializableTransactions(prisma) - insertTransactions).toBeGreaterThanOrEqual(2);
    expect(preserved).toEqual(existing);
    expect(await store.getMergeRequestLifecycle(123, 45)).toEqual(existing);
    expect(await store.listOpenMergeRequestLifecycles()).toEqual([existing]);
  });

  it("retries lifecycle close after a serializable transaction conflict", async () => {
    const prisma = await recordedClient();
    prisma.injectedTransactionErrors.push(serializationConflict());
    const store = new PrismaTaskStore(prisma.client);

    const closed = await store.closeMergeRequestLifecycle(123, 45);

    expect(closed?.status).toBe("CLOSED");
    expect(closed?.activeTaskId).toBeUndefined();
    expect(countSerializableTransactions(prisma)).toBeGreaterThanOrEqual(2);
  });
});
