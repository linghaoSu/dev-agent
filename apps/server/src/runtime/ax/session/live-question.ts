import type { Prisma, PrismaClient } from "@prisma/client";
import type { AxLiveQuestionScope } from "../../../ports/interactive-session-runtime.ts";
import { AX_LIVE_QUESTION_DISPATCH_KEY, type AxPublicMrQuestion } from "../../../review-question/public-task.ts";
import { databaseClock } from "../../../prisma-store.ts";
import { axSessionExecutionId, lockOwnedAxSessionRuntime, readAxSessionCheckpoint } from "./runtime.ts";

type LiveQuestionClaim = {
  db: PrismaClient;
  taskId: string;
  runOwner: string;
  scope: AxLiveQuestionScope;
  sessionRunOwner: string;
};

/** Persist the dispatch intent or its single public answer under both live claims. */
export async function checkpointAxLiveQuestion(input: LiveQuestionClaim, answer?: string): Promise<boolean> {
  const { db, taskId, runOwner, scope, sessionRunOwner } = input;
  return db.$transaction(async tx => {
    const now = await databaseClock(tx);
    const row = await tx.task.findFirst({ where: { id: taskId, status: "RUNNING", runOwner, runClaimUntil: { gt: now } } });
    if (!row || row.trigger !== "SESSION_ASK" || row.agent !== "codex" || row.projectId !== scope.projectId ||
        row.mergeRequestIid !== scope.mergeRequestIid || row.generation !== scope.generation || row.headSha !== scope.headSha) return false;
    const payload = row.payloadJson as Record<string, Prisma.InputJsonValue> | null;
    const phase = payload?.[AX_LIVE_QUESTION_DISPATCH_KEY];
    const pin = payload?.axPublicMrQuestion as Partial<AxPublicMrQuestion> | undefined;
    if (!payload || (answer === undefined ? phase !== undefined : phase !== runOwner) || pin?.reviewTaskId !== scope.taskId ||
        pin.gitlabUserId !== scope.gitlabUserId || pin.credentialId !== scope.credentialId ||
        pin.liveSelection?.sessionId !== scope.sessionId || pin.liveSelection.turnId !== scope.turnId) return false;
    const { runtime } = await lockOwnedAxSessionRuntime(tx, { taskId: scope.taskId, sessionId: scope.sessionId,
      gitlabUserId: scope.gitlabUserId, runOwner: sessionRunOwner }, true);
    const saved = readAxSessionCheckpoint(runtime.checkpointJson);
    if (saved.phase !== "running" || !saved.processId ||
        saved.execution.executionId !== axSessionExecutionId(scope.sessionId, scope.gitlabUserId, "agent")) return false;
    const lifecycle = await tx.mergeRequestLifecycle.findFirst({ where: { projectId: scope.projectId,
      mergeRequestIid: scope.mergeRequestIid, generation: scope.generation, status: "OPEN", headSha: scope.headSha }, select: { key: true } });
    if (!lifecycle) return false;
    await tx.task.update({ where: { id: taskId }, data: { payloadJson: {
      ...payload, [AX_LIVE_QUESTION_DISPATCH_KEY]: answer === undefined ? runOwner : "answered",
    } } });
    if (answer !== undefined) await tx.agentLog.create({ data: { taskId, stream: "stdout",
      message: JSON.stringify({ type: "item.completed", item: { id: "approved-live-answer", type: "agent_message", text: answer } }) } });
    const current = await databaseClock(tx);
    if (!row.runClaimUntil || row.runClaimUntil <= current || runtime.runClaimUntil <= current) throw new Error("AX public question claim expired");
    return true;
  }, { isolationLevel: "Serializable" });
}
