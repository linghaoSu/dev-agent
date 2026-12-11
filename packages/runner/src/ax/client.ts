import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

import * as grpc from "@grpc/grpc-js";
import { loadSync } from "@grpc/proto-loader";
import { unaryRpc } from "../transport/grpc.ts";

export interface AxTaskRef {
  name: string;
  atespace: string;
}

export type AxTaskIncarnation = { id: string; created: { seconds: string; nanos: number } };

export function isAxTaskIncarnation(value: AxTaskIncarnation | undefined): value is AxTaskIncarnation {
  return typeof value?.id === "string" && value.id.length > 0 && value.id.length <= 128 &&
    typeof value.created?.seconds === "string" && /^[1-9][0-9]{0,11}$/.test(value.created.seconds) &&
    Number.isInteger(value.created.nanos) && value.created.nanos >= 0 && value.created.nanos < 1_000_000_000;
}

export function readAxTaskIncarnation(task?: AxTask): AxTaskIncarnation | undefined {
  const id = task?.status?.id;
  const created = task?.metadata.creationTimestamp;
  if (!id || typeof created?.seconds !== "string" || typeof created.nanos !== "number") return;
  const incarnation = { id, created: { seconds: created.seconds, nanos: created.nanos } };
  return isAxTaskIncarnation(incarnation) ? incarnation : undefined;
}

export class AxTaskIncarnationChangedError extends Error {
  constructor() { super("AX sandbox incarnation is missing or changed"); }
}

export interface AxBackendStopIdentity {
  operationId: string;
  actorUid: string;
  workerUid: string;
  workerPodUid: string;
  actorTemplateUid: string;
}

export interface AxBackendStopReceipt { identity: AxBackendStopIdentity; completed: true; }
type AxBackendStopCoordinates = Omit<AxBackendStopIdentity, "operationId">;

const actorStates = ["ACTOR_STATE_RESUMING", "ACTOR_STATE_RUNNING", "ACTOR_STATE_SUSPENDING", "ACTOR_STATE_SUSPENDED",
  "ACTOR_STATE_PAUSING", "ACTOR_STATE_PAUSED", "ACTOR_STATE_CRASHED", "ACTOR_STATE_DELETING", "ACTOR_STATE_REVERTING"] as const;
const assignmentObservations = ["assigned", "none-observed", "unknown"] as const;
export interface AxBackendObservation {
  /** A legacy Task did not pin its Actor. Its same-name fields are diagnostic only. */
  actorIdentity: "pinned" | "unknown";
  actorUid: string;
  actorState: (typeof actorStates)[number];
  assignment: (typeof assignmentObservations)[number];
  externalSnapshot: boolean;
  localSnapshot: boolean;
  snapshotInProgress: boolean;
}

type AxRunningBackendObservation = AxBackendObservation & { stopCoordinates?: Omit<AxBackendStopCoordinates, "actorUid"> };

export interface AxTask {
  apiVersion: "ax.io/v1alpha1";
  kind: "Task";
  metadata: AxTaskRef & { creationTimestamp?: { seconds?: string; nanos?: number } };
  spec: {
    image: string;
    command: string[];
    env?: Array<{ name: string; value: string }>;
    resources?: {
      requests?: { cpu?: string; memory?: string };
      limits?: { cpu?: string; memory?: string };
    };
    workspaces?: Array<{ name: string; path?: string; goal?: string }>;
    debug?: boolean;
    /** New-launch opt-in for Workers labelled ate.dev/worker-opt-in. */
    workerOptIn?: string;
    pinnedActorTemplateName?: string;
    pinnedActorTemplateUid?: string;
  };
  status?: {
    id?: string;
    phase?: string;
    actor?: string;
    conditions?: Array<{ type: string; status: string; reason?: string; message?: string }>;
    strictStop?: { identity?: AxBackendStopIdentity; completed?: boolean; templateRef?: AxTaskRef & { uid: string } };
    /** Server-owned acknowledgment after validating the actual template selector. */
    workerOptIn?: string;
    pinnedActorUid?: string;
    requireStrictStopWorker?: boolean;
  };
}

