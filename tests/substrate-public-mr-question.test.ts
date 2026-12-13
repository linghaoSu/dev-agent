import { createHash, randomUUID } from "node:crypto";
import { dockerAskNoteDedupeKey } from "../apps/server/src/store.ts";
import { GitLabRequestError } from "../packages/gitlab/src/index.ts";
import { describe, expect, it, vi } from "vitest";

import { queueSubstratePublicMrQuestion } from "../apps/server/src/http/substrate-public-mr-question.ts";
import { rerunTask } from "../apps/server/src/http/task-rerun.ts";
import { matchesPublicMrQuestionCommand } from "../apps/server/src/review-question/public-task.ts";
import { GitLabReporter } from "../apps/server/src/reporter.ts";
import { claimQueuedStatusNoteCreation, drainStatusNoteWork, enableStatusNoteDrain, ensurePublicQuestionStatusNote } from "../apps/server/src/status-note.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";

type Request = Parameters<typeof queueSubstratePublicMrQuestion>[0];
const headSha = "a".repeat(40);

async function fixture(gateway = false) {
  const store = new InMemoryStore();
  const project = { id: 42, pathWithNamespace: "sample/project" };
  const mergeRequest = { iid: 8, sourceBranch: "topic", targetBranch: "main" };
  const scope = { projectId: project.id, mergeRequestIid: mergeRequest.iid, headSha, generation: 1 };
  await store.upsertMergeRequestLifecycle({ ...scope, status: "OPEN", workspacePath: "", containerId: "" });
  const source = await store.createTask({ project, mergeRequest, headSha, generation: 1, trigger: "SLASH_REVIEW", agent: "codex",
    triggerActor: { gitlabUserId: 9, username: "sample", email: "sample@example.com" },
    payload: { providerResolved: { credentialId: "owner-oauth", ...(gateway
      ? { actual: "custom", gateway: "codex-native-oauth" } : { actual: "default", nativeMethod: "oauth" }) } } });
  await store.updateTask(source.id, { status: "COMPLETED", reportStatus: "REPORTED", reportableGeneration: 1, reportableHeadSha: headSha });
  const { view } = await store.createReviewView({ ...scope, baseSha: "b".repeat(40), startSha: "c".repeat(40),
    reviewTaskId: source.id, status: "GENERATING" });
  await store.updateReviewView(view.id, { status: "READY",
    findingDiscussions: [{ findingIndex: 0, discussionId: "public", noteUrl: "/merge_requests/8#note_15" }] });
  await store.createCredential({ id: "owner-oauth", agent: "codex", method: "oauth", label: "synthetic",
    ownerGitlabUserId: 9, ownerUsername: "sample" });
  const enqueue = vi.fn(async (_id: string) => {});
  const createMergeRequestNote = vi.fn(async () => undefined);
  const preflight = vi.fn(async () => ({ admit: true, payload: { providerPreResolved: { agent: "codex", credentialId: "owner-oauth",
    method: "oauth", resolvedAt: new Date().toISOString() } } }));
  const note = { id: 292, author: { id: 9 }, body: "/ask what changed?", system: false, internal: false };
  const getMergeRequestNote = vi.fn(async () => note);
  const request = {
    config: { gitlabUrl: "https://gitlab.example.com", webhookSecret: "synthetic" }, webhookAuthenticated: true,
    command: { kind: "ask", message: "what changed?" },
    payload: { project: { id: 42, path_with_namespace: "sample/project" }, user: { id: 9 },
      merge_request: { iid: 8, source_branch: "topic", target_branch: "main", last_commit: { id: headSha } },
      object_attributes: { id: 292, note: note.body } },
    store, queue: { enqueue },
    userAuth: { authenticateUserId: async () => ({ id: 9, username: "sample", scopes: ["read_api"], accessToken: "synthetic",
      accessTokenExpiresAt: new Date(Date.now() + 60_000).toISOString() }),
      projectAccessLevel: vi.fn(async (): Promise<number | "unavailable"> => 20) },
    gitlabClient: { getMergeRequestNote, createMergeRequestNote },
    gitlabUserClientFactory: () => ({ getMergeRequest: async () => ({ id: 80, iid: 8, state: "opened", project_id: 42, sha: headSha }) }),
    launchGate: { preflight },
  } as unknown as Request;
  return { request, enqueue, preflight, note, getMergeRequestNote, createMergeRequestNote, source };
}

