import type { Task } from "@ci-agent/shared";

export interface AxPublicMrQuestion {
  reviewTaskId: string;
  noteId: number;
  gitlabUserId: number;
  credentialId: string;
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
