import { EventEmitter } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { createRunnerMergeRequestAutoFixDecider } from "../apps/server/src/auto-fix-decider.ts";
import { codexHistoryDirForTask } from "../apps/server/src/runtime/docker/codex-history-dir.ts";
import { credentialSourceLabel } from "../apps/server/src/credential-attribution.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import {
  createCredentialAttributionResolver,
  createCredentialScopeGateRunner,
  type CredentialGateDependencies,
} from "../apps/server/src/credential-gate.ts";
import {
  createCredentialResolverCache,
  resolveCredential,
  type CredentialResolverCache,
  type CredentialResolverGitLab,
} from "../apps/server/src/credential-resolver.ts";
import { reconcileOpenMergeRequestLifecycles } from "../apps/server/src/reconciliation.ts";
import { credentialAxisDestinations } from "../apps/server/src/runner-options.ts";
import { SessionCredentialDeniedError, SessionManager } from "../apps/server/src/session.ts";
import { createTaskLaunchGate, type LaunchIntent } from "../apps/server/src/task-launch-request.ts";
import { InMemoryStore, type CredentialTargetKind } from "../apps/server/src/store.ts";
import { Worker } from "../apps/server/src/worker.ts";
import type { Task } from "../packages/shared/src/index.ts";
import type { DockerAgentRunner } from "../packages/runner/src/index.ts";
import { credentialsApp } from "./helpers/credentials-api.ts";

/**
 * #82 P2-12：六条凭证解析路径在 enforce 下的统一矩阵。
 *
 * 每条路径在自己的测试文件里都已有 1–2 个模式的用例，但没有一张跨路径的表，缺格
 * 无人发现。本文件把六条路径收敛到同一组 fixture 上逐格断言，断言的是「该路径在该
 * 模式下的可观测出口」——挂载 / env / 状态 / 审计 / 日志，不打内部函数名。
 *
 * 六条路径（与设计 §3 同源）：
 *   1 任务创建闸门（预解析）   providerPreResolved.source
 *   2 worker 启动（重解析）    providerResolved.source
 *   3 session WebTTY attach    providerResolved.source
 *   4 session OAuth 会话       providerResolved.source
 *   5 auto-fix 决策（actorless）审计 result.source
 *   6 启动对账                 审计 result.origin === "container_label"，**无 source 键**
 *
 * docker 一律 mock。
 */

const PROJECT_ID = 123;
const PROJECT_PATH = "group/sub/project";
const CREDENTIAL_ID = "cred_project";

// ---------------------------------------------------------------- fixtures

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
    autoFixDecisionAgent: "codex",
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

function oauthConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return baseConfig({
    gitlabOAuthClientId: "client-id",
    gitlabOAuthClientSecret: "client-secret",
    gitlabUserTokenEncryptionKey: Buffer.alloc(32, 1).toString("base64"),
    ...overrides,
  });
}

function gitlabStub() {
  return {
    getUser: vi.fn(async (userId: number) => ({ id: userId, username: "alice", state: "active" })),
    getProjectMemberAll: vi.fn(async () => ({ access_level: 40 })),
    getGroupMemberAll: vi.fn(async () => ({ access_level: 40 })),
  };
}

interface SeedOptions {
  /** 不建绑定 = 该路径本轮应当 denied。 */
  bind?: boolean;
  targetKind?: CredentialTargetKind;
  targetRef?: string;
  agent?: "codex" | "claude";
}

async function seedWorld(options: SeedOptions = {}) {
  const store = new InMemoryStore();
  await store.createCredential({
    id: CREDENTIAL_ID,
    agent: options.agent ?? "codex",
    method: "oauth",
    label: "team-label",
    ownerGitlabUserId: 7,
    ownerUsername: "alice",
    storageDir: CREDENTIAL_ID,
  });
  if (options.bind !== false) {
    const targetKind = options.targetKind ?? "project";
    await store.createCredentialBinding({
      credentialId: CREDENTIAL_ID,
      targetKind,
      ...(targetKind === "system"
        ? {}
        : { targetRef: options.targetRef ?? String(PROJECT_ID) }),
      boundByUserId: 1,
    });
  }
  return store;
}

