import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";

import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AppConfig } from "../apps/server/src/config.ts";
import {
  GIT_CREDENTIAL_GRANT_ENV,
  GIT_CREDENTIAL_PATH,
  GIT_CREDENTIAL_URL_ENV,
  readGitCredentialGrant,
  taskGitCredentialEnv,
} from "../apps/server/src/git-credential-grant.ts";
import { providerConfigInput, runnerCallbackBaseUrl } from "../apps/server/src/provider-config.ts";
import { runnerEnvForTask } from "../apps/server/src/runner-options.ts";
import { RUNNER_ROUTE_PAYLOAD_KEY } from "../apps/server/src/runner-route.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { createWorkerForQueue, type WorkerPreparationDependencies } from "../apps/server/src/worker.ts";
import type { DockerAgentRunner } from "../packages/runner/src/index.ts";
import type { Task } from "../packages/shared/src/index.ts";
import { createEnforceWorker } from "./helpers/enforce-worker.ts";

/**
 * consolidation-plan-2026-11 2.9: a task routed to AX under the rollout (a Docker main backend with RUNNER_AX_PROJECTS)
 * runs in the cluster, where the Compose-internal PROVIDER_PROXY_BASE_URL (http://server:8787) does not resolve, so every
 * callback into the server (/proxy/copilot, /proxy/gateway, /proxy/git-credential) uses PUBLIC_BASE_URL. Docker tasks and an
 * AX main backend keep PROVIDER_PROXY_BASE_URL || PUBLIC_BASE_URL, as before.
 */
const PUBLIC = "http://ci.example:8080";
const DEPLOYMENT = "http://server:8787";
const PROJECT = { id: 7, pathWithNamespace: "group/listed", webUrl: "https://gitlab.example/group/listed", defaultBranch: "main" };

function config(patch: Partial<AppConfig> = {}): AppConfig {
  return {
    port: 8787,
    publicBaseUrl: `${PUBLIC}/`,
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
    ...patch,
  };
}

const routed = (route: "ax" | "docker") => ({ payload: { [RUNNER_ROUTE_PAYLOAD_KEY]: route } });
const rollout = () => config({ runnerBackend: "docker", axProjects: ["7"] });

