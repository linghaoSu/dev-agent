import { describe, expect, it } from "vitest";

import { createLanedTaskQueue, type TaskQueueAdapter, type TaskQueueHandlers } from "../apps/server/src/task-queue.ts";

function fakeQueue(name: string, log: string[]): TaskQueueAdapter & { handlers?: TaskQueueHandlers | ((taskId: string) => Promise<void>) } {
  const queue: TaskQueueAdapter & { handlers?: TaskQueueHandlers | ((taskId: string) => Promise<void>) } = {
    enqueue: async (taskId, options) => void log.push(`${name}:${taskId}${options?.delayMs ? `+${options.delayMs}` : ""}`),
    enqueueReportRetry: async (taskId) => void log.push(`${name}:retry:${taskId}`),
    start: (handlers) => {
      queue.handlers = handlers;
    },
    close: async () => void log.push(`${name}:closed`),
  };
  return queue;
}

describe("§18.8.5 the hover lane (createLanedTaskQueue)", () => {
  it("sends hover tasks to their own lane and everything else, report retries included, to the main one", async () => {
    const log: string[] = [];
    const main = fakeQueue("main", log);
    const side = fakeQueue("hover", log);
    const queue = createLanedTaskQueue(main, side, async (taskId) => taskId.startsWith("hover-"));
    await queue.enqueue("review-1");
    await queue.enqueue("hover-1", { delayMs: 500 });
    await queue.enqueueReportRetry("hover-1", 1000);
    expect(log).toEqual(["main:review-1", "hover:hover-1+500", "main:retry:hover-1"]);
  });

  it("runs the same handlers on both lanes, closes both, and falls back to main when the lookup fails", async () => {
    const log: string[] = [];
    const main = fakeQueue("main", log);
    const side = fakeQueue("hover", log);
    const queue = createLanedTaskQueue(main, side, async () => {
      throw new Error("db down");
    });
    const handler = async () => undefined;
    queue.start(handler);
    expect(main.handlers).toBe(handler);
    expect(side.handlers).toBe(handler);
    await queue.enqueue("t1");
    await queue.close();
    expect(log).toEqual(["main:t1", "main:closed", "hover:closed"]);
  });
});
