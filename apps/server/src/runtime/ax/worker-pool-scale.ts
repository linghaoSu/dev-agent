import { isNonZeroAxUuid } from "@ci-agent/runner/src/ax/client.ts";
import type { WorkerPoolRef } from "./worker-pool-snapshot.ts";

export interface ChangeWorkerPoolReplicas {
  poolUid: string;
  scaleResourceVersion: string;
  targetReplicas: number;
}

export class WorkerPoolScaleError extends Error {
  constructor(readonly code: "AX_WORKER_POOL_CHANGED" | "AX_WORKER_POOL_SHRINK_UNAVAILABLE" |
    "AX_WORKER_POOL_SCALE_LIMIT" | "AX_WORKER_POOL_SCALE_UNCONFIRMED") { super(code); }
}

interface ScaleObject {
  metadata?: { uid?: string; resourceVersion?: string; name?: string; namespace?: string };
  spec?: { replicas?: number };
}

export type KubernetesScaleTransport = (input: { path: string; body?: object; signal: AbortSignal }) => Promise<{ status: number; body: unknown }>;

export function workerPoolScalePath(pool: WorkerPoolRef): string {
  return `/apis/ate.dev/v1alpha1/namespaces/${encodeURIComponent(pool.namespace)}/workerpools/${encodeURIComponent(pool.name)}/scale`;
}

function readScale(response: Awaited<ReturnType<KubernetesScaleTransport>>, ref: WorkerPoolRef) {
  if (response.status === 409 || response.status === 404) throw new WorkerPoolScaleError("AX_WORKER_POOL_CHANGED");
  const object = response.body as ScaleObject | null;
  const { uid, resourceVersion, namespace, name } = object?.metadata ?? {};
  const replicas = object?.spec?.replicas;
  if (response.status !== 200 || name !== ref.name || namespace !== ref.namespace || !isNonZeroAxUuid(uid) ||
      typeof resourceVersion !== "string" || !resourceVersion || typeof replicas !== "number" || !Number.isInteger(replicas) || replicas < 0) {
    throw new WorkerPoolScaleError("AX_WORKER_POOL_SCALE_UNCONFIRMED");
  }
  return { uid, resourceVersion, replicas };
}

/** Increase a configured WorkerPool. The Kubernetes resource version is the write precondition. */
export async function increaseWorkerPoolReplicas(input: {
  pool: WorkerPoolRef;
  maxReplicas: number;
  change: ChangeWorkerPoolReplicas;
  transport: KubernetesScaleTransport;
  recordIntent(currentReplicas: number): Promise<void>;
  signal: AbortSignal;
}) {
  const { pool, change, transport, signal } = input;
  if (!Number.isInteger(change.targetReplicas) || change.targetReplicas < 0 || change.targetReplicas > input.maxReplicas) {
    throw new WorkerPoolScaleError("AX_WORKER_POOL_SCALE_LIMIT");
  }
  const path = workerPoolScalePath(pool);
  const observed = readScale(await transport({ path, signal }), pool);
  if (observed.uid !== change.poolUid || observed.resourceVersion !== change.scaleResourceVersion) {
    throw new WorkerPoolScaleError("AX_WORKER_POOL_CHANGED");
  }
  if (change.targetReplicas < observed.replicas) throw new WorkerPoolScaleError("AX_WORKER_POOL_SHRINK_UNAVAILABLE");
  if (change.targetReplicas === observed.replicas) {
    return { state: "unchanged" as const, desiredReplicas: observed.replicas, scaleResourceVersion: observed.resourceVersion };
  }
  await input.recordIntent(observed.replicas);
  signal.throwIfAborted();
  const result = readScale(await transport({ path, signal, body: { kind: "Scale", apiVersion: "autoscaling/v1",
    metadata: { namespace: pool.namespace, name: pool.name, uid: observed.uid, resourceVersion: observed.resourceVersion },
    spec: { replicas: change.targetReplicas },
  } }), pool);
  if (result.uid !== observed.uid || result.replicas !== change.targetReplicas) throw new WorkerPoolScaleError("AX_WORKER_POOL_SCALE_UNCONFIRMED");
  return { state: "accepted" as const, desiredReplicas: result.replicas, scaleResourceVersion: result.resourceVersion };
}
