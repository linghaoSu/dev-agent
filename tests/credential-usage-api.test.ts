import { afterEach, describe, expect, it, vi } from "vitest";

import { credentialsApp } from "./helpers/credentials-api.ts";

const now = "2026-07-23T16:00:00.000Z"; // July 24, midnight in Shanghai.
const project = { id: 42, pathWithNamespace: "team/example" };
const triggerActor = { gitlabUserId: 9, username: "old-bob" };

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function setup() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  const ctx = await credentialsApp({
    projectAccess: (_userId, projectId) => projectId === String(project.id) ? 40 : 10,
    managers: ["carol"],
  });
  const { store } = ctx;
  const create = (label: string) => store.createCredential({
    agent: "codex", method: "apikey", label, ownerGitlabUserId: 7, ownerUsername: "alice",
  });
  const credential = await create("shared");
  const other = await create("other");

  function task(iid: number, credentialId?: string, approvalActor?: typeof triggerActor, target = project) {
    return store.createTask({
      trigger: approvalActor ? "ISSUE_PLAN_APPROVED_IMPLEMENTATION" : "ISSUE_PLAN_REVISED",
      project: target, issue: { iid }, agent: "codex", triggerActor, approvalActor,
      payload: credentialId ? { providerResolved: { actual: "default", credentialId } } : {},
    });
  }

  async function usage(taskId: string, tokens: number, timestamp = now) {
    vi.setSystemTime(timestamp);
    await store.addLog(taskId, "stdout", JSON.stringify({
      type: "turn.completed", thread_id: `thread-${tokens}`,
      usage: { input_tokens: tokens, output_tokens: 0, total_tokens: tokens },
    }) + "\n");
    vi.setSystemTime(now);
  }

  function used(taskId: string, credentialId: string) {
    return store.createAuditEvent({
      action: "credential_used", source: "system", actor: triggerActor, projectId: project.id,
      taskId, credentialId, result: JSON.stringify({ agent: "codex", source: "group", ownerUsername: "alice" }),
    });
  }

  function read(query = "", cookie = ctx.headers.cookie, id = credential.id) {
    return ctx.app.inject({
      method: "GET", url: `/api/credentials/${id}/usage${query}`, headers: { ...ctx.headers, cookie },
    });
  }
  return { ...ctx, credential, other, task, usage, used, read };
}

