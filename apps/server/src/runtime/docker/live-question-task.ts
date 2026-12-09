import type { Task } from "@ci-agent/shared";
import type { PrismaClient } from "@prisma/client";
import { DOCKER_LIVE_QUESTION_EXECUTION_KEY, DOCKER_LIVE_QUESTION_KEY, DOCKER_LIVE_TURN_APPROVAL_KEY, readAxLiveQuestionRequest } from "../../review-question/public-task.ts";
import { dockerSessionWorkspaceKey } from "./credential-reservation.ts";
import { nativeCredentialKey } from "../native-credential-key.ts";
import type { rootedDockerTurn } from "./live-question-note.ts";

export interface DockerLiveQuestionPin {
  sourceTaskId: string;
  sessionId: string;
  approvalId: string;
  digest: string;
  noteId: number;
  noteDigest: string;
  gitlabUserId: number;
  credentialId: string;
}

export function readDockerLiveQuestionPin(task: Task): DockerLiveQuestionPin | undefined {
  if (task.privateReviewQuestion || task.trigger !== "SESSION_ASK" || task.agent !== "codex" || task.command?.kind !== "ask") return;
  const request = readAxLiveQuestionRequest(task.command.message);
  const pin = (task.payload as Record<string, unknown> | undefined)?.[DOCKER_LIVE_QUESTION_KEY] as Partial<DockerLiveQuestionPin> | undefined;
  if (!request || pin?.approvalId !== request.turnId || typeof pin.sourceTaskId !== "string" || !pin.sourceTaskId ||
      typeof pin.sessionId !== "string" || !pin.sessionId || typeof pin.credentialId !== "string" || !pin.credentialId ||
      typeof pin.gitlabUserId !== "number" || !Number.isSafeInteger(pin.gitlabUserId) || pin.gitlabUserId <= 0 ||
      pin.gitlabUserId !== task.triggerActor?.gitlabUserId || typeof pin.noteId !== "number" || !Number.isSafeInteger(pin.noteId) || pin.noteId <= 0 ||
      ![pin.digest, pin.noteDigest].every(value => typeof value === "string" && /^[0-9a-f]{64}$/.test(value))) return;
  return pin as DockerLiveQuestionPin;
}

export interface DockerLiveQuestionExecution {
  phase: "planned" | "bound" | "answered";
  attemptId: string;
  engineId: string;
  imageId: string;
  inputSha256: string;
  containerId?: string;
}

export function readDockerLiveQuestionExecution(task: Task): DockerLiveQuestionExecution | undefined {
  const value = (task.payload as Record<string, unknown> | undefined)?.[DOCKER_LIVE_QUESTION_EXECUTION_KEY] as Partial<DockerLiveQuestionExecution> | undefined;
  if (!value || (value.phase !== "planned" && value.phase !== "bound" && value.phase !== "answered") ||
      typeof value.attemptId !== "string" || !/^[0-9a-f]{32}$/.test(value.attemptId) ||
      typeof value.engineId !== "string" || !value.engineId || typeof value.imageId !== "string" || !/^sha256:[0-9a-f]{64}$/.test(value.imageId) ||
      typeof value.inputSha256 !== "string" || !/^[0-9a-f]{64}$/.test(value.inputSha256) ||
      (value.phase !== "planned" && (typeof value.containerId !== "string" || !/^[0-9a-f]{64}$/.test(value.containerId)))) return;
  return value as DockerLiveQuestionExecution;
}

/** The final answer and its exact removed-container receipt settle together. */
export async function checkpointDockerLiveQuestion(db: PrismaClient, input: { task: Task; runOwner: string; pin: DockerLiveQuestionPin;
  source: NonNullable<ReturnType<typeof rootedDockerTurn>>; expected?: DockerLiveQuestionExecution;
  next: DockerLiveQuestionExecution; answer?: string }): Promise<boolean> {
  const { task, runOwner, pin, source, expected, next, answer } = input;
  const { sessionId, sessionCreatedAt, engineId, imageId, containerId, attemptId } = source;
  const sourceExecution = JSON.stringify({ sessionId, sessionCreatedAt, engineId, imageId, containerId });
  if ((next.phase === "answered") !== Boolean(answer)) return false;
  return db.$transaction(async tx => {
    const changed = await tx.$executeRaw`
      WITH source AS MATERIALIZED (
        SELECT s.id FROM "AgentSession" s JOIN "Task" origin ON origin.id = s."taskId"
        JOIN "AxCredentialReservation" r ON r."taskId" = s."taskId"
        JOIN "AgentCredential" c ON c.id = ${pin.credentialId}
        WHERE s.id = ${sessionId} AND s."taskId" = ${pin.sourceTaskId} AND s."createdAt" = ${new Date(sessionCreatedAt)}
          AND s."gitlabUserId" = ${pin.gitlabUserId} AND s.status = 'OPEN' AND s."expiresAt" > (clock_timestamp() AT TIME ZONE 'UTC')
          AND r.key IN (${nativeCredentialKey("codex", pin.credentialId)}, ${dockerSessionWorkspaceKey(attemptId)}) AND r.backend = 'docker' AND r."attemptId" = ${attemptId}
          AND r."executionJson" = ${sourceExecution}::jsonb AND c."ownerGitlabUserId" = ${pin.gitlabUserId}
          AND c.agent = 'codex' AND c.method = 'oauth' AND c."disabledReason" IS NULL
          AND origin."payloadJson"->(${DOCKER_LIVE_TURN_APPROVAL_KEY}::text) = ${JSON.stringify(source)}::jsonb
        FOR UPDATE OF s, r, c, origin
      )
      UPDATE "Task" t SET "payloadJson" = jsonb_set(t."payloadJson", ARRAY[${DOCKER_LIVE_QUESTION_EXECUTION_KEY}::text], ${JSON.stringify(next)}::jsonb)
      FROM "MergeRequestLifecycle" m, source
      WHERE t.id = ${task.id} AND t.trigger = 'SESSION_ASK' AND t.agent = 'codex' AND t.status = 'RUNNING'
        AND t."runOwner" = ${runOwner} AND t."runClaimUntil" > (clock_timestamp() AT TIME ZONE 'UTC')
        AND t."projectId" = m."projectId" AND t."mergeRequestIid" = m."mergeRequestIid"
        AND t.generation = m.generation AND t."headSha" = m."headSha" AND m.status = 'OPEN'
        AND t."payloadJson"->(${DOCKER_LIVE_QUESTION_KEY}::text) = ${JSON.stringify(pin)}::jsonb
        AND t."payloadJson"->(${DOCKER_LIVE_QUESTION_EXECUTION_KEY}::text) IS NOT DISTINCT FROM ${expected ? JSON.stringify(expected) : null}::jsonb
    `;
    if (changed !== 1) return false;
    if (answer) await tx.agentLog.create({ data: { taskId: task.id, stream: "stdout",
      message: JSON.stringify({ type: "item.completed", item: { id: "approved-live-answer", type: "agent_message", text: answer } }) } });
    return true;
  });
}
