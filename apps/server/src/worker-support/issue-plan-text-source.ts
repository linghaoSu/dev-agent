import { readFile } from "node:fs/promises";
import { isCodexUsageLog, redactDeep, type GitLabContextSnapshot, type IssueContextSnapshot, type SecretRedactor, type Task } from "@ci-agent/shared";
import type { PlanRevisionContext, ResolvedPlanRevisionContext } from "../context-reuse.ts";
import { planHash } from "../plan-artifacts.ts";
import type { IssuePlanArtifact, TaskStore } from "../store.ts";
import { approvedPlanPayload, IssuePolicyError, isApprovedIssueImplementationTask, isIssueContextTask, isRetryableIssuePlanImplementationTask } from "./issue-plan.ts";

type IssueTask = Pick<Task, "id" | "project" | "issue" | "mergeRequest">;
type ArtifactPin = Pick<IssuePlanArtifact, "id" | "planHash">;

export async function requireApprovedIssuePlanArtifact(store: Pick<TaskStore, "getIssuePlanArtifact">, task: Task) {
  const approved = approvedPlanPayload(task);
  const artifact = await store.getIssuePlanArtifact(approved.artifactId);
  if (!artifact || artifact.approvalStatus !== "APPROVED" || artifact.implementationTaskId !== task.id ||
      artifact.planHash !== approved.planHash || artifact.projectId !== task.project.id || artifact.issueIid !== task.issue?.iid) {
    throw new IssuePolicyError("approved plan artifact does not match implementation task");
  }
  return artifact;
}

export async function readApprovedIssuePlanMarkdown(store: Pick<TaskStore, "getIssuePlanArtifact">, task: Task): Promise<string> {
  const artifact = await requireApprovedIssuePlanArtifact(store, task);
  const markdown = await readFile(artifact.sourcePath, "utf8").catch(() => {
    throw new IssuePolicyError("approved plan source is unavailable");
  });
  if (planHash(markdown) !== artifact.planHash) throw new IssuePolicyError("approved plan source hash does not match");
  return markdown;
}

export function assertIssuePlanArtifactTextSource(
  task: IssueTask,
  reference: PlanRevisionContext,
  artifact: IssuePlanArtifact | undefined,
): asserts artifact is IssuePlanArtifact {
  if (!artifact || reference.source !== "plan_artifact" || task.mergeRequest ||
      reference.mergeRequestIid !== undefined || reference.staleLifecycleReference ||
      artifact.id !== reference.artifactId || artifact.taskId !== reference.taskId ||
      artifact.taskId === task.id || artifact.planHash !== reference.planHash ||
      !matchesIssueScope(task, reference) ||
      artifact.projectId !== task.project.id || artifact.issueIid !== task.issue?.iid) {
    throw new Error("Previous issue plan artifact does not match its pinned reference");
  }
}

export function assertIssuePlanArtifactTextHash(artifact: ArtifactPin, markdown: string): void {
  if (planHash(markdown) !== artifact.planHash) {
    throw new Error("Previous issue plan source hash does not match its pinned reference");
  }
}

export async function readPinnedIssuePlanMarkdown(
  store: Pick<TaskStore, "getIssuePlanArtifact">,
  task: IssueTask,
  reference: PlanRevisionContext,
  redactor: SecretRedactor,
): Promise<{ artifact: IssuePlanArtifact; markdown: string }> {
  const artifact = reference.artifactId ? await store.getIssuePlanArtifact(reference.artifactId) : undefined;
  assertIssuePlanArtifactTextSource(task, reference, artifact);
  const markdown = await readFile(artifact.sourcePath, "utf8").catch(() => {
    throw new Error("Previous issue plan source is unavailable");
  });
  assertIssuePlanArtifactTextHash(artifact, markdown);
  return { artifact, markdown: redactor.redact(markdown) };
}

function assertMatchingSourceTask(
  task: IssueTask,
  reference: PlanRevisionContext,
  source: IssueTask | undefined,
): asserts source is IssueTask {
  if (!source || reference.source !== "task" || source.id !== reference.taskId || source.id === task.id ||
      !matchesIssueScope(task, reference) || source.project.id !== task.project.id || source.issue?.iid !== task.issue?.iid) {
    throw new Error("AX previous task context does not match its pinned issue task");
  }
}

function assertMatchingSnapshot(
  reference: PlanRevisionContext,
  sourceId: string,
  snapshot?: Pick<GitLabContextSnapshot, "taskId" | "contextSnapshotId">,
): void {
  if ((reference.contextSnapshotId !== undefined && snapshot?.contextSnapshotId !== reference.contextSnapshotId) ||
      (snapshot && snapshot.taskId !== sourceId)) {
    throw new Error("AX previous task snapshot does not match its pinned issue task");
  }
}

