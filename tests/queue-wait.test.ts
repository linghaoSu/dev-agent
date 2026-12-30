import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTaskRedactor, type Task } from "../packages/shared/src/index.ts";
import type { AgentRunner } from "../packages/runner/src/agent-runner.ts";
import { loadConfig } from "../apps/server/src/config.ts";
import { setOauthUser, type AuthenticatedGitLabUser } from "../apps/server/src/http/gitlab-user-auth.ts";
import { taskForOperatorApi } from "../apps/server/src/http/operator-api.ts";
import { cancelTaskIfActive } from "../apps/server/src/http/task-enqueue.ts";
import { cancelledProjectSlot, LIMITED_RUN_PREFIX } from "../apps/server/src/project-capacity.ts";
import { createRouteAccess } from "../apps/server/src/http/route-access.ts";
import { registerTaskDetailRoutes } from "../apps/server/src/http/task-detail.ts";
import { estimateQueueWait } from "../apps/server/src/queue-wait.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { ENFORCE_FIXTURE_OWNER, setupEnforce } from "./helpers/enforce-fixture.ts";
import { createEnforceWorker } from "./helpers/enforce-worker.ts";

const minute = 60_000;
const now = Date.parse("2026-12-20T12:00:00Z");
const iso = (minutes: number) => new Date(now + minutes * minute).toISOString();
const task: Task = {
  id: "queue-review", status: "PENDING", trigger: "SLASH_REVIEW", agent: "codex",
  project: { id: 71, pathWithNamespace: "sample/web" }, mergeRequest: { iid: 8, sourceBranch: "work", targetBranch: "main" },
  createdAt: iso(-3), processAfter: iso(1), waitingReason: "project_capacity", dedupeKey: "review-71", payload: {},
};
const validation = [1, 2, 3, 3, 4, 5, 5, 6, 6, 7];
const training = Array.from({ length: 20 }, (_, i) => 2 + i % 5);
const expected = { lowMinutes: 2, highMinutes: 6, samples: 20, validation: { earlier: 1, within: 8, later: 1 } };
function samples(check = validation, fit = training) {
  return [...check, ...fit].map((remaining, index) => {
    const created = -60 * (index + 1);
    return { createdAt: iso(created), startedAt: iso(created + 3 + remaining) };
  });
}

afterEach(() => vi.restoreAllMocks());

