/**
 * Phase 2 2.3-3: the AX workspace source "commits" — a read-only snapshot task's own repository at its head, with the
 * other commits it reads (a review view: head, base and start; a comparison: those of both versions). Pure checks only,
 * shared by the server (before it uploads the input) and the in-sandbox command (before it runs Git), so neither trusts
 * the other's input.
 *
 * Where the commits come from: the server builds the source from the Task record only (axCommitsWorkspaceSource): the
 * head is the task's pinned headSha, the others come from the handler's snapshotShas, which read the review view rows the
 * server stored. Nothing an agent printed or a user typed reaches it. Git fetches every commit by SHA from the MR's own
 * source and target projects only: a head that cannot be fetched fails the preparation; any other commit that cannot be
 * fetched is only logged, and the read that needs it reports its own error.
 */
import type { MergeRequestRef, ProjectRef, Task } from "@ci-agent/shared";

export const AX_COMMITS_MAX = 16;

export interface AxCommitsSource {
  kind: "commits";
  mergeRequest: MergeRequestRef;
  /** The task the repository belongs to (its id); names the repository directory. */
  ownerId: string;
  /** The task's head first, then the other commits it reads; full 40-hex SHAs, no repeats. */
  shas: string[];
}

/** Throws unless the source is a well-formed "commits" source for this pinned head. */
export function assertAxCommitsSource(source: AxCommitsSource, expectedHeadSha: string | undefined): void {
  const shas = source?.shas;
  if (!source || source.kind !== "commits" || !source.mergeRequest || !Number.isSafeInteger(source.mergeRequest.iid) ||
      typeof source.ownerId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(source.ownerId) ||
      !Array.isArray(shas) || shas.length < 1 || shas.length > AX_COMMITS_MAX ||
      shas.some(sha => typeof sha !== "string" || !/^[a-f0-9]{40}$/.test(sha)) || new Set(shas).size !== shas.length ||
      typeof expectedHeadSha !== "string" || shas[0] !== expectedHeadSha) {
    throw new Error("Invalid AX commits workspace source");
  }
}

/** The "commits" source of a read-only snapshot task, built from its stored record and the commits its handler reads. */
export function axCommitsWorkspaceSource(task: Pick<Task, "id" | "mergeRequest" | "headSha">, requiredShas: readonly string[]): AxCommitsSource {
  if (!task.mergeRequest || !task.headSha) throw new Error("Invalid AX commits workspace source");
  const source: AxCommitsSource = { kind: "commits", mergeRequest: task.mergeRequest, ownerId: task.id,
    shas: [...new Set([task.headSha, ...requiredShas])] };
  assertAxCommitsSource(source, task.headSha);
  return source;
}

/** A task-owned snapshot of a server-pinned project commit. */
export interface AxProjectSource {
  kind: "project";
  ownerId: string;
}

export function assertAxProjectSource(source: AxProjectSource, project: ProjectRef, headSha: string | undefined): void {
  if (!source || source.kind !== "project" || typeof source.ownerId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(source.ownerId) ||
      !Number.isSafeInteger(project?.id) || project.id <= 0 || typeof project.pathWithNamespace !== "string" ||
      !project.pathWithNamespace.includes("/") || project.pathWithNamespace.split("/").some(part => !/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(part)) ||
      typeof headSha !== "string" || !/^[a-f0-9]{40}$/.test(headSha)) {
    throw new Error("Invalid AX project workspace source");
  }
}
