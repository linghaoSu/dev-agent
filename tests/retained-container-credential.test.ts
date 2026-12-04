import { EventEmitter } from "node:events";

import { describe, expect, it, vi } from "vitest";

import type { AppConfig } from "../apps/server/src/config.ts";
import {
  createCredentialContainerInvalidator,
  type CredentialInvalidationTrigger,
} from "../apps/server/src/credential-container-invalidation.ts";
import {
  createCredentialScopeGateRunner,
  type CredentialGateDependencies,
} from "../apps/server/src/credential-gate.ts";
import {
  createCredentialResolverCache,
  type CredentialResolverGitLab,
} from "../apps/server/src/credential-resolver.ts";
import { SessionManager } from "../apps/server/src/session.ts";
import { InMemoryStore, type MergeRequestLifecycle } from "../apps/server/src/store.ts";
import { Worker, type WorkerPreparationDependencies } from "../apps/server/src/worker.ts";
import { planPersistentContainerReuse } from "../packages/runner/src/docker-runner.ts";
import type { DockerAgentRunner } from "../packages/runner/src/index.ts";

/**
 * #82 P2-12：retained（常驻 MR）容器与凭证的交互。
 *
 * 这一组断言的是「容器的凭证形态」与「本次解析结果」之间的四种关系：复用 / 拒绝
 * 复用 / 重启后不该重建 / 凭证失效后停掉。docker 一律 mock。
 */

const PROJECT_ID = 123;
const MR_IID = 45;
const CONTAINER = `ci-agent-mr-${PROJECT_ID}-${MR_IID}`;
const CREDENTIAL_ID = "cred_project";

function baseConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    port: 8787,
    publicBaseUrl: "https://ci-agent.example",
    gitlabUrl: "https://gitlab.example",
    gitlabToken: "token",
    botUsername: "labmate",
    agentGitUserName: "dev-agent-bot",
    agentGitUserEmail: "dev-agent@users.noreply.github.com",
    ignoredUsers: [],
    mrAutoFixEnabled: true,
    defaultAgent: "codex",
    runnerImage: "runner:latest",
    workspaceRoot: "/tmp/ci-agent",
    defaultBranch: "main",
    credentialsRoot: "/opt/fe-agent/credentials",
    credentialsRootHost: "/host/credentials",
    codexHome: "/run/secrets/codex-home",
    codexHomeHost: "/host/codex-home",
    claudeConfigDir: "/run/secrets/claude",
    claudeConfigHost: "/host/claude-home",
    opencodeConfigDir: "/run/secrets/opencode",
    opencodeConfigHost: "/host/opencode-home",
    ...overrides,
  } as AppConfig;
}

class FakeInteractiveProcess extends EventEmitter {
  readonly write = vi.fn();
  readonly terminate = vi.fn(() => {
    this.emit("close");
  });
}

async function seedStore(): Promise<InMemoryStore> {
  const store = new InMemoryStore();
  await store.createCredential({
    id: CREDENTIAL_ID,
    agent: "codex",
    method: "oauth",
    label: "team-label",
    ownerGitlabUserId: 7,
    ownerUsername: "alice",
    storageDir: CREDENTIAL_ID,
  });
  await store.createCredentialBinding({
    credentialId: CREDENTIAL_ID,
    targetKind: "project",
    targetRef: String(PROJECT_ID),
    boundByUserId: 1,
  });
  return store;
}

function sessionTaskInput() {
  return {
    trigger: "MR_ASSIGNED_REVIEW" as const,
    project: { id: PROJECT_ID, pathWithNamespace: "group/sub/project" },
    mergeRequest: { iid: MR_IID, title: "MR", sourceBranch: "feature", targetBranch: "main" },
    agent: "codex" as const,
    payload: { object_kind: "merge_request" },
    headSha: "sha-1",
    containerId: CONTAINER,
    workspacePath: "/tmp/ci-agent/group/project/mr-45",
    triggerActor: { gitlabUserId: 7, username: "alice" },
  };
}

function interactiveRunner(labels?: Record<string, string>) {
  return {
    startInteractive: vi.fn(() => new FakeInteractiveProcess()),
    containerLaunch: vi.fn(async () => ({
      image: "runner:latest",
      running: true,
      agent: "codex",
      ...(labels ? { labels } : {}),
    })),
  } as unknown as DockerAgentRunner;
}