/** Read only the pinned issue source. Called before sandbox preparation and again before execution. */
export async function resolveAxIssuePlanText(
  store: Pick<TaskStore, "getIssuePlanArtifact" | "getTask" | "getGitLabContextSnapshot" | "getLatestGitLabContextSnapshotForTask" | "getLogs">,
  task: Task,
  reference: PlanRevisionContext,
  redactor: SecretRedactor,
): Promise<ResolvedPlanRevisionContext> {
  const textOnly = { source: reference.source, taskId: reference.taskId, projectId: task.project.id, issueIid: task.issue?.iid };
  if (!matchesIssueScope(task, reference) || reference.mergeRequestIid !== undefined || reference.staleLifecycleReference) {
    throw new Error("Previous issue plan context does not belong to this issue");
  }
  const implementationRetry = isApprovedIssueImplementationTask(task);
  if (implementationRetry && reference.source !== "task") {
    throw new Error("AX Issue implementation retry requires a pinned previous implementation task");
  }
  if (reference.source === "plan_artifact") {
    const { artifact, markdown } = await readPinnedIssuePlanMarkdown(store, task, reference, redactor);
    return { ...textOnly, artifactId: artifact.id, planHash: artifact.planHash, planMarkdown: markdown };
  }

  const source = reference.taskId ? await store.getTask(reference.taskId) : undefined;
  if (!source || !isIssueContextTask(source) || source.mergeRequest || source.status === "PENDING" || source.status === "RUNNING") {
    throw new Error("AX previous task context requires a finished issue task");
  }
  assertMatchingSourceTask(task, reference, source);
  if (implementationRetry) await verifyImplementationRetrySource(store, task, source);
  const snapshot = reference.contextSnapshotId
    ? await store.getGitLabContextSnapshot(reference.contextSnapshotId)
    : await store.getLatestGitLabContextSnapshotForTask(source.id);
  assertMatchingSnapshot(reference, source.id, snapshot);
  if (snapshot && (!("issue" in snapshot) || snapshot.issue.iid !== task.issue?.iid ||
      (snapshot.projectId !== undefined && String(snapshot.projectId) !== String(task.project.id)))) {
    throw new Error("AX previous issue context snapshot does not belong to this issue");
  }
  const redactedSnapshot = snapshot && "issue" in snapshot ? redactDeep(snapshot, redactor) : undefined;
  const recentLogs = (await store.getLogs(source.id)).filter(log => !isCodexUsageLog(log)).slice(-8)
    .map(({ stream, message, timestamp }) => ({ stream, message: redactor.redact(message), timestamp }));
  return {
    ...textOnly,
    taskTrigger: source.trigger,
    taskStatus: source.status,
    taskCompletedAt: source.completedAt,
    taskErrorMessage: source.errorMessage ? redactor.redact(source.errorMessage) : undefined,
    ...(recentLogs.length ? { recentLogs } : {}),
    ...(redactedSnapshot ? {
      contextSnapshotId: redactedSnapshot.contextSnapshotId,
      contextFetchedAt: redactedSnapshot.contextFetchedAt,
      contextSnapshot: redactedSnapshot,
      issueSnapshotText: issueSnapshotText(redactedSnapshot),
    } : {}),
  };
}

async function verifyImplementationRetrySource(
  store: Pick<TaskStore, "getIssuePlanArtifact">,
  task: Task,
  source: Task,
): Promise<void> {
  if (!isRetryableIssuePlanImplementationTask(source)) {
    throw new Error("AX issue implementation retry requires a failed or cancelled implementation");
  }
  const approved = approvedPlanPayload(task);
  const prior = approvedPlanPayload(source);
  const retry = (task.payload as { approvedPlan: { previousTaskId?: unknown; previousContextSource?: unknown } }).approvedPlan;
  const artifact = await store.getIssuePlanArtifact(approved.artifactId);
  if (retry.previousTaskId !== source.id || retry.previousContextSource !== "task" ||
      prior.artifactId !== approved.artifactId || prior.planHash !== approved.planHash ||
      !artifact || artifact.id !== approved.artifactId || artifact.approvalStatus !== "APPROVED" ||
      artifact.implementationTaskId !== task.id ||
      artifact.projectId !== task.project.id || artifact.issueIid !== task.issue?.iid || artifact.planHash !== approved.planHash) {
    throw new Error("AX previous implementation does not match the pinned issue plan");
  }
}

const ISSUE_HISTORY_PROMPT_MAX_BYTES = 12 * 1024;

function issueSnapshotText(snapshot: IssueContextSnapshot): string {
  const sections = [
    `# ${snapshot.issue.title}`,
    snapshot.issue.description,
    ...snapshot.notes.map((note) => `Comment ${note.id}:\n${note.body}`),
  ];
  const bytes = Buffer.from(sections.filter(Boolean).join("\n\n"), "utf8");
  const limit = Math.min(ISSUE_HISTORY_PROMPT_MAX_BYTES, Math.max(0, snapshot.maxBytes));
  if (bytes.length <= limit) return bytes.toString("utf8");
  const notice = "\n[Historical text truncated]";
  const available = Math.max(0, limit - Buffer.byteLength(notice));
  return new TextDecoder().decode(bytes.subarray(0, available), { stream: true }) + (available > 0 ? notice : "");
}

function matchesIssueScope(task: IssueTask, reference: PlanRevisionContext): boolean {
  return task.issue !== undefined &&
    reference.projectId !== undefined &&
    String(reference.projectId) === String(task.project.id) &&
    reference.issueIid === task.issue.iid;
}
