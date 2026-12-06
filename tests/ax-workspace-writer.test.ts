// consolidation-plan-2026-11「1.6 的 MR 拆分」W1: the AX workspace single writer behind its own file (ax-workspace-writer.ts).
// Pins that the helpers give exactly what each call site wrote inline before (key, writer flag, claim), and that taking,
// finding and releasing a writer still go to the same reservation table and the same reservation functions.
import { describe, expect, it, vi } from "vitest";

import type { Task } from "../packages/shared/src/index.ts";
import { nativeCredentialKey } from "../apps/server/src/runtime/native-credential-key.ts";

const acquire = vi.hoisted(() => vi.fn());
const release = vi.hoisted(() => vi.fn());
vi.mock("../apps/server/src/runtime/ax/credentials/ax-credential-reservation.ts", async (original) => ({
  ...(await original<object>()),
  acquireAxCredentialReservation: acquire,
  releaseAxWorkspaceWriter: release,
}));

const writer = await import("../apps/server/src/runtime/ax/workspace/ax-workspace-writer.ts");
const keys = await import("../apps/server/src/runtime/ax/workspace/writer-keys.ts");
const reservation = await import("../apps/server/src/runtime/ax/credentials/ax-credential-reservation.ts");

const project = { id: 7, pathWithNamespace: "fe/app" };
const mrTask = { id: "task-mr", project, mergeRequest: { iid: 482, title: "t", sourceBranch: "f", targetBranch: "main" } } as unknown as Task;
const issueTask = { id: "task-issue", project, issue: { iid: 9, title: "t" } } as unknown as Task;
const bothTask = { ...mrTask, issue: { iid: 9, title: "t" } } as unknown as Task;
const neither = { id: "task-none", project } as unknown as Task;
const base = { taskId: "task-mr", runOwner: "owner-1", attemptId: "agent-1" };

describe("the AX workspace writer's identity (1.6 W1)", () => {
  it("keys an MR task by its MR, an Issue task by the task, and neither by nothing — as the inline ternaries did", () => {
    expect(writer.axWorkspaceWriterKey(mrTask)).toBe(keys.axMergeRequestWriterKey(7, 482));
    expect(writer.axWorkspaceWriterKey(issueTask)).toBe(keys.axIssueWorkspaceWriterKey("task-issue"));
    // An MR wins over an Issue, as `task.mergeRequest ? … : task.issue ? … : undefined` did.
    expect(writer.axWorkspaceWriterKey(bothTask)).toBe(keys.axMergeRequestWriterKey(7, 482));
    expect(writer.axWorkspaceWriterKey(neither)).toBeUndefined();
  });

  it("marks only the task's own writer key, with the flag of its kind", () => {
    expect(writer.axWorkspaceWriterFlag(mrTask, keys.axMergeRequestWriterKey(7, 482))).toEqual({ mrWriter: true });
    expect(writer.axWorkspaceWriterFlag(issueTask, keys.axIssueWorkspaceWriterKey("task-issue"))).toEqual({ issueWriter: true });
    expect(writer.axWorkspaceWriterFlag(mrTask, nativeCredentialKey("codex", "cred-1"))).toEqual({});
    expect(writer.axWorkspaceWriterFlag(neither, keys.axIssueWorkspaceWriterKey("task-none"))).toEqual({});
  });

  it("builds the same claims the call sites built inline, other fields kept", () => {
    expect(writer.axWorkspaceWriterClaim(mrTask, base)).toEqual({ ...base, key: keys.axMergeRequestWriterKey(7, 482), mrWriter: true });
    expect(writer.axWorkspaceWriterClaim(issueTask, base)).toEqual({ ...base, key: keys.axIssueWorkspaceWriterKey("task-issue"), issueWriter: true });
    expect(writer.axWorkspaceWriterClaim(neither, base)).toBeUndefined();
    // The native agent stage and a Session take only an MR writer.
    const session = { ...base, session: { sessionId: "s1", gitlabUserId: 42 } };
    expect(writer.axMergeRequestWriterClaim(mrTask, session)).toEqual({ ...session, key: keys.axMergeRequestWriterKey(7, 482), mrWriter: true });
    expect(writer.axMergeRequestWriterClaim(issueTask, base)).toBeUndefined();
  });
});

describe("taking, finding and releasing a writer (1.6 W1)", () => {
  it("takes it through the same reservation function, in the same table", async () => {
    const row = { key: "k", token: "tok", attemptId: "agent-1" };
    acquire.mockResolvedValueOnce(row);
    const db = {} as never;
    const claim = writer.axWorkspaceWriterClaim(mrTask, base)!;
    expect(await writer.acquireAxWorkspaceWriter(db, claim)).toBe(row);
    expect(acquire).toHaveBeenCalledWith(db, claim);
  });

  it("reads a writer row by key with the same unlocked read, and releases through the same function", async () => {
    const findUnique = vi.fn(async () => ({ key: "k" }));
    const db = { axCredentialReservation: { findUnique } } as never;
    expect(await writer.findAxWorkspaceWriterRow(db, "k")).toEqual({ key: "k" });
    expect(findUnique).toHaveBeenCalledWith({ where: { key: "k" } });
    expect(writer.releaseAxWorkspaceWriter).toBe(reservation.releaseAxWorkspaceWriter);
    expect(writer.readAxMrAgentResult).toBe(reservation.readAxMrAgentResult);
  });
});
