import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GitLabClient } from "../packages/gitlab/src/index.ts";
import { registerSystemVersionRoutes } from "../apps/server/src/http/system-version.ts";
import { PrismaTaskStore } from "../apps/server/src/prisma-store.ts";
import { createSystemVersionReader, type SystemVersionDeps } from "../apps/server/src/system-version.ts";

/**
 * 系统设置 · 版本信息 (consolidation-plan-2026-11 exception, 内核 · 设置): every field is read
 * live from its source or left out — never a placeholder, never `*_CLI_VERSION`.
 */
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "system-version-"));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

const labels = (overrides: Record<string, string> = {}) => ({
  "io.dev-agent.codex-cli.version": "0.130.0",
  "io.dev-agent.claude-cli.version": "2.1.90",
  "io.dev-agent.opencode-cli.version": "1.14.2",
  "io.dev-agent.cursor-cli.version": "2026.09.18-9a7762b",
  "io.dev-agent.codegraph.version": "1.1.1",
  ...overrides,
});

async function fixture(): Promise<Pick<SystemVersionDeps, "buildInfoPath" | "migrationsDir">> {
  const buildInfoPath = path.join(dir, "build-info.json");
  await writeFile(buildInfoPath, JSON.stringify({ sha: "a".repeat(40), builtAt: "2026-11-24T01:00:00Z" }));
  const migrationsDir = path.join(dir, "migrations");
  for (const name of ["20260101000000_init", "20261120100000_project_task_groups", "migration_lock.toml"]) {
    await mkdir(path.join(migrationsDir, name), { recursive: true });
  }
  return { buildInfoPath, migrationsDir };
}

function deps(overrides: Partial<SystemVersionDeps> = {}): SystemVersionDeps {
  return {
    config: { runnerBackend: "docker", runnerImage: "registry/runner:abc1234", runnerImages: { cursor: "registry/cursor:def" } },
    store: { appliedMigrations: async () => ({ count: 81, latest: "20261110000000_earlier" }) },
    runner: {
      imageId: async (reference) => `sha256:${reference.length}`,
      imageLabels: async (reference) => (reference === "registry/cursor:def" ? { "io.dev-agent.cursor-cli.version": "2026.10.01-x" } : labels()),
    },
    gitlab: { getVersion: async () => ({ version: "18.4.1-ee", revision: "1a2b3c" }) },
    ...overrides,
  };
}

