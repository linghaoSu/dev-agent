import type { ProjectRef, Task } from "@ci-agent/shared";

const sha = /^[a-f0-9]{40}$/;

export function frozenRebaseTarget(payload: unknown): { targetProjectId: number; targetHeadSha: string } | undefined {
  const root = record(payload);
  const rebase = record(root?.ciRebase) ?? record(root?.ciCommits);
  const targetProjectId = rebase?.targetProjectId;
  const targetHeadSha = rebase?.targetHeadSha;
  if (typeof targetProjectId !== "number" || typeof targetHeadSha !== "string" || !sha.test(targetHeadSha)) return undefined;
  return { targetProjectId, targetHeadSha };
}

export function commitsWithRebase(task: Pick<Task, "trigger" | "command" | "payload">): boolean {
  return task.trigger === "CI_COMMITS" && (record(record(task.payload)?.ciCommits)?.rebase === true
    || (task.command?.kind === "ci-commits" && task.command.rebase === true));
}

export interface FrozenRebaseRefs {
  sourceProject: ProjectRef;
  targetProject: ProjectRef;
  sourceBranch: string;
  targetBranch: string;
  sourceSha: string;
  targetSha: string;
}

export function frozenRebaseRefs(task: Pick<Task, "trigger" | "mergeRequest" | "project" | "headSha" | "payload">): FrozenRebaseRefs | undefined {
  if ((task.trigger !== "CI_REBASE" && task.trigger !== "CI_COMMITS") || !task.mergeRequest || !task.headSha || !sha.test(task.headSha)) return undefined;
  const target = frozenRebaseTarget(task.payload);
  if (!target || target.targetProjectId !== task.project.id) return undefined;
  const { sourceBranch, targetBranch, sourceProject = task.project, targetProject = task.project } = task.mergeRequest;
  if (targetProject.id !== task.project.id) return undefined;
  return { sourceProject, targetProject, sourceBranch, targetBranch, sourceSha: task.headSha, targetSha: target.targetHeadSha };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
