import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { AppConfig } from "../apps/server/src/config.ts";
import { loadConfig } from "../apps/server/src/config.ts";
import type { CredentialScopeGateOutcome } from "../apps/server/src/credential-gate.ts";
import {
  createCodexApiKeyCredentialDelivery,
  createCodexNativeOAuthCredentialDelivery,
  createCopilotCredentialDelivery,
  createCredentialDeliveryRegistry,
  createCustomCredentialDelivery,
} from "../apps/server/src/credential-delivery.ts";
import { moduleTaskHandlers } from "../apps/server/src/modules/index.ts";
import { prepareAxFilesForStage } from "../apps/server/src/runtime/ax/execution/task-files.ts";
import { ensureAxWorkerSandbox, observeAxWorkerExecutionFailure, prepareAxWorkerWorkspace } from "../apps/server/src/runtime/ax/worker-runtime.ts";
import type { ModulePorts } from "../apps/server/src/ports/capability-module.ts";
import * as providerConfig from "../apps/server/src/provider-config.ts";
import { createProxyTaskTokenService } from "../apps/server/src/proxy-task-token.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { createTaskHandlerRegistry } from "../apps/server/src/task-handlers.ts";
import * as workerModule from "../apps/server/src/worker.ts";
import { startAxWorkerTask } from "../apps/server/src/runtime/ax/execution/worker-task-start.ts";
import type { WorkerAxRuntime } from "../apps/server/src/worker.ts";
import type { AxTask } from "../packages/runner/src/ax/client.ts";
import type { DockerAgentRunner } from "../packages/runner/src/index.ts";
import type { GitLabReporter } from "../apps/server/src/reporter.ts";

/**
 * phase2 2.8 N4 through the production factory (createWorkerForQueue → createWorkerPreparationDependencies → the Worker's
 * AX dispatch): on the per-project rollout, a task whose credential row is Copilot or a custom gateway runs on the provider
 * path (runTaskAxProviderAgent), with the per-task token in its env and never the deployment's static token (since N7b, a
 * custom gateway's issued through index.ts's delivery registry, and never its upstream key); without the
 * list nothing changes (the same Copilot task runs on Docker and never reaches either AX entry).
 *
 * Mocked: the AX workspace preparation and both AX agent entries (their own behaviour is tested in ax-task-*.test.ts), and,
 * in the AX cases, the provider launch (providerLaunchForResolved) with the shape provider-config.ts gives these routes.
 * The Worker's routing, credential gate handling, token issuance and dispatch run for real.
 */
const remote = vi.hoisted(() => ({ prepare: vi.fn(), operate: vi.fn(), run: vi.fn(), providerRun: vi.fn(), finish: vi.fn() }));
vi.mock("../apps/server/src/runtime/ax/workspace/ax-task-workspace.ts", () => ({ prepareTaskAxWorkspace: remote.prepare, operateTaskAxWorkspace: remote.operate }));
vi.mock("../apps/server/src/runtime/ax/execution/ax-task-agent.ts", async (original) => ({ ...await original<object>(),
  runTaskAxNativeAgent: remote.run, runTaskAxProviderAgent: remote.providerRun }));
vi.mock("../apps/server/src/provider-config.ts", async (original) => {
  const actual = await original<typeof import("../apps/server/src/provider-config.ts")>();
  return { ...actual, providerLaunchForResolved: vi.fn(actual.providerLaunchForResolved) };
});

// Synthetic placeholders, not real secrets.
const STATIC_PROXY_TOKEN = "synthetic-static-proxy-token";
const UPSTREAM_KEY = "synthetic-upstream-gateway-key";
const PROJECT = { id: 1, pathWithNamespace: "test/ax", webUrl: "https://gitlab.example/test/ax", defaultBranch: "main" };
const WORKSPACE = "/workspace/.ci-agent-runtime/repositories/mr-1";

let root: string | undefined;
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const fn of Object.values(remote)) fn.mockReset();
  vi.mocked(providerConfig.providerLaunchForResolved).mockClear();
  if (root) await rm(root, { recursive: true, force: true });
  root = undefined;
});

const databaseNow = async () => [{ now: new Date() }];

