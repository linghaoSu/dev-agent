import { isDeepStrictEqual } from "node:util";
import type { Task } from "@ci-agent/shared";
import { commitsWithRebase, frozenRebaseRefs } from "../../rebase-task-payload.ts";
import { isPinnedSubstrateReview, savedRunnerRoute } from "../../runner-route.ts";
import type { TaskStore } from "../../store.ts";
import type { PublishVerifiedRebaseInput, WorkspaceProvider } from "../../workspace.ts";
import { withVerifiedSubstrateGitCandidate, type SubstrateGitCandidate } from "./git-candidate.ts";

const publicationKey = "substrateRebasePublication";
const dockerKey = "dockerCommitsPublication";
const objectId = /^[0-9a-f]{40}$/;
type RebaseStore = Pick<TaskStore, "getTask" | "getMergeRequestLifecycle" | "setTaskPayloadKeyIfStatus">;

interface RebasePublicationDependencies {
  store: RebaseStore;
  workspace: Pick<WorkspaceProvider, "prepareVerifiedRebaseReferences" | "publishVerifiedRebase">;
  authorize(task: Task): Promise<PublishVerifiedRebaseInput["auth"] | undefined>;
  readCurrentSource(task: Task, auth: PublishVerifiedRebaseInput["auth"], signal: AbortSignal): Promise<string>;
}

export function hasCommitsPublication(task: Task): boolean {
  const payload = task.payload as Record<string, unknown> | undefined;
  return task.trigger === "CI_COMMITS" && (payload?.[publicationKey] !== undefined || payload?.[dockerKey] !== undefined);
}

function commitsBinding(task: Task) {
  const refs = frozenRebaseRefs(task);
  const actorId = (task.approvalActor ?? task.triggerActor)?.gitlabUserId;
  if (task.trigger !== "CI_COMMITS" || !task.generation || !task.mergeRequest || !refs || !actorId ||
      task.project.pathWithNamespace !== refs.targetProject.pathWithNamespace) return;
  return {
    taskId: task.id, iid: task.mergeRequest.iid, actorId, withRebase: commitsWithRebase(task),
    sourceProjectId: refs.sourceProject.id, sourceProjectPath: refs.sourceProject.pathWithNamespace,
    projectId: refs.targetProject.id, projectPath: refs.targetProject.pathWithNamespace,
    sourceBranch: refs.sourceBranch, targetBranch: refs.targetBranch,
    sourceSha: refs.sourceSha, targetSha: refs.targetSha, generation: task.generation,
  };
}

/** Only the server writes this intent. The exact verified commit, not tree equality, identifies the push. */
export function readCommitsPublication(task: Task) {
  const binding = commitsBinding(task);
  const refs = frozenRebaseRefs(task);
  const native = isPinnedSubstrateReview(task);
  const payload = task.payload as Record<string, unknown> | undefined;
  const key = native ? publicationKey : dockerKey;
  const value = payload?.[key] as Record<string, unknown> | undefined;
  if (!binding || !refs || !value || payload?.[native ? dockerKey : publicationKey] !== undefined ||
      savedRunnerRoute(task) === "ax" || (native && savedRunnerRoute(task) === "docker")) return;
  const { candidateSha, candidateTree, bundleSha256, published } = value;
  if (typeof candidateSha !== "string" || !objectId.test(candidateSha) || candidateSha === refs.sourceSha ||
      typeof candidateTree !== "string" || !objectId.test(candidateTree) || typeof published !== "boolean" ||
      typeof bundleSha256 !== "string" || !/^[0-9a-f]{64}$/.test(bundleSha256)) return;
  const intent = { ...binding, candidateSha, candidateTree, bundleSha256 };
  if (!isDeepStrictEqual(value, { ...intent, published })) return;
  return { ...refs, generation: binding.generation, candidateSha, published, key, intent };
}

export function readPublishedRebase(task: Task) {
  if (task.trigger === "CI_COMMITS") {
    const publication = readCommitsPublication(task);
    return publication?.published ? publication : undefined;
  }
  const refs = frozenRebaseRefs(task);
  const value = (task.payload as Record<string, unknown> | undefined)?.[publicationKey] as Record<string, unknown> | undefined;
  if (!refs || !value || !task.generation || value.generation !== task.generation || value.published !== true ||
    value.sourceSha !== refs.sourceSha || value.targetSha !== refs.targetSha ||
    value.sourceBranch !== refs.sourceBranch || value.targetBranch !== refs.targetBranch ||
    value.projectId !== refs.targetProject.id || value.projectPath !== refs.targetProject.pathWithNamespace
    || typeof value.candidateSha !== "string" || !/^[a-f0-9]{40}$/.test(value.candidateSha)) {
    return undefined;
  }
  return { ...refs, generation: task.generation, candidateSha: value.candidateSha, published: true } as const;
}