export interface AxClientOptions {
  address: string;
  /** TLS is the default. Plaintext is an explicit in-cluster/test choice. */
  insecure?: boolean;
  rpcTimeoutMs?: number;
  /** PEM trust root for the server certificate; system roots when absent. */
  caFile?: string;
  /**
   * PEM client certificate and key, presented as this client's identity
   * (mTLS). Both or neither; never combined with `insecure`.
   */
  certFile?: string;
  keyFile?: string;
  /** Expected TLS server name when it differs from the dialed host. */
  authority?: string;
}

/**
 * Channel credentials and options for an AX gRPC channel. Throws before any
 * connection when the identity settings contradict each other, so a
 * misconfiguration can never silently fall back to an unauthenticated channel.
 */
export function axChannelSettings(options: AxClientOptions): { credentials: grpc.ChannelCredentials; channelOptions?: Record<string, string> } {
  const identity = [options.caFile, options.certFile, options.keyFile, options.authority].some((value) => value !== undefined);
  if (options.insecure && identity) throw new Error("AX plaintext channel cannot use TLS identity settings");
  if ((options.certFile === undefined) !== (options.keyFile === undefined)) {
    throw new Error("AX client certificate and key must be configured together");
  }
  if (options.authority !== undefined && !/^[A-Za-z0-9_.-]+$/.test(options.authority)) throw new Error("AX authority must be a hostname");
  if (options.insecure) return { credentials: grpc.credentials.createInsecure() };
  const read = (file: string | undefined) => file === undefined ? undefined : readFileSync(file);
  return {
    credentials: grpc.credentials.createSsl(read(options.caFile), read(options.keyFile), read(options.certFile)),
    ...(options.authority ? { channelOptions: {
      "grpc.ssl_target_name_override": options.authority, "grpc.default_authority": options.authority,
    } } : {}),
  };
}

/** Load only from the AX module; Docker startup never loads the AX schema. */
export function loadAxServiceDefinition(): grpc.ServiceDefinition {
  const definitions = loadSync(fileURLToPath(new URL("./ax.proto", import.meta.url)), {
    defaults: true,
    longs: String,
    enums: String,
  });
  return definitions["ax.v1alpha1.AX"] as grpc.ServiceDefinition;
}

export class AxClient {
  private readonly client: grpc.Client;
  private readonly service = loadAxServiceDefinition();
  private readonly timeoutMs: number;

