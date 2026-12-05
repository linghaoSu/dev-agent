import { parseSlashCommand, type Task } from "@ci-agent/shared";

export const AX_PUBLIC_MR_QUESTION_EVIDENCE_KEY = "axPublicMrQuestionEvidenceHash";

export interface AxPublicMrQuestion {
  reviewTaskId: string;
  noteId: number;
  gitlabUserId: number;
  credentialId: string;
  previousAnswerTaskId?: string;
}

export function axPublicMrQuestionDedupeSuffix(noteId: number): string {
  return `public-ask-note-${noteId}`;
}

export function axPublicMrQuestionFromTask(task: Pick<Task, "trigger" | "agent" | "command" | "triggerActor" | "payload" | "privateReviewQuestion">): AxPublicMrQuestion | undefined {
  if (task.privateReviewQuestion || task.trigger !== "SESSION_ASK" || task.agent !== "codex" || task.command?.kind !== "ask") return;
  const pin = (task.payload as { axPublicMrQuestion?: Partial<AxPublicMrQuestion> } | undefined)?.axPublicMrQuestion;
  if (!pin || pin.gitlabUserId !== task.triggerActor?.gitlabUserId ||
      typeof pin.noteId !== "number" || !Number.isSafeInteger(pin.noteId) || pin.noteId <= 0 ||
      typeof pin.gitlabUserId !== "number" || !Number.isSafeInteger(pin.gitlabUserId) || pin.gitlabUserId <= 0 ||
      typeof pin.reviewTaskId !== "string" || !pin.reviewTaskId || typeof pin.credentialId !== "string" || !pin.credentialId ||
      (pin.previousAnswerTaskId !== undefined && (typeof pin.previousAnswerTaskId !== "string" || !pin.previousAnswerTaskId))) return;
  return { reviewTaskId: pin.reviewTaskId, noteId: pin.noteId, gitlabUserId: pin.gitlabUserId, credentialId: pin.credentialId,
    ...(pin.previousAnswerTaskId ? { previousAnswerTaskId: pin.previousAnswerTaskId } : {}) };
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
}, current: AxPublicMrQuestion): task is Task & { statusNoteId: string; command: Extract<Task["command"], { kind: "ask" }> } {
  if (!task || task.project.id !== scope.projectId || task.mergeRequest?.iid !== scope.iid ||
      task.generation !== scope.generation || task.headSha !== scope.headSha ||
      task.reportableGeneration !== scope.generation || task.reportableHeadSha !== scope.headSha ||
      task.status !== "COMPLETED" || task.reportStatus !== "REPORTED" || !task.statusNoteId ||
      !/^[1-9][0-9]*$/.test(task.statusNoteId) || task.command?.kind !== "ask") return false;
  const previous = axPublicMrQuestionFromTask(task);
  return previous !== undefined && previous.noteId < current.noteId && previous.reviewTaskId === current.reviewTaskId &&
    previous.gitlabUserId === current.gitlabUserId && previous.credentialId === current.credentialId;
}