function interactiveCall(runner: DockerAgentRunner) {
  return (runner.startInteractive as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as {
    containerName?: string;
  } | undefined;
}

function gateFor(store: InMemoryStore) {
  const deps: CredentialGateDependencies = {
    store,
    gitlab: {
      getUser: async (id: number) => ({ id, username: "alice", state: "active" }),
      getProjectMemberAll: async () => ({ access_level: 40 }),
      getGroupMemberAll: async () => ({ access_level: 40 }),
    } as unknown as CredentialResolverGitLab,
    cache: createCredentialResolverCache(),
    config: { publicBaseUrl: "https://ci-agent.example" },
  };
  return createCredentialScopeGateRunner(deps);
}

// ====================================================================== R1

describe("R1 标签与本次解析不一致 → attach 拒绝复用", () => {
  it("回落临时容器，且拒绝日志不带凭证 id", async () => {
    const store = await seedStore();
    const task = await store.createTask(sessionTaskInput());
    const runner = interactiveRunner({ "ci-agent.credential-id": "cred_something_else" });
    const sessions = new SessionManager(
      store,
      baseConfig(),
      runner,
      undefined,
      undefined,
      gateFor(store),
    );

    await sessions.open(task);

    expect(interactiveCall(runner)?.containerName).toBeUndefined();
    const refusal = (await store.getLogs(task.id))
      .map((log) => log.message)
      .find((message) => message.includes("different credential"))!;
    // 这行日志对项目 REPORTER+ 可见，凭证身份只能出现在任务详情的归属行里。
    expect(refusal).not.toContain("cred_");
    expect(refusal).toContain("ephemeral");
    await sessions.close(task.id);
  });
});

// ====================================================================== R2

describe("R2 无凭证标签的老容器 → 仍复用，但本次不按凭证记账", () => {
  it.each([["空标签集", {}], ["完全没有标签", undefined]] as const)(
    "%s：复用容器、不写 credential_used、不盖归属",
    async (_name, labels) => {
      // enforce 开关打开那天，切换前建出的在途容器一条标签也没有。把「无标签」
      // 判成 mismatch 会把每个在途 MR 都赶到临时容器上。
      const store = await seedStore();
      const task = await store.createTask(sessionTaskInput());
      const runner = interactiveRunner(labels);
      const sessions = new SessionManager(
        store,
        baseConfig(),
        runner,
        undefined,
        undefined,
        gateFor(store),
      );

      await sessions.open(task);

      expect(interactiveCall(runner)?.containerName).toBe(CONTAINER);
      // 容器里挂的仍是切换前的全局目录，与本次解析出的凭证无关：这段窗口刻意
      // 表现为「无凭证记录」，而不是记到某个 owner 头上。
      expect((await store.listAuditEvents({ taskId: task.id }))
        .some((event) => event.action === "credential_used")).toBe(false);
      expect((await store.getTask(task.id))?.payload as Record<string, unknown>)
        .not.toHaveProperty("providerResolved");
      expect((await store.getLogs(task.id)).map((log) => log.message).join("\n"))
        .toContain("凭证作用域启用之前");
      await sessions.close(task.id);
    },
  );
});

// ====================================================================== R3

/**
 * 跑一次 enforce 下的 MR 任务，把 worker 真实建 retained 容器的入参留在 mock 上。
 * `invalidate` 在 `ensurePersistentContainer` 内部执行（容器先起、lifecycle 行后写，
 * 正是 R4 要打的那个窗口）；R3 不传，拿到的就是一次正常的收窄建容器。
 */
async function runRetainedWorker(invalidate?: (store: InMemoryStore) => Promise<void>) {
  const store = await seedStore();
  const task = await store.createTask({
    trigger: "MR_ASSIGNED_REVIEW" as const,
    project: {
      id: PROJECT_ID,
      pathWithNamespace: "group/sub/project",
      webUrl: "https://gitlab.example/group/sub/project",
      defaultBranch: "main",
    },
    mergeRequest: { iid: MR_IID, title: "MR", sourceBranch: "feature", targetBranch: "main" },
    agent: "codex" as const,
    payload: {
      object_kind: "merge_request",
      providerPreResolved: {
        agent: "codex",
        credentialId: CREDENTIAL_ID,
        resolvedAt: new Date().toISOString(),
      },
    },
    headSha: "sha-1",
    triggerActor: { gitlabUserId: 7, username: "alice" },
  });
  const runner = {
    ensurePersistentContainer: vi.fn(async () => {
      await invalidate?.(store);
      return CONTAINER;
    }),
    stopPersistentContainer: vi.fn(async () => undefined),
    executePromptInContainer: vi.fn(async () => 0),
    executePrompt: vi.fn(async () => 0),
  } as unknown as DockerAgentRunner;
  const worker = new Worker(
    store,
    baseConfig(),
    runner,
    undefined,
    {
      workspaceProvider: {
        prepareMergeRequest: vi.fn(async () => ({
          workspacePath: "/tmp/ci-agent/group/project/mr-45",
          headSha: "sha-1",
        })),
        prepareIssue: vi.fn(async () => ({ workspacePath: "/tmp/x", headSha: "s" })),
        isWorkspaceDirty: vi.fn(async () => false),
        discardIssueWorkspace: vi.fn(async () => undefined),
      } as unknown as WorkerPreparationDependencies["workspaceProvider"],
      resolveCredentialAttribution: async () => ({
        credentialId: CREDENTIAL_ID,
        ownerUsername: "alice",
        label: "team-label",
        source: "project" as const,
        method: "oauth" as const,
      }),
    },
  );

  await worker.processTask(task.id);
  return { store, runner, taskId: task.id };
}

describe("R3 enforce 下重启后，worker 收窄建出的容器应被 reuse 而非 recreate", () => {
  it("收窄期望 vs 收窄容器：planPersistentContainerReuse 判 reuse", async () => {
    // 期望取自 worker 真实建容器时的入参，而不是测试手写的字面量：手写的话断言退化
    // 成「同构输入判 reuse」（已由 tests/runner.test.ts 覆盖），worker 改收窄口径时
    // 这条仍绿，而真实风险恰恰是「worker 建出的形态与复用侧的期望对不上 → 每次重启
    // 全量重建、会话上下文全丢」。
    const { runner } = await runRetainedWorker();
    const expected = (runner.ensurePersistentContainer as ReturnType<typeof vi.fn>).mock.calls[0]![0] as {
      agent: string;
      workspaceHostPath: string;
      workspaceContainerPath: string;
      labels: Record<string, string>;
      env: Record<string, string>;
      volumeMounts: Array<{ source: string; destination: string; readOnly?: boolean }>;
    };
    // 前置：worker 确实走了收窄口径，否则下面的 reuse 是在比一份空期望。
    expect(expected.labels).toMatchObject({ "ci-agent.credential-id": CREDENTIAL_ID });
    expect(expected.volumeMounts).toContainEqual(
      expect.objectContaining({ source: `/host/credentials/${CREDENTIAL_ID}` }),
    );

    const inspected = {
      state: "running",
      image: "runner:latest",
      labels: expected.labels,
      env: { ...expected.env, CI_AGENT_RUNNER_AGENT: expected.agent },
      mounts: [
        { source: expected.workspaceHostPath, destination: expected.workspaceContainerPath },
        ...expected.volumeMounts,
      ],
    };

    expect(planPersistentContainerReuse(inspected as never, expected as never, {
      containerMismatchPolicy: "recreate",
    })).toEqual({ action: "reuse" });

    // 不是空断言：退回三目录全挂的期望，同一个容器立刻被判 recreate。
    const wideExpectation = {
      ...expected,
      volumeMounts: [
        { source: "/host/codex-home", destination: "/run/secrets/codex-home", readOnly: false },
        { source: "/host/claude-home", destination: "/run/secrets/claude", readOnly: false },
      ],
    };
    expect(planPersistentContainerReuse(inspected as never, wideExpectation as never, {
      containerMismatchPolicy: "recreate",
    })).toMatchObject({ action: "recreate" });
  });
});

// ====================================================================== R4

describe("R4 容器创建窗口内凭证被删除/停用 → 停容器，任务不算完成", () => {
  it.each([
    ["删除", async (store: InMemoryStore) => {
      await store.deleteCredential(CREDENTIAL_ID);
    }],
    ["停用", async (store: InMemoryStore) => {
      await store.updateCredential(CREDENTIAL_ID, { disabledReason: "owner_blocked" });
    }],
  ] as const)("凭证被%s：停容器，errorMessage 不带 credentialId", async (_name, invalidate) => {
    const { store, runner, taskId } = await runRetainedWorker(invalidate);

    expect(runner.stopPersistentContainer).toHaveBeenCalledWith(CONTAINER);
    const task = await store.getTask(taskId);
    expect(task?.status).not.toBe("COMPLETED");
    expect(task?.errorMessage).toContain("未找到可用凭证");
    expect(task?.errorMessage).not.toContain(CREDENTIAL_ID);
    // 凭证 id 仍留在日志里，运维查得到。
    expect((await store.getLogs(taskId)).map((log) => log.message).join("\n")).toContain(CREDENTIAL_ID);
  });
});

// ===================================================================== R5

describe("R5 unbind / disabled / delete 三触发器 × 三态", () => {
  function lifecycle(): MergeRequestLifecycle {
    return {
      key: `${PROJECT_ID}:${MR_IID}`,
      projectId: PROJECT_ID,
      mergeRequestIid: MR_IID,
      generation: 1,
      generationStartedAt: "2026-01-01T00:00:00.000Z",
      containerId: CONTAINER,
      workspacePath: "/ws",
      status: "OPEN",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
  }

  function invalidatorHarness() {
    const calls: string[] = [];
    const listed: string[] = [];
    const invalidator = createCredentialContainerInvalidator({
      store: {
        async listOpenMergeRequestLifecyclesByCredential(credentialId: string) {
          listed.push(credentialId);
          return [lifecycle()];
        },
        async createAuditEvent(input) {
          calls.push(`audit:${input.action}`);
          return { ...input, id: "a1", createdAt: "2026-01-01T00:00:00.000Z" } as never;
        },
      },
      runner: {
        stopPersistentContainer: async (name: string) => {
          calls.push(`stop:${name}`);
        },
      } as never,
      cancelActiveTasks: async (projectId, iid, generation) => {
        calls.push(`cancel:${projectId}/${iid}/${generation}`);
      },
    });
    return { invalidator, calls, listed };
  }

  const TRIGGERS: readonly CredentialInvalidationTrigger[] = ["unbind", "disabled", "delete"];

  it.each(TRIGGERS)("R5a enforce × %s：先 cancel 后 stop，并写一条专用审计", async (trigger) => {
    const h = invalidatorHarness();

    const result = await h.invalidator.invalidate({ credentialId: CREDENTIAL_ID, trigger });

    expect(result).toMatchObject({ mode: "enforced", lifecycles: 1, stopped: 1 });
    // 只断言「两个副作用都发生且有序」，不用 toHaveBeenCalledTimes 锁死次数：
    // 同一个钩子位上还挂着别的副作用（P3-2 的代理令牌作废），加一个不该让这条变红。
    expect(h.calls.indexOf(`cancel:${PROJECT_ID}/${MR_IID}/1`))
      .toBeLessThan(h.calls.indexOf(`stop:${CONTAINER}`));
    expect(h.calls).toContain("audit:credential_containers_invalidated");
  });
});

// ===================================================================== R6

describe("R6 反向护栏：失效器不清空 containerId", () => {
  it("lifecycle 行的 containerId 在停容器之后仍保持原值", async () => {
    // 刻意不断言「containerId 被清空」（wave7 P2-7 明示）：容器被 stop 之后仍以
    // stopped 状态留在宿主上，行里的 containerId 是它的名字，抹掉会让后续的
    // attach / 对账 / 按凭证反查都找不到它。
    const store = new InMemoryStore();
    await store.upsertMergeRequestLifecycle({
      projectId: PROJECT_ID,
      mergeRequestIid: MR_IID,
      containerId: CONTAINER,
      workspacePath: "/ws",
      headSha: "sha-1",
      status: "OPEN",
      credentialId: CREDENTIAL_ID,
    });
    const invalidator = createCredentialContainerInvalidator({
      store,
      runner: { stopPersistentContainer: vi.fn(async () => undefined) } as never,
      cancelActiveTasks: async () => undefined,
    });

    const result = await invalidator.invalidate({ credentialId: CREDENTIAL_ID, trigger: "unbind" });

    expect(result).toMatchObject({ mode: "enforced", stopped: 1 });
    const row = await store.getMergeRequestLifecycle(PROJECT_ID, MR_IID);
    expect(row?.containerId).toBe(CONTAINER);
    expect(row?.credentialId).toBe(CREDENTIAL_ID);
  });
});
