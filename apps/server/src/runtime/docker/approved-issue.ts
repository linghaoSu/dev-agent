import { isDeepStrictEqual } from "node:util";
import type { GitLabClient } from "@ci-agent/gitlab";
import type { Task } from "@ci-agent/shared";
import type { TaskStore } from "../../store.ts";
import type { CommitAndPushIssueBranchInput, WorkspaceProvider } from "../../workspace.ts";
import { IssuePolicyError, isIssuePlanTask } from "../../worker-support/issue-plan.ts";
import { loadSubstrateApprovedImplementation, nativeApprovalBinding, type DockerArchiveApproval } from "../substrate/approved-implementation.ts";
import { SubstratePublicationPending } from "../substrate/publication-pending.ts";

const key = "dockerIssuePublication";
const sha = /^[a-f0-9]{40}$/;

export async function publishDockerIssueBranch(
  task: Task, owner: string, store: TaskStore, targetBranch: string, input: CommitAndPushIssueBranchInput,
  commit: WorkspaceProvider["commitAndPushIssueBranch"], readHead: GitLabClient["getBranchHeadSha"], signal: AbortSignal,
  archiveApproval?: DockerArchiveApproval,
) {
  const approval = archiveApproval ?? nativeApprovalBinding(task);
  const { branchName } = input;
  const pin = { ...approval, taskId: task.id, projectId: task.project.id, issueIid: input.issue.iid,
    baseSha: task.headSha, branchName, targetBranch };
  const verify = async () => {
    signal.throwIfAborted();
    const approved = await loadSubstrateApprovedImplementation(store, task.id, owner, undefined, approval);
    const plan = await store.getTask(approved.artifact.taskId);
    if (approved.kind !== "issue" || !plan || !isIssuePlanTask(plan) || plan.status !== "COMPLETED"
      || plan.project.id !== pin.projectId || plan.project.pathWithNamespace !== task.project.pathWithNamespace
      || plan.issue?.iid !== pin.issueIid || plan.headSha !== pin.baseSha || approved.task.headSha !== pin.baseSha
      || (plan.project.defaultBranch && plan.project.defaultBranch !== targetBranch)) {
      throw new IssuePolicyError("Issue implementation no longer matches the approved plan checkout");
    }
  };
  await verify();
  const previous = (task.payload as Record<string, unknown>)[key] as Record<string, unknown> | undefined;
  let headSha: string | undefined;
  if (previous !== undefined) {
    const tree = previous?.candidateTree;
    if (typeof previous?.headSha !== "string" || !sha.test(previous.headSha) || typeof tree !== "string" || !sha.test(tree)
      || !isDeepStrictEqual(previous, { ...pin, headSha: previous.headSha, candidateTree: tree })) {
      throw new IssuePolicyError("Issue branch differs from the recorded approval or checkout");
    }
    headSha = previous.headSha;
  } else {
    if (await readHead(pin.projectId, targetBranch, signal) !== pin.baseSha) {
      throw new IssuePolicyError("Issue default branch changed after approval");
    }
    try {
      await commit({ ...input, preparedHeadSha: pin.baseSha, async beforePush(head, candidateTree) {
        await verify();
        if (!await store.setTaskPayloadKeyIfStatus({ id: task.id, status: "RUNNING", liveRunOwner: owner,
          key, ifAbsent: true, value: { ...pin, headSha: head, candidateTree } })) {
          throw new IssuePolicyError("Issue push lost the current task claim");
        }
        headSha = head;
      } });
    } catch (error) {
      if (!headSha) throw error;
      await verify();
    }
  }
  if (!headSha) throw new IssuePolicyError("Missing Issue push intent");
  const remote = await readHead(pin.projectId, branchName, signal).catch(() => undefined);
  signal.throwIfAborted();
  if (!remote) throw new SubstratePublicationPending("已登记推送，等待核对 Issue 远端提交。不会再次推送。");
  if (remote !== headSha) throw new IssuePolicyError("Issue branch moved after the recorded push");
  return { branchName, targetBranch, headSha, archiveApproval };
}