/** The AX runtime stand-in tests/worker-ax.test.ts uses: sandboxes kept in memory, the database clock answered. */
function axRuntime(config: AppConfig): WorkerAxRuntime {
  const sandboxes = new Map<string, AxTask>();
  return { prepareTaskFiles: prepareAxFilesForStage(config), finishWorkspaceWriter: remote.finish, guest: { stopProcess: vi.fn(async () => ({ state: "PROCESS_STATE_EXITED", exitCode: 0 })) },
    db: { $queryRaw: databaseNow }, atespace: "ci-agent", image: "ci-agent-ax-runner:local",
    client: { ensureTask: vi.fn(async (task: AxTask) => {
      if (!sandboxes.has(task.metadata.name)) sandboxes.set(task.metadata.name, { ...task, status: { phase: "Suspended" } });
      return sandboxes.get(task.metadata.name)!;
    }), resumeTask: vi.fn(async (metadata: AxTask["metadata"]) => {
      const task = sandboxes.get(metadata.name)!;
      task.status = { phase: "Running" };
      return task;
    }), waitForReady: vi.fn(async (metadata: AxTask["metadata"]) => ({ metadata })) },
    workspaceConfig: { gitlabUrl: config.gitlabUrl, gitlabToken: "fixture-token", defaultBranch: "main" }, timeoutMs: 1000 } as unknown as WorkerAxRuntime;
}

/** The composition root's registry and createWorkerForQueue, as tests/runner-route-claim.test.ts builds them. */
function productionWorker(store: InMemoryStore, config: AppConfig, runner: DockerAgentRunner, extra: Partial<workerModule.CreateWorkerForQueueInput>) {
  const registry = createTaskHandlerRegistry(moduleTaskHandlers({
    store, config,
    prepareDefaultBranchCheckout: async () => { throw new Error("unused"); },
    log: () => undefined, gitlabClient: () => undefined, enqueueTask: () => undefined, tasks: () => undefined, harvestGitLab: () => undefined,
  }));
  const ax = extra.ax ?? extra.axRollout;
  if (ax) {
    ax.ensureTaskSandbox = (input) => ensureAxWorkerSandbox(ax, store, input);
    ax.prepareMergeRequestWorkspace = (input) => prepareAxWorkerWorkspace(ax, store, input);
    ax.observeExecutionFailure = (input) => observeAxWorkerExecutionFailure(ax, input);
    ax.startTask = (input) => startAxWorkerTask(store, config, ax, input);
  }
  return workerModule.createWorkerForQueue({
    store, config, runner,
    reporter: { reportSuccess: vi.fn(async () => {}), reportFailure: vi.fn(async () => {}) } as unknown as GitLabReporter,
    queue: { enqueue: async () => undefined, enqueueReportRetry: async () => undefined } as never,
    taskHandlers: { registry, ports: {} as ModulePorts },
    ...extra,
  });
}

/** A credential row bound to the project, and the credential gate's allowed outcome for it. */
async function boundCredential(store: InMemoryStore, method: "copilot" | "openai_chat" | "apikey" | "oauth", agent: "codex" | "claude" = "codex") {
  const credentialId = `cred-${method}`;
  await store.createCredential({ id: credentialId, method, ...(method === "apikey" || method === "oauth" ? { agent } : {}), label: "fixture", ownerGitlabUserId: 79, ownerUsername: "owner",
    encryptedMaterial: Buffer.from("synthetic-material") } as never);
  await store.createCredentialBinding({ id: `binding-${method}`, credentialId, runnerAgent: agent, targetKind: "project", targetRef: "1", boundByUserId: 79 });
  const attribution = { credentialId, ownerUsername: "owner", label: "fixture", source: "project" as const, method };
  return {
    resolveCredentialAttribution: async () => attribution,
    // Typed as the gate's own outcome, so every literal (kind, halt, ok, source, method) is checked against it, not widened.
    credentialScopeGate: async (): Promise<CredentialScopeGateOutcome> => ({ kind: "allowed", halt: false, attribution,
      resolution: { ...attribution, ok: true, bindingId: `binding-${method}`, ownerGitlabUserId: 79, exclusions: [] } }),
  };
}

