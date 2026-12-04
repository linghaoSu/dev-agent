import { describe, expect, it, vi } from "vitest";

import { createEnforceServerApp } from "./helpers/enforce-app.ts";
import { loadConfig, type AppConfig } from "../apps/server/src/config.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { getRunnerStatuses } from "../apps/server/src/runner-status.ts";
import type { TaskQueueAdapter } from "../apps/server/src/task-queue.ts";
import type { DockerAgentRunner } from "../packages/runner/src/index.ts";

describe("runner status", () => {
  it("lists all four runners with the shared image and null versions by default", () => {
    const { runners, defaultAgent } = getRunnerStatuses(createConfig());

    expect(defaultAgent).toBe("codex");
    expect(runners.map(({ id, displayName }) => [id, displayName])).toEqual([
      ["codex", "Codex"],
      ["claude", "Claude Code"],
      ["opencode", "opencode"],
      ["cursor", "Cursor"],
    ]);
    // No version was injected — reported as null, never guessed from the tag.
    expect(runners.every(({ version }) => version === null)).toBe(true);
    expect(runners.every(({ image }) => image === "runner:latest")).toBe(true);
  });

  it("marks the default agent active and the other runners idle", () => {
    const { runners } = getRunnerStatuses({ ...createConfig(), defaultAgent: "claude" });

    expect(runners.find(({ id }) => id === "claude")).toMatchObject({
      state: "active",
      isDefault: true,
      activeTaskCount: 0,
    });
    // The runner image ships every CLI, so a runner with no work is
    // schedulable ("待启用") rather than reported as missing.
    expect(runners.find(({ id }) => id === "codex")).toMatchObject({
      state: "idle",
      isDefault: false,
    });
    expect(runners.find(({ id }) => id === "opencode")).toMatchObject({ state: "idle" });
  });

  it("counts only in-flight tasks and promotes a busy non-default runner to active", () => {
    const { runners } = getRunnerStatuses(createConfig(), [
      { agent: "opencode", status: "RUNNING" },
      { agent: "opencode", status: "PENDING" },
      { agent: "opencode", status: "COMPLETED" },
      { agent: "claude", status: "FAILED" },
    ]);

    expect(runners.find(({ id }) => id === "opencode")).toMatchObject({
      state: "active",
      activeTaskCount: 2,
    });
    // A finished task must not keep a runner "running".
    expect(runners.find(({ id }) => id === "claude")).toMatchObject({
      state: "idle",
      activeTaskCount: 0,
    });
  });

  it("reports a pinned CLI version without letting it change the state", () => {
    const { runners } = getRunnerStatuses({
      ...createConfig(),
      runnerVersions: { claude: "1.3.0" },
    });

    expect(runners.find(({ id }) => id === "claude")).toMatchObject({
      state: "idle",
      version: "1.3.0",
    });
    expect(runners.find(({ id }) => id === "opencode")).toMatchObject({
      state: "idle",
      version: null,
    });
  });

  it("ignores blank executable paths and versions injected by docker-compose defaults", () => {
    // `${CLAUDE_EXECUTABLE:-}` becomes "" when the operator set nothing; the
    // execution chain ignores blanks and so must the status page.
    const config = loadConfig({
      RUNNER_IMAGE: "runner:latest",
      CLAUDE_EXECUTABLE: "",
      OPENCODE_EXECUTABLE_HOST: "   ",
      OPENCODE_CLI_VERSION: "  ",
    });
    const { runners } = getRunnerStatuses(config);

    expect(runners.find(({ id }) => id === "claude")).toMatchObject({ state: "idle", version: null });
    expect(runners.find(({ id }) => id === "opencode")).toMatchObject({ state: "idle", version: null });
  });

  it("uses per-agent image and version overrides when the deployment injects them", () => {
    const config = loadConfig({
      RUNNER_IMAGE: "shared:1",
      CLAUDE_RUNNER_IMAGE: "ci/claude-runner:1.3.0",
      CODEX_CLI_VERSION: "0.42.1",
      OPENCODE_CLI_VERSION: "   ",
    });
    const { runners } = getRunnerStatuses(config);

    expect(runners.find(({ id }) => id === "codex")).toMatchObject({
      image: "shared:1",
      version: "0.42.1",
    });
    expect(runners.find(({ id }) => id === "claude")).toMatchObject({
      image: "ci/claude-runner:1.3.0",
      version: null,
    });
    // A blank env var is not a version.
    expect(runners.find(({ id }) => id === "opencode")?.version).toBeNull();
  });

  it("serves GET /api/runners openly without secrets when OAuth is not configured", async () => {
    const app = await createEnforceServerApp({
      config: createConfig(),
      store: new InMemoryStore(),
      queue: createQueue(),
      runner: createRunner() as unknown as DockerAgentRunner,
    });

    try {
      const response = await app.inject({ method: "GET", url: "/api/runners" });

      expect(response.statusCode).toBe(200);

      const body = response.json<{ runners: Array<{ id: string }> }>();
      expect(body.runners.map(({ id }) => id)).toEqual(["codex", "claude", "opencode", "cursor"]);
      // The response must never leak deployment secrets.
      expect(response.body).not.toContain("gitlab-token");
      expect(response.body).not.toContain("webhook-secret");
    } finally {
      await app.close();
    }
  });
});

function createConfig(): AppConfig {
  return {
    port: 8787,
    publicBaseUrl: "https://ci-agent.example",
    gitlabUrl: "https://gitlab.example",
    gitlabToken: "gitlab-token",
    webhookSecret: "webhook-secret",
    botUsername: "labmate",
    agentGitUserName: "dev-agent-bot",
    agentGitUserEmail: "dev-agent@users.noreply.github.com",
    ignoredUsers: [],
    mrAutoFixEnabled: true,
    defaultAgent: "codex",
    runnerImage: "runner:latest",
    workspaceRoot: "/tmp/ci-agent",
    defaultBranch: "main",
  };
}

function createQueue(): TaskQueueAdapter {
  return {
    enqueue: vi.fn(async () => undefined),
    enqueueReportRetry: vi.fn(async () => undefined),
    start: vi.fn(),
    close: vi.fn(async () => undefined),
  };
}

function createRunner(): Pick<DockerAgentRunner, "ensurePersistentContainer" | "stopPersistentContainer"> {
  return {
    ensurePersistentContainer: vi.fn(async () => "ci-agent-runner-status"),
    stopPersistentContainer: vi.fn(async () => undefined),
  };
}
