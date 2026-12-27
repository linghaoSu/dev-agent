import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import {
  INTERACTIVE_LOGIN_RECONCILE_TIMEOUT_MS,
  reconcileInteractiveLoginContainers,
  reconcileOpenMergeRequestLifecycles,
  reconcileProcessTasks,
  reconcileReportRetries,
  reconcileTokenUsage,
  startProcessTaskReclaim,
  PROCESS_RECLAIM_INTERVAL_MS,
} from "../apps/server/src/reconciliation.ts";
import { applyStoredStateRetention } from "../apps/server/src/retention.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import { WorkspaceProvider } from "../apps/server/src/workspace.ts";
import { InMemoryStore, type CreateTaskInput } from "../apps/server/src/store.ts";
import type { Task } from "../packages/shared/src/index.ts";
import type { DockerAgentRunner } from "../packages/runner/src/index.ts";
import {
  ensurePersistentContainerWithClient,
  planPersistentContainerReuse,
  type PersistentContainerOptions,
} from "../packages/runner/src/docker-runner.ts";

describe("reconcileInteractiveLoginContainers", () => {
  it("reaps login containers by their purpose label", async () => {
    const removeContainersByLabel = vi.fn(async () => 2);

    await expect(reconcileInteractiveLoginContainers({ runner: { removeContainersByLabel } })).resolves.toBe(2);
    expect(removeContainersByLabel).toHaveBeenCalledWith("ci-agent.purpose", "interactive-login");
  });

  /**
   * A docker that will not answer must not keep the HTTP listener down: the
   * leftovers are reaped on the next boot instead.
   */
  it("reports a docker failure and lets startup continue", async () => {
    const onError = vi.fn();
    const removeContainersByLabel = vi.fn(async () => {
      throw new Error("Cannot connect to the Docker daemon");
    });

    await expect(reconcileInteractiveLoginContainers({ runner: { removeContainersByLabel }, onError }))
      .resolves.toBe(0);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  /**
   * R2-2. This step runs on every boot whether or not anyone uses interactive
   * login, and `dockerCommand` settles only when the child errors or exits —
   * an unresponsive daemon leaves the promise pending forever. Reconcile is
   * awaited serially before `listen`, so a hang here means the port never
   * opens, `/healthz` never answers and the deploy stalls. try/catch cannot
   * catch a hang; only the race can.
   */
  it("gives up on a docker that never answers instead of blocking the listener", async () => {
    vi.useFakeTimers();
    try {
      const onError = vi.fn();
      const removeContainersByLabel = vi.fn(() => new Promise<number>(() => {}));
      const settled = reconcileInteractiveLoginContainers({
        runner: { removeContainersByLabel },
        onError,
      });

      await vi.advanceTimersByTimeAsync(INTERACTIVE_LOGIN_RECONCILE_TIMEOUT_MS + 100);

      await expect(settled).resolves.toBe(0);
      expect(onError).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("startup lifecycle reconciliation", () => {
  it("backfills token usage before startup continues", async () => {
    const backfillTokenUsage = vi.fn(async () => 3);

    await expect(reconcileTokenUsage({ backfillTokenUsage })).resolves.toBe(3);
    expect(backfillTokenUsage).toHaveBeenCalledTimes(1);
  });

  async function openLifecycles(entries: [string, string][]) {
    const store = new InMemoryStore();
    for (const [index, [containerId, workspacePath]] of entries.entries()) {
      await store.upsertMergeRequestLifecycle({
        projectId: 123, mergeRequestIid: 40 + index, containerId, workspacePath, headSha: "sha", status: "OPEN",
      });
    }
    return store;
  }

  it("limits independent restores to three and emits aggregate timings", async () => {
    const store = await openLifecycles(["a", "b", "c", "d", "e"].map(id => [id, "/fixture/" + id]));
    const logger = { info: vi.fn(), warn: vi.fn() };
    let active = 0;
    let peak = 0;
    const ensurePersistentContainer = vi.fn(async () => {
      peak = Math.max(peak, ++active);
      await Promise.resolve();
      active--;
      return "fixture";
    });
    await reconcileOpenMergeRequestLifecycles({
      store, config: createConfig(), logger, runner: { containerLaunch: async () => undefined, ensurePersistentContainer },
    });
    expect(peak).toBe(3);
    expect(ensurePersistentContainer).toHaveBeenCalledTimes(5);
    expect(logger.info).toHaveBeenCalledWith(expect.stringMatching(
      /^retained startup rows=5 elapsedMs=\d+ scanMs=\d+ labelsMs=\d+ identityMs=\d+ containerMs=\d+$/,
    ));
  });

  it("finishes a shared checkout or container before inspecting it again", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "reconcile-shared-"));
    try {
      const first = join(scratch, "first");
      const alias = join(scratch, "alias");
      const other = join(scratch, "other");
      for (const dir of [first, other]) await mkdir(join(dir, ".git"), { recursive: true });
      await symlink(first, alias, "dir");
      const store = await openLifecycles([["a", first], ["b", alias], ["b", other]]);
      const events: string[] = [];
      await reconcileOpenMergeRequestLifecycles({
        store, config: createConfig(), workspaceProvider: { configureLocalGitIdentity: async () => undefined },
        runner: {
          containerLaunch: async id => { events.push("inspect " + id); return undefined; },
          ensurePersistentContainer: async ({ containerName }) => { events.push("ready " + containerName); return containerName; },
        },
      });
      expect(events).toEqual(["inspect a", "ready a", "inspect b", "ready b", "inspect b", "ready b"]);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it("waits for siblings on a fatal error and never inspects the next batch", async () => {
    const store = await openLifecycles(["a", "b", "c", "d"].map(id => [id, "/fixture/" + id]));
    const inspected: string[] = [];
    const finished: string[] = [];
    await expect(reconcileOpenMergeRequestLifecycles({
      store, config: createConfig(),
      runner: {
        containerLaunch: async id => { inspected.push(id); return undefined; },
        ensurePersistentContainer: async ({ containerName }) => {
          if (containerName === "a") throw new Error("startup failed");
          await new Promise<void>(done => setImmediate(done));
          finished.push(containerName);
          return containerName;
        },
      },
    })).rejects.toThrow("startup failed");
    expect(inspected).toEqual(["a", "b", "c"]);
    expect(finished).toEqual(["b", "c"]);
  });

  it("skips an absent saved checkout without blocking the other retained workspaces", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "reconcile-workspace-"));
    try {
      const absent = join(scratch, "absent");
      const empty = join(scratch, "empty");
      await mkdir(empty);
      const config = createConfig();
      execFileSync("git", ["init", "--quiet", scratch]);
      const store = new InMemoryStore();
      await store.createCredential({id: "stale-credential", agent: "codex", method: "apikey", label: "fixture",
        ownerGitlabUserId: 1, ownerUsername: "owner"});
      const audit = vi.spyOn(store, "createAuditEvent");
      for (const [iid, workspacePath] of [[45, absent], [46, scratch], [47, empty]] as const) {
        await store.upsertMergeRequestLifecycle({
          projectId: 123, mergeRequestIid: iid, containerId: `fixture-${iid}`,
          workspacePath, headSha: "sha-1", status: "OPEN",
        });
      }
      const ensurePersistentContainer = vi.fn(async () => "fixture");
      const runner = {
        containerLaunch: vi.fn(async (id: string) => id === "fixture-46" ? undefined : {
          image: "runner:latest", running: false, labels: { "ci-agent.credential-id": "stale-credential" },
        }),
        ensurePersistentContainer,
      };
      const logger = { info: vi.fn(), warn: vi.fn() };
      await reconcileOpenMergeRequestLifecycles({
        store, runner, config, logger, workspaceProvider: new WorkspaceProvider(config),
      });
      expect(logger.warn).toHaveBeenCalledWith({ projectId: 123, mergeRequestIid: 45 },
        "Skipping retained container startup because its saved checkout is absent");
      expect(logger.warn).toHaveBeenCalledWith({ projectId: 123, mergeRequestIid: 47 },
        "Skipping retained container startup because its saved checkout is absent");
      expect(audit).not.toHaveBeenCalled();
      expect(ensurePersistentContainer).toHaveBeenCalledTimes(1);
      expect(ensurePersistentContainer).toHaveBeenCalledWith(expect.objectContaining({ workspaceHostPath: scratch }));
      expect((await store.listOpenMergeRequestLifecycles()).map(row => row.workspacePath)).toContain(absent);

      const missingExecutable = Object.assign(new Error("spawn git ENOENT"), { code: "ENOENT" });
      const configureLocalGitIdentity = vi.fn(async (path: string) => {
        if (path === scratch) throw missingExecutable;
      });
      await expect(reconcileOpenMergeRequestLifecycles({
        store, runner, config, workspaceProvider: { configureLocalGitIdentity },
      })).rejects.toBe(missingExecutable);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it("defers verification of an existing Codex gateway history mount to the next task", async () => {
    const store = new InMemoryStore();
    await store.createCredential({ id: "cred", agent: "codex", method: "apikey", label: "fixture", ownerGitlabUserId: 1, ownerUsername: "owner" });
    await store.upsertMergeRequestLifecycle({
      projectId: 123, mergeRequestIid: 45, containerId: "ci-agent-mr-123-45",
      workspacePath: "/tmp/ci-agent/123-mr-45", headSha: "sha-1", status: "OPEN",
    });
    const containerLaunch = vi.fn(async () => ({ image: "runner:latest", running: true, labels: {
      "ci-agent.credential-id": "cred", "ci-agent.codex-gateway-history": "true",
    } }));
    const ensurePersistentContainer = vi.fn<DockerAgentRunner["ensurePersistentContainer"]>(async () => "ci-agent-mr-123-45");
    const runner = { containerLaunch, ensurePersistentContainer } as unknown as DockerAgentRunner;
    await reconcileOpenMergeRequestLifecycles({ store, runner, config: { ...createConfig(), codexHome: "/run/fixture-codex" } });
    expect(ensurePersistentContainer).toHaveBeenCalledWith(expect.objectContaining({
      labels: expect.objectContaining({ "ci-agent.codex-gateway-history": "true" }),
      ignoredMountDestinations: expect.arrayContaining(["/run/fixture-codex/sessions"]),
    }));
  });

  it("continues to reject retired design source mounts on retained containers", async () => {
    const store = new InMemoryStore();
    await store.upsertMergeRequestLifecycle({
      projectId: 123,
      mergeRequestIid: 45,
      containerId: "ci-agent-mr-123-45",
      workspacePath: "/tmp/ci-agent/123-mr-45",
      headSha: "sha-1",
      status: "OPEN",
    });
    const runner = {
      // enforce 下对账先读标签；读不到会按设计 fail closed 跳过，这里给一个无凭证标签的可读结果。
      containerLaunch: vi.fn(async () => ({ image: "runner:latest", running: true })),
      ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-45"),
    } as unknown as DockerAgentRunner;

    await reconcileOpenMergeRequestLifecycles({ store, runner, config: createConfig() });

    const options = (runner.ensurePersistentContainer as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(options.volumeMounts.some((mount: { destination: string }) =>
      mount.destination.startsWith("/run/ci-agent/artifact"))).toBe(false);
    // Still managed, so a container that carries them is recreated rather than
    // silently keeping design-source access alive.
    expect(options.managedMountDestinations).toEqual(expect.arrayContaining([
      "/run/ci-agent/artifact-caps",
      "/run/ci-agent/artifact-blobs",
    ]));
  });

  it("makes no claim on the credential axis under enforce", async () => {
    // lifecycle 行没有 agent 列，reconciliation 只有 config.defaultAgent。按它构造
    // 出的凭证期望必然是三目录全挂，而 worker 在 enforce 下建出的容器只挂那一条——
    // 拿全挂去比对会判 mismatch 并重建，重建用的又是对账自己的全挂期望，结果是每次
    // 重启都把在途 MR 的容器换成挂着三份全局凭证材料的形态。整条轴排除掉。
    const store = new InMemoryStore();
    await store.createCredential({
      id: "cred-1",
      agent: "claude",
      method: "oauth",
      label: "seed",
      ownerGitlabUserId: 1,
      ownerUsername: "carol",
      storageDir: "cred-1",
    });
    await store.upsertMergeRequestLifecycle({
      projectId: 123,
      mergeRequestIid: 45,
      containerId: "ci-agent-mr-123-45",
      workspacePath: "/tmp/ci-agent/123-mr-45",
      headSha: "sha-1",
      status: "OPEN",
      credentialId: "cred-1",
    });
    const runner = {
      ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-45"),
      // enforce 下对账先读标签；带凭证标签的容器才会走「不作主张」的重建路径。
      containerLaunch: vi.fn(async () => ({
        image: "runner:latest",
        running: true,
        labels: { "ci-agent.credential-id": "cred-1" },
      })),
    } as unknown as DockerAgentRunner;
    const enforce: AppConfig = {
      ...createConfig(),
      // 容器真实 agent（claude）与 defaultAgent（codex）不同的常见部署形态。
      defaultAgent: "codex",
      credentialsRootHost: "/host/credentials",
      codexHomeHost: "/host/codex-home",
      claudeConfigHost: "/host/claude-home",
      opencodeConfigHost: "/host/opencode-home",
    };

    await reconcileOpenMergeRequestLifecycles({ store, runner, config: enforce });

    const options = (runner.ensurePersistentContainer as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    // 零条凭证挂载、零个凭证目录变量：万一容器真的不存在而由对账新建，它也不会带上
    // 任何全局凭证材料。
    for (const destination of ["/run/secrets/codex-home", "/run/secrets/claude", "/run/secrets/opencode"]) {
      expect(options.volumeMounts).not.toContainEqual(expect.objectContaining({ destination }));
    }
    expect(options.volumeMounts).not.toContainEqual(
      expect.objectContaining({ source: "/host/credentials/cred-1" }),
    );
    expect(options.env.CODEX_HOME).toBeUndefined();
    expect(options.env.CLAUDE_CONFIG_DIR).toBeUndefined();
    expect(options.env.OPENCODE_CONFIG_DIR).toBeUndefined();
    // 排除集合覆盖三个容器内目录 + codex 的宿主路径别名。
    expect(options.ignoredMountDestinations).toEqual(expect.arrayContaining([
      "/run/secrets/codex-home",
      "/run/secrets/claude",
      "/run/secrets/opencode",
      "/host/codex-home",
    ]));
  });

  it("leaves a worker-narrowed enforce container reusable across a restart", async () => {
    const store = new InMemoryStore();
    await store.createCredential({
      id: "cred-1",
      agent: "claude",
      method: "oauth",
      label: "seed",
      ownerGitlabUserId: 1,
      ownerUsername: "carol",
      storageDir: "cred-1",
    });
    await store.upsertMergeRequestLifecycle({
      projectId: 123,
      mergeRequestIid: 45,
      containerId: "ci-agent-mr-123-45",
      workspacePath: "/tmp/ci-agent/123-mr-45",
      headSha: "sha-1",
      status: "OPEN",
      credentialId: "cred-1",
    });
    const runner = {
      ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-45"),
      containerLaunch: vi.fn(async () => ({
        image: "runner:latest",
        running: true,
        labels: { "ci-agent.credential-id": "cred-1" },
      })),
    } as unknown as DockerAgentRunner;
    const enforce: AppConfig = {
      ...createConfig(),
      defaultAgent: "codex",
      credentialsRootHost: "/host/credentials",
      codexHomeHost: "/host/codex-home",
      claudeConfigHost: "/host/claude-home",
      opencodeConfigHost: "/host/opencode-home",
    };

    await reconcileOpenMergeRequestLifecycles({ store, runner, config: enforce });

    const expected = (runner.ensurePersistentContainer as ReturnType<typeof vi.fn>).mock.calls[0]![0] as {
      volumeMounts: Array<{ source: string; destination: string; readOnly?: boolean }>;
      workspaceHostPath: string;
      workspaceContainerPath: string;
      agent: string;
      labels: Record<string, string>;
      env: Record<string, string>;
    };
    // 容器由 worker 以收窄期望建出：claude、只挂那一条凭证目录、带 credential-id 标签。
    const inspected = {
      state: "running",
      image: "runner:latest",
      labels: { ...expected.labels, "ci-agent.credential-id": "cred-1" },
      networks: ["fe-agent_default"],
      env: {
        ...expected.env,
        CI_AGENT_RUNNER_AGENT: expected.agent,
        CLAUDE_CONFIG_DIR: "/run/secrets/claude",
      },
      mounts: [
        { source: expected.workspaceHostPath, destination: expected.workspaceContainerPath },
        ...expected.volumeMounts,
        { source: "/host/credentials/cred-1", destination: "/run/secrets/claude", readOnly: false },
      ],
    };
    expect(planPersistentContainerReuse(
      inspected as never,
      expected as never,
      { containerMismatchPolicy: "recreate" },
    )).toEqual({ action: "reuse" });
    expect(expected.env).toMatchObject({ GITLAB_TOKEN: "", GITLAB_FE_PR_TOKEN: "" });
    for (const alias of ["GITLAB_TOKEN", "GITLAB_FE_PR_TOKEN"]) {
      expect(planPersistentContainerReuse(
        { ...inspected, env: { ...inspected.env, [alias]: "legacy-bot" } } as never,
        expected as never,
        { containerMismatchPolicy: "recreate" },
      )).toMatchObject({ action: "recreate" });
    }

    // An unrelated mount mismatch recreates this same-image container during
    // startup. The comparison labels must not be copied to the replacement.
    const dockerClient = {
      inspectContainer: vi.fn(async () => ({ ...inspected, mounts: [] })),
      startContainer: vi.fn(async () => undefined),
      createContainer: vi.fn(async () => undefined),
      removeContainer: vi.fn(async () => undefined),
    };
    await ensurePersistentContainerWithClient(
      dockerClient,
      expected as never,
      { containerMismatchPolicy: "recreate" },
    );
    expect(dockerClient.removeContainer).toHaveBeenCalledWith("ci-agent-mr-123-45");
    expect(dockerClient.createContainer).toHaveBeenCalledWith(expect.objectContaining({
      workspaceHostPath: expected.workspaceHostPath,
      labels: expect.objectContaining({ "ci-agent.kind": "mr" }),
    }));
    const creation = (dockerClient.createContainer as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(creation.labels).not.toHaveProperty("ci-agent.credential-id");
    expect(creation.volumeMounts).not.toContainEqual(expect.objectContaining({
      source: "/host/credentials/cred-1",
    }));
  });

  /**
   * 部署提速：runner 镜像 tag 是提交 SHA，每次部署所有 retained 容器都镜像过期。
   * 启动期不再 rm+create（慢盘上单个 docker rm 26–170s，且在 listen 之前串行），
   * 原样保留并记数，交给各自 MR 的下一个任务重建。真实 reuse 规划跑在假 client 上。
   */
  it("leaves stale-image retained containers untouched at startup and logs how many were deferred", async () => {
    const store = new InMemoryStore();
    for (const iid of [45, 46]) {
      await store.upsertMergeRequestLifecycle({
        projectId: 123,
        mergeRequestIid: iid,
        containerId: `ci-agent-mr-123-${iid}`,
        workspacePath: `/tmp/ci-agent/123-mr-${iid}`,
        headSha: "sha-1",
        status: "OPEN",
      });
    }
    const dockerClient = {
      inspectContainer: vi.fn(async (name: string) => ({
        image: "runner:previous-deploy",
        state: name.endsWith("45") ? "running" : "exited",
        mounts: [],
        labels: {},
      })),
      startContainer: vi.fn(async () => undefined),
      createContainer: vi.fn(async () => undefined),
      removeContainer: vi.fn(async () => undefined),
    };
    const runner = {
      // enforce 下对账先读标签；读不到会按设计 fail closed 跳过，这里给一个无凭证标签的可读结果。
      containerLaunch: vi.fn(async () => ({ image: "runner:latest", running: true })),
      ensurePersistentContainer: vi.fn(async (options: PersistentContainerOptions) =>
        ensurePersistentContainerWithClient(dockerClient, options, { containerMismatchPolicy: "recreate" })),
    } as unknown as DockerAgentRunner;
    const logger = { info: vi.fn(), warn: vi.fn() };

    await reconcileOpenMergeRequestLifecycles({ store, runner, config: createConfig(), logger });

    expect(runner.ensurePersistentContainer).toHaveBeenCalledTimes(2);
    expect(runner.ensurePersistentContainer).toHaveBeenCalledWith(expect.objectContaining({ staleImagePolicy: "defer" }));
    expect(dockerClient.removeContainer).not.toHaveBeenCalled();
    expect(dockerClient.createContainer).not.toHaveBeenCalled();
    expect(dockerClient.startContainer).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("启动期跳过 2 个镜像过期的 retained 容器"));
  });

  it("still starts a stopped retained container whose image is current", async () => {
    const store = new InMemoryStore();
    await store.upsertMergeRequestLifecycle({
      projectId: 123,
      mergeRequestIid: 45,
      containerId: "ci-agent-mr-123-45",
      workspacePath: "/tmp/ci-agent/123-mr-45",
      headSha: "sha-1",
      status: "OPEN",
    });
    const captured: PersistentContainerOptions[] = [];
    const dockerClient = {
      inspectContainer: vi.fn(async () => ({
        image: "runner:latest",
        state: "exited",
        mounts: [
          { source: "/tmp/ci-agent/123-mr-45", destination: "/work-123-mr-45" },
          ...(captured[0]?.volumeMounts ?? []),
        ],
        labels: captured[0]?.labels ?? {},
        env: Object.fromEntries([
          ...Object.entries(captured[0]?.env ?? {}),
          ["CI_AGENT_RUNNER_AGENT", "codex"],
        ]),
        networks: ["fe-agent_default"],
      })),
      startContainer: vi.fn(async () => undefined),
      createContainer: vi.fn(async () => undefined),
      removeContainer: vi.fn(async () => undefined),
    };
    const runner = {
      // enforce 下对账先读标签；读不到会按设计 fail closed 跳过，这里给一个无凭证标签的可读结果。
      containerLaunch: vi.fn(async () => ({ image: "runner:latest", running: true })),
      ensurePersistentContainer: vi.fn(async (options: PersistentContainerOptions) => {
        captured.push(options);
        return ensurePersistentContainerWithClient(dockerClient, options, { containerMismatchPolicy: "recreate" });
      }),
    } as unknown as DockerAgentRunner;
    const logger = { info: vi.fn(), warn: vi.fn() };

    await reconcileOpenMergeRequestLifecycles({ store, runner, config: createConfig(), logger });

    expect(dockerClient.startContainer).toHaveBeenCalledWith("ci-agent-mr-123-45");
    expect(dockerClient.removeContainer).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith("启动期跳过 0 个镜像过期的 retained 容器");
  });

  it("restarts valid open MR lifecycle containers on startup", async () => {
    const store = new InMemoryStore();
    await store.upsertMergeRequestLifecycle({
      projectId: 123,
      mergeRequestIid: 45,
      containerId: "ci-agent-mr-123-45",
      workspacePath: "/tmp/ci-agent/123-mr-45",
      headSha: "sha-1",
      status: "OPEN",
    });
    const runner = {
      // enforce 下对账先读标签；读不到会按设计 fail closed 跳过，这里给一个无凭证标签的可读结果。
      containerLaunch: vi.fn(async () => ({ image: "runner:latest", running: true })),
      ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-45"),
    } as unknown as DockerAgentRunner;

    await reconcileOpenMergeRequestLifecycles({ store, runner, config: createConfig() });

    expect(runner.ensurePersistentContainer).toHaveBeenCalledWith(
      expect.objectContaining({
        containerName: "ci-agent-mr-123-45",
        workspaceHostPath: "/tmp/ci-agent/123-mr-45",
        workspaceContainerPath: "/work-123-mr-45",
        runnerImage: "runner:latest",
        dockerNetwork: "fe-agent_default",
        labels: {
          "ci-agent.kind": "mr",
          "ci-agent.project-id": "123",
          "ci-agent.merge-request-iid": "45",
          "ci-agent.lifecycle-key": "123:45",
          "ci-agent.lifecycle-generation": "1",
          "ci-agent.workspace-path": "/tmp/ci-agent/123-mr-45",
          "ci-agent.runner-image": "runner:latest",
        },
      }),
    );
    expect((await store.getMergeRequestLifecycle(123, 45))?.status).toBe("OPEN");
  });

  it("recreates lifecycle containers from the default agent's image override", async () => {
    const store = new InMemoryStore();
    await store.upsertMergeRequestLifecycle({
      projectId: 123,
      mergeRequestIid: 45,
      containerId: "ci-agent-mr-123-45",
      workspacePath: "/tmp/ci-agent/123-mr-45",
      status: "OPEN",
    });
    const runner = {
      // enforce 下对账先读标签；读不到会按设计 fail closed 跳过，这里给一个无凭证标签的可读结果。
      containerLaunch: vi.fn(async () => ({ image: "runner:latest", running: true })),
      ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-45"),
    } as unknown as DockerAgentRunner;

    await reconcileOpenMergeRequestLifecycles({
      store,
      runner,
      config: { ...createConfig(), defaultAgent: "claude", runnerImages: { claude: "ci/claude-runner:2" } },
    });

    // The image is both the launch target and the label the mismatch check
    // compares against, so the two must agree or every restart would recreate.
    expect(runner.ensurePersistentContainer).toHaveBeenCalledWith(
      expect.objectContaining({
        agent: "claude",
        runnerImage: "ci/claude-runner:2",
        labels: expect.objectContaining({ "ci-agent.runner-image": "ci/claude-runner:2" }),
      }),
    );
  });

  /**
   * a previous review review (round 6): startup reconciliation runs before the queue and
   * HTTP listener with no fresh probe, so it must pass the legacy-skill-pack dir as a
   * managed destination — a retained container still carrying the mount from
   * a pre-restart available probe is then recreated instead of `docker start`
   * blocking on a wedged bind and stalling the whole service startup.
   */
  it("passes the skill store as a managed mount destination on startup", async () => {
    const store = new InMemoryStore();
    await store.upsertMergeRequestLifecycle({
      projectId: 123,
      mergeRequestIid: 45,
      containerId: "ci-agent-mr-123-45",
      workspacePath: "/tmp/ci-agent/123-mr-45",
      headSha: "sha-1",
      status: "OPEN",
    });
    const runner = {
      // enforce 下对账先读标签；读不到会按设计 fail closed 跳过，这里给一个无凭证标签的可读结果。
      containerLaunch: vi.fn(async () => ({ image: "runner:latest", running: true })),
      ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-45"),
    } as unknown as DockerAgentRunner;

    await reconcileOpenMergeRequestLifecycles({
      store,
      runner,
      config: { ...createConfig(), skillStoreRoot: "/opt/fe-agent/skill-store" },
    });

    expect(runner.ensurePersistentContainer).toHaveBeenCalledWith(
      // The retired design source destinations remain managed so existing mounts
      // forces a recreate rather than leaving design access on an old container.
      expect.objectContaining({
        managedMountDestinations: [
          "/run/ci-agent/skill-store",
          "/run/ci-agent/artifact-caps",
          "/run/ci-agent/artifact-blobs",
        ],
      }),
    );
    // The skill store is a constant read-only mount: a binding change never
    // alters a retained container's mount set.
    const call = (runner.ensurePersistentContainer as ReturnType<typeof vi.fn>).mock.calls[0]![0] as {
      volumeMounts?: Array<{ source: string; destination: string; readOnly?: boolean }>;
    };
    expect(call.volumeMounts ?? []).toContainEqual({
      source: "/opt/fe-agent/skill-store",
      destination: "/run/ci-agent/skill-store",
    });
  });

  it("configures retained workspace git identity before restarting lifecycle containers", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "reconcile-workspace-order-"));
    try {
      await mkdir(join(scratch, ".git"));
      const store = new InMemoryStore();
      await store.upsertMergeRequestLifecycle({
        projectId: 123,
        mergeRequestIid: 45,
        containerId: "ci-agent-mr-123-45",
        workspacePath: scratch,
        headSha: "sha-1",
        status: "OPEN",
      });
      const runner = {
        // enforce 下对账先读标签；读不到会按设计 fail closed 跳过，这里给一个无凭证标签的可读结果。
        containerLaunch: vi.fn(async () => ({ image: "runner:latest", running: true })),
        ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-45"),
      } as unknown as DockerAgentRunner;
      const workspaceProvider = {
        configureLocalGitIdentity: vi.fn(async (_workspacePath: string) => undefined),
      };

      await reconcileOpenMergeRequestLifecycles({
        store,
        runner,
        config: createConfig(),
        workspaceProvider,
      });

      expect(workspaceProvider.configureLocalGitIdentity).toHaveBeenCalledWith(scratch);
      expect(workspaceProvider.configureLocalGitIdentity.mock.invocationCallOrder[0]).toBeLessThan(
        (runner.ensurePersistentContainer as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0],
      );
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it("skips unprepared open lifecycles while re-enqueueing their process task", async () => {
    const store = new InMemoryStore();
    const reservation = await store.reserveMergeRequestReviewTask(createReviewInput("sha-pending", {
      containerId: undefined,
      workspacePath: undefined,
    }));
    const runner = {
      ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-45"),
    } as unknown as DockerAgentRunner;
    const queue = {
      enqueue: vi.fn(async (_taskId: string, _options?: { delayMs?: number }) => undefined),
    };

    await reconcileOpenMergeRequestLifecycles({ store, runner, config: createConfig() });
    await reconcileProcessTasks({ store, queue, now: new Date(100_000) });

    expect(runner.ensurePersistentContainer).not.toHaveBeenCalled();
    expect(queue.enqueue).toHaveBeenCalledWith(reservation.enqueueTaskId, { delayMs: 0, recoverPending: true });
  });

  it("re-enqueues persisted report retries on startup", async () => {
    const store = new InMemoryStore();
    const due = await store.createTask(createReviewInput("sha-due"));
    const future = await store.createTask(createReviewInput("sha-future"));
    const reported = await store.createTask(createReviewInput("sha-reported"));
    const exhausted = await store.createTask(createReviewInput("sha-exhausted"));
    const cancelled = await store.createTask(createReviewInput("sha-cancelled"));
    const cancelledWithNote = await store.createTask(createReviewInput("sha-cancelled-note"));
    const unmarkedCancelledNote = await store.createTask(createReviewInput("sha-unmarked-cancelled-note"));
    const unmarkedSupersededCreating = await store.createTask(createReviewInput("sha-unmarked-superseded-creating"));
    const pending = await store.createTask(createReviewInput("sha-pending"));
    const sending = await store.createTask(createReviewInput("sha-sending"));
    await store.updateTask(due.id, {
      status: "COMPLETED",
      reportStatus: "RETRY_SCHEDULED",
      reportAttempts: 0,
      nextReportAt: new Date(90_000).toISOString(),
    });
    await store.updateTask(future.id, {
      status: "FAILED",
      reportStatus: "RETRY_SCHEDULED",
      reportAttempts: 1,
      nextReportAt: new Date(120_000).toISOString(),
    });
    await store.updateTask(reported.id, {
      status: "COMPLETED",
      reportStatus: "REPORTED",
      reportAttempts: 1,
    });
    await store.updateTask(exhausted.id, {
      status: "FAILED",
      reportStatus: "RETRY_SCHEDULED",
      reportAttempts: 3,
      nextReportAt: new Date(90_000).toISOString(),
    });
    await store.updateTask(cancelled.id, {
      status: "CANCELLED",
      reportStatus: "RETRY_SCHEDULED",
      reportAttempts: 0,
      nextReportAt: new Date(90_000).toISOString(),
    });
    await store.updateTask(cancelledWithNote.id, {
      status: "CANCELLED",
      reportStatus: "PENDING",
      reportAttempts: 0,
      lastReportError: "terminal status note update pending: Task cancelled",
      statusNoteId: "status-note-1",
      statusNoteState: "CREATED",
    });
    await store.updateTask(unmarkedCancelledNote.id, {
      status: "CANCELLED",
      completedAt: new Date(0).toISOString(),
      errorMessage: "Task cancelled after queued note was created",
      statusNoteId: "status-note-2",
      statusNoteState: "CREATED",
    });
    await store.updateTask(unmarkedSupersededCreating.id, {
      status: "SUPERSEDED",
      completedAt: new Date(0).toISOString(),
      errorMessage: "Task superseded while queued note was still creating",
      statusNoteState: "CREATING",
    });
    await store.updateTask(pending.id, {
      status: "COMPLETED",
      reportStatus: "PENDING",
      reportAttempts: 0,
    });
    await store.updateTask(sending.id, {
      status: "COMPLETED",
      reportStatus: "SENDING",
      reportAttempts: 0,
      nextReportAt: new Date(95_000).toISOString(),
      lastReportError: "report send in progress",
    });
    const queue = {
      enqueueReportRetry: vi.fn(async (_taskId: string, _delayMs: number) => undefined),
    };

    await reconcileReportRetries({ store, queue, now: new Date(100_000) });

    expect(queue.enqueueReportRetry).toHaveBeenCalledTimes(7);
    expect(queue.enqueueReportRetry).toHaveBeenCalledWith(due.id, 0);
    expect(queue.enqueueReportRetry).toHaveBeenCalledWith(future.id, 20_000);
    expect(queue.enqueueReportRetry).toHaveBeenCalledWith(cancelledWithNote.id, 0);
    expect(queue.enqueueReportRetry).toHaveBeenCalledWith(unmarkedCancelledNote.id, 0);
    expect(queue.enqueueReportRetry).toHaveBeenCalledWith(unmarkedSupersededCreating.id, 0);
    expect(queue.enqueueReportRetry).toHaveBeenCalledWith(pending.id, 0);
    expect(queue.enqueueReportRetry).toHaveBeenCalledWith(sending.id, 0);
    expect(queue.enqueueReportRetry).not.toHaveBeenCalledWith(reported.id, expect.any(Number));
    expect(queue.enqueueReportRetry).not.toHaveBeenCalledWith(exhausted.id, expect.any(Number));
    expect(queue.enqueueReportRetry).not.toHaveBeenCalledWith(cancelled.id, expect.any(Number));
    const cancelledAfterReconcile = await store.getTask(cancelled.id);
    expect(cancelledAfterReconcile?.reportStatus).toBe("FAILED_FINAL");
    expect(cancelledAfterReconcile?.nextReportAt).toBeUndefined();
    expect(cancelledAfterReconcile?.lastReportError).toContain("non-reportable task status CANCELLED");
    await expect(store.getTask(unmarkedCancelledNote.id)).resolves.toMatchObject({
      reportStatus: "PENDING",
      reportAttempts: 0,
      lastReportError: "terminal status note update pending: Task cancelled after queued note was created",
    });
    await expect(store.getTask(unmarkedSupersededCreating.id)).resolves.toMatchObject({
      reportStatus: "PENDING",
      reportAttempts: 0,
      lastReportError: "terminal status note update pending: Task superseded while queued note was still creating",
    });
  });

  it("uses the recoverable report listing instead of scanning every task on startup", async () => {
    const task: Task = {
      id: "task-recoverable-report",
      trigger: "MR_UPDATED_REVIEW",
      status: "COMPLETED",
      project: { id: 123, pathWithNamespace: "group/project" },
      mergeRequest: createMergeRequest(45),
      agent: "codex",
      dedupeKey: "dedupe",
      payload: {},
      reportStatus: "PENDING",
      reportAttempts: 0,
      createdAt: new Date(0).toISOString(),
    };
    const store = {
      listRecoverableReportTasks: vi.fn(async () => [task]),
      updateTask: vi.fn(async () => task),
    };
    const queue = {
      enqueueReportRetry: vi.fn(async (_taskId: string, _delayMs: number) => undefined),
    };

    await reconcileReportRetries({ store, queue, now: new Date(100_000) });

    expect(store.listRecoverableReportTasks).toHaveBeenCalledOnce();
    expect(queue.enqueueReportRetry).toHaveBeenCalledWith(task.id, 0);
  });

  it("re-enqueues pending task-row outbox markers and expired process claims on startup", async () => {
    const store = new InMemoryStore();
    const pending = await store.createTask(createReviewInput("process-pending"));
    const freshRunning = await store.createTask(createReviewInput("process-fresh"));
    const expiredRunning = await store.createTask(createReviewInput("process-expired"));
    const legacyRunning = await store.createTask(createReviewInput("process-legacy-running"));
    await store.claimProcessTask({
      taskId: freshRunning.id,
      runOwner: "worker-fresh",
      claimUntil: new Date(220_000).toISOString(),
      workerPhase: "EXECUTING",
      now: new Date(100_000).toISOString(),
    });
    await store.claimProcessTask({
      taskId: expiredRunning.id,
      runOwner: "worker-expired",
      claimUntil: new Date(90_000).toISOString(),
      workerPhase: "EXECUTING",
      now: new Date(40_000).toISOString(),
    });
    await store.updateTask(legacyRunning.id, {
      status: "RUNNING",
      startedAt: new Date(30_000).toISOString(),
    });
    const queue = {
      enqueue: vi.fn(async (_taskId: string, _options?: { delayMs?: number }) => undefined),
    };

    await reconcileProcessTasks({ store, queue, now: new Date(100_000) });

    expect(queue.enqueue).toHaveBeenCalledTimes(3);
    expect(queue.enqueue).toHaveBeenNthCalledWith(1, expiredRunning.id, { delayMs: 0 });
    expect(queue.enqueue).toHaveBeenNthCalledWith(2, legacyRunning.id, { delayMs: 0 });
    expect(queue.enqueue).toHaveBeenNthCalledWith(3, pending.id, { delayMs: 0, recoverPending: true });
  });

  it("re-enqueues future processAfter tasks with the remaining delay on startup", async () => {
    const store = new InMemoryStore();
    const due = await store.createTask(createReviewInput("process-due"));
    const future = await store.createTask({
      ...createReviewInput("process-future"),
      processAfter: new Date(130_000).toISOString(),
    });
    const queue = {
      enqueue: vi.fn(async (_taskId: string, _options?: { delayMs?: number }) => undefined),
    };

    await reconcileProcessTasks({ store, queue, now: new Date(100_000) });

    expect(queue.enqueue).toHaveBeenCalledWith(due.id, { delayMs: 0, recoverPending: true });
    expect(queue.enqueue).toHaveBeenCalledWith(future.id, { delayMs: 30_000 });
  });

  it("applies stored-state retention without deleting active work", async () => {
    const store = new InMemoryStore();
    const oldCompleted = await store.createTask(createReviewInput("old-completed"));
    const oldPendingReport = await store.createTask(createReviewInput("old-pending-report"));
    const oldSendingReport = await store.createTask(createReviewInput("old-sending-report"));
    const oldRetry = await store.createTask(createReviewInput("old-retry"));
    const active = await store.createTask(createReviewInput("active-running", { mergeRequest: createMergeRequest(46) }));
    const recentCompleted = await store.createTask(createReviewInput("recent-completed", { mergeRequest: createMergeRequest(47) }));
    await store.updateTask(oldCompleted.id, {
      status: "COMPLETED",
      completedAt: new Date("2026-04-01T00:00:00.000Z").toISOString(),
      reportStatus: "REPORTED",
    });
    await store.updateTask(oldPendingReport.id, {
      status: "COMPLETED",
      completedAt: new Date("2026-04-01T00:00:00.000Z").toISOString(),
      reportStatus: "PENDING",
    });
    await store.updateTask(oldSendingReport.id, {
      status: "FAILED",
      completedAt: new Date("2026-04-01T00:00:00.000Z").toISOString(),
      reportStatus: "SENDING",
      nextReportAt: new Date("2026-04-02T00:00:00.000Z").toISOString(),
    });
    await store.updateTask(oldRetry.id, {
      status: "FAILED",
      completedAt: new Date("2026-04-01T00:00:00.000Z").toISOString(),
      reportStatus: "RETRY_SCHEDULED",
      nextReportAt: new Date("2026-04-02T00:00:00.000Z").toISOString(),
    });
    await store.updateTask(active.id, {
      status: "RUNNING",
      startedAt: new Date("2026-03-01T00:00:00.000Z").toISOString(),
    });
    await store.updateTask(recentCompleted.id, {
      status: "FAILED",
      completedAt: new Date("2026-05-20T00:00:00.000Z").toISOString(),
    });
    await store.createSession(oldCompleted.id, "codex", "old-token", new Date("2026-04-02T00:00:00.000Z").toISOString());
    await store.closeSession(oldCompleted.id);
    await store.createSession(
      recentCompleted.id,
      "codex",
      "recent-closed-token",
      new Date("2026-05-01T00:00:00.000Z").toISOString(),
    );
    await store.closeSession(recentCompleted.id);
    await store.setSkills(oldCompleted.id, [
      {
        id: "old-skill",
        taskId: oldCompleted.id,
        name: "review",
        source: "global",
        contentHash: "hash",
        content: "Use concise findings.",
        createdAt: new Date("2026-04-01T00:00:00.000Z").toISOString(),
      },
    ]);
    await store.addLog(oldCompleted.id, "stdout", "old log");
    await store.addLog(oldPendingReport.id, "stdout", "pending report log");
    await store.addLog(oldSendingReport.id, "stdout", "sending report log");
    await store.addLog(oldRetry.id, "stdout", "retry log");
    await store.addLog(active.id, "stdout", "active log 1");
    await store.addLog(active.id, "stdout", "active log 2");
    await store.addLog(active.id, "stderr", "active log 3");
    await store.closeMergeRequestLifecycle(123, 45, {
      eventTime: new Date("2026-04-01T00:00:00.000Z").toISOString(),
    });
    await store.upsertMergeRequestLifecycle({
      projectId: 123,
      mergeRequestIid: 46,
      containerId: "ci-agent-mr-123-46",
      workspacePath: "/tmp/ci-agent/group/project/mr-46",
      headSha: "active-running",
      status: "OPEN",
    });

    const result = await applyStoredStateRetention({
      store,
      config: createConfig(),
      now: new Date("2026-05-26T00:00:00.000Z"),
    });

    expect(result).toMatchObject({
      terminalTasksDeleted: 1,
      closedLifecyclesDeleted: 1,
      logsDeleted: 2,
      sessionsDeleted: 2,
      skillSnapshotsDeleted: 1,
    promptBlocksDeleted: 0,
    });
    await expect(store.getTask(oldCompleted.id)).resolves.toBeUndefined();
    await expect(store.getSession(oldCompleted.id)).resolves.toBeUndefined();
    await expect(store.getSkills(oldCompleted.id)).resolves.toEqual([]);
    await expect(store.getTask(oldPendingReport.id)).resolves.toMatchObject({ reportStatus: "PENDING" });
    await expect(store.getTask(oldSendingReport.id)).resolves.toMatchObject({ reportStatus: "SENDING" });
    await expect(store.getTask(oldRetry.id)).resolves.toMatchObject({ reportStatus: "RETRY_SCHEDULED" });
    expect((await store.getLogs(oldPendingReport.id)).map((log) => log.message)).toEqual(["pending report log"]);
    expect((await store.getLogs(oldSendingReport.id)).map((log) => log.message)).toEqual(["sending report log"]);
    expect((await store.getLogs(oldRetry.id)).map((log) => log.message)).toEqual(["retry log"]);
    await expect(store.getTask(active.id)).resolves.toMatchObject({ status: "RUNNING" });
    await expect(store.getTask(recentCompleted.id)).resolves.toMatchObject({ status: "FAILED" });
    await expect(store.getSession(recentCompleted.id)).resolves.toBeUndefined();
    expect((await store.getLogs(active.id)).map((log) => log.message)).toEqual(["active log 2", "active log 3"]);
    await expect(store.getMergeRequestLifecycle(123, 45)).resolves.toBeUndefined();
    await expect(store.getMergeRequestLifecycle(123, 46)).resolves.toMatchObject({ status: "OPEN" });
  });
});

/**
 * #82 P2-6: startup reconciliation reads the retained container's credential
 * label and writes it back. Getting this wrong under enforce is expensive both
 * ways: dropping the label makes every labelled container mismatch and be
 * rebuilt on each restart, while treating "no label" as a mismatch would evict
 * every container built before the switch.
 */
describe("startup lifecycle reconciliation credential labels", () => {
  async function storeWithLifecycle() {
    const store = new InMemoryStore();
    await store.upsertMergeRequestLifecycle({
      projectId: 123,
      mergeRequestIid: 45,
      containerId: "ci-agent-mr-123-45",
      workspacePath: "/tmp/ci-agent/123-mr-45",
      headSha: "sha-1",
      status: "OPEN",
    });
    return store;
  }

  function labelledRunner(labels?: Record<string, string>) {
    return {
      ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-45"),
      containerLaunch: vi.fn(async () => ({
        image: "runner:latest",
        running: true,
        ...(labels ? { labels } : {}),
      })),
    } as unknown as DockerAgentRunner;
  }

  function ensureCall(runner: DockerAgentRunner) {
    const call = (runner.ensurePersistentContainer as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as
      | ({ labels: Record<string, string>; onStaleImageDeferred?: unknown })
      | undefined;
    return call ? withoutDeferCallback(call) : undefined;
  }

  /** 回调是每轮对账新建的闭包，引用不等；只断言它在，其余字段逐字比对。 */
  function withoutDeferCallback<T>(call: T): Omit<T, "onStaleImageDeferred"> {
    const { onStaleImageDeferred, ...rest } = call as T & { onStaleImageDeferred?: unknown };
    expect(onStaleImageDeferred).toEqual(expect.any(Function));
    return rest;
  }

  it("rebuilds a label-less container the old way under enforce", async () => {
    const store = await storeWithLifecycle();
    const runner = labelledRunner();
    const logger = { info: vi.fn(), warn: vi.fn() };

    await reconcileOpenMergeRequestLifecycles({
      store,
      runner,
      config: createConfig(),
      logger,
    });

    expect(runner.ensurePersistentContainer).toHaveBeenCalledTimes(1);
    expect(ensureCall(runner)?.labels).not.toHaveProperty("ci-agent.credential-id");
  });

  it("writes the credential label back verbatim under enforce", async () => {
    const store = await storeWithLifecycle();
    const runner = labelledRunner({ "ci-agent.credential-id": "cred_1" });
    vi.spyOn(store, "getCredential").mockResolvedValue({
      id: "cred_1",
      agent: "codex",
      method: "oauth",
      label: "team",
      ownerGitlabUserId: 42,
      ownerUsername: "carol",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });

    await reconcileOpenMergeRequestLifecycles({
      store,
      runner,
      config: createConfig(),
    });

    // Dropping this key is what makes persistentContainerMismatchReason decide
    // the container mismatches and rebuild it on every single restart.
    expect(ensureCall(runner)?.labels).toMatchObject({ "ci-agent.credential-id": "cred_1" });
    // Booting a container that has this credential's directory bind-mounted is
    // itself a use; without the record P2-11 sees a window with a live
    // container and no usage at all.
    const used = (await store.listAuditEvents({ projectId: 123 }))
      .find((event) => event.action === "credential_used")!;
    expect(used.credentialId).toBe("cred_1");
    // No `source` layer: this path does no layered resolution, the credential
    // comes from the container label.
    expect(JSON.parse(used.result)).toMatchObject({
      origin: "container_label",
      ownerUsername: "carol",
      method: "oauth",
    });
    expect(JSON.parse(used.result)).not.toHaveProperty("source");
    vi.restoreAllMocks();
  });

  it("does not report credential use when startup created an unlabelled replacement", async () => {
    const store = await storeWithLifecycle();
    const runner = labelledRunner({ "ci-agent.credential-id": "cred_1" });
    vi.spyOn(store, "getCredential").mockResolvedValue({
      id: "cred_1",
      agent: "codex",
      method: "oauth",
      label: "team",
      ownerGitlabUserId: 42,
      ownerUsername: "carol",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const inspect = vi.mocked(runner.containerLaunch);
    inspect.mockResolvedValueOnce({
      image: "runner:latest", running: true, labels: { "ci-agent.credential-id": "cred_1" },
    }).mockResolvedValueOnce({ image: "runner:latest", running: true });

    await reconcileOpenMergeRequestLifecycles({ store, runner, config: createConfig() });

    expect(runner.ensurePersistentContainer).toHaveBeenCalledOnce();
    expect((await store.listAuditEvents({ projectId: 123 }))
      .some(event => event.action === "credential_used")).toBe(false);
  });

  it("writes no credential_used when the container carries no label", async () => {
    const store = await storeWithLifecycle();
    const runner = labelledRunner();

    await reconcileOpenMergeRequestLifecycles({
      store,
      runner,
      config: createConfig(),
    });

    expect(ensureCall(runner)).toBeDefined();
    expect((await store.listAuditEvents({ projectId: 123 }))
      .some((event) => event.action === "credential_used")).toBe(false);
  });

  for (const [name, credential] of [
    ["disabled", { disabledReason: "owner_blocked" }],
    ["missing", undefined],
  ] as const) {
    it(`does not start the container at boot when its credential is ${name} under enforce`, async () => {
      const store = await storeWithLifecycle();
      const runner = labelledRunner({ "ci-agent.credential-id": "cred_1" });
      vi.spyOn(store, "getCredential").mockResolvedValue(credential ? {
        id: "cred_1",
        agent: "codex",
        method: "oauth",
        label: "team",
        ownerGitlabUserId: 42,
        ownerUsername: "carol",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        ...credential,
      } : undefined);
      const logger = { info: vi.fn(), warn: vi.fn() };

      await reconcileOpenMergeRequestLifecycles({
        store,
        runner,
        config: createConfig(),
        logger,
      });

      // "Not started at boot", NOT "disabled": the container is still on the
      // host with its labels and its old mounts, and a later task may start it.
      expect(runner.ensurePersistentContainer).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalled();
      vi.restoreAllMocks();
    });
  }

  for (const [name, runner] of [
    ["an inspection that throws", {
      ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-45"),
      containerLaunch: vi.fn(async () => { throw new Error("docker unreachable"); }),
    }],
    ["no inspection method at all", { ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-45") }],
  ] as const) {
    it(`skips the container under enforce with ${name}`, async () => {
      const store = await storeWithLifecycle();
      const logger = { info: vi.fn(), warn: vi.fn() };

      await reconcileOpenMergeRequestLifecycles({
        store,
        runner: runner as unknown as DockerAgentRunner,
        config: createConfig(),
        logger,
      });
      expect(runner.ensurePersistentContainer).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalled();
      // 推迟镜像升级不改变 fail-closed：标签不可读的容器根本不进 ensure，既不算
      // 「镜像过期推迟」，也不会被当成可安全拉起的容器。
      expect(logger.warn).toHaveBeenCalledWith({ skipped: 1 }, expect.stringContaining("标签不可读"));
      expect(logger.info).toHaveBeenCalledWith("启动期跳过 0 个镜像过期的 retained 容器");
    });
  }

  it("falls back to the legacy rebuild for the whole round when labels are unreadable in bulk", async () => {
    // docker is often not ready yet when the server starts. Skipping every
    // retained container for the round would leave them stopped and silently
    // send every attach to an ephemeral container until the next task runs.
    const store = await storeWithManyLifecycles(5);
    const runner = {
      ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-45"),
      containerLaunch: vi.fn(async () => { throw new Error("docker unreachable"); }),
    } as unknown as DockerAgentRunner;
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    await reconcileOpenMergeRequestLifecycles({
      store,
      runner,
      config: createConfig(),
      logger,
    });

    // Three skipped while the streak builds, then the round degrades and the
    // rest are rebuilt the old way without ever inspecting again.
    expect((runner.containerLaunch as ReturnType<typeof vi.fn>).mock.calls.length).toBe(3);
    expect(runner.ensurePersistentContainer).toHaveBeenCalledTimes(2);
    for (const call of (runner.ensurePersistentContainer as ReturnType<typeof vi.fn>).mock.calls) {
      expect((call[0] as { labels: Record<string, string> }).labels).not.toHaveProperty("ci-agent.credential-id");
    }
    expect(logger.error).toHaveBeenCalledWith(expect.anything(), expect.stringContaining("批量不可读"));
    expect(logger.warn).toHaveBeenCalledWith(expect.anything(), expect.stringContaining("共跳过 3 个"));
  });

  it("clears the unreadable streak on any successful read", async () => {
    const store = await storeWithManyLifecycles(5);
    let call = 0;
    const runner = {
      ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-45"),
      containerLaunch: vi.fn(async () => {
        call += 1;
        // Fail, fail, succeed, fail, fail: never three in a row.
        if (call === 3) return { image: "runner:latest", running: true };
        throw new Error("docker unreachable");
      }),
    } as unknown as DockerAgentRunner;
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    await reconcileOpenMergeRequestLifecycles({
      store,
      runner,
      config: createConfig(),
      logger,
    });

    expect((runner.containerLaunch as ReturnType<typeof vi.fn>).mock.calls.length).toBe(5);
    expect(runner.ensurePersistentContainer).toHaveBeenCalledTimes(1);
    expect(logger.error).not.toHaveBeenCalled();
  });

  async function storeWithManyLifecycles(count: number) {
    const store = new InMemoryStore();
    for (let iid = 1; iid <= count; iid += 1) {
      await store.upsertMergeRequestLifecycle({
        projectId: 123,
        mergeRequestIid: iid,
        containerId: `ci-agent-mr-123-${iid}`,
        workspacePath: `/tmp/ci-agent/123-mr-${iid}`,
        headSha: "sha-1",
        status: "OPEN",
      });
    }
    return store;
  }
});

/**
 * Reclaiming expired process claims only ever ran at startup, so a worker that
 * died mid-run left its task RUNNING with a lapsed lease and nothing to pick it
 * up. Because same-MR work is mutually exclusive, that wedged the whole merge
 * request: observed on a previous review, where a review sat in PREPARING for three hours
 * with a claim that expired after thirty minutes, and four newer reviews queued
 * behind it never started.
 */
describe("process claim reclaim sweep", () => {
  it("keeps task re-enqueue independent of a failing optional Substrate cleanup", async () => {
    vi.useFakeTimers();
    const unavailable = new Error("Substrate API unavailable");
    const reapSubstrateActorRuns = vi.fn<() => Promise<void>>().mockRejectedValueOnce(unavailable).mockResolvedValue(undefined);
    const enqueue = vi.fn(async () => undefined);
    const onError = vi.fn();
    const stop = startProcessTaskReclaim({
      store: { listRecoverableProcessTasks: async () => [{ id: "expired-task" } as Task] },
      queue: { enqueue },
      reapSubstrateActorRuns,
      onError,
    });
    try {
      await vi.advanceTimersByTimeAsync(PROCESS_RECLAIM_INTERVAL_MS);
      expect(enqueue).toHaveBeenCalledWith("expired-task", { delayMs: 0 });
      expect(onError).toHaveBeenCalledWith(unavailable);
      await vi.advanceTimersByTimeAsync(PROCESS_RECLAIM_INTERVAL_MS);
      expect(reapSubstrateActorRuns).toHaveBeenCalledTimes(2);
      expect(enqueue).toHaveBeenCalledTimes(2);
    } finally {
      await stop();
      vi.useRealTimers();
    }
  });

  it("keeps re-enqueueing expired claims for the life of the process", async () => {
    vi.useFakeTimers();
    try {
      const enqueue = vi.fn(async () => undefined);
      const listRecoverableProcessTasks = vi.fn(async () => [{ id: "stuck-task" } as Task]);

      const reapDockerReceipts = vi.fn(async () => undefined);
      const stop = startProcessTaskReclaim({
        store: { listRecoverableProcessTasks },
        queue: { enqueue },
        reapDockerReceipts,
      });

      // The bug in one line: before this sweep existed, nothing ran after boot.
      await vi.advanceTimersByTimeAsync(PROCESS_RECLAIM_INTERVAL_MS);
      expect(enqueue).toHaveBeenCalledWith("stuck-task", { delayMs: 0 });

      await vi.advanceTimersByTimeAsync(PROCESS_RECLAIM_INTERVAL_MS);
      expect(enqueue).toHaveBeenCalledTimes(2);
      expect(reapDockerReceipts).toHaveBeenCalledTimes(2);

      stop();
      await vi.advanceTimersByTimeAsync(PROCESS_RECLAIM_INTERVAL_MS * 3);
      expect(enqueue).toHaveBeenCalledTimes(2);
      expect(reapDockerReceipts).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("skips a tick rather than stacking sweeps when one is slow", async () => {
    vi.useFakeTimers();
    try {
      let release: (() => void) | undefined;
      const listRecoverableProcessTasks = vi.fn(async () => {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return [] as Task[];
      });

      const stop = startProcessTaskReclaim({
        store: { listRecoverableProcessTasks },
        queue: { enqueue: vi.fn(async () => undefined) },
      });

      await vi.advanceTimersByTimeAsync(PROCESS_RECLAIM_INTERVAL_MS);
      await vi.advanceTimersByTimeAsync(PROCESS_RECLAIM_INTERVAL_MS);
      // A sweep that outlives its interval must not have a second one pile up
      // behind it — that would multiply the database read it exists to bound.
      expect(listRecoverableProcessTasks).toHaveBeenCalledTimes(1);

      release?.();
      await vi.advanceTimersByTimeAsync(PROCESS_RECLAIM_INTERVAL_MS);
      expect(listRecoverableProcessTasks).toHaveBeenCalledTimes(2);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a sweep failure and keeps sweeping", async () => {
    vi.useFakeTimers();
    try {
      const onError = vi.fn();
      const listRecoverableProcessTasks = vi.fn<() => Promise<Task[]>>()
        .mockRejectedValueOnce(new Error("transient db failure"))
        .mockResolvedValue([]);

      const stop = startProcessTaskReclaim({
        store: { listRecoverableProcessTasks },
        queue: { enqueue: vi.fn(async () => undefined) },
        onError,
      });

      await vi.advanceTimersByTimeAsync(PROCESS_RECLAIM_INTERVAL_MS);
      expect(onError).toHaveBeenCalledTimes(1);

      // One failed sweep must not stop the timer, or the wedge this fixes
      // simply returns after the first database blip.
      await vi.advanceTimersByTimeAsync(PROCESS_RECLAIM_INTERVAL_MS);
      expect(listRecoverableProcessTasks).toHaveBeenCalledTimes(2);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

function createReviewInput(headSha: string, patch: Partial<CreateTaskInput> = {}): CreateTaskInput {
  return {
    trigger: "MR_UPDATED_REVIEW",
    project: { id: 123, pathWithNamespace: "group/project" },
    mergeRequest: createMergeRequest(45),
    agent: "codex",
    payload: { object_kind: "merge_request" },
    headSha,
    containerId: "ci-agent-mr-123-45",
    workspacePath: "/tmp/ci-agent/group/project/mr-45",
    ...patch,
  };
}

function createMergeRequest(iid: number): NonNullable<CreateTaskInput["mergeRequest"]> {
  return {
    iid,
    title: "Add feature",
    sourceBranch: "feature",
    targetBranch: "main",
  };
}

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
    mrAutoFixEnabled: true,
    defaultAgent: "codex",
    runnerImage: "runner:latest",
    runnerDockerNetwork: "fe-agent_default",
    workspaceRoot: "/tmp/ci-agent",
    defaultBranch: "main",
    retention: {
      workspaceTtlDays: 30,
      terminalTaskTtlDays: 30,
      closedLifecycleTtlDays: 30,
      closedSessionTtlDays: 7,
      maxLogsPerTask: 2,
      promptTextTtlDays: 7,
      sweepIntervalMs: 21_600_000,
      browserArtifactTtlDays: 30,
      browserVideoTtlDays: 7,
      workspaceDeletesPerSweep: 5,
      workspaceDeletePauseMs: 5_000,
    },
  };
}
