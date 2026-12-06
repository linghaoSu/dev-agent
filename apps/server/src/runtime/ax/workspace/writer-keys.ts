import { createHash } from "node:crypto";

// This leaf module lets task cleanup name a writer row without loading the reservation module.

export function axMergeRequestWriterKey(projectId: number, mergeRequestIid: number): string {
  if (!Number.isSafeInteger(projectId) || projectId <= 0 || !Number.isSafeInteger(mergeRequestIid) || mergeRequestIid <= 0) throw new Error("Invalid AX MR writer identity");
  return createHash("sha256").update(JSON.stringify(["ax-mr-writer", projectId, mergeRequestIid])).digest("hex");
}

/** Issue workspaces are owned by Task, unlike the shared MR checkout. */
export function axIssueWorkspaceWriterKey(taskId: string): string {
  if (!taskId) throw new Error("Invalid AX Issue workspace identity");
  return createHash("sha256").update(JSON.stringify(["ax-issue-workspace", taskId])).digest("hex");
}
