import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { createServerApp } from "../apps/server/src/app.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import { patternRedactionEnabled } from "../apps/server/src/credential-redaction.ts";
import {
  createCredentialAttributionResolver,
  createCredentialScopeGateRunner,
  type CredentialGateDependencies,
} from "../apps/server/src/credential-gate.ts";
import {
  createCredentialResolverCache,
  type CredentialResolverGitLab,
} from "../apps/server/src/credential-resolver.ts";
import type { GitLabReporter } from "../apps/server/src/reporter.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import type { TaskQueueAdapter } from "../apps/server/src/task-queue.ts";
import { Worker } from "../apps/server/src/worker.ts";
import type { AgentLog } from "../packages/shared/src/index.ts";
import type { DockerAgentRunner } from "../packages/runner/src/index.ts";
import { createEnforceWorker } from "./helpers/enforce-worker.ts";

/**
 * #82 P2-12：脱敏的**解析链端到端**。
 *
 * 与 `tests/credential-redaction.test.ts`（纯函数）和 `tests/worker.test.ts` 的脱敏
 * 段（`enforceCredentialAttribution()` 桩固定 cred_1）的分工：本文件让「真解析出的
 * 那个凭证」与「被读进 redactor 的那个目录」在同一次运行里对上，这是「换了个凭证就
 * 脱错目录」那类 bug 的唯一防线。
 *
 * 伪 token 一律带 `TESTONLY` 中缀，避免 secret-scanner 误报；长度均 ≥32 字符，
 * 因为 `readCredentialTokenFields` 的 claude 启发式会忽略更短的叶子。
 */

const PROJECT_ID = 123;
const PROJECT_PATH = "group/sub/project";

const TOKEN_A = "codex-TESTONLY-access-token-aaaa-0001";
const TOKEN_B = "codex-TESTONLY-access-token-bbbb-0002";

function baseConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    port: 8787,
    publicBaseUrl: "https://ci-agent.example",
    gitlabUrl: "https://gitlab.example",
    gitlabToken: "glpat-TESTONLY-bot-token-0001",
    botUsername: "labmate",
    agentGitUserName: "dev-agent-bot",
    agentGitUserEmail: "dev-agent@users.noreply.github.com",
    ignoredUsers: [],
    mrAutoFixEnabled: true,
    defaultAgent: "codex",
    runnerImage: "runner:latest",
    workspaceRoot: "/tmp/ci-agent",
    defaultBranch: "main",
    credentialsRootHost: "/host/credentials",
    ...overrides,
  } as AppConfig;
}

async function writeCodexToken(dir: string, value: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "auth.json"), JSON.stringify({ tokens: { access_token: value } }));
}

async function seedTwoCredentials(store: InMemoryStore, credentialsRoot: string): Promise<void> {
  for (const id of ["cred_a", "cred_b"]) {
    await store.createCredential({
      id,
      agent: "codex",
      method: "oauth",
      label: `label-${id}`,
      ownerGitlabUserId: 7,
      ownerUsername: "alice",
      storageDir: id,
    });
  }
  await writeCodexToken(path.join(credentialsRoot, "cred_a"), TOKEN_A);
  await writeCodexToken(path.join(credentialsRoot, "cred_b"), TOKEN_B);
  // 只有 cred_b 绑到本项目：解析必须落到它。
  await store.createCredentialBinding({
    credentialId: "cred_b",
    targetKind: "project",
    targetRef: String(PROJECT_ID),
    boundByUserId: 1,
  });
}

function taskInput() {
  return {
    trigger: "SESSION_ASK" as const,
    project: {
      id: PROJECT_ID,
      pathWithNamespace: PROJECT_PATH,
      webUrl: `https://gitlab.example/${PROJECT_PATH}`,
      defaultBranch: "main",
    },
    agent: "codex" as const,
    command: { kind: "ask" as const, message: "status?" },
    payload: { object_kind: "note" },
    triggerActor: { gitlabUserId: 7, username: "alice" },
  };
}

