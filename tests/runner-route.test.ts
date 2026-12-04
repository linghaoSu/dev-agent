// consolidation-plan-2026-11 阶段二 2.9 R2a: the per-task runner route. Pins every rule of decideRunnerRoute (lane tasks, saved
// routes, started tasks, an AX primary backend, a Docker retained container, continuations, the allowlist) and the payload helpers.
import { describe, expect, it } from "vitest";

import type { Task, TriggerType } from "../packages/shared/src/index.ts";
import { payloadWithoutProviderPreResolved } from "../apps/server/src/provider-config.ts";
import {
  decideRunnerRoute,
  payloadWithRunnerRoute,
  savedRunnerRoute,
  type RunnerRouteConfig,
  type RunnerRouteHandlers,
  type RunnerRouteTask,
} from "../apps/server/src/runner-route.ts";
import type { TaskHandlerRegistry } from "../apps/server/src/task-handlers.ts";

const LANE: ReadonlySet<TriggerType> = new Set<TriggerType>(["MR_REVIEW_VIEW_HOVER", "PROFILE_DEPENDENCY_SCAN"]);
const handlers: RunnerRouteHandlers = { forTrigger: (trigger) => LANE.has(trigger) ? { kind: "lane" } : trigger === "MR_REVIEW_VIEW" ? { kind: "agent" } : undefined };
// The production registry is what callers pass.
const registryFits: (registry: TaskHandlerRegistry) => RunnerRouteHandlers = (registry) => registry;

const listed: RunnerRouteConfig = { primary: "docker", axProjects: ["7", "group/listed-by-path"] };
const task = (overrides: Partial<RunnerRouteTask> = {}): RunnerRouteTask => ({
  trigger: "MR_ASSIGNED_REVIEW",
  project: { id: 7, pathWithNamespace: "group/seven" },
  payload: {},
  status: "PENDING",
  ...overrides,
});
const unlisted = task({ project: { id: 8, pathWithNamespace: "group/eight" } });
const axExecution = { backend: "ax", revision: 1, phase: "running", offsets: { stdout: 0, stderr: 0 } } as unknown as Task["runnerExecution"];
const AX_PATH = "/workspace/.ci-agent-runtime/repositories/group/seven/mr-1";
const continuation = { runnerContextReuse: { target: "mr_fix_plan", inheritContext: true, previous: { source: "task", taskId: "prev" } } };

