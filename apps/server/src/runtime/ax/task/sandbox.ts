import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { AxTaskIncarnationChangedError, isAxTaskIncarnation, isNonZeroAxUuid, readAxTaskIncarnation, validateAxTaskRef, validateAxWorkerOptIn,
  type AxClient, type AxTask, type AxTaskIncarnation, type AxTaskRef } from "@ci-agent/runner/src/ax/client.ts";
import type { Task } from "@ci-agent/shared";
import type { TaskQueueStore } from "../../../store.ts";
import { TaskExecutionPendingError } from "../../task-execution-pending.ts";
import { AxWorkerCapacityWaitError, axRefusal, readAxWorkerCapacityWait } from "./refusal.ts";

type PinnedTemplate = { name: string; uid: string };
type SandboxBinding = { version: 1; backend: "ax"; name: string; atespace: string; image: string; workerOptIn?: string; command?: string[];
  resources?: AxTask["spec"]["resources"]; pinnedTemplate?: PinnedTemplate; pinnedActorUid?: string; incarnation?: AxTaskIncarnation };
const sandboxName = (taskId: string) => `ci-agent-${createHash("sha256").update(taskId).digest("hex").slice(0, 40)}`;

/** Read the saved launch, never derive a replacement route for an existing execution. */
export function taskAxSandboxRef(task: Pick<Task, "id" | "payload">): AxTaskRef {
  const binding = readBinding(task);
  if (!binding) throw new Error("AX Task has no saved sandbox launch");
  return { name: binding.name, atespace: binding.atespace };
}

export function taskAxSandboxIncarnation(task: Pick<Task, "id" | "payload">): AxTaskIncarnation | undefined {
  return readBinding(task)?.incarnation;
}

export function taskAxSandboxPinnedActorUid(task: Pick<Task, "id" | "payload">): string | undefined {
  return readBinding(task)?.pinnedActorUid;
}

/** This condition identifies failed actor allocation before a worker ever ran. */
export function axSandboxFailedToAllocateWorker(sandbox: AxTask): boolean {
  return sandbox.status?.phase === "Failed" &&
    (sandbox.status.conditions?.some(condition => condition.type === "Ready" && condition.status === "False" &&
      condition.reason === "ActorResumeFailed" && condition.message?.includes("ResourceExhausted")) ?? false);
}

// The pinned control plane returns INTERNAL around the original substrate
// ResourceExhausted status. The task Ready condition retains the inner detail.
const NO_WORKERS = "no free workers available";
const FINAL_CAPACITY_CHECK_TIMEOUT_MS = 15_000;
function capacityCondition(sandbox: AxTask | undefined, ref: AxTaskRef): string | undefined {
  if (sandbox?.metadata.name !== ref.name || sandbox.metadata.atespace !== ref.atespace ||
      sandbox.status?.phase !== "Failed" || sandbox.status.strictStop) return undefined;
  const detail = `resuming actor ${ref.atespace}/${ref.name}: rpc error: code = ResourceExhausted desc = ${NO_WORKERS}`;
  return sandbox.status.conditions?.some(condition => condition.type === "Ready" && condition.status === "False" &&
    condition.reason === "ActorResumeFailed" && condition.message === detail) ? detail : undefined;
}

/** A Resume error and the same AX Task must both attest that allocation failed. */
export async function confirmAxResumeCapacityRejection(
  client: Pick<AxClient, "getTask">, ref: AxTaskRef, error: unknown, signal?: AbortSignal,
): Promise<boolean> {
  if (!error || typeof error !== "object" || !("code" in error) || !("details" in error) ||
      (error.code !== 8 && error.code !== 13) || signal?.aborted) return false;
  const observed = await client.getTask(ref, signal).catch(() => undefined);
  const condition = capacityCondition(observed, ref);
  if (!condition || signal?.aborted) return false;
  return (error.code === 13 && error.details === `resuming task on substrate: resuming actor: ${condition}`) ||
    (error.code === 8 && error.details === NO_WORKERS);
}

