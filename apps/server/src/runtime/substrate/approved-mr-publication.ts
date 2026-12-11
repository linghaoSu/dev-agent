import { isDeepStrictEqual } from "node:util";
import type { Task } from "@ci-agent/shared";
import { approvedPlanPayload } from "../../worker-support/issue-plan.ts";
import { isPinnedSubstrateReview } from "../../runner-route.ts";
import type { TaskStore } from "../../store.ts";
import type { PublishVerifiedRebaseInput, WorkspaceProvider } from "../../workspace.ts";
import { loadSubstrateApprovedImplementation } from "./approved-implementation.ts";
import { withVerifiedSubstrateGitCandidate, type SubstrateGitCandidate } from "./git-candidate.ts";

const key = "substrateApprovedMrPublication";
const sha = /^[a-f0-9]{40}$/;
type Store = Parameters<typeof loadSubstrateApprovedImplementation>[0] & Pick<TaskStore, "setTaskPayloadKeyIfStatus">;
type Auth = PublishVerifiedRebaseInput["auth"] & { name: string; email: string };

interface ApprovedMrPublisherDeps {
  store: Store;
  workspace: Pick<WorkspaceProvider, "prepareVerifiedImplementationReference" | "createVerifiedImplementationCommit" | "publishVerifiedImplementationCommit">;
  authorize(task: Task): Promise<Auth | undefined>;
  readSource(task: Task, auth: Auth, signal: AbortSignal): Promise<string>;
}

export function readPublishedSubstrateApprovedMr(task: Task) {
  const intent = (task.payload as Record<string, unknown> | undefined)?.[key] as Record<string, unknown> | undefined;
  if (!intent || intent.published !== true || typeof intent.headSha !== "string" || !sha.test(intent.headSha)
    || intent.baseSha !== task.headSha || intent.sourceBranch !== task.mergeRequest?.sourceBranch || !task.generation) return undefined;
  const approval = approvedPlanPayload(task);
  if (approval.artifactId !== intent.artifactId || approval.planHash !== intent.planHash) return undefined;
  return { headSha: intent.headSha, generation: task.generation };
}

export async function publishSubstrateApprovedMrCandidate(
  task: Task,
  owner: string,
  candidate: SubstrateGitCandidate,
  deps: ApprovedMrPublisherDeps,
  signal: AbortSignal,
): Promise<{ headSha: string }> {
  signal.throwIfAborted();
  const current = await deps.store.getTask(task.id);
  const previous = (current?.payload as Record<string, unknown> | undefined)?.[key] as Record<string, unknown> | undefined;
  const knownHead = typeof previous?.headSha === "string" && sha.test(previous.headSha) ? previous.headSha : undefined;
  const approved = await loadSubstrateApprovedImplementation(deps.store, task.id, owner, knownHead);
  const { artifact, task: approvedTask } = approved;
  const mr = approvedTask.mergeRequest;
  if (!mr || !isPinnedSubstrateReview(approvedTask) || approved.kind !== "merge-request" ||
    (mr.sourceProject && (mr.sourceProject.id !== approvedTask.project.id ||
      mr.sourceProject.pathWithNamespace !== approvedTask.project.pathWithNamespace))) {
    throw new Error("Native implementation requires its original direct merge request");
  }
  const scope = { project: approved.task.project, sourceBranch: mr.sourceBranch, baseSha: approved.task.headSha };
  const frozen = { planHash: artifact.planHash, artifactId: artifact.id, candidateTree: candidate.candidateTree,
    bundleSha256: candidate.bundleSha256, baseSha: scope.baseSha, sourceBranch: scope.sourceBranch };
  if (previous !== undefined && (!knownHead || !isDeepStrictEqual(previous, { ...frozen, headSha: knownHead, published: previous.published === true }))) {
    throw new Error("Native implementation candidate differs from the saved publication intent");
  }
  const save = async (headSha: string, published: boolean) => {
    signal.throwIfAborted();
    if (!await deps.store.setTaskPayloadKeyIfStatus({ id: task.id, status: "RUNNING", liveRunOwner: owner,
      key, value: { ...frozen, headSha, published } })) throw new Error("Native implementation lost its live task claim");
  };
  const auth = await deps.authorize(approved.task);
  if (!auth?.token) throw new Error("Native implementation requires the approving user's GitLab authorization");
  const remoteHead = await deps.readSource(approved.task, auth, signal);
  if (knownHead && remoteHead === knownHead) {
    await save(knownHead, true);
    return { headSha: knownHead };
  }
  if (previous?.published === true || remoteHead !== scope.baseSha) throw new Error("Approved merge request branch changed before publication");

  return withVerifiedSubstrateGitCandidate(candidate, { kind: "implementation", baseSha: scope.baseSha },
    path => deps.workspace.prepareVerifiedImplementationReference(path, scope), async ({ workspacePath, candidateTree }) => {
      await loadSubstrateApprovedImplementation(deps.store, task.id, owner);
      const { headSha } = await deps.workspace.createVerifiedImplementationCommit({
        workspacePath, candidateTree, baseSha: scope.baseSha, approvedAt: artifact.approvedAt!,
        identity: auth, subject: "fix: implement approved merge request plan",
        body: `Refs: !${mr.iid}\nApproved plan: ${artifact.planHash}`,
      });
      if (knownHead && headSha !== knownHead) throw new Error("Native implementation commit identity changed on retry");
      await save(headSha, false);
      await loadSubstrateApprovedImplementation(deps.store, task.id, owner);
      signal.throwIfAborted();
      const pushed = await deps.workspace.publishVerifiedImplementationCommit({ ...scope, workspacePath, headSha, auth });
      if (pushed.headSha !== headSha || await deps.readSource(approved.task, auth, signal) !== headSha) {
        throw new Error("Native implementation commit is not confirmed on GitLab");
      }
      await save(headSha, true);
      return { headSha };
    }, signal);
}
