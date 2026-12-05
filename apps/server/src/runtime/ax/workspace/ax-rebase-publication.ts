import type { Task } from "@ci-agent/shared";
import type { PublishVerifiedRebaseInput } from "../../../workspace.ts";

const sha = /^[a-f0-9]{40}$/;
export const AX_REBASE_PUBLICATION_KEY = "axRebasePublication";

export type RebaseProjects = Pick<PublishVerifiedRebaseInput, "sourceProject" | "targetProject" | "sourceBranch" | "targetBranch" | "sourceSha" | "targetSha">;
export type AxRebasePublication = Omit<PublishVerifiedRebaseInput, "auth"> & { generation: number; published?: true };

export function frozenRebaseTarget(payload: unknown): { targetProjectId: number; targetHeadSha: string } | undefined {
  const rebase = record(record(payload)?.ciRebase);
  const targetProjectId = rebase?.targetProjectId;
  const targetHeadSha = rebase?.targetHeadSha;
  if (typeof targetProjectId !== "number" || typeof targetHeadSha !== "string" || !sha.test(targetHeadSha)) return undefined;
  return { targetProjectId, targetHeadSha };
}

export function frozenAxRebase(task: Task): RebaseProjects | undefined {
  if (task.trigger !== "CI_REBASE" || !task.mergeRequest || !task.headSha || !sha.test(task.headSha)) return undefined;
  const target = frozenRebaseTarget(task.payload);
  if (!target || target.targetProjectId !== task.project.id) return undefined;
  const { sourceBranch, targetBranch, sourceProject = task.project, targetProject = task.project } = task.mergeRequest;
  if (targetProject.id !== task.project.id) return undefined;
  return { sourceProject, targetProject, sourceBranch, targetBranch, sourceSha: task.headSha, targetSha: target.targetHeadSha };
}

export function readAxRebasePublication(task: Task): AxRebasePublication | undefined {
  const raw = record(task.payload)?.[AX_REBASE_PUBLICATION_KEY];
  if (raw === undefined) return undefined;
  const saved = record(raw);
  const frozen = frozenAxRebase(task);
  if (!saved || !frozen || !task.workspacePath || !task.generation || saved.generation !== task.generation ||
      saved.workspacePath !== task.workspacePath || !sameProjectsAndRefs(frozen, saved) ||
      typeof saved.candidateSha !== "string" || !sha.test(saved.candidateSha) ||
      typeof saved.candidateTree !== "string" || !sha.test(saved.candidateTree)) {
    throw new Error("AX rebase publication differs from the frozen Task");
  }
  return { ...frozen, workspacePath: task.workspacePath, generation: task.generation,
    candidateSha: saved.candidateSha, candidateTree: saved.candidateTree, ...(saved.published === true ? { published: true } : {}) };
}

export function assertAxRebaseOperation(task: Task, operation: { kind: "rebaseCandidateProof"; sourceSha: string; targetSha: string; sourceBranch: string } |
  { kind: "publishVerifiedRebase"; input: PublishVerifiedRebaseInput }): void {
  if (operation.kind === "rebaseCandidateProof") {
    const frozen = frozenAxRebase(task);
    if (frozen?.sourceSha === operation.sourceSha && frozen?.targetSha === operation.targetSha && frozen?.sourceBranch === operation.sourceBranch) return;
  } else {
    const intent = readAxRebasePublication(task);
    if (intent && sameProjectsAndRefs(intent, operation.input) && intent.workspacePath === operation.input.workspacePath &&
        intent.candidateSha === operation.input.candidateSha && intent.candidateTree === operation.input.candidateTree) return;
  }
  throw new Error("AX rebase operation requires the frozen Task publication intent");
}

function sameProjectsAndRefs(frozen: RebaseProjects, candidate: unknown): boolean {
  const input = record(candidate);
  if (!input) return false;
  const source = record(input.sourceProject), target = record(input.targetProject);
  return source?.id === frozen.sourceProject.id && source.pathWithNamespace === frozen.sourceProject.pathWithNamespace &&
    target?.id === frozen.targetProject.id && target.pathWithNamespace === frozen.targetProject.pathWithNamespace &&
    input.sourceBranch === frozen.sourceBranch && input.targetBranch === frozen.targetBranch &&
    input.sourceSha === frozen.sourceSha && input.targetSha === frozen.targetSha;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
