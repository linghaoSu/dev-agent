import { isDeepStrictEqual } from "node:util";
import { GitLabRequestError, type CreateDraftMergeRequestRequest, type GitLabCreatedMergeRequest } from "@ci-agent/gitlab";
import type { Task } from "@ci-agent/shared";
import { ISSUE_PLANNED_IMPLEMENTATION_LABELS } from "../../config.ts";
import { isPinnedSubstrateReview } from "../../runner-route.ts";
import type { IssuePlanArtifact, TaskStore } from "../../store.ts";
import { approvedIssueBranchName, approvedIssueCommitSubject, issueImplementationCommitBody, issueImplementationDraftDescription } from "../../worker-support/issue-plan.ts";
import type { PublishVerifiedRebaseInput, WorkspaceProvider } from "../../workspace.ts";
import { loadSubstrateApprovedImplementation, readApprovedSubstrateIssueTarget, type DockerArchiveApproval } from "./approved-implementation.ts";
import { loadPublicationScope, publicationBinding, type PublicationBinding } from "./direct-implementation.ts";
import { withVerifiedSubstrateGitCandidate, type SubstrateGitCandidate } from "./git-candidate.ts";
import { SubstratePublicationPending } from "./publication-pending.ts";

const key = "substrateIssueBranchPublication";
const sha = /^[a-f0-9]{40}$/;
type Store = Parameters<typeof loadPublicationScope>[0] &
  Pick<TaskStore, "setTaskPayloadKeyIfStatus" | "completeIssuePlanDraftMergeRequest">;
type Auth = PublishVerifiedRebaseInput["auth"] & { name: string; email: string };

interface ApprovedIssuePublisherDeps {
  store: Store;
  workspace: Pick<WorkspaceProvider, "prepareVerifiedImplementationReference" | "createVerifiedImplementationCommit" | "publishVerifiedIssueImplementationCommit">;
  checkIssue(task: Task, auth: Auth, signal: AbortSignal): Promise<void>;
  readBranch(task: Task, branchName: string, auth: Auth, signal: AbortSignal): Promise<string | undefined>;
}