describe("GET /api/credentials/:id/usage", () => {
  it("sums only this credential's ledger events within the Shanghai day and resolves the approver's current name", async () => {
    const ctx = await setup();
    try {
      await ctx.signInAs({ id: 9, username: "bob" });
      await ctx.signInAs({ id: 12, username: "dana" });
      const task = await ctx.task(1, ctx.credential.id, { gitlabUserId: 12, username: "old-dana" });
      const other = await ctx.task(2, ctx.other.id);
      await ctx.usage(task.id, 1, "2026-07-22T15:59:59.999Z");
      await ctx.usage(task.id, 10, "2026-07-22T16:00:00.000Z");
      await ctx.usage(other.id, 50, "2026-07-23T08:00:00.000Z");
      await ctx.usage(task.id, 20, "2026-07-23T15:59:59.999Z");
      await ctx.usage(task.id, 2, now);

      const response = await ctx.read("?from=2026-07-23&to=2026-07-23");
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        from: "2026-07-23", to: "2026-07-23", totalTokens: 30, unallocatedTaskCount: 0,
        tasks: [{
          taskId: task.id, projectPath: project.pathWithNamespace, actorUsername: "dana",
          totalTokens: 30, retained: true, lastUsedAt: "2026-07-23T15:59:59.999Z",
        }],
      });
    } finally {
      await ctx.cleanup();
    }
  });

  it("groups plan questions by user but keeps task usage execution-only before and after log retention", async () => {
    const ctx = await setup();
    try {
      await ctx.signInAs({ id: 9, username: "bob" });
      await ctx.signInAs({ id: 12, username: "dana" });
      const task = await ctx.task(7, ctx.credential.id);
      await ctx.usage(task.id, 25);
      const turn = (user: number, responseId: string, credentialId = ctx.credential.id) =>
        ctx.store.recordPlanQuestionUsage({
          taskId: task.id, project, credentialId, usageActorGitlabUserId: user, responseId, model: "fixture",
          inputTokens: 10, outputTokens: 5, totalTokens: 15, cachedInputTokens: 0,
        });
      await turn(9, "resp_a");
      await turn(12, "resp_b");
      await turn(12, "resp_c");
      await turn(12, "resp_d", ctx.other.id);
      const response = await ctx.read();
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        totalTokens: 70, unallocatedTaskCount: 0,
        tasks: [
          { taskId: task.id, actorUsername: "bob", totalTokens: 40, planQuestionTokens: 15 },
          { taskId: task.id, actorUsername: "dana", totalTokens: 30, planQuestionTokens: 30 },
        ],
      });
      expect((await ctx.read("", ctx.headers.cookie, ctx.other.id)).json()).toMatchObject({
        totalTokens: 15, tasks: [{ taskId: task.id, actorUsername: "dana", planQuestionTokens: 15 }],
      });

      const detail = async () => {
        const response = await ctx.app.inject({ url: "/api/tasks/" + task.id, headers: ctx.headers });
        expect(response.statusCode).toBe(200);
        return response.json().tokenUsage;
      };
      const ledger = vi.spyOn(ctx.store, "listTaskUsageSamples");
      expect((await detail()).total.totalTokens).toBe(25);
      expect(ledger).not.toHaveBeenCalled();
      await ctx.usage((await ctx.task(8, ctx.credential.id)).id, 100);
      await ctx.store.addLog(task.id, "system", "Task completed");
      await ctx.store.applyRetention({
        terminalTaskCompletedBefore: now, closedLifecycleClosedBefore: now,
        closedSessionExpiredBefore: now, promptTextCreatedBefore: now, maxLogsPerTask: 1,
      });
      const retained = await detail();
      expect(ledger).toHaveBeenCalledWith(project.id, task.id);
      expect(retained.total.totalTokens).toBe(25);
      expect(retained.samples).toEqual([{ label: "执行账本", timestamp: now,
        inputTokens: 25, outputTokens: 0, cachedInputTokens: 0, totalTokens: 25 }]);
    } finally {
      await ctx.cleanup();
    }
  });

  it("counts repeated legacy use of one credential once and leaves a mixed task unallocated once", async () => {
    const ctx = await setup();
    try {
      await ctx.signInAs({ id: 9, username: "bob" });
      const single = await ctx.task(3);
      const mixed = await ctx.task(4);
      await ctx.used(single.id, ctx.credential.id);
      await ctx.used(single.id, ctx.credential.id);
      await ctx.usage(single.id, 17);
      await ctx.used(mixed.id, ctx.credential.id);
      await ctx.used(mixed.id, ctx.other.id);
      await ctx.usage(mixed.id, 31);
      await ctx.usage(mixed.id, 37);

      const response = await ctx.read();
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        from: "2026-06-25", to: "2026-07-24", totalTokens: 17, unallocatedTaskCount: 1,
        tasks: [{ taskId: single.id, actorUsername: "bob", totalTokens: 17 }],
      });
    } finally {
      await ctx.cleanup();
    }
  });

  it("lets a manager see usage with a missing actor and returns 404 for another member or an unknown ID", async () => {
    const ctx = await setup();
    try {
      const manager = await ctx.signInAs({ id: 11, username: "carol" });
      const member = await ctx.signInAs({ id: 15, username: "erin" });
      const task = await ctx.task(5, ctx.credential.id);
      await ctx.usage(task.id, 23);

      const response = await ctx.read("", manager);
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        totalTokens: 23, tasks: [{ taskId: task.id, actorUsername: null, actorGitlabUserId: 9, totalTokens: 23 }],
      });
      expect((await ctx.read("", member)).statusCode).toBe(404);
      expect((await ctx.read("", ctx.headers.cookie, "does-not-exist")).statusCode).toBe(404);
    } finally {
      await ctx.cleanup();
    }
  });

  it("keeps usage after task cleanup, excludes unreadable projects and rejects invalid dates", async () => {
    const ctx = await setup();
    try {
      const earlier = "2026-07-22T08:00:00.000Z";
      vi.setSystemTime(earlier);
      const expired = await ctx.task(6, ctx.credential.id);
      await ctx.usage(expired.id, 19, earlier);
      await ctx.store.updateTask(expired.id, { status: "COMPLETED", completedAt: earlier });
      const sweep = await ctx.store.applyRetention({
        terminalTaskCompletedBefore: now, closedLifecycleClosedBefore: now,
        closedSessionExpiredBefore: now, promptTextCreatedBefore: now, maxLogsPerTask: 100,
      });
      expect(sweep.terminalTasksDeleted).toBe(1);
      const hidden = await ctx.task(7, ctx.credential.id, undefined, { id: 43, pathWithNamespace: "other/project" });
      await ctx.usage(hidden.id, 41);

      const response = await ctx.read();
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        totalTokens: 19, unallocatedTaskCount: 0,
        tasks: [{ taskId: expired.id, totalTokens: 19, retained: false }],
      });
      expect((await ctx.read("?from=2026-02-30&to=2026-03-01")).statusCode).toBe(400);
    } finally {
      await ctx.cleanup();
    }
  });
});
