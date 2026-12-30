import { Queue, Worker as BullWorker, type JobsOptions } from "bullmq";
import IORedis from "ioredis";

export interface TaskQueueAdapter {
  enqueue(taskId: string, options?: ProcessQueueOptions): Promise<void>;
  enqueueReportRetry(taskId: string, delayMs: number, options?: ReportRetryQueueOptions): Promise<void>;
  start(handlers: TaskQueueHandlers | ((taskId: string) => Promise<void>)): void;
  close(): Promise<void>;
}

interface ProcessQueueOptions {
  delayMs?: number;
  /** Wake a persisted capacity waiter when the active worker releases its slot. */
  projectSlotHandoff?: true;
  recoverPending?: true;
  /** An expired claim with a persisted publication may only reconcile the original push. */
  recoverPublication?: true;
}

interface ReportRetryQueueOptions {
  /** Coalesce due jobs submitted by repeated database recovery sweeps. */
  recover?: true;
}

export interface TaskQueueHandlers {
  processTask(taskId: string): Promise<void>;
  processReportRetry(taskId: string, now: Date): Promise<void>;
}

export interface TaskQueueOptions {
  concurrency?: number;
  /** The BullMQ queue's name; default `ci-agent-tasks`. */
  name?: string;
}

export function createTaskQueue(redisUrl: string | undefined, options: TaskQueueOptions = {}): TaskQueueAdapter {
  const concurrency = normalizeConcurrency(options.concurrency);
  if (redisUrl) {
    return new BullMqTaskQueue(redisUrl, concurrency, options.name ?? "ci-agent-tasks");
  }
  return new InMemoryTaskQueue(concurrency);
}

/**
 * §18.8.5: two lanes behind one adapter. `processTask` jobs of tasks
 * `isSideLane` picks (hover types) go to `side`, with its own concurrency;
 * everything else, report retries included, to `main`. Both lanes run the
 * same handlers. A lookup that fails sends the job to `main`, where the
 * worker still runs it.
 */
export function createLanedTaskQueue(
  main: TaskQueueAdapter,
  side: TaskQueueAdapter,
  isSideLane: (taskId: string) => Promise<boolean>,
): TaskQueueAdapter {
  return {
    async enqueue(taskId, options) {
      const lane = (await isSideLane(taskId).catch(() => false)) ? side : main;
      await lane.enqueue(taskId, options);
    },
    enqueueReportRetry: (...args) => main.enqueueReportRetry(...args),
    start(handlers) {
      main.start(handlers);
      side.start(handlers);
    },
    async close() {
      await Promise.all([main.close(), side.close()]);
    },
  };
}

