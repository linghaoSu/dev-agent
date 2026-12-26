import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { get } from "node:https";
import { dirname, join } from "node:path";
import type { ConnectionOptions } from "node:tls";
import { z } from "zod";
import type { PrismaClient } from "@prisma/client";
import type { TaskStore } from "../../store.ts";
import type { SubstrateControlClient } from "@ci-agent/runner/src/substrate/control.ts";
import type { parseSubstrateCleanupConfig } from "./actor-reaper.ts";

const count = z.number().int().safe().nonnegative();
const name = z.string().min(1).max(253);
// Native WorkerPool names are DNS names. A display label spanning several
// pools cannot stand in for a native name, even if the membership is absent.
const poolName = name.regex(/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/);
const resources = z.object({ cpuMillicores: count, memoryBytes: count, actors: count });
const observation = z.object({
  atespace: name, observedAt: z.string().datetime(),
  pool: z.object({ name, namespace: name, uid: z.string().uuid(), desiredReplicas: count, readyReplicas: count }),
  pools: z.array(z.object({
    name: poolName, uid: z.string().uuid(), namespace: name.optional(), desired: count, ready: count,
  })).min(1).max(256).optional(),
  workers: z.array(z.object({
    name, uid: z.string().uuid(), podUid: z.string().uuid(), node: name, pool: poolName.optional(),
    state: z.enum(["WORKER_STATE_ACTIVE", "WORKER_STATE_DRAINING", "WORKER_STATE_UNAVAILABLE"]),
    capacity: resources, allocated: resources, labels: z.record(z.string(), z.string()).optional(),
    reserved: resources.optional(),
  })).max(256),
});

export type WorkerObservation = z.infer<typeof observation>;

function poolMembership({ pool, pools, workers }: WorkerObservation) {
  if (!pools) {
    poolName.parse(pool.name);
    if (workers.some(worker => worker.pool !== undefined)) throw new Error("Incomplete WorkerPool observation");
    return;
  }
  const members = new Map(pools.map(member => [member.name, member.uid]));
  if (members.size !== pools.length || new Set(members.values()).size !== pools.length
    || pools.some(member => member.namespace !== undefined && member.namespace !== pool.namespace)
    || workers.some(worker => !worker.pool || !members.has(worker.pool))) {
    throw new Error("Invalid WorkerPool membership");
  }
  return members;
}

type Run = { state: string; runId: string; actorName: string; actorUid: string | null; taskId: string; sessionId: string | null;
  templateName: string; templateSpace: string; revision: number; createdAt: Date };

interface TemplateRequest {
  resources: { cpuMillicores?: number | null; memoryBytes?: number | null };
  workerSelector: Record<string, string>;
}
type Templates = Record<string, TemplateRequest | undefined>;

function templateEstimates(templates: Templates, labels: Record<string, string> | undefined,
  available: z.infer<typeof resources> | null) {
  return Object.entries(templates).flatMap(([name, template]) => {
    if (!template) return [];
    const cpuMillicores = template.resources.cpuMillicores ?? null;
    const memoryBytes = template.resources.memoryBytes ?? null;
    const matches = labels && Object.entries(template.workerSelector).every(([key, value]) => labels[key] === value);
    const cpuSlots = cpuMillicores && cpuMillicores > 0 && available ? Math.floor(available.cpuMillicores / cpuMillicores) : Infinity;
    const memSlots = memoryBytes && memoryBytes > 0 && available ? Math.floor(available.memoryBytes / memoryBytes) : Infinity;
    const slots = !available || matches === undefined ? null : !matches ? 0 :
      Math.min(available.actors, cpuSlots, memSlots);
    return [{ name, request: { cpuMillicores, memoryBytes }, slots }];
  });
}

interface Inputs {
  templates?: Templates;
  atespace: string;
  read(): Promise<unknown>;
  runs(): Promise<Run[]>;
  control: Pick<SubstrateControlClient, "getActor" | "getActorTemplate">;
  store: Pick<TaskStore, "getTask" | "getSession">;
}

/** Only the validated Control host:port can publish this read-only snapshot.
 * Token deployments keep their local file and never forward the token. */
