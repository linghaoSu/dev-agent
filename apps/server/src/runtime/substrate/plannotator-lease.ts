import { createHash, randomUUID } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import { substrateActorName, type ActorRunPlan } from "./actor-service.ts";

export interface PlanActorScope {
  projectId: number;
  gitlabUserId: number;
  artifactId: string;
  planHash: string;
}

function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** A namespaced ownership key, not a Task or session. No document, credential or ephemeral capability. */
export function planActorKey(atespace: string, scope: PlanActorScope) {
  const { projectId, gitlabUserId, artifactId, planHash } = scope;
  if (![projectId, gitlabUserId].every(n => Number.isSafeInteger(n) && n > 0) ||
      !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(artifactId) || !/^[0-9a-f]{64}$/.test(planHash)) {
    throw new Error("Invalid plan editor identity");
  }
  return "plan-editor:" + digest([atespace, projectId, gitlabUserId, artifactId, planHash]);
}

type Database = Pick<PrismaClient, "$transaction" | "$queryRaw">;
const now = Prisma.sql`(clock_timestamp() AT TIME ZONE 'UTC')`;

// A cold pull can exceed 150s, before the editor channel has opened. Give
// the owner time to abort and begin cleanup before another process retires it.
export const PLAN_STARTUP_MS = 240_000;
const STARTUP_LEASE_MS = PLAN_STARTUP_MS + 15_000;

// All predicates use database time. Recheck after the sweeper has selected its candidate:
// the process may have renewed since the initial non-locking scan.
export const activePlanEditor = Prisma.sql`
  run."taskId" LIKE 'plan-editor:%' AND run."sessionId" IS NULL AND run."reviewScope" IS NULL
  AND ((run.state IN ('planned', 'creating', 'policy', 'starting') AND run."createdAt" > ${now} - ${STARTUP_LEASE_MS}::double precision * interval '1 millisecond')
    OR (run.state = 'running' AND run."updatedAt" > ${now} - interval '30 seconds'
        AND run."createdAt" > ${now} - interval '30 minutes'))
`;

/** Reserve before sending CreateActor. No external calls while holding the key lock.
 * Expired attempts become cleanup work before a new name is assigned. The old actor
 * and its in-memory capability are never adopted by the replacement process. */
export async function reservePlanEditor(db: Database, scope: PlanActorScope, actorTemplate: ActorRunPlan["actorTemplate"],
  templateVersion: string): Promise<{ plan: ActorRunPlan; retired: string[] }> {
  const { atespace } = actorTemplate;
  const taskId = planActorKey(atespace, scope);
  const runId = randomUUID();
  const plan = { atespace, taskId, runId, actorTemplate, templateVersion, targetSha: scope.planHash, rules: [] };
  return db.$transaction(async tx => {
    await tx.$queryRaw`SELECT 1::int FROM pg_advisory_xact_lock(hashtextextended(${taskId}, 0))`;
    const rows = await tx.$queryRaw<{ runId: string; active: boolean }[]>(Prisma.sql`
      SELECT run."runId", (${activePlanEditor}) AS active FROM "SubstrateActorRun" run
      WHERE run."taskId" = ${taskId} AND run.atespace = ${atespace} AND run.state NOT IN ('cleanup','released')
      FOR UPDATE
    `);
    if (rows.some(row => row.active)) throw new Error("Plan editor is busy");
    const retired = rows.map(row => row.runId);
    if (retired.length) {
      await tx.$executeRaw(Prisma.sql`
        UPDATE "SubstrateActorRun" SET state = (CASE WHEN state = 'planned' THEN 'released' ELSE 'cleanup' END)::"SubstrateActorRunState",
          revision = revision + 1, "updatedAt" = ${now} WHERE "runId" IN (${Prisma.join(retired)})
      `);
    }
    // The normal Actor service verifies the complete reservation including the empty-policy digest.
    await tx.substrateActorRun.create({ data: {
      runId, taskId, atespace, actorName: substrateActorName(runId), templateName: actorTemplate.name,
      templateSpace: atespace, templateVersion, targetSha: scope.planHash, planHash: digest(plan.rules),
    } });
    return { plan, retired };
  });
}

/** Called after RUNNING has been read from the control plane and while this process holds the capability. */
export async function renewPlanEditor(db: Database, plan: ActorRunPlan, actorUid: string): Promise<boolean> {
  const rows = await db.$queryRaw<{ runId: string }[]>(Prisma.sql`
    UPDATE "SubstrateActorRun" run SET "updatedAt" = ${now}, state = 'running', revision = revision + 1
    WHERE run."runId" = ${plan.runId} AND run."taskId" = ${plan.taskId} AND run.atespace = ${plan.atespace}
      AND run."actorUid" = ${actorUid} AND run."templateName" = ${plan.actorTemplate.name}
      AND run."targetSha" = ${plan.targetSha} AND run.state IN ('starting', 'running')
      AND (${activePlanEditor}) RETURNING run."runId"
  `);
  return rows.length === 1;
}
