import { open } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import type { ActorIdentity, Task } from "@ci-agent/shared";
import { planHash } from "../../plan-artifacts.ts";
import { isPinnedSubstrateReview } from "../../runner-route.ts";
import type { IssuePlanArtifact, MergeRequestPlanArtifact, TaskStore } from "../../store.ts";
import { approvedPlanPayload } from "../../worker-support/issue-plan.ts";
import { requireApprovedIssuePlanArtifact } from "../../worker-support/issue-plan-text-source.ts";
import { isRecord } from "../../worker-support/misc.ts";
import type { ScopedMrImplementation } from "./review-config.ts";

type ScopedMrTask = Pick<Task, "project" | "agent" | "mergeRequest" | "issue" | "trigger" | "privateReviewQuestion"
  | "headSha" | "triggerActor" | "approvalActor">;

// Select the backend before checking the revision and user. A stale grant must not reroute a fix to Docker.
export function targetsScopedMr(scope: ScopedMrImplementation, task: ScopedMrTask) {
  return task.agent === "codex" && task.project.id === scope.project.id
    && task.project.pathWithNamespace === scope.project.pathWithNamespace && task.mergeRequest?.iid === scope.mergeRequestIid
    && ["MR_FIX_PLAN", "MR_FIX_PLAN_REVISED", "MR_FIX_PLAN_APPROVED_IMPLEMENTATION"].includes(task.trigger);
}

export function matchesScopedMr(scope: ScopedMrImplementation, task: ScopedMrTask) {
  const actor = task.trigger === "MR_FIX_PLAN_APPROVED_IMPLEMENTATION" ? task.approvalActor : task.triggerActor;
  return targetsScopedMr(scope, task) && !task.issue && !task.privateReviewQuestion
    && task.mergeRequest?.sourceBranch === scope.sourceBranch
    && [task.mergeRequest.sourceProject, task.mergeRequest.targetProject].every(project => !project ||
      (project.id === scope.project.id && project.pathWithNamespace === scope.project.pathWithNamespace))
    && task.headSha === scope.headSha && actor?.gitlabUserId === scope.gitlabUserId;
}

type ApprovedStore = Pick<TaskStore, "getTask" | "getIssuePlanArtifact" | "getMergeRequestPlanArtifact" | "getMergeRequestLifecycle">;
type ApprovedArtifact =
  | { kind: "merge-request"; artifact: MergeRequestPlanArtifact }
  | { kind: "issue"; artifact: IssuePlanArtifact };
type ApprovedTask = Task & { approvalActor: ActorIdentity; runOwner: string; headSha: string };

const maxPlanBytes = 256 * 1024;
const sha = /^[a-f0-9]{40}$/;

export type SubstrateApprovedImplementation = ApprovedArtifact & { task: ApprovedTask; markdown: string };

/** Load the actual source approved for this Task. Reuse the same guard before publishing its candidate. */
export async function loadSubstrateApprovedImplementation(
  store: ApprovedStore, taskId: string, owner: string, knownPublishedHead?: string,
  expected?: NativeApprovalBinding | DockerArchiveApproval,
): Promise<SubstrateApprovedImplementation> {
  const task = await store.getTask(taskId);
  if (!task || task.status !== "RUNNING" || task.runOwner !== owner || !task.headSha || !sha.test(task.headSha)
    || !task.approvalActor || !(Date.parse(task.runClaimUntil ?? "") > Date.now())) {
    throw new Error("Native implementation requires the current approved task claim and fixed Git head");
  }
  const approved = expected && "archiveApprover" in expected ? dockerArchiveApproval(task) : nativeApprovalBinding(task);
  if (expected && !isDeepStrictEqual(approved, expected)) {
    throw new Error("Native implementation no longer has the authorization bound to the candidate");
  }
  let scope: ApprovedArtifact;
  if (task.trigger === "MR_FIX_PLAN_APPROVED_IMPLEMENTATION" && task.mergeRequest) {
    const saved = await store.getMergeRequestPlanArtifact(approved.artifactId);
    const lifecycle = await store.getMergeRequestLifecycle(task.project.id, task.mergeRequest.iid);
    if (!saved || saved.projectId !== task.project.id || saved.mergeRequestIid !== task.mergeRequest.iid
      || saved.headSha !== task.headSha || saved.generation !== (task.generation ?? 1)
      || saved.sourceBranch !== task.mergeRequest.sourceBranch || saved.targetBranch !== task.mergeRequest.targetBranch
      || lifecycle?.status !== "OPEN" || lifecycle.generation !== saved.generation
      || (lifecycle.headSha !== saved.headSha && (!knownPublishedHead || lifecycle.headSha !== knownPublishedHead))) {
      throw new Error("Approved MR plan no longer matches the original merge request");
    }
    scope = { kind: "merge-request", artifact: saved };
  } else if (task.trigger === "ISSUE_PLAN_APPROVED_IMPLEMENTATION" && task.issue && !task.mergeRequest) {
    scope = { kind: "issue", artifact: await requireApprovedIssuePlanArtifact(store, task) };
  } else {
    throw new Error("Native implementation requires a separately approved plan task");
  }

  const { artifact } = scope;
  const sameApprover = "archiveApprover" in approved
    ? artifact.approvalActor?.username === approved.archiveApprover && artifact.approvalActor.gitlabUserId === undefined
      && artifact.approvedByUsername === approved.archiveApprover
    : artifact.approvalActor?.gitlabUserId === approved.approverUserId;
  if (artifact.approvalStatus !== "APPROVED" || artifact.implementationTaskId !== task.id
    || !sameApprover || artifact.approvalNoteId !== approved.approvalNoteId
    || artifact.id !== approved.artifactId || artifact.planHash !== approved.planHash || !artifact.approvedAt) {
    throw new Error("Approved plan does not belong to the task and approving GitLab user");
  }
  const markdown = await readPlanArchive(artifact.sourcePath).catch(() => undefined);
  if (!markdown) throw new Error("Approved plan source is unavailable or exceeds the native prompt size");
  if (planHash(markdown) !== artifact.planHash) {
    throw new Error("Approved plan source does not match the approved hash");
  }
  return { ...scope, task: { ...task, approvalActor: task.approvalActor, runOwner: owner, headSha: task.headSha }, markdown };
}

