import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../apps/server/src/config.ts";
import { createCopilotCredentialDelivery } from "../apps/server/src/credential-delivery.ts";
import { moduleTaskHandlers } from "../apps/server/src/modules/index.ts";
import type { ModulePorts } from "../apps/server/src/ports/capability-module.ts";
import { createProxyTaskTokenService } from "../apps/server/src/proxy-task-token.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { createTaskHandlerRegistry } from "../apps/server/src/task-handlers.ts";
import * as workerModule from "../apps/server/src/worker.ts";
import type { DockerAgentRunner } from "../packages/runner/src/index.ts";
import type { GitLabReporter } from "../apps/server/src/reporter.ts";

const PROJECT = { id: 1, pathWithNamespace: "test/docker", webUrl: "https://gitlab.example/test/docker", defaultBranch: "main" };
let root: string | undefined;
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  if (root) await rm(root, { recursive: true, force: true });
  root = undefined;
});
function productionWorker(store: InMemoryStore, config: AppConfig, runner: DockerAgentRunner, extra: Partial<workerModule.CreateWorkerForQueueInput>) {
  const registry = createTaskHandlerRegistry(moduleTaskHandlers({
    store, config,
    prepareDefaultBranchCheckout: async () => { throw new Error("unused"); },
    log: () => undefined, gitlabClient: () => undefined, enqueueTask: () => undefined, tasks: () => undefined, harvestGitLab: () => undefined,
  }));
  return workerModule.createWorkerForQueue({
    store, config, runner,
    reporter: { reportSuccess: vi.fn(async () => {}), reportFailure: vi.fn(async () => {}) } as unknown as GitLabReporter,
    queue: { enqueue: async () => undefined, enqueueReportRetry: async () => undefined } as never,
    taskHandlers: { registry, ports: {} as ModulePorts },
    ...extra,
  });
}

describe("a Docker deployment (D-72 MR-3)", () => {
  it("fails immediately when a Docker execution fails", async () => {
    root = await mkdtemp(path.join(tmpdir(), "worker-docker-retention-"));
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
      defaultBranch: "main", providerProxyToken: "synthetic-static-proxy-token", providerAuthDir,
    };
    const store = new InMemoryStore();
    await store.createCredential({ id: "cred_1", method: "copilot", label: "seed", ownerGitlabUserId: 1, ownerUsername: "carol",
      encryptedMaterial: Buffer.from("ciphertext") });
    const task = await store.createTask({ trigger: "SESSION_ASK", project: { ...PROJECT, id: 123, pathWithNamespace: "group/project" },
      agent: "codex", command: { kind: "ask", message: "status?" },
      payload: { object_kind: "note", providerRequest: { provider: "copilot" } } });
    const runner = { checkAuth: vi.fn(async () => 0), executePrompt: vi.fn(async () => { throw new Error("synthetic docker failure"); }) } as unknown as DockerAgentRunner;

    await productionWorker(store, config, runner, {
      resolveCredentialAttribution: async () => ({ credentialId: "cred_1", ownerUsername: "carol", label: "seed", source: "project" as const, method: "copilot" as const }),
      credentialDelivery: createCopilotCredentialDelivery({ tokens: createProxyTaskTokenService(store), config }),
    }).processTask(task.id);

    const after = (await store.getTask(task.id))!;
    expect(after.status).toBe("FAILED");
    expect(after.payload).not.toHaveProperty("axRecoveryRetention");
  });
});