async function publishSubstrateApprovedIssueBranch(
  taskId: string,
  owner: string,
  candidate: SubstrateGitCandidate,
  auth: Auth,
  deps: ApprovedIssuePublisherDeps,
  signal: AbortSignal,
  approval: PublicationBinding,
): Promise<{ branchName: string; headSha: string }> {
  signal.throwIfAborted();
  const verifyApproval = () => loadPublicationScope(deps.store, taskId, owner, undefined, approval);
  const approved = await verifyApproval();
  const { task, artifact } = approved;
  const payload = task.payload as Record<string, unknown> | undefined;
  const targetBranch = typeof payload?.substrateIssueBranch === "string" ? payload.substrateIssueBranch : undefined;
  if (approved.kind !== "issue" || !task.issue || !isPinnedSubstrateReview(task) || !targetBranch || !auth.token) {
    throw new Error("Native issue implementation needs its original approved Issue and default branch");
  }
  const branchName = approvedIssueBranchName(task);
  const intent = { ...approval, candidateTree: candidate.candidateTree,
    bundleSha256: candidate.bundleSha256, baseSha: task.headSha, branchName, targetBranch };
  const previous = payload?.[key] as Record<string, unknown> | undefined;
  const knownHead = typeof previous?.headSha === "string" && sha.test(previous.headSha) ? previous.headSha : undefined;
  if (previous !== undefined && (!knownHead || !isDeepStrictEqual(previous, { ...intent, headSha: knownHead, published: previous.published === true }))) {
    throw new Error("Native Issue candidate differs from the persisted branch intent");
  }
  const save = async (headSha: string, published: boolean) => {
    signal.throwIfAborted();
    if (!await deps.store.setTaskPayloadKeyIfStatus({ id: task.id, status: "RUNNING", liveRunOwner: owner,
      key, ifAbsent: !published, value: { ...intent, headSha, published } })) throw new Error("Native Issue branch publication lost its live claim");
  };
  const branches = (branch: string) => deps.readBranch(task, branch, auth, signal);
  if (knownHead) {
    const existing = await branches(branchName).catch(() => undefined);
    signal.throwIfAborted();
    if (!existing) throw new SubstratePublicationPending("Native Issue branch publication is pending reconciliation");
    if (existing !== knownHead) throw new Error("Native Issue source branch no longer matches its intent");
    await verifyApproval();
    await save(knownHead, true);
    return { branchName, headSha: knownHead };
  }
  await deps.checkIssue(task, auth, signal);
  if (await branches(branchName) !== undefined || await branches(targetBranch) !== task.headSha) {
    throw new Error("Native Issue source or default branch no longer matches its intent");
  }
  return withVerifiedSubstrateGitCandidate(candidate, { kind: "implementation", baseSha: task.headSha },
    path => deps.workspace.prepareVerifiedImplementationReference(path, { project: task.project, sourceBranch: targetBranch, baseSha: task.headSha }),
    async ({ workspacePath, candidateTree }) => {
      await verifyApproval();
      const { headSha } = await deps.workspace.createVerifiedImplementationCommit({
        workspacePath, baseSha: task.headSha, candidateTree, approvedAt: artifact?.approvedAt ?? task.createdAt,
        identity: auth, subject: approvedIssueCommitSubject(task), body: issueImplementationCommitBody(task, artifact, ISSUE_PLANNED_IMPLEMENTATION_LABELS),
      });
      await save(headSha, false);
      await verifyApproval();
      await deps.checkIssue(task, auth, signal);
      signal.throwIfAborted();
      try {
        const pushed = await deps.workspace.publishVerifiedIssueImplementationCommit({ workspacePath, project: task.project,
          targetBranch, branchName, baseSha: task.headSha, headSha, auth });
        if (pushed.headSha !== headSha) throw new Error("GitLab returned a different head");
      } catch {
        signal.throwIfAborted();
        if (await branches(branchName).catch(() => undefined) !== headSha) {
          throw new SubstratePublicationPending("Native Issue branch publication is pending reconciliation");
        }
      }
      if (await branches(branchName).catch(() => undefined) !== headSha) {
        throw new SubstratePublicationPending("Native Issue branch publication was not confirmed on GitLab");
      }
      await save(headSha, true);
      return { branchName, headSha };
    }, signal);
}


type DraftScope = (PublicationBinding | DockerArchiveApproval) & { projectId: number; sourceBranch: string; targetBranch: string; headSha: string; taskId: string };
type IssueDraftDeps = {
  store: Store;
  findDraft(scope: DraftScope): Promise<GitLabCreatedMergeRequest | undefined>;
  createDraft(input: CreateDraftMergeRequestRequest): Promise<GitLabCreatedMergeRequest>;
  observeDraft?(task: Task, scope: DraftScope, iid: number): Promise<void>;
  reviewers(task: Task): Promise<number[] | undefined>;
  annotationUrl(artifact: IssuePlanArtifact): string | undefined;
};

export async function publishSubstrateApprovedIssueDraft(
  taskId: string,
  owner: string,
  candidate: SubstrateGitCandidate,
  auth: Auth,
  deps: ApprovedIssuePublisherDeps & IssueDraftDeps,
  signal: AbortSignal,
): Promise<GitLabCreatedMergeRequest> {
  const approved = await loadPublicationScope(deps.store, taskId, owner);
  const { task } = approved;
  const payload = task.payload as Record<string, unknown> | undefined;
  const targetBranch = typeof payload?.substrateIssueBranch === "string" ? payload.substrateIssueBranch : undefined;
  if (approved.kind !== "issue" || !task.issue || !targetBranch) throw new Error("Native Issue Draft MR lacks its approved scope");
  const { artifact } = approved;
  const planned = artifact && await readApprovedSubstrateIssueTarget(deps.store, task);
  if (planned && (planned.targetBranch !== targetBranch || planned.targetSha !== task.headSha)) {
    throw new Error("Native Issue Draft MR is outside its approved plan checkout");
  }
  const approval = publicationBinding(task);
  const branch = await publishSubstrateApprovedIssueBranch(taskId, owner, candidate, auth, deps, signal, approval);
  return publishIssueDraft(task, owner, artifact, { ...branch, targetBranch }, deps, signal, async () => {
    await deps.checkIssue(task, auth, signal);
    if (await deps.readBranch(task, targetBranch, auth, signal) !== task.headSha) {
      throw new Error("Native Issue default branch changed before Draft MR creation");
    }
  });
}