/** The launch provider-config.ts gives these routes (proxy token env key / withheld upstream key), without its network checks. */
function cannedLaunch(route: "copilot" | "custom" | "custom-gateway") {
  vi.mocked(providerConfig.providerLaunchForResolved).mockImplementation(async (): Promise<providerConfig.ProviderLaunchResult> => route === "copilot"
    ? { resolved: { provider: "copilot", requested: "copilot" }, model: "synthetic-copilot-model", preferenceResolved: false, preferenceEffective: false,
        injection: { env: { OPENAI_API_KEY: STATIC_PROXY_TOKEN }, extraArgs: [], proxyTokenEnvKey: "OPENAI_API_KEY",
          codexConfigOverrides: ["model_providers.ci-agent-copilot.base_url=https://bot.example/proxy/copilot"] } }
    : route === "custom"
    ? { resolved: { provider: "custom" }, preferenceResolved: false, preferenceEffective: false, redactSecrets: [UPSTREAM_KEY],
        // A custom gateway launch with no token expected: the upstream key in the env (as before N7b).
        injection: { env: { OPENAI_API_KEY: UPSTREAM_KEY }, codexConfigOverrides: [], extraArgs: [] } }
    // With a token expected (N7a's gateway form): no key yet, the env key named for the Worker to fill after issuing.
    : { resolved: { provider: "custom" }, preferenceResolved: false, preferenceEffective: false, redactSecrets: [UPSTREAM_KEY],
        injection: { env: {}, extraArgs: [], proxyTokenEnvKey: "OPENAI_API_KEY",
          codexConfigOverrides: ["model_providers.ci_agent_custom.base_url=https://bot.example/proxy/gateway/cred-openai_chat/v1"] } });
}

/** `registry`: index.ts's delivery registry (phase2 2.8 N7b); without it the Worker issues for Copilot only, as before. */
async function rolloutRun(method: "copilot" | "openai_chat" | "apikey" | "oauth",
  options: { registry?: boolean; issueFails?: boolean; fix?: boolean; axMain?: boolean; agent?: "codex" | "claude" } = {}) {
  const agent = options.agent ?? "codex";
  root = await mkdtemp(path.join(tmpdir(), "worker-ax-provider-"));
  const home = path.join(root, "auth");
  await mkdir(home);
  await writeFile(path.join(home, "auth.json"), JSON.stringify({ tokens: { access_token: "fixture-access", refresh_token: "fixture-refresh" } }), { mode: 0o600 });
  // The list goes on the loaded config, as tests/runner-route-claim.test.ts gives it: loadConfig would also demand the AX
  // deployment variables (DATABASE_URL, …) that index.ts uses to build the rollout runtime this test hands in itself.
  const config = loadConfig({ GITLAB_URL: "https://gitlab.example", GITLAB_FE_PR_TOKEN: "fixture-token", CODEX_HOME: home, PUBLIC_BASE_URL: "https://bot.example" });
  if (options.axMain) config.runnerBackend = "ax";
  else config.axProjects = ["1"];
  config.providerProxyToken = STATIC_PROXY_TOKEN;
  const store = new InMemoryStore();
  const task = await store.createTask({
    ...(options.fix ? { trigger: "SLASH_FIX", command: { kind: "fix", instruction: "Fixture change", noPlan: true } } : { trigger: "SLASH_REVIEW" }),
    agent, project: PROJECT,
    mergeRequest: { iid: 1, sourceBranch: "feature", targetBranch: "main" }, headSha: "a".repeat(40), payload: {} });
  const credential = await boundCredential(store, method, agent);
  if (method === "apikey" || method === "oauth") {
    const actual = await vi.importActual<typeof providerConfig>("../apps/server/src/provider-config.ts");
    vi.mocked(providerConfig.providerLaunchForResolved).mockImplementation(actual.providerLaunchForResolved);
  } else cannedLaunch(method === "copilot" ? "copilot" : options.registry ? "custom-gateway" : "custom");
  const tokens = createProxyTaskTokenService(store);
  const issue = vi.spyOn(tokens, "issue");
  if (options.issueFails) issue.mockRejectedValue(new Error("synthetic token table outage"));
  remote.prepare.mockImplementation(async (input: { store: InMemoryStore; taskId: string; expectedHeadSha?: string }) => {
    await input.store.updateTask(input.taskId, { workspacePath: WORKSPACE, headSha: input.expectedHeadSha });
    return { workspacePath: WORKSPACE, headSha: input.expectedHeadSha };
  });
  remote.providerRun.mockResolvedValue(0);
  const docker = { executePrompt: vi.fn(), executePromptInContainer: vi.fn(), checkAuth: vi.fn(), ensurePersistentContainer: vi.fn() };
  const worker = productionWorker(store, config, docker as unknown as DockerAgentRunner, {
    // index.ts hands the rollout's AX runtime when RUNNER_AX_PROJECTS is set on a Docker main backend (2.9 R4a).
    ...(options.axMain ? { ax: axRuntime(config) } : { axRollout: axRuntime(config) }),
    ...credential, credentialDelivery: createCopilotCredentialDelivery({ tokens, config }),
    ...(options.registry ? { credentialDeliveries: createCredentialDeliveryRegistry([
      createCopilotCredentialDelivery({ tokens, config }), createCustomCredentialDelivery({ tokens, config }),
      createCodexNativeOAuthCredentialDelivery({ tokens, config }),
      createCodexApiKeyCredentialDelivery({ tokens, config })]) } : {}) });
  await worker.processTask(task.id);
  return { store, task, issue, docker };
}