export function workerPoolReader(connection: Omit<ReturnType<typeof parseSubstrateCleanupConfig>, "atespace">): Inputs["read"] | undefined {
  const { address, authority, tokenFile, caFile, certFile, keyFile } = connection;
  if (tokenFile) return async () => JSON.parse(await readFile(join(dirname(tokenFile), "worker-pool.json"), "utf8")) as unknown;
  if (!caFile || !certFile || !keyFile) return;
  const separator = address.lastIndexOf(":");
  const hostname = address.slice(0, separator).replace(/^\[|\]$/g, "");
  const port = Number(address.slice(separator + 1));
  return async () => {
    const signal = AbortSignal.timeout(3_000);
    const [ca, cert, key] = await Promise.all([readFile(caFile, { signal }), readFile(certFile, { signal }), readFile(keyFile, { signal })]);
    const tls = { ca, cert, key, rejectUnauthorized: true, ALPNProtocols: ["http/1.1"] } satisfies ConnectionOptions;
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      get({ hostname, port, path: "/internal/worker-pool", agent: false, signal, ...tls,
        ...(authority && { servername: authority, headers: { host: authority } }),
      }, resolve).on("error", reject);
    });
    if (response.statusCode !== 200) {
      response.destroy();
      throw new Error("Worker observation unavailable");
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of response) {
      bytes += chunk.length;
      if (bytes > 1024 * 1024) throw new Error("Worker observation too large");
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  };
}

/** Never grant global Substrate viewer to the application. Only its scoped Actors are queried live. */
export function workerPoolSource(atespace: string, read: Inputs["read"],
  db: Pick<PrismaClient, "substrateActorRun">, control: Inputs["control"], store: TaskStore, templates: Templates) {
  return {
    atespace, control, store, read,
    templates: Object.fromEntries(Object.entries(templates).map(([name, spec]) =>
      [name, spec && { resources: spec.resources, workerSelector: spec.workerSelector }] as const)),
    runs: () => db.substrateActorRun.findMany({
      where: { atespace, actorUid: { not: null }, state: { in: ["starting", "running", "cleanup"] } },
      select: { state: true, runId: true, actorName: true, actorUid: true, taskId: true, sessionId: true, templateName: true,
        templateSpace: true, revision: true, createdAt: true }, take: 501,
    }),
  };
}

export async function inspectWorker(source: Inputs, run: Run, signal: AbortSignal) {
  const actor = await source.control.getActor({ atespace: source.atespace, name: run.actorName }, signal);
  const assignment = actor?.status.workerAssignment;
  if (!actor || actor.metadata.uid !== run.actorUid || actor.metadata.atespace !== source.atespace ||
    actor.metadata.name !== run.actorName || !assignment?.worker?.name || !assignment.workerPodUid ||
    actor.actorTemplate.name !== run.templateName || actor.actorTemplate.atespace !== run.templateSpace) return;
  return { actor, assignment };
}

export type WorkerStopAction = { taskId: string; projectId: number; claim: string; session?: { id: string; createdAt: string; userId: number } };