export async function publishIssueDraft(
  task: Task, owner: string, artifact: IssuePlanArtifact | undefined,
  branch: { branchName: string; targetBranch: string; headSha: string; archiveApproval?: DockerArchiveApproval },
  deps: IssueDraftDeps, signal: AbortSignal, beforeCreate: () => Promise<void>,
): Promise<GitLabCreatedMergeRequest> {
  if (!task.issue) throw new Error("Missing Issue for Draft MR");
  const approval = branch.archiveApproval ?? publicationBinding(task);
  const verifyApproval = () => "archiveApprover" in approval
    ? loadSubstrateApprovedImplementation(deps.store, task.id, owner, undefined, approval)
    : loadPublicationScope(deps.store, task.id, owner, undefined, approval);
  const { targetBranch } = branch;
  const scope = { ...approval, projectId: task.project.id, sourceBranch: branch.branchName, targetBranch, headSha: branch.headSha, taskId: task.id };
  const draftKey = isPinnedSubstrateReview(task) ? "substrateIssueDraftPublication" : "dockerIssueDraftPublication";
  const current = await deps.store.getTask(task.id);
  const previous = (current?.payload as Record<string, unknown> | undefined)?.[draftKey];
  if (previous !== undefined && !isDeepStrictEqual(previous, scope)) throw new Error("Issue Draft MR differs from the saved intent");

  let draft = await deps.findDraft(scope).catch(error => {
    signal.throwIfAborted();
    if (error instanceof TypeError || (error instanceof GitLabRequestError && (error.statusCode >= 500 || error.statusCode === 429))) {
      throw new SubstratePublicationPending("Issue Draft MR lookup is awaiting GitLab reconciliation");
    }
    throw error;
  });
  if (!draft) {
    if (previous !== undefined) throw new SubstratePublicationPending("Issue Draft MR creation is awaiting GitLab reconciliation");
    await verifyApproval();
    await beforeCreate();
    const reviewerIds = await deps.reviewers(task);
    signal.throwIfAborted();
    if (!await deps.store.setTaskPayloadKeyIfStatus({ id: task.id, status: "RUNNING", liveRunOwner: owner, key: draftKey, ifAbsent: true, value: scope })) {
      throw new Error("Issue Draft MR creation lost its live task claim");
    }
    try {
      draft = await deps.createDraft({ projectId: task.project.id, sourceBranch: scope.sourceBranch, targetBranch,
        title: `Draft: ${task.issue.title ?? `Resolve issue #${task.issue.iid}`}`,
        description: issueImplementationDraftDescription(task, artifact, ISSUE_PLANNED_IMPLEMENTATION_LABELS, artifact && deps.annotationUrl(artifact)),
        removeSourceBranch: true, ...(reviewerIds ? { reviewerIds } : {}) });
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof GitLabRequestError && error.statusCode < 500 && error.statusCode !== 409 && error.statusCode !== 429) throw error;
      throw new SubstratePublicationPending("Issue Draft MR creation is awaiting GitLab reconciliation");
    }
  }
  signal.throwIfAborted();
  await verifyApproval();
  if (!await deps.store.setTaskPayloadKeyIfStatus({ id: task.id, status: "RUNNING", liveRunOwner: owner, key: draftKey, value: scope })) {
    throw new Error("Issue Draft MR confirmation lost its live task claim");
  }
  if (artifact && !await deps.store.completeIssuePlanDraftMergeRequest({ artifactId: artifact.id,
    draftMergeRequestIid: draft.iid, draftMergeRequestWebUrl: draft.webUrl })) {
    throw new Error("Issue approval is no longer available for Draft MR confirmation");
  }
  await deps.observeDraft?.(task, scope, draft.iid);
  return draft;
}
