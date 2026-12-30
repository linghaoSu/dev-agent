import { describe, expect, it, vi } from "vitest";

import { createTaskQueue as productionCreateTaskQueue } from "../apps/server/src/task-queue.ts";

type QueueJob = { name: string; data: { taskId: string } };
type QueueHandlers = {
  processTask(taskId: string): Promise<void>;
  processReportRetry(taskId: string, now: Date): Promise<void>;
};
type QueueDependencies = {
  createConnection(redisUrl: string, options: { maxRetriesPerRequest: null }): { disconnect(): void };
  createQueue(
    name: string,
    options: { connection: { disconnect(): void } },
  ): {
    add(name: string, data: { taskId: string }, options: Record<string, unknown>): Promise<void>;
    close(): Promise<void>;
  };
  createWorker(
    name: string,
    processor: (job: QueueJob) => Promise<void>,
    options: { connection: { disconnect(): void }; concurrency?: number },
  ): { close(): Promise<void> };
};
type TaskQueueAdapterUnderTest = {
  enqueue(taskId: string, options?: { delayMs?: number }): Promise<void>;
  enqueueReportRetry(taskId: string, delayMs: number): Promise<void>;
  start(handlers: QueueHandlers): void;
  close(): Promise<void>;
};
const createTaskQueue = productionCreateTaskQueue as unknown as
  (redisUrl: string | undefined, options?: { concurrency?: number }) => TaskQueueAdapterUnderTest;
const queueMockState = vi.hoisted(() => ({
  dependencies: undefined as QueueDependencies | undefined,
}));

vi.mock("ioredis", () => ({
  default: vi.fn(function RedisMock(
    this: unknown,
    redisUrl: string,
    options: { maxRetriesPerRequest: null },
  ) {
    void this;
    if (!queueMockState.dependencies) {
      throw new Error("queue dependencies were not installed");
    }
    return queueMockState.dependencies.createConnection(redisUrl, options);
  }),
}));

vi.mock("../apps/server/node_modules/ioredis", () => ({
  default: vi.fn(function RedisMock(
    this: unknown,
    redisUrl: string,
    options: { maxRetriesPerRequest: null },
  ) {
    void this;
    if (!queueMockState.dependencies) {
      throw new Error("queue dependencies were not installed");
    }
    return queueMockState.dependencies.createConnection(redisUrl, options);
  }),
}));

vi.mock("bullmq", () => ({
  Queue: vi.fn(function QueueMock(
    this: unknown,
    name: string,
    options: { connection: { disconnect(): void } },
  ) {
    void this;
    if (!queueMockState.dependencies) {
      throw new Error("queue dependencies were not installed");
    }
    return queueMockState.dependencies.createQueue(name, options);
  }),
  Worker: vi.fn(function WorkerMock(
    this: unknown,
    name: string,
    processor: (job: QueueJob) => Promise<void>,
    options: { connection: { disconnect(): void }; concurrency?: number },
  ) {
    void this;
    if (!queueMockState.dependencies) {
      throw new Error("queue dependencies were not installed");
    }
    return queueMockState.dependencies.createWorker(name, processor, options);
  }),
}));

vi.mock("../apps/server/node_modules/bullmq", () => ({
  Queue: vi.fn(function QueueMock(
    this: unknown,
    name: string,
    options: { connection: { disconnect(): void } },
  ) {
    void this;
    if (!queueMockState.dependencies) {
      throw new Error("queue dependencies were not installed");
    }
    return queueMockState.dependencies.createQueue(name, options);
  }),
  Worker: vi.fn(function WorkerMock(
    this: unknown,
    name: string,
    processor: (job: QueueJob) => Promise<void>,
    options: { connection: { disconnect(): void } },
  ) {
    void this;
    if (!queueMockState.dependencies) {
      throw new Error("queue dependencies were not installed");
    }
    return queueMockState.dependencies.createWorker(name, processor, options);
  }),
}));

