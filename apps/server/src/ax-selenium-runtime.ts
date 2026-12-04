import type { PrismaClient } from "@prisma/client";
import type { Task } from "@ci-agent/shared";
import { createAxBrowserRetirement } from "./ax-browser-retirement.ts";
import { axBrowserExecutionHash, postgresAxBrowserSessions, type GridCreateReceipt } from "./ax-browser-session-binding.ts";
import { createAxSeleniumBroker } from "./ax-selenium-broker.ts";
import { createAxSeleniumSlotProvider, type AxSeleniumSlotProvision } from "./ax-selenium-slot-provider.ts";

/** Explicit app composition. The caller still owns the authenticated listener,
 * isolated provision and sweep lifecycle. Creating it starts no services. */
export function createAxSeleniumRuntime(input: {
  db: PrismaClient;
  provision: AxSeleniumSlotProvision;
  getTask: (taskId: string) => Promise<Task | null | undefined>;
  timeoutMs?: number;
}) {
  const bindings = postgresAxBrowserSessions(input.db);
  const provider = createAxSeleniumSlotProvider(bindings, input.provision);
  const broker = createAxSeleniumBroker(bindings, provider, { timeoutMs: input.timeoutMs });

  async function resolvePreview(task: Task, expected?: GridCreateReceipt) {
    const current = await bindings.readLiveDisplay(task);
    if (!current || expected &&
        (expected.gridSessionId !== current.receipt.gridSessionId || expected.displayId !== current.receipt.displayId)) return undefined;
    const restored = await provider.restore(current.request, current.receipt.displayId);
    if (!restored?.lease.previewWebSocket || restored.gridSessionId !== current.receipt.gridSessionId) return undefined;
    if (!await bindings.matchesLiveDisplay(task, current.receipt)) return undefined;
    return { ...current.receipt, upstreamUrl: restored.lease.previewWebSocket };
  }

  const retire = createAxBrowserRetirement(input.db, {
    async retire(target, signal) {
      const task = await input.getTask(target.taskId);
      const checkpoint = task?.runnerExecution;
      if (!task || (task.generation ?? 0) !== target.generation || checkpoint?.backend !== "ax" ||
          axBrowserExecutionHash(checkpoint.execution) !== target.executionHash) throw new Error("Browser retirement lost its original execution");
      const request = {
        taskId: target.taskId, generation: target.generation, runOwner: target.runOwner,
        requestId: target.requestId, execution: checkpoint.execution,
      };
      const restored = await provider.restore(request, target.displayId);
      if (restored?.gridSessionId !== target.gridSessionId) throw new Error("Browser retirement lost its original provision");
      signal.throwIfAborted();
      await broker.retireRestored(request, { gridSessionId: target.gridSessionId, displayId: target.displayId }, restored.lease, signal);
      return target;
    },
  });

  return {
    forward: broker.forward,
    async previewStatus(task: Task): Promise<"pending" | "ready" | undefined> {
      const status = await bindings.previewStatus(task);
      return status === "ready" && !await resolvePreview(task) ? "pending" : status;
    },
    resolvePreview,
    retire,
  };
}