/** Commit the stable launch before CreateTask. No credentials go into Task.spec. */
export async function ensureTaskAxSandbox(input: {
  store: Pick<TaskQueueStore, "getTask" | "updateTaskIfStatusAndRunOwner">;
  client: Pick<AxClient, "getTask" | "ensureTask" | "resumeTask" | "waitForReady">;
  taskId: string; runOwner: string; atespace: string; image: string; resources?: AxTask["spec"]["resources"]; timeoutMs: number; signal?: AbortSignal;
  /** Backend-owned dedicated anchor; never supplied by a CLI/request. */
  command?: readonly string[];
  /** Default for a fresh business Task only; retained launches keep their value. */
  workerOptIn?: string;
  /** The controlled caller owns its startup and retirement protocol. */
  controlledLaunch?: true;
  confirmControlledStartupUnstarted?: (task: Task) => Promise<boolean>;
  /** Save the first acknowledged incarnation under the current live Worker claim. */
  saveIncarnation?: (binding: SandboxBinding) => Promise<boolean>;
} & ({ pinnedTemplate?: undefined } | { pinnedTemplate: PinnedTemplate;
  client: Pick<AxClient, "resumePinnedTask"> })): Promise<AxTaskRef & { pinnedActorUid?: string }> {
  validateAxTaskRef({ name: sandboxName(input.taskId), atespace: input.atespace });
  validateAxWorkerOptIn(input.workerOptIn);
  if (!input.image.trim() || input.image.includes("\0") || !Number.isSafeInteger(input.timeoutMs) || input.timeoutMs <= 0) {
    throw new Error("Invalid AX sandbox launch or readiness budget");
  }
  const resources = structuredClone(input.resources);
  if (input.pinnedTemplate) {
    validateAxTaskRef({ name: input.pinnedTemplate.name, atespace: input.atespace });
    if (!isNonZeroAxUuid(input.pinnedTemplate.uid) || input.workerOptIn || resources) {
      throw new Error("AX reference sandbox placement must come from the pinned template");
    }
  }
  const command = [...(input.command ?? ["sleep", "infinity"])];
  if (!validCommand(command)) throw new Error("Invalid AX sandbox anchor command");
  const deadline = Date.now() + input.timeoutMs;
  let task = await claimed();
  let binding = readBinding(task);
  const saveIncarnation = !binding && task.mergeRequest && !task.privateReviewQuestion && task.trigger !== "SESSION_ASK" &&
    !input.pinnedTemplate ? input.saveIncarnation : undefined;
  if (!binding) {
    if (task.runnerExecution || task.containerId) throw new Error("AX refuses to create a replacement for an existing execution or Docker container");
    binding = { version: 1, backend: "ax", name: sandboxName(task.id), atespace: input.atespace, image: input.image,
      ...(input.workerOptIn ? { workerOptIn: input.workerOptIn } : {}),
      ...(input.pinnedTemplate ? { pinnedTemplate: { ...input.pinnedTemplate } } : {}),
      ...(input.command ? { command } : {}), ...(resources ? { resources } : {}) };
    const payload = task.payload && typeof task.payload === "object" && !Array.isArray(task.payload) ? task.payload : {};
    const saved = await input.store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", input.runOwner, {
      payload: { ...payload, runnerSandbox: binding },
    });
    if (!saved) throw new Error("AX sandbox binding lost its Task claim");
    task = await claimed();
    binding = readBinding(task)!;
  }
  // The configuration is a default for new launches. A saved digest keeps its
  // original image across upgrades; mutable references still require a match.
  if (binding.atespace !== input.atespace || (binding.image !== input.image && !immutableImage(binding.image)) || !isDeepStrictEqual(binding.resources, resources)
      || !isDeepStrictEqual(binding.pinnedTemplate, input.pinnedTemplate)
      || !isDeepStrictEqual(binding.command ?? ["sleep", "infinity"], command)) {
    // D-72 MR-4 (R3b): the saved launch and this process's configuration do not change while it runs.
    throw axRefusal("AX 运行环境的沙箱配置在这次任务运行期间改变了，无法继续使用原来的沙箱。",
      "AX saved sandbox launch differs from runtime configuration");
  }
  const ref = { name: binding.name, atespace: binding.atespace };
  const execution = task.runnerExecution?.execution.task;
  if (execution && (execution.name !== ref.name || execution.atespace !== ref.atespace)) throw new Error("AX sandbox differs from the saved execution route");
  const launch: AxTask = { apiVersion: "ax.io/v1alpha1", kind: "Task", metadata: ref,
    spec: { image: binding.image, command, debug: true, ...(binding.workerOptIn ? { workerOptIn: binding.workerOptIn } : {}),
      ...(binding.resources ? { resources: binding.resources } : {}), ...(binding.pinnedTemplate ? {
        pinnedActorTemplateName: binding.pinnedTemplate.name, pinnedActorTemplateUid: binding.pinnedTemplate.uid,
      } : {}) } };
  if (binding.pinnedTemplate && !binding.pinnedActorUid && execution) throw new Error("AX reference sandbox lost its Actor receipt");
  let createdIncarnation: AxTaskIncarnation | undefined;
  let options: Parameters<AxClient["ensureTask"]>[1];
  if (binding.pinnedActorUid) options = { pinnedActorUid: binding.pinnedActorUid };
  if (binding.incarnation) options = { expectedIncarnation: binding.incarnation };
  if (saveIncarnation) options = { onCreated: created => { createdIncarnation = readAxTaskIncarnation(created); } };
  const sandbox = await (options ? input.client.ensureTask(launch, options) : input.client.ensureTask(launch)).catch((error: unknown) => {
    if (error instanceof AxTaskIncarnationChangedError) throw incarnationPending();
    throw error;
  });
  const afterCreate = await claimed();
  if (createdIncarnation && saveIncarnation) {
    if (!isDeepStrictEqual(readAxTaskIncarnation(sandbox), createdIncarnation)) throw incarnationPending();
    if (!isDeepStrictEqual(readBinding(afterCreate), binding) || afterCreate.runnerExecution || afterCreate.workspacePath || afterCreate.containerId) {
      throw new Error("AX sandbox launch changed before saving its incarnation");
    }
    binding = { ...binding, incarnation: createdIncarnation };
    if (!await saveIncarnation(binding)) throw new Error("AX sandbox incarnation lost its Task claim");
  }
  let pinnedActorUid = binding.pinnedActorUid;
  if (input.pinnedTemplate && !pinnedActorUid) {
    pinnedActorUid = sandbox.status?.pinnedActorUid;
    if (!isNonZeroAxUuid(pinnedActorUid)) throw new Error("AX reference sandbox did not acknowledge its Actor");
    const payload = afterCreate.payload as Record<string, unknown>;
    if (!await input.store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", input.runOwner, {
      payload: { ...payload, runnerSandbox: { ...binding, pinnedActorUid } },
    })) throw new Error("AX reference sandbox receipt lost its Task claim");
  }
  // The pinned AX server creates every new Task suspended. Resume the Guest
  // sandbox; the execution coordinator still owns agent receipt recovery and
  // refuses to replay an unconfirmed agent process.
  const beforeExecution = !task.runnerExecution && !task.workspacePath && !task.containerId;
  const capacityFailureBeforeExecution = beforeExecution && axSandboxFailedToAllocateWorker(sandbox);
  if (beforeExecution && sandbox.status?.phase === "Failed" && !capacityFailureBeforeExecution) {
    const resumeFailure = sandbox.status.conditions?.find(condition => condition.type === "Ready" &&
      condition.status === "False" && condition.reason === "ActorResumeFailed")?.message;
    if (resumeFailure?.includes("context deadline exceeded")) {
      if (resumeFailure.includes("imageCache.EnsureImage")) {
        throw axRefusal("AX 工位准备运行镜像时超时，任务尚未启动。请确认工位可以拉取并解包该镜像",
          "AX Runner image preparation deadline exceeded");
      }
      if (!input.controlledLaunch && resumeFailure.includes("code = DeadlineExceeded")) {
        throw axRefusal("AX 沙箱启动超时，任务尚未启动。请查看 AX 工位启动日志",
          "AX sandbox startup deadline exceeded");
      }
    }
  }
  const startupBinding = binding;
  const canCheckStartupFailure = beforeExecution && Boolean(startupBinding.incarnation) && !input.pinnedTemplate &&
    (!input.controlledLaunch || Boolean(input.confirmControlledStartupUnstarted));
  if (canCheckStartupFailure) await refuseConfirmedStartupFailure(sandbox);
  if (sandbox.status?.phase === "Suspended" || capacityFailureBeforeExecution) {
    const wait = beforeExecution ? readAxWorkerCapacityWait(task.payload) : undefined;
    // A saved failure describes a previous ResumeTask, not current capacity.
    // Even at the deadline, allow one bounded ResumeTask to check the pool again.
    const resumeBudget = wait ? Math.max(wait.deadlineMs - Date.now(), FINAL_CAPACITY_CHECK_TIMEOUT_MS) : Infinity;
    const timeoutMs = Math.min(remaining(), resumeBudget);
    try {
      if (input.pinnedTemplate) {
        await input.client.resumePinnedTask(launch, pinnedActorUid!, { timeoutMs, signal: input.signal });
      } else {
        await input.client.resumeTask(ref, { timeoutMs, signal: input.signal });
      }
    } catch (error) {
      if (beforeExecution && await confirmAxResumeCapacityRejection(input.client, ref, error, input.signal)) {
        const latest = await claimed();
        if (!latest.runnerExecution && !latest.workspacePath && !latest.containerId) {
          throw new AxWorkerCapacityWaitError(error);
        }
      }
      await recheckConfirmedStartupFailure();
      throw error;
    }
    await claimed();
  }
  const ready = await input.client.waitForReady(ref, { timeoutMs: remaining(), signal: input.signal }).catch(async error => {
    await recheckConfirmedStartupFailure();
    throw error;
  });
  if (ready.metadata?.name !== ref.name || ready.metadata?.atespace !== ref.atespace) throw new Error("AX readiness returned another sandbox");
  if (binding.incarnation && !isDeepStrictEqual(readAxTaskIncarnation(ready), binding.incarnation)) throw incarnationPending();
  if (binding.workerOptIn && (ready.spec.workerOptIn !== binding.workerOptIn || ready.status?.workerOptIn !== binding.workerOptIn)) {
    throw new Error("AX sandbox worker opt-in changed during readiness");
  }
  if (pinnedActorUid && ready.status?.pinnedActorUid !== pinnedActorUid) throw new Error("AX reference sandbox Actor changed during readiness");
  if (!isDeepStrictEqual(readBinding(await claimed()), { ...binding, ...(pinnedActorUid ? { pinnedActorUid } : {}) })) {
    throw new Error("AX sandbox binding changed during readiness");
  }
  return pinnedActorUid ? { ...ref, pinnedActorUid } : ref;

  async function recheckConfirmedStartupFailure(): Promise<void> {
    if (!canCheckStartupFailure || input.signal?.aborted) return;
    const budget = AbortSignal.timeout(3_000);
    const signal = input.signal ? AbortSignal.any([input.signal, budget]) : budget;
    const observed = await input.client.getTask(ref, signal).catch(() => undefined);
    if (observed) await refuseConfirmedStartupFailure(observed);
  }

  async function refuseConfirmedStartupFailure(observed: AxTask): Promise<void> {
    if (observed.metadata?.name !== ref.name || observed.metadata.atespace !== ref.atespace ||
        !isDeepStrictEqual(readAxTaskIncarnation(observed), startupBinding.incarnation)) throw incarnationPending();
    if (observed.status?.phase !== "Failed" || observed.status.strictStop || axSandboxFailedToAllocateWorker(observed)) return;
    const markers = observed.status.conditions?.filter(condition => condition.type === "ResumeFailureConfirmed");
    if (markers?.length !== 1 || markers[0]?.status !== "True" || markers[0].reason !== "OriginalActorReleased") return;
    // Re-read under this claim. A newly saved checkpoint or changed launch owns its recovery.
    const current = await claimed();
    if (!sameUnstartedLaunch(current)) return;
    if (input.controlledLaunch) {
      if (!await input.confirmControlledStartupUnstarted?.(current).catch(() => false)) return;
      if (!sameUnstartedLaunch(await claimed())) return;
    }
    throw axRefusal("AX 控制面确认原工位启动失败，任务尚未启动。请查看 AX 工位启动日志",
      "AX confirmed the original startup failure");
  }

  function sameUnstartedLaunch(current: Task): boolean {
    return !current.runnerExecution && !current.workspacePath && !current.containerId && isDeepStrictEqual(readBinding(current), startupBinding);
  }

  function remaining(): number {
    const budget = deadline - Date.now();
    if (budget <= 0) throw new Error("AX sandbox readiness budget expired");
    return budget;
  }

  async function claimed(): Promise<Task> {
    input.signal?.throwIfAborted();
    const current = await input.store.getTask(input.taskId);
    if (!current || current.status !== "RUNNING" || current.runOwner !== input.runOwner ||
        !(Date.parse(current.runClaimUntil ?? "") > Date.now())) throw new Error("AX sandbox requires a live Task claim");
    return current;
  }
}

