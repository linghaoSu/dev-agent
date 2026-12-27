import { isDeepStrictEqual } from "node:util";
import type { Task } from "@ci-agent/shared";
import { readApprovedAgyPatch, withAgyPatchTree } from "../../agy-mr-patch.ts";
import type { AppConfig } from "../../config.ts";
import { isPinnedSubstrateReview } from "../../runner-route.ts";
import type { TaskStore } from "../../store.ts";
import type { PublishVerifiedRebaseInput, WorkspaceProvider } from "../../workspace.ts";
import { loadPublicationScope, publicationBinding } from "./direct-implementation.ts";
import { withVerifiedSubstrateGitCandidate, type SubstrateGitCandidate } from "./git-candidate.ts";
import { SubstratePublicationPending } from "./publication-pending.ts";

const key = "substrateApprovedMrPublication";
const sha = /^[a-f0-9]{40}$/;
type Store = Parameters<typeof loadPublicationScope>[0] & Pick<TaskStore, "setTaskPayloadKeyIfStatus">;
type Auth = PublishVerifiedRebaseInput["auth"] & { name: string; email: string };

interface ApprovedMrPublisherDeps {
  store: Store;
  workspace: Pick<WorkspaceProvider, "prepareVerifiedImplementationReference" | "createVerifiedImplementationCommit" | "publishVerifiedImplementationCommit">;
  authorize(task: Task): Promise<Auth | undefined>;
  readSource(task: Task, auth: Auth, signal: AbortSignal): Promise<string>;
  beforePush?(task: Task): Promise<void>;
}

export function readSubstrateMrPublication(task: Task) {
  const intent = (task.payload as Record<string, unknown> | undefined)?.[key] as Record<string, unknown> | undefined;
  if (!intent || typeof intent.published !== "boolean" || typeof intent.headSha !== "string" || !sha.test(intent.headSha)
    || intent.baseSha !== task.headSha || intent.sourceBranch !== task.mergeRequest?.sourceBranch || !task.generation) return undefined;
  if (!intent.published && (typeof intent.candidateTree !== "string" || !sha.test(intent.candidateTree))) return undefined;
  let approval: ReturnType<typeof publicationBinding>;
  try { approval = publicationBinding(task); }
  catch { return undefined; }
  if (Object.entries(approval).some(([name, value]) => intent[name] !== value)) return undefined;
  return { headSha: intent.headSha, generation: task.generation, published: intent.published };
}

export function readPublishedSubstrateApprovedMr(task: Task) {
  const publication = readSubstrateMrPublication(task);
  if (publication?.published) return { headSha: publication.headSha, generation: publication.generation };
}

export type MrCandidate = SubstrateGitCandidate | { approvedAgyPatch: Pick<AppConfig, "codingAgentAddons"> };

export async function publishSubstrateApprovedMrCandidate(
  task: Task,
  owner: string,
  candidate: MrCandidate,
  deps: ApprovedMrPublisherDeps,
  signal: AbortSignal,
): Promise<{ headSha: string }> {
  signal.throwIfAborted();
  const current = await deps.store.getTask(task.id);
  const previous = (current?.payload as Record<string, unknown> | undefined)?.[key] as Record<string, unknown> | undefined;
  const knownHead = typeof previous?.headSha === "string" && sha.test(previous.headSha) ? previous.headSha : undefined;
  const approval = publicationBinding(task);
  const verifyApproval = async (publishedHead?: string) => {
    const scope = await loadPublicationScope(deps.store, task.id, owner, publishedHead, approval);
    if ("approvedAgyPatch" in candidate) {
      if (scope.kind !== "merge-request" || !scope.artifact || !("markdown" in scope)) {
        throw new Error("AGY requires an approved merge request plan");
      }
      const patch = readApprovedAgyPatch(candidate.approvedAgyPatch, scope.task,
        await deps.store.getTask(scope.artifact.taskId), scope.markdown);
      return { scope, patch };
    }
    if (!isPinnedSubstrateReview(scope.task) || scope.task.agent !== "codex") {
      throw new Error("Native implementation requires a Codex Git candidate");
    }
    return { scope };
  };
  const { scope: approved, patch } = await verifyApproval(knownHead);
  const { artifact, task: approvedTask } = approved;
  const mr = approvedTask.mergeRequest;
  if (!mr || approved.kind !== "merge-request" ||
    (mr.sourceProject && (mr.sourceProject.id !== approvedTask.project.id ||
      mr.sourceProject.pathWithNamespace !== approvedTask.project.pathWithNamespace))) {
    throw new Error("Native implementation requires its original direct merge request");
  }
  const scope = { project: approved.task.project, sourceBranch: mr.sourceBranch, baseSha: approved.task.headSha };
  const frozen = { ...approval, baseSha: scope.baseSha, sourceBranch: scope.sourceBranch,
    ...("approvedAgyPatch" in candidate
      ? { candidateTree: patch!.candidateTree, agyPath: patch!.replacement.path, agyLine: patch!.replacement.line }
      : { candidateTree: candidate.candidateTree, bundleSha256: candidate.bundleSha256 }) };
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
    await verifyApproval(knownHead);
    await save(knownHead, true);
    return { headSha: knownHead };
  }
  if (previous?.published === true || remoteHead !== scope.baseSha) throw new Error("Approved merge request branch changed before publication");

  const prepare = (path: string) => deps.workspace.prepareVerifiedImplementationReference(path, scope);
  const publish = async ({ workspacePath, candidateTree }: { workspacePath: string; candidateTree: string }) => {
      if (candidateTree !== frozen.candidateTree) throw new Error("Implementation differs from the approved tree");
      await verifyApproval();
      const { headSha } = await deps.workspace.createVerifiedImplementationCommit({
        workspacePath, candidateTree, baseSha: scope.baseSha, approvedAt: artifact?.approvedAt ?? approved.task.createdAt,
        identity: auth, subject: artifact ? "fix: implement approved merge request plan" : "fix: apply requested merge request changes",
        body: artifact ? `Refs: !${mr.iid}\nApproved plan: ${artifact.planHash}` : `Refs: !${mr.iid}\nImplementation task: ${task.id}`,
      });
      if (knownHead && headSha !== knownHead) throw new Error("Native implementation commit identity changed on retry");
      await save(headSha, false);
      const { scope: current } = await verifyApproval();
      await deps.beforePush?.(current.task);
      signal.throwIfAborted();
      try {
        const pushed = await deps.workspace.publishVerifiedImplementationCommit({ ...scope, workspacePath, headSha, auth });
        if (pushed.headSha !== headSha || await deps.readSource(approved.task, auth, signal) !== headSha) {
          throw new Error("GitLab has not confirmed the implementation commit");
        }
      } catch {
        signal.throwIfAborted();
        throw new SubstratePublicationPending("Native implementation commit is pending GitLab reconciliation");
      }
      await save(headSha, true);
      return { headSha };
  };
  if ("approvedAgyPatch" in candidate) {
    return withAgyPatchTree(patch!.replacement, scope.baseSha, prepare, signal, publish);
  }
  return withVerifiedSubstrateGitCandidate(candidate, { kind: "implementation", baseSha: scope.baseSha }, prepare, publish, signal);
}