describe("createSystemVersionReader", () => {
  it("reads every source it has: build info, migrations both sides, per-agent image labels, GitLab", async () => {
    const read = createSystemVersionReader(deps(await fixture()));
    const info = await read();
    expect(info).toMatchObject({
      server: { commit: "a".repeat(40), builtAt: "2026-11-24T01:00:00Z", node: process.version },
      backend: "docker",
      // A newer migration ships in the image than the database has applied: the page can say so.
      database: { appliedCount: 81, latestApplied: "20261110000000_earlier", latestBundled: "20261120100000_project_task_groups" },
      codegraph: "1.1.1",
      gitlab: { version: "18.4.1-ee", revision: "1a2b3c" },
    });
    expect(info.server.startedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(info.runners).toEqual([
      { agent: "codex", image: "registry/runner:abc1234", imageId: "sha256:23", cliVersion: "0.130.0" },
      { agent: "claude", image: "registry/runner:abc1234", imageId: "sha256:23", cliVersion: "2.1.90" },
      { agent: "opencode", image: "registry/runner:abc1234", imageId: "sha256:23", cliVersion: "1.14.2" },
      // Each agent reads its own image's label.
      { agent: "cursor", image: "registry/cursor:def", imageId: "sha256:19", cliVersion: "2026.10.01-x" },
    ]);
  });

  it("leaves out whatever it cannot read, rather than showing a placeholder", async () => {
    const log = vi.fn();
    const read = createSystemVersionReader(deps({
      buildInfoPath: path.join(dir, "missing.json"),
      migrationsDir: path.join(dir, "missing"),
      store: {},
      runner: { imageId: async () => undefined, imageLabels: async () => undefined },
      gitlab: { getVersion: async () => { throw new Error("GitLab request timed out after 10000ms"); } },
      log,
    }));
    const info = await read();
    expect(info.server).toEqual({ node: process.version, startedAt: expect.any(String) });
    expect(info).not.toHaveProperty("database");
    expect(info).not.toHaveProperty("codegraph");
    expect(info).not.toHaveProperty("gitlab");
    expect(info.runners[0]).toEqual({ agent: "codex", image: "registry/runner:abc1234" });
    expect(log).toHaveBeenCalledWith(expect.stringContaining("读取 GitLab 版本失败"));
  });

  it("does not inspect local images on the AX backend: its sandboxes run elsewhere", async () => {
    const imageLabels = vi.fn(async () => labels());
    const read = createSystemVersionReader(deps({
      ...(await fixture()),
      config: { runnerBackend: "ax", runnerImage: "registry/runner:abc1234" },
      runner: { imageId: vi.fn(async () => "sha256:x"), imageLabels },
    }));
    const info = await read();
    expect(info.backend).toBe("ax");
    expect(imageLabels).not.toHaveBeenCalled();
    expect(info.runners.every((runner) => !("cliVersion" in runner) && !("imageId" in runner))).toBe(true);
    expect(info).not.toHaveProperty("codegraph");
  });

  it("inspects each image once per five minutes and asks GitLab once per ten, a failure again after one", async () => {
    let now = 1_000_000;
    const imageLabels = vi.fn(async () => labels());
    const getVersion = vi.fn(async () => ({ version: "18.4.1-ee" }));
    const read = createSystemVersionReader(deps({ ...(await fixture()), now: () => now, runner: { imageLabels }, gitlab: { getVersion } }));
    await read();
    await read();
    // Two distinct images (the default and cursor's), each inspected once.
    expect(imageLabels).toHaveBeenCalledTimes(2);
    expect(getVersion).toHaveBeenCalledTimes(1);
    now += 5 * 60_000;
    await read();
    expect(imageLabels).toHaveBeenCalledTimes(4);
    expect(getVersion).toHaveBeenCalledTimes(1);
    now += 5 * 60_000;
    await read();
    expect(getVersion).toHaveBeenCalledTimes(2);

    const failing = vi.fn(async () => { throw new Error("down"); });
    const retry = createSystemVersionReader(deps({ ...(await fixture()), now: () => now, gitlab: { getVersion: failing } }));
    await retry();
    now += 30_000;
    await retry();
    expect(failing).toHaveBeenCalledTimes(1);
    now += 31_000;
    await retry();
    expect(failing).toHaveBeenCalledTimes(2);
  });
});

describe("GET /api/system/version-info", () => {
  it("answers deployment managers only, never cached", async () => {
    const app = Fastify();
    let manager = false;
    const read = vi.fn(async () => ({ server: { node: "v22", startedAt: "x" }, backend: "docker" as const, runners: [] }));
    registerSystemVersionRoutes(app, { isManager: () => manager, read });
    const refused = await app.inject({ method: "GET", url: "/api/system/version-info" });
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toMatchObject({ code: "forbidden" });
    expect(read).not.toHaveBeenCalled();

    manager = true;
    const answered = await app.inject({ method: "GET", url: "/api/system/version-info" });
    expect(answered.statusCode).toBe(200);
    expect(answered.headers["cache-control"]).toBe("no-store");
    expect(answered.json()).toMatchObject({ backend: "docker" });
    await app.close();
  });
});

describe("version sources", () => {
  it("PrismaTaskStore counts the applied, non-rolled-back migrations and names the newest", async () => {
    const $queryRawUnsafe = vi.fn(async (_query: string) => [{ count: 81, latest: "20261120100000_project_task_groups" }]);
    expect(await new PrismaTaskStore({ $queryRawUnsafe } as never).appliedMigrations()).toEqual({ count: 81, latest: "20261120100000_project_task_groups" });
    expect($queryRawUnsafe.mock.calls[0]![0]).toContain('FROM "_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL');
    expect(await new PrismaTaskStore({ $queryRawUnsafe: async () => [{ count: 0, latest: null }] } as never).appliedMigrations()).toBeUndefined();
    expect(await new PrismaTaskStore({} as never).appliedMigrations()).toBeUndefined();
  });

  it("GitLabClient asks the instance for its version", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ version: "18.4.1-ee", revision: "1a2b3c" }));
    const client = new GitLabClient({ baseUrl: "https://gitlab.example", token: "token" });
    expect(await client.getVersion()).toEqual({ version: "18.4.1-ee", revision: "1a2b3c" });
    expect(fetchSpy.mock.calls[0]![0]).toBe("https://gitlab.example/api/v4/version");
  });
});
