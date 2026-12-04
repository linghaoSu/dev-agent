import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { createEnforceServerApp } from "./helpers/enforce-app.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import { DefaultAgentSelection, bindDefaultAgent } from "../apps/server/src/default-agent.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import type { TaskQueueAdapter } from "../apps/server/src/task-queue.ts";
import type { DockerAgentRunner } from "../packages/runner/src/index.ts";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "ci-agent-default-agent-"));
  tempDirs.push(dir);
  return dir;
}

describe("DefaultAgentSelection", () => {
  it("falls back to codex when DEFAULT_AGENT is unset or unknown", async () => {
    expect(new DefaultAgentSelection({}).current).toBe("codex");
    expect(new DefaultAgentSelection({ envValue: "  " }).current).toBe("codex");
    expect(new DefaultAgentSelection({ envValue: "gemini" }).current).toBe("codex");
    expect(new DefaultAgentSelection({ envValue: "claude" }).snapshot()).toEqual({
      agent: "claude",
      source: "deployment",
      deploymentDefault: "claude",
      writable: false,
    });
  });

  it("persists a console selection over the deployment default and reloads it", async () => {
    const providerAuthDir = await tempDir();
    const selection = new DefaultAgentSelection({ envValue: "codex", providerAuthDir });
    await selection.load();

    await expect(selection.set("opencode")).resolves.toMatchObject({
      agent: "opencode",
      source: "console",
      deploymentDefault: "codex",
      writable: true,
    });
    expect(JSON.parse(await readFile(path.join(providerAuthDir, "default-agent.json"), "utf8"))).toEqual({ agent: "opencode" });

    // A restart reads the file back; the env value stays the baseline only.
    const restarted = new DefaultAgentSelection({ envValue: "codex", providerAuthDir });
    await restarted.load();
    expect(restarted.current).toBe("opencode");

    await expect(restarted.reset()).resolves.toMatchObject({ agent: "codex", source: "deployment" });
    await expect(readFile(path.join(providerAuthDir, "default-agent.json"))).rejects.toThrow();
  });

  it("refuses to persist without a provider directory and fails loudly on a corrupt file", async () => {
    await expect(new DefaultAgentSelection({}).set("claude")).rejects.toMatchObject({ statusCode: 503 });

    const providerAuthDir = await tempDir();
    await writeFile(path.join(providerAuthDir, "default-agent.json"), "{not json");
    await expect(new DefaultAgentSelection({ providerAuthDir }).load()).rejects.toThrow(/corrupt/);

    await writeFile(path.join(providerAuthDir, "default-agent.json"), JSON.stringify({ agent: "gemini" }));
    await expect(new DefaultAgentSelection({ providerAuthDir }).load()).rejects.toThrow(/unknown agent/);
  });

  it("rebinds config.defaultAgent to the live selection for every existing reader", async () => {
    const providerAuthDir = await tempDir();
    const selection = new DefaultAgentSelection({ envValue: "codex", providerAuthDir });
    const config = bindDefaultAgent(createConfig(), selection);

    expect(config.defaultAgent).toBe("codex");
    await selection.set("claude");
    expect(config.defaultAgent).toBe("claude");
    // Spread copies (the pattern several modules use) still see a concrete value.
    expect({ ...config }.defaultAgent).toBe("claude");
  });
});

// `PUT /api/runners/default` was removed in the consolidation phase; the
// console and operators set the default agent through
// `PUT /api/preferences/system` (field-level behaviour is covered in
// tests/preferences-api.test.ts with a fake selection). This keeps the
// end-to-end check with a REAL selection: the change reaches every
// task-creation path without a restart and shows on the runner overview.
describe("default agent through PUT /api/preferences/system", () => {
  it("switches the agent new tasks are created with, without a restart, and resets", async () => {
    const providerAuthDir = await tempDir();
    const selection = new DefaultAgentSelection({ envValue: "codex", providerAuthDir });
    await selection.load();
    const config = bindDefaultAgent(createConfig(), selection);
    const app = await createEnforceServerApp({
      config,
      store: new InMemoryStore(),
      queue: createQueue(),
      runner: createRunner() as unknown as DockerAgentRunner,
      defaultAgentSelection: selection,
    });

    try {
      const before = await app.inject({ method: "GET", url: "/api/runners" });
      expect(before.json()).toMatchObject({
        defaultAgent: "codex",
        readOnly: false,
        defaultAgentSelection: { agent: "codex", source: "deployment", writable: true },
      });

      const updated = await app.inject({
        method: "PUT",
        url: "/api/preferences/system",
        headers: { origin: "http://localhost:8787" },
        payload: { defaultAgent: "claude", perAgent: {} },
      });
      expect(updated.statusCode).toBe(200);
      // The value every task-creation path reads has moved with it.
      expect(config.defaultAgent).toBe("claude");
      const overview = await app.inject({ method: "GET", url: "/api/runners" });
      expect(overview.json()).toMatchObject({
        defaultAgent: "claude",
        defaultAgentSelection: { agent: "claude", source: "console", deploymentDefault: "codex" },
      });
      expect(overview.json<{ runners: Array<{ id: string; isDefault: boolean; state: string }> }>().runners).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: "claude", isDefault: true, state: "active" }),
          expect.objectContaining({ id: "codex", isDefault: false, state: "idle" }),
        ]),
      );

      const reset = await app.inject({
        method: "PUT",
        url: "/api/preferences/system",
        headers: { origin: "http://localhost:8787" },
        payload: { defaultAgent: null, perAgent: {} },
      });
      expect(reset.statusCode).toBe(200);
      expect(config.defaultAgent).toBe("codex");
      expect((await app.inject({ method: "GET", url: "/api/runners" })).json())
        .toMatchObject({ defaultAgent: "codex", defaultAgentSelection: { source: "deployment" } });
    } finally {
      await app.close();
    }
  });

  it("reports the runner overview read-only when no selection store exists", async () => {
    const withoutSelection = await createEnforceServerApp({
      config: createConfig(),
      store: new InMemoryStore(),
      queue: createQueue(),
      runner: createRunner() as unknown as DockerAgentRunner,
    });
    try {
      expect((await withoutSelection.inject({ method: "GET", url: "/api/runners" })).json()).toMatchObject({ readOnly: true });
    } finally {
      await withoutSelection.close();
    }
  });

  it("no longer serves the removed PUT /api/runners/default", async () => {
    const app = await createEnforceServerApp({
      config: createConfig(),
      store: new InMemoryStore(),
      queue: createQueue(),
      runner: createRunner() as unknown as DockerAgentRunner,
      defaultAgentSelection: new DefaultAgentSelection({ providerAuthDir: await tempDir() }),
    });
    try {
      expect((await app.inject({
        method: "PUT",
        url: "/api/runners/default",
        headers: { origin: "http://localhost:8787" },
        payload: { agent: "claude" },
      })).statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });
});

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
    ensurePersistentContainer: vi.fn(async () => "ci-agent-default-agent"),
    stopPersistentContainer: vi.fn(async () => undefined),
  };
}