function incarnationPending(): TaskExecutionPendingError {
  const error = new AxTaskIncarnationChangedError();
  return new TaskExecutionPendingError(error.message, error, "recovery");
}

function readBinding(task: Pick<Task, "id" | "payload">): SandboxBinding | undefined {
  const value = (task.payload as { runnerSandbox?: unknown } | undefined)?.runnerSandbox;
  if (value === undefined) return undefined;
  const binding = value as SandboxBinding;
  if (!binding || binding.version !== 1 || binding.backend !== "ax" || binding.name !== sandboxName(task.id) ||
      typeof binding.image !== "string" || !binding.image.trim() || binding.image.includes("\0") || (binding.command !== undefined && !validCommand(binding.command))) throw new Error("Invalid AX saved sandbox launch");
  validateAxTaskRef({ name: binding.name, atespace: binding.atespace });
  validateAxWorkerOptIn(binding.workerOptIn);
  if (binding.pinnedActorUid !== undefined && (!binding.pinnedTemplate || !isNonZeroAxUuid(binding.pinnedActorUid))) {
    throw new Error("Invalid AX saved pinned Actor receipt");
  }
  if (binding.incarnation !== undefined && !isAxTaskIncarnation(binding.incarnation)) throw new Error("Invalid AX saved sandbox incarnation");
  return binding;
}

function validCommand(command: unknown): command is string[] {
  return Array.isArray(command) && command.length > 0 && command.length <= 16 && command.every(value => typeof value === "string" && value.length > 0 && Buffer.byteLength(value) <= 4096 && !/[\x00-\x1f\x7f]/.test(value));
}

function immutableImage(image: string): boolean {
  return image.length <= 512 && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]*@sha256:[a-f0-9]{64}$/.test(image);
}