  constructor(options: AxClientOptions) {
    if (!options.address.trim()) throw new Error("AX address is required");
    this.timeoutMs = options.rpcTimeoutMs ?? 10_000;
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs <= 0) {
      throw new Error("AX rpcTimeoutMs must be a positive integer");
    }
    const Client = grpc.makeGenericClientConstructor(this.service, "AX");
    const channel = axChannelSettings(options);
    this.client = new Client(options.address, channel.credentials, channel.channelOptions);
  }

  close(): void {
    this.client.close();
  }

  async getTask(ref: AxTaskRef, signal?: AbortSignal): Promise<AxTask | undefined> {
    validateAxTaskRef(ref);
    try {
      return await this.unary<AxTask>("GetTask", ref, signal);
    } catch (error) {
      if (hasCode(error, grpc.status.NOT_FOUND)) return undefined;
      throw error;
    }
  }

  /** Read the current Actor diagnostic through AX Control's existing identity. This is not a stop receipt. */
  async observeTaskBackend(expected: Pick<AxTask, "metadata" | "status">, signal?: AbortSignal): Promise<AxBackendObservation | undefined> {
    return this.readTaskBackendObservation(expected, signal);
  }

  /** Verify a newly bound running Actor and its current Worker through AX Control. */
  async verifyRunningPinnedActor(expected: Pick<AxTask, "metadata" | "status">, signal?: AbortSignal): Promise<boolean> {
    const uid = expected.status?.pinnedActorUid;
    if (!isNonZeroAxUuid(uid) || !taskReady(expected)) return false;
    const observed = await this.readTaskBackendObservation(expected, signal, uid);
    return observed?.actorIdentity === "pinned" && observed.actorUid === uid && observed.actorState === "ACTOR_STATE_RUNNING" &&
      observed.assignment === "assigned";
  }

  /** Bind strict stop coordinates to a current running Actor and the exact ordered template pin. */
  async observeRunningPinnedActorStopCoordinates(expected: Pick<AxTask, "metadata" | "status" | "spec">,
    template: AxTaskRef & { uid: string }, signal?: AbortSignal): Promise<AxBackendStopCoordinates | undefined> {
    const actorUid = expected.status?.pinnedActorUid;
    if (!isNonZeroAxUuid(actorUid) || !taskReady(expected) || !isNonZeroAxUuid(template.uid) ||
        expected.metadata.atespace !== template.atespace || expected.spec.pinnedActorTemplateName !== template.name ||
        expected.spec.pinnedActorTemplateUid !== template.uid) return;
    const observed = await this.readTaskBackendObservation(expected, signal, actorUid);
    const coordinates = observed?.stopCoordinates;
    if (observed?.actorUid !== actorUid || observed.actorState !== "ACTOR_STATE_RUNNING" || observed.assignment !== "assigned" ||
        coordinates?.actorTemplateUid !== template.uid) return;
    return { actorUid, ...coordinates };
  }

  /** Inspect the exact Task's generated workspace launch without reading template environment values. */
  async observeGeneratedWorkspaceTemplate(expected: Pick<AxTask, "metadata" | "status">, signal?: AbortSignal):
    Promise<(AxTaskRef & { uid: string }) | undefined> {
    if (!taskReady(expected)) return;
    const projected = await this.readTaskProjection(expected, "GeneratedWorkspaceTemplate", signal);
    if (!projected) return;
    try {
      const { name, uid } = JSON.parse(projected) as { name: string; uid: string };
      const ref = { name, atespace: expected.metadata.atespace };
      validateAxTaskRef(ref);
      if (isNonZeroAxUuid(uid)) return { ...ref, uid };
    } catch {
      return;
    }
  }

  private async readTaskBackendObservation(expected: Pick<AxTask, "metadata" | "status">, signal?: AbortSignal,
    runningActorUid?: string): Promise<AxRunningBackendObservation | undefined> {
    const projected = await this.readTaskProjection(expected, "BackendActorObservation", signal, runningActorUid);
    if (!projected) return;
    let value: Partial<AxRunningBackendObservation> | null;
    try { value = JSON.parse(projected); } catch { return; }
    const pinned = expected.status?.pinnedActorUid;
    if (!value || !isNonZeroAxUuid(value.actorUid) ||
        (pinned ? value.actorIdentity !== "pinned" || value.actorUid !== pinned
          : value.actorIdentity !== "unknown" || value.assignment !== "unknown") ||
        !value.actorState || !actorStates.includes(value.actorState) || !value.assignment || !assignmentObservations.includes(value.assignment) ||
        typeof value.externalSnapshot !== "boolean" || typeof value.localSnapshot !== "boolean" ||
        typeof value.snapshotInProgress !== "boolean") return;
    const { actorUid, actorState, assignment, externalSnapshot, localSnapshot, snapshotInProgress, stopCoordinates } = value;
    return { actorIdentity: pinned ? "pinned" : "unknown", actorUid, actorState, assignment, externalSnapshot, localSnapshot, snapshotInProgress,
      ...(runningActorUid && stopCoordinates && isNonZeroAxUuid(stopCoordinates.workerUid) && isNonZeroAxUuid(stopCoordinates.workerPodUid) &&
        isNonZeroAxUuid(stopCoordinates.actorTemplateUid) ? { stopCoordinates: {
          workerUid: stopCoordinates.workerUid, workerPodUid: stopCoordinates.workerPodUid, actorTemplateUid: stopCoordinates.actorTemplateUid,
        } } : {}) };
  }

  private async readTaskProjection(expected: Pick<AxTask, "metadata" | "status">,
    kind: "BackendActorObservation" | "GeneratedWorkspaceTemplate", signal?: AbortSignal, runningActorUid?: string): Promise<string | undefined> {
    const generatedTemplate = kind === "GeneratedWorkspaceTemplate";
    const phase = runningActorUid || generatedTemplate ? "Running" : "Suspended";
    const { name, atespace } = expected.metadata;
    const ref = { name, atespace };
    validateAxTaskRef(ref);
    const taskId = expected.status?.id;
    const created = expected.metadata.creationTimestamp;
    if (!taskId || !created?.seconds || !Number.isInteger(created.nanos)) return;
    const metadata = new grpc.Metadata();
    const nonce = randomUUID();
    metadata.set(generatedTemplate ? "x-ci-ax-generated-template-observation" : "x-ci-ax-backend-observation", nonce);
    metadata.set("x-ci-ax-backend-task-id", taskId);
    metadata.set("x-ci-ax-backend-task-created", `${created.seconds}:${created.nanos}`);
    if (runningActorUid) metadata.set("x-ci-ax-backend-actor-uid", runningActorUid);
    let task: AxTask;
    try {
      task = await unaryRpc<AxTask>(this.client, this.service.GetTask!, ref, { timeoutMs: this.timeoutMs, signal, metadata });
    } catch (error) {
      if (hasCode(error, grpc.status.NOT_FOUND)) return;
      throw error;
    }
    if (task.metadata.name !== name || task.metadata.atespace !== atespace ||
        !isDeepStrictEqual(task.metadata.creationTimestamp, created) || task.status?.id !== taskId ||
        task.status.pinnedActorUid !== expected.status?.pinnedActorUid || task.status.phase !== phase || task.status.actor !== name ||
        (phase === "Running" && !taskReady(task))) return;
    const observed = task.status.conditions?.filter(condition => condition.type === kind);
    const condition = observed?.[0];
    const prefix = `${nonce}\n`;
    if (observed?.length !== 1 || condition?.status !== "True" || condition.reason !== "Observed" ||
        !condition.message?.startsWith(prefix) || condition.message.length > 512) return;
    return condition.message.slice(prefix.length);
  }

  /** Recover an uncertain create by querying the same name, never by renaming. */
  async ensureTask(task: AxTask, options?: {
    onInitialLookupError?(): void;
    /** Observes only a direct CreateTask acknowledgement, before using the Task. */
    onCreated?(created: AxTask): void;
    pinnedActorUid?: string;
    expectedIncarnation?: AxTaskIncarnation;
  }): Promise<AxTask> {
    validateAxTaskRef(task.metadata);
    validateAxWorkerOptIn(task.spec.workerOptIn);
    const { pinnedActorTemplateName, pinnedActorTemplateUid } = task.spec;
    if (pinnedActorTemplateName || pinnedActorTemplateUid) {
      validateAxTaskRef({ atespace: task.metadata.atespace, name: pinnedActorTemplateName ?? "" });
      if (!isNonZeroAxUuid(pinnedActorTemplateUid)) throw new Error("AX pinned template requires an exact template UID");
    }
    if (!task.spec.image || !task.spec.command.length) {
      throw new Error("AX task image and command are required");
    }
    const existing = await this.getTask(task.metadata).catch(error => {
      options?.onInitialLookupError?.();
      throw error;
    });
    if (options?.pinnedActorUid && (!existing || existing.status?.pinnedActorUid !== options.pinnedActorUid)) {
      throw new Error("AX saved pinned Actor is unavailable");
    }
    if (options?.expectedIncarnation && !isDeepStrictEqual(readAxTaskIncarnation(existing), options.expectedIncarnation)) {
      throw new AxTaskIncarnationChangedError();
    }
    if (existing) return assertSameTask(existing, task);
    try {
      const created = assertSameTask(await this.unary<AxTask>("CreateTask", { task }), task);
      // Older servers may echo unknown spec fields. Require the independent
      // server acknowledgment and durable placement before any ResumeTask.
      if (task.spec.workerOptIn || pinnedActorTemplateUid) {
        const persisted = await this.getTask(task.metadata);
        if (!persisted) throw new Error("AX task placement was not persisted");
        assertSameTask(persisted, task);
        if (pinnedActorTemplateUid && persisted.status?.pinnedActorUid !== created.status?.pinnedActorUid) {
          throw new Error("AX pinned Actor changed after task creation");
        }
        options?.onCreated?.(created);
        return persisted;
      }
      options?.onCreated?.(created);
      return created;
    } catch (error) {
      if (!hasCode(error, grpc.status.ALREADY_EXISTS, grpc.status.UNAVAILABLE, grpc.status.DEADLINE_EXCEEDED)) {
        throw error;
      }
      const recovered = await this.getTask(task.metadata);
      if (!recovered) throw error;
      return assertSameTask(recovered, task);
    }
  }

  /** Ready means the sandbox is available; it never means the agent succeeded. */
  async waitForReady(
    ref: AxTaskRef,
    options: { timeoutMs: number; pollMs?: number; signal?: AbortSignal },
  ): Promise<AxTask> {
    validateAxTaskRef(ref);
    // ponytail: readiness polls at 4 Hz per waiting task; use WatchTask when this loads the control plane.
    const pollMs = options.pollMs ?? 250;
    if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs <= 0 ||
        !Number.isSafeInteger(pollMs) || pollMs <= 0) {
      throw new Error("AX readiness timeoutMs and pollMs must be positive integers");
    }
    const signal = options.signal
      ? AbortSignal.any([options.signal, AbortSignal.timeout(options.timeoutMs)])
      : AbortSignal.timeout(options.timeoutMs);
    while (true) {
      signal.throwIfAborted();
      const task = await this.unary<AxTask>("GetTask", ref, signal);
      if (taskReady(task)) {
        return task;
      }
      if (["Failed", "Terminating", "Suspended"].includes(task.status?.phase ?? "")) {
        throw new Error(`AX task ${ref.atespace}/${ref.name} is ${task.status?.phase}`);
      }
      await delay(pollMs, undefined, { signal });
    }
  }

  /** Suspend checkpoints and uploads the sandbox's snapshot within this call's
   * deadline; a short deadline cancels a large upload and loses the snapshot. */
  async suspendTask(ref: AxTaskRef, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<AxTask> {
    validateAxTaskRef(ref);
    const timeoutMs = options?.timeoutMs ?? this.timeoutMs;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error("AX suspend timeoutMs must be a positive integer");
    return unaryRpc(this.client, this.service.SuspendTask!, ref, { timeoutMs, signal: options?.signal });
  }

  async resumeTask(ref: AxTaskRef, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<AxTask> {
    validateAxTaskRef(ref);
    const timeoutMs = options?.timeoutMs ?? this.timeoutMs;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error("AX resume timeoutMs must be a positive integer");
    return unaryRpc(this.client, this.service.ResumeTask!, ref, { timeoutMs, signal: options?.signal });
  }

  /** Resume an explicit-template task only after confirming its saved Actor. */
  async resumePinnedTask(task: AxTask, actorUid: string, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<AxTask> {
    return this.resumePinnedActor(task, actorUid, () => this.resumeTask(task.metadata, options), options?.signal);
  }

  async resumeBorrowedSessionTask(task: AxTask, actorUid: string, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<AxTask> {
    return this.resumePinnedActor(task, actorUid, async () => {
      const timeoutMs = options?.timeoutMs ?? this.timeoutMs;
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error("AX resume timeoutMs must be a positive integer");
      const resumed = await unaryRpc<AxTask>(this.client, this.service.ResumeBorrowedSessionTask!,
        { atespace: task.metadata.atespace, name: task.metadata.name, expectedActorUid: actorUid }, { timeoutMs, signal: options?.signal });
      if (!resumed.status?.requireStrictStopWorker) throw new Error("AX Control did not confirm strict Worker placement");
      return resumed;
    }, options?.signal);
  }

  private async resumePinnedActor(task: AxTask, actorUid: string, resume: () => Promise<AxTask>, signal?: AbortSignal): Promise<AxTask> {
    if (!task.spec.pinnedActorTemplateUid || !isNonZeroAxUuid(actorUid)) throw new Error("AX pinned task requires its admitted Actor identity");
    const current = await this.getTask(task.metadata, signal);
    if (!current) throw new Error("AX pinned task is no longer available");
    if (assertSameTask(current, task).status?.pinnedActorUid !== actorUid) throw new Error("AX pinned Actor changed before resume");
    const resumed = await resume();
    if (assertSameTask(resumed, task).status?.pinnedActorUid !== actorUid) throw new Error("AX pinned Actor changed during resume");
    return resumed;
  }

  /** A lost reply is success only if a subsequent query confirms removal. */
  async deleteTask(ref: AxTaskRef, signal?: AbortSignal): Promise<void> {
    validateAxTaskRef(ref);
    try {
      await this.unary("DeleteTask", ref, signal);
    } catch (error) {
      if (hasCode(error, grpc.status.NOT_FOUND)) return;
      if (hasCode(error, grpc.status.UNAVAILABLE, grpc.status.DEADLINE_EXCEEDED) &&
          !(await this.getTask(ref, signal))) return;
      throw error;
    }
  }

  /** One dispatch; callers reconcile an unknown reply using GetTask only. */
  async stopTaskBackend(ref: AxTaskRef, identity: AxBackendStopIdentity): Promise<AxBackendStopReceipt> {
    return this.backendStopRpc("StopTaskBackend", ref, identity);
  }

  /** The Control Task owns the physical comparison and durable stop receipt. */
  async stopOrdinaryTaskBackend(ref: AxTaskRef, incarnation: AxTaskIncarnation, operationId: string, signal?: AbortSignal): Promise<void> {
    validateAxTaskRef(ref);
    if (!isAxTaskIncarnation(incarnation) || !isNonZeroAxUuid(operationId)) throw new Error("Invalid ordinary AX backend stop identity");
    await unaryRpc(this.client, this.service.StopOrdinaryTaskBackend!, { ...ref, taskId: incarnation.id,
      taskCreatedAt: incarnation.created, operationId }, { timeoutMs: 90_000, signal });
  }

  async retirePristineBorrowedTask(ref: AxTaskRef, generation: AxTaskIncarnation, actorUid: string,
    template: AxTaskRef & { uid: string }, removeTask: boolean): Promise<boolean> {
    validateAxTaskRef(ref);
    validateAxTaskRef(template);
    if (!isAxTaskIncarnation(generation) || template.atespace !== ref.atespace ||
        !isNonZeroAxUuid(actorUid) || !isNonZeroAxUuid(template.uid)) throw new Error("Invalid AX pristine retirement identity");
    const request = { ...ref, taskId: generation.id, taskCreatedAt: generation.created, actorUid,
      templateName: template.name, templateUid: template.uid, removeTask };
    const receipt = await this.unary<typeof request>("RetirePristineBorrowedTask", request).catch(error => {
      if (!removeTask && hasCode(error, grpc.status.FAILED_PRECONDITION, grpc.status.UNIMPLEMENTED)) return undefined;
      throw error;
    });
    if (!receipt) return false;
    if (!isDeepStrictEqual({ ...receipt, removeTask: receipt.removeTask ?? false }, request)) {
      throw new Error("AX pristine retirement receipt is unconfirmed");
    }
    return true;
  }

  /** Retires only the original stopped Task; no ref-only DeleteTask fallback. */
  async retireStoppedTask(ref: AxTaskRef, identity: AxBackendStopIdentity): Promise<AxBackendStopReceipt> {
    return this.backendStopRpc("RetireStoppedTask", ref, identity);
  }

  private async backendStopRpc(method: "StopTaskBackend" | "RetireStoppedTask", ref: AxTaskRef,
    identity: AxBackendStopIdentity): Promise<AxBackendStopReceipt> {
    validateAxTaskRef(ref);
    validateStopIdentity(identity);
    const response = await this.unary<{ strictStop?: { identity?: AxBackendStopIdentity; completed?: boolean } }>(
      method, { ...ref, strictStop: identity }).catch(() => { throw new Error("AX backend stop receipt is unconfirmed"); });
    if (!response.strictStop?.completed || !isDeepStrictEqual(response.strictStop.identity, identity)) {
      throw new Error("AX backend stop receipt is unconfirmed");
    }
    return { identity, completed: true };
  }

  async readBackendStopReceipt(ref: AxTaskRef, identity: AxBackendStopIdentity): Promise<AxBackendStopReceipt | undefined> {
    validateStopIdentity(identity);
    const task = await this.getTask(ref).catch(() => { throw new Error("AX backend stop receipt is unconfirmed"); });
    if (!task?.status?.strictStop) return undefined;
    if (task.metadata.name !== ref.name || task.metadata.atespace !== ref.atespace
      || task.status.phase !== "Terminating" || !isDeepStrictEqual(task.status.strictStop.identity, identity)) {
      throw new Error("AX backend stop receipt identity changed");
    }
    return task.status.strictStop.completed ? { identity, completed: true } : undefined;
  }

  private unary<T>(method: string, request: unknown, signal?: AbortSignal): Promise<T> {
    return unaryRpc(this.client, this.service[method]!, request, { timeoutMs: this.timeoutMs, signal });
  }
}

function taskReady(task: Pick<AxTask, "status">): boolean {
  return task.status?.phase === "Running" &&
    (task.status.conditions?.some(condition => condition.type === "Ready" && condition.status === "True") ?? false);
}

export function isNonZeroAxUuid(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
    && value !== "00000000-0000-0000-0000-000000000000";
}

function validateStopIdentity(identity: AxBackendStopIdentity): void {
  if (!identity || ![identity.operationId, identity.actorUid, identity.workerUid, identity.workerPodUid, identity.actorTemplateUid].every(isNonZeroAxUuid)) {
    throw new Error("Invalid AX backend stop identity");
  }
}

export function validateAxTaskRef(ref: AxTaskRef): void {
  for (const value of [ref.name, ref.atespace]) {
    if (typeof value !== "string" || value.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(value)) {
      throw new Error("AX task name and atespace must be RFC 1123 labels (1–63 characters)");
    }
  }
}

export function validateAxWorkerOptIn(value: unknown): asserts value is string | undefined {
  if (value !== undefined && (typeof value !== "string" || (value !== "" &&
      !/^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,61}[A-Za-z0-9])?$/.test(value)))) {
    throw new Error("AX worker opt-in must be a Kubernetes label value (1–63 characters)");
  }
}

function hasCode(error: unknown, ...codes: number[]): boolean {
  return typeof error === "object" && error !== null && "code" in error && codes.includes(Number(error.code));
}

export function assertSameAxTaskLaunch(actual: AxTask, expected: AxTask): void {
  if (!isDeepStrictEqual(actual.metadata.name, expected.metadata.name) ||
      actual.metadata.atespace !== expected.metadata.atespace ||
      !isDeepStrictEqual(normalizeSpec(actual.spec), normalizeSpec(expected.spec))) {
    throw new Error(`AX task ${expected.metadata.atespace}/${expected.metadata.name} already has a different launch configuration`);
  }
}

function assertSameTask(actual: AxTask, expected: AxTask): AxTask {
  assertSameAxTaskLaunch(actual, expected);
  if (expected.spec.workerOptIn && actual.status?.workerOptIn !== expected.spec.workerOptIn) {
    throw new Error("AX task worker opt-in is not acknowledged by the server");
  }
  if (expected.spec.pinnedActorTemplateUid && (actual.status?.actor !== actual.metadata.name ||
      !isNonZeroAxUuid(actual.status?.pinnedActorUid))) {
    throw new Error("AX pinned Actor is not acknowledged by the server");
  }
  return actual;
}

/** Proto decoding adds defaults; compare launch values rather than JS shape. */
function normalizeSpec(spec: AxTask["spec"]): unknown {
  return {
    image: spec.image,
    command: spec.command,
    env: spec.env ?? [],
    workspaces: (spec.workspaces ?? []).map((workspace) => ({
      name: workspace.name, path: workspace.path ?? "", goal: workspace.goal ?? "",
    })),
    requests: {
      cpu: spec.resources?.requests?.cpu ?? "", memory: spec.resources?.requests?.memory ?? "",
    },
    limits: {
      cpu: spec.resources?.limits?.cpu ?? "", memory: spec.resources?.limits?.memory ?? "",
    },
    debug: spec.debug ?? false,
    workerOptIn: spec.workerOptIn ?? "",
    pinnedActorTemplateName: spec.pinnedActorTemplateName ?? "",
    pinnedActorTemplateUid: spec.pinnedActorTemplateUid ?? "",
  };
}