describe("the Worker's AX dispatch on the rollout (phase2 2.8 N4)", () => {
  it("runs a Copilot credential task on the provider path with its per-task token, never the static one", async () => {
    const { store, task, issue, docker } = await rolloutRun("copilot");

    expect(remote.run).not.toHaveBeenCalled();
    expect(remote.providerRun).toHaveBeenCalledOnce();
    const input = remote.providerRun.mock.calls[0]![0];
    expect(issue).toHaveBeenCalledOnce();
    const issued = await issue.mock.results[0]!.value as { token: string };
    expect(input.options.env.OPENAI_API_KEY).toBe(issued.token);
    expect(JSON.stringify(input.options.env)).not.toContain(STATIC_PROXY_TOKEN);
    // Copilot has no upstream key in its launch to withhold.
    expect(input.withheldSecrets).toEqual([]);
    expect(input).toMatchObject({ taskId: task.id, stage: "initial" });
    expect((await store.getTask(task.id))?.payload).toMatchObject({ providerResolved: { actual: "copilot", credentialId: "cred-copilot" } });
    expect((await store.getLogs(task.id)).map((log) => log.message)).not.toContain("AX native agent differs from the task credential");
    for (const method of Object.values(docker)) expect(method).not.toHaveBeenCalled();
  });

  it("runs a Copilot credential task the same way through the delivery registry (phase2 2.8 N7b)", async () => {
    const { issue } = await rolloutRun("copilot", { registry: true });

    expect(issue).toHaveBeenCalledOnce();
    const issued = await issue.mock.results[0]!.value as { token: string };
    expect(remote.providerRun.mock.calls[0]![0].options.env.OPENAI_API_KEY).toBe(issued.token);
  });

  it("issues a custom gateway task its per-task token through the registry and launches with it, the upstream key withheld (phase2 2.8 N7b)", async () => {
    const { store, task, issue } = await rolloutRun("openai_chat", { registry: true });

    expect(vi.mocked(providerConfig.providerLaunchForResolved).mock.calls[0]![0].taskProxyTokenExpected).toBe(true);
    expect(issue).toHaveBeenCalledOnce();
    expect(issue.mock.calls[0]![0]).toMatchObject({ taskId: task.id, credentialId: "cred-openai_chat" });
    const issued = await issue.mock.results[0]!.value as { token: string };
    expect(remote.providerRun).toHaveBeenCalledOnce();
    const input = remote.providerRun.mock.calls[0]![0];
    expect(input.options.env.OPENAI_API_KEY).toBe(issued.token);
    expect(JSON.stringify(input.options)).not.toContain(UPSTREAM_KEY);
    expect(JSON.stringify(input.options)).not.toContain(STATIC_PROXY_TOKEN);
    expect(input.withheldSecrets).toEqual([UPSTREAM_KEY]);
    expect((await store.getLogs(task.id)).map((log) => log.message)).toContain("Issued per-task custom gateway proxy token");
  });

  it("fails a custom gateway task whose token cannot be issued, never falling back to the static token or the upstream key (phase2 2.8 N7b)", async () => {
    const { store, task, issue } = await rolloutRun("openai_chat", { registry: true, issueFails: true });

    expect(issue).toHaveBeenCalledOnce();
    expect(remote.providerRun).not.toHaveBeenCalled();
    expect(remote.run).not.toHaveBeenCalled();
    const after = await store.getTask(task.id);
    expect(after?.status).toBe("FAILED");
    expect(after?.errorMessage).toContain("自定义网关的代理令牌签发失败，本次任务未启动，请稍后重试");
    expect((await store.getLogs(task.id)).map((log) => log.message).join("\n")).toContain("synthetic token table outage");
  });

  it("refuses a bound AX Copilot task when its proxy token cannot be issued", async () => {
    const { store, task, issue, docker } = await rolloutRun("copilot", { issueFails: true });

    expect(issue).toHaveBeenCalledOnce();
    expect(remote.providerRun).not.toHaveBeenCalled();
    expect(remote.run).not.toHaveBeenCalled();
    expect(docker.executePrompt).not.toHaveBeenCalled();
    expect(await store.getTask(task.id)).toMatchObject({
      status: "FAILED", errorMessage: expect.stringContaining("Copilot 代理令牌签发失败"),
    });
  });

  it("routes a new AX Codex API-key task through public ingress with only the scoped token", async () => {
    vi.stubEnv("PROVIDER_PROXY_BASE_URL", "http://server:8787");
    const { issue, store, task } = await rolloutRun("apikey", { registry: true });
    const issued = await issue.mock.results[0]!.value;
    expect(issue).toHaveBeenCalledOnce();
    expect(remote.providerRun).toHaveBeenCalledOnce();
    expect(remote.run).not.toHaveBeenCalled();
    const { options, privateFiles } = remote.providerRun.mock.calls[0]![0];
    expect(options.env.CODEX_API_KEY).toBe(issued.token);
    expect(options.commandConfig?.overrides).toContain("openai_base_url=https://bot.example/proxy/openai/cred-apikey/v1");
    expect(JSON.stringify(privateFiles ?? [])).not.toContain("auth.json");
    expect(providerConfig.providerResolvedFromTask((await store.getTask(task.id))!)).toMatchObject({
      actual: "custom", gateway: "codex-apikey", credentialId: "cred-apikey",
    });
    expect((await store.getTask(task.id))?.payload).not.toHaveProperty("runnerControlledBackend");
  });

  it("refuses an AX Codex API-key launch when its scoped token cannot be issued", async () => {
    const { store, task, issue } = await rolloutRun("apikey", { registry: true, issueFails: true });
    expect(issue).toHaveBeenCalledOnce();
    expect(remote.providerRun).not.toHaveBeenCalled();
    expect(remote.run).not.toHaveBeenCalled();
    expect((await store.getTask(task.id))?.errorMessage).toContain("Codex API Key 网关代理令牌签发失败");
  });

  it("passes only the scoped task token to an ordinary AX Claude API-key review", async () => {
    vi.stubEnv("PROVIDER_PROXY_BASE_URL", "http://server:8787");
    const { issue, store, task } = await rolloutRun("apikey", { registry: true, agent: "claude" });
    expect(issue).toHaveBeenCalledOnce();
    expect(issue).toHaveBeenCalledWith({ taskId: task.id, credentialId: "cred-apikey" });
    expect(remote.providerRun).toHaveBeenCalledOnce();
    expect(remote.run).not.toHaveBeenCalled();
    const { options, privateFiles } = remote.providerRun.mock.calls[0]![0];
    expect(options.env).toMatchObject({
      ANTHROPIC_BASE_URL: "https://bot.example/proxy/gateway/cred-apikey/claude",
      ANTHROPIC_API_KEY: (await issue.mock.results[0]!.value).token,
    });
    expect(options.env).not.toHaveProperty("CLAUDE_CONFIG_DIR");
    expect(JSON.stringify(privateFiles ?? [])).not.toContain("settings.json");
    expect(providerConfig.providerResolvedFromTask((await store.getTask(task.id))!)).toMatchObject({
      actual: "custom", gateway: "claude-apikey", credentialId: "cred-apikey",
    });
  });

  it.each([
    ["oauth", false], ["oauth", true],
  ] as const)("launches ordinary AX MR tasks through public OAuth ingress (%s, fix: %s)", async (method, fix) => {
    vi.stubEnv("PROVIDER_PROXY_BASE_URL", "http://server:8787");
    const { issue, store, task, docker } = await rolloutRun(method, { registry: true, fix });
    const credentialId = `cred-${method}`;
    const gateway = "codex-native-oauth";
    expect(issue).toHaveBeenCalledTimes(1);
    expect(issue).toHaveBeenCalledWith({ taskId: task.id, credentialId });
    expect(remote.providerRun).toHaveBeenCalledOnce();
    expect(remote.run).not.toHaveBeenCalled();
    expect(docker.executePrompt).not.toHaveBeenCalled();
    const { options, privateFiles, withheldSecrets } = remote.providerRun.mock.calls[0]![0];
    expect(options.env.CODEX_API_KEY).toBe((await issue.mock.results[0]!.value).token);
    expect(options.commandConfig?.overrides).toContain(
      `model_providers.ci_agent_chatgpt_oauth.base_url=https://bot.example/proxy/openai/${credentialId}/v1`);
    expect(JSON.stringify(privateFiles ?? [])).not.toContain("auth.json");
    expect(withheldSecrets).toEqual([]);
    expect(providerConfig.providerResolvedFromTask((await store.getTask(task.id))!)).toMatchObject({
      actual: "custom", gateway, credentialId,
    });
  });

  it("refuses a selected AX native OAuth gateway launch if issuing its scoped token fails", async () => {
    const { store, task, issue } = await rolloutRun("oauth", { registry: true, issueFails: true });
    expect(issue).toHaveBeenCalledOnce();
    expect(remote.providerRun).not.toHaveBeenCalled();
    expect(remote.run).not.toHaveBeenCalled();
    expect((await store.getTask(task.id))?.errorMessage).toContain("Codex OAuth 网关代理令牌签发失败");
  });

  it("uses ingress for a bound native OAuth review on an AX main backend with a different deployment callback URL", async () => {
    vi.stubEnv("PROVIDER_PROXY_BASE_URL", "http://server:8787");
    await rolloutRun("oauth", { registry: true, axMain: true });
    expect(remote.providerRun).toHaveBeenCalledOnce();
    expect(remote.providerRun.mock.calls[0]![0].options.commandConfig.overrides).toContain(
      "model_providers.ci_agent_chatgpt_oauth.base_url=https://bot.example/proxy/openai/cred-oauth/v1");
  });

  it("without the registry, hands a custom gateway task's upstream key to the provider path as withheld (which refuses that launch)", async () => {
    const { issue } = await rolloutRun("openai_chat");

    expect(remote.run).not.toHaveBeenCalled();
    expect(remote.providerRun).toHaveBeenCalledOnce();
    expect(remote.providerRun.mock.calls[0]![0].withheldSecrets).toEqual([UPSTREAM_KEY]);
    // Without the registry the Worker issues for Copilot only (the pre-N7b wiring).
    expect(issue).not.toHaveBeenCalled();
  });
});

