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
import { RUNNER_ROUTE_PAYLOAD_KEY } from "../apps/server/src/runner-route.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { createWorkerForQueue, type WorkerPreparationDependencies } from "../apps/server/src/worker.ts";
import type { DockerAgentRunner } from "../packages/runner/src/index.ts";
import { createEnforceWorker } from "./helpers/enforce-worker.ts";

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

const routed = (route: "docker") => ({ payload: { [RUNNER_ROUTE_PAYLOAD_KEY]: route } });

beforeEach(() => {
  vi.stubEnv("PROVIDER_PROXY_BASE_URL", DEPLOYMENT);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("runnerCallbackBaseUrl (2.9)", () => {
  it("uses the configured deployment address, falling back to the public URL", () => {
    expect(runnerCallbackBaseUrl(config())).toBe(DEPLOYMENT);
    vi.stubEnv("PROVIDER_PROXY_BASE_URL", "");
    expect(runnerCallbackBaseUrl(config())).toBe(PUBLIC);
  });

  it("matches the address supplied to providerConfigInput", () => {
    expect(providerConfigInput(config()).proxyBaseUrl).toBe(DEPLOYMENT);
    expect(runnerCallbackBaseUrl(config())).toBe(providerConfigInput(config()).proxyBaseUrl);
  });
});

describe("taskGitCredentialEnv: the git askpass base follows the task's own route (2.9)", () => {
  const key = randomBytes(32);
  const grant = { taskId: "task-1", gitlabUserId: 79, runOwner: "owner-a" };

  it("points Docker at the deployment address", () => {
    const env = taskGitCredentialEnv(config(), key);
    expect(env(grant, routed("docker"))[GIT_CREDENTIAL_URL_ENV]).toBe(`${DEPLOYMENT}${GIT_CREDENTIAL_PATH}`);
  });

  it("still issues a grant the route reads back", () => {
    const value = taskGitCredentialEnv(config(), key)(grant, routed("docker"))[GIT_CREDENTIAL_GRANT_ENV];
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
    const gitCredentialEnv = taskGitCredentialEnv(config(), randomBytes(32));
    const worker = createWorkerForQueue({
      store: new InMemoryStore(),
      config: config(),
      runner: {} as never,
      reporter: {} as never,
      workspaceProvider: {} as never,
      queue: { enqueue: async () => undefined, enqueueReportRetry: async () => undefined } as never,
      userAuth: { authenticateUserId: async () => undefined, hasWriteScope: () => true, gitCredentialEnv },
    });
    const preparation = (worker as unknown as { preparation: WorkerPreparationDependencies }).preparation;
    expect(preparation.userAuth?.gitCredentialEnv).toBe(gitCredentialEnv);
  });

  it("the Docker worker uses the task callback base", async () => {
    const file = await parse("worker.ts");
    const [base] = find(file, property("proxyBaseUrl"));
    expect(base?.initializer.getText()).toBe("runnerCallbackBaseUrl(this.config)");
  });

  it("a Docker Session uses its task callback base (2.9 R5)", async () => {
    const file = await parse("session.ts");
    const [base] = find(file, property("proxyBaseUrl"));
    expect(base?.initializer.getText()).toBe("runnerCallbackBaseUrl(this.config)");
    // Session provider resolution receives the token already scoped for this connection.
    const calls = find(file, (node): node is ts.CallExpression => ts.isCallExpression(node) && node.expression.getText() === "this.providerInput");
    expect(calls.map((call) => call.arguments[0]?.getText())).toEqual(["proxyToken"]);
  });

  it("a retained Docker write task gets its git askpass URL from the deployment's address, at the use point", async () => {
    const store = new InMemoryStore();
    const appConfig = config({ runnerBackend: "docker" });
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
    expect(launched.payload).toMatchObject({ object_kind: "note" });
    const [options] = (runner.executePromptInContainer as ReturnType<typeof vi.fn>).mock.calls[0]! as [{ env: Record<string, string> }];
    expect(options.env[GIT_CREDENTIAL_URL_ENV]).toBe(`${DEPLOYMENT}${GIT_CREDENTIAL_PATH}`);
  });
});
