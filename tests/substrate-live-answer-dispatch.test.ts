import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { GitLabReporter } from "../apps/server/src/reporter.ts";
import { Worker } from "../apps/server/src/worker.ts";
import { claimQueuedStatusNoteCreation } from "../apps/server/src/status-note.ts";
import { createLiveAnswerDispatch } from "../apps/server/src/runtime/substrate/live-answer-dispatch.ts";
import type { LiveAnswerExchange } from "../apps/server/src/runtime/substrate/live-answer-worker.ts";

async function fixture() {
  const store = new InMemoryStore();
  const approvalId = randomUUID(), headSha = "a".repeat(40), sessionId = randomUUID();
  const project = { id: 42, pathWithNamespace: "demo/app" };
  const mergeRequest = { iid: 8, sourceBranch: "demo", targetBranch: "main" };
  const attribution = { credentialId: "mine", label: "fixture", ownerUsername: "owner", source: "explicit" as const };
  await store.upsertMergeRequestLifecycle({ projectId: 42, mergeRequestIid: 8, generation: 1, headSha,
    status: "OPEN", workspacePath: "", containerId: "" });
  const task = await store.createTask({
    project, mergeRequest, headSha, agent: "codex", trigger: "SESSION_ASK", generation: 1,
    command: { kind: "ask", message: "approved-terminal-turn=" + approvalId + "\nWhy?" },
    triggerActor: { gitlabUserId: 9, username: "owner" }, verifiedDockerAskNoteId: 112, dedupeAcrossStatuses: true,
    payload: {
      runnerSubstrateReview: true, substrateTurnNoteDigest: "b".repeat(64),
      providerPreResolved: { agent: "codex", credentialId: "mine", method: "oauth", resolvedAt: new Date().toISOString() },
      axPublicMrQuestion: { reviewTaskId: "source", gitlabUserId: 9, credentialId: "mine", noteId: 112,
        liveSelection: { sessionId, turnId: approvalId } },
    },
  });
  const gate = vi.fn(async () => ({ kind: "allowed" as const, halt: false as const, attribution,
    resolution: { ...attribution, method: "oauth" as const, ownerGitlabUserId: 9, bindingId: "one", ok: true as const, exclusions: [] } }));
  const createMergeRequestNote = vi.fn(async () => ({ id: 88 }));
  const finish = vi.fn(async () => {});
  const read = vi.fn(async () => ({ text: "selected prompt", answer: "selected output" }));
  const claimReply = vi.fn(async () => true);
  const authorize = vi.fn(async () => true);
  let entry: LiveAnswerExchange;
  const executePrompt = vi.fn();
  const nativeTurnDispatch = createLiveAnswerDispatch({
    gate, store, gitlab: { createMergeRequestNote }, authorize,
    attempts: { reserve: async () => true, live: async () => true, claimReply },
    turns: { verify: async () => true, read, finish },
    register(exchange) { entry = exchange; return () => {}; },
    projectPrompt: async () => "Project", redact: answer => answer.replaceAll("fake-secret", "[redacted]"),
    async execute({ assertLive, settle }) {
      await assertLive();
      if (!await entry.input() || !await entry.consume(entry.inputSha256) ||
          !await entry.stage(entry.inputSha256, "Public explanation fake-secret\n/merge") ||
          !await settle()) throw new Error("fixture exchange failed");
    },
  });
  const worker = new Worker(store, {} as ConstructorParameters<typeof Worker>[1],
    { executePrompt } as unknown as ConstructorParameters<typeof Worker>[2], undefined, { nativeTurnDispatch });
  return { task, store, gate, createMergeRequestNote, finish, read, claimReply, authorize, executePrompt,
    run: () => worker.processTask(task.id), current: () => store.getTask(task.id) };
}

describe("approved turn is claimed outside generic review and task reporting", () => {
  it("posts one sanitized, quick-action-safe reply and stores neither terminal nor model text", async () => {
    const f = await fixture();
    const reporter = new GitLabReporter({ createMergeRequestNote: f.createMergeRequestNote,
      createIssueNote: async () => {} }, "https://agent.example.com");
    expect(await claimQueuedStatusNoteCreation(f.task.id, f.store, reporter)).toBeUndefined();
    await f.run();
    await f.run();
    expect(f.executePrompt).not.toHaveBeenCalled();
    expect(f.read).toHaveBeenCalledOnce();
    expect(f.claimReply).toHaveBeenCalledOnce();
    expect(f.createMergeRequestNote).toHaveBeenCalledOnce();
    expect(f.createMergeRequestNote).toHaveBeenCalledWith({ projectId: 42, mergeRequestIid: 8,
      body: "Public explanation [redacted]\n&#47;merge", signal: expect.any(AbortSignal) });
    expect(f.finish).toHaveBeenCalledOnce();
    const result = await f.current();
    expect(result).toMatchObject({ status: "COMPLETED", reportStatus: "REPORTED" });
    expect(result?.runOwner).toBeUndefined();
    expect(JSON.stringify(result)).not.toMatch(/selected prompt|selected output|Public explanation|fake-secret/);
    expect(await f.store.getLogs(f.task.id)).toEqual([]);
  });

  it.each(["gate", "authorization", "spent", "claim", "unknown"])("suppresses replay and generic reporting on %s", async reason => {
    const f = await fixture();
    if (reason === "gate") f.gate.mockRejectedValue(new Error("private-error"));
    if (reason === "authorization") f.authorize.mockResolvedValue(false);
    if (reason === "spent") await f.store.updateTask(f.task.id, { payload: { ...f.task.payload as object,
      substrateTurnAttempt: { phase: "publishing", digest: "spent" } } });
    if (reason === "claim") f.claimReply.mockResolvedValue(false);
    if (reason === "unknown") f.createMergeRequestNote.mockRejectedValue(new Error("private-error"));
    await f.run();
    await f.run();
    const result = await f.current();
    expect(result).toMatchObject({ status: "FAILED", reportStatus: "SUPPRESSED" });
    expect(JSON.stringify(result)).not.toMatch(/private-error|selected prompt|selected output|Public explanation/);
    if (reason === "spent") expect(result?.payload).toMatchObject({ substrateTurnAttempt: { digest: "spent" } });
    expect(f.executePrompt).not.toHaveBeenCalled();
    expect(f.createMergeRequestNote).toHaveBeenCalledTimes(reason === "unknown" ? 1 : 0);
    expect(f.read).toHaveBeenCalledTimes(["gate", "authorization", "spent"].includes(reason) ? 0 : 1);
    expect(await f.store.getLogs(f.task.id)).toEqual([]);
  });
});


it.each(["pending", "live", "expired"])("fails closed after a configuration rollback for a %s approval", async state => {
  const f = await fixture();
  if (state !== "pending") await f.store.updateTask(f.task.id, {
    status: "RUNNING", runOwner: "other", runClaimUntil: new Date(Date.now() + (state === "live" ? 60_000 : -60_000)).toISOString(),
  });
  const worker = new Worker(f.store, {} as ConstructorParameters<typeof Worker>[1],
    { executePrompt: f.executePrompt } as unknown as ConstructorParameters<typeof Worker>[2]);
  await worker.processTask(f.task.id);
  expect(await f.current()).toMatchObject(state === "live" ? { status: "RUNNING", runOwner: "other" }
    : { status: "FAILED", reportStatus: "SUPPRESSED" });
  expect(f.executePrompt).not.toHaveBeenCalled();
  expect(await f.store.getLogs(f.task.id)).toEqual([]);
});
