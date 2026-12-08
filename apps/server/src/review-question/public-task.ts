import { createHash } from "node:crypto";
import type { DockerNativeCodexTurn } from "@ci-agent/runner/src/agent-runner.ts";
import type { CodexCompletedTurn } from "@ci-agent/runner/src/agents/codex-completed-turn.ts";
import { parseSlashCommand, type Task } from "@ci-agent/shared";

export const AX_PUBLIC_MR_QUESTION_EVIDENCE_KEY = "axPublicMrQuestionEvidenceHash";
export const AX_LIVE_QUESTION_DISPATCH_KEY = "axLiveQuestionDispatch";
export const DOCKER_LIVE_TURN_APPROVAL_KEY = "dockerLiveTurnApproval";
export const DOCKER_SESSION_OPEN_HEAD_KEY = "dockerSessionOpenHead";
export const DOCKER_LIVE_QUESTION_KEY = "dockerLiveQuestion";
export const DOCKER_LIVE_QUESTION_EXECUTION_KEY = "dockerLiveQuestionExecution";

export function dockerLiveTurnDigest(turn: DockerNativeCodexTurn, preview: CodexCompletedTurn): string {
  return createHash("sha256").update(JSON.stringify([
    "docker-live-turn-v1", turn.threadId, turn.turnId, turn.items.map(({ id, type }) => [id, type]), preview.text, preview.answer,
  ])).digest("hex");
}

export interface AxLiveQuestionSelection {
  sessionId: string;
  turnId: string;
}

export function readAxLiveQuestionRequest(message: string): { turnId: string; question: string } | undefined {
  const match = /^approved-terminal-turn=([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\n(\S[\s\S]*)$/.exec(message);
  if (match?.[1] && match[1] !== "00000000-0000-0000-0000-000000000000" && match[2]) return { turnId: match[1], question: match[2] };
}

export interface AxPublicMrQuestion {
  reviewTaskId: string;
  noteId: number;
  gitlabUserId: number;
  credentialId: string;
  previousAnswerTaskId?: string;
  liveSelection?: AxLiveQuestionSelection;
}

export function axPublicMrQuestionDedupeSuffix(noteId: number): string {
  return `public-ask-note-${noteId}`;
}

export function axPublicMrQuestionFromTask(task: Pick<Task, "trigger" | "agent" | "command" | "triggerActor" | "payload" | "privateReviewQuestion">): AxPublicMrQuestion | undefined {
  if (task.privateReviewQuestion || task.trigger !== "SESSION_ASK" || task.agent !== "codex" || task.command?.kind !== "ask") return;
  const pin = (task.payload as { axPublicMrQuestion?: Partial<AxPublicMrQuestion> } | undefined)?.axPublicMrQuestion;
  const live = pin?.liveSelection;
  if (!pin || pin.gitlabUserId !== task.triggerActor?.gitlabUserId ||
      typeof pin.noteId !== "number" || !Number.isSafeInteger(pin.noteId) || pin.noteId <= 0 ||
      typeof pin.gitlabUserId !== "number" || !Number.isSafeInteger(pin.gitlabUserId) || pin.gitlabUserId <= 0 ||
      typeof pin.reviewTaskId !== "string" || !pin.reviewTaskId || typeof pin.credentialId !== "string" || !pin.credentialId ||
      (pin.previousAnswerTaskId !== undefined && (typeof pin.previousAnswerTaskId !== "string" || !pin.previousAnswerTaskId)) ||
      (live !== undefined && (!live || typeof live.sessionId !== "string" || !live.sessionId ||
        typeof live.turnId !== "string" || readAxLiveQuestionRequest(task.command.message)?.turnId !== live.turnId))) return;
  return { reviewTaskId: pin.reviewTaskId, noteId: pin.noteId, gitlabUserId: pin.gitlabUserId, credentialId: pin.credentialId,
    ...(pin.previousAnswerTaskId ? { previousAnswerTaskId: pin.previousAnswerTaskId } : {}),
    ...(live ? { liveSelection: { sessionId: live.sessionId, turnId: live.turnId } } : {}) };
}

export function axPublicMrQuestionEvidenceHash(task: Pick<Task, "payload">): string | undefined {
  const value = (task.payload as Record<string, unknown> | undefined)?.[AX_PUBLIC_MR_QUESTION_EVIDENCE_KEY];
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value) ? value : undefined;
}

export function matchesAxPublicMrQuestionCommand(body: string | undefined, expected: Task["command"]): boolean {
  if (!body || expected?.kind !== "ask") return false;
  try {
    const command = parseSlashCommand(body);
    return command?.kind === "ask" && command.message === expected.message && command.agent === expected.agent;
  } catch {
    // An edited note can contain an incomplete or invalid command.
    return false;
  }
}

/** The earlier turn must have been published for the same owner and pinned review. */
export function isReportedAxPublicAnswer(task: Task | undefined, scope: {
  projectId: number; iid: number; generation: number; headSha: string;
}, current: AxPublicMrQuestion): task is Task & { statusNoteId: string } {
  if (!task || task.project.id !== scope.projectId || task.mergeRequest?.iid !== scope.iid ||
      task.generation !== scope.generation || task.headSha !== scope.headSha ||
      task.reportableGeneration !== scope.generation || task.reportableHeadSha !== scope.headSha ||
      task.status !== "COMPLETED" || task.reportStatus !== "REPORTED" || !task.statusNoteId ||
      !/^[1-9][0-9]*$/.test(task.statusNoteId)) return false;
  const previous = axPublicMrQuestionFromTask(task);
  return previous !== undefined && previous.noteId < current.noteId && previous.reviewTaskId === current.reviewTaskId &&
    previous.gitlabUserId === current.gitlabUserId && previous.credentialId === current.credentialId;
}
