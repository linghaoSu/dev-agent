import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createLiveAnswerAccess } from "../apps/server/src/runtime/substrate/live-answer-access.ts";
import { nativeAnswerScope, nativeTurnNoteDigest } from "../apps/server/src/runtime/substrate/live-answer-worker.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";

async function fixture() {
  const store = new InMemoryStore();
  const project = { id: 42, pathWithNamespace: "sample/project" };
  const mergeRequest = { iid: 8, sourceBranch: "topic", targetBranch: "main" };
  const headSha = "a".repeat(40);
  const triggerActor = { gitlabUserId: 9, username: "sample", email: "sample@example.com" };
  const base = { project, mergeRequest, headSha, generation: 1, triggerActor, agent: "codex" as const };
  const credentialId = "personal";
  const route = { runnerSubstrateReview: true,
    providerResolved: { credentialId, actual: "custom", gateway: "codex-native-oauth" } };
  await store.upsertMergeRequestLifecycle({ projectId: 42, mergeRequestIid: 8, generation: 1, headSha,
    status: "OPEN", workspacePath: "", containerId: "" });
  const source = await store.createTask({ ...base, trigger: "SLASH_REVIEW", payload: route });
  await store.updateTask(source.id, { status: "COMPLETED", reportStatus: "REPORTED", reportableGeneration: 1,
    reportableHeadSha: headSha });
  await store.createCredential({ id: credentialId, agent: "codex", method: "oauth", label: "synthetic",
    ownerGitlabUserId: 9, ownerUsername: "sample" });
  const expires = new Date(Date.now() + 60_000).toISOString();
  const session = await store.createSession(source.id, "codex", undefined, expires);
  await store.bindSessionUser(source.id, 9, "sample");
  const turnId = randomUUID();
  const message = "approved-terminal-turn=" + turnId + "\nWhy?";
  const note = { id: 292, author: { id: 9 }, project_id: 42, noteable_id: 80, noteable_iid: 8,
    noteable_type: "MergeRequest", body: "/ask " + message, system: false, internal: false };
  const created = await store.createTask({ ...base, trigger: "SESSION_ASK", command: { kind: "ask", message },
    payload: { ...route, [nativeTurnNoteDigest]: createHash("sha256").update(note.body).digest("hex"),
      axPublicMrQuestion: { reviewTaskId: source.id, noteId: 292, gitlabUserId: 9, credentialId,
        liveSelection: { sessionId: session.id, turnId } } } });
  const task = await store.updateTask(created.id, { status: "RUNNING", runOwner: "claim", runClaimUntil: expires });
  const scope = nativeAnswerScope(task)!;
  const user = { id: 9, username: "sample", accessTokenExpiresAt: expires, scopes: ["read_api"], accessToken: "fixture" };
  const mr = { id: 80, project_id: 42, iid: 8, state: "opened", sha: headSha, diff_refs: { head_sha: headSha } };
  const getMergeRequestNote = vi.fn(async () => note);
  const gitlabForUser = vi.fn(() => ({ getMergeRequest: async () => mr, getMergeRequestNote }));
  const projectAccessLevel = vi.fn(async (): Promise<number | "unavailable"> => 30);
  const attribution = { credentialId, source: "explicit" as const, label: "synthetic", ownerUsername: "sample" };
  const controller = new AbortController();
  const authorize = createLiveAnswerAccess({ store, gitlabForUser,
    userAuth: { authenticateUserId: async () => user, projectAccessLevel },
    resolveCredentialAttribution: async () => attribution });
  return { store, scope, source, task, user, mr, note, controller, attribution, getMergeRequestNote,
    gitlabForUser, projectAccessLevel, check: () => authorize(task, scope, controller.signal) };
}

describe("native terminal answer access", () => {
  it("requires a fresh exact public note even when its parsed command is unchanged", async () => {
    const f = await fixture();
    expect(await f.check()).toBe(true);
    expect(f.gitlabForUser).toHaveBeenCalledWith(f.user.accessToken);
    expect(f.getMergeRequestNote).toHaveBeenCalledWith(42, 8, 292, { signal: f.controller.signal, maxBytes: 64 * 1024 });
    f.note.body += " ";
    expect(await f.check()).toBe(false);
    expect(f.getMergeRequestNote).toHaveBeenCalledTimes(2);
  });

  it.each([{ internal: true }, { confidential: true }, { author: { id: 8 } }, { system: true },
    { id: 293 }, { project_id: 43 }, { noteable_id: 81 }, { noteable_iid: 9 }, { noteable_type: "Issue" }])(
    "refuses a changed or non-public note %j", async change => {
      const f = await fixture();
      Object.assign(f.note, change);
      expect(await f.check()).toBe(false);
    });

  it("rejects a replaced project, closed MR or disagreeing diff even with the same SHA", async () => {
    const f = await fixture();
    f.mr.project_id++;
    expect(await f.check()).toBe(false);
    f.mr.project_id--;
    f.mr.state = "closed";
    expect(await f.check()).toBe(false);
    f.mr.state = "opened";
    f.mr.diff_refs.head_sha = "b".repeat(40);
    expect(await f.check()).toBe(false);
  });

  it("does not use another user, expired login, stale attribution or cached access", async () => {
    const f = await fixture();
    expect(await f.check()).toBe(true);
    f.projectAccessLevel.mockResolvedValueOnce("unavailable").mockResolvedValueOnce(20);
    expect(await f.check()).toBe(false);
    expect(await f.check()).toBe(false);
    f.user.id++;
    expect(await f.check()).toBe(false);
    f.user.id--;
    f.user.accessTokenExpiresAt = "invalid";
    expect(await f.check()).toBe(false);
    expect(f.gitlabForUser).toHaveBeenCalledOnce();
    f.user.accessTokenExpiresAt = new Date(Date.now() + 30_000).toISOString();
    f.attribution.credentialId = "other";
    expect(await f.check()).toBe(false);
  });

  it("rechecks the original published review and the claim after GitLab I/O", async () => {
    const f = await fixture();
    await f.store.updateTask(f.source.id, { reportableGeneration: 2 });
    expect(await f.check()).toBe(false);
    await f.store.updateTask(f.source.id, { reportableGeneration: 1 });
    f.getMergeRequestNote.mockImplementationOnce(async () => {
      await f.store.updateTask(f.task.id, { runOwner: "replacement" });
      return f.note;
    });
    expect(await f.check()).toBe(false);
  });

  it("fails closed on a disconnected session, abort or transport error", async () => {
    const f = await fixture();
    f.getMergeRequestNote.mockRejectedValueOnce(new Error("private"));
    expect(await f.check()).toBe(false);
    vi.spyOn(f.store, "getSession").mockResolvedValueOnce(undefined);
    expect(await f.check()).toBe(false);
    f.getMergeRequestNote.mockImplementationOnce(async () => { f.controller.abort(); return f.note; });
    expect(await f.check()).toBe(false);
    expect(f.getMergeRequestNote).toHaveBeenCalledTimes(3);
  });
});