describe("project queue wait", () => {
  it.each(["exit", "expiry"] as const)("keeps only the stopping execution's slot occupied until %s", async end => {
    const store = new InMemoryStore();
    const create = (dedupeSuffix: string) => store.createTask({
      project: task.project, trigger: "SESSION_ASK", agent: "codex", payload: {}, dedupeSuffix,
    });
    const [active, free, next] = await Promise.all(["active", "free", "next"].map(create));
    const owner = LIMITED_RUN_PREFIX + "owner";
    const claim = (id: string, runOwner: string, at: number) => store.claimProcessTask({
      taskId: id, runOwner, workerPhase: "EXECUTING", now: iso(at), claimUntil: iso(at + 10), substrateReview: false,
      projectCapacity: { limit: 2, attempts: 1, excludedTriggers: [], retryAt: iso(at + 4) },
    });
    expect(await claim(active!.id, owner, 0)).toBeDefined();
    expect(await cancelTaskIfActive(active!.id, store)).toBe(true);
    const slot = async (at: number) => cancelledProjectSlot(store, (await store.getTask(active!.id))!, Date.parse(iso(at)));
    expect(await slot(1)).toEqual({ state: "held", at: iso(10) });
    const cancelled = taskForOperatorApi((await store.getTask(active!.id))!);
    expect(cancelled.status).toBe("CANCELLED");
    expect(cancelled.payload).not.toHaveProperty("projectCapacityWait");
    expect(await claim(free!.id, "second", 1)).toBeDefined();
    expect(await claim(next!.id, "third", 2)).toBeUndefined();
    if (end === "exit") {
      expect(await store.releaseProjectSlot(active!.id, owner, new Date(iso(3)))).toBe(next!.id);
      expect(await slot(3)).toEqual({ state: "released", at: iso(3) });
      expect(await claim(next!.id, "early", 3)).toBeDefined();
    } else {
      // The worker was lost. Its original lease ends while the other run is still live.
      expect(await slot(10)).toEqual({ state: "expired", at: iso(10) });
      expect(await claim(next!.id, "recovered", 10)).toBeDefined();
      await store.releaseProjectSlot(active!.id, owner, new Date(iso(11)));
      expect(await slot(11)).toEqual({ state: "expired", at: iso(10) });
    }
  });

  it.each(["docker", "substrate"])("keeps the same %s claim pending, then stops capacity retries on quota denial", async backend => {
    vi.useFakeTimers({ toFake: ["Date"], now });
    try {
      const store = new InMemoryStore();
      const { config, credentials, workerDeps } = await setupEnforce(store, loadConfig({
        AGENT_AUTH_MANAGER_USERS: ENFORCE_FIXTURE_OWNER.username, TASK_QUEUE_PROJECT_CONCURRENCY: "1",
      }));
      const active = await store.createTask({ project: task.project, trigger: "SESSION_ASK", agent: "codex", payload: {} });
      await store.claimProcessTask({ taskId: active.id, workerPhase: "EXECUTING", runOwner: "fixture", now: iso(0), claimUntil: iso(10) });
      const { task: pending } = await store.reserveMergeRequestReviewTask({
        project: task.project, mergeRequest: task.mergeRequest!, trigger: "SLASH_REVIEW", agent: "codex",
        command: { kind: "review", scope: "diff" }, generation: 1, headSha: "a".repeat(40), payload: {},
      });
      const id = pending!.id;
      const enqueueTask = vi.fn(async () => undefined);
      const claim = vi.spyOn(store, "claimProcessTask");
      const worker = await createEnforceWorker(store, config, {} as AgentRunner, undefined, {
        ...workerDeps, enqueueTask,
        substrateReview: backend === "substrate" ? {
          modelProvider: "codex-native-oauth", supports: () => true, requiresInitialReview: () => true,
          dispatch: async () => { throw new Error("Unexpected dispatch"); },
        } : undefined,
      });
      await worker.processTask(id);
      const delayed = (await store.getTask(id))!;
      expect(taskForOperatorApi(delayed)).toMatchObject({
        id, createdAt: iso(0), status: "PENDING", waitingReason: "project_capacity",
      });
      expect(claim).toHaveBeenCalledWith(expect.objectContaining({ taskId: id, substrateReview: backend === "substrate" }));
      expect(enqueueTask).toHaveBeenCalledWith(id, { delayMs: Date.parse(delayed.processAfter!) - now });
      enqueueTask.mockClear();
      await store.updateCredential(credentials.codex!.id, { quota: {
        source: "codex", observedAt: now, windows: [{ unit: "percent", minutes: 60, remaining: 0, resetsAt: now + 5 * minute }],
      } });
      vi.setSystemTime(Date.parse(delayed.processAfter!));
      await worker.processTask(id);
      const blocked = taskForOperatorApi((await store.getTask(id))!);
      expect(blocked.status).toBe("BLOCKED_CREDENTIAL_SCOPE");
      expect(blocked.errorMessage).toContain(iso(5));
      expect(blocked.waitingReason).toBeUndefined();
      vi.setSystemTime(Date.parse(iso(5)));
      await worker.processTask(id); // a late delivery cannot restart a blocked task
      expect(claim).toHaveBeenCalledTimes(1);
      expect(enqueueTask).not.toHaveBeenCalled();
      expect((await store.getTask(active.id))?.status).toBe("RUNNING");
    } finally { vi.useRealTimers(); }
  });

  it("validates remaining waits on newer claims, with no overlap or fabricated fallback", async () => {
    const history = vi.fn(async () => samples());
    const estimate = (patch: Partial<Task> = {}) => estimateQueueWait({ listProjectQueueHistory: history }, { ...task, ...patch }, now);
    expect(await estimate()).toEqual(expected);
    expect(history).toHaveBeenCalledWith({ projectId: 71, agent: "codex", trigger: "SLASH_REVIEW",
      since: iso(-3 - 30 * 1_440), before: task.createdAt, limit: 120 });
    history.mockResolvedValueOnce(samples(validation, training.slice(1)));
    expect(await estimate()).toBeUndefined();
    history.mockResolvedValueOnce(samples(validation.map(() => 12)));
    expect(await estimate()).toBeUndefined();
    const overlap = samples();
    overlap[10]!.startedAt = overlap[9]!.createdAt;
    history.mockResolvedValueOnce(overlap);
    expect(await estimate()).toBeUndefined();
    expect(await estimate({ processAfter: iso(10) })).toBeUndefined();
    history.mockClear();
    for (const patch of [{ startedAt: iso(-1) }, { privateReviewQuestion: true }, { trigger: "PROFILE_DEPENDENCY_SCAN" },
      { waitingReason: "substrate_worker_ready", status: "RUNNING" }, { status: "CANCELLED" }] as const) {
      expect(await estimate(patch)).toBeUndefined();
    }
    expect(history).not.toHaveBeenCalled();
  });

  it.each(["docker", "substrate"])("only exposes an authorized aggregate for a deferred %s claim", async backend => {
    vi.spyOn(Date, "now").mockReturnValue(now);
    const config = loadConfig({ RUNNER_IMAGE: "runner:fixture" });
    const app = Fastify();
    const store = new InMemoryStore();
    const pending = { ...task, waitingReason: undefined, payload: {
      ...(backend === "substrate" ? { runnerSubstrateReview: true } : { runnerRoute: "docker" }),
      projectCapacityWait: { taskId: task.id, retryAt: task.processAfter, attempts: 1 } } };
    const read = vi.spyOn(store, "getTask").mockResolvedValue(pending);
    const history = vi.spyOn(store, "listProjectQueueHistory").mockResolvedValue(samples());
    const { taskForUser, hasProjectAccess } = createRouteAccess({ config, store, userAuth: { enabled: true,
      hasProjectAccess: async (user, projectId, level) => projectId === 71 && (user.id === 1 || (user.id === 2 && level <= 20)) } });
    app.addHook("onRequest", async request => setOauthUser(request, {
      id: Number(request.headers["x-reader"]), scopes: ["api", "write_repository"],
    } as AuthenticatedGitLabUser));
    registerTaskDetailRoutes(app, { config, store, taskForUser, hasProjectAccess, sessions: {}, taskApiOptions: () => ({}),
      taskProfileFiltered: async () => ({}), readSubagentThreads: async () => [], operatorLogRedactor: createTaskRedactor({ secrets: [] }) });
    const detail = (id: number) => app.inject({ method: "GET", url: "/api/tasks/" + task.id, headers: { "x-reader": String(id) } });
    try {
      expect((await detail(3)).statusCode).toBe(404);
      read.mockResolvedValueOnce({ ...pending, privateReviewQuestion: true });
      expect((await detail(1)).statusCode).toBe(404);
      expect(history).not.toHaveBeenCalled();
      expect((await detail(1)).json().queueWait).toEqual({ canCancel: true, estimate: expected });
      expect((await detail(2)).json().queueWait).toEqual({ canCancel: false, estimate: expected });
      history.mockRejectedValueOnce(new Error("history unavailable"));
      const fallback = (await detail(1)).json();
      expect(fallback.queueWait).toEqual({ canCancel: true });
      expect(fallback.task.waitingReason).toBe("project_capacity");
      const claimed: Task = { ...pending, status: "RUNNING", startedAt: iso(0), runOwner: "owner", runClaimUntil: iso(1),
        payload: { ...pending.payload, substrateWorkerWait: task.id } };
      read.mockResolvedValueOnce(claimed);
      const running = (await detail(1)).json();
      expect(running.task.waitingReason).toBe(backend === "substrate" ? "substrate_worker_ready" : undefined);
      expect(running.queueWait).toEqual(backend === "substrate" ? { canCancel: true } : undefined);
      read.mockResolvedValueOnce({ ...claimed, runClaimUntil: iso(0) });
      const expired = (await detail(1)).json();
      expect(expired.task.waitingReason).toBeUndefined();
      expect(expired.queueWait).toBeUndefined();
      const cancelled: Task = { ...pending, status: "CANCELLED", completedAt: iso(-1) };
      read.mockResolvedValue(cancelled);
      const unclaimed = (await detail(1)).json();
      expect(unclaimed).not.toHaveProperty("queueWait");
      expect(unclaimed).not.toHaveProperty("projectSlot");
      const actor = vi.spyOn(store, "projectSlotActors");
      const stopping = { taskId: task.id, stoppingUntil: now + minute };
      const stopped = { ...cancelled, startedAt: iso(-2) };
      read.mockResolvedValue({ ...stopped, payload: {} });
      expect((await detail(1)).json()).not.toHaveProperty("projectSlot");
      read.mockResolvedValue({ ...stopped, payload: { ...pending.payload, projectCapacityWait: {
        ...stopping, stoppingOwner: LIMITED_RUN_PREFIX + "owner",
      } } });
      const held = (await detail(1)).json();
      expect(held.projectSlot).toEqual({ state: "held", at: iso(1) });
      expect(held.task.payload).not.toHaveProperty("projectCapacityWait");
      expect(actor).not.toHaveBeenCalled();
      read.mockResolvedValue({ ...stopped, payload: { ...pending.payload, projectCapacityWait: {
        ...stopping, workerSettledAt: now,
      } } });
      expect((await detail(1)).json().projectSlot).toEqual({ state: "released", at: iso(0) });
      expect(actor).toHaveBeenCalledTimes(backend === "substrate" ? 1 : 0);
      expect(history).toHaveBeenCalledTimes(3);
    } finally { await app.close(); }
  });
});
