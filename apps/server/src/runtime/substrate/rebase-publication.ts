import { isDeepStrictEqual } from "node:util";
import type { Task } from "@ci-agent/shared";
import { frozenRebaseRefs } from "../../rebase-task-payload.ts";
import { isPinnedSubstrateReview } from "../../runner-route.ts";
import type { TaskStore } from "../../store.ts";
import type { PublishVerifiedRebaseInput, WorkspaceProvider } from "../../workspace.ts";
import { withVerifiedSubstrateGitCandidate, type SubstrateGitCandidate } from "./git-candidate.ts";

const publicationKey = "substrateRebasePublication";
type RebaseStore = Pick<TaskStore, "getTask" | "getMergeRequestLifecycle" | "setTaskPayloadKeyIfStatus">;

interface RebasePublicationDependencies {
  store: RebaseStore;
  workspace: Pick<WorkspaceProvider, "prepareVerifiedRebaseReferences" | "publishVerifiedRebase">;
  authorize(task: Task): Promise<PublishVerifiedRebaseInput["auth"] | undefined>;
  readCurrentSource(task: Task, auth: PublishVerifiedRebaseInput["auth"], signal: AbortSignal): Promise<string>;
}

export function readPublishedSubstrateRebase(task: Task) {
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

/** Call only with the persisted, authenticated result for this Task's native Actor. */
export async function publishSubstrateRebaseCandidate(
  task: Task,
  runOwner: string,
  candidate: SubstrateGitCandidate,
  deps: RebasePublicationDependencies,
  signal: AbortSignal,
): Promise<void> {
  const refs = frozenRebaseRefs(task);
  if (!refs || !task.mergeRequest || !task.generation || !isPinnedSubstrateReview(task)
    || refs.sourceProject.id !== refs.targetProject.id ||
    refs.sourceProject.pathWithNamespace !== refs.targetProject.pathWithNamespace) {
    throw new Error("Native rebase requires its frozen direct merge request");
  }
  const { candidateSha, candidateTree, bundleSha256 } = candidate;
  const intent = { projectId: refs.targetProject.id, projectPath: refs.targetProject.pathWithNamespace,
    sourceBranch: refs.sourceBranch, targetBranch: refs.targetBranch, sourceSha: refs.sourceSha, targetSha: refs.targetSha,
    generation: task.generation, candidateSha, candidateTree, bundleSha256 };
  const requireTask = async () => {
    signal.throwIfAborted();
    const current = await deps.store.getTask(task.id);
    const lifecycle = await deps.store.getMergeRequestLifecycle(task.project.id, task.mergeRequest!.iid);
    if (!current || current.status !== "RUNNING" || current.runOwner !== runOwner || !isPinnedSubstrateReview(current)
      || current.generation !== task.generation || !isDeepStrictEqual(frozenRebaseRefs(current), refs)
      || lifecycle?.status !== "OPEN" || lifecycle.generation !== task.generation) {
      throw new Error("Native rebase no longer owns its original merge request");
    }
    if (!(Date.parse(current.runClaimUntil ?? "") > Date.now())) throw new Error("Native rebase publication lost its live task claim");
    return current;
  };
  const save = async (published: boolean) => {
    signal.throwIfAborted();
    const stored = await deps.store.setTaskPayloadKeyIfStatus({ id: task.id, status: "RUNNING", liveRunOwner: runOwner,
      key: publicationKey, value: { ...intent, published } });
    if (!stored) throw new Error("Native rebase publication lost its live task claim");
  };
  const current = await requireTask();
  const stored = (current.payload as Record<string, unknown> | undefined)?.[publicationKey];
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
  if (isPublished || source !== refs.sourceSha) throw new Error("Native rebase source changed before publication");

  const ciCommitsPayload = task.trigger === "CI_COMMITS" && current.payload && typeof current.payload === "object"
    ? (current.payload as Record<string, unknown>)["ciCommits"] : undefined;
  const commitsRebase = (ciCommitsPayload && typeof ciCommitsPayload === "object" && (ciCommitsPayload as Record<string, unknown>)["rebase"] === true)
    || (current.command?.kind === "ci-commits" && current.command.rebase === true);
  const candidateScope = task.trigger === "CI_COMMITS" && !commitsRebase
    ? { kind: "commits" as const, sourceSha: refs.sourceSha, targetSha: refs.targetSha }
    : { kind: "rebase" as const, sourceSha: refs.sourceSha, targetSha: refs.targetSha };

  await withVerifiedSubstrateGitCandidate(candidate, candidateScope,
    path => deps.workspace.prepareVerifiedRebaseReferences(path, refs), async verified => {
      await requireTask();
      await save(false);
      signal.throwIfAborted();
      const result = await deps.workspace.publishVerifiedRebase({
        ...refs, ...verified, auth,
        ...(candidateScope.kind === "commits" ? { requireTargetAncestor: false } : {}),
      });
      if (result.headSha !== candidateSha || await deps.readCurrentSource(current, auth, signal) !== candidateSha) {
        throw new Error("Native rebase publication did not confirm its verified candidate");
      }
      await save(true);
    }, signal);
}