function gateDeps(store: InMemoryStore): CredentialGateDependencies {
  return {
    store,
    gitlab: {
      getUser: async (id: number) => ({ id, username: "alice", state: "active" }),
      getProjectMemberAll: async () => ({ access_level: 40 }),
      getGroupMemberAll: async () => ({ access_level: 40 }),
    } as unknown as CredentialResolverGitLab,
    cache: createCredentialResolverCache(),
    config: { publicBaseUrl: "https://ci-agent.example" },
  };
}

// ======================================================================= D1

describe("D1 解析结果与脱敏目录的同一性", () => {
  it("enforce 下只脱敏解析命中的 cred_b，cred_a 的值原样保留", async () => {
    // 前置条件：注入必须真的生效（见下方挂载断言），否则 injection 缺省时读的是
    // 全局目录，「cred_b 被脱敏」恒假，用例是装饰。
    const credentialsRoot = await mkdtemp(path.join(tmpdir(), "p2-12-redact-"));
    const store = new InMemoryStore();
    await seedTwoCredentials(store, credentialsRoot);
    const task = await store.createTask(taskInput());
    const runner = {
      checkAuth: vi.fn(async () => 0),
      executePrompt: vi.fn(async (_options: unknown, events: { onStdout(line: string): void }) => {
        events.onStdout(`resolved token ${TOKEN_B}\n`);
        events.onStdout(`other credential token ${TOKEN_A}\n`);
        return 0;
      }),
    } as unknown as DockerAgentRunner;
    const deps = gateDeps(store);
    const config = baseConfig({ credentialsRoot });
    const worker = new Worker(store, config, runner, undefined, {
      credentialScopeGate: createCredentialScopeGateRunner(deps),
      resolveCredentialAttribution: createCredentialAttributionResolver(deps),
    });

    await worker.processTask(task.id);

    // 真的走了注入而不是降级：挂的是 cred_b 的宿主目录。
    const launch = (runner.executePrompt as ReturnType<typeof vi.fn>).mock.calls[0]![0] as {
      volumeMounts: Array<{ source: string }>;
    };
    expect(launch.volumeMounts).toContainEqual(
      expect.objectContaining({ source: "/host/credentials/cred_b" }),
    );

    const messages = (await store.getLogs(task.id)).map((log) => log.message).join("\n");
    expect(messages).not.toContain(TOKEN_B);
    expect(messages).toContain("[REDACTED]");
    // cred_a 的值原样保留，证明读的是**解析出的那个目录**，不是把凭证根整个遍历一遍。
    expect(messages).toContain(TOKEN_A);

    await rm(credentialsRoot, { recursive: true, force: true });
  });
});

// ====================================================================== D2

