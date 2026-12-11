/** A durable operator hold is never a worker lease or a TaskControl coordinator. */
export const AX_WORKER_STOP_OWNER_PREFIX = "ax-worker-stop-";

export function isAxWorkerStopOwner(owner: string | null | undefined): boolean {
  return owner?.startsWith(AX_WORKER_STOP_OWNER_PREFIX) ?? false;
}
