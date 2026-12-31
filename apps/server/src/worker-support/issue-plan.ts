import { isRecord, markdownInlineCode } from "./misc.ts";
import type { UnfinishedPlanSubagent } from "../plan-artifacts.ts";
import type { IssuePlanArtifact } from "../store.ts";
import type { Task } from "@ci-agent/shared";
import { triggerTraits } from "../trigger-traits.ts";

export const STALE_ISSUE_CONTEXT_MESSAGE = "Issue context snapshot is stale: newer relevant issue note exists before report";

export const UNKNOWN_ISSUE_CONTEXT_FRESHNESS_MESSAGE = "Issue context freshness is unknown: failed to check for newer relevant issue notes before report";

export class IssuePolicyError extends Error {}

export function isIssuePlanTask(task: Task): boolean {
  return task.trigger === "ISSUE_ASSIGNED_PLAN" || task.trigger === "ISSUE_PLAN_REVISED";
}

export function isMergeRequestPlanTask(task: Pick<Task, "trigger">): boolean {
  return task.trigger === "MR_FIX_PLAN" || task.trigger === "MR_FIX_PLAN_REVISED";
}

export function isIssueContextTask(task: Task): boolean {
  return isIssuePlanTask(task) || isIssueImplementationTask(task);
}

export function isIssueImplementationTask(task: Task): boolean {
  return isApprovedIssueImplementationTask(task) || task.trigger === "ISSUE_PLANNED_IMPLEMENTATION";
}

export function hasIssuePublication(task: Task): boolean {
  return isApprovedIssueImplementationTask(task) && ["dockerIssuePublication", "substrateIssueBranchPublication"]
    .some(key => Object.hasOwn(task.payload ?? {}, key));
}

export function isRetryableIssuePlanImplementationTask(task: Task | undefined): task is Task {
  return task?.trigger === "ISSUE_PLAN_APPROVED_IMPLEMENTATION" &&
    !hasIssuePublication(task) &&
    (task.status === "FAILED" ||
      task.status === "FAILED_POLICY" ||
      task.status === "BLOCKED_AUTH" ||
      task.status === "BLOCKED_CREDENTIAL_SCOPE" ||
      task.status === "CANCELLED");
}

export function isApprovedIssueImplementationTask(task: Task): boolean {
  return task.trigger === "ISSUE_PLAN_APPROVED_IMPLEMENTATION";
}

export function isApprovedMergeRequestPlanImplementationTask(task: Pick<Task, "trigger">): boolean {
  return task.trigger === "MR_FIX_PLAN_APPROVED_IMPLEMENTATION";
}

/**
 * Tasks that push commits and/or create merge requests against the repository.
 * These are the tasks whose GitLab-side authorship should be attributed to the
 * triggering/approving user via their OAuth token instead of the shared bot.
 *
 * Two push paths are covered:
 *  - host-side push: issue implementation tasks (finalizeIssueImplementation →
 *    commitAndPushIssueBranch + createDraftMergeRequest)
 *  - in-container push: MR fix tasks where the agent runs `git push` / `glab`
 *    itself using the injected GITLAB_TOKEN.
 *
 * Backed by the single `TRIGGER_TRAITS` classification table.
 */
export function taskWritesToRepo(task: Pick<Task, "trigger">): boolean {
  return triggerTraits(task.trigger).writesToRepo;
}

export function hasIssueContextFreshnessWarning(task: Pick<Task, "errorMessage">): boolean {
  return Boolean(
    task.errorMessage?.includes(STALE_ISSUE_CONTEXT_MESSAGE) ||
      task.errorMessage?.includes(UNKNOWN_ISSUE_CONTEXT_FRESHNESS_MESSAGE),
  );
}

export function hasStaleIssueContextWarning(task: Pick<Task, "errorMessage">): boolean {
  return Boolean(task.errorMessage?.includes(STALE_ISSUE_CONTEXT_MESSAGE));
}

export function formatPlanArtifactSubagentDetails(subagents: UnfinishedPlanSubagent[]): string {
  return subagents.slice(0, 5).map((subagent) => {
    const thread = subagent.threadId ? ` thread ${subagent.threadId}` : "";
    const label = subagent.nickname ? ` (${subagent.nickname})` : "";
    return `${subagent.action}${thread}${label}: ${subagent.status}`;
  }).join("; ");
}

