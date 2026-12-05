import { parseSlashCommand, type Task } from "@ci-agent/shared";

export const AX_MR_QUESTION_MAX_LENGTH = 4_000;
export const AX_PUBLIC_MR_QUESTION_EVIDENCE_KEY = "axPublicMrQuestionEvidenceHash";

export interface AxPublicMrQuestion {
  reviewTaskId: string;
  noteId: number;
  gitlabUserId: number;
  credentialId: string;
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
      typeof pin.reviewTaskId !== "string" || !pin.reviewTaskId || typeof pin.credentialId !== "string" || !pin.credentialId) return;
  return { reviewTaskId: pin.reviewTaskId, noteId: pin.noteId, gitlabUserId: pin.gitlabUserId, credentialId: pin.credentialId };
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
