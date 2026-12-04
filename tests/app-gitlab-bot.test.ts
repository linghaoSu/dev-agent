// createServerApp hands the bot-identity GitLab client to the module ports it builds only when it is passed
// explicitly as `gitlabBot` (consolidation-plan-2026-11「P2 的 MR 拆分」P2-0); it no longer infers one from
// `gitlabClient` being a GitLabClient instance.
import { describe, expect, it, vi } from "vitest";

import { GitLabClient } from "../packages/gitlab/src/index.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import type { TaskQueueAdapter } from "../apps/server/src/task-queue.ts";
import type { ModuleGitLabClient } from "../apps/server/src/ports/gitlab-access.ts";
import type { DockerAgentRunner } from "../packages/runner/src/index.ts";

const createModulePorts = vi.hoisted(() => vi.fn());
vi.mock("../apps/server/src/module-ports.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../apps/server/src/module-ports.ts")>();
  createModulePorts.mockImplementation(original.createModulePorts);
  return { ...original, createModulePorts };
});

const { createEnforceServerApp } = await import("./helpers/enforce-app.ts");

function createConfig(): AppConfig {
  return {
    port: 8787,
    publicBaseUrl: "http://localhost:8787",
    gitlabUrl: "https://gitlab.example",
    gitlabToken: "token",
    botUsername: "labmate",
    agentGitUserName: "dev-agent-bot",
    agentGitUserEmail: "dev-agent@users.noreply.github.com",
    ignoredUsers: [],
    mrAutoFixEnabled: false,
    defaultAgent: "codex",
    runnerImage: "runner:latest",
    workspaceRoot: "/tmp/ci-agent",
    defaultBranch: "main",
  } as AppConfig;
}

const queue = (): TaskQueueAdapter => ({
  enqueue: vi.fn(async () => undefined),
  enqueueReportRetry: vi.fn(async () => undefined),
  start: vi.fn(),
  close: vi.fn(async () => undefined),
});

const runner = () => ({ ensurePersistentContainer: vi.fn(), stopPersistentContainer: vi.fn() }) as unknown as DockerAgentRunner;

async function portsDepsOf(deps: { gitlabClient?: unknown; gitlabBot?: ModuleGitLabClient }) {
  createModulePorts.mockClear();
  const app = await createEnforceServerApp({
    config: createConfig(),
    store: new InMemoryStore(),
    queue: queue(),
    runner: runner(),
    ...(deps.gitlabClient ? { gitlabClient: deps.gitlabClient as never } : {}),
    ...(deps.gitlabBot ? { gitlabBot: deps.gitlabBot } : {}),
  });
  await app.close();
  expect(createModulePorts).toHaveBeenCalledOnce();
  return createModulePorts.mock.calls[0]![0] as { gitlabBot?: ModuleGitLabClient };
}

describe("createServerApp: the bot client of the module ports it builds (P2-0)", () => {
  it("uses the bot client handed in as gitlabBot", async () => {
    const bot = { getMergeRequest: vi.fn() } as unknown as ModuleGitLabClient;
    expect((await portsDepsOf({ gitlabBot: bot })).gitlabBot).toBe(bot);
  });

  it("no longer takes gitlabClient for the bot because it is a GitLabClient instance", async () => {
    const client = new GitLabClient({ baseUrl: "https://gitlab.example", token: "token" });
    expect((await portsDepsOf({ gitlabClient: client })).gitlabBot).toBeUndefined();
  });
});
