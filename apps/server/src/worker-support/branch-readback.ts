import { createHash } from "node:crypto";
import type { GitLabClient, GitLabCommit } from "@ci-agent/gitlab";
import type { Task } from "@ci-agent/shared";
import { isPinnedSubstrateReview, savedRunnerRoute } from "../runner-route.ts";
import { loadSubstrateApprovedImplementation } from "../runtime/substrate/approved-implementation.ts";
import { isNativeDirectMr, publicationBinding } from "../runtime/substrate/direct-implementation.ts";
import type { TaskStore } from "../store.ts";
import { approvedIssueBranchName, isIssueImplementationTask } from "./issue-plan.ts";

type Write = { iid: number; sourceBranch: string; targetBranch: string; headSha: string };
type Client = Partial<Pick<GitLabClient, "getMergeRequest" | "getBranchHeadSha" | "getCommit" | "compareRefs">>;
const sha = /^[0-9a-f]{40}$/;

// The approval note, plan, actor IDs and original revision stay bound to the
// readback without copying identity data or credentials into a second record.
function binding(task: Task, write: Write): string | undefined {
  const { iid, sourceBranch, targetBranch, headSha } = write;
  if (!Number.isSafeInteger(iid) || iid <= 0 || !sourceBranch || !targetBranch || sourceBranch === targetBranch
    || !task.headSha || !sha.test(task.headSha) || typeof headSha !== "string" || !sha.test(headSha)
    || headSha === task.headSha || savedRunnerRoute(task) === "ax") return;
  if (isIssueImplementationTask(task)) {
    if (!task.issue || task.mergeRequest || sourceBranch !== approvedIssueBranchName(task)
      || (task.project.defaultBranch && task.project.defaultBranch !== targetBranch)) return;
  } else {
    const mr = task.mergeRequest;
    if (isPinnedSubstrateReview(task) || !mr || !task.generation || iid !== mr.iid
      || (task.trigger !== "MR_FIX_PLAN_APPROVED_IMPLEMENTATION" && !isNativeDirectMr(task))
      || sourceBranch !== mr.sourceBranch || targetBranch !== mr.targetBranch
      || [mr.sourceProject, mr.targetProject].some(project => project && project.id !== task.project.id)) return;
  }
  try {
    return createHash("sha256").update(JSON.stringify([
      task.id, task.trigger, task.project.id, task.project.pathWithNamespace, task.issue?.iid, task.generation,
      task.triggerActor?.gitlabUserId, task.approvalActor?.gitlabUserId, publicationBinding(task),
      isPinnedSubstrateReview(task), task.headSha, iid, sourceBranch, targetBranch, headSha,
    ])).digest("hex");
  } catch { return; }
}

export function readTaskBranchHead(task: Task): string | undefined {
  const receipt = (task.payload as { taskBranchReadback?: Write & { binding: string } } | undefined)?.taskBranchReadback;
  return receipt?.binding && binding(task, receipt) === receipt.binding ? receipt.headSha : undefined;
}

/** Observation only. An unavailable read or lost claim must never replay a write. */
export async function recordTaskBranch(
  store: TaskStore, client: Client | undefined, task: Task, owner: string, write: Write,
  actor: { id?: number; email: string } | undefined, parent?: AbortSignal,
) {
  const unverified = async (reason: string) => {
    await store.addLog(task.id, "system", "未验证本次推送。" + reason).catch(() => undefined);
  };
  try {
    const digest = binding(task, write);
    if (!digest || !actor?.id || actor.id !== (task.approvalActor ?? task.triggerActor)?.gitlabUserId) {
      return await unverified("无法将本次工作区的提交与任务授权对应。");
    }
    if (!client?.getCommit || !client.getMergeRequest || !client.getBranchHeadSha || !client.compareRefs) {
      return await unverified("缺少 GitLab 读回能力。");
    }
    const { iid, sourceBranch, targetBranch, headSha } = write;
    const timeout = AbortSignal.timeout(10_000);
    const signal = parent ? AbortSignal.any([parent, timeout]) : timeout;
    const projectId = task.project.id;
    const mr = await client.getMergeRequest(projectId, iid, signal);
    if (mr.iid !== iid || mr.state !== "opened" || mr.source_project_id !== projectId || mr.target_project_id !== projectId
      || mr.source_branch !== sourceBranch || mr.target_branch !== targetBranch || (mr.sha ?? mr.diff_refs?.head_sha) !== headSha
      || (mr.diff_refs?.head_sha && mr.diff_refs.head_sha !== headSha)) {
      return await unverified("MR、项目或分支版本与任务不一致。");
    }
    // For container pushes the authenticated actor and the two observations
    // of the owned checkout are required. Git author metadata can only veto.
    const commit: GitLabCommit = await client.getCommit(projectId, headSha, signal);
    if (commit.id !== headSha || commit.parent_ids?.length !== 1 || commit.parent_ids[0] !== task.headSha
      || (task.mergeRequest && (!actor.email || commit.author_email !== actor.email || commit.committer_email !== actor.email))) {
      return await unverified("提交来源或父版本与本次执行不符。");
    }
    const { diffs } = await client.compareRefs(projectId, task.headSha!, headSha, signal);
    if (!diffs.length || await client.getBranchHeadSha(projectId, sourceBranch, signal) !== headSha) {
      return await unverified("未确认实际差异或源分支已变化。");
    }
    const approved = task.trigger === "ISSUE_PLAN_APPROVED_IMPLEMENTATION" || task.trigger === "MR_FIX_PLAN_APPROVED_IMPLEMENTATION"
      ? await loadSubstrateApprovedImplementation(store, task.id, owner, headSha) : undefined;
    const current = approved?.task ?? await store.getTask(task.id);
    if (!current || binding(current, write) !== digest
      || (approved?.kind === "issue" && approved.artifact.draftMergeRequestIid !== iid)) {
      return await unverified("原任务或审批绑定已变化。");
    }
    signal.throwIfAborted();
    await store.setTaskPayloadKeyIfStatus({
      id: task.id, status: "RUNNING", liveRunOwner: owner, key: "taskBranchReadback",
      value: { iid, sourceBranch, targetBranch, headSha, binding: digest },
    });
  } catch {
    if (!parent?.aborted) await unverified("无法读回完整的授权、提交或分支记录。");
  }
}