describe("D2 模式兜底四形态", () => {
  const SHAPES = {
    jwt: `eyJhbGciOiJIUzI1NiJ9.${"a".repeat(30)}.${"b".repeat(30)}`,
    skAnt: `sk-ant-TESTONLY${"c".repeat(24)}`,
    sk: `sk-TESTONLY${"d".repeat(24)}`,
    ghu: `ghu_TESTONLY${"E".repeat(24)}`,
    gho: `gho_TESTONLY${"F".repeat(24)}`,
  } as const;

  async function runWithShapes(patterns: boolean) {
    const store = new InMemoryStore();
    const task = await store.createTask(taskInput());
    const line = Object.values(SHAPES).join(" ");
    const runner = {
      checkAuth: vi.fn(async () => 0),
      executePrompt: vi.fn(async (_options: unknown, events: { onStdout(line: string): void }) => {
        events.onStdout(`agent printed ${line}\n`);
        return 0;
      }),
    } as unknown as DockerAgentRunner;
    const config = baseConfig({ secretPatternRedactionEnabled: patterns });
    expect(patternRedactionEnabled(config)).toBe(patterns);
    await store.setPromptBlocks(task.id, [
      { ordinal: 0, blockId: "manual", contentHash: "hash-original", content: `prompt ${line}` },
    ]);
    // 未设模式即 enforce：用 enforce 夹具种好系统凭证，任务才会真正跑到 agent 输出。
    const worker = await createEnforceWorker(store, config, runner);
    await worker.processTask(task.id);

    return {
      logs: (await store.getLogs(task.id)).map((log) => log.message).join("\n"),
      blocks: (await store.getPromptBlocks(task.id)).map((block) => block.content).join("\n"),
    };
  }

  /**
   * 本组断言 AgentLog 与 PromptBlock 两个面。GitLabContextSnapshot 的模式兜底发生在
   * **写入那一刻**（worker 的 `redactDeep(snapshot, persistRedactorFor([]))`），
   * 运行结束的后置扫描只带值脱敏（`patterns: false`，见 `sweepStoredTaskText` 的
   * 注释）。因此往 store 里直接塞一条快照再跑一次任务是测不到那条路径的——要从
   * `contextProvider` 注入才落在写侧，见下面的 D2d。
   */
  it("开关打开：日志与 prompt block 两个面都无明文", async () => {
    const out = await runWithShapes(true);

    for (const [name, value] of Object.entries(SHAPES)) {
      expect(`${name}:${out.logs}`).not.toContain(value);
      expect(`${name}:${out.blocks}`).not.toContain(value);
    }
    // 非空断言：写进去的那行确实到了这两个面上。
    expect(out.logs).toContain("agent printed");
    expect(out.blocks).toContain("prompt ");
  });

  it("D2b 开关关闭：四形态原样保留（证明上一条的绿来自开关）", async () => {
    const out = await runWithShapes(false);

    for (const value of Object.values(SHAPES)) {
      expect(out.logs).toContain(value);
    }
  });

  // D2c 误伤负例（40 位 commit SHA / `sha512-` integrity / base64 diff）已由
  // `tests/secret-redaction.test.ts` 逐条参数化覆盖，此处不重复实现。

  /**
   * D2d GitLabContextSnapshot 的写侧模式兜底。
   *
   * 触发场景是有人把 `eyJ…` 形状的 JWT 粘进 issue 描述或评论：这段文本没有任何键名
   * 线索，值脱敏器一辈子也不认识它，唯一的防线是 `composePersistRedactor` 里那个
   * `createPatternRedactor()`。快照整条以 JSON blob 落库，漏了就长期留库。
   *
   * 必须经 `contextProvider` 注入而不是预先塞 store：只有 provider 返回的那条快照
   * 才会流过 `redactDeep(snapshot, persistRedactorFor([]))` 这个写侧出口。
   */
  async function runSnapshotWithJwt(patterns: boolean) {
    const store = new InMemoryStore();
    const task = await store.createTask({
      trigger: "ISSUE_ASSIGNED_PLAN" as const,
      project: { id: PROJECT_ID, pathWithNamespace: PROJECT_PATH },
      issue: { iid: 7, title: "Plan rollout", description: "Need a plan.", state: "opened" as const },
      agent: "codex" as const,
      payload: { object_kind: "issue" },
    });
    const snapshot = {
      contextSnapshotId: "ctx-p2-12",
      taskId: task.id,
      trigger: "ISSUE_ASSIGNED_PLAN",
      selector: "issue-plan",
      contextFetchedAt: "2026-08-27T00:05:00.000Z",
      maxItems: 5,
      maxBytes: 1000,
      includedBytes: 24,
      truncated: false,
      omittedItemCount: 0,
      redaction: { applied: false, rules: [] },
      projectId: PROJECT_ID,
      issue: {
        iid: 7,
        title: "Plan rollout",
        description: `有人把 ${SHAPES.jwt} 粘在了描述里。`,
        state: "opened",
        webUrl: `https://gitlab.example/${PROJECT_PATH}/-/issues/7`,
        updatedAt: "2026-08-27T00:00:00.000Z",
      },
      notes: [{ id: 1, author: "bob", body: `顺手再贴一个 ${SHAPES.skAnt}`, createdAt: "2026-08-27T00:01:00.000Z" }],
    };
    const runner = {
      checkAuth: vi.fn(async () => 0),
      executePrompt: vi.fn(async () => 0),
      ensurePersistentContainer: vi.fn(),
      executePromptInContainer: vi.fn(async () => 0),
    } as unknown as DockerAgentRunner;

    await new Worker(
      store,
      baseConfig({ secretPatternRedactionEnabled: patterns }),
      runner,
      undefined,
      {
        workspaceProvider: {
          prepareMergeRequest: vi.fn(),
          prepareIssue: vi.fn(async () => ({ workspacePath: "/tmp/ci-agent/123-issue-7", headSha: "issue-sha" })),
          isWorkspaceDirty: vi.fn(async () => false),
          discardIssueWorkspace: vi.fn(async () => undefined),
        },
        contextProvider: {
          getIssueContext: vi.fn(async () => snapshot as never),
          hasNewerRelevantIssueNote: vi.fn(async () => false),
        },
      } as never,
    ).processTask(task.id);

    const saved = await store.getLatestGitLabContextSnapshotForTask(task.id);
    expect(saved).toBeDefined();
    return JSON.stringify(saved);
  }

  it("D2d 快照写侧：粘在 issue 描述与评论里的密钥形状文本落库前被替换", async () => {
    const saved = await runSnapshotWithJwt(true);

    expect(saved).not.toContain(SHAPES.jwt);
    expect(saved).not.toContain(SHAPES.skAnt);
    // 非空断言：周边散文原样保留，证明脱的是密钥不是整条快照。
    expect(saved).toContain("粘在了描述里");
    expect(saved).toContain("[REDACTED]");
  });

  it("D2e 开关关闭：快照里的两种形态原样保留（证明上一条的绿来自模式兜底）", async () => {
    const saved = await runSnapshotWithJwt(false);

    expect(saved).toContain(SHAPES.jwt);
    expect(saved).toContain(SHAPES.skAnt);
  });
});