describe("Substrate public MR question admission", () => {
  it("pins a native public question to the published review and its owner without a fallback route", async () => {
    const f = await fixture(true);
    const request = f.request;
    const queued = await queueSubstratePublicMrQuestion(request);
    expect(queued.status).toBe("queued");
    const task = await request.store.getTask(String(queued.taskId));
    expect(task?.payload).toMatchObject({ runnerSubstrateReview: true, providerRequest: { credentialId: "owner-oauth" },
      axPublicMrQuestion: { reviewTaskId: f.source.id, gitlabUserId: 9 } });
    expect(task?.payload).not.toHaveProperty("runnerRoute");
    expect(await queueSubstratePublicMrQuestion(request)).toEqual(queued);
  });

  it("keeps an open Substrate terminal private from the owner's public comment", async () => {
    const f = await fixture();
    const { store } = f.request;
    const ownerId = f.note.author.id;
    await store.updateTask(f.source.id, { payload: { ...(f.source.payload as Record<string, unknown>), runnerSubstrateReview: true } });
    await store.addLog(f.source.id, "stdout", "private-terminal-turn");
    const opened = await store.createSession(f.source.id, "codex", undefined, new Date(Date.now() + 60_000).toISOString());
    const bound = await store.bindSessionUser(f.source.id, ownerId, f.source.triggerActor!.username);
    expect(bound).toMatchObject({ id: opened.id, status: "OPEN", gitlabUserId: ownerId });

    await expect(queueSubstratePublicMrQuestion(f.request)).resolves.toEqual({ status: "ask_skipped", reason: "session_active" });
    expect(f.preflight).not.toHaveBeenCalled();
    expect(f.enqueue).not.toHaveBeenCalled();
    expect(f.createMergeRequestNote).toHaveBeenCalledOnce();
    expect(f.createMergeRequestNote).toHaveBeenCalledWith(expect.objectContaining({
      body: expect.stringContaining("只读取公开评审"),
    }));
    expect(f.createMergeRequestNote.mock.calls).not.toEqual(expect.arrayContaining([
      [expect.objectContaining({ body: expect.stringContaining("private-terminal-turn") })],
    ]));
    expect(await store.getSession(f.source.id)).toEqual(bound);

    await store.closeSession(f.source.id, opened.id, ownerId);
    const queued = await queueSubstratePublicMrQuestion(f.request);
    expect(queued.status).toBe("queued");
    expect((await store.getTask(String(queued.taskId)))?.payload).toMatchObject({
      axPublicMrQuestion: { reviewTaskId: f.source.id, gitlabUserId: ownerId },
    });
    expect(f.enqueue.mock.calls).toEqual([[queued.taskId]]);
  });

  it("allows webhook redelivery after a temporary membership read failure", async () => {
    const f = await fixture();
    const readAccess = vi.mocked(f.request.userAuth.projectAccessLevel);
    readAccess.mockResolvedValueOnce("unavailable").mockResolvedValueOnce(0);
    await expect(queueSubstratePublicMrQuestion(f.request)).rejects.toMatchObject({ statusCode: 503 });
    expect(f.createMergeRequestNote).not.toHaveBeenCalled();
    await expect(queueSubstratePublicMrQuestion(f.request)).resolves.toMatchObject({ reason: "gitlab_login_required" });
    expect(f.enqueue).not.toHaveBeenCalled();
    await expect(queueSubstratePublicMrQuestion(f.request)).resolves.toMatchObject({ status: "queued" });
    expect(f.enqueue).toHaveBeenCalledOnce();
  });

  it("reserves one original status note and reuses it for the answer across webhook replays", async () => {
    const f = await fixture();
    const { store } = f.request;
    enableStatusNoteDrain(store);
    const createMergeRequestNote = vi.fn(async () => ({ id: 101 }));
    const updateMergeRequestNote = vi.fn(async () => {});
    const reporter = new GitLabReporter({ createMergeRequestNote, updateMergeRequestNote, createIssueNote: async () => {} }, "https://agent.example.com");
    const request = { ...f.request, statusReporter: reporter };
    const queued = await queueSubstratePublicMrQuestion(request);
    expect(queued.status).toBe("queued");
    const taskId = String(queued.taskId);
    expect(await queueSubstratePublicMrQuestion(request)).toEqual(queued);
    await drainStatusNoteWork(store, taskId);
    expect((await store.getTask(taskId))?.statusNoteId).toBe("101");
    expect(createMergeRequestNote).toHaveBeenCalledTimes(1);
    const task = await store.updateTask(taskId, { status: "COMPLETED" });
    await reporter.reportSuccess(task, [JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "A synthetic answer" } })]);
    expect(await queueSubstratePublicMrQuestion(request)).toEqual(queued);
    expect(createMergeRequestNote).toHaveBeenCalledTimes(1);
    // The pending replay resubmits the same queue ID; neither replay creates an extra note.
    expect(f.enqueue.mock.calls).toEqual([[taskId], [taskId]]);
    expect(updateMergeRequestNote).toHaveBeenCalledTimes(1);
    expect(updateMergeRequestNote).toHaveBeenCalledWith(expect.objectContaining({
      projectId: 42, mergeRequestIid: 8, noteId: "101", body: expect.stringContaining("A synthetic answer"),
    }));
  });

  it.each(["legacy", "private", "docker"])("keeps %s questions outside queued status-note creation", async kind => {
    const f = await fixture();
    const { store } = f.request;
    const queued = await queueSubstratePublicMrQuestion(f.request);
    const taskId = String(queued.taskId);
    const task = await store.getTask(taskId);
    expect(task).toBeDefined();
    if (kind === "private") {
      // The queued note helper must refuse even when every other public pin is present.
      vi.spyOn(store, "getTask").mockResolvedValue({ ...task!, privateReviewQuestion: true });
    } else {
      const payload = { ...(task!.payload as Record<string, unknown>) };
      if (kind === "legacy") delete payload.axPublicMrQuestion;
      else { delete payload.runnerSubstrateReview; payload.runnerRoute = "docker"; }
      await store.updateTask(taskId, { payload });
    }
    expect(await claimQueuedStatusNoteCreation(taskId, store, { reportQueued: vi.fn() })).toBeUndefined();
  });

  it.each([false, true])("pins verified author, public source, exact revision and credential across replays (gateway: %s)", async gateway => {
    const f = await fixture(gateway);
    const first = await queueSubstratePublicMrQuestion(f.request);
    expect(first.status).toBe("queued");
    const replay = await queueSubstratePublicMrQuestion(f.request);
    expect(replay).toEqual(first);
    expect(f.enqueue.mock.calls).toEqual([[first.taskId], [first.taskId]]);
    const task = await f.request.store.getTask(String(first.taskId));
    expect(task).toMatchObject({ agent: "codex", generation: 1, headSha, payload: { runnerSubstrateReview: true, axPublicMrQuestion: {
      reviewTaskId: f.source.id, credentialId: "owner-oauth", gitlabUserId: 9, noteId: 292,
    }, providerPreResolved: { credentialId: "owner-oauth", method: "oauth" } } });
    expect(task?.payload).not.toHaveProperty("runnerContextReuse");
  });

  it("skips a newer empty publication without a zero-findings receipt", async () => {
    const f = await fixture();
    const { store } = f.request;
    const older = (await store.getTask(f.source.id))!;
    const newer = { ...older, id: "unpublished-findings", statusNoteId: "91", publishedReviewDiscussions: [] };
    vi.spyOn(store, "listTaskGroupTasks").mockResolvedValue([newer, older]);
    f.request.config.botUsername = "fixture-bot";
    const gitlab = f.request.gitlabClient!;
    gitlab.getCurrentUser = vi.fn(async () => ({ id: 5, username: "fixture-bot" }));
    gitlab.getMergeRequestNote = vi.fn(async (_project, _iid, id) => String(id) === "91" ? {
      id: 91, project_id: 42, noteable_id: 80, noteable_iid: 8, noteable_type: "MergeRequest",
      author: { id: 5 }, system: false, internal: false, body: "Review contained findings but none were published.",
    } : f.note);

    const queued = await queueSubstratePublicMrQuestion(f.request);
    expect(queued.status).toBe("queued");
    expect((await store.getTask(String(queued.taskId)))?.payload).toMatchObject({
      axPublicMrQuestion: { reviewTaskId: older.id },
    });
  });

  it("pins the requester's published review even when the shared view belongs to another reviewer", async () => {
    const f = await fixture();
    const { store } = f.request;
    const actor = f.source.triggerActor!;
    await store.updateTask(f.source.id, { triggerActor: { ...actor, gitlabUserId: 10 } });
    const own = await store.createTask({ project: f.source.project, mergeRequest: f.source.mergeRequest, headSha,
      generation: 1, trigger: "SLASH_REVIEW", agent: "codex", triggerActor: actor,
      dedupeSuffix: "second-reviewer", payload: f.source.payload });
    await store.updateTask(own.id, { status: "COMPLETED", reportStatus: "REPORTED", reportableGeneration: 1,
      reportableHeadSha: headSha, publishedReviewDiscussions: [{ findingIndex: 0, discussionId: "second-public",
        noteUrl: "/merge_requests/8#note_18" }] });

    const queued = await queueSubstratePublicMrQuestion(f.request);
    expect(queued.status).toBe("queued");
    expect((await store.getTask(String(queued.taskId)))?.payload).toMatchObject({
      axPublicMrQuestion: { reviewTaskId: own.id, credentialId: "owner-oauth", gitlabUserId: 9 },
    });
  });

  it("recovers a failed first enqueue by resubmitting the same pending task", async () => {
    const f = await fixture();
    const { store } = f.request;
    enableStatusNoteDrain(store);
    const reportQueued = vi.fn(async () => "101");
    const request = { ...f.request, statusReporter: { reportQueued } };
    f.enqueue.mockRejectedValueOnce(new Error("queue unavailable"));
    await expect(queueSubstratePublicMrQuestion(request)).rejects.toThrow("queue unavailable");
    const [attempt] = f.enqueue.mock.calls;
    const taskId = attempt![0];
    expect(await store.getTask(taskId)).toMatchObject({ status: "PENDING", statusNoteState: undefined });
    expect(reportQueued).not.toHaveBeenCalled();
    await expect(queueSubstratePublicMrQuestion(request)).resolves.toEqual({ status: "queued", taskId });
    await drainStatusNoteWork(store, taskId);
    expect(await store.getTask(taskId)).toMatchObject({ statusNoteId: "101" });
    expect(f.enqueue.mock.calls).toEqual([[taskId], [taskId]]);
    await store.updateTask(taskId, { status: "COMPLETED" });
    await expect(queueSubstratePublicMrQuestion(request)).resolves.toEqual({ status: "queued", taskId });
    expect(f.enqueue).toHaveBeenCalledTimes(2);
    expect(reportQueued).toHaveBeenCalledOnce();
  });

  it("retries a definite queued-note rejection once and updates only its confirmed ID", async () => {
    const f = await fixture();
    const { store } = f.request;
    enableStatusNoteDrain(store);
    const createMergeRequestNote = vi.fn(async () => ({ id: 101 }))
      .mockRejectedValueOnce(new GitLabRequestError(429, "rate limited"));
    const updateMergeRequestNote = vi.fn(async () => {});
    const reporter = new GitLabReporter({ createMergeRequestNote, updateMergeRequestNote, createIssueNote: async () => {} }, "https://agent.example.com");
    const queued = await queueSubstratePublicMrQuestion({ ...f.request, statusReporter: reporter });
    const taskId = String(queued.taskId);
    await drainStatusNoteWork(store, taskId);
    expect(await store.getTask(taskId)).toMatchObject({ statusNoteState: "RETRYABLE" });
    const task = await store.updateTask(taskId, {
      status: "COMPLETED", reportStatus: "SENDING", reportAttempts: 0,
      nextReportAt: new Date(Date.now() + 60_000).toISOString(),
    });
    const results = await Promise.allSettled([
      ensurePublicQuestionStatusNote(task, store, reporter),
      ensurePublicQuestionStatusNote(task, store, reporter),
    ]);
    const created = results.find(result => result.status === "fulfilled");
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(created).toMatchObject({ value: { statusNoteId: "101", statusNoteState: "CREATED" } });
    if (created?.status !== "fulfilled") throw new Error("queued note was not recovered");
    await reporter.reportSuccess(created.value, [JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Original answer" } })]);
    expect(createMergeRequestNote).toHaveBeenCalledTimes(2);
    expect(updateMergeRequestNote).toHaveBeenCalledOnce();
    expect(updateMergeRequestNote).toHaveBeenCalledWith(expect.objectContaining({ noteId: "101", body: expect.stringContaining("Original answer") }));
  });

  it("never creates another note after an ambiguous POST or falls back to a failure note", async () => {
    const f = await fixture();
    const { store } = f.request;
    enableStatusNoteDrain(store);
    const createMergeRequestNote = vi.fn(async () => ({ id: 101 }))
      .mockRejectedValueOnce(new GitLabRequestError(503, "upstream timed out"));
    const updateMergeRequestNote = vi.fn(async () => {});
    const reporter = new GitLabReporter({ createMergeRequestNote, updateMergeRequestNote, createIssueNote: async () => {} }, "https://agent.example.com");
    const queued = await queueSubstratePublicMrQuestion({ ...f.request, statusReporter: reporter });
    const taskId = String(queued.taskId);
    await drainStatusNoteWork(store, taskId);
    expect(await store.getTask(taskId)).toMatchObject({ statusNoteState: "FAILED" });
    const task = await store.updateTask(taskId, { status: "COMPLETED" });
    await expect(ensurePublicQuestionStatusNote(task, store, reporter)).rejects.toThrow("status note was not confirmed");
    await reporter.reportFailure({ ...task, status: "FAILED" }, "cannot confirm original note");
    expect(createMergeRequestNote).toHaveBeenCalledTimes(1);
    expect(updateMergeRequestNote).not.toHaveBeenCalled();
  });

  it("rejects a generic rerun of the note-scoped public task", async () => {
    const f = await fixture();
    const { config, store, queue } = f.request;
    const first = await queueSubstratePublicMrQuestion(f.request);
    const task = await store.updateTask(String(first.taskId), { status: "COMPLETED" });
    const rerun = await rerunTask({ sourceTask: task, config, store, queue, moduleRerunnable: () => true });
    expect(rerun.statusCode).toBe(400);
    expect(f.enqueue.mock.calls).toEqual([[task.id]]);
    expect((await store.listTasks()).map(candidate => candidate.id)).toEqual(expect.arrayContaining([task.id, f.source.id]));
    expect(await store.listTasks()).toHaveLength(2);
  });

  it("cannot enqueue unsigned, mismatched or private notes", async () => {
    const f = await fixture();
    expect((await queueSubstratePublicMrQuestion({ ...f.request, webhookAuthenticated: false })).reason).toBe("gitlab_webhook_auth_required");
    f.getMergeRequestNote.mockResolvedValueOnce({ ...f.note, author: { id: 15 } });
    expect((await queueSubstratePublicMrQuestion(f.request)).reason).toBe("public_note_unverified");
    f.getMergeRequestNote.mockResolvedValueOnce({ ...f.note, internal: true });
    expect((await queueSubstratePublicMrQuestion(f.request)).reason).toBe("public_note_unverified");
    expect(f.preflight).not.toHaveBeenCalled();
    expect(f.enqueue).not.toHaveBeenCalled();
  });

  it.each([true, false])("preserves temporary note errors for webhook retry (signed=%s)", async webhookAuthenticated => {
    const f = await fixture();
    const request = { ...f.request, webhookAuthenticated,
      config: { ...f.request.config, webhookSecret: undefined } };
    const unavailable = new GitLabRequestError(503, "fixture temporarily unavailable");
    f.getMergeRequestNote.mockRejectedValueOnce(unavailable);
    await expect(queueSubstratePublicMrQuestion(request)).rejects.toBe(unavailable);
    f.getMergeRequestNote.mockRejectedValueOnce(new GitLabRequestError(404, "fixture note removed"));
    await expect(queueSubstratePublicMrQuestion(request)).resolves.toMatchObject({ reason: "public_note_unverified" });
    expect(f.enqueue).not.toHaveBeenCalled();
  });

  it("admits a reported review with policy warnings and refuses oversized questions", async () => {
    const f = await fixture();
    const message = "x".repeat(4_001);
    const body = `/ask ${message}`;
    f.getMergeRequestNote.mockResolvedValueOnce({ ...f.note, body });
    await expect(queueSubstratePublicMrQuestion({ ...f.request, command: { kind: "ask", message },
      payload: { ...f.request.payload, object_attributes: { id: f.note.id, note: body } },
    })).resolves.toMatchObject({ reason: "question_too_long" });
    expect(f.enqueue).not.toHaveBeenCalled();
    await f.request.store.updateTask(f.source.id, { status: "COMPLETED_WITH_POLICY_VIOLATION" });
    await expect(queueSubstratePublicMrQuestion(f.request)).resolves.toMatchObject({ status: "queued" });
  });

  it("queues the ordinary public question when task control is available for other tasks", async () => {
    const f = await fixture();
    const config = { ...f.request.config, taskControl: { codexModel: "fixture-model" } };
    await expect(queueSubstratePublicMrQuestion({ ...f.request, config })).resolves.toMatchObject({ status: "queued" });
    expect(f.enqueue).toHaveBeenCalledOnce();
  });

  it("treats an invalid or edited command as unavailable at writeback", () => {
    const expected = { kind: "ask", message: "what changed?" } as const;
    expect(matchesPublicMrQuestionCommand("/ask what changed?", expected)).toBe(true);
    expect(matchesPublicMrQuestionCommand("/ask", expected)).toBe(false);
    expect(matchesPublicMrQuestionCommand("/ask something else", expected)).toBe(false);
    expect(matchesPublicMrQuestionCommand("/ask --agent missing what changed?", expected)).toBe(false);
  });
});

