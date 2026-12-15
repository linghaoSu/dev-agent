import { createHash } from "node:crypto";
import type { DockerNativeCodexTurn } from "@ci-agent/runner/src/agent-runner.ts";
import type { CodexCompletedTurn } from "@ci-agent/runner/src/agents/codex-completed-turn.ts";
import { parseSlashCommand, type Task } from "@ci-agent/shared";

export const PUBLIC_MR_QUESTION_EVIDENCE_KEY = "axPublicMrQuestionEvidenceHash";
export const LEGACY_LIVE_QUESTION_DISPATCH_KEY = "axLiveQuestionDispatch";
export const DOCKER_LIVE_TURN_APPROVAL_KEY = "dockerLiveTurnApproval";
export const DOCKER_SESSION_OPEN_HEAD_KEY = "dockerSessionOpenHead";
export const DOCKER_LIVE_QUESTION_KEY = "dockerLiveQuestion";
export const DOCKER_LIVE_QUESTION_EXECUTION_KEY = "dockerLiveQuestionExecution";

export function dockerLiveTurnDigest(turn: DockerNativeCodexTurn, preview: CodexCompletedTurn): string {
  return createHash("sha256").update(JSON.stringify([
    "docker-live-turn-v1", turn.threadId, turn.turnId, turn.items.map(({ id, type }) => [id, type]), preview.text, preview.answer,
  ])).digest("hex");
}

export interface LiveQuestionSelection {
  sessionId: string;
  turnId: string;
}

export function isRemovedTerminalTurnCommand(message: string): boolean {
  return message.trimStart().startsWith("approved-terminal-turn=");
}

export function isRetiredTerminalTurnQuestion(task: Pick<Task, "trigger" | "command" | "payload" | "privateReviewQuestion">): boolean {
  if (task.trigger !== "SESSION_ASK" || task.privateReviewQuestion) return false;
  const payload = task.payload as {
    axPublicMrQuestion?: { liveSelection?: unknown };
    [LEGACY_LIVE_QUESTION_DISPATCH_KEY]?: unknown;
    dockerLiveQuestion?: unknown;
    substrateTurnNoteDigest?: unknown;
  } | null | undefined;
  return (task.command?.kind === "ask" && isRemovedTerminalTurnCommand(task.command.message)) ||
    payload?.substrateTurnNoteDigest !== undefined || payload?.dockerLiveQuestion !== undefined ||
    payload?.axPublicMrQuestion?.liveSelection !== undefined || payload?.[LEGACY_LIVE_QUESTION_DISPATCH_KEY] !== undefined;
}

export function readApprovedTurnRequest(message: string): { turnId: string; question: string } | undefined {
  const match = /^approved-terminal-turn=([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\n(\S[\s\S]*)$/.exec(message);
  if (match?.[1] && match[1] !== "00000000-0000-0000-0000-000000000000" && match[2]) return { turnId: match[1], question: match[2] };
}

export interface PublicMrQuestion {
  reviewTaskId: string;
  noteId: number;
  gitlabUserId: number;
  credentialId: string;
  previousAnswerTaskId?: string;
  liveSelection?: LiveQuestionSelection;
}

export function publicMrQuestionDedupeSuffix(noteId: number): string {
  return `public-ask-note-${noteId}`;
}

export function publicMrQuestionFromTask(task: Pick<Task, "trigger" | "agent" | "command" | "triggerActor" | "payload" | "privateReviewQuestion">): PublicMrQuestion | undefined {
  if (task.privateReviewQuestion || task.trigger !== "SESSION_ASK" || task.agent !== "codex" || task.command?.kind !== "ask") return;
  const pin = (task.payload as { axPublicMrQuestion?: Partial<PublicMrQuestion> } | undefined)?.axPublicMrQuestion;
  const live = pin?.liveSelection;
  if (!pin || pin.gitlabUserId !== task.triggerActor?.gitlabUserId ||
      typeof pin.noteId !== "number" || !Number.isSafeInteger(pin.noteId) || pin.noteId <= 0 ||
      typeof pin.gitlabUserId !== "number" || !Number.isSafeInteger(pin.gitlabUserId) || pin.gitlabUserId <= 0 ||
      typeof pin.reviewTaskId !== "string" || !pin.reviewTaskId || typeof pin.credentialId !== "string" || !pin.credentialId ||
      (pin.previousAnswerTaskId !== undefined && (typeof pin.previousAnswerTaskId !== "string" || !pin.previousAnswerTaskId)) ||
      (live !== undefined && (!live || typeof live.sessionId !== "string" || !live.sessionId ||
        typeof live.turnId !== "string" || readApprovedTurnRequest(task.command.message)?.turnId !== live.turnId))) return;
  return { reviewTaskId: pin.reviewTaskId, noteId: pin.noteId, gitlabUserId: pin.gitlabUserId, credentialId: pin.credentialId,
    ...(pin.previousAnswerTaskId ? { previousAnswerTaskId: pin.previousAnswerTaskId } : {}),
    ...(live ? { liveSelection: { sessionId: live.sessionId, turnId: live.turnId } } : {}) };
}

export function publicMrQuestionEvidenceHash(task: Pick<Task, "payload">): string | undefined {
  const value = (task.payload as Record<string, unknown> | undefined)?.[PUBLIC_MR_QUESTION_EVIDENCE_KEY];
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value) ? value : undefined;
}

export function matchesPublicMrQuestionCommand(body: string | undefined, expected: Task["command"]): boolean {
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
export function isReportedPublicAnswer(task: Task | undefined, scope: {
  projectId: number; iid: number; generation: number; headSha: string;
}, current: PublicMrQuestion): task is Task & { statusNoteId: string } {
  if (!task || isRetiredTerminalTurnQuestion(task) || task.project.id !== scope.projectId || task.mergeRequest?.iid !== scope.iid ||
      task.generation !== scope.generation || task.headSha !== scope.headSha ||
      task.reportableGeneration !== scope.generation || task.reportableHeadSha !== scope.headSha ||
      task.status !== "COMPLETED" || task.reportStatus !== "REPORTED" || !task.statusNoteId ||
      !/^[1-9][0-9]*$/.test(task.statusNoteId)) return false;
  const previous = publicMrQuestionFromTask(task);
  return previous !== undefined && previous.noteId < current.noteId && previous.reviewTaskId === current.reviewTaskId &&
    previous.gitlabUserId === current.gitlabUserId && previous.credentialId === current.credentialId;
}
