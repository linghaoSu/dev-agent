import { access, mkdir, utimes } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { loadConfig } from "../../apps/server/src/config.ts";
import { GitLabReporter } from "../../apps/server/src/reporter.ts";
import { applyStoredStateRetention } from "../../apps/server/src/retention.ts";
import { isPinnedSubstrateReview } from "../../apps/server/src/runner-route.ts";
import type { InMemoryStore } from "../../apps/server/src/store.ts";
import { createWorkload, mr, project, publishedQuestions, questionReaders, triggerActor } from "../../fixtures/project-capacity/workload.ts";

// Invoked by the approved implementation adapter before changing the synthetic
// repository. Run the sweep inside the question adapter so both claims are live.
export async function exerciseCleanupOverlap(store: InMemoryStore, implementationId: string, native: boolean, root: string) {
  const originalFetch = globalThis.fetch;
  try {
    const backend = native ? "substrate" : "docker";
    const headSha = "a".repeat(40);
    const old = new Date(1_000);
    const config = loadConfig({ WORKSPACE_ROOT: join(root, "checkouts"), BROWSER_ARTIFACT_ROOT: join(root, "browser") });
    const workspace = async (iid: number) => {
      const path = join(config.workspaceRoot, `22-mr-${iid}`);
      await mkdir(join(path, ".git"), { recursive: true });
      await utimes(path, old, old);
      return path;
    };
    const stale = await workspace(8);
    const source = { headSha, generation: 1 };
    const docker = native ? { workspacePath: "", containerId: "" } : { workspacePath: await workspace(7), containerId: "terminal" };
    const terminal = await store.createTask({ ...source, ...docker, trigger: "SLASH_REVIEW", agent: "codex",
      project: project(22), mergeRequest: mr(7), payload: native ? { runnerSubstrateReview: true } : {} });
    await store.updateTask(terminal.id, { status: "COMPLETED", startedAt: old.toISOString(), completedAt: old.toISOString() });
    await store.upsertMergeRequestLifecycle({ ...source, ...docker, projectId: 22, mergeRequestIid: 7, status: "OPEN" });
    const open = (expectedOpenSessionId?: string) => store.createSession(terminal.id, "codex", undefined,
      new Date(Date.now() + 60_000).toISOString(), {
        owner: { gitlabUserId: triggerActor.gitlabUserId, gitlabUsername: triggerActor.username }, expectedOpenSessionId,
        ...(native ? { substrateSource: source } : { dockerSource: { ...source, containerId: docker.containerId }, workspacePath: docker.workspacePath }),
      });
    const session = await open();
    const expired = await store.createTask({ trigger: "SLASH_REVIEW", agent: "codex", project: project(22), mergeRequest: mr(8), payload: {} });
    await store.updateTask(expired.id, { status: "COMPLETED", completedAt: old.toISOString() });
    await store.upsertRunPreference({ scopeKind: "project", scopeRef: "11" }, { perAgent: { codex: { model: "gpt-5.5" } } });
    const { question } = await publishedQuestions(store, 6, headSha, native);
    const ask = await store.createTask({ ...question(9), statusNoteId: "10" });
    const updates: string[] = [];
    const reporter = new GitLabReporter({
      createIssueNote: async () => { throw Error("Unexpected Issue note"); },
      createMergeRequestNote: async () => { throw Error("Expected the original status note"); },
      updateMergeRequestNote: async ({ projectId, mergeRequestIid, noteId, body }) => {
        expect([projectId, mergeRequestIid, noteId]).toEqual([11, 6, "10"]);
        updates.push(body);
      },
    }, "https://example.invalid/tasks");
    let sweeps = 0;
    const { worker, queue, answer } = await createWorkload(store, root, headSha, backend, true, async (id, route) => {
      expect([id, route]).toEqual([ask.id, backend]);
      const claims = async () => Promise.all([id, implementationId].map(async taskId => {
        const task = await store.getTask(taskId);
        expect(task).toMatchObject({ status: "RUNNING", runOwner: expect.any(String) });
        expect(isPinnedSubstrateReview(task!)).toBe(native);
        const workspace = native ? "" : join(config.workspaceRoot, `${task!.project.id}-mr-${task!.mergeRequest!.iid}`);
        expect(task!.workspacePath || "").toBe(workspace);
        return { owner: task!.runOwner, workspace };
      }));
      const owners = await claims();
      for (const { workspace } of owners) if (workspace) await utimes(workspace, old, old);
      const result = await applyStoredStateRetention({
        store, config, workspaceMountInspector: { listRunningContainerMountSources: async () => [] },
        onError: error => { throw error; },
      });
      expect(result).toMatchObject({ terminalTasksDeleted: 1, sessionsDeleted: 0 });
      expect(await store.getTask(expired.id)).toBeUndefined();
      await expect(access(stale)).rejects.toMatchObject({ code: "ENOENT" });
      if (!native) await access(join(docker.workspacePath, ".git"));
      for (const { workspace } of owners) if (workspace) await access(workspace);
      expect(await claims()).toEqual(owners);
      expect(await open(session.id)).toEqual(session);
      sweeps++;
      return "ask" as const;
    }, questionReaders(6, headSha), reporter);
    try {
      await worker.processTask(ask.id);
      const done = await store.getTask(ask.id);
      expect(done?.status, done?.errorMessage).toBe("COMPLETED");
      expect(done?.reportStatus, done?.lastReportError).toBe("REPORTED");
      expect(updates.filter(body => body.includes(answer))).toHaveLength(1);
      expect(sweeps).toBe(1);
      expect((await store.getLogs(ask.id)).filter(log => log.stream === "stdout" && log.message.includes(answer))).toHaveLength(1);
      expect(await store.getSession(terminal.id)).toEqual(session);
      await store.closeSession(terminal.id, session.id, triggerActor.gitlabUserId);
    } finally {
      await queue.close();
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
}
