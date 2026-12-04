import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { InMemoryStore, type CreateTaskInput } from "../apps/server/src/store.ts";
import { createCopilotCredentialDelivery } from "../apps/server/src/credential-delivery.ts";
import { createProxyTaskTokenService, type ProxyTaskTokenService } from "../apps/server/src/proxy-task-token.ts";
import { Worker } from "../apps/server/src/worker.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import type { DockerAgentRunner, RunnerEvents } from "../packages/runner/src/index.ts";

let workDir: string;

beforeEach(async () => {
  workDir = await mkdtemp(path.join(tmpdir(), "proxy-task-token-worker-"));
  // Launch resolution exchanges the stored GitHub token for a Copilot bearer
  // before it commits to the copilot route; without this the route degrades to
  // native with `copilot_token_invalid` and nothing is ever issued.
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/copilot_internal/v2/token")) {
      return Response.json({ token: "copilot-bearer", expires_at: Math.floor(Date.now() / 1000) + 1800 });
    }
    throw new Error(`unexpected request: ${url}`);
  }));
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(workDir, { recursive: true, force: true });
});

/** The credential file resolveProviderForLaunch requires before it routes to copilot. */
async function connectCopilot(): Promise<string> {
  const dir = path.join(workDir, "providers");
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, "github-copilot.json"),
    JSON.stringify({ githubToken: "gh-token", login: "octocat", connectedAt: new Date().toISOString() }),
    "utf8",
  );
  return dir;
}

function createConfig(overrides: Partial<AppConfig> = {}): AppConfig {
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
    providerProxyToken: "proxy-token-1",
    ...overrides,
  };
}

function createTaskInput(overrides: Partial<CreateTaskInput> = {}): CreateTaskInput {
  return {
    trigger: "SESSION_ASK",
    project: {
      id: 123,
      pathWithNamespace: "group/project",
      webUrl: "https://gitlab.example/group/project",
      defaultBranch: "main",
    },
    agent: "codex",
    command: { kind: "ask", message: "status?" },
    payload: { object_kind: "note" },
    ...overrides,
  };
}

function copilotAttribution(credentialId = "cred_1") {
  return async () => ({
    credentialId,
    ownerUsername: "carol",
    label: "seed",
    source: "project" as const,
    method: "copilot" as const,
  });
}

async function seedCopilotCredential(store: InMemoryStore): Promise<void> {
  await store.createCredential({
    id: "cred_1",
    method: "copilot",
    label: "seed",
    ownerGitlabUserId: 1,
    ownerUsername: "carol",
    encryptedMaterial: Buffer.from("ciphertext"),
  });
}

interface RunOptions {
  provider?: "copilot" | "default";
  attribute?: boolean;
  runnerExitCode?: number;
  runnerEvents?: (events: RunnerEvents, token: string | undefined) => Promise<void> | void;
  throwFromRunner?: (token: string | undefined) => Error;
  spy?: boolean;
}

async function runTask(options: RunOptions = {}) {
  const store = new InMemoryStore();
  await seedCopilotCredential(store);
  const providerAuthDir = await connectCopilot();
  const proxyTaskTokens = createProxyTaskTokenService(store);
  const issue = vi.spyOn(proxyTaskTokens, "issue");
  const revoke = vi.spyOn(proxyTaskTokens, "revoke");
  const createProxyTaskToken = vi.spyOn(store, "createProxyTaskToken");
  const createAuditEvent = vi.spyOn(store, "createAuditEvent");

  const task = await store.createTask(createTaskInput({
    ...(options.provider !== "default"
      ? { payload: { object_kind: "note", providerRequest: { provider: "copilot" } } }
      : {}),
  }));

  // The plaintext is only knowable after issue() runs, so the runner stub reads
  // it back off the spy at execution time.
  const issuedToken = () => issue.mock.results[0]?.value as Promise<{ token: string }> | undefined;
  let plaintext: string | undefined;

  const runner = {
    checkAuth: vi.fn(async () => 0),
    executePrompt: vi.fn(async (_options: unknown, events: RunnerEvents) => {
      plaintext = (await issuedToken())?.token;
      await options.runnerEvents?.(events, plaintext);
      if (options.throwFromRunner) {
        throw options.throwFromRunner(plaintext);
      }
      return options.runnerExitCode ?? 0;
    }),
  } as unknown as DockerAgentRunner;

  const worker = new Worker(
    store,
    createConfig({ providerAuthDir }),
    runner,
    undefined,
    {
      // The production path (1.6 C2b): the worker takes the delivery index.ts builds over the token service.
      credentialDelivery: createCopilotCredentialDelivery({ tokens: proxyTaskTokens, config: createConfig({ providerAuthDir }) }),
      // Without an attribution credentialId is never stamped and the issuing
      // hook has nothing to key off.
      ...(options.attribute === false
        ? {}
        : { resolveCredentialAttribution: copilotAttribution() }),
    },
  );

  await worker.processTask(task.id);
  return { store, task, issue, revoke, createProxyTaskToken, createAuditEvent, plaintext: () => plaintext };
}

