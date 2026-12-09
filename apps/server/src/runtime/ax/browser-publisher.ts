import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { setTimeout as delay } from "node:timers/promises";
import { validateAxTaskRef, type AxClient, type AxTask, type AxTaskRef } from "@ci-agent/runner/src/ax/client.ts";
import { isAxReadFileNotFoundError } from "@ci-agent/runner/src/ax/execution.ts";
import type { AxGuestClient } from "@ci-agent/runner/src/ax/guest.ts";
import type { RunnerPlaywrightPolicy } from "@ci-agent/runner";
import type { Task } from "@ci-agent/shared";
import { activePlaywrightPreviewLease, type PlaywrightPreviewFrameSource, type PlaywrightPreviewLease } from "../../ports/playwright-preview.ts";
import { savedRunnerRoute } from "../../runner-route.ts";
import type { TaskStore } from "../../store.ts";

const bindingKey = "axBrowserPublisher";
export const axBrowserPublisherFramePath = "/workspace/frame.jpg";
const maxFrameBytes = 2 * 1024 * 1024;
const anchor = ["sleep", "infinity"];
const pinnedImage = /@sha256:[a-f0-9]{64}$/;

interface BrowserPublisherBinding extends PlaywrightPreviewLease {
  ref: AxTaskRef;
  image: string;
  ready?: true;
  processId?: string;
  relayProcessId?: string;
  viewerRunOwner?: string;
}

type PublisherStore = Pick<TaskStore, "getTask" | "setTaskPayloadKeyIfStatus">;

function publisherName(lease: PlaywrightPreviewLease): string {
  const identity = JSON.stringify([lease.taskId, lease.generation, lease.runOwner]);
  // AX appends a 14-byte template suffix to this DNS label.
  return "ci-agent-browser-" + createHash("sha256").update(identity).digest("hex").slice(0, 32);
}

function publisherBinding(task: Pick<Task, "id" | "payload">): BrowserPublisherBinding | undefined {
  const value = (task.payload as Partial<Record<typeof bindingKey, BrowserPublisherBinding>> | undefined)?.[bindingKey];
  if (!value || value.taskId !== task.id || !Number.isSafeInteger(value.generation) ||
      typeof value.runOwner !== "string" || !value.runOwner || typeof value.image !== "string" || !pinnedImage.test(value.image) ||
      !value.ref || typeof value.ref.atespace !== "string" || value.ref.name !== publisherName(value)) return;
  return value;
}

function sameRun(lease: PlaywrightPreviewLease, other: PlaywrightPreviewLease | undefined): boolean {
  return other?.taskId === lease.taskId && other.generation === lease.generation && other.runOwner === lease.runOwner;
}

function matchesPublisher(task: AxTask, binding: BrowserPublisherBinding): boolean {
  return task.metadata.atespace === binding.ref.atespace && task.metadata.name === binding.ref.name &&
    task.spec.image === binding.image && task.spec.debug === true &&
    task.spec.command.length === anchor.length && task.spec.command.every((arg, i) => arg === anchor[i]) &&
    !(task.spec.workspaces?.length);
}