/**
 * No RUNNER_AX_PROJECTS and no AX runtime (index.ts hands none): the Copilot task runs on Docker exactly as before.
 * The provider launch runs for real here, as in tests/proxy-task-token-worker.test.ts.
 */
describe("a deployment without the rollout list (phase2 2.8 N4)", () => {
  it.each([
    { agent: "codex", method: "oauth", gateway: "codex-native-oauth", tokenEnv: "CODEX_API_KEY", scenario: "review" },
    { agent: "codex", method: "oauth", gateway: "codex-native-oauth", tokenEnv: "CODEX_API_KEY", scenario: "issue" },
    { agent: "claude", method: "apikey", gateway: "claude-apikey", tokenEnv: "ANTHROPIC_API_KEY", scenario: "review" },
  ] as const)("launches an ordinary Docker $agent $scenario with a revocable scoped token and no native auth mount", async ({ agent, method, gateway, tokenEnv, scenario }) => {
    vi.stubEnv("PROVIDER_PROXY_BASE_URL", "http://server:8787");
    const actual = await vi.importActual<typeof providerConfig>("../apps/server/src/provider-config.ts");
    vi.mocked(providerConfig.providerLaunchForResolved).mockImplementation(actual.providerLaunchForResolved);
    root = await mkdtemp(path.join(tmpdir(), "worker-docker-ordinary-gateway-"));
    const config = loadConfig({ GITLAB_URL: "https://gitlab.example", GITLAB_FE_PR_TOKEN: "fixture-token",
      PUBLIC_BASE_URL: "https://bot.example", CREDENTIALS_ROOT: root, CREDENTIALS_ROOT_HOST: "/fixture/credentials" });
    const store = new InMemoryStore();
    const credentialId = `cred-${method}`;
    const credential = await boundCredential(store, method, agent);
    const headSha = "b".repeat(40);
    const task = await store.createTask({ agent, project: PROJECT, headSha, payload: {},
      ...(scenario === "issue" ? { trigger: "ISSUE_ASSIGNED_PLAN", issue: { iid: 1, title: "Fixture" } }
        : { trigger: "SLASH_REVIEW", mergeRequest: { iid: 1, sourceBranch: "feature", targetBranch: "main" } }),
    });
    const tokens = createProxyTaskTokenService(store);
    const issue = vi.spyOn(tokens, "issue");
    const exercise = vi.fn<DockerAgentRunner["executePromptInContainer"]>(async options => {
      expect(await tokens.resolve(options.env?.[tokenEnv] ?? "")).toEqual({ taskId: task.id, credentialId });
      return 0;
    });
    const prepare = vi.fn<DockerAgentRunner["ensurePersistentContainer"]>(async () => "fixture-container");
    const reserve = vi.fn();
    await productionWorker(store, config, { ensurePersistentContainer: prepare, executePromptInContainer: exercise,
      executePrompt: exercise, startRetainedCredentialContainer: reserve,
      stopContainer: vi.fn(async () => undefined) } as unknown as DockerAgentRunner, {
      ...credential, credentialDelivery: createCopilotCredentialDelivery({ tokens, config }),
      credentialDeliveries: createCredentialDeliveryRegistry([
        createCustomCredentialDelivery({ tokens, config }), createCodexNativeOAuthCredentialDelivery({ tokens, config }),
      ]),
      ownDockerDisposableCredential: reserve,
      workspaceProvider: {
        prepareMergeRequest: vi.fn(async () => ({ workspacePath: root!, headSha })),
        prepareIssue: vi.fn(async () => ({ workspacePath: root!, headSha })),
        isWorkspaceDirty: vi.fn(async () => false), discardIssueWorkspace: vi.fn(async () => undefined),
      },
    }).processTask(task.id);

    expect(issue).toHaveBeenCalledOnce();
    expect(exercise).toHaveBeenCalledOnce();
    expect(reserve).not.toHaveBeenCalled();
    const options = exercise.mock.calls[0]![0];
    if (agent === "codex") {
      expect(options.commandConfig?.overrides).toContain(
        `model_providers.ci_agent_chatgpt_oauth.base_url=http://server:8787/proxy/openai/${credentialId}/v1`);
    } else {
      expect(options.env?.ANTHROPIC_BASE_URL).toBe("http://server:8787/proxy/gateway/cred-apikey/claude");
      expect(options.env).not.toHaveProperty("CLAUDE_CONFIG_DIR");
      expect(prepare.mock.calls[0]?.[0].managedMountDestinations).toContain("/run/secrets/claude");
    }
    const launchMounts = [...(prepare.mock.calls[0]?.[0].volumeMounts ?? []), ...(options.volumeMounts ?? [])];
    expect(launchMounts.some(({ source }) => source.startsWith("/fixture/credentials/"))).toBe(false);
    expect(await tokens.resolve(options.env?.[tokenEnv] ?? "")).toBeUndefined();
    expect(providerConfig.providerResolvedFromTask((await store.getTask(task.id))!)).toMatchObject({
      actual: "custom", gateway, credentialId,
    });
  });

  it.each([false, true])("routes a Docker Codex API-key task only with an issued token (issue fails: %s)", async (issueFails) => {
    vi.stubEnv("PROVIDER_PROXY_BASE_URL", "http://server:8787");
    const actual = await vi.importActual<typeof providerConfig>("../apps/server/src/provider-config.ts");
    vi.mocked(providerConfig.providerLaunchForResolved).mockImplementation(actual.providerLaunchForResolved);
    root = await mkdtemp(path.join(tmpdir(), "worker-docker-gateway-"));
    const config = loadConfig({ GITLAB_URL: "https://gitlab.example", GITLAB_FE_PR_TOKEN: "fixture-token",
      PUBLIC_BASE_URL: "https://bot.example", CREDENTIALS_ROOT: root, CREDENTIALS_ROOT_HOST: "/fixture/credential-mounts" });
    // The controlled flag applies to eligible AX launches, not this Docker task.
    config.taskControl = { codexModel: "fixture-controlled-default" };
    const store = new InMemoryStore();
    const credential = await boundCredential(store, "apikey");
    const task = await store.createTask({ trigger: "SESSION_ASK", agent: "codex", project: PROJECT,
      command: { kind: "ask", message: "status?" }, payload: {} });
    const tokens = createProxyTaskTokenService(store);
    const issue = vi.spyOn(tokens, "issue");
    if (issueFails) issue.mockRejectedValue(new Error("synthetic token table outage"));
    const executePrompt = vi.fn<DockerAgentRunner["executePrompt"]>(async () => 0);
    await productionWorker(store, config, { executePrompt } as unknown as DockerAgentRunner, {
      ...credential, credentialDelivery: createCopilotCredentialDelivery({ tokens, config }),
      credentialDeliveries: createCredentialDeliveryRegistry([createCodexApiKeyCredentialDelivery({ tokens, config })]),
    }).processTask(task.id);

    expect(issue).toHaveBeenCalledOnce();
    if (issueFails) {
      expect(executePrompt).not.toHaveBeenCalled();
      expect((await store.getTask(task.id))?.errorMessage).toContain("Codex API Key 网关代理令牌签发失败");
      return;
    }
    expect(executePrompt).toHaveBeenCalledOnce();
    const options = executePrompt.mock.calls[0]![0];
    const issued = await issue.mock.results[0]!.value;
    expect(options.env?.CODEX_API_KEY).toBe(issued.token);
    expect(options.commandConfig?.overrides).toContain("openai_base_url=http://server:8787/proxy/openai/cred-apikey/v1");
    const mounts = options.volumeMounts ?? [];
    expect(mounts).not.toContainEqual(expect.objectContaining({ source: "/fixture/credential-mounts/cred-apikey" }));
    expect(mounts.some(({ source }) => source.startsWith("/fixture/credential-mounts/"))).toBe(false);
    expect(await tokens.resolve(issued.token)).toBeUndefined();
  });

  it.each([false, true])("requires a per-task token for a bound Docker Copilot task (issue fails: %s)", async issueFails => {
    // The real provider launch, whatever an earlier case set.
    const actual = await vi.importActual<typeof import("../apps/server/src/provider-config.ts")>("../apps/server/src/provider-config.ts");
    vi.mocked(providerConfig.providerLaunchForResolved).mockImplementation(actual.providerLaunchForResolved);
    root = await mkdtemp(path.join(tmpdir(), "worker-docker-copilot-"));
    const providerAuthDir = path.join(root, "providers");
    await mkdir(providerAuthDir, { recursive: true });
    await writeFile(path.join(providerAuthDir, "github-copilot.json"),
      JSON.stringify({ githubToken: "gh-token", login: "octocat", connectedAt: new Date().toISOString() }), "utf8");
    vi.stubGlobal("fetch", vi.fn(async (request: string | URL | Request) => {
      if (String(request).endsWith("/copilot_internal/v2/token")) {
        return Response.json({ token: "copilot-bearer", expires_at: Math.floor(Date.now() / 1000) + 1800 });
      }
      throw new Error(`unexpected request: ${String(request)}`);
    }));
    const config: AppConfig = {
      port: 8787, publicBaseUrl: "http://localhost:8787", gitlabUrl: "https://gitlab.example", gitlabToken: "token",
      botUsername: "labmate", agentGitUserName: "bot", agentGitUserEmail: "bot@example.com", ignoredUsers: [],
      mrAutoFixEnabled: false, defaultAgent: "codex", runnerImage: "runner:latest", workspaceRoot: "/tmp/ci-agent",
      defaultBranch: "main", providerProxyToken: STATIC_PROXY_TOKEN, providerAuthDir,
    };
    const store = new InMemoryStore();
    await store.createCredential({ id: "cred_1", method: "copilot", label: "seed", ownerGitlabUserId: 1, ownerUsername: "carol",
      encryptedMaterial: Buffer.from("ciphertext") });
    const task = await store.createTask({ trigger: "SESSION_ASK", project: { ...PROJECT, id: 123, pathWithNamespace: "group/project" },
      agent: "codex", command: { kind: "ask", message: "status?" },
      payload: { object_kind: "note", providerRequest: { provider: "copilot" } } });
    const tokens = createProxyTaskTokenService(store);
    const issue = vi.spyOn(tokens, "issue");
    if (issueFails) issue.mockRejectedValue(new Error("synthetic token table outage"));
    const runner = { checkAuth: vi.fn(async () => 0), executePrompt: vi.fn(async () => 0) } as unknown as DockerAgentRunner;

    await productionWorker(store, config, runner, {
      resolveCredentialAttribution: async () => ({ credentialId: "cred_1", ownerUsername: "carol", label: "seed", source: "project" as const, method: "copilot" as const }),
      credentialDelivery: createCopilotCredentialDelivery({ tokens, config }),
    }).processTask(task.id);

    expect(issue).toHaveBeenCalledOnce();
    if (issueFails) {
      expect(runner.executePrompt).not.toHaveBeenCalled();
      expect(await store.getTask(task.id)).toMatchObject({
        status: "FAILED", errorMessage: expect.stringContaining("Copilot 代理令牌签发失败"),
      });
    } else {
      expect(runner.executePrompt).toHaveBeenCalledOnce();
    }
    expect(remote.run).not.toHaveBeenCalled();
    expect(remote.providerRun).not.toHaveBeenCalled();
    expect(remote.prepare).not.toHaveBeenCalled();
  });
});