describe("worker per-task proxy token issuance", () => {
  it("issues exactly once under enforce and writes no extra audit event", async () => {
    const run = await runTask();

    expect(run.issue).toHaveBeenCalledTimes(1);
    expect(run.createProxyTaskToken).toHaveBeenCalledTimes(1);
    // 签发不是一次「凭证使用」：使用已由盖印处的 recordCredentialUsedAudit 记过。
    // 再写一条会让任何按 action 计数的聚合对 copilot 任务翻倍。
    const usedEvents = run.createAuditEvent.mock.calls.filter(([input]) => input.action === "credential_used");
    expect(usedEvents).toHaveLength(1);
  });

  it("revokes the task's tokens when the run finishes", async () => {
    const run = await runTask();

    expect(run.revoke).toHaveBeenCalledWith({ taskId: run.task.id });
    const issued = await (run.issue.mock.results[0]!.value as Promise<{ tokenHash: string }>);
    expect((await run.store.getProxyTaskToken(issued.tokenHash))?.revokedAt).toBeDefined();
  });
});

// consolidation-plan-2026-11「1.6 的 MR 拆分」C2: the worker issues and revokes through the credential delivery it is
// handed (index.ts hands in the one built over the same token service); the same calls reach the same service.
describe("worker per-task proxy token issuance through the credential delivery (1.6 C2)", () => {
  it("issues once and revokes the task's tokens through a handed-in delivery, with no token service handed in", async () => {
    const run = await runTask();

    expect(run.issue).toHaveBeenCalledTimes(1);
    expect(run.issue.mock.calls[0]![0]).toMatchObject({ taskId: run.task.id, credentialId: expect.any(String) });
    expect(run.revoke).toHaveBeenCalledWith({ taskId: run.task.id });
    const issued = await (run.issue.mock.results[0]!.value as Promise<{ tokenHash: string }>);
    expect((await run.store.getProxyTaskToken(issued.tokenHash))?.revokedAt).toBeDefined();
  });
});

describe("worker per-task proxy token redaction", () => {
  it("masks the token in normal runner log lines", async () => {
    const run = await runTask({
      runnerEvents: (events, token) => {
        events.onStdout(`printenv said ${token}\n`);
      },
    });

    const logs = (await run.store.getLogs(run.task.id)).map((log) => log.message);
    const plaintext = run.plaintext();
    expect(plaintext).toBeDefined();
    expect(logs.some((message) => message.includes(plaintext!))).toBe(false);
    expect(logs.some((message) => message.includes("printenv said"))).toBe(true);
  });

  it("masks the token in the failure hint distilled from a non-zero exit", async () => {
    const run = await runTask({
      runnerExitCode: 1,
      runnerEvents: (events, token) => {
        // An opencode error frame — one of the shapes extractRunnerFailureHint
        // actually recognises. A plain line would be dropped and the assertion
        // would pass vacuously.
        events.onStdout(`${JSON.stringify({
          type: "error",
          error: { data: { message: `upstream rejected key ${token}` } },
        })}\n`);
      },
    });

    // errorMessage 会经终态状态备注写回 GitLab（项目 REPORTER+ 可见），
    // 泄露面比日志表更宽——失败路径必须同样脱敏。
    const updated = await run.store.getTask(run.task.id);
    expect(updated?.status).toBe("FAILED");
    expect(updated?.errorMessage).not.toContain(run.plaintext()!);
  });

  it("masks the token in a thrown error's message", async () => {
    const run = await runTask({
      throwFromRunner: (token) => new Error(`docker run failed: --env PROXY=${token}`),
    });

    const updated = await run.store.getTask(run.task.id);
    expect(updated?.status).toBe("FAILED");
    expect(updated?.errorMessage).toContain("docker run failed");
    expect(updated?.errorMessage).not.toContain(run.plaintext()!);
  });
});

describe("worker cancellation revokes before stopping the container", () => {
  it("revokes ahead of runner.cancelTask", async () => {
    const store = new InMemoryStore();
    const order: string[] = [];
    const proxyTaskTokens: ProxyTaskTokenService = {
      issue: vi.fn(),
      resolve: vi.fn(),
      revoke: vi.fn(async () => {
        order.push("revoke");
        return 1;
      }),
    } as unknown as ProxyTaskTokenService;
    const runner = {
      cancelTask: vi.fn(async () => {
        order.push("cancelTask");
      }),
    } as unknown as DockerAgentRunner;
    const task = await store.createTask(createTaskInput());
    await store.updateTask(task.id, { status: "RUNNING" });
    const worker = new Worker(store, createConfig(), runner, undefined, {
      credentialDelivery: createCopilotCredentialDelivery({ tokens: proxyTaskTokens, config: createConfig() }),
    });

    // cancelRunningTask is private and has ~10 internal call sites (lifecycle
    // closed, generation changed, stale plan, ...); reaching it through any one
    // of them would test that path's preconditions rather than the ordering.
    await (worker as unknown as {
      cancelRunningTask(taskId: string, errorMessage: string): Promise<boolean>;
    }).cancelRunningTask(task.id, "Merge request lifecycle is closed");

    expect(order).toEqual(["revoke", "cancelTask"]);
  });
});