export function approvedPlanPayload(task: Task): {
  artifactId: string;
  planHash: string;
} {
  const payload = task.payload;
  if (!isRecord(payload) || !isRecord(payload["approvedPlan"])) {
    throw new IssuePolicyError("approved plan payload is missing");
  }
  const approvedPlan = payload["approvedPlan"];
  const artifactId = approvedPlan["artifactId"];
  const hash = approvedPlan["planHash"];
  if (typeof artifactId !== "string" || typeof hash !== "string") {
    throw new IssuePolicyError("approved plan payload is invalid");
  }
  return { artifactId, planHash: hash };
}

export function approvedIssueBranchName(task: Task): string {
  const issueIid = task.issue?.iid ?? "unknown";
  return `ci-agent/issue-${issueIid}-task-${task.id.slice(0, 8)}`;
}

export function approvedIssueCommitSubject(task: Task): string {
  const title = task.issue?.title?.replace(/\s+/g, " ").trim();
  return `fix: ${title || "implement approved issue plan"}`;
}

export function issueImplementationCommitBody(
  task: Task,
  artifact: Pick<IssuePlanArtifact, "planHash"> | undefined,
  plannedImplementationLabels?: readonly string[],
): string {
  return [
    `Refs: #${task.issue?.iid ?? "unknown"}`,
    artifact ? `Approved plan: ${artifact.planHash}` : `Trigger: ${issueImplementationTriggerLabelText(
      task,
      plannedImplementationLabels,
      "plain",
    )}`,
  ].join("\n");
}

export function issueImplementationDraftDescription(
  task: Task,
  artifact: Pick<IssuePlanArtifact, "planHash" | "approvalNoteId"> | undefined,
  plannedImplementationLabels?: readonly string[],
  annotationUrl?: string,
): string {
  const lines = [
    `Closes #${task.issue?.iid ?? "unknown"}`,
    "",
    artifact ? `Approved plan: \`${artifact.planHash}\`` : `Trigger: ${issueImplementationTriggerLabelText(
      task,
      plannedImplementationLabels,
      "markdown",
    )}`,
    artifact ? `Approval note: ${artifact.approvalNoteId ?? "unknown"}` : undefined,
    annotationUrl ? `Plan annotation: ${annotationUrl}` : undefined,
    `Implementation task: \`${task.id}\``,
  ];
  return lines.filter((line) => line !== undefined).join("\n");
}

export function issueImplementationTriggerLabelText(
  task: Task,
  plannedImplementationLabels: readonly string[] | undefined,
  format: "plain" | "markdown",
): string {
  const labels = issueImplementationTriggerLabels(task, plannedImplementationLabels);
  if (labels.length === 0) {
    return format === "markdown" ? "`planned-implementation` label" : "planned-implementation label";
  }
  const renderedLabels = labels
    .map((label) => format === "markdown" ? markdownInlineCode(label) : label)
    .join(", ");
  return `${renderedLabels} ${labels.length === 1 ? "label" : "labels"}`;
}

export function issueImplementationTriggerLabels(
  task: Task,
  plannedImplementationLabels: readonly string[] | undefined,
): string[] {
  const payloadLabels = issueAutomationLabels(task);
  const configuredLabels = uniqueNonEmptyLabels(plannedImplementationLabels ?? []);
  const configuredLabelSet = new Set(configuredLabels.map(normalizeLabelName));
  const matchingPayloadLabels = configuredLabelSet.size > 0
    ? payloadLabels.filter((label) => configuredLabelSet.has(normalizeLabelName(label)))
    : [];
  if (matchingPayloadLabels.length > 0) {
    return matchingPayloadLabels;
  }
  if (payloadLabels.length > 0) {
    return payloadLabels;
  }
  return configuredLabels;
}

export function issueAutomationLabels(task: Task): string[] {
  const payload = task.payload;
  if (!isRecord(payload) || !isRecord(payload["issueAutomation"])) {
    return [];
  }
  const labels = payload["issueAutomation"]["labels"];
  return Array.isArray(labels)
    ? uniqueNonEmptyLabels(labels.filter((label): label is string => typeof label === "string"))
    : [];
}

export function uniqueNonEmptyLabels(labels: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const label of labels) {
    const trimmed = label.trim();
    const normalized = normalizeLabelName(trimmed);
    if (!trimmed || seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    result.push(trimmed);
  }
  return result;
}

export function normalizeLabelName(label: string): string {
  return label.trim().toLowerCase();
}
