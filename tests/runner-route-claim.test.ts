import { describe, expect, it, vi } from "vitest";

import type { AppConfig } from "../apps/server/src/config.ts";
import type { AgentTaskHandler } from "../apps/server/src/ports/task-handler.ts";
import { RUNNER_ROUTE_PAYLOAD_KEY } from "../apps/server/src/runner-route.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import type { WorkerPreparationDependencies } from "../apps/server/src/worker.ts";
import type { DockerAgentRunner } from "../packages/runner/src/index.ts";
import { createEnforceWorker, defaultTaskHandlers } from "./helpers/enforce-worker.ts";

const PROJECT = { id: 123, pathWithNamespace: "group/project", webUrl: "https://gitlab.example/group/project", defaultBranch: "main" };

function config(): AppConfig {
  return {
    port: 8787,
    publicBaseUrl: "http://localhost:8787",
    gitlabUrl: "https://gitlab.example",
    gitlabToken: "token",
    botUsername: "labmate",
    agentGitUserName: "bot",
    agentGitUserEmail: "bot@example.com",
    ignoredUsers: [],
    mrAutoFixEnabled: false,
    defaultAgent: "codex",
    runnerImage: "runner:latest",
    workspaceRoot: "/tmp/ci-agent",
    defaultBranch: "main",
  };
}

type RunWorker = Awaited<ReturnType<typeof createEnforceWorker>>;

async function run(options: {
  workspacePath?: string; payload?: Record<string, unknown>;
  runner?: DockerAgentRunner; whileRunning?: (worker: RunWorker) => Promise<void>;
}) {
  const store = new InMemoryStore();
  const task = await store.createTask({
    trigger: "PROFILE_HARVEST",
    project: PROJECT,
    agent: "codex",
    payload: { object_kind: "note", ...options.payload },
    ...(options.workspacePath ? { workspacePath: options.workspacePath } : {}),
  });
  const failures: Array<string | undefined> = [];
  const handler: AgentTaskHandler<{ built: true }> = {
    kind: "agent",
    triggers: ["PROFILE_HARVEST"],
    workspace: "platform",
    reportsToGitLab: false,
    prepare: async () => ({ state: { built: true } }),
    complete: async (ctx) => {
      await store.updateTaskIfStatusAndRunOwner(ctx.task.id, "RUNNING", ctx.runOwner, { status: "COMPLETED", completedAt: new Date().toISOString() });
    },
    fail: async (failedTask, input, runOwner) => {
      failures.push(input.errorMessage);
      const failed = await store.updateTaskIfStatusAndRunOwner(failedTask.id, "RUNNING", runOwner!, input);
      return { ...(failed ? { task: failed } : {}), shouldReport: false };
    },
    prompt: (_task, kit) => [kit.header, kit.contractPrecedence].join("\n\n"),
  };
  const runner = options.runner ?? { executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;
  const appConfig = config();
  const preparation: WorkerPreparationDependencies = {};
  preparation.taskHandlers = defaultTaskHandlers(store, appConfig, preparation, { handlers: [handler] });
  const worker = await createEnforceWorker(store, appConfig, runner, undefined, preparation);
  const processing = worker.processTask(task.id);
  await options.whileRunning?.(worker);
  await processing;
  const after = (await store.getTask(task.id))!;
  const logs = (await store.getLogs(task.id)).map((log) => log.message);
  return { after, logs, failures, runnerCalls: (runner.executePrompt as ReturnType<typeof vi.fn>).mock.calls.length };
}

const routeOf = (task: { payload?: unknown }) => (task.payload as Record<string, unknown> | undefined)?.[RUNNER_ROUTE_PAYLOAD_KEY];

describe("Agent task route admission", () => {
  it("runs an ordinary task on Docker without writing a route", async () => {
    const { after, runnerCalls } = await run({});
    expect(after.status).toBe("COMPLETED");
    expect(runnerCalls).toBe(1);
    expect(routeOf(after)).toBeUndefined();
  });

  it("rejects a stale native claim after Docker returns the same review to the queue", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask({ trigger: "SLASH_REVIEW", project: PROJECT, agent: "codex", payload: {},
      headSha: "a".repeat(40), mergeRequest: { iid: 7, sourceBranch: "topic", targetBranch: "main" } });
    const claim = { taskId: task.id, now: new Date().toISOString(), claimUntil: new Date(Date.now() + 60_000).toISOString(),
      workerPhase: "PREPARING" as const, substrateReview: false };
    await store.claimProcessTask({ ...claim, runOwner: "original" });
    await store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", "original", {
      status: "PENDING", runOwner: undefined, runClaimUntil: undefined, workerPhase: undefined,
    });
    expect(await store.claimProcessTask({ ...claim, runOwner: "stale", substrateReview: true })).toBeUndefined();
    expect(await store.claimProcessTask({ ...claim, runOwner: "replacement" })).toMatchObject({ runOwner: "replacement" });
  });

  it.each([{ [RUNNER_ROUTE_PAYLOAD_KEY]: "ax" }, { runnerSandbox: { backend: "ax" } }])(
    "never launches existing remote work on Docker (%j)", async payload => {
      const { after, logs, runnerCalls } = await run({ payload });
      expect(after.status).toBe("PENDING");
      expect(runnerCalls).toBe(0);
      expect(logs).toContain("AX execution has been retired; refusing Docker fallback");
    },
  );
});