async function turnFixture() {
  const f = await fixture(true);
  const { store, userAuth } = f.request;
  const approvalId = randomUUID();
  const message = "approved-terminal-turn=" + approvalId + "\nWhy?";
  Object.assign(f.note, { project_id: 42, noteable_id: 80, noteable_iid: 8, noteable_type: "MergeRequest", body: "/ask " + message });
  f.request.command.message = message;
  f.request.payload.object_attributes!.note = f.note.body;
  vi.mocked(userAuth.projectAccessLevel).mockResolvedValue(30);
  await store.updateTask(f.source.id, { payload: { ...(f.source.payload as Record<string, unknown>), runnerSubstrateReview: true } });
  await store.addLog(f.source.id, "stdout", "unrelated-private-output");
  const session = await store.createSession(f.source.id, "codex", undefined, new Date(Date.now() + 60_000).toISOString());
  await store.bindSessionUser(f.source.id, 9, "sample");
  const bind = vi.fn(async () => true);
  f.request.turns = { bind, source: (id, user) => id === approvalId && user === 9
    ? { taskId: f.source.id, sessionId: session.id } : undefined };
  return { ...f, bind, approvalId, session, deliver: () => queueSubstratePublicMrQuestion(f.request) };
}

describe("explicit native terminal turn webhook", () => {
  it("reserves one canonical note across deliveries, never posts an intermediate comment or stores a preview", async () => {
    const f = await turnFixture();
    const store = f.request.store;
    const rows = await store.listOpenMergeRequestSessions(42, 8);
    const older = structuredClone(rows[0]!);
    older.session.id = randomUUID();
    older.task.id = older.session.taskId = randomUUID();
    vi.spyOn(store, "listOpenMergeRequestSessions").mockResolvedValue([older, ...rows]);
    const queued = await f.deliver();
    expect(queued.status).toBe("queued");
    const task = await f.request.store.findTaskByDedupeKey(dockerAskNoteDedupeKey(42, 8, f.note.id));
    expect(task?.id).toBe(queued.taskId);
    const noteDigest = createHash("sha256").update(f.note.body).digest("hex");
    expect(f.bind).toHaveBeenCalledWith({
      projectId: 42, mergeRequestIid: 8, noteId: f.note.id, noteDigest, gitlabUserId: 9, generation: 1, headSha,
      taskId: f.source.id, credentialId: "owner-oauth", sessionId: f.session.id, approvalId: f.approvalId,
    }, expect.any(AbortSignal));
    expect(task?.payload).toMatchObject({ runnerSubstrateReview: true, substrateTurnNoteDigest: noteDigest,
      axPublicMrQuestion: { liveSelection: { sessionId: f.session.id, turnId: f.approvalId } } });
    expect(JSON.stringify(task)).not.toContain("unrelated-private-output");
    expect(task?.statusNoteId).toBeUndefined();
    expect(await f.deliver()).toEqual({ ...queued, deduped: true });
    expect(f.enqueue.mock.calls).toEqual([[queued.taskId], [queued.taskId]]);
    f.note.body += " ";
    f.request.payload.object_attributes!.note = f.note.body;
    expect(await f.deliver()).toMatchObject({ status: "ask_skipped" });
    expect(f.enqueue).toHaveBeenCalledTimes(2);
    expect(f.createMergeRequestNote).not.toHaveBeenCalled();
  });

  it.each(["revoked", "missing grant", "wrong source", "other MR", "different question", "closed session", "wrong credential"])(
    "refuses %s without publishing or falling back to an ordinary question", async reason => {
      const f = await turnFixture();
      if (reason === "revoked") vi.mocked(f.request.userAuth.projectAccessLevel).mockResolvedValue(20);
      if (reason === "wrong source") f.request.turns!.source = () => undefined;
      if (reason === "missing grant") f.bind.mockResolvedValue(false);
      if (reason === "other MR") Object.assign(f.note, { noteable_id: 81 });
      if (reason === "different question") f.request.command.message += " Extra";
      if (reason === "closed session") await f.request.store.closeSession(f.source.id, f.session.id, 9);
      if (reason === "wrong credential") f.preflight.mockResolvedValueOnce({ admit: true,
        payload: { providerPreResolved: { agent: "codex", credentialId: "other", method: "oauth", resolvedAt: new Date().toISOString() } } });
      expect(await f.deliver()).toMatchObject({ status: "ask_skipped" });
      expect(f.createMergeRequestNote).not.toHaveBeenCalled();
      expect(f.enqueue).not.toHaveBeenCalled();
      expect(await f.request.store.findTaskByDedupeKey(dockerAskNoteDedupeKey(42, 8, f.note.id))).toBeUndefined();
    });
});
