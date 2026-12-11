import { readFile, stat } from "node:fs/promises";
import type { ActorIdentity, Task } from "@ci-agent/shared";
import { planHash } from "../../plan-artifacts.ts";
import type { IssuePlanArtifact, MergeRequestPlanArtifact, TaskStore } from "../../store.ts";
import { approvedPlanPayload } from "../../worker-support/issue-plan.ts";
import { requireApprovedIssuePlanArtifact } from "../../worker-support/issue-plan-text-source.ts";

type ApprovedStore = Pick<TaskStore, "getTask" | "getIssuePlanArtifact" | "getMergeRequestPlanArtifact" | "getMergeRequestLifecycle">;
type Artifact = MergeRequestPlanArtifact | IssuePlanArtifact;
type ApprovedTask = Task & { approvalActor: ActorIdentity; runOwner: string; headSha: string };

const maxPlanBytes = 256 * 1024;
const sha = /^[a-f0-9]{40}$/;

export interface SubstrateApprovedImplementation {
  kind: "merge-request" | "issue";
  task: ApprovedTask;
  artifact: Artifact;
  markdown: string;
}

/** Load the actual source approved for this Task. Reuse the same guard before publishing its candidate. */
export async function loadSubstrateApprovedImplementation(
  store: ApprovedStore, taskId: string, owner: string, knownPublishedHead?: string,
): Promise<SubstrateApprovedImplementation> {
  const task = await store.getTask(taskId);
  if (!task || task.status !== "RUNNING" || task.runOwner !== owner || !task.headSha || !sha.test(task.headSha)
    || !task.approvalActor?.gitlabUserId || !(Date.parse(task.runClaimUntil ?? "") > Date.now())) {
    throw new Error("Native implementation requires the current approved task claim and fixed Git head");
  }
  const approved = approvedPlanPayload(task);
  let artifact: Artifact;
  let kind: SubstrateApprovedImplementation["kind"];

  if (task.trigger === "MR_FIX_PLAN_APPROVED_IMPLEMENTATION" && task.mergeRequest) {
    kind = "merge-request";
    const saved = await store.getMergeRequestPlanArtifact(approved.artifactId);
    const lifecycle = await store.getMergeRequestLifecycle(task.project.id, task.mergeRequest.iid);
    if (!saved || saved.projectId !== task.project.id || saved.mergeRequestIid !== task.mergeRequest.iid
      || saved.headSha !== task.headSha || saved.generation !== (task.generation ?? 1)
      || saved.sourceBranch !== task.mergeRequest.sourceBranch || saved.targetBranch !== task.mergeRequest.targetBranch
      || lifecycle?.status !== "OPEN" || lifecycle.generation !== saved.generation
      || (lifecycle.headSha !== saved.headSha && (!knownPublishedHead || lifecycle.headSha !== knownPublishedHead))) {
      throw new Error("Approved MR plan no longer matches the original merge request");
    }
    artifact = saved;
  } else if (task.trigger === "ISSUE_PLAN_APPROVED_IMPLEMENTATION" && task.issue && !task.mergeRequest) {
    kind = "issue";
    artifact = await requireApprovedIssuePlanArtifact(store, task);
  } else {
    throw new Error("Native implementation requires a separately approved plan task");
  }

  const approvedById = artifact.approvalActor?.gitlabUserId;
  const sameApprover = approvedById === undefined ? artifact.approvedByUsername === task.approvalActor.username
    : approvedById === task.approvalActor.gitlabUserId;
  if (artifact.approvalStatus !== "APPROVED" || artifact.implementationTaskId !== task.id || !sameApprover
    || artifact.id !== approved.artifactId || artifact.planHash !== approved.planHash || !artifact.approvedAt) {
    throw new Error("Approved plan does not belong to the task and approving GitLab user");
  }
  const info = await stat(artifact.sourcePath).catch(() => undefined);
  if (!info?.isFile() || !info.size || info.size > maxPlanBytes) {
    throw new Error("Approved plan source is unavailable or exceeds the native prompt size");
  }
  const markdown = await readFile(artifact.sourcePath, "utf8").catch(() => undefined);
  if (!markdown || Buffer.byteLength(markdown) > maxPlanBytes || planHash(markdown) !== artifact.planHash) {
    throw new Error("Approved plan source does not match the approved hash");
  }
  return { kind, task: { ...task, approvalActor: task.approvalActor, runOwner: owner, headSha: task.headSha }, artifact, markdown };
}
