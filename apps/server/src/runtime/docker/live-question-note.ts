import type { PrismaTaskStoreClient } from "../../prisma-store.ts";
import { DOCKER_LIVE_TURN_APPROVAL_KEY, DOCKER_SESSION_OPEN_HEAD_KEY } from "../../review-question/public-task.ts";
import type { OpenMergeRequestSession } from "../../store.ts";
import { dockerSessionWorkspaceKey } from "./credential-reservation.ts";
import { nativeCredentialKey } from "../native-credential-key.ts";

type Approval = {
  approvalId: string;
  digest: string;
  turnId: string;
  taskId: string;
  sessionId: string;
  sessionCreatedAt: string;
  gitlabUserId: number;
  credentialId: string;
  attemptId: string;
  engineId: string;
  imageId: string;
  containerId: string;
  projectId: number;
  mergeRequestIid: number;
  generation: number;
  headSha: string;
  noteId?: number;
  noteDigest?: string;
};

export function rootedDockerTurn(source: OpenMergeRequestSession, approvalId: string) {
  const pin = (source.task.payload as Record<string, unknown> | undefined)?.[DOCKER_LIVE_TURN_APPROVAL_KEY] as Partial<Approval> | undefined;
  if (source.task.trigger !== "SESSION_OPEN" || source.task.agent !== "codex" || !source.task.mergeRequest ||
      typeof source.session.gitlabUserId !== "number" || !Number.isSafeInteger(source.task.generation) ||
      pin?.approvalId !== approvalId || typeof pin.credentialId !== "string" || !pin.credentialId ||
      typeof pin.digest !== "string" || !/^[0-9a-f]{64}$/.test(pin.digest) || typeof pin.turnId !== "string" ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(pin.turnId) || pin.taskId !== source.task.id ||
      pin.sessionId !== source.session.id || pin.sessionCreatedAt !== source.session.createdAt ||
      pin.gitlabUserId !== source.session.gitlabUserId || pin.projectId !== source.task.project.id ||
      pin.mergeRequestIid !== source.task.mergeRequest?.iid || pin.generation !== source.task.generation ||
      typeof pin.attemptId !== "string" || !pin.attemptId || typeof pin.engineId !== "string" || !pin.engineId ||
      typeof pin.imageId !== "string" || !/^sha256:[0-9a-f]{64}$/.test(pin.imageId) ||
      typeof pin.containerId !== "string" || !/^[0-9a-f]{64}$/.test(pin.containerId) ||
      typeof pin.headSha !== "string" || !/^[0-9a-f]{40}$/.test(pin.headSha)) return;
  return pin as Approval;
}

export interface DockerLiveTurnNoteInput {
  source: OpenMergeRequestSession;
  approvalId: string;
  noteId: number;
  noteDigest: string;
}

/** An exact note can retry the same reservation after a lost reply. */
export async function bindDockerLiveTurnNote(db: Pick<PrismaTaskStoreClient, "$executeRaw">, input: DockerLiveTurnNoteInput): Promise<boolean> {
  const { source, approvalId, noteId, noteDigest } = input;
  const approval = rootedDockerTurn(source, approvalId);
  if (!db.$executeRaw || !approval || !Number.isSafeInteger(noteId) || noteId <= 0 || !/^[0-9a-f]{64}$/.test(noteDigest) ||
      (approval.noteId !== undefined && (approval.noteId !== noteId || approval.noteDigest !== noteDigest))) return false;
  const { noteId: _noteId, noteDigest: _noteDigest, ...pin } = approval;
  const { taskId, sessionId, sessionCreatedAt, gitlabUserId, credentialId, engineId, attemptId, imageId, containerId,
    projectId, mergeRequestIid, generation, headSha } = pin;
  const execution = JSON.stringify({ sessionId, sessionCreatedAt, engineId, imageId, containerId });
  const key = DOCKER_LIVE_TURN_APPROVAL_KEY;
  return (await db.$executeRaw`
    WITH live AS MATERIALIZED (
      SELECT s."taskId" FROM "AgentSession" s
      JOIN "AxCredentialReservation" r ON r."taskId" = s."taskId"
      JOIN "AgentCredential" c ON c.id = ${credentialId}
      WHERE s.id = ${sessionId} AND s."taskId" = ${taskId} AND s."createdAt" = ${new Date(sessionCreatedAt)}
        AND s."gitlabUserId" = ${gitlabUserId} AND s.status = 'OPEN' AND s."expiresAt" > clock_timestamp()
        AND r.key IN (${nativeCredentialKey("codex", credentialId)}, ${dockerSessionWorkspaceKey(attemptId)}) AND r.backend = 'docker' AND r."attemptId" = ${attemptId}
        AND r."executionJson" = ${execution}::jsonb
        AND c."ownerGitlabUserId" = ${gitlabUserId} AND c.agent = 'codex' AND c.method = 'oauth' AND c."disabledReason" IS NULL
      FOR UPDATE OF s, r, c
    )
    UPDATE "Task" t SET "payloadJson" = jsonb_set(t."payloadJson", ARRAY[${key}::text],
      ${JSON.stringify({ ...pin, noteId, noteDigest })}::jsonb)
    FROM live, "MergeRequestLifecycle" m
    WHERE t.id = live."taskId" AND t.trigger = 'SESSION_OPEN' AND t.agent = 'codex'
      AND t."projectId" = ${projectId} AND t."mergeRequestIid" = ${mergeRequestIid} AND t.generation = ${generation}
      AND t."payloadJson"->>(${DOCKER_SESSION_OPEN_HEAD_KEY}::text) = ${headSha}
      AND m."projectId" = t."projectId" AND m."mergeRequestIid" = t."mergeRequestIid" AND m.generation = t.generation
      AND m.status = 'OPEN' AND m."headSha" = ${headSha}
      AND (t."payloadJson"->(${key}::text)) - 'noteId' - 'noteDigest' = ${JSON.stringify(pin)}::jsonb
      AND (NOT ((t."payloadJson"->(${key}::text)) ? 'noteId') OR
        (t."payloadJson"->(${key}::text)) @> ${JSON.stringify({ noteId, noteDigest })}::jsonb)
  `) === 1;
}
