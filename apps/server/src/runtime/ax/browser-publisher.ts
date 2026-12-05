import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { validateAxTaskRef, type AxClient, type AxTask, type AxTaskRef } from "@ci-agent/runner/src/ax/client.ts";
import { isAxReadFileNotFoundError } from "@ci-agent/runner/src/ax/execution.ts";
import type { AxGuestClient } from "@ci-agent/runner/src/ax/guest.ts";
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
}

type PublisherStore = Pick<TaskStore, "getTask" | "setTaskPayloadKeyIfStatus">;

function publisherName(lease: PlaywrightPreviewLease): string {
  const identity = JSON.stringify([lease.taskId, lease.generation, lease.runOwner]);
  return "ci-agent-browser-" + createHash("sha256").update(identity).digest("hex").slice(0, 40);
}

function publisherBinding(task: Task): BrowserPublisherBinding | undefined {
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
  if (!saved?.ready && !await store.setTaskPayloadKeyIfStatus({ id: task.id, status: "RUNNING",
    runOwner: lease.runOwner, key: bindingKey, value: { ...lease, ref, image, ready: true } satisfies BrowserPublisherBinding })) {
    throw new Error("AX browser publisher lost its claim before recording readiness");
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

export function createBoundAxBrowserPreviewFrames(
  store: Pick<TaskStore, "getTask">, client: Pick<AxClient, "getTask">, guest: Pick<AxGuestClient, "readFile">,
): PlaywrightPreviewFrameSource & { previewUrl(task: Task): string | undefined } {
  function readyBinding(task: Task | undefined) {
    if (!task || savedRunnerRoute(task) !== "ax") return;
    const lease = activePlaywrightPreviewLease(task);
    const binding = publisherBinding(task);
    if (lease && binding?.ready === true && sameRun(lease, binding)) return binding;
  }

  async function currentBinding(lease: Readonly<PlaywrightPreviewLease>) {
    const binding = readyBinding(await store.getTask(lease.taskId));
    if (sameRun(lease, binding)) return binding;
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