class InMemoryTaskQueue implements TaskQueueAdapter {
  private readonly queued = new Set<string>();
  private readonly pending: string[] = [];
  private readonly pendingProcess: Array<{ taskId: string; dueAt: number }> = [];
  private readonly pendingReportRetries: Array<{ taskId: string; dueAt: number }> = [];
  private handlers: TaskQueueHandlers | undefined;
  private processingCount = 0;
  private processingReportRetries = false;
  private closed = false;
  private closePromise: Promise<void> | undefined;
  private resolveClose: (() => void) | undefined;
  private processTimer: ReturnType<typeof setTimeout> | undefined;
  private reportRetryTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly concurrency: number) {}

  async enqueue(taskId: string, options: ProcessQueueOptions = {}): Promise<void> {
    if (this.closed) {
      throw new Error("Task queue is closed");
    }
    const delayMs = Math.max(0, options.delayMs ?? 0);
    if (this.queued.has(taskId)) {
      if (delayMs > 0) {
        const existing = this.pendingProcess.find((job) => job.taskId === taskId);
        if (existing) {
          existing.dueAt = Date.now() + delayMs;
          this.scheduleProcessDrain();
        }
      }
      return;
    }
    this.queued.add(taskId);
    if (delayMs > 0) {
      this.pendingProcess.push({ taskId, dueAt: Date.now() + delayMs });
      this.scheduleProcessDrain();
      return;
    }
    this.pending.push(taskId);
    void this.drain();
  }

  async enqueueReportRetry(taskId: string, delayMs: number, options?: ReportRetryQueueOptions): Promise<void> {
    if (this.closed) {
      throw new Error("Task queue is closed");
    }
    const dueAt = Date.now() + Math.max(0, delayMs);
    if (options?.recover && this.pendingReportRetries.some(job => job.taskId === taskId && job.dueAt <= dueAt)) return;
    this.pendingReportRetries.push({ taskId, dueAt });
    this.scheduleReportRetryDrain();
  }

  start(handlers: TaskQueueHandlers | ((taskId: string) => Promise<void>)): void {
    if (this.closed) {
      return;
    }
    this.handlers = normalizeHandlers(handlers);
    void this.drain();
    this.scheduleReportRetryDrain();
  }

  close(): Promise<void> {
    if (this.closePromise) {
      return this.closePromise;
    }
    this.closed = true;
    this.pending.splice(0);
    this.pendingProcess.splice(0);
    this.pendingReportRetries.splice(0);
    this.queued.clear();
    if (this.processTimer) {
      clearTimeout(this.processTimer);
      this.processTimer = undefined;
    }
    if (this.reportRetryTimer) {
      clearTimeout(this.reportRetryTimer);
      this.reportRetryTimer = undefined;
    }
    this.closePromise = this.processingCount > 0 || this.processingReportRetries
      ? new Promise<void>((resolve) => { this.resolveClose = resolve; })
      : Promise.resolve();
    return this.closePromise;
  }

  private drain(): void {
    if (this.closed || !this.handlers) {
      return;
    }
    while (this.processingCount < this.concurrency && this.pending.length > 0) {
      const taskId = this.pending.shift();
      if (!taskId) {
        continue;
      }
      this.queued.delete(taskId);
      this.processingCount += 1;
      void this.processTask(taskId);
    }
  }

  private scheduleProcessDrain(): void {
    if (this.processTimer) {
      clearTimeout(this.processTimer);
      this.processTimer = undefined;
    }
    if (this.pendingProcess.length === 0) {
      return;
    }
    const nextDueAt = Math.min(...this.pendingProcess.map((job) => job.dueAt));
    const delayMs = Math.max(0, nextDueAt - Date.now());
    this.processTimer = setTimeout(() => {
      this.processTimer = undefined;
      const nowMs = Date.now();
      const dueJobs = this.pendingProcess.filter((job) => job.dueAt <= nowMs);
      for (const job of dueJobs) {
        const index = this.pendingProcess.indexOf(job);
        if (index >= 0) {
          this.pendingProcess.splice(index, 1);
        }
        this.pending.push(job.taskId);
      }
      void this.drain();
      this.scheduleProcessDrain();
    }, delayMs);
  }

  private async processTask(taskId: string): Promise<void> {
    try {
      await this.handlers?.processTask(taskId);
    } finally {
      this.processingCount -= 1;
      if (this.closed && this.processingCount === 0 && !this.processingReportRetries) {
        this.resolveClose?.();
      }
      this.drain();
    }
  }

  private scheduleReportRetryDrain(): void {
    if (this.reportRetryTimer) {
      clearTimeout(this.reportRetryTimer);
      this.reportRetryTimer = undefined;
    }
    if (this.closed || !this.handlers || this.pendingReportRetries.length === 0) {
      return;
    }
    const nextDueAt = Math.min(...this.pendingReportRetries.map((job) => job.dueAt));
    const delayMs = Math.max(0, nextDueAt - Date.now());
    this.reportRetryTimer = setTimeout(() => {
      this.reportRetryTimer = undefined;
      void this.drainReportRetries();
    }, delayMs);
  }

  private async drainReportRetries(): Promise<void> {
    if (this.closed || this.processingReportRetries || !this.handlers) {
      return;
    }
    this.processingReportRetries = true;
    try {
      while (true) {
        const nowMs = Date.now();
        const dueJobs = this.pendingReportRetries.filter((job) => job.dueAt <= nowMs);
        if (dueJobs.length === 0) {
          break;
        }
        for (const job of dueJobs) {
          if (this.closed) {
            return;
          }
          const index = this.pendingReportRetries.indexOf(job);
          if (index >= 0) {
            this.pendingReportRetries.splice(index, 1);
          }
          await this.handlers.processReportRetry(job.taskId, new Date());
        }
      }
    } finally {
      this.processingReportRetries = false;
      if (this.closed && this.processingCount === 0) {
        this.resolveClose?.();
      }
      this.scheduleReportRetryDrain();
    }
  }
}

