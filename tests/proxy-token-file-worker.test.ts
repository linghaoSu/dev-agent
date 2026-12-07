import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { InMemoryStore, type CreateTaskInput } from "../apps/server/src/store.ts";
import { createCopilotCredentialDelivery } from "../apps/server/src/credential-delivery.ts";
import { createProxyTaskTokenService } from "../apps/server/src/proxy-task-token.ts";
import { PROXY_TOKEN_DIR } from "../apps/server/src/proxy-token-file.ts";
import { Worker } from "../apps/server/src/worker.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import type { DockerAgentRunner, RunnerEvents } from "../packages/runner/src/index.ts";

let workDir: string;

beforeEach(async () => {
  workDir = await mkdtemp(path.join(tmpdir(), "proxy-token-file-worker-"));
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

function createTaskInput(overrides: Partial<CreateTaskInput> = {}): CreateTaskInput {
  return {
    trigger: "SESSION_ASK",
    project: {
      id: 123,
      pathWithNamespace: "group/project",
      webUrl: "https://gitlab.example/group/project",
      defaultBranch: "main",
    },
    agent: "claude",
    command: { kind: "ask", message: "status?" },
    payload: {
      object_kind: "note",
      providerRequest: { provider: "copilot" },
      // 盖印前的预解析快照：taskProxyTokenExpected 就是从它读出「本次有 copilot 凭证」。
      providerPreResolved: {
        agent: "claude",
        resolvedAt: new Date().toISOString(),
        credentialId: "cred_1",
        method: "copilot",
      },
    },
    ...overrides,
  };
}

/** claude → ANTHROPIC_AUTH_TOKEN，codex → OPENAI_API_KEY。 */
const TOKEN_ENV_KEY = { claude: "ANTHROPIC_AUTH_TOKEN", codex: "OPENAI_API_KEY" } as const;

interface RunOptions {
  agent?: "claude" | "codex";
  /** 预解析快照上的凭证 method；非 copilot ⇒ 本次不经代理。 */
  credentialMethod?: "copilot" | "oauth" | "apikey";
  /** 不写 providerPreResolved：首次启动时盖印与快照都还不存在。 */
  withoutPreResolved?: boolean;
  /** undefined ⇒ 镜像不带 label（旧镜像）。 */
  imageLabel?: string;
  /** 模拟镜像尚未落到本地。 */
  imageIdMissing?: boolean;
  imageLabelsThrows?: boolean;
  /** 走 retained 容器路径。 */
  containerId?: string;
  staticProxyToken?: string | undefined;
  credentialsRootHost?: string | undefined;
  /** 写进 providerAuthDir/models.json 的原生模型偏好。 */
  models?: Record<string, { model?: string; effort?: string }>;
}

async function runTask(options: RunOptions = {}) {
  const agent = options.agent ?? "claude";
  const credentialMethod = options.credentialMethod ?? "copilot";
  const store = new InMemoryStore();
  await store.createCredential({
    id: "cred_1",
    method: credentialMethod === "copilot" ? "copilot" : credentialMethod,
    ...(credentialMethod === "copilot" ? {} : { agent }),
    label: "seed",
    ownerGitlabUserId: 1,
    ownerUsername: "carol",
    encryptedMaterial: Buffer.from("ciphertext"),
  });
  const providerAuthDir = await connectCopilot();
  if (options.models) {
    await writeFile(path.join(providerAuthDir, "models.json"), JSON.stringify(options.models), "utf8");
  }
  const credentialsRoot = path.join(workDir, "credentials");
  const proxyTaskTokens = createProxyTaskTokenService(store);

  const config = {
    port: 8787,
    publicBaseUrl: "http://localhost:8787",
    gitlabUrl: "https://gitlab.example",
    gitlabToken: "token",
    botUsername: "labmate",
    agentGitUserName: "bot",
    agentGitUserEmail: "bot@example.com",
    ignoredUsers: [],
    mrAutoFixEnabled: false,
    defaultAgent: "claude",
    runnerImage: "runner:latest",
    workspaceRoot: path.join(workDir, "ws"),
    defaultBranch: "main",
    providerAuthDir,
    credentialsRoot,
    ...("staticProxyToken" in options
      ? (options.staticProxyToken ? { providerProxyToken: options.staticProxyToken } : {})
      : { providerProxyToken: "static-proxy-token" }),
    ...("credentialsRootHost" in options
      ? (options.credentialsRootHost ? { credentialsRootHost: options.credentialsRootHost } : {})
      : { credentialsRootHost: "/host/credentials" }),
  } as unknown as AppConfig;

  const task = await store.createTask(createTaskInput({
    agent,
    payload: {
      object_kind: "note",
      providerRequest: { provider: "copilot" },
      ...(options.withoutPreResolved ? {} : {
        providerPreResolved: {
          agent,
          resolvedAt: new Date().toISOString(),
          credentialId: "cred_1",
          method: credentialMethod,
        },
      }),
    },
  }));
  if (options.containerId) {
    await store.updateTask(task.id, { containerId: options.containerId });
  }

  let launched: { env: Record<string, string>; volumeMounts: Array<{ source: string; destination: string }> } | undefined;
  let authChecked: { env: Record<string, string>; volumeMounts: Array<{ source: string; destination: string }> } | undefined;
  const execute = async (launchOptions: unknown, _events: RunnerEvents) => {
    launched = launchOptions as typeof launched;
    return 0;
  };
  const imageLabels = vi.fn(async () => {
    if (options.imageLabelsThrows) throw new Error("docker down");
    return options.imageLabel === undefined ? {} : { "io.dev-agent.runner.proxy-token-file": options.imageLabel };
  });
  const imageId = vi.fn(async () => (options.imageIdMissing ? undefined : "sha256:abc"));
  const checkAuth = vi.fn(async (authOptions: unknown) => {
    authChecked = authOptions as typeof authChecked;
    return 0;
  });
  const runner = {
    checkAuth,
    imageId,
    imageLabels,
    executePrompt: vi.fn(execute),
    executePromptInContainer: vi.fn(execute),
  } as unknown as DockerAgentRunner;

  const worker = new Worker(store, config, runner, undefined, {
    // The production path (1.6 C2b): a delivery over the token service, built with the worker's own config so the file
    // lands where the mount expects it.
    credentialDelivery: createCopilotCredentialDelivery({ tokens: proxyTaskTokens, config }),
    resolveCredentialAttribution: async () => ({
      credentialId: "cred_1",
      ownerUsername: "carol",
      label: "seed",
      source: "project" as const,
      method: credentialMethod,
    }),
  });

  await worker.processTask(task.id);
  const logs = (await store.getLogs(task.id)).map((log) => log.message);
  return {
    store,
    task,
    agent,
    config,
    credentialsRoot,
    imageId,
    imageLabels,
    logs,
    launched: () => launched!,
    authChecked: () => authChecked,
  };
}

const tokenMount = (run: { launched: () => { volumeMounts: Array<{ source: string; destination: string }> } }) =>
  run.launched().volumeMounts.find((mount) => mount.destination === "/run/ci-agent/proxy-token");

describe("worker proxy token file delivery (#82 P3-3)", () => {
  for (const agent of ["claude", "codex"] as const) {
    it(`mounts the token file and keeps the plaintext out of the container env (${agent})`, async () => {
      const run = await runTask({ agent, imageLabel: "1" });

      const env = run.launched().env;
      expect(env).not.toHaveProperty(TOKEN_ENV_KEY[agent]);
      expect(env.CI_AGENT_PROXY_TOKEN_FILE).toBe("/run/ci-agent/proxy-token");
      expect(env.CI_AGENT_PROXY_TOKEN_ENV).toBe(TOKEN_ENV_KEY[agent]);
      expect(tokenMount(run)).toMatchObject({
        source: expect.stringContaining(`/host/credentials/${PROXY_TOKEN_DIR}/`) as unknown as string,
        readOnly: true,
      });
      // 文件交付下令牌不出现在任何 docker 参数里。
      expect(JSON.stringify(run.launched())).not.toContain("proxy_");
      if (agent === "claude") {
        const probe = run.authChecked();
        expect(probe?.volumeMounts).toContainEqual(tokenMount(run));
        expect(probe?.env.CI_AGENT_PROXY_TOKEN_FILE).toBe("/run/ci-agent/proxy-token");
        expect(probe?.env).not.toHaveProperty(TOKEN_ENV_KEY[agent]);
      } else {
        expect(run.authChecked()).toBeUndefined();
      }
    });

    it(`passes the per-task token by env for retained containers, with no token mount (${agent})`, async () => {
      const run = await runTask({ agent, imageLabel: "1", containerId: "ci-agent-mr-123-7" });

      const env = run.launched().env;
      expect(env[TOKEN_ENV_KEY[agent]]).toBeDefined();
      expect(env[TOKEN_ENV_KEY[agent]]).not.toBe("static-proxy-token");
      expect(env).not.toHaveProperty("CI_AGENT_PROXY_TOKEN_FILE");
      expect(tokenMount(run)).toBeUndefined();
      // retained ⇒ 交付方式恒为 env，根本不必探测镜像。
      expect(run.imageLabels).not.toHaveBeenCalled();
    });
  }

  it("falls back to env injection on an image without the capability label, and says so once", async () => {
    for (const options of [{}, { imageIdMissing: true }, { imageLabelsThrows: true }] as RunOptions[]) {
      const run = await runTask(options);

      expect(run.launched().env.ANTHROPIC_AUTH_TOKEN).toBeDefined();
      expect(run.launched().env).not.toHaveProperty("CI_AGENT_PROXY_TOKEN_FILE");
      expect(tokenMount(run)).toBeUndefined();
      // 任务照常跑完，不是 FAILED。
      expect((await run.store.getTask(run.task.id))?.status).toBe("COMPLETED");
    }
    const probed = await runTask({});
    expect(probed.logs.some((message) => message.includes("lacks proxy token file support"))).toBe(true);
  });

  it("首次启动（无预解析快照）下 enforce 的 copilot 任务仍拿到任务级令牌", async () => {
    // #82 P3-4 与 P3-3 的集成点：enforce 下路由的依据是本次解析出的 method，
    // 「本次签得出令牌」必须同源。只读盖印/快照的话，首次启动时它恒为 false——
    // 任务既拿不到任务级令牌，又会在没有静态令牌时被路由前置校验直接拒掉。
    const run = await runTask({ withoutPreResolved: true, imageLabel: "1" });

    expect(run.launched().env).not.toHaveProperty("ANTHROPIC_AUTH_TOKEN");
    expect(run.launched().env.CI_AGENT_PROXY_TOKEN_FILE).toBe("/run/ci-agent/proxy-token");
    expect(tokenMount(run)).toBeDefined();
    expect(run.logs.some((message) => message.includes("Issued per-task Copilot proxy token"))).toBe(true);

    // 没有部署级静态令牌时同样成立：本次签得出，所以路由不该拒绝。
    const noStatic = await runTask({ withoutPreResolved: true, imageLabel: "1", staticProxyToken: undefined });
    expect(noStatic.launched().env.CI_AGENT_PROXY_TOKEN_FILE).toBe("/run/ci-agent/proxy-token");
    expect((await noStatic.store.getTask(noStatic.task.id))?.status).toBe("COMPLETED");
  });

  it("ignores non-copilot credentials: no image probe, no fallback log, degradation still armed", async () => {
    // enforce + 已预解析出 oauth 凭证：这条任务不经代理，镜像探测与回退日志都不该
    // 发生（旧镜像上那条日志会把运维引到一条与代理无关的任务上）。
    const run = await runTask({ credentialMethod: "oauth" });

    expect(run.imageId).not.toHaveBeenCalled();
    expect(run.imageLabels).not.toHaveBeenCalled();
    expect(run.logs.some((message) => message.includes("lacks proxy token file support"))).toBe(false);

    // P3-4 后 enforce 下路由的唯一依据是 method：oauth 凭证根本不进 copilot 分支，
    // 因此也不存在「请求了 copilot 又降级」这一步。不变量仍是这条任务不经代理。
    const degraded = await runTask({ credentialMethod: "oauth", staticProxyToken: undefined });
    expect(degraded.logs.some((message) => message.includes("proxy_token_unavailable"))).toBe(false);
    expect(degraded.logs.some((message) => message.includes("falling back to native credentials"))).toBe(false);
    expect(degraded.launched().env).not.toHaveProperty("ANTHROPIC_BASE_URL");
  });

  it("checks native Codex login when a Copilot request resolves to the bound OAuth credential", async () => {
    const run = await runTask({ agent: "codex", credentialMethod: "oauth", staticProxyToken: undefined });

    expect(run.authChecked()).toBeDefined();
    expect(run.launched().env).not.toHaveProperty("OPENAI_API_KEY");
    expect(tokenMount(run)).toBeUndefined();
    expect((await run.store.getTask(run.task.id))?.status).toBe("COMPLETED");
  });

  it("falls back to env when the host credentials root is unset", async () => {
    const run = await runTask({ imageLabel: "1", credentialsRootHost: undefined });

    expect(run.launched().env.ANTHROPIC_AUTH_TOKEN).toBeDefined();
    expect(run.launched().env).not.toHaveProperty("CI_AGENT_PROXY_TOKEN_FILE");
  });

  it("caches the image probe by imageId, and never caches a failed probe", async () => {
    const store = new InMemoryStore();
    await store.createCredential({
      id: "cred_1",
      method: "copilot",
      label: "seed",
      ownerGitlabUserId: 1,
      ownerUsername: "carol",
      encryptedMaterial: Buffer.from("ciphertext"),
    });
    const providerAuthDir = await connectCopilot();
    const config = {
      port: 8787,
      publicBaseUrl: "http://localhost:8787",
      gitlabUrl: "https://gitlab.example",
      gitlabToken: "token",
      botUsername: "labmate",
      agentGitUserName: "bot",
      agentGitUserEmail: "bot@example.com",
      ignoredUsers: [],
      mrAutoFixEnabled: false,
      defaultAgent: "claude",
      runnerImage: "runner:latest",
      workspaceRoot: path.join(workDir, "ws"),
      defaultBranch: "main",
      providerAuthDir,
      credentialsRoot: path.join(workDir, "credentials"),
      credentialsRootHost: "/host/credentials",
      providerProxyToken: "static-proxy-token",
    } as unknown as AppConfig;

    let currentImageId = "sha256:old";
    const imageLabels = vi.fn(async () => ({}));
    const runner = {
      checkAuth: vi.fn(async () => 0),
      imageId: vi.fn(async () => currentImageId),
      imageLabels,
      executePrompt: vi.fn(async () => 0),
      executePromptInContainer: vi.fn(async () => 0),
    } as unknown as DockerAgentRunner;
    const worker = new Worker(store, config, runner, undefined, {
      credentialDelivery: createCopilotCredentialDelivery({ tokens: createProxyTaskTokenService(store), config }),
      resolveCredentialAttribution: async () => ({
        credentialId: "cred_1",
        ownerUsername: "carol",
        label: "seed",
        source: "project" as const,
        method: "copilot" as const,
      }),
    });
    const run = async () => {
      const task = await store.createTask(createTaskInput());
      await worker.processTask(task.id);
      return task.id;
    };

    await run();
    await run();
    // 同一 imageId 只探测一次。
    expect(imageLabels).toHaveBeenCalledTimes(1);
    // 同 tag 指向新镜像后重新探测——运维重建镜像不必重启 server。
    currentImageId = "sha256:new";
    await run();
    expect(imageLabels).toHaveBeenCalledTimes(2);
    // 探测抛错不写缓存，下次任务重新探测。
    currentImageId = "sha256:third";
    imageLabels.mockRejectedValueOnce(new Error("docker down"));
    await run();
    await run();
    expect(imageLabels).toHaveBeenCalledTimes(4);
  });

  it("removes the host token dir once the run finishes", async () => {
    const run = await runTask({ imageLabel: "1" });

    await expect(stat(path.join(run.credentialsRoot, PROXY_TOKEN_DIR, run.task.id))).rejects.toThrow();
  });
});