// ====================================================================== D3

describe("D3 运行中刷新的 token 不进 GitLab 备注", () => {
  it("在 reporter mock 内即时快照，证明备注文本当时就已脱敏", async () => {
    // 必须在 reporter mock 里就地把文本拼成字符串：InMemoryStore 的日志行是**原地
    // 改写**的，持有 reporter 拿到的那个数组的话，`finally` 阶段的兜底扫描会把它
    // 追认成脱敏后的样子，断言恒真。GitLab 没有这种 undo，这正是本用例的要害。
    const credentialsRoot = await mkdtemp(path.join(tmpdir(), "p2-12-refresh-"));
    const store = new InMemoryStore();
    await seedTwoCredentials(store, credentialsRoot);
    const task = await store.createTask(taskInput());
    const refreshed = "codex-TESTONLY-refreshed-token-9999";
    const runner = {
      checkAuth: vi.fn(async () => 0),
      executePrompt: vi.fn(async (_options: unknown, events: { onStdout(line: string): void }) => {
        // CLI 轮换了 token，然后有人 `cat auth.json`：启动时建的 redactor 不认识这个值。
        await writeCodexToken(path.join(credentialsRoot, "cred_b"), refreshed);
        events.onStdout(`refreshed to ${refreshed}\n`);
        return 0;
      }),
    } as unknown as DockerAgentRunner;
    let notedAtReport = "";
    const reportSuccess = vi.fn(async (_task: unknown, logs: AgentLog[]) => {
      notedAtReport = logs.map((log) => log.message).join("\n");
      return undefined;
    });
    const reporter = {
      reportSuccess,
      reportFailure: vi.fn(async () => undefined),
    } as unknown as GitLabReporter;
    const deps = gateDeps(store);
    const worker = new Worker(
      store,
      baseConfig({ credentialsRoot }),
      runner,
      reporter,
      {
        credentialScopeGate: createCredentialScopeGateRunner(deps),
        resolveCredentialAttribution: createCredentialAttributionResolver(deps),
      },
    );

    await worker.processTask(task.id);

    expect(reportSuccess).toHaveBeenCalledTimes(1);
    // 正向侧非空：带 token 的那一行确实到了 reporter 手上。
    expect(notedAtReport).toContain("refreshed to");
    expect(notedAtReport).not.toContain(refreshed);
    expect((await store.getLogs(task.id)).map((log) => log.message).join("\n")).not.toContain(refreshed);

    await rm(credentialsRoot, { recursive: true, force: true });
  });
});

// ====================================================================== D4

