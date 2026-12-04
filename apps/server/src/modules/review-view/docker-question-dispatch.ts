import type { DockerPrivateQuestionAdmission } from "../../ports/review-view-question.ts";
import type { DockerQuestionScope, postgresPrivateQuestionTasks } from "./question-task-postgres.ts";

type Admissions = Pick<ReturnType<typeof postgresPrivateQuestionTasks>,
  "readPendingDockerAdmission" | "claimPendingDockerAdmission">;

/** Prepare only with the fixed credential and owner. Execute only after the DB grants this caller the task. */
export async function dispatchDockerPrivateQuestion<T>(input: {
  admissions: Admissions;
  taskId: string;
  runOwner: string;
  claimUntil: Date;
  signal?: AbortSignal;
  onUnclaimed?(admission: Readonly<DockerPrivateQuestionAdmission>): Promise<void>;
  authorize(admission: Readonly<DockerPrivateQuestionAdmission>, signal?: AbortSignal): Promise<
    ((scope: Readonly<DockerQuestionScope>) => Promise<T>) | undefined>;
}): Promise<T | undefined> {
  if (input.signal?.aborted) return;
  const admission = await input.admissions.readPendingDockerAdmission(input.taskId);
  if (!admission || input.signal?.aborted) return;
  const execute = await input.authorize(admission, input.signal);
  if (input.signal?.aborted) return;
  if (!execute || !await input.admissions.claimPendingDockerAdmission(admission, input.runOwner, input.claimUntil)) {
    if (!input.signal?.aborted) await input.onUnclaimed?.(admission);
    return;
  }
  // A cancelled claim remains fenced to this owner for explicit reconciliation.
  if (input.signal?.aborted) return;
  const { taskId, questionId, gitlabUserId, selection } = admission;
  return execute({ taskId, questionId, gitlabUserId, selection, runOwner: input.runOwner });
}
