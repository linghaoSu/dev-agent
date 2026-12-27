import { once } from "node:events";

import type { DockerPrivateQuestionAdmission } from "../../ports/review-view-question.ts";
import { privateQuestionDeadline } from "./question-deadline.ts";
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
  onUnclaimed?(admission?: Readonly<DockerPrivateQuestionAdmission>): Promise<void>;
  authorize(admission: Readonly<DockerPrivateQuestionAdmission>, signal: AbortSignal): Promise<
    ((scope: Readonly<DockerQuestionScope>) => Promise<T>) | undefined>;
}): Promise<T | "deferred" | undefined> {
  if (input.signal?.aborted) return;
  const { until, bounded } = privateQuestionDeadline(input.claimUntil, input.signal);
  const admission = await input.admissions.readPendingDockerAdmission(input.taskId);
  if (input.signal?.aborted) return;
  if (!admission) {
    await input.onUnclaimed?.();
    return;
  }
  // Some GitLab lookups do not accept a signal. A late authorization can
  // never acquire the task or launch a runner after the deadline.
  const execute = bounded.aborted ? undefined : await Promise.race([
    once(bounded, "abort").then(() => undefined),
    input.authorize(admission, bounded).catch(() => undefined),
  ]);
  if (input.signal?.aborted) return;
  const claim = execute && !bounded.aborted &&
    await input.admissions.claimPendingDockerAdmission(admission, input.runOwner, until);
  if (claim === "deferred") return claim;
  if (!execute || !claim) {
    if (!input.signal?.aborted) await input.onUnclaimed?.(admission);
    return;
  }
  // A cancelled claim remains fenced to this owner for explicit reconciliation.
  if (bounded.aborted) return;
  const { taskId, questionId, gitlabUserId, selection } = admission;
  return execute({ taskId, questionId, gitlabUserId, selection, runOwner: input.runOwner });
}
