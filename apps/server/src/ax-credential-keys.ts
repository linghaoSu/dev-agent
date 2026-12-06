import { createHash } from "node:crypto";

export { nativeCredentialKey as axNativeCredentialKey } from "./runtime/native-credential-key.ts";

// AX workspace writer keys. A leaf module so the controlled backend stop can name
// the rows it deletes without importing the reservation module itself (which
// imports the stop path back). `ax-credential-reservation.ts` re-exports these.

export function axMergeRequestWriterKey(projectId: number, mergeRequestIid: number): string {
  if (!Number.isSafeInteger(projectId) || projectId <= 0 || !Number.isSafeInteger(mergeRequestIid) || mergeRequestIid <= 0) throw new Error("Invalid AX MR writer identity");
  return createHash("sha256").update(JSON.stringify(["ax-mr-writer", projectId, mergeRequestIid])).digest("hex");
}

/** Issue workspaces are owned by Task, unlike the shared MR checkout. */
export function axIssueWorkspaceWriterKey(taskId: string): string {
  if (!taskId) throw new Error("Invalid AX Issue workspace identity");
  return createHash("sha256").update(JSON.stringify(["ax-issue-workspace", taskId])).digest("hex");
}