describe("D4 logsForOperatorApi 端到端", () => {
  /**
   * 这条链是两段，不是一段：**写侧** worker 的任务级 redactor 已经把凭证值脱掉了，
   * **读侧** `app.ts` 构造的 `operatorLogRedactor` 只拿部署自己的密钥 + 模式兜底，
   * 刻意不读凭证目录（轮询端点上不做文件 IO）。所以本用例证明的是「写侧已脱敏的
   * 内容经读侧原样输出」和「读侧兜底能接住写侧没见过的形状」两件事——如果有人把
   * 写侧删了，只靠读侧是接不住具名凭证值的。
   */
  async function appWith(store: InMemoryStore, overrides: Partial<AppConfig> = {}) {
    return await createServerApp({
      config: baseConfig(overrides),
      store,
      queue: {
        enqueue: vi.fn(async () => undefined),
        enqueueReportRetry: vi.fn(async () => undefined),
        close: vi.fn(async () => undefined),
      } as unknown as TaskQueueAdapter,
      runner: {} as DockerAgentRunner,
      // enforce 下 createServerApp 强制要求闸门存在（否则一个 enforce 部署
      // 会静默变成什么都不拦的部署）。本文件测的是读侧脱敏，闸门放行即可。
      launchGate: {
        preflight: async () => ({ admit: true as const, payload: {} }),
        resolvePreferredAgent: async () => undefined,
      },
    });
  }

  it("凭证值经写侧脱敏后，读侧输出无明文", async () => {
    const credentialsRoot = await mkdtemp(path.join(tmpdir(), "p2-12-opapi-"));
    const store = new InMemoryStore();
    await seedTwoCredentials(store, credentialsRoot);
    const task = await store.createTask(taskInput());
    const runner = {
      checkAuth: vi.fn(async () => 0),
      executePrompt: vi.fn(async (_options: unknown, events: { onStdout(line: string): void }) => {
        events.onStdout(`leaked ${TOKEN_B}\n`);
        return 0;
      }),
    } as unknown as DockerAgentRunner;
    const deps = gateDeps(store);
    await new Worker(
      store,
      baseConfig({ credentialsRoot }),
      runner,
      undefined,
      {
        credentialScopeGate: createCredentialScopeGateRunner(deps),
        resolveCredentialAttribution: createCredentialAttributionResolver(deps),
      },
    ).processTask(task.id);

    const app = await appWith(store, { credentialsRoot });
    try {
      const body = (await app.inject({ method: "GET", url: `/api/tasks/${task.id}/logs` })).body;
      expect(body).not.toContain(TOKEN_B);
      expect(body).toContain("[REDACTED]");
    } finally {
      await app.close();
    }
    await rm(credentialsRoot, { recursive: true, force: true });
  });

  it("读侧兜底：跨行截断的 JWT 与部署密钥都不出现在响应里", async () => {
    const store = new InMemoryStore();
    const task = await store.createTask(taskInput());
    const jwt = `eyJhbGciOiJIUzI1NiJ9.${"g".repeat(30)}.${"h".repeat(30)}`;
    // 一条 stdout 行被拆成两块写入：读侧 `splitStdout` 会重新拼帧，脱敏必须发生在
    // 拼帧之后，否则跨块的 token 谁也匹配不上。
    await store.addLog(task.id, "stdout", `{"type":"item.completed","item":{"type":"agent_message","text":"bearer ${jwt.slice(0, 20)}`);
    await store.addLog(task.id, "stdout", `${jwt.slice(20)}"}}\n`);
    await store.addLog(task.id, "stderr", "clone https://oauth2:glpat-TESTONLY-bot-token-0001@gitlab.example/x.git");
    await store.updateTask(task.id, { status: "COMPLETED", completedAt: new Date().toISOString() });

    const app = await appWith(store);
    try {
      const body = (await app.inject({ method: "GET", url: `/api/tasks/${task.id}/logs` })).body;
      expect(body).not.toContain(jwt);
      expect(body).not.toContain("glpat-TESTONLY-bot-token-0001");
      expect(body).toContain("[REDACTED]");
    } finally {
      await app.close();
    }
  });
});
