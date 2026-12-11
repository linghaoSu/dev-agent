import { Prisma, type PrismaClient } from "@prisma/client";
import type { AxClient } from "@ci-agent/runner/src/ax/client.ts";
import type { WorkerActorAssignment } from "@ci-agent/runner/src/ax/substrate-worker-pools.ts";
import { originalOrdinaryActor } from "./task/ax-ordinary-stop-evidence.ts";
import { taskAxSandboxIncarnation, taskAxSandboxPinnedActorUid, taskAxSandboxRef } from "./task/sandbox.ts";
import { taskAxControlledActor } from "./task/task-controlled-backend.ts";
import type { AssignmentLink, AssignmentTaskLink } from "./worker-pool-snapshot.ts";

interface Candidate extends AssignmentTaskLink { payload: unknown; privateReviewQuestion: boolean; sandboxName: string }

/** Resolve live assignments using durable Task launch identity, then gate project details per viewer. */
export async function findAxWorkerTaskLinks(input: {
  db: Pick<PrismaClient, "$queryRaw">;
  client: Pick<AxClient, "getTask">;
  canReadProject(projectId: number): Promise<boolean>;
  assignments: WorkerActorAssignment[];
  signal: AbortSignal;
}): Promise<Map<string, AssignmentLink>> {
  const links = new Map<string, AssignmentLink>();
  const items = input.assignments.filter(item => /^ci-agent-[0-9a-f]{40}$/.test(item.actor.name));
  const names = [...new Set(items.map(item => item.actor.name))];
  if (!names.length) return links;
  const rows = await input.db.$queryRaw<Candidate[]>(Prisma.sql`
    SELECT id, "projectId", "mergeRequestIid", "projectPath", "privateReviewQuestion", "payloadJson" AS payload,
      "triggerActorJson" ->> 'username' AS "triggeredBy", "runnerExecutionJson" #>> '{execution,executionId}' AS "executionId",
      "payloadJson" #>> '{runnerSandbox,name}' AS "sandboxName"
    FROM "Task"
    WHERE "payloadJson" #>> '{runnerSandbox,name}' IN (${Prisma.join(names)})
    LIMIT ${names.length * 2 + 1}
  `);
  if (rows.length > names.length * 2) return links;
  const candidates = new Map<string, Candidate | null>();
  for (const row of rows) candidates.set(row.sandboxName, candidates.has(row.sandboxName) ? null : row);
  const projectAccess = new Map<number, boolean>();
  for (const item of items) {
    input.signal.throwIfAborted();
    const candidate = candidates.get(item.actor.name);
    if (!candidate || candidate.privateReviewQuestion || !await matchesActor(candidate, item, input.client, input.signal)) continue;
    if (!projectAccess.has(candidate.projectId)) projectAccess.set(candidate.projectId, await input.canReadProject(candidate.projectId));
    links.set(item.actorUid, projectAccess.get(candidate.projectId) ? {
      id: candidate.id, projectId: candidate.projectId, mergeRequestIid: candidate.mergeRequestIid,
      ...(candidate.projectPath ? { projectPath: candidate.projectPath } : {}),
      ...(candidate.triggeredBy ? { triggeredBy: candidate.triggeredBy } : {}),
      ...(candidate.executionId ? { executionId: candidate.executionId } : {}),
    } : "hidden");
  }
  return links;
}

async function matchesActor(candidate: Candidate, item: WorkerActorAssignment, client: Pick<AxClient, "getTask">, signal: AbortSignal): Promise<boolean> {
  try {
    const ref = taskAxSandboxRef(candidate);
    if (ref.atespace !== item.actor.atespace || ref.name !== item.actor.name) return false;
    const controlled = taskAxControlledActor(candidate);
    if (controlled) return controlled.ref.atespace === ref.atespace && controlled.ref.name === ref.name && controlled.actorUid === item.actorUid;
    const pinned = taskAxSandboxPinnedActorUid(candidate);
    if (pinned) return pinned === item.actorUid;
    const incarnation = taskAxSandboxIncarnation(candidate);
    if (!incarnation) return false;
    const live = await client.getTask(ref, signal);
    return live?.status?.phase === "Running" && originalOrdinaryActor(live, { ref, incarnation })?.actorUid === item.actorUid;
  } catch {
    return false;
  }
}
