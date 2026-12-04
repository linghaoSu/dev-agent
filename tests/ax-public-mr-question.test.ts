import { describe, expect, it, vi } from "vitest";

import { queueAxPublicMrQuestion } from "../apps/server/src/http/ax-public-mr-question.ts";
import { matchesAxPublicMrQuestionCommand } from "../apps/server/src/ax-public-mr-question.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";

type Request = Parameters<typeof queueAxPublicMrQuestion>[0];
const headSha = "a".repeat(40);

async function fixture() {
  const store = new InMemoryStore();
  const project = { id: 42, pathWithNamespace: "sample/project" };
  const mergeRequest = { iid: 8, sourceBranch: "topic", targetBranch: "main" };
  const scope = { projectId: project.id, mergeRequestIid: mergeRequest.iid, headSha, generation: 1 };
  await store.upsertMergeRequestLifecycle({ ...scope, status: "OPEN", workspacePath: "", containerId: "" });
  const source = await store.createTask({ project, mergeRequest, headSha, generation: 1, trigger: "SLASH_REVIEW", agent: "codex",
    triggerActor: { gitlabUserId: 9, username: "sample", email: "sample@example.com" },
    payload: { providerResolved: { actual: "default", nativeMethod: "oauth", credentialId: "owner-oauth" } } });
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
      accessTokenExpiresAt: new Date(Date.now() + 60_000).toISOString() }), hasProjectAccess: async () => true },
    gitlabClient: { getMergeRequestNote, createMergeRequestNote },
    gitlabUserClientFactory: () => ({ getMergeRequest: async () => ({ id: 80, iid: 8, state: "opened", project_id: 42, sha: headSha }) }),
    launchGate: { preflight },
  } as unknown as Request;
  return { request, enqueue, preflight, note, getMergeRequestNote, createMergeRequestNote, source };
}

describe("AX public MR question admission", () => {
  it("pins verified author, public source, exact revision and credential and enqueues the same note only once", async () => {
    const f = await fixture();
    const first = await queueAxPublicMrQuestion(f.request);
    expect(first.status).toBe("queued");
    const replay = await queueAxPublicMrQuestion(f.request);
    expect(replay).toEqual(first);
    expect(f.enqueue).toHaveBeenCalledTimes(1);
    expect(f.enqueue).toHaveBeenCalledWith(first.taskId);
    const task = await f.request.store.getTask(String(first.taskId));
    expect(task).toMatchObject({ agent: "codex", generation: 1, headSha, payload: { runnerRoute: "ax", axPublicMrQuestion: {
      reviewTaskId: f.source.id, credentialId: "owner-oauth", gitlabUserId: 9, noteId: 292,
    } } });
    expect(task?.payload).not.toHaveProperty("runnerContextReuse");
  });

  it("cannot enqueue unsigned, mismatched or private notes", async () => {
    const f = await fixture();
    expect((await queueAxPublicMrQuestion({ ...f.request, webhookAuthenticated: false })).reason).toBe("gitlab_webhook_auth_required");
    f.getMergeRequestNote.mockResolvedValueOnce({ ...f.note, author: { id: 15 } });
    expect((await queueAxPublicMrQuestion(f.request)).reason).toBe("public_note_unverified");
    f.getMergeRequestNote.mockResolvedValueOnce({ ...f.note, internal: true });
    expect((await queueAxPublicMrQuestion(f.request)).reason).toBe("public_note_unverified");
    expect(f.preflight).not.toHaveBeenCalled();
    expect(f.enqueue).not.toHaveBeenCalled();
  });

  it("refuses a controlled deployment instead of switching to ordinary execution", async () => {
    const f = await fixture();
    const config = { ...f.request.config, taskControl: { codexModel: "fixture-model" } };
    expect((await queueAxPublicMrQuestion({ ...f.request, config })).reason).toBe("controlled_ax_question_unsupported");
    expect(f.enqueue).not.toHaveBeenCalled();
  });

  it("treats an invalid or edited command as unavailable at writeback", () => {
    const expected = { kind: "ask", message: "what changed?" } as const;
    expect(matchesAxPublicMrQuestionCommand("/ask what changed?", expected)).toBe(true);
    expect(matchesAxPublicMrQuestionCommand("/ask", expected)).toBe(false);
    expect(matchesAxPublicMrQuestionCommand("/ask something else", expected)).toBe(false);
    expect(matchesAxPublicMrQuestionCommand("/ask --agent missing what changed?", expected)).toBe(false);
  });
});
