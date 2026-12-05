import type { AxTaskRef } from "@ci-agent/runner/src/ax/client.ts";
import type { PlaywrightTaskBrowserPolicy } from "@ci-agent/runner/src/docker-runner.ts";
import type { AppConfig } from "../../config.ts";
import { activePlaywrightPreviewLease } from "../../ports/playwright-preview.ts";
import type { TaskStore } from "../../store.ts";
import type { WorkerAxRuntime } from "../../worker.ts";
import { startAxBrowserCommandRelay } from "./browser-command-relay.ts";
import { ensureAxBrowserPublisher, finishAxBrowserPublisherProcess, recoverableAxBrowserPublisher, startAxBrowserPublisher } from "./browser-publisher.ts";
import { importAxBrowserPublisherArtifacts } from "./browser-publisher-artifacts.ts";

export async function startWorkerAxBrowser(input: {
  store: TaskStore;
  ax: WorkerAxRuntime;
  config: AppConfig;
  taskId: string;
  runOwner: string;
  agent: AxTaskRef;
  policy: PlaywrightTaskBrowserPolicy;
  signal?: AbortSignal;
}): Promise<{ env: Record<string, string>; complete(publish: boolean): Promise<void> }> {
  const { store, ax, config, taskId, runOwner, agent, policy, signal } = input;
  const lease = activePlaywrightPreviewLease(await store.getTask(taskId));
  if (!lease || lease.runOwner !== runOwner) throw new Error("The AX browser requires a live task claim");
  const publisher = await ensureAxBrowserPublisher({
    store, lease, client: ax.client, atespace: ax.atespace, image: ax.image, timeoutMs: ax.timeoutMs, signal,
  });
  const browser = await startAxBrowserPublisher({
    store, guest: ax.guest, lease, ref: publisher, policy, timeoutMs: ax.timeoutMs, signal,
  });
  try {
    const relay = await startAxBrowserCommandRelay({
      store, guest: ax.guest, lease, agent, publisher, publisherEnv: browser.env, timeoutMs: ax.timeoutMs, signal,
    });
    return {
      env: relay.env,
      async complete(publish) {
        const [relayExit, publisherExit] = await Promise.allSettled([relay.close(), browser.close()]);
        if (publisherExit.status === "rejected") throw publisherExit.reason;
        const cancelled = (await store.getTask(taskId))?.status === "CANCELLED";
        if (publish || cancelled) {
          await importAxBrowserPublisherArtifacts({ store, db: ax.db, guest: ax.guest, config, lease, publisher });
        }
        if (!cancelled && relayExit.status === "rejected") throw relayExit.reason;
      },
    };
  } catch (error) {
    await browser.close().catch(() => undefined);
    throw error;
  }
}

/** Finish the already-started publisher after the new worker settles the recorded agent execution. */
export async function recoverWorkerAxBrowser(input: {
  store: TaskStore;
  ax: Pick<WorkerAxRuntime, "guest" | "db">;
  config: AppConfig;
  taskId: string;
  runOwner: string;
}): Promise<void> {
  const { store, ax, config, taskId, runOwner } = input;
  const task = await store.getTask(taskId);
  if (!task) return;
  const publisher = recoverableAxBrowserPublisher(task);
  if (!publisher || activePlaywrightPreviewLease(task)?.runOwner !== runOwner) return;
  await finishAxBrowserPublisherProcess(ax.guest, publisher.ref, publisher.processId);
  await importAxBrowserPublisherArtifacts({ store, db: ax.db, guest: ax.guest, config,
    lease: publisher.lease, publisher: publisher.ref, completionOwner: runOwner });
}
