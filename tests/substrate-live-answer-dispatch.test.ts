import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { GitLabReporter } from "../apps/server/src/reporter.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { Worker } from "../apps/server/src/worker.ts";

async function fixture(backend: "substrate" | "docker" | "old-command") {
  const store = new InMemoryStore();
  const headSha = "a".repeat(40);
  const task = await store.createTask({
    project: { id: 42, pathWithNamespace: "demo/app" },
    mergeRequest: { iid: 8, sourceBranch: "demo", targetBranch: "main" },
    headSha, agent: "codex", trigger: "SESSION_ASK", generation: 1,
    command: { kind: "ask", message: backend === "old-command" ? "approved-terminal-turn=" + randomUUID() + "\nWhy?" : "Historical question" },
    triggerActor: { gitlabUserId: 9, username: "owner" },
    payload: backend === "substrate" ? { runnerSubstrateReview: true, substrateTurnNoteDigest: "b".repeat(64) }
      : backend === "docker" ? { runnerRoute: "docker", dockerLiveQuestion: { approvalId: randomUUID() } } : {},
  });
  const createMergeRequestNote = vi.fn(async () => ({ id: 88 }));
  const reporter = new GitLabReporter({ createMergeRequestNote,
    createIssueNote: async () => {} }, "https://agent.example.com");
  const executePrompt = vi.fn();
  const worker = new Worker(store, {} as ConstructorParameters<typeof Worker>[1],
    { executePrompt } as unknown as ConstructorParameters<typeof Worker>[2], reporter);
  return { task, store, worker, createMergeRequestNote, executePrompt, current: () => store.getTask(task.id) };
}

it.each(["substrate", "docker", "old-command"] as const)("retires a pending %s turn without entering generic ask", async backend => {
  const f = await fixture(backend);
  await f.worker.processTask(f.task.id);
  await f.worker.processTask(f.task.id);
  expect(await f.current()).toMatchObject({ status: "FAILED", reportStatus: "SUPPRESSED", payload: f.task.payload });
  expect(f.executePrompt).not.toHaveBeenCalled();
  expect(f.createMergeRequestNote).not.toHaveBeenCalled();
  expect(await f.store.getLogs(f.task.id)).toEqual([]);
});

it.each(["live", "expired"])("respects an existing %s claim before retiring the terminal task", async state => {
  const f = await fixture("substrate");
  await f.store.updateTask(f.task.id, { status: "RUNNING", runOwner: "other",
    runClaimUntil: new Date(Date.now() + (state === "live" ? 60_000 : -60_000)).toISOString() });
  await f.worker.processTask(f.task.id);
  expect(await f.current()).toMatchObject(state === "live" ? { status: "RUNNING", runOwner: "other" }
    : { status: "FAILED", reportStatus: "SUPPRESSED" });
  expect(f.executePrompt).not.toHaveBeenCalled();
  expect(f.createMergeRequestNote).not.toHaveBeenCalled();
});

it("suppresses an outstanding terminal reply without removing its historical result", async () => {
  const f = await fixture("docker");
  await f.store.updateTask(f.task.id, { status: "COMPLETED", reportStatus: "RETRY_SCHEDULED",
    nextReportAt: new Date(Date.now() - 1000).toISOString(), statusNoteId: "88" });
  await f.worker.processReportRetry(f.task.id, new Date());
  expect(await f.current()).toMatchObject({ status: "COMPLETED", reportStatus: "SUPPRESSED", statusNoteId: "88", payload: f.task.payload });
  expect(f.createMergeRequestNote).not.toHaveBeenCalled();
});