function gateDeps(
  store: InMemoryStore,
  cache: CredentialResolverCache,
  gitlab = gitlabStub(),
): CredentialGateDependencies {
  return {
    store,
    gitlab: gitlab as unknown as CredentialResolverGitLab,
    cache,
    config: { publicBaseUrl: "https://ci-agent.example" },
  };
}

// -------------------------------------------------------- path 1: 创建闸门

function launchIntent(): LaunchIntent {
  return {
    project: {
      id: PROJECT_ID,
      pathWithNamespace: PROJECT_PATH,
      webUrl: `https://gitlab.example/${PROJECT_PATH}`,
      defaultBranch: "main",
    },
    mergeRequest: {
      iid: 45,
      title: "MR",
      sourceBranch: "feature",
      targetBranch: "main",
      webUrl: `https://gitlab.example/${PROJECT_PATH}/-/merge_requests/45`,
    },
    agent: "codex",
    trigger: "MR_UPDATED_REVIEW",
    explicit: {},
    triggerActor: { gitlabUserId: 7, username: "alice" },
    headSha: "sha-1",
  };
}

function launchGateFor(store: InMemoryStore, gitlab = gitlabStub()) {
  return createTaskLaunchGate({
    config: {},
    store,
    gitlab: gitlab as unknown as CredentialResolverGitLab,
    cache: createCredentialResolverCache(),
    memoTtlMs: 0,
  });
}

it("separates AGY Issue account preflight, worker resolution and attribution from a cached Key review", async () => {
  const store = new InMemoryStore();
  const agent = "addon-agy";
  const config = baseConfig({ codingAgentAddons: [{ id: agent, displayName: "AGY", login: ["apikey", "interactive"],
    image: "example.test/agy@sha256:" + "a".repeat(64) }] });
  const deps = { ...gateDeps(store, createCredentialResolverCache()), config };
  for (const method of ["oauth", "apikey"] as const) {
    const credential = await store.createCredential({ id: method, agent, method, label: method,
      ...(method === "oauth" && { addonLoginMethod: "interactive" }), ownerGitlabUserId: 7, ownerUsername: "alice" });
    await store.createCredentialBinding({ credentialId: credential.id, runnerAgent: agent,
      boundAt: method === "oauth" ? "2026-01-01T00:00:00Z" : "2026-01-02T00:00:00Z",
      targetKind: "project", targetRef: String(PROJECT_ID), boundByUserId: 7 });
  }
  const gate = createTaskLaunchGate({ store, gitlab: deps.gitlab, cache: deps.cache, config });
  const review: LaunchIntent = { ...launchIntent(), agent, trigger: "SLASH_REVIEW", explicit: { agent } };
  const plan: LaunchIntent = { ...review, trigger: "ISSUE_ASSIGNED_PLAN", issue: { iid: 1, title: "Fix sum" },
    mergeRequest: undefined, headSha: undefined, command: { kind: "issue-plan", agent } };
  for (const [intent, method] of [[review, "apikey"], [plan, "oauth"], [review, "apikey"]] as const) {
    expect(await gate.preflight(intent)).toMatchObject({ admit: true, payload: {
      providerPreResolved: { credentialId: method, method, source: "project" },
    } });
  }
  const task = await store.createTask({ trigger: plan.trigger, project: plan.project, issue: plan.issue, command: plan.command,
    agent, triggerActor: plan.triggerActor, payload: { providerRequest: { agent } } });
  expect(await createCredentialScopeGateRunner(deps)({ task, retryCount: 0 }))
    .toMatchObject({ kind: "allowed", resolution: { credentialId: "oauth", method: "oauth" } });
  expect(await createCredentialAttributionResolver(deps)(task)).toMatchObject({ credentialId: "oauth", method: "oauth" });
});

// -------------------------------------------------------- path 2/3/4 tasks

function taskInput(agent: "codex" | "claude" = "codex") {
  return {
    trigger: "SESSION_ASK" as const,
    project: {
      id: PROJECT_ID,
      pathWithNamespace: PROJECT_PATH,
      webUrl: `https://gitlab.example/${PROJECT_PATH}`,
      defaultBranch: "main",
    },
    agent,
    command: { kind: "ask" as const, message: "status?" },
    payload: { object_kind: "note" },
    triggerActor: { gitlabUserId: 7, username: "alice" },
  };
}