/** The approved Issue artifact is tied to the source plan's fixed native checkout. */
export async function readApprovedSubstrateIssueTarget(
  store: Pick<ApprovedStore, "getTask" | "getIssuePlanArtifact">, task: Task,
): Promise<{ targetBranch: string; targetSha: string }> {
  const approval = nativeApprovalBinding(task);
  const artifact = await requireApprovedIssuePlanArtifact(store, task);
  const planned = await store.getTask(artifact.taskId);
  const payload = isRecord(planned?.payload) ? planned.payload : undefined;
  const branch = payload?.["substrateIssueBranch"];
  if (artifact.approvalNoteId !== approval.approvalNoteId || artifact.approvalActor?.gitlabUserId !== approval.approverUserId
    || !planned || planned.status !== "COMPLETED" || !isPinnedSubstrateReview(planned)
    || (planned.trigger !== "ISSUE_ASSIGNED_PLAN" && planned.trigger !== "ISSUE_PLAN_REVISED")
    || planned.project.id !== task.project.id || planned.project.pathWithNamespace !== task.project.pathWithNamespace
    || planned.issue?.iid !== task.issue?.iid || !planned.headSha || !sha.test(planned.headSha) || typeof branch !== "string" || !branch) {
    throw new Error("Approved Issue plan has no matching fixed native checkout");
  }
  return { targetBranch: branch, targetSha: planned.headSha };
}

function approvalNote(task: Task) {
  const payload = isRecord(task.payload) && isRecord(task.payload["approvedPlan"]) ? task.payload["approvedPlan"] : undefined;
  return payload?.["approvalNoteId"];
}

/** Without GitLab OAuth the console records a local approval on the selected archive. */
export function dockerArchiveApproval(task: Task) {
  const pin = approvedPlanPayload(task);
  const approvalNoteId = `archive:${pin.artifactId}:approve`;
  if (task.trigger !== "ISSUE_PLAN_APPROVED_IMPLEMENTATION" || isPinnedSubstrateReview(task)
    || task.approvalActor?.username !== "archive" || task.approvalActor.gitlabUserId !== undefined
    || approvalNote(task) !== approvalNoteId) {
    throw new Error("Docker Issue implementation requires its original archive approval");
  }
  return { ...pin, approvalNoteId, archiveApprover: task.approvalActor.username };
}

export type DockerArchiveApproval = ReturnType<typeof dockerArchiveApproval>;

/** Server-side receipt pin, sourced only from the captured GitLab approval. */
export function nativeApprovalBinding(task: Task) {
  const pin = approvedPlanPayload(task);
  const approvalNoteId = approvalNote(task);
  const approverUserId = task.approvalActor?.gitlabUserId;
  if (typeof approvalNoteId !== "string" || !approvalNoteId || typeof approverUserId !== "number"
    || !Number.isSafeInteger(approverUserId) || approverUserId <= 0) {
    throw new Error("Native implementation requires its recorded GitLab approval note and numeric user ID");
  }
  return { ...pin, approvalNoteId, approverUserId };
}

export type NativeApprovalBinding = ReturnType<typeof nativeApprovalBinding>;

export async function readPlanArchive(path: string): Promise<string | undefined> {
  const source = await open(path, "r");
  try {
    const info = await source.stat();
    if (!info.isFile() || !info.size || info.size > maxPlanBytes) return undefined;
    const buffer = Buffer.alloc(info.size + 1);
    const { bytesRead } = await source.read(buffer);
    if (bytesRead !== info.size) return undefined;
    return buffer.toString("utf8", 0, bytesRead);
  } finally {
    await source.close();
  }
}