/** Both the authenticated native result and the local Docker export pass through the same clean object import. */
export async function publishVerifiedRebaseCandidate(
  task: Task,
  runOwner: string,
  candidate: SubstrateGitCandidate,
  deps: RebasePublicationDependencies,
  signal: AbortSignal,
): Promise<void> {
  const refs = frozenRebaseRefs(task);
  const native = isPinnedSubstrateReview(task);
  const key = native ? publicationKey : dockerKey;
  if (!refs || !task.mergeRequest || !task.generation || savedRunnerRoute(task) === "ax" ||
      (!native && task.trigger !== "CI_COMMITS") ||
      (native && (savedRunnerRoute(task) || refs.sourceProject.id !== refs.targetProject.id ||
        refs.sourceProject.pathWithNamespace !== refs.targetProject.pathWithNamespace))) {
    throw new Error("Git publication requires its original frozen merge request and runtime");
  }
  const { candidateSha, candidateTree, bundleSha256 } = candidate;
  const binding = commitsBinding(task);
  if (task.trigger === "CI_COMMITS" && !binding) throw new Error("Missing commits publication identity");
  if (binding && candidateSha === refs.sourceSha) throw new Error("无法安全整理提交: 候选提交与原始提交相同，未发布新提交。");
  const intent = { projectId: refs.targetProject.id, projectPath: refs.targetProject.pathWithNamespace,
    sourceBranch: refs.sourceBranch, targetBranch: refs.targetBranch, sourceSha: refs.sourceSha, targetSha: refs.targetSha,
    generation: task.generation, ...binding, candidateSha, candidateTree, bundleSha256 };
  const requireTask = async () => {
    signal.throwIfAborted();
    const current = await deps.store.getTask(task.id);
    const lifecycle = await deps.store.getMergeRequestLifecycle(task.project.id, task.mergeRequest!.iid);
    if (!current || current.status !== "RUNNING" || current.runOwner !== runOwner || isPinnedSubstrateReview(current) !== native
      || savedRunnerRoute(current) !== savedRunnerRoute(task)
      || current.generation !== task.generation || !isDeepStrictEqual(frozenRebaseRefs(current), refs)
      || !isDeepStrictEqual(commitsBinding(current), binding)
      || lifecycle?.status !== "OPEN" || lifecycle.generation !== task.generation
      || (binding && lifecycle.headSha && lifecycle.headSha !== refs.sourceSha && lifecycle.headSha !== candidateSha)) {
      throw new Error("Native rebase no longer owns its original merge request");
    }
    if (!(Date.parse(current.runClaimUntil ?? "") > Date.now())) throw new Error("Native rebase publication lost its live task claim");
    return current;
  };
  const save = async (published: boolean) => {
    signal.throwIfAborted();
    const stored = await deps.store.setTaskPayloadKeyIfStatus({ id: task.id, status: "RUNNING", liveRunOwner: runOwner,
      key, value: { ...intent, published } });
    if (!stored) throw new Error("Native rebase publication lost its live task claim");
  };
  const current = await requireTask();
  const stored = (current.payload as Record<string, unknown> | undefined)?.[key];
  if (binding && hasCommitsPublication(current) && !readCommitsPublication(current)) {
    throw new Error("The commits publication no longer matches the original task");
  }
  const isPublished = isDeepStrictEqual(stored, { ...intent, published: true });
  if (stored !== undefined && !isPublished && !isDeepStrictEqual(stored, { ...intent, published: false })) {
    throw new Error("Native rebase candidate differs from its persisted publication intent");
  }
  const auth = await deps.authorize(current);
  if (!auth?.token) throw new Error("Native rebase requires the original actor's GitLab authorization");
  await requireTask();
  const source = await deps.readCurrentSource(current, auth, signal);
  if (stored !== undefined && source === candidateSha) {
    await save(true);
    return;
  }
  if (isPublished || (binding && stored !== undefined) || source !== refs.sourceSha) throw new Error("Native rebase source changed before publication");

  const candidateScope = task.trigger === "CI_COMMITS" && !commitsWithRebase(current)
    ? { kind: "commits" as const, sourceSha: refs.sourceSha, targetSha: refs.targetSha }
    : { kind: "rebase" as const, sourceSha: refs.sourceSha, targetSha: refs.targetSha, ...(binding ? { requireLinear: true } : {}) };

  await withVerifiedSubstrateGitCandidate(candidate, candidateScope,
    path => deps.workspace.prepareVerifiedRebaseReferences(path, refs), async verified => {
      const latest = await requireTask();
      const publishAuth = binding ? await deps.authorize(latest) : auth;
      if (!publishAuth?.token || (binding && await deps.readCurrentSource(latest, publishAuth, signal) !== refs.sourceSha)) {
        throw new Error("无法确认提交整理任务的原授权和源分支版本。");
      }
      if (binding && hasCommitsPublication(await requireTask())) throw new Error("A commits publication is already in progress");
      await save(false);
      signal.throwIfAborted();
      const result = await deps.workspace.publishVerifiedRebase({
        ...refs, ...verified, auth: publishAuth,
        ...(candidateScope.kind === "commits" ? { requireTargetAncestor: false } : {}),
      });
      if (result.headSha !== candidateSha || await deps.readCurrentSource(current, publishAuth, signal) !== candidateSha) {
        throw new Error("Native rebase publication did not confirm its verified candidate");
      }
      await save(true);
    }, signal);
}