/** Save the separate publisher identity before contacting the AX control plane. */
export async function ensureAxBrowserPublisher(input: {
  store: PublisherStore;
  client: Pick<AxClient, "ensureTask" | "resumeTask" | "waitForReady">;
  lease: PlaywrightPreviewLease;
  atespace: string;
  image: string;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<AxTaskRef> {
  const { store, client, lease, atespace, image, timeoutMs, signal } = input;
  if (!pinnedImage.test(image)) throw new Error("AX browser publisher requires an immutable runner image");
  const task = await claimed();
  const ref = { atespace, name: publisherName(lease) };
  validateAxTaskRef(ref);
  const saved = publisherBinding(task);
  if (saved && (!sameRun(lease, saved) || saved.ref.atespace !== atespace || saved.image !== image)) {
    throw new Error("Retire the previous AX browser publisher before starting another");
  }

  if (!saved && !await store.setTaskPayloadKeyIfStatus({ id: task.id, status: "RUNNING", runOwner: lease.runOwner,
    key: bindingKey, value: { ...lease, ref, image } satisfies BrowserPublisherBinding })) {
    throw new Error("AX browser publisher lost its task claim");
  }
  const remote = await client.ensureTask({ apiVersion: "ax.io/v1alpha1", kind: "Task", metadata: ref,
    spec: { image, command: anchor, debug: true } });
  await claimed();
  if (remote.status?.phase === "Suspended") await client.resumeTask(ref, { signal });
  const ready = await client.waitForReady(ref, { timeoutMs, signal });
  await claimed();
  if (!matchesPublisher(ready, { ...lease, ref, image }) || ready.status?.actor !== ref.name) {
    throw new Error("AX browser publisher readiness is unconfirmed");
  }
  return ref;

  async function claimed(): Promise<Task> {
    signal?.throwIfAborted();
    const task = await store.getTask(lease.taskId);
    if (!task || savedRunnerRoute(task) !== "ax" || !sameRun(lease, activePlaywrightPreviewLease(task))) {
      throw new Error("AX browser publisher requires the active task claim");
    }
    return task;
  }
}

/** Start the packaged browser process only in the publisher Actor bound to this run. */
export async function startAxBrowserPublisher(input: {
  store: PublisherStore;
  guest: Pick<AxGuestClient, "startProcess" | "getProcess" | "followProcess" | "writeProcessInput" | "stopProcess">;
  lease: PlaywrightPreviewLease;
  ref: AxTaskRef;
  policy: RunnerPlaywrightPolicy;
  socksProxyUrl?: string;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<{ env: Record<string, string>; close(): Promise<void> }> {
  const { store, guest, lease, ref, policy, socksProxyUrl, timeoutMs, signal } = input;
  const task = await store.getTask(lease.taskId);
  const saved = task && publisherBinding(task);
  if (!task || savedRunnerRoute(task) !== "ax" || !sameRun(lease, activePlaywrightPreviewLease(task)) ||
      !saved || saved.ready || !sameRun(lease, saved) || saved.ref.atespace !== ref.atespace || saved.ref.name !== ref.name) {
    throw new Error("AX browser process requires an unused publisher for the active task claim");
  }
  const addresses = new Map<string, string>();
  if (socksProxyUrl?.startsWith("socks5:")) {
    // Match the deployment's DNS view for allowed browser destinations. Keep
    // the original hostname for HTTP Host headers and the browser's TLS.
    const hosts = new Set(policy.origins.map(origin => new URL(origin).hostname));
    await Promise.all([...hosts].map(async host => {
      const resolved = await lookup(host, { family: 4 }).catch(() => undefined);
      if (resolved) addresses.set(host, resolved.address);
    }));
  }
  const { processId } = await guest.startProcess(ref, {
    command: ["/usr/local/bin/node", "/opt/ci-agent/playwright-task-owner.mjs", JSON.stringify({
      ...policy, taskId: lease.taskId, artifactRoot: "/workspace/browser-artifacts", preview: true,
      ...(socksProxyUrl === undefined ? {} : { readSocksProxy: true }),
    }), "--ax-browser-service"],
    cwd: "/workspace", stdin: true, timeoutMs,
  }, signal);
  try {
    if (socksProxyUrl !== undefined) {
      await guest.writeProcessInput(ref, processId, JSON.stringify({
        url: socksProxyUrl, addresses: Object.fromEntries(addresses),
      }) + "\n", { signal });
    }
    const env = await readPublisherCommandEnvironment(guest, ref, processId, lease.taskId, signal);
    if (!await store.setTaskPayloadKeyIfStatus({ id: task.id, status: "RUNNING", runOwner: lease.runOwner,
      key: bindingKey, value: { ...saved, ready: true, processId } satisfies BrowserPublisherBinding })) {
      throw new Error("AX browser publisher lost its claim before recording readiness");
    }
    return {
      env,
      close: () => finishAxBrowserPublisherProcess(guest, ref, processId),
    };
  } catch (error) {
    await guest.stopProcess(ref, processId, 35_000).catch(() => undefined);
    throw error;
  }
}

export async function finishAxBrowserPublisherProcess(
  guest: Pick<AxGuestClient, "getProcess" | "followProcess" | "writeProcessInput">, ref: AxTaskRef, processId: string,
): Promise<void> {
  if ((await closeAxBrowserProcess(guest, ref, processId)).exitCode !== 0) {
    throw new Error("AX browser publisher did not finish recording cleanup");
  }
}

export async function closeAxBrowserProcess(
  guest: Pick<AxGuestClient, "getProcess" | "followProcess" | "writeProcessInput">, ref: AxTaskRef, processId: string,
) {
  let process = await guest.getProcess(ref, processId);
  if (process.state !== "PROCESS_STATE_EXITED") {
    try {
      await guest.writeProcessInput(ref, processId, "", { close: true });
    } catch (error) {
      process = await guest.getProcess(ref, processId);
      if (process.state !== "PROCESS_STATE_EXITED") throw error;
    }
    if (process.state !== "PROCESS_STATE_EXITED") {
      ({ process } = await guest.followProcess(ref, processId, { timeoutMs: 35_000 }));
    }
  }
  if (process.processId !== processId || process.state !== "PROCESS_STATE_EXITED") {
    throw new Error("AX browser process did not confirm shutdown");
  }
  return process;
}

export function recoverableAxBrowserPublisher(task: Task) {
  const binding = publisherBinding(task);
  if (savedRunnerRoute(task) === "ax" && binding?.ready && typeof binding.processId === "string" &&
      binding.generation === (task.generation ?? 1)) {
    return { lease: { taskId: task.id, generation: binding.generation, runOwner: binding.runOwner },
      ref: binding.ref, processId: binding.processId, relayProcessId: binding.relayProcessId };
  }
}

export async function recordAxBrowserRelay(store: PublisherStore, lease: PlaywrightPreviewLease, processId: string): Promise<void> {
  const task = await store.getTask(lease.taskId);
  const binding = task && publisherBinding(task);
  if (!binding?.ready || !sameRun(lease, binding) ||
      !await store.setTaskPayloadKeyIfStatus({ id: lease.taskId, status: "RUNNING", runOwner: lease.runOwner,
        key: bindingKey, value: { ...binding, relayProcessId: processId } satisfies BrowserPublisherBinding })) {
    throw new Error("AX browser relay lost its task claim");
  }
}

export async function exposeResumedAxBrowserPublisher(
  store: PublisherStore, lease: PlaywrightPreviewLease, runOwner: string,
): Promise<void> {
  const task = await store.getTask(lease.taskId);
  const binding = task && publisherBinding(task);
  if (!binding?.ready || !sameRun(lease, binding) ||
      !await store.setTaskPayloadKeyIfStatus({ id: lease.taskId, status: "RUNNING", runOwner,
        key: bindingKey, value: { ...binding, viewerRunOwner: runOwner } satisfies BrowserPublisherBinding })) {
    throw new Error("AX browser publisher lost its recovered preview claim");
  }
}

export async function resumeAxBrowserPublisher(
  guest: Pick<AxGuestClient, "followProcess" | "getProcess" | "writeProcessInput">,
  publisher: NonNullable<ReturnType<typeof recoverableAxBrowserPublisher>>, signal?: AbortSignal,
) {
  const env = await readPublisherCommandEnvironment(guest, publisher.ref, publisher.processId, publisher.lease.taskId, signal);
  return { env, close: () => finishAxBrowserPublisherProcess(guest, publisher.ref, publisher.processId) };
}

async function readPublisherCommandEnvironment(
  guest: Pick<AxGuestClient, "followProcess">, ref: AxTaskRef, processId: string, taskId: string, signal?: AbortSignal,
): Promise<Record<string, string>> {
  const receipt = new AbortController();
  const ready = Symbol("AX browser publisher ready");
  const observe = signal ? AbortSignal.any([signal, receipt.signal]) : receipt.signal;
  let line = "";
  try {
    await guest.followProcess(ref, processId, { timeoutMs: 30_000, signal: observe,
      onOutput(stream, bytes) {
        if (stream !== "stdout") return;
        line += bytes.toString("utf8");
        if (line.length > 1024) throw new Error("AX browser publisher readiness receipt is too large");
        if (line.includes("\n")) receipt.abort(ready);
      },
    });
    throw new Error("AX browser publisher exited before readiness");
  } catch (error) {
    if (error !== ready) throw error;
  }
  let env: unknown;
  try {
    env = JSON.parse(line.split("\n", 1)[0]!);
  } catch {
    throw new Error("Malformed AX browser publisher readiness receipt");
  }
  if (typeof env !== "object" || env === null ||
      !("CI_AGENT_PLAYWRIGHT_TASK" in env) || env.CI_AGENT_PLAYWRIGHT_TASK !== taskId ||
      !("CI_AGENT_PLAYWRIGHT_SOCKET" in env) || typeof env.CI_AGENT_PLAYWRIGHT_SOCKET !== "string" ||
      !/^\/tmp\/ci-playwright-[A-Za-z0-9]+\/browser\.sock$/.test(env.CI_AGENT_PLAYWRIGHT_SOCKET) ||
      !("CI_AGENT_PLAYWRIGHT_TOKEN" in env) || typeof env.CI_AGENT_PLAYWRIGHT_TOKEN !== "string" ||
      !/^[a-f0-9]{64}$/.test(env.CI_AGENT_PLAYWRIGHT_TOKEN)) {
    throw new Error("Invalid AX browser publisher readiness receipt");
  }
  return { CI_AGENT_PLAYWRIGHT_TASK: taskId, CI_AGENT_PLAYWRIGHT_SOCKET: env.CI_AGENT_PLAYWRIGHT_SOCKET,
    CI_AGENT_PLAYWRIGHT_TOKEN: env.CI_AGENT_PLAYWRIGHT_TOKEN };
}

/** Terminal cleanup can retire the saved Actor even after the task releases its claim. */
export async function retireAxBrowserPublisher(
  store: Pick<TaskStore, "getTask">, client: Pick<AxClient, "deleteTask" | "getTask">, taskId: string,
): Promise<void> {
  const task = await store.getTask(taskId);
  if (!task || task.status === "RUNNING" || task.status === "PENDING") return;
  const binding = publisherBinding(task);
  if (!binding) return;
  const signal = AbortSignal.timeout(30_000);
  const publisher = await client.getTask(binding.ref, signal);
  if (!publisher) return;
  if (!matchesPublisher(publisher, binding)) throw new Error("AX browser publisher identity changed before retirement");
  await client.deleteTask(binding.ref, signal);
  while (await client.getTask(binding.ref, signal)) await delay(250, undefined, { signal });
}

function readyBinding(task: Task | undefined) {
  if (!task || savedRunnerRoute(task) !== "ax") return;
  const lease = activePlaywrightPreviewLease(task);
  const binding = publisherBinding(task);
  if (lease && binding?.ready === true && lease.generation === binding.generation &&
      (lease.runOwner === binding.runOwner || lease.runOwner === binding.viewerRunOwner)) return binding;
}

export function axBrowserPublisherRef(task: Task): AxTaskRef | undefined {
  return readyBinding(task)?.ref;
}

export function axBrowserPublisherRefForRun(
  task: Pick<Task, "id" | "payload">, lease: PlaywrightPreviewLease,
): AxTaskRef | undefined {
  const binding = publisherBinding(task);
  if (binding?.ready === true && sameRun(lease, binding)) return binding.ref;
}

export function createBoundAxBrowserPreviewFrames(
  store: Pick<TaskStore, "getTask">, client: Pick<AxClient, "getTask">, guest: Pick<AxGuestClient, "readFile">,
): PlaywrightPreviewFrameSource & { previewUrl(task: Task): string | undefined } {
  async function currentBinding(lease: Readonly<PlaywrightPreviewLease>) {
    const task = await store.getTask(lease.taskId);
    if (sameRun(lease, activePlaywrightPreviewLease(task))) return readyBinding(task);
  }

  return {
    previewUrl(task) {
      if (readyBinding(task)) return `/web/tasks/${encodeURIComponent(task.id)}/playwright-preview`;
    },
    async latestFrame(lease, signal) {
      const binding = await currentBinding(lease);
      if (!binding) return;
      const publisher = await client.getTask(binding.ref, signal);
      if (!publisher || !matchesPublisher(publisher, binding) || publisher.status?.phase !== "Running" ||
          publisher.status.actor !== binding.ref.name) return;
      const chunks: Buffer[] = [];
      let size = 0;
      try {
        for await (const chunk of guest.readFile(binding.ref, axBrowserPublisherFramePath, signal)) {
          size += chunk.length;
          if (size > maxFrameBytes) return;
          chunks.push(chunk);
        }
      } catch (error) {
        if (isAxReadFileNotFoundError(error)) return;
        throw error;
      }
      const current = size ? await currentBinding(lease) : undefined;
      if (current?.ref.name === binding.ref.name && current.ref.atespace === binding.ref.atespace && current.image === binding.image) {
        return { ...lease, jpeg: Buffer.concat(chunks, size) };
      }
    },
  };
}
