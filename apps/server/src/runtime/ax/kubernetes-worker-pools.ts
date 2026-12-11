import type { ObservedWorkerPool, WorkerPoolRef } from "./worker-pool-snapshot.ts";

/** Run with an authenticated Kubernetes reader scoped to the deployment's configured WorkerPools. */
export async function getKubernetesWorkerPool(read: (path: string, signal: AbortSignal) => Promise<unknown>,
  { namespace, name }: WorkerPoolRef, signal: AbortSignal): Promise<ObservedWorkerPool> {
  const resource = await read(`/apis/ate.dev/v1alpha1/namespaces/${encodeURIComponent(namespace)}/workerpools/${encodeURIComponent(name)}`, signal) as
    { metadata?: { uid?: string; name?: string; namespace?: string }; spec?: { replicas?: number }; status?: { readyReplicas?: number } } | null;
  if (resource?.metadata?.namespace !== namespace || resource.metadata.name !== name || !resource.metadata.uid) {
    throw new Error("Kubernetes did not return the configured WorkerPool");
  }
  return { namespace, name, uid: resource.metadata.uid, desiredReplicas: resource.spec?.replicas ?? null, readyReplicas: resource.status?.readyReplicas ?? null };
}