beforeEach(() => {
  vi.stubEnv("PROVIDER_PROXY_BASE_URL", DEPLOYMENT);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("runnerCallbackBaseUrl (2.9)", () => {
  it("gives a rollout AX task PUBLIC_BASE_URL", () => {
    expect(runnerCallbackBaseUrl(rollout(), routed("ax"))).toBe(PUBLIC);
    // An AX record without the written route (runner-route.ts hasAxRecord) is an AX task too.
    expect(runnerCallbackBaseUrl(rollout(), { payload: { runnerSandbox: { backend: "ax" } } })).toBe(PUBLIC);
    expect(runnerCallbackBaseUrl(rollout(), { payload: {}, runnerExecution: { backend: "ax" } as Task["runnerExecution"] })).toBe(PUBLIC);
  });

  it("keeps PROVIDER_PROXY_BASE_URL || PUBLIC_BASE_URL for a Docker task under the rollout", () => {
    expect(runnerCallbackBaseUrl(rollout(), routed("docker"))).toBe(DEPLOYMENT);
    expect(runnerCallbackBaseUrl(rollout(), { payload: {} })).toBe(DEPLOYMENT);
    vi.stubEnv("PROVIDER_PROXY_BASE_URL", "");
    expect(runnerCallbackBaseUrl(rollout(), routed("docker"))).toBe(PUBLIC);
  });

  it("keeps PROVIDER_PROXY_BASE_URL || PUBLIC_BASE_URL on an AX main backend (RUNNER_BACKEND=ax)", () => {
    const ax = config({ runnerBackend: "ax" });
    expect(runnerCallbackBaseUrl(ax, { payload: {}, runnerExecution: { backend: "ax" } as Task["runnerExecution"] })).toBe(DEPLOYMENT);
    expect(runnerCallbackBaseUrl(ax, routed("ax"))).toBe(DEPLOYMENT);
    vi.stubEnv("PROVIDER_PROXY_BASE_URL", "");
    expect(runnerCallbackBaseUrl(ax, routed("ax"))).toBe(PUBLIC);
  });

  it("keeps the deployment's address once the list is emptied: such a task no longer runs on AX in this process", () => {
    expect(runnerCallbackBaseUrl(config({ runnerBackend: "docker" }), routed("ax"))).toBe(DEPLOYMENT);
    expect(runnerCallbackBaseUrl(config(), routed("ax"))).toBe(DEPLOYMENT);
  });

  it("is the same address providerConfigInput gives for everything but a rollout AX task", () => {
    expect(providerConfigInput(rollout()).proxyBaseUrl).toBe(DEPLOYMENT);
    expect(runnerCallbackBaseUrl(rollout(), routed("docker"))).toBe(providerConfigInput(rollout()).proxyBaseUrl);
  });

  it("stays inside AX_HTTP_PROXY's NO_PROXY for a rollout AX run, even when PROVIDER_PROXY_BASE_URL is another host", () => {
    const appConfig = config({ runnerBackend: "docker", axProjects: ["7"], ax: { httpProxy: "http://egress.example:3128" } as AppConfig["ax"] });
    const task = { trigger: "SLASH_REVIEW", project: PROJECT, mergeRequest: { iid: 1, sourceBranch: "f", targetBranch: "main" },
      ...routed("ax") } as unknown as Task;
    const noProxy = runnerEnvForTask(task, appConfig, undefined, true).NO_PROXY!.split(",");
    expect(noProxy).toContain(new URL(runnerCallbackBaseUrl(appConfig, task)).hostname);
    // The deployment's own address (another host) is not in it: before this change a rollout AX run's callbacks went there,
    // and through the CONNECT proxy.
    expect(noProxy).not.toContain(new URL(DEPLOYMENT).hostname);
  });
});

describe("taskGitCredentialEnv: the git askpass base follows the task's own route (2.9)", () => {
  const key = randomBytes(32);
  const grant = { taskId: "task-1", gitlabUserId: 79, runOwner: "owner-a" };

  it("points a rollout AX task at PUBLIC_BASE_URL and a Docker task at the deployment's address", () => {
    const env = taskGitCredentialEnv(rollout(), key);
    expect(env(grant, routed("ax"))[GIT_CREDENTIAL_URL_ENV]).toBe(`${PUBLIC}${GIT_CREDENTIAL_PATH}`);
    expect(env(grant, routed("docker"))[GIT_CREDENTIAL_URL_ENV]).toBe(`${DEPLOYMENT}${GIT_CREDENTIAL_PATH}`);
    expect(taskGitCredentialEnv(config({ runnerBackend: "ax" }), key)(grant, routed("ax"))[GIT_CREDENTIAL_URL_ENV])
      .toBe(`${DEPLOYMENT}${GIT_CREDENTIAL_PATH}`);
  });

  it("still issues a grant the route reads back", () => {
    const value = taskGitCredentialEnv(rollout(), key)(grant, routed("ax"))[GIT_CREDENTIAL_GRANT_ENV];
    expect(readGitCredentialGrant(value, key)).toEqual(grant);
  });
});

async function parse(file: string): Promise<ts.SourceFile> {
  const source = await readFile(new URL(`../apps/server/src/${file}`, import.meta.url), "utf8");
  return ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
}

function find<T extends ts.Node>(file: ts.SourceFile, matches: (node: ts.Node) => node is T): T[] {
  const found: T[] = [];
  const visit = (node: ts.Node): void => {
    if (matches(node)) found.push(node);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

const property = (name: string) => (node: ts.Node): node is ts.PropertyAssignment =>
  ts.isPropertyAssignment(node) && node.name.getText() === name;

function expectOAuthCallbackBase(base: ts.PropertyAssignment | undefined, task: string) {
  const expression = base?.initializer;
  if (!expression || !ts.isConditionalExpression(expression)) throw new Error("Missing scoped OAuth callback base");
  expect(expression.whenTrue.getText()).toBe("this.config.publicBaseUrl");
  expect(expression.whenFalse.getText()).toBe(`runnerCallbackBaseUrl(this.config, ${task})`);
}

describe("2.9 callback base through the production wiring", () => {
  it("index.ts hands the worker taskGitCredentialEnv as userAuth.gitCredentialEnv", async () => {
    const file = await parse("index.ts");
    const [userAuth] = find(file, (node): node is ts.VariableDeclaration => ts.isVariableDeclaration(node) && node.name.getText() === "workerUserAuth");
    expect(userAuth).toBeDefined();
    const [assignment] = find(userAuth!.getSourceFile(), property("gitCredentialEnv"))
      .filter((node) => node.pos >= userAuth!.pos && node.end <= userAuth!.end);
    expect(assignment?.initializer.getText()).toBe("gitCredentialGrantKey ? taskGitCredentialEnv(config, gitCredentialGrantKey) : undefined");
    const [factory] = find(file, (node): node is ts.CallExpression => ts.isCallExpression(node) && node.expression.getText() === "createWorkerForQueue");
    const handed = factory?.arguments[0] && ts.isObjectLiteralExpression(factory.arguments[0])
      ? factory.arguments[0].properties.map((member) => member.getText()) : [];
    expect(handed).toContain("userAuth: workerUserAuth");
  });

  it("createWorkerForQueue carries userAuth.gitCredentialEnv to the worker unchanged", () => {
    const gitCredentialEnv = taskGitCredentialEnv(rollout(), randomBytes(32));
    const worker = createWorkerForQueue({
      store: new InMemoryStore(),
      config: rollout(),
      runner: {} as never,
      reporter: {} as never,
      workspaceProvider: {} as never,
      queue: { enqueue: async () => undefined, enqueueReportRetry: async () => undefined } as never,
      userAuth: { authenticateUserId: async () => undefined, hasWriteScope: () => true, gitCredentialEnv },
    });
    const preparation = (worker as unknown as { preparation: WorkerPreparationDependencies }).preparation;
    expect(preparation.userAuth?.gitCredentialEnv).toBe(gitCredentialEnv);
  });

  it("the worker uses public ingress for AX OAuth gateways and the task's callback base otherwise", async () => {
    const file = await parse("worker.ts");
    const [base] = find(file, property("proxyBaseUrl"));
    expectOAuthCallbackBase(base, "executionTask");
    // The git askpass use point is covered by behaviour: tests/worker-ax.test.ts (a first-claimed rollout AX write task)
    // and the Docker case below.
  });

  it("a Session's provider input reads the base off the Session's own task, as the worker's does (2.9 R5)", async () => {
    const file = await parse("session.ts");
    expect(find(file, property("proxyBaseUrl")).map((base) => base.initializer.getText())).toEqual(["runnerCallbackBaseUrl(this.config, task)"]);
    // Both launch routes (an allowed credential, or none) hand providerInput the Session's task.
    const calls = find(file, (node): node is ts.CallExpression => ts.isCallExpression(node) && node.expression.getText() === "this.providerInput");
    expect(calls.map((call) => call.arguments[0]?.getText())).toEqual(["task", "task"]);
  });

  it("a Docker write task under the rollout gets its git askpass URL from the deployment's address, at the use point", async () => {
    const store = new InMemoryStore();
    const appConfig = config({ runnerBackend: "docker", axProjects: ["other/project"] });
    const task = await store.createTask({
      trigger: "SLASH_FIX",
      command: { kind: "fix", instruction: "Fix it", noPlan: true },
      project: PROJECT,
      mergeRequest: { iid: 45, title: "Feature", sourceBranch: "feature", targetBranch: "main", webUrl: `${PROJECT.webUrl}/-/merge_requests/45` },
      agent: "codex",
      payload: { object_kind: "note" },
      headSha: "sha-1",
      containerId: "ci-agent-mr-7-45",
      triggerActor: { gitlabUserId: 42, username: "alice", email: "alice@example.test" },
    });
    const runner = {
      checkAuth: vi.fn(async () => 0),
      ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-7-45"),
      executePromptInContainer: vi.fn(async () => 0),
      executePrompt: vi.fn(async () => 0),
    } as unknown as DockerAgentRunner;
    const gitCredentialEnv = vi.fn(taskGitCredentialEnv(appConfig, randomBytes(32)));
    const worker = await createEnforceWorker(store, appConfig, runner, undefined, {
      workspaceProvider: {
        prepareMergeRequest: vi.fn(async () => ({ workspacePath: "/tmp/ci-agent/7-mr-45", headSha: "sha-1" })),
        prepareIssue: vi.fn(),
        isWorkspaceDirty: vi.fn(async () => false),
        discardIssueWorkspace: vi.fn(async () => undefined),
      } as unknown as WorkerPreparationDependencies["workspaceProvider"],
      userAuth: {
        authenticateUserId: vi.fn(async () => ({ id: 42, username: "alice", scopes: ["api", "write_repository"], accessToken: "actor-token" })),
        hasWriteScope: () => true,
        gitCredentialEnv,
      },
    });

    await worker.processTask(task.id);

    const logs = (await store.getLogs(task.id)).map((log) => log.message);
    expect(gitCredentialEnv, JSON.stringify(logs)).toHaveBeenCalledOnce();
    const [, launched] = gitCredentialEnv.mock.calls[0]!;
    expect((launched.payload as Record<string, unknown>)[RUNNER_ROUTE_PAYLOAD_KEY]).toBe("docker");
    const [options] = (runner.executePromptInContainer as ReturnType<typeof vi.fn>).mock.calls[0]! as [{ env: Record<string, string> }];
    expect(options.env[GIT_CREDENTIAL_URL_ENV]).toBe(`${DEPLOYMENT}${GIT_CREDENTIAL_PATH}`);
  });
});