class BullMqTaskQueue implements TaskQueueAdapter {
  private readonly connection: IORedis;
  private readonly queue: Queue;
  private worker: BullWorker | undefined;
  private closed = false;
  private closePromise: Promise<void> | undefined;

  constructor(redisUrl: string, private readonly concurrency: number, private readonly name: string) {
    this.connection = new IORedis(redisUrl, {
      maxRetriesPerRequest: null,
    });
    this.queue = new Queue(name, { connection: this.connection });
  }

  async enqueue(taskId: string, options: ProcessQueueOptions = {}): Promise<void> {
    if (this.closed && !(options.projectSlotHandoff && this.worker)) {
      throw new Error("Task queue is closed");
    }
    const delayMs = Math.max(0, options.delayMs ?? 0);
    const jobOptions: JobsOptions = {
      // A failed process job retains its original ID for diagnostics. Coalesce recovery
      // under its own ID and let the next database sweep retry a transient read failure.
      jobId: options.recoverPublication ? `publication-${taskId}` : delayMs > 0 ? `${taskId}:delay:${Date.now() + delayMs}` : taskId,
      removeOnComplete: true,
      removeOnFail: options.recoverPublication ? true : 100,
      attempts: 1,
      delay: delayMs,
    };
    const job = await this.queue.add("process-task", { taskId }, jobOptions);
    // A failed first task read leaves the original ID in BullMQ's failed set.
    // Adding that ID again only returns it. Retry in place without duplicating waiting jobs.
    if (options.recoverPending && await job.isFailed()) {
      try {
        await job.retry("failed");
      } catch (error) {
        // A concurrent sweep may already have moved this job back to waiting.
        if (await job.isFailed()) throw error;
      }
    }
  }

  async enqueueReportRetry(taskId: string, delayMs: number, retry?: ReportRetryQueueOptions): Promise<void> {
    if (this.closed) {
      throw new Error("Task queue is closed");
    }
    const options: JobsOptions = {
      ...(retry?.recover ? { jobId: `retained-report-${taskId}` } : {}),
      removeOnComplete: true,
      removeOnFail: retry?.recover ? true : 100,
      attempts: 3,
      backoff: { type: "fixed", delay: 30_000 },
      delay: Math.max(0, delayMs),
    };
    await this.queue.add("report-retry", { taskId }, options);
  }

  start(handlers: TaskQueueHandlers | ((taskId: string) => Promise<void>)): void {
    if (this.closed) {
      return;
    }
    const queueHandlers = normalizeHandlers(handlers);
    this.worker = new BullWorker(
      this.name,
      async (job) => {
        const taskId = String(job.data.taskId);
        if (job.name === "report-retry") {
          await queueHandlers.processReportRetry(taskId, new Date());
          return;
        }
        await queueHandlers.processTask(taskId);
      },
      { connection: this.connection, concurrency: this.concurrency },
    );
  }

  close(): Promise<void> {
    this.closed = true;
    this.closePromise ??= (async () => {
      // Active jobs can still hand off a slot to another consumer until they settle.
      try {
        await this.worker?.close();
      } finally {
        this.worker = undefined;
      }
      await this.queue.close();
      this.connection.disconnect();
    })();
    return this.closePromise;
  }
}

function normalizeConcurrency(value: number | undefined): number {
  return value !== undefined && Number.isInteger(value) && value > 0 ? value : 1;
}

function normalizeHandlers(handlers: TaskQueueHandlers | ((taskId: string) => Promise<void>)): TaskQueueHandlers {
  if (typeof handlers === "function") {
    return {
      processTask: handlers,
      processReportRetry: async () => undefined,
    };
  }
  return handlers;
}