function sessionTaskInput() {
  return {
    trigger: "MR_ASSIGNED_REVIEW" as const,
    project: { id: PROJECT_ID, pathWithNamespace: PROJECT_PATH },
    mergeRequest: { iid: 45, title: "MR", sourceBranch: "feature", targetBranch: "main" },
    agent: "codex" as const,
    payload: { object_kind: "merge_request" },
    headSha: "sha-1",
    workspacePath: "/tmp/ci-agent/group/project/mr-45",
    triggerActor: { gitlabUserId: 7, username: "alice" },
  };
}

function promptRunner() {
  return {
    checkAuth: vi.fn(async () => 0),
    executePrompt: vi.fn(async () => 0),
  } as unknown as DockerAgentRunner;
}

function promptCall(runner: DockerAgentRunner) {
  return (runner.executePrompt as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as {
    agent: string;
    env: Record<string, string>;
    volumeMounts: Array<{ source: string; destination: string }>;
  } | undefined;
}

async function runWorker(
  store: InMemoryStore,
  runner: DockerAgentRunner,
  options: {
    gitlab?: ReturnType<typeof gitlabStub>;
    agent?: "codex" | "claude";
    config?: Partial<AppConfig>;
    input?: ReturnType<typeof taskInput>;
  } = {},
): Promise<{ task: Task; deps: CredentialGateDependencies }> {
  const task = await store.createTask(options.input ?? taskInput(options.agent ?? "codex"));
  const deps = gateDeps(store, createCredentialResolverCache(), options.gitlab ?? gitlabStub());
  const worker = new Worker(store, baseConfig(options.config), runner, undefined, {
    credentialScopeGate: createCredentialScopeGateRunner(deps),
    resolveCredentialAttribution: createCredentialAttributionResolver(deps),
  });
  await worker.processTask(task.id);
  return { task: (await store.getTask(task.id))!, deps };
}

describe("legacy native credential upgrade", () => {
  it("runs with the adopted Codex credential and blocks before launch when scope is absent or revoked", async () => {
    const store = new InMemoryStore();
    const app = await credentialsApp({ store, projectAccess: () => 40 });
    try {
      const legacyHome = path.join(app.workDir, "legacy-codex");
      const legacyFile = path.join(legacyHome, "auth.json");
      const material = JSON.stringify({ tokens: { access_token: "synthetic-legacy-token" } });
      await mkdir(legacyHome);
      await writeFile(legacyFile, material);

      const credential = await app.app.inject({
        method: "POST",
        url: "/api/credentials",
        headers: app.headers,
        payload: { agent: "codex", method: "oauth", label: "upgraded-codex", value: material },
      });
      expect(credential.statusCode).toBe(201);
      const credentialId: string = credential.json().id;
      const binding = await app.app.inject({
        method: "POST",
        url: `/api/projects/${PROJECT_ID}/credential-bindings`,
        headers: app.headers,
        payload: { credentialId },
      });
      expect(binding.statusCode).toBe(201);

      const config = {
        credentialsRoot: app.config.credentialsRoot,
        credentialsRootHost: app.config.credentialsRootHost,
        codexHome: legacyHome,
        codexHomeHost: legacyHome,
      };
      const runner = promptRunner();
      const { task } = await runWorker(store, runner, { config });
      expect(task.status).toBe("COMPLETED");
      expect(task.payload).toMatchObject({
        providerResolved: { credentialId, source: "project", nativeMethod: "oauth" },
      });
      const scopedHost = path.join(app.config.credentialsRootHost!, credentialId);
      expect(promptCall(runner)?.volumeMounts).toContainEqual(expect.objectContaining({ source: scopedHost }));
      expect(promptCall(runner)?.volumeMounts).not.toContainEqual(expect.objectContaining({ source: legacyHome }));
      expect(JSON.parse(await readFile(path.join(app.config.credentialsRoot!, credentialId, "auth.json"), "utf8")))
        .toEqual(JSON.parse(material));
      const audit = (await store.listAuditEvents({ taskId: task.id })).find((event) => event.action === "credential_used");
      expect(audit?.credentialId).toBe(credentialId);

      const claim = vi.spyOn(store, "claimProcessTask");
      const unboundInput = taskInput();
      unboundInput.project = { ...unboundInput.project, id: PROJECT_ID + 1, pathWithNamespace: "group/sub/other" };
      const unbound = await runWorker(store, runner, { config, input: unboundInput });
      expect(unbound.task.status).toBe("BLOCKED_CREDENTIAL_SCOPE");

      const revoked = await app.app.inject({
        method: "DELETE",
        url: `/api/credentials/${credentialId}`,
        headers: app.headers,
      });
      expect(revoked.statusCode).toBe(204);
      expect(await readFile(legacyFile, "utf8")).toBe(material);
      const denied = await runWorker(store, runner, { config });
      expect(denied.task.id).not.toBe(task.id);
      expect(denied.task.status).toBe("BLOCKED_CREDENTIAL_SCOPE");
      expect(claim).not.toHaveBeenCalled();
      expect(runner.executePrompt).toHaveBeenCalledTimes(1);
    } finally {
      await app.cleanup();
      vi.unstubAllGlobals();
    }
  });
});

// ----------------------------------------------------------- session fakes

class FakeInteractiveProcess extends EventEmitter {
  readonly write = vi.fn();
  readonly terminate = vi.fn(() => {
    this.emit("close");
  });
}

class FakeSocket extends EventEmitter {
  readonly sent: string[] = [];
  readonly send = vi.fn((data: string) => {
    this.sent.push(data);
  });
  readonly close = vi.fn();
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
    env: Record<string, string>;
    volumeMounts: Array<{ source: string; destination: string }>;
  } | undefined;
}

