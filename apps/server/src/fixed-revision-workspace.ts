import type { MergeRequestRef, ProjectRef, Task } from "@ci-agent/shared";

/** The owner and commits of a task-scoped read workspace. The head comes first. */
export interface FixedRevisionWorkspace {
  mergeRequest: MergeRequestRef;
  ownerId: string;
  shas: readonly string[];
}

interface FixedRevisionRequest extends FixedRevisionWorkspace {
  project: ProjectRef;
  headSha: string;
  shas: string[];
}

/** Build the read request from the saved task, independently of its runtime and filesystem. */
export function fixedRevisionRequest(task: Pick<Task, "id" | "project" | "mergeRequest" | "headSha">,
  requiredShas: readonly string[]): FixedRevisionRequest | undefined {
  const { project, mergeRequest, headSha } = task;
  if (!mergeRequest || !isCommitSha(headSha) || !Number.isSafeInteger(project?.id) || project.id <= 0 ||
      typeof project.pathWithNamespace !== "string" || !project.pathWithNamespace.trim()) return undefined;
  const request = { project, mergeRequest, headSha, ownerId: task.id, shas: [...new Set([headSha, ...requiredShas])] };
  if (!matchesFixedRevision(request, headSha)) return undefined;
  assertFixedRevisionProject(project, mergeRequest);
  return request;
}

export function isCommitSha(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{40}$/.test(value);
}

export function matchesFixedRevision(workspace: FixedRevisionWorkspace | undefined, head: unknown): boolean {
  if (!workspace?.mergeRequest) return false;
  const { mergeRequest, ownerId, shas } = workspace;
  return Number.isSafeInteger(mergeRequest.iid) && mergeRequest.iid > 0 &&
    typeof ownerId === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(ownerId) &&
    Array.isArray(shas) && isCommitSha(head) && shas[0] === head &&
    shas.every(isCommitSha) && new Set(shas).size === shas.length;
}

export function assertFixedRevisionProject(project: ProjectRef, mergeRequest: MergeRequestRef): void {
  const same = (other: ProjectRef) => other.id === project.id && other.pathWithNamespace === project.pathWithNamespace;
  const { targetProject, sourceProject } = mergeRequest;
  if (targetProject && !same(targetProject)) throw new Error("merge request target project does not match task project");
  if (sourceProject && (sourceProject.id === project.id || sourceProject.pathWithNamespace === project.pathWithNamespace) && !same(sourceProject)) {
    throw new Error("merge request source project conflicts with task project");
  }
}