describe("TaskQueueAdapter", () => {
  it("enqueues Redis-backed process jobs with durable metadata", async () => {
    const dependencies = createQueueDependencies();
    const restoreDependencies = installQueueDependencies(dependencies);
    const queue = createTaskQueue("redis://localhost:6379");

    try {
      expect(dependencies.createConnection).toHaveBeenCalledWith("redis://localhost:6379", {
        maxRetriesPerRequest: null,
      });
      expect(dependencies.createQueue).toHaveBeenCalledWith("ci-agent-tasks", {
        connection: dependencies.connection,
      });
      await queue.enqueue("task-normal");

      expect(dependencies.queueAdd).toHaveBeenCalledWith(
        "process-task",
        { taskId: "task-normal" },
        expect.objectContaining({
          attempts: 1,
          delay: 0,
          jobId: "task-normal",
          removeOnComplete: true,
          removeOnFail: 100,
        }),
      );
    } finally {
      await queue.close();
      restoreDependencies();
    }
  });

  it("enqueues Redis-backed delayed process jobs with delay metadata", async () => {
    const dependencies = createQueueDependencies();
    const restoreDependencies = installQueueDependencies(dependencies);
    const queue = createTaskQueue("redis://localhost:6379");

    try {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-06-23T10:00:00.000Z"));
      await queue.enqueue("task-delayed", { delayMs: 30_000 });

      expect(dependencies.queueAdd).toHaveBeenCalledWith(
        "process-task",
        { taskId: "task-delayed" },
        expect.objectContaining({
          attempts: 1,
          delay: 30_000,
          jobId: "task-delayed:delay:1782208830000",
          removeOnComplete: true,
          removeOnFail: 100,
        }),
      );
    } finally {
      vi.useRealTimers();
      await queue.close();
      restoreDependencies();
    }
  });

  it("coalesces expired publication reads separately from the retained failed process job", async () => {
    const dependencies = createQueueDependencies();
    const restoreDependencies = installQueueDependencies(dependencies);
    const queue = productionCreateTaskQueue("redis://localhost:6379");
    try {
      await queue.enqueue("task-push");
      for (let index = 0; index < 2; index++) {
        await queue.enqueue("task-push", { recoverPublication: true });
        expect(dependencies.queueAdd).toHaveBeenNthCalledWith(index + 2, "process-task", { taskId: "task-push" },
          expect.objectContaining({ jobId: "publication-task-push", removeOnFail: true, removeOnComplete: true }));
      }
    } finally {
      await queue.close();
      restoreDependencies();
    }
  });

  it("enqueues Redis-backed report retry jobs with delay metadata and non-colliding ids", async () => {
    const dependencies = createQueueDependencies();
    const restoreDependencies = installQueueDependencies(dependencies);
    const queue = createTaskQueue("redis://localhost:6379");

    try {
      expect(dependencies.createConnection).toHaveBeenCalledWith("redis://localhost:6379", {
        maxRetriesPerRequest: null,
      });
      expect(dependencies.createQueue).toHaveBeenCalledWith("ci-agent-tasks", {
        connection: dependencies.connection,
      });
      await queue.enqueueReportRetry("task-report", 60_000);
      await queue.enqueueReportRetry("task-report", 5 * 60_000);
      await queue.enqueueReportRetry("task-other", 60_000);

      expect(dependencies.queueAdd).toHaveBeenNthCalledWith(
        1,
        "report-retry",
        { taskId: "task-report" },
        expect.objectContaining({
          attempts: 3,
          backoff: { type: "fixed", delay: 30_000 },
          delay: 60_000,
          removeOnComplete: true,
        }),
      );
      expect(dependencies.queueAdd).toHaveBeenNthCalledWith(
        2,
        "report-retry",
        { taskId: "task-report" },
        expect.objectContaining({
          attempts: 3,
          backoff: { type: "fixed", delay: 30_000 },
          delay: 5 * 60_000,
          removeOnComplete: true,
        }),
      );
      expect(dependencies.queueAdd).toHaveBeenNthCalledWith(
        3,
        "report-retry",
        { taskId: "task-other" },
        expect.objectContaining({
          attempts: 3,
          backoff: { type: "fixed", delay: 30_000 },
          delay: 60_000,
          removeOnComplete: true,
        }),
      );
      const optionCalls = dependencies.queueAdd.mock.calls.map(
        (call) => call[2] as { jobId?: string } | undefined,
      );
      expect(optionCalls).toHaveLength(3);
      const definedJobIds = optionCalls.flatMap((options) => options?.jobId === undefined ? [] : [options.jobId]);
      for (const jobId of definedJobIds) {
        expect(jobId).not.toBe("task-report");
        expect(jobId).not.toBe("task-other");
      }
      expect(new Set(definedJobIds).size).toBe(definedJobIds.length);
    } finally {
      await queue.close();
      restoreDependencies();
    }
  });

  it("dispatches Redis-backed report retry jobs to the report retry handler", async () => {
    const dependencies = createQueueDependencies();
    const restoreDependencies = installQueueDependencies(dependencies);
    const queue = createTaskQueue("redis://localhost:6379");
    const processTask = vi.fn(async (_taskId: string) => undefined);
    const processReportRetry = vi.fn(async (_taskId: string, _now: Date) => undefined);

    try {
      queue.start({ processTask, processReportRetry });
      expect(dependencies.createWorker).toHaveBeenCalledWith(
        "ci-agent-tasks",
        expect.any(Function),
        { connection: dependencies.connection, concurrency: 1 },
      );
      expect(dependencies.createWorker.mock.calls[0]?.[0]).toBe(dependencies.createQueue.mock.calls[0]?.[0]);
      if (!dependencies.workerProcessor) {
        throw new Error("expected BullMQ worker processor");
      }
      const now = new Date("2026-05-26T00:00:00.000Z");
      vi.useFakeTimers();
      vi.setSystemTime(now);
      try {
        await dependencies.workerProcessor({ name: "process-task", data: { taskId: "task-normal" } });
        await dependencies.workerProcessor({ name: "report-retry", data: { taskId: "task-report" } });
      } finally {
        vi.useRealTimers();
      }

      expect(processTask).toHaveBeenCalledWith("task-normal");
      expect(processReportRetry).toHaveBeenCalledWith("task-report", now);
    } finally {
      await queue.close();
      restoreDependencies();
    }
  });

  it("passes configured concurrency to Redis-backed workers", async () => {
    const dependencies = createQueueDependencies();
    const restoreDependencies = installQueueDependencies(dependencies);
    const queue = createTaskQueue("redis://localhost:6379", { concurrency: 4 });

    try {
      queue.start({
        processTask: async () => undefined,
        processReportRetry: async () => undefined,
      });

      expect(dependencies.createWorker).toHaveBeenCalledWith(
        "ci-agent-tasks",
        expect.any(Function),
        { connection: dependencies.connection, concurrency: 4 },
      );
    } finally {
      await queue.close();
      restoreDependencies();
    }
  });

  it("runs in-memory process jobs up to configured concurrency", async () => {
    const queue = createTaskQueue(undefined, { concurrency: 2 });
    const started: string[] = [];
    const running: string[] = [];
    const releases = new Map<string, () => void>();

    queue.start({
      processTask: async (taskId) => {
        started.push(taskId);
        running.push(taskId);
        await new Promise<void>((resolve) => {
          releases.set(taskId, resolve);
        });
        running.splice(running.indexOf(taskId), 1);
      },
      processReportRetry: async () => undefined,
    });

    await queue.enqueue("task-a");
    await queue.enqueue("task-b");
    await queue.enqueue("task-c");

    expect(started).toEqual(["task-a", "task-b"]);
    expect(running).toEqual(["task-a", "task-b"]);

    releases.get("task-a")?.();
    await Promise.resolve();
    await Promise.resolve();

    expect(started).toEqual(["task-a", "task-b", "task-c"]);
    expect(running).toEqual(["task-b", "task-c"]);

    releases.get("task-b")?.();
    releases.get("task-c")?.();
    await Promise.resolve();
    await Promise.resolve();
    await queue.close();
  });

  it("runs in-memory delayed process jobs only after the delay expires", async () => {
    vi.useFakeTimers();
    const queue = createTaskQueue(undefined);
    const processTask = vi.fn(async (_taskId: string) => undefined);

    try {
      queue.start({
        processTask,
        processReportRetry: async () => undefined,
      });
      await queue.enqueue("task-delayed", { delayMs: 1_000 });

      expect(processTask).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(999);
      expect(processTask).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);

      expect(processTask).toHaveBeenCalledWith("task-delayed");
    } finally {
      vi.useRealTimers();
      await queue.close();
    }
  });

  it.each(["task", "report"])("waits for both in-memory handlers when %s finishes first", async (first) => {
    const queue = createTaskQueue(undefined);
    let releaseTask!: () => void;
    let releaseReport!: () => void;
    let reportStarted!: () => void;
    const taskPending = new Promise<void>((resolve) => { releaseTask = resolve; });
    const reportPending = new Promise<void>((resolve) => { releaseReport = resolve; });
    const reportEntered = new Promise<void>((resolve) => { reportStarted = resolve; });
    const processTask = vi.fn(async () => { await taskPending; });
    let closed = false;
    let closing: Promise<void> | undefined;

    try {
      queue.start({
        processTask,
        processReportRetry: async () => { reportStarted(); await reportPending; },
      });
      await queue.enqueue("task-active");
      await queue.enqueue("task-queued");
      await queue.enqueueReportRetry("report-active", 0);
      await reportEntered;
      closing = queue.close().then(() => { closed = true; });
      await Promise.resolve();
      expect(closed).toBe(false);

      (first === "task" ? releaseTask : releaseReport)();
      await Promise.resolve();
      await Promise.resolve();
      expect(closed).toBe(false);

      (first === "task" ? releaseReport : releaseTask)();
      await closing;
      expect(closed).toBe(true);
      expect(processTask).toHaveBeenCalledTimes(1);
    } finally {
      releaseTask();
      releaseReport();
      await (closing ?? queue.close());
    }
  });

  it("stops a captured in-memory report batch when closing", async () => {
    const queue = createTaskQueue(undefined);
    let release!: () => void;
    let started!: () => void;
    let finished!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const entered = new Promise<void>((resolve) => { started = resolve; });
    const completed = new Promise<void>((resolve) => { finished = resolve; });
    const processReportRetry = vi.fn(async () => { started(); await pending; finished(); });
    let closing: Promise<void> | undefined;

    try {
      queue.start({ processTask: async () => undefined, processReportRetry });
      await queue.enqueueReportRetry("report-active", 0);
      await queue.enqueueReportRetry("report-queued", 0);
      await entered;
      closing = queue.close();
      release();
      await completed;
      await closing;
      await Promise.resolve();
      expect(processReportRetry).toHaveBeenCalledTimes(1);
      expect(processReportRetry).toHaveBeenCalledWith("report-active", expect.any(Date));
    } finally {
      release();
      await (closing ?? queue.close());
    }
  });

  it("rejects new in-memory work and cannot restart after closing", async () => {
    const queue = createTaskQueue(undefined);
    const processTask = vi.fn(async () => undefined);
    const processReportRetry = vi.fn(async () => undefined);
    await queue.close();
    queue.start({ processTask, processReportRetry });

    await expect(queue.enqueue("task-late")).rejects.toThrow("Task queue is closed");
    await expect(queue.enqueueReportRetry("report-late", 0)).rejects.toThrow("Task queue is closed");
    expect(processTask).not.toHaveBeenCalled();
    expect(processReportRetry).not.toHaveBeenCalled();
    await queue.close();
  });

  it("stops Redis admission immediately but lets the draining worker hand off a project slot", async () => {
    const dependencies = createQueueDependencies();
    const restoreDependencies = installQueueDependencies(dependencies);
    const queue = productionCreateTaskQueue("redis://localhost:6379");
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    dependencies.workerClose.mockImplementation(() => pending);
    let closing: Promise<void> | undefined;

    try {
      const handlers = { processTask: async () => undefined, processReportRetry: async () => undefined };
      queue.start(handlers);
      closing = queue.close();
      queue.start(handlers);
      expect(dependencies.workerClose).toHaveBeenCalledTimes(1);
      expect(dependencies.createWorker).toHaveBeenCalledTimes(1);
      expect(dependencies.queueClose).not.toHaveBeenCalled();
      expect(dependencies.connection.disconnect).not.toHaveBeenCalled();
      await expect(queue.enqueue("task-late")).rejects.toThrow("Task queue is closed");
      await expect(queue.enqueue("task-late", { delayMs: 1 })).rejects.toThrow("Task queue is closed");
      await expect(queue.enqueue("task-late", { recoverPending: true })).rejects.toThrow("Task queue is closed");
      await expect(queue.enqueueReportRetry("report-late", 0)).rejects.toThrow("Task queue is closed");
      expect(dependencies.queueAdd).not.toHaveBeenCalled();

      const handoff = { delayMs: 1, projectSlotHandoff: true } as const;
      await queue.enqueue("waiting", handoff);
      expect(dependencies.queueAdd).toHaveBeenCalledWith("process-task", { taskId: "waiting" },
        expect.objectContaining({ delay: 1, jobId: expect.stringMatching(/^waiting:delay:/) }));
      release();
      await closing;
      await expect(queue.enqueue("waiting", handoff)).rejects.toThrow("Task queue is closed");
      expect(dependencies.queueAdd).toHaveBeenCalledOnce();
      await queue.close();
      expect(dependencies.workerClose).toHaveBeenCalledTimes(1);
      expect(dependencies.queueClose).toHaveBeenCalledTimes(1);
      expect(dependencies.connection.disconnect).toHaveBeenCalledTimes(1);
    } finally {
      release();
      await (closing ?? queue.close());
      restoreDependencies();
    }
  });
});

