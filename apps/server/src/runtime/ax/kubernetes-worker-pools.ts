import type { ObservedWorkerPool, WorkerPoolRef } from "./worker-pool-snapshot.ts";

/** Run with an authenticated Kubernetes reader scoped to the deployment's configured WorkerPools. */
export async function getKubernetesWorkerPool(read: (path: string, signal: AbortSignal) => Promise<unknown>,
  { namespace, name }: WorkerPoolRef, signal: AbortSignal): Promise<ObservedWorkerPool> {
  const resource = await read(`/apis/ate.dev/v1alpha1/namespaces/${encodeURIComponent(namespace)}/workerpools/${encodeURIComponent(name)}`, signal) as
    { metadata?: { uid?: string; name?: string; namespace?: string; resourceVersion?: string }; spec?: { replicas?: number };
      status?: { readyReplicas?: number; selector?: string } } | null;
  if (resource?.metadata?.namespace !== namespace || resource.metadata.name !== name || !resource.metadata.uid) {
    throw new Error("Kubernetes did not return the configured WorkerPool");
  }
  // The controller publishes its Deployment selector together with the ready count, whose zero is omitted by the Go wire type.
  const readyReplicas = resource.status?.readyReplicas ?? (resource.status?.selector === `ate.dev/worker-pool=${name}` ? 0 : null);
  return { namespace, name, uid: resource.metadata.uid, resourceVersion: resource.metadata.resourceVersion,
    desiredReplicas: resource.spec?.replicas ?? null, readyReplicas };
}
