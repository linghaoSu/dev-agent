import { readdir, readFile } from "node:fs/promises";

import type { RunnerBackend } from "@ci-agent/runner";
import type { AgentName } from "@ci-agent/shared";

import type { AppConfig } from "./config.ts";
import { configuredAgents } from "./coding-agent-addons.ts";
import { runnerImageForAgent } from "./runner-options.ts";

/**
 * 系统设置 · 版本信息 (consolidation-plan-2026-11 exception, 内核 · 设置): what this deployment
 * is running, for troubleshooting. Every field is either read live from its source or left
 * out — never a placeholder, never a value that could be stale (`*_CLI_VERSION` is not used).
 */
export interface SystemVersionInfo {
  server: {
    /** The commit the server image was built from (docker/server.Dockerfile writes build-info.json). */
    commit?: string;
    builtAt?: string;
    node: string;
    startedAt: string;
  };
  backend: RunnerBackend;
  /** Absent when the store has no migration table to read (the in-memory test store). */
  database?: {
    appliedCount: number;
    latestApplied: string;
    /** The newest migration shipped in this server image; differs from `latestApplied` when one is pending. */
    latestBundled?: string;
  };
  runners: Array<{
    agent: AgentName;
    image: string;
    /** Docker only, and only while the image is present on this host. */
    imageId?: string;
    /** From the image's `io.dev-agent.<agent>-cli.version` label. */
    cliVersion?: string;
  }>;
  /** From the default runner image's `io.dev-agent.codegraph.version` label. */
  codegraph?: string;
  gitlab?: { version: string; revision?: string };
}

export interface AppliedMigrations {
  count: number;
  latest: string;
}

export interface SystemVersionDeps {
  config: Pick<AppConfig, "runnerBackend" | "runnerImage" | "runnerImages" | "codingAgentAddons">;
  store: { appliedMigrations?(): Promise<AppliedMigrations | undefined> };
  runner: {
    imageId?(reference: string): Promise<string | undefined>;
    imageLabels?(reference: string): Promise<Record<string, string> | undefined>;
  };
  gitlab?: { getVersion?(): Promise<{ version: string; revision?: string }> };
  log?: (message: string) => void;
  /** Overridable in tests. */
  buildInfoPath?: URL | string;
  migrationsDir?: URL | string;
  now?: () => number;
}

/** docker image inspect runs on the request path: cached, so a page refresh never shells out again. */
const IMAGE_TTL_MS = 5 * 60_000;
const GITLAB_TTL_MS = 10 * 60_000;
/** A failed GitLab lookup is retried sooner, but not on every refresh. */
const GITLAB_FAILURE_TTL_MS = 60_000;

const CLI_LABEL: Record<AgentName, string> = {
  codex: "io.dev-agent.codex-cli.version",
  claude: "io.dev-agent.claude-cli.version",
  opencode: "io.dev-agent.opencode-cli.version",
};
const CODEGRAPH_LABEL = "io.dev-agent.codegraph.version";

