import type { AxTaskRef } from "@ci-agent/runner/src/ax/client.ts";
import type { RunnerPlaywrightPolicy } from "@ci-agent/runner";
import type { AppConfig } from "../../config.ts";
import { activePlaywrightPreviewLease, type PlaywrightPreviewLease } from "../../ports/playwright-preview.ts";
import type { TaskStore } from "../../store.ts";
import type { WorkerAxRuntime } from "./worker-runtime.ts";
import { taskAxSandboxRef } from "./task/sandbox.ts";
import { startAxBrowserCommandRelay } from "./browser-command-relay.ts";
import { closeAxBrowserProcess, ensureAxBrowserPublisher, exposeResumedAxBrowserPublisher, finishAxBrowserPublisherProcess, recordAxBrowserRelay,
  recoverableAxBrowserPublisher, resumeAxBrowserPublisher, startAxBrowserPublisher } from "./browser-publisher.ts";
import { importAxBrowserPublisherArtifacts } from "./browser-publisher-artifacts.ts";
import { readAxSocksProxyUrl } from "./credentials/ax-credential-files.ts";

interface WorkerBrowserInput {
  store: TaskStore;
  ax: Pick<WorkerAxRuntime, "guest" | "db" | "timeoutMs">;
  config: AppConfig;
  taskId: string;
  runOwner: string;
  agent: AxTaskRef;
  signal?: AbortSignal;
}

export async function startWorkerAxBrowser(input: WorkerBrowserInput & {
  ax: WorkerAxRuntime;
  policy: RunnerPlaywrightPolicy;
}) {
  const { store, ax, config, taskId, runOwner, agent, policy, signal } = input;
  const lease = activePlaywrightPreviewLease(await store.getTask(taskId));
  if (!lease || lease.runOwner !== runOwner) throw new Error("The AX browser requires a live task claim");
  const socksProxyUrl = await readAxSocksProxyUrl(config);
  const publisher = await ensureAxBrowserPublisher({
    store, lease, client: ax.client, atespace: ax.atespace, image: ax.image, timeoutMs: ax.timeoutMs, signal,
  });
  const browser = await startAxBrowserPublisher({
    store, guest: ax.guest, lease, ref: publisher, policy, socksProxyUrl, timeoutMs: ax.timeoutMs, signal,
  });
  try {
    const relay = await startAxBrowserCommandRelay({
      store, guest: ax.guest, lease, agent, publisher, publisherEnv: browser.env, timeoutMs: ax.timeoutMs, signal,
    });
    try {
      await recordAxBrowserRelay(store, lease, relay.processId);
    } catch (error) {
      await relay.close().catch(() => undefined);
      throw error;
    }
    return activeWorkerBrowser(input, lease, publisher, relay, browser);
  } catch (error) {
    await browser.close().catch(() => undefined);
    throw error;
  }
}

export async function resumeWorkerAxBrowser(input: WorkerBrowserInput) {
  const { store, ax, taskId, runOwner, agent, signal } = input;
  const task = await store.getTask(taskId);
  const publisher = task && recoverableAxBrowserPublisher(task);
  if (!publisher?.relayProcessId || activePlaywrightPreviewLease(task)?.runOwner !== runOwner) return;
  const [publisherProcess, relayProcess] = await Promise.all([
    ax.guest.getProcess(publisher.ref, publisher.processId, signal),
    ax.guest.getProcess(agent, publisher.relayProcessId, signal),
  ]);
  if (publisherProcess.state === "PROCESS_STATE_EXITED" || relayProcess.state === "PROCESS_STATE_EXITED") return;
  const browser = await resumeAxBrowserPublisher(ax.guest, publisher, signal);
  const relay = await startAxBrowserCommandRelay({
    store, guest: ax.guest, lease: publisher.lease, agent, publisher: publisher.ref, publisherEnv: browser.env,
    timeoutMs: ax.timeoutMs, signal, recovery: { processId: publisher.relayProcessId, runOwner },
  });
  try {
    await exposeResumedAxBrowserPublisher(store, publisher.lease, runOwner);
  } catch (error) {
    relay.detach();
    throw error;
  }
  return activeWorkerBrowser(input, publisher.lease, publisher.ref, relay, browser);
}

function activeWorkerBrowser(input: WorkerBrowserInput, lease: PlaywrightPreviewLease, publisher: AxTaskRef,
  relay: Awaited<ReturnType<typeof startAxBrowserCommandRelay>>, browser: { close(): Promise<void> },
) {
  const { store, ax, config, taskId, runOwner } = input;
  return {
    env: relay.env,
    async complete(publish: boolean) {
      const task = await store.getTask(taskId);
      if (!publish && task?.status === "RUNNING" && task.runnerExecution) {
        relay.detach();
        return;
      }
      const [relayExit, publisherExit] = await Promise.allSettled([relay.close(), browser.close()]);
      if (publisherExit.status === "rejected") throw publisherExit.reason;
      const cancelled = (await store.getTask(taskId))?.status === "CANCELLED";
      if (publish || cancelled) {
        await importAxBrowserPublisherArtifacts({ store, db: ax.db, guest: ax.guest, config, lease, publisher, completionOwner: runOwner });
      }
      if (!cancelled && relayExit.status === "rejected") throw relayExit.reason;
    },
  };
}

/** Finish the already-started publisher after the new worker settles the recorded agent execution. */
export async function recoverWorkerAxBrowser(input: Omit<WorkerBrowserInput, "agent" | "signal" | "ax"> & {
  ax: Pick<WorkerAxRuntime, "guest" | "db">;
}): Promise<void> {
  const { store, ax, config, taskId, runOwner } = input;
  const task = await store.getTask(taskId);
  if (!task) return;
  const publisher = recoverableAxBrowserPublisher(task);
  if (!publisher || activePlaywrightPreviewLease(task)?.runOwner !== runOwner) return;
  await Promise.all([
    finishAxBrowserPublisherProcess(ax.guest, publisher.ref, publisher.processId),
    publisher.relayProcessId && closeAxBrowserProcess(ax.guest, taskAxSandboxRef(task), publisher.relayProcessId),
  ]);
  await importAxBrowserPublisherArtifacts({ store, db: ax.db, guest: ax.guest, config,
    lease: publisher.lease, publisher: publisher.ref, completionOwner: runOwner });
}
