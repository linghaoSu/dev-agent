import { isNonZeroAxUuid } from "@ci-agent/runner/src/ax/client.ts";
import type { SubstrateWorkerPoolReader, WorkerActorAssignment } from "@ci-agent/runner/src/ax/substrate-worker-pools.ts";

export interface WorkerPoolRef { namespace: string; name: string }
export interface ObservedWorkerPool extends WorkerPoolRef {
  uid: string; desiredReplicas: number | null; readyReplicas: number | null; resourceVersion?: string;
}
export interface AssignmentTaskLink {
  id: string; projectId: number; mergeRequestIid: number | null; projectPath?: string; triggeredBy?: string; executionId?: string;
}
export type AssignmentLink = AssignmentTaskLink | "hidden";

export interface WorkerPoolSnapshotSource {
  /** Fixed deployment configuration. Requests cannot supply their own pool scope. */
  pools: readonly WorkerPoolRef[];
  atespace: string;
  scaleLimits?: ReadonlyMap<string, number>;
  getPool(ref: WorkerPoolRef, signal: AbortSignal): Promise<ObservedWorkerPool>;
  substrate: Pick<SubstrateWorkerPoolReader, "listWorkers" | "listAssignments">;
  /** Only return a visible current Task with an exact, unique Actor incarnation. */
  findTasks(assignments: WorkerActorAssignment[], signal: AbortSignal): Promise<ReadonlyMap<string, AssignmentLink>>;
}

function assignmentDate(assignment: WorkerActorAssignment): string | null {
  const time = assignment.metadata?.createTime;
  if (!time || !/^-?\d+$/.test(time.seconds) || !Number.isInteger(time.nanos) || time.nanos < 0 || time.nanos >= 1_000_000_000) return null;
  const date = new Date(Number(time.seconds) * 1000 + Math.floor(time.nanos / 1_000_000));
  return Number.isNaN(date.valueOf()) ? null : date.toISOString();
}

export async function readAxWorkerPoolSnapshot(source: WorkerPoolSnapshotSource) {
  const signal = AbortSignal.timeout(12_000);
  const pools = new Map(source.pools.map(pool => [`${pool.namespace}/${pool.name}`, pool]));
  if (pools.size !== source.pools.length || pools.size > 12) throw new Error("Invalid AX WorkerPool scope");
  if (!pools.size) return { observedAt: new Date().toISOString(), pools: [] };
  const [observedPools, registrations] = await Promise.all([
    Promise.all([...pools.values()].map(pool => source.getPool(pool, signal))),
    source.substrate.listWorkers(signal),
  ]);

  const workers = registrations.filter(worker => pools.has(`${worker.workerNamespace}/${worker.workerPool}`));
  const workerNames = new Set<string>();
  for (const worker of workers) {
    const name = worker.metadata?.name;
    if (!name || workerNames.has(name) || !isNonZeroAxUuid(worker.metadata.uid) || !isNonZeroAxUuid(worker.workerPodUid)) {
      throw new Error("AX Worker registration was unconfirmed");
    }
    workerNames.add(name);
  }
  const byWorker = new Map<string, WorkerActorAssignment[]>();
  const actorOccurrences = new Map<string, number>();
  for (let i = 0; i < workers.length; i += 8) {
    await Promise.all(workers.slice(i, i + 8).map(async worker => {
      const assignments = await source.substrate.listAssignments(worker, signal);
      for (const assignment of assignments) {
        if (assignment.occupancyOnly) continue;
        if (!isNonZeroAxUuid(assignment.actorUid) || !assignment.actor?.atespace || !assignment.actor.name) {
          throw new Error("AX Actor assignment was unconfirmed");
        }
        actorOccurrences.set(assignment.actorUid, (actorOccurrences.get(assignment.actorUid) ?? 0) + 1);
      }
      byWorker.set(worker.metadata.name, assignments);
    }));
  }

  const linkable = [...byWorker.values()].flat().filter(item => !item.occupancyOnly && item.actor.atespace === source.atespace && actorOccurrences.get(item.actorUid) === 1);
  const links = await source.findTasks(linkable, signal);

  const rows = [];
  for (const [index, pool] of [...pools.values()].entries()) {
    const observed = observedPools[index];
    if (!observed || observed.namespace !== pool.namespace || observed.name !== pool.name || !isNonZeroAxUuid(observed.uid) ||
        [observed.desiredReplicas, observed.readyReplicas].some(count => count !== null && (!Number.isSafeInteger(count) || count < 0))) {
      throw new Error("AX WorkerPool identity was unconfirmed");
    }
    const members = [];
    for (const worker of workers.filter(item => item.workerNamespace === pool.namespace && item.workerPool === pool.name)) {
      const items = byWorker.get(worker.metadata.name)!;
      const assignments = [];
      for (const item of items) {
        if (item.occupancyOnly || item.actor.atespace !== source.atespace) continue;
        const link = links.get(item.actorUid);
        assignments.push({ actorId: item.actorUid, createdAt: assignmentDate(item), task: link === "hidden" ? null : link ?? null,
          ...(link === "hidden" ? { taskAccess: "hidden" as const } : {}) });
      }
      const state = worker.status?.state === 1 ? "active" as const : worker.status?.state === 2 ? "draining" as const : null;
      const ready = state === null ? null : state === "active";
      members.push({ id: worker.metadata.uid, name: worker.metadata.name, state, ready,
        available: ready === null ? null : ready && items.length === 0, assignmentCount: items.length, assignments });
    }
    const completeReadiness = members.every(member => member.ready !== null);
    const maxReplicas = source.scaleLimits?.get(`${pool.namespace}/${pool.name}`);
    const scale = maxReplicas !== undefined && observed.desiredReplicas !== null && Boolean(observed.resourceVersion);
    rows.push({ id: observed.uid, name: observed.name, namespace: observed.namespace, desiredReplicas: observed.desiredReplicas, readyReplicas: observed.readyReplicas,
      registeredWorkers: members.length, schedulableWorkers: completeReadiness ? members.filter(member => member.ready).length : null,
      freeWorkers: completeReadiness ? members.filter(member => member.available).length : null,
      occupiedWorkers: members.filter(member => member.assignmentCount > 0).length,
      ...(scale ? { maxReplicas, scaleResourceVersion: observed.resourceVersion } : {}),
      workers: members, capabilities: { scale, stop: false } });
  }
  return { observedAt: new Date().toISOString(), pools: rows };
}
