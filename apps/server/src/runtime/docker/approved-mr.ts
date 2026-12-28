import type { GitLabClient, GitLabCommit } from "@ci-agent/gitlab";
import type { Task } from "@ci-agent/shared";
import { isAgyPatchTask } from "../../agy-mr-patch.ts";
import { isPinnedSubstrateReview, savedRunnerRoute } from "../../runner-route.ts";
import type { DockerRetainedExecutionIntent, TaskStore } from "../../store.ts";
import { approvedMrWorkspacePath, type WorkspaceProvider } from "../../workspace.ts";
import { loadSubstrateApprovedImplementation, nativeApprovalBinding } from "../substrate/approved-implementation.ts";
import { withVerifiedSubstrateGitCandidate } from "../substrate/git-candidate.ts";
import { SubstratePublicationPending } from "../substrate/publication-pending.ts";

export function dockerApprovedMr(task: Task) {
  return task.trigger === "MR_FIX_PLAN_APPROVED_IMPLEMENTATION" && !isPinnedSubstrateReview(task)
    && savedRunnerRoute(task) !== "ax" && !isAgyPatchTask(task, "publish");
}

export function hasDockerMrPublication(task: Task) {
  return dockerApprovedMr(task) && Object.hasOwn(task.payload ?? {}, "mrPublication");
}

type Execution = DockerRetainedExecutionIntent & { execId: string; commandHash: string; engineId: string };
export type MrRecovery = NonNullable<Task["mrRecovery"]> & { prior?: Execution };

export function recoveryFor(task: Task): MrRecovery | undefined {
  return (task.payload as { mrRecovery?: MrRecovery } | undefined)?.mrRecovery;
}

export function implementationAttempt(task: Task): Execution | undefined {
  return (task.payload as { mrImplementation?: Execution } | undefined)?.mrImplementation;
}

export function beforeDockerMrDispatch(task: Task): boolean {
  return !implementationAttempt(task) && !task.runnerExecution && task.workerPhase !== "EXECUTING"
    && !(task.payload as { taskBranchReadback?: unknown } | undefined)?.taskBranchReadback
    && (!task.startedAt || task.workerPhase === "PREPARING" || (!task.workspacePath && !task.containerId));
}

export function verifyMrAttempt(source: Task, current: Task, root: string) {
  const attempt = implementationAttempt(source);
  const mr = source.mergeRequest;
  if (!attempt?.serverPublishedMr || !dockerApprovedMr(source) || !mr || !source.generation || !source.headSha ||
    hasDockerMrPublication(source) || attempt.taskId !== source.id || !attempt.runOwner ||
    attempt.headSha !== source.headSha || attempt.containerName !== source.containerId ||
    attempt.workspacePath !== source.workspacePath ||
    attempt.workspacePath !== approvedMrWorkspacePath(root, source.project.id, mr.iid, source.generation, attempt) ||
    ![attempt.containerId, attempt.execId, attempt.commandHash].every(value => typeof value === "string" && /^[0-9a-f]{64}$/.test(value)) ||
    !/^sha256:[0-9a-f]{64}$/.test(attempt.imageId) || !attempt.engineId) return;
  const expected = { ...binding(current), taskId: source.id };
  if (JSON.stringify(binding(source)) !== JSON.stringify(expected)) return;
  return attempt;
}

function binding(task: Task) {
  const mr = task.mergeRequest!;
  const source = mr.sourceProject ?? task.project;
  return { ...nativeApprovalBinding(task), taskId: task.id, generation: task.generation, baseSha: task.headSha,
    projectId: task.project.id, iid: mr.iid, sourceId: source.id, sourcePath: source.pathWithNamespace,
    sourceBranch: mr.sourceBranch, targetBranch: mr.targetBranch };
}

export function readDockerMrPublication(task: Task) {
  if (!hasDockerMrPublication(task) || !task.mergeRequest || !task.generation) return;
  const value = (task.payload as { mrPublication?: Record<string, unknown> }).mrPublication;
  if (!value || typeof value.headSha !== "string" || !/^[a-f0-9]{40}$/.test(value.headSha) || value.headSha === task.headSha
    || typeof value.published !== "boolean") return;
  try {
    if (Object.entries(binding(task)).some(([key, expected]) => value[key] !== expected)) return;
    return { headSha: value.headSha, published: value.published, generation: task.generation };
  } catch { return; }
}