function installQueueDependencies(dependencies: QueueDependencies): () => void {
  queueMockState.dependencies = dependencies;
  return () => {
    queueMockState.dependencies = undefined;
  };
}

function createQueueDependencies(): QueueDependencies & {
  connection: { disconnect(): void };
  queueAdd: ReturnType<typeof vi.fn>;
  queueClose: ReturnType<typeof vi.fn>;
  workerClose: ReturnType<typeof vi.fn>;
  createConnection: ReturnType<typeof vi.fn>;
  createQueue: ReturnType<typeof vi.fn>;
  createWorker: ReturnType<typeof vi.fn>;
  workerProcessor?: (job: QueueJob) => Promise<void>;
} {
  const connection = {
    disconnect: vi.fn(),
  };
  const queueAdd = vi.fn(async () => undefined);
  const queueClose = vi.fn(async () => undefined);
  const workerClose = vi.fn(async () => undefined);
  const dependencies: QueueDependencies & {
    connection: typeof connection;
    queueAdd: ReturnType<typeof vi.fn>;
    queueClose: ReturnType<typeof vi.fn>;
    workerClose: ReturnType<typeof vi.fn>;
    createConnection: ReturnType<typeof vi.fn>;
    createQueue: ReturnType<typeof vi.fn>;
    createWorker: ReturnType<typeof vi.fn>;
    workerProcessor?: (job: QueueJob) => Promise<void>;
  } = {
    connection,
    queueAdd,
    queueClose,
    workerClose,
    createConnection: vi.fn((_redisUrl: string, _options: { maxRetriesPerRequest: null }) => connection),
    createQueue: vi.fn((_name: string, _options: { connection: typeof connection }) => ({
      add: queueAdd,
      close: queueClose,
    })),
    createWorker: vi.fn((
      _name: string,
      processor: (job: QueueJob) => Promise<void>,
      _options: { connection: typeof connection; concurrency?: number },
    ) => {
      dependencies.workerProcessor = processor;
      return {
        close: workerClose,
      };
    }),
  };
  return dependencies;
}