export async function workerPoolView(source: Inputs, canRead: (projectId: number) => Promise<boolean>,
  observe?: (key: string, action: WorkerStopAction) => void) {
  const snapshot = observation.parse(await source.read());
  if (snapshot.atespace !== source.atespace ||
    new Set(snapshot.workers.map(item => item.podUid)).size !== snapshot.workers.length ||
    new Set(snapshot.workers.map(item => item.uid)).size !== snapshot.workers.length) {
    throw new Error("Invalid Worker scope");
  }
  const members = poolMembership(snapshot);
  const age = Date.now() - Date.parse(snapshot.observedAt);
  const stale = age > 120_000 || age < -5_000;
  const runs = stale ? [] : await source.runs();
  if (runs.length > 500) throw new Error("Incomplete Actor listing");
  const signal = AbortSignal.timeout(12_000);
  const inspect = async (run: Run) => {
    const task = await source.store.getTask(run.taskId);
    if (!task || task.privateReviewQuestion || !await canRead(task.project.id)) return;
    const current = await inspectWorker(source, run, signal);
    if (!current) return;
    const { actor, assignment } = current;
    const worker = snapshot.workers.find(item => item.name === assignment.worker?.name && item.podUid === assignment.workerPodUid);
    if (!worker || (worker.pool ?? snapshot.pool.name) !== assignment.workerPool ||
      snapshot.pool.namespace !== assignment.workerNamespace) return;
    const template = await source.control.getActorTemplate(actor.actorTemplate, signal);
    const limits = template?.resources?.limits;
    const session = run.sessionId && await source.store.getSession(run.taskId);
    if (run.sessionId && (!session || session.id !== run.sessionId)) return;
    const action: WorkerStopAction = { taskId: run.taskId, projectId: task.project.id, claim: task.runOwner ?? "" };
    if (session && session.gitlabUserId && session.status === "OPEN") {
      action.session = { id: session.id, userId: session.gitlabUserId, createdAt: session.createdAt };
    }
    // The opaque value binds an observation, never grants access. Recompute it after authorization.
    // A clean revert can reuse generation zero on the same worker. v1.1 identifies each activation.
    const canStop = run.state === "running" && actor.status.state === 2 && count.safeParse(actor.status.lastAssignedGeneration).success &&
      (run.sessionId ? !!action.session : task.status === "RUNNING" && !!task.runOwner && run.runId === task.id);
    const member = members ? [assignment.workerNamespace, assignment.workerPool, members.get(assignment.workerPool)] : [];
    const stopKey = canStop ? createHash("sha256").update(JSON.stringify([snapshot.pool.uid, ...member, worker.uid, worker.podUid,
      actor.metadata.uid, actor.status.lastAssignedGeneration, run.revision, run.runId, action,
      ...(assignment.actorActivationUid ? [assignment.actorActivationUid] : [])])).digest("hex") : undefined;
    if (stopKey) observe?.(stopKey, action);
    return { stopKey, workerUid: worker.uid, actorUid: actor.metadata.uid, runId: run.runId, revision: run.revision,
      generation: actor.status.lastAssignedGeneration, state: actor.status.state, sessionId: run.sessionId,
      request: limits ? {
        cpuMillicores: limits.cpuMillicores && limits.cpuMillicores !== "0" ? count.parse(Number(limits.cpuMillicores)) : null,
        memoryBytes: limits.memoryBytes && limits.memoryBytes !== "0" ? count.parse(Number(limits.memoryBytes)) : null,
      } : null,
      createdAt: run.createdAt.toISOString(), task: { id: task.id, trigger: task.trigger, status: task.status,
        projectId: task.project.id, projectPath: task.project.pathWithNamespace, mergeRequestIid: task.mergeRequest?.iid,
        owner: session ? session.gitlabUsername : task.triggerActor?.username } };
  };
  const assignments: NonNullable<Awaited<ReturnType<typeof inspect>>>[] = [];
  for (let i = 0; i < runs.length; i += 8) {
    signal.throwIfAborted();
    for (const row of await Promise.all(runs.slice(i, i + 8).map(inspect))) if (row) assignments.push(row);
  }
  return { observedAt: snapshot.observedAt, stale, pool: snapshot.pool, workers: snapshot.workers.map(worker => {
    const { labels, pool: _pool, ...publicWorker } = worker;
    const { capacity, allocated, reserved } = worker;
    const remaining = (key: keyof typeof capacity) => Math.max(0, capacity[key] - allocated[key] - (reserved?.[key] ?? 0));
    const linked = assignments.filter(row => row.workerUid === worker.uid);
    const inconsistent = linked.length > allocated.actors
      || linked.reduce((sum, row) => sum + (row.request?.cpuMillicores ?? 0), 0) > allocated.cpuMillicores
      || linked.reduce((sum, row) => sum + (row.request?.memoryBytes ?? 0), 0) > allocated.memoryBytes;
    const available = stale || worker.state !== "WORKER_STATE_ACTIVE" || inconsistent ? null : {
      actors: remaining("actors"), cpuMillicores: remaining("cpuMillicores"), memoryBytes: remaining("memoryBytes"),
    };
    return { ...publicWorker, assignments: linked, available, templates: templateEstimates(source.templates ?? {}, labels, available) };
  }) };
}

export type NativeWorkers = Inputs;