function oauthUser(id: number, username: string) {
  return {
    id,
    username,
    name: username,
    email: `${username}@example.com`,
    scopes: ["api", "write_repository"],
    accessToken: `${username}-token`,
    accessTokenExpiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
  };
}

// ----------------------------------------------------- path 5: auto-fix

function decidingRunner() {
  return {
    executePrompt: vi.fn(async (_options: unknown, handlers: { onStdout(line: string): void }) => {
      handlers.onStdout("{\"shouldFix\":true,\"shouldSupersedeActiveFix\":false,\"reason\":\"actionable\"}");
      return 0;
    }),
  } as unknown as DockerAgentRunner;
}

function decisionInput() {
  return {
    project: { id: PROJECT_ID, pathWithNamespace: PROJECT_PATH },
    mergeRequest: { iid: 45, title: "MR", sourceBranch: "feature", targetBranch: "main" },
    headSha: "sha-1",
    source: { kind: "discussion" as const, discussionId: "d-1", noteBody: "请修" },
    activeAutoFixTasks: [],
  };
}

function deciderFor(store: InMemoryStore, runner: DockerAgentRunner) {
  const gitlab = gitlabStub();
  const cache = createCredentialResolverCache();
  return createRunnerMergeRequestAutoFixDecider({
    config: baseConfig(),
    runner,
    store,
    // index.ts 的接线形态：actorless 写死在注入点，调用方无从放宽到项目层。
    resolveCredential: (input) =>
      resolveCredential({
        ...input,
        actorless: true,
        store,
        gitlab: gitlab as unknown as CredentialResolverGitLab,
        cache,
      }),
    logger: { info: vi.fn(), warn: vi.fn() },
  });
}

// ---------------------------------------------------- path 6: 启动对账

async function lifecycleStore(store: InMemoryStore) {
  await store.upsertMergeRequestLifecycle({
    projectId: PROJECT_ID,
    mergeRequestIid: 45,
    containerId: "ci-agent-mr-123-45",
    workspacePath: "/tmp/ci-agent/123-mr-45",
    headSha: "sha-1",
    status: "OPEN",
  });
  return store;
}

