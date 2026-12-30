import { PROJECT_TOOL_PREPARE_TIMEOUT_MS } from "@ci-agent/runner/src/project-tools.ts";
import { Prisma, type PrismaClient, type TestEgressRequest } from "@prisma/client";
import { z } from "zod";
import { parseTestEgressOrigins } from "../../project-test-egress.ts";
import { previewExecution, type NativePreviewBinding } from "./browser-preview.ts";
import type { SubstrateActorIdentity, SubstrateReviewReceipts } from "./review-receipt.ts";
import type { TestIpConfig } from "./test-ip-intake.ts";

export const testEgressDecision = z.object({ decision: z.enum(["task", "personal", "project", "deny"]) }).strict();
type Actor = { projectId: number; taskId: string; userId: number; canWriteProject: boolean };

function present(row: TestEgressRequest, execution: string | undefined, now: Date) {
  const { id, taskId, projectId, requesterId, origin, createdAt, decision, decidedBy, decidedAt } = row;
  const expiresAt = new Date(createdAt.getTime() + PROJECT_TOOL_PREPARE_TIMEOUT_MS);
  const current = row.execution === execution;
  const status = decision === "deny" ? "denied"
    : decision ? (decision === "task" && !current ? "expired" : "pending_application")
    : current && expiresAt > now ? "pending" : "expired";
  return { id, taskId, projectId, requesterId, origin, createdAt, expiresAt, decision, decidedBy, decidedAt, status };
}

export function createTestEgressRequests(db: Pick<PrismaClient, "$transaction">, receipts: SubstrateReviewReceipts,
  { project, reserved }: TestIpConfig) {
  // Serialize a write with cancellation, actor replacement and final receipt delivery. Recheck the live lease after locking.
  async function current(tx: Prisma.TransactionClient, taskId: string, lock: boolean) {
    const [actor] = await tx.$queryRaw<SubstrateActorIdentity[]>(Prisma.sql`
      SELECT run.atespace, run."actorName" AS name, run."actorUid" AS uid FROM "Task" AS task
      JOIN "SubstrateActorRun" AS run ON run."runId" = task.id AND run."taskId" = task.id
      JOIN "SubstrateReviewReceipt" AS receipt ON receipt."runId" = task.id AND receipt."taskId" = task.id
      WHERE task.id = ${taskId} AND task."projectId" = ${project.id} AND run."actorUid" IS NOT NULL
      ${lock ? Prisma.sql`FOR UPDATE OF task, run, receipt` : Prisma.empty}`);
    if (!actor) return;
    const binding = await receipts.browserPreviewBinding(taskId, actor, [project], true, tx);
    if (binding?.testApiRequester) return previewExecution(taskId, actor, binding);
  }

  async function record(actor: SubstrateActorIdentity, binding: NativePreviewBinding, origins: string[]) {
    if (binding.testApiRequester?.projectId !== project.id) return;
    const requesterId = binding.testApiRequester.gitlabUserId;
    const taskId = binding.taskId;
    const execution = previewExecution(taskId, actor, binding);
    const data = origins.filter(origin => parseTestEgressOrigins([origin], reserved))
      .map(origin => ({ taskId, execution, projectId: project.id, requesterId, origin }));
    if (!data.length) return;
    await db.$transaction(async tx => {
      if (await current(tx, taskId, true) !== execution) return;
      await tx.testEgressRequest.createMany({ data, skipDuplicates: true });
    });
  }

  async function list({ taskId, projectId, userId, canWriteProject }: Actor) {
    if (projectId !== project.id) return [];
    return db.$transaction(async tx => {
      const rows = await tx.testEgressRequest.findMany({
        where: { projectId, taskId, ...(!canWriteProject && { requesterId: userId }) }, orderBy: { createdAt: "asc" },
      });
      if (!rows.length) return [];
      const execution = await current(tx, taskId, false);
      const [clock] = await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
      return rows.map(row => present(row, execution, clock.now));
    });
  }

  async function decide({ taskId, projectId, userId, canWriteProject }: Actor, id: string,
    decision: z.infer<typeof testEgressDecision>["decision"]) {
    if (projectId !== project.id) return 404;
    return db.$transaction(async tx => {
      const row = await tx.testEgressRequest.findFirst({ where: { id, projectId, taskId } });
      if (!row || (!canWriteProject && userId !== row.requesterId)) return 404;
      if (decision === "project" ? !canWriteProject : userId !== row.requesterId) return 403;
      const execution = await current(tx, taskId, true);
      if (execution !== row.execution) return 409;
      const [saved] = await tx.$queryRaw<TestEgressRequest[]>`
        UPDATE "TestEgressRequest" SET decision = ${decision}, "decidedBy" = ${userId},
          "decidedAt" = clock_timestamp() AT TIME ZONE 'UTC'
        WHERE id = ${id} AND decision IS NULL
          AND "createdAt" + ${PROJECT_TOOL_PREPARE_TIMEOUT_MS} * interval '1 millisecond' > (clock_timestamp() AT TIME ZONE 'UTC')
          AND EXISTS (SELECT 1 FROM "Task" WHERE id = ${taskId} AND "runClaimUntil" > (clock_timestamp() AT TIME ZONE 'UTC'))
        RETURNING *`;
      return saved ? present(saved, execution, saved.decidedAt!) : 409;
    });
  }
  return { record, list, decide };
}

export type TestEgressRequests = ReturnType<typeof createTestEgressRequests>;