export function createSystemVersionReader(deps: SystemVersionDeps): () => Promise<SystemVersionInfo> {
  const now = deps.now ?? Date.now;
  const buildInfoPath = deps.buildInfoPath ?? new URL("../../../build-info.json", import.meta.url);
  const migrationsDir = deps.migrationsDir ?? new URL("../prisma/migrations/", import.meta.url);
  // Static for the life of the process: read once.
  const buildInfo = readBuildInfo(buildInfoPath);
  const bundled = latestBundledMigration(migrationsDir);
  const images = new Map<string, { at: number; value: Promise<{ id?: string; labels?: Record<string, string> }> }>();
  let gitlab: { at: number; ttl: number; value: Promise<SystemVersionInfo["gitlab"]> } | undefined;

  const image = (reference: string) => {
    const cached = images.get(reference);
    if (cached && now() - cached.at < IMAGE_TTL_MS) return cached.value;
    const value = Promise.all([
      deps.runner.imageId?.(reference).catch(() => undefined),
      deps.runner.imageLabels?.(reference).catch(() => undefined),
    ]).then(([id, labels]) => ({ ...(id ? { id } : {}), ...(labels ? { labels } : {}) }));
    images.set(reference, { at: now(), value });
    return value;
  };

  const gitlabVersion = () => {
    const getVersion = deps.gitlab?.getVersion;
    if (!getVersion) return Promise.resolve(undefined);
    if (gitlab && now() - gitlab.at < gitlab.ttl) return gitlab.value;
    const entry = { at: now(), ttl: GITLAB_TTL_MS, value: Promise.resolve<SystemVersionInfo["gitlab"]>(undefined) };
    entry.value = getVersion.call(deps.gitlab).then(
      (answer) => (answer.version ? { version: answer.version, ...(answer.revision ? { revision: answer.revision } : {}) } : undefined),
      (error: unknown) => {
        entry.ttl = GITLAB_FAILURE_TTL_MS;
        deps.log?.(`版本信息：读取 GitLab 版本失败（${error instanceof Error ? error.message : String(error)}），不显示该项`);
        return undefined;
      },
    );
    gitlab = entry;
    return entry.value;
  };

  return async () => {
    const backend = deps.config.runnerBackend ?? "docker";
    // Other backends run their sandboxes elsewhere: a local inspect would describe some other image, or none.
    const inspect = backend === "docker";
    const [info, latestBundled, applied, gitlabInfo, runners, defaultImage] = await Promise.all([
      buildInfo,
      bundled,
      deps.store.appliedMigrations?.().catch((error: unknown) => {
        deps.log?.(`版本信息：读取数据库迁移失败（${error instanceof Error ? error.message : String(error)}），不显示该项`);
        return undefined;
      }),
      gitlabVersion(),
      Promise.all(configuredAgents(deps.config).map(async (agent) => {
        const reference = runnerImageForAgent(deps.config, agent);
        const seen = inspect ? await image(reference) : {};
        const cliVersion = seen.labels?.[CLI_LABEL[agent] ?? "io.dev-agent.addon-cli.version"];
        return { agent, image: reference, ...(seen.id ? { imageId: seen.id } : {}), ...(cliVersion ? { cliVersion } : {}) };
      })),
      inspect ? image(deps.config.runnerImage) : Promise.resolve<{ labels?: Record<string, string> }>({}),
    ]);
    const codegraph = defaultImage.labels?.[CODEGRAPH_LABEL];
    return {
      server: {
        ...(info?.sha ? { commit: info.sha } : {}),
        ...(info?.builtAt ? { builtAt: info.builtAt } : {}),
        node: process.version,
        startedAt: new Date(now() - process.uptime() * 1000).toISOString(),
      },
      backend,
      ...(applied
        ? { database: { appliedCount: applied.count, latestApplied: applied.latest, ...(latestBundled ? { latestBundled } : {}) } }
        : {}),
      runners,
      ...(codegraph ? { codegraph } : {}),
      ...(gitlabInfo ? { gitlab: gitlabInfo } : {}),
    };
  };
}

async function readBuildInfo(file: URL | string): Promise<{ sha?: string; builtAt?: string } | undefined> {
  try {
    const parsed = JSON.parse(await readFile(file, "utf8")) as { sha?: unknown; builtAt?: unknown };
    return {
      ...(typeof parsed.sha === "string" && parsed.sha ? { sha: parsed.sha } : {}),
      ...(typeof parsed.builtAt === "string" && parsed.builtAt ? { builtAt: parsed.builtAt } : {}),
    };
  } catch {
    // Not a CI build (docker/server.Dockerfile writes it only when given a commit).
    return undefined;
  }
}

async function latestBundledMigration(dir: URL | string): Promise<string | undefined> {
  const names = await readdir(dir).catch(() => [] as string[]);
  return names.filter((name) => /^\d{14}_/.test(name)).sort().at(-1);
}