function reconcileRunner(labels?: Record<string, string>) {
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
  return (runner.ensurePersistentContainer as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as {
    labels: Record<string, string>;
    volumeMounts: Array<{ source: string; destination: string }>;
    ignoredMountDestinations?: string[];
  } | undefined;
}

// =================================================================== L3a

describe("L3a 路径 1~5 × enforce 命中：只挂解析出的那一条凭证目录", () => {
  it("path 1 创建闸门：providerPreResolved.source 落 project 层", async () => {
    const store = await seedWorld();
    const result = await launchGateFor(store).preflight(launchIntent());

    expect(result.admit).toBe(true);
    expect(result.admit && result.payload.providerPreResolved).toMatchObject({
      credentialId: CREDENTIAL_ID,
      ownerUsername: "alice",
      method: "oauth",
      source: "project",
    });
    expect(result.admit && result.payload.providerPreResolved).not.toHaveProperty("denied");
  });

  it("评审跟进 MR_FIX_PLAN：带回复人为 triggerActor 时用其项目层绑定，不带时看不到项目层", async () => {
    // queueMergeRequestReviewFollowup 现在把回复人作为 triggerActor 传给闸门；
    // 没有它时解析是 actorless，只看 system 层，项目层绑定的凭证落不到这条任务上。
    const store = await seedWorld();
    const followup = { ...launchIntent(), trigger: "MR_FIX_PLAN" as const };
    const withActor = await launchGateFor(store).preflight(followup);
    expect(withActor.admit && withActor.payload.providerPreResolved).toMatchObject({
      credentialId: CREDENTIAL_ID,
      source: "project",
    });

    const { triggerActor: _replier, ...actorless } = followup;
    const withoutActor = await launchGateFor(store).preflight(actorless);
    expect(withoutActor.admit && withoutActor.payload.providerPreResolved?.source).not.toBe("project");
  });

  it("path 2 worker：providerResolved.source 落 project 层，挂载只有该凭证目录", async () => {
    const store = await seedWorld();
    const runner = promptRunner();

    const { task } = await runWorker(store, runner);

    expect((task.payload as { providerResolved?: { credentialId?: string; source?: string } }).providerResolved)
      .toMatchObject({ credentialId: CREDENTIAL_ID, source: "project" });
    const mounts = promptCall(runner)!.volumeMounts;
    expect(mounts).toContainEqual({
      source: `/host/credentials/${CREDENTIAL_ID}`,
      destination: "/run/secrets/codex-home",
      readOnly: false,
    });
    expect(mounts).not.toContainEqual(expect.objectContaining({ destination: "/run/secrets/claude" }));
    expect(mounts).not.toContainEqual(expect.objectContaining({ destination: "/run/secrets/opencode" }));
    expect(promptCall(runner)!.env.CLAUDE_CONFIG_DIR).toBeUndefined();

    // The history reader uses the same scoped directory for the saved credential.
    const historyDir = codexHistoryDirForTask(baseConfig(), task);
    expect(historyDir).toBe(`/opt/fe-agent/credentials/${CREDENTIAL_ID}`);
    expect(historyDir).not.toBe("/run/secrets/codex-home");
    expect(codexHistoryDirForTask(
      baseConfig(),
      { ...task, containerId: "ci-agent-mr-123-45" },
    )).toBe(historyDir);
  });

  it("path 3 session attach：临时容器只挂该凭证目录，credential_used 记 project 层", async () => {
    const store = await seedWorld();
    // 无 containerId → 走临时容器，挂载才真正可观测（retained 走 docker exec 忽略新挂载）。
    const task = await store.createTask(sessionTaskInput());
    const runner = interactiveRunner();
    const deps = gateDeps(store, createCredentialResolverCache());
    const sessions = new SessionManager(
      store,
      baseConfig(),
      runner,
      undefined,
      undefined,
      createCredentialScopeGateRunner(deps),
    );

    await sessions.open(task);

    expect(interactiveCall(runner)!.volumeMounts).toContainEqual({
      source: `/host/credentials/${CREDENTIAL_ID}`,
      destination: "/run/secrets/codex-home",
      readOnly: false,
    });
    expect(interactiveCall(runner)!.volumeMounts)
      .not.toContainEqual(expect.objectContaining({ destination: "/run/secrets/claude" }));
    const used = (await store.listAuditEvents({ taskId: task.id }))
      .find((event) => event.action === "credential_used")!;
    expect(JSON.parse(used.result!)).toMatchObject({ source: "project" });
    await sessions.close(task.id);
  });

  it("path 4 session OAuth：同一条凭证目录，且 attach 不被拒", async () => {
    const store = await seedWorld();
    const task = await store.createTask(sessionTaskInput());
    const runner = { startInteractive: vi.fn(() => new FakeInteractiveProcess()) } as unknown as DockerAgentRunner;
    const deps = gateDeps(store, createCredentialResolverCache());
    const sessions = new SessionManager(
      store,
      oauthConfig(),
      runner,
      undefined,
      undefined,
      createCredentialScopeGateRunner(deps),
    );

    await sessions.open(task);
    const socket = new FakeSocket();
    await sessions.attach(task.id, oauthUser(1, "alice"), socket as never);

    expect(socket.close).not.toHaveBeenCalled();
    expect(interactiveCall(runner)!.volumeMounts).toContainEqual({
      source: `/host/credentials/${CREDENTIAL_ID}`,
      destination: "/run/secrets/codex-home",
      readOnly: false,
    });
    const used = (await store.listAuditEvents({ taskId: task.id }))
      .find((event) => event.action === "credential_used")!;
    expect(JSON.parse(used.result!)).toMatchObject({ source: "project" });
    await sessions.close(task.id);
  });

  it("path 5 auto-fix：只挂 system 层解析出的凭证目录，审计 result.source 为 system", async () => {
    const store = await seedWorld({ targetKind: "system" });
    const runner = decidingRunner();

    await deciderFor(store, runner).decide(decisionInput());

    expect(promptCall(runner)!.volumeMounts).toContainEqual(expect.objectContaining({
      source: `/host/credentials/${CREDENTIAL_ID}`,
      destination: "/run/secrets/codex-home",
    }));
    expect(promptCall(runner)!.volumeMounts)
      .not.toContainEqual(expect.objectContaining({ source: "/host/claude-home" }));
    const used = (await store.listAuditEvents({ projectId: PROJECT_ID }))
      .find((event) => event.action === "credential_used")!;
    expect(JSON.parse(used.result!)).toMatchObject({ source: "system", agent: "codex" });
  });
});

// =================================================================== L3b

describe("L3b 路径 6 × enforce 命中：刻意零条凭证挂载（与 L3a 相反）", () => {
  /**
   * `reconciliation.ts` 的 `credentialLessInjection = { credentialId: "" }` 与
   * `credentialInjection: {}`、对账时忽略 `credentialAxisDestinations(config)`
   * 是同一段刻意设计：「对凭证轴不作任何主张」。对账没有 task.agent、也没有本次解析
   * 结果，填任何一条凭证都是编造；而不排除凭证轴的话，worker 按收窄期望建出的在途
   * 容器会被对账判 mismatch，重建成三份全局凭证全挂的形态——凭证边界在重启时被绕开。
   *
   * 因此这一格断言的是「零条凭证挂载 + 凭证轴被显式排除」。若后人删掉
   * `ignoredMountDestinations`，下面第三条断言必须变红。
   */
  it("零条凭证挂载、凭证轴整条排除、标签原样写回", async () => {
    const store = await lifecycleStore(await seedWorld());
    const runner = reconcileRunner({ "ci-agent.credential-id": CREDENTIAL_ID });
    const config = baseConfig();

    await reconcileOpenMergeRequestLifecycles({ store, runner, config });

    const call = ensureCall(runner)!;
    expect(call.volumeMounts.filter((mount) => mount.source.startsWith("/host/credentials"))).toEqual([]);
    expect(call.volumeMounts.filter((mount) => mount.destination === "/run/secrets/codex-home")).toEqual([]);
    expect(call.ignoredMountDestinations).toEqual(["/run/ci-agent-tools", ...credentialAxisDestinations(config)]);
    // 标签必须原样写回，否则 persistentContainerMismatchReason 逐键比对会把每个带
    // 凭证标签的容器判为 mismatch，每次重启全量重建。
    expect(call.labels).toMatchObject({ "ci-agent.credential-id": CREDENTIAL_ID });
  });

  it("L6：credential_used 带 origin:container_label 且没有 source 键", async () => {
    const store = await lifecycleStore(await seedWorld());
    const runner = reconcileRunner({ "ci-agent.credential-id": CREDENTIAL_ID });

    await reconcileOpenMergeRequestLifecycles({
      store,
      runner,
      config: baseConfig(),
    });

    const used = (await store.listAuditEvents({ projectId: PROJECT_ID }))
      .find((event) => event.action === "credential_used")!;
    expect(used.credentialId).toBe(CREDENTIAL_ID);
    const result = JSON.parse(used.result!);
    // P4-1 的聚合据此把本路径与四条解析路径分开：origin 存在 = 无 source 键。
    expect(result).toMatchObject({ origin: "container_label", ownerUsername: "alice", method: "oauth" });
    expect(result).not.toHaveProperty("source");
  });
});

// ==================================================================== L4

describe("L4 六路径 × enforce denied", () => {
  it("path 1 创建闸门：BLOCKED_CREDENTIAL_SCOPE 记录任务且不入队", async () => {
    const store = await seedWorld({ bind: false });

    const result = await launchGateFor(store).preflight(launchIntent());

    expect(result.admit).toBe(false);
    const tasks = await store.listTasks();
    expect(tasks).toHaveLength(1);
    expect(tasks[0]!.status).toBe("BLOCKED_CREDENTIAL_SCOPE");
    // 记录任务从第一次写入就是终态：PENDING 会被 reclaim 扫回队列并真的跑起来。
    expect(await store.listRecoverableProcessTasks(new Date().toISOString())).toEqual([]);
    expect(result.admit === false && result.noteText).not.toContain("team-label");
  });

  it("path 2 worker：落 BLOCKED_CREDENTIAL_SCOPE + 审计 + 通用文案备注", async () => {
    const store = await seedWorld({ bind: false });
    const runner = promptRunner();

    const { task } = await runWorker(store, runner);

    expect(runner.executePrompt).not.toHaveBeenCalled();
    expect(task.status).toBe("BLOCKED_CREDENTIAL_SCOPE");
    expect(task.errorMessage).toContain("未找到可用凭证");
    // errorMessage 经终态备注外泄给项目 REPORTER+：既不得带 label，也不得带具体拒因。
    expect(task.errorMessage).not.toContain("team-label");
    expect(task.errorMessage).not.toContain("no_binding");
    const denied = (await store.listAuditEvents({ taskId: task.id }))
      .find((event) => event.action === "credential_denied")!;
    expect(JSON.parse(denied.result!)).toMatchObject({ reason: "no_binding" });
    // 具体拒因仍在日志里，运维查得到。
    expect((await store.getLogs(task.id)).map((log) => log.message).join("\n")).toContain("no_binding");
  });

  it("path 3 session attach：抛 SessionCredentialDeniedError 且不起容器", async () => {
    const store = await seedWorld({ bind: false });
    const task = await store.createTask({ ...sessionTaskInput(), containerId: "ci-agent-mr-123-45" });
    const runner = interactiveRunner();
    const deps = gateDeps(store, createCredentialResolverCache());
    const sessions = new SessionManager(
      store,
      baseConfig(),
      runner,
      undefined,
      undefined,
      createCredentialScopeGateRunner(deps),
    );

    const error = await sessions.open(task).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(SessionCredentialDeniedError);
    expect((error as SessionCredentialDeniedError).reason).toBe("no_credential_bound");
    expect((error as SessionCredentialDeniedError).userMessage).not.toContain("team-label");
    expect(runner.startInteractive).not.toHaveBeenCalled();
    await expect(store.getSession(task.id)).resolves.toMatchObject({ status: "CLOSED" });
  });

  it("path 4 session OAuth：socket 以 4409 no_credential_bound 关闭", async () => {
    const store = await seedWorld({ bind: false });
    const task = await store.createTask(sessionTaskInput());
    const runner = { startInteractive: vi.fn(() => new FakeInteractiveProcess()) } as unknown as DockerAgentRunner;
    const deps = gateDeps(store, createCredentialResolverCache());
    const sessions = new SessionManager(
      store,
      oauthConfig(),
      runner,
      undefined,
      undefined,
      createCredentialScopeGateRunner(deps),
    );

    await sessions.open(task);
    const socket = new FakeSocket();
    await sessions.attach(task.id, oauthUser(1, "alice"), socket as never);

    expect(socket.close).toHaveBeenCalledWith(4409, "no_credential_bound");
    expect(runner.startInteractive).not.toHaveBeenCalled();
  });

  it("path 5 auto-fix：shouldFix 为假，拒因不进 reason 字符串", async () => {
    const store = await seedWorld({ bind: false });
    const runner = decidingRunner();

    const decision = await deciderFor(store, runner).decide(decisionInput());

    expect(runner.executePrompt).not.toHaveBeenCalled();
    expect(decision).toMatchObject({ shouldFix: false, reason: "credential scope denied" });
    expect(decision.reason).not.toContain("no_binding");
  });

  it("L4-6a path 6：标签不可读（单次）→ 跳过重建并计入 skipped", async () => {
    const store = await lifecycleStore(await seedWorld());
    const runner = {
      ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-45"),
      containerLaunch: vi.fn(async () => {
        throw new Error("docker unreachable");
      }),
    } as unknown as DockerAgentRunner;
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    await reconcileOpenMergeRequestLifecycles({
      store,
      runner,
      config: baseConfig(),
      logger,
    });

    expect(runner.ensurePersistentContainer).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(expect.anything(), expect.stringContaining("共跳过 1 个"));
    // 单条不触发批量降级。
    expect(logger.error).not.toHaveBeenCalled();
  });

  it.each([
    ["disabled", { disabledReason: "owner_blocked" }],
    ["missing", undefined],
  ] as const)("L4-6b path 6：凭证 %s → 不拉起，lifecycle 行与标签保持原值", async (_name, patch) => {
    const store = await lifecycleStore(await seedWorld());
    if (patch) await store.updateCredential(CREDENTIAL_ID, patch);
    else await store.deleteCredential(CREDENTIAL_ID);
    const runner = reconcileRunner({ "ci-agent.credential-id": CREDENTIAL_ID });
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    await reconcileOpenMergeRequestLifecycles({
      store,
      runner,
      config: baseConfig(),
      logger,
    });

    // 「启动期不拉起」而非「停用」：容器仍以 stopped 状态带着标签留在宿主上。
    expect(runner.ensurePersistentContainer).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalled();
    const lifecycle = await store.getMergeRequestLifecycle(PROJECT_ID, 45);
    expect(lifecycle?.containerId).toBe("ci-agent-mr-123-45");
    expect(lifecycle?.status).toBe("OPEN");
  });

  // L4-6c 连续 3 次读标签抛错 → 整轮降级为 legacy 重建：由
  // `tests/reconciliation.test.ts` 的 "falls back to the legacy rebuild for the
  // whole round when labels are unreadable in bulk" 逐字覆盖（含 3 次 inspect、
  // 2 次无凭证标签重建、「批量不可读」错误日志）。
});

// ==================================================================== L5

describe("L5 路径 5（auto-fix）只查 system 层", () => {
  it("enforce：项目层绑定存在也不命中", async () => {
    // 该路径没有触发者身份，project 层的绑定从来没有人授权它使用。
    const store = await seedWorld({ targetKind: "project" });
    const runner = decidingRunner();
    const listSpy = vi.spyOn(store, "listCredentialBindingsForTargets");

    const decision = await deciderFor(store, runner).decide(decisionInput());

    expect(listSpy).toHaveBeenCalledWith([{ targetKind: "system" }]);
    // enforce 下拒绝，且没有用上那条 project 凭证。
    expect(decision.shouldFix).toBe(false);
    expect(promptCall(runner)?.volumeMounts ?? [])
      .not.toContainEqual(expect.objectContaining({ source: `/host/credentials/${CREDENTIAL_ID}` }));
    vi.restoreAllMocks();
  });
});

// ==================================================================== L6

describe("L6 一次解析的 source 在 payload / 审计 / 日志三处一致", () => {
  it("worker 路径：三处同为 project 层", async () => {
    const store = await seedWorld();
    const runner = promptRunner();

    const { task } = await runWorker(store, runner);

    const payloadSource =
      (task.payload as { providerResolved?: { source?: string } }).providerResolved?.source;
    const used = (await store.listAuditEvents({ taskId: task.id }))
      .find((event) => event.action === "credential_used")!;
    const auditSource = JSON.parse(used.result!).source;
    // 归属日志是中文的（credentialAttributionLogLine），层名经 SOURCE_LABELS 映射，
    // 所以这里比的是「project → 项目」这条映射的结果，而不是字面量 source。
    const attributionLog = (await store.getLogs(task.id))
      .map((log) => log.message)
      .find((message) => message.startsWith("使用凭证："))!;

    expect(payloadSource).toBe("project");
    expect(auditSource).toBe("project");
    expect(attributionLog).toContain(credentialSourceLabel("project"));
    // 归属日志带 label（凭证名称），但绝不带 owner——不 @ 归属人、不向 MR 参与者
    // 广播绑定人是谁。
    expect(attributionLog).toContain("team-label");
    expect(attributionLog).not.toContain("alice");
    expect(attributionLog).not.toContain("@");
  });
});