type Workspace = Pick<WorkspaceProvider, "prepareVerifiedImplementationReference" | "publishVerifiedImplementationCommit"
  | "readDockerHead" | "exportDockerCommitsCandidate">;

export async function publishDockerMr(task: Task, owner: string, deps: {
  store: TaskStore;
  workspace: Partial<Workspace>;
  authorize(task: Task): Promise<{ token: string; email: string }>;
  readSource(task: Task, token: string, signal: AbortSignal): Promise<string>;
  readCommit: GitLabClient["getCommit"];
}, signal: AbortSignal) {
  if (!dockerApprovedMr(task) || !task.mergeRequest || !task.headSha || !task.generation) throw new Error("无法确认 Docker 实施任务。");
  const { store, workspace } = deps;
  const pin = binding(task);
  const scope = { project: task.mergeRequest.sourceProject ?? task.project,
    sourceBranch: task.mergeRequest.sourceBranch, baseSha: task.headSha };
  const verify = async (sha?: string) => {
    signal.throwIfAborted();
    const current = await loadSubstrateApprovedImplementation(store, task.id, owner, sha, nativeApprovalBinding(task));
    if (!dockerApprovedMr(current.task) || JSON.stringify(binding(current.task)) !== JSON.stringify(pin)) {
      throw new Error("原实施任务的批准版本或源分支已变化。");
    }
    return current.task;
  };
  const save = async (headSha: string, published: boolean) => {
    signal.throwIfAborted();
    const saved = await store.setTaskPayloadKeyIfStatus({ id: task.id, status: "RUNNING", liveRunOwner: owner,
      key: "mrPublication", ifAbsent: !published, value: { ...pin, headSha, published } });
    if (!saved) throw new Error("当前任务已失去发布权，或已登记推送。");
    return saved;
  };
  const confirm = async (headSha: string) => {
    const current = await verify(headSha);
    const auth = await deps.authorize(current);
    if (readDockerMrPublication(current)?.headSha !== headSha) throw new Error("无法确认原发布记录。");
    try {
      const commit: GitLabCommit = await deps.readCommit(scope.project.id, headSha, signal);
      if (commit.id === headSha && commit.parent_ids?.length === 1 && commit.parent_ids[0] === scope.baseSha
        && commit.author_email === auth.email && commit.committer_email === auth.email
        && await deps.readSource(current, auth.token, signal) === headSha) {
        await verify(headSha);
        return await save(headSha, true);
      }
    } catch { signal.throwIfAborted(); }
    throw new SubstratePublicationPending("已登记推送，等待核对远端提交。不会再次推送。");
  };
  const intent = readDockerMrPublication(task);
  if (intent) return confirm(intent.headSha);
  if (hasDockerMrPublication(task)) throw new Error("原发布记录不完整，已暂停推送。");
  const current = await verify();
  const auth = await deps.authorize(current);
  const checkout = current.workspacePath;
  if (!checkout || checkout !== task.workspacePath || !workspace.readDockerHead || !workspace.exportDockerCommitsCandidate
    || !workspace.prepareVerifiedImplementationReference || !workspace.publishVerifiedImplementationCommit) {
    throw new Error("当前 Worker 无法核对本地实施候选。");
  }
  const sha = await workspace.readDockerHead(checkout);
  if (sha === scope.baseSha) throw new Error("未创建本地修复提交，未推送。");
  const candidate = await workspace.exportDockerCommitsCandidate(checkout,
    { sourceSha: scope.baseSha, targetSha: scope.baseSha }, sha, true, signal);
  return withVerifiedSubstrateGitCandidate(candidate,
    { kind: "implementation", baseSha: scope.baseSha, commitEmail: auth.email },
    path => workspace.prepareVerifiedImplementationReference!(path, scope),
    async ({ workspacePath, candidateSha }) => {
      const latest = await verify();
      const fresh = await deps.authorize(latest);
      if (fresh.email !== auth.email || await deps.readSource(latest, fresh.token, signal) !== scope.baseSha) {
        throw new Error("原批准人或源分支已变化，未推送。");
      }
      await save(candidateSha, false);
      await verify();
      signal.throwIfAborted();
      try {
        await workspace.publishVerifiedImplementationCommit!({ ...scope, headSha: candidateSha, workspacePath,
          auth: { token: fresh.token, username: "oauth2" } });
      } catch {
        // The ref may have moved even if the transport never returned a result.
        signal.throwIfAborted();
      }
      return confirm(candidateSha);
    }, signal);
}