describe("decideRunnerRoute (2.9 R2a)", () => {
  it("routes by the allowlist, matching the project id or path; an empty list sends nothing to AX", () => {
    expect(registryFits).toBeTypeOf("function");
    expect(decideRunnerRoute(task(), listed, handlers)).toEqual({ route: "ax", reason: "allowlisted" });
    expect(decideRunnerRoute(task({ project: { id: 9, pathWithNamespace: "group/listed-by-path" } }), listed, handlers))
      .toEqual({ route: "ax", reason: "allowlisted" });
    expect(decideRunnerRoute(unlisted, listed, handlers)).toEqual({ route: "docker", reason: "not_allowlisted" });
    expect(decideRunnerRoute(task(), { primary: "docker", axProjects: [] }, handlers)).toEqual({ route: "docker", reason: "not_allowlisted" });
    // At enqueue the task does not exist yet: trigger, project and payload are enough.
    expect(decideRunnerRoute({ trigger: "SLASH_FIX", project: { id: 7, pathWithNamespace: "group/seven" }, payload: undefined }, listed, handlers))
      .toEqual({ route: "ax", reason: "allowlisted" });
  });

  it("leaves lane tasks out of routing, whatever their records and the allowlist; an agent module task is routed", () => {
    for (const trigger of LANE) {
      expect(decideRunnerRoute(task({ trigger, runnerExecution: axExecution }), listed, handlers)).toEqual({ route: "server", reason: "lane" });
      expect(decideRunnerRoute(task({ trigger }), { primary: "ax", axProjects: [] }, handlers)).toEqual({ route: "server", reason: "lane" });
    }
    expect(decideRunnerRoute(task({ trigger: "MR_REVIEW_VIEW" }), listed, handlers)).toEqual({ route: "ax", reason: "allowlisted" });
  });

  it("sends every agent task to AX when AX is the primary backend", () => {
    expect(decideRunnerRoute(unlisted, { primary: "ax", axProjects: [] }, handlers)).toEqual({ route: "ax", reason: "primary_ax" });
    expect(decideRunnerRoute(task({ containerId: "ci-agent-mr-7-1" }), { primary: "ax", axProjects: [] }, handlers))
      .toEqual({ route: "ax", reason: "primary_ax" });
  });

  it("keeps a task with an AX record on AX, even off the list or on a Docker primary (retries and recovery do not switch)", () => {
    for (const record of [
      { runnerExecution: axExecution },
      { payload: { runnerSandbox: { backend: "ax" } } },
      { payload: { runnerControlledBackend: { kind: "controlled" } } },
    ]) {
      expect(decideRunnerRoute({ ...unlisted, ...record, status: "RUNNING" }, listed, handlers)).toEqual({ route: "ax", reason: "saved_ax" });
    }
    expect(decideRunnerRoute({ ...unlisted, payload: { runnerSandbox: { backend: "docker" } } }, listed, handlers).reason).toBe("not_allowlisted");
  });

  it("follows a saved route, for a re-queued PENDING task too, even when the allowlist changed since", () => {
    expect(decideRunnerRoute(task({ payload: { runnerRoute: "docker" } }), listed, handlers)).toEqual({ route: "docker", reason: "saved" });
    expect(decideRunnerRoute({ ...unlisted, payload: { runnerRoute: "ax" }, status: "RUNNING" }, listed, handlers)).toEqual({ route: "ax", reason: "saved" });
    // An unknown value is no record.
    expect(decideRunnerRoute(task({ payload: { runnerRoute: "sandbox" } }), listed, handlers)).toEqual({ route: "ax", reason: "allowlisted" });
  });

  it("keeps a task that started before routing existed (no record) on Docker, on the list or not", () => {
    for (const status of ["RUNNING", "COMPLETED"] as const) {
      expect(decideRunnerRoute(task({ status }), listed, handlers)).toEqual({ route: "docker", reason: "started_without_route" });
      expect(decideRunnerRoute(task({ status }), { primary: "ax", axProjects: [] }, handlers)).toEqual({ route: "docker", reason: "started_without_route" });
    }
  });

  it("keeps an MR whose lifecycle holds a Docker retained container on Docker; an empty container id is none", () => {
    expect(decideRunnerRoute(task({ containerId: "ci-agent-mr-7-1", workspacePath: "/data/workspaces/7/1" }), listed, handlers))
      .toEqual({ route: "docker", reason: "docker_container" });
    expect(decideRunnerRoute(task({ containerId: "", workspacePath: "/data/workspaces/7/1" }), listed, handlers))
      .toEqual({ route: "ax", reason: "allowlisted" });
  });

  it("flags a Docker route whose task carries an AX sandbox path from the lifecycle", () => {
    expect(decideRunnerRoute({ ...unlisted, workspacePath: AX_PATH }, listed, handlers))
      .toEqual({ route: "docker", reason: "not_allowlisted", staleAxWorkspace: true });
    expect(decideRunnerRoute(task({ workspacePath: AX_PATH }), listed, handlers)).toEqual({ route: "ax", reason: "allowlisted" });
    expect(decideRunnerRoute({ ...unlisted, workspacePath: "/data/workspaces/8/1" }, listed, handlers)).toEqual({ route: "docker", reason: "not_allowlisted" });
  });

  it("makes a continuation follow the previous task's backend, and falls back to the list when that is unknown", () => {
    const onList = task({ payload: continuation });
    expect(decideRunnerRoute(onList, listed, handlers, { payload: {}, containerId: "ci-agent-mr-7-1" }))
      .toEqual({ route: "docker", reason: "follows_previous" });
    expect(decideRunnerRoute(onList, listed, handlers, { payload: { runnerRoute: "docker" } })).toEqual({ route: "docker", reason: "follows_previous" });
    expect(decideRunnerRoute({ ...unlisted, payload: continuation }, listed, handlers, { payload: { runnerSandbox: { backend: "ax" } } }))
      .toEqual({ route: "ax", reason: "follows_previous" });
    // Previous unknown, unreadable, or the continuation does not inherit context: by the list.
    expect(decideRunnerRoute(onList, listed, handlers, { payload: {} })).toEqual({ route: "ax", reason: "allowlisted" });
    expect(decideRunnerRoute(onList, listed, handlers)).toEqual({ route: "ax", reason: "allowlisted" });
    const fresh = task({ payload: { runnerContextReuse: { ...continuation.runnerContextReuse, inheritContext: false } } });
    expect(decideRunnerRoute(fresh, listed, handlers, { payload: { runnerRoute: "docker" } })).toEqual({ route: "ax", reason: "allowlisted" });
  });
});

describe("the saved route on the payload (2.9 R2a)", () => {
  it("writes and reads runnerRoute, treats AX records as AX, and a rerun drops it", () => {
    const payload = payloadWithRunnerRoute({ providerRequest: { agent: "codex" } }, "docker");
    expect(payload).toEqual({ providerRequest: { agent: "codex" }, runnerRoute: "docker" });
    expect(savedRunnerRoute({ payload })).toBe("docker");
    expect(payloadWithRunnerRoute(undefined, "ax")).toEqual({ runnerRoute: "ax" });
    expect(savedRunnerRoute({ payload: {}, runnerExecution: axExecution })).toBe("ax");
    expect(savedRunnerRoute({ payload: [] })).toBeUndefined();
    expect(payloadWithoutProviderPreResolved(payload)).toEqual({ providerRequest: { agent: "codex" } });
  });
});
