import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { AppConfig } from "../apps/server/src/config.ts";
import { loadConfig } from "../apps/server/src/config.ts";
import type { CredentialScopeGateOutcome } from "../apps/server/src/credential-gate.ts";
import { moduleTaskHandlers } from "../apps/server/src/modules/index.ts";
import { prepareAxFilesForStage } from "../apps/server/src/runtime/ax/execution/task-files.ts";
import { ensureAxWorkerSandbox, observeAxWorkerExecutionFailure, prepareAxWorkerWorkspace } from "../apps/server/src/runtime/ax/worker-runtime.ts";
import type { ModulePorts } from "../apps/server/src/ports/capability-module.ts";
import { payloadWithRunnerRoute } from "../apps/server/src/runner-route.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { createTaskHandlerRegistry } from "../apps/server/src/task-handlers.ts";
import * as workerModule from "../apps/server/src/worker.ts";
import type { WorkerAxRuntime } from "../apps/server/src/worker.ts";
import type { AxTask } from "../packages/runner/src/ax/client.ts";
import type { DockerAgentRunner } from "../packages/runner/src/index.ts";
import type { GitLabReporter } from "../apps/server/src/reporter.ts";

/**
 * D-72 MR-5 (state table R2b, decision Q6 in docs/design/ax-reclaim-d72.md) through the production factory
 * (createWorkerForQueue → the Worker's admitTask): on an AX main backend (RUNNER_BACKEND=ax) the claim records the route
 * `runnerRoute: "ax"`, so a task interrupted between its claim and its sandbox binding is recognised when reclaimed and
 * goes back to PENDING (as a shutdown detach before any AX record does), instead of being refused on every reclaim. A
 * RUNNING task without that route may have started on Docker before the switch and is still refused. A Docker main
 * backend writes no route and is unchanged.
 *
 * Mocked: the AX workspace preparation (it records what the task looked like when it ran, then fails) and the queue. The
 * Worker's admission, claim, route write and requeue run for real on the in-memory store.
 */
const remote = vi.hoisted(() => ({ prepare: vi.fn(), operate: vi.fn(), run: vi.fn(), providerRun: vi.fn() }));
vi.mock("../apps/server/src/runtime/ax/workspace/ax-task-workspace.ts", () => ({ prepareTaskAxWorkspace: remote.prepare, operateTaskAxWorkspace: remote.operate }));
vi.mock("../apps/server/src/runtime/ax/execution/ax-task-agent.ts", async (original) => ({ ...await original<object>(),
  runTaskAxNativeAgent: remote.run, runTaskAxProviderAgent: remote.providerRun }));

const PROJECT = { id: 1, pathWithNamespace: "test/ax", webUrl: "https://gitlab.example/test/ax", defaultBranch: "main" };
const REQUEUED = "AX task was claimed but interrupted before its sandbox was bound; returned to the queue";
const REFUSED = "Running task has no saved AX route; refusing a backend change";

let root: string | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  for (const fn of Object.values(remote)) fn.mockReset();
  if (root) await rm(root, { recursive: true, force: true });
  root = undefined;
});

function axRuntime(config: AppConfig): WorkerAxRuntime {
  const sandboxes = new Map<string, AxTask>();
  return { prepareTaskFiles: prepareAxFilesForStage(config), finishWorkspaceWriter: vi.fn(async () => undefined), guest: { stopProcess: vi.fn(async () => ({ state: "PROCESS_STATE_EXITED", exitCode: 0 })) },
    db: { $queryRaw: async () => [{ now: new Date() }] }, atespace: "ci-agent", image: "ci-agent-ax-runner:local",
    client: { ensureTask: vi.fn(async (task: AxTask) => {
      if (!sandboxes.has(task.metadata.name)) sandboxes.set(task.metadata.name, { ...task, status: { phase: "Running" } });
      return sandboxes.get(task.metadata.name)!;
    }), resumeTask: vi.fn(), waitForReady: vi.fn(async (metadata: AxTask["metadata"]) => ({ metadata })) },
    workspaceConfig: { gitlabUrl: config.gitlabUrl, gitlabToken: "fixture-token", defaultBranch: "main" }, timeoutMs: 1000 } as unknown as WorkerAxRuntime;
}

async function setup(backend: "ax" | "docker") {
  root = await mkdtemp(path.join(tmpdir(), "worker-ax-unstarted-"));
  const home = path.join(root, "auth");
  await mkdir(home);
  await writeFile(path.join(home, "auth.json"), JSON.stringify({ tokens: { access_token: "fixture-access", refresh_token: "fixture-refresh" } }), { mode: 0o600 });
  const config = loadConfig({ GITLAB_URL: "https://gitlab.example", GITLAB_FE_PR_TOKEN: "fixture-token", CODEX_HOME: home });
  const store = new InMemoryStore();
  const task = await store.createTask({ trigger: "SLASH_REVIEW", agent: "codex", project: PROJECT,
    mergeRequest: { iid: 1, sourceBranch: "feature", targetBranch: "main" }, headSha: "a".repeat(40), payload: {} });
  const registry = createTaskHandlerRegistry(moduleTaskHandlers({
    store, config,
    prepareDefaultBranchCheckout: async () => { throw new Error("unused"); },
    log: () => undefined, gitlabClient: () => undefined, enqueueTask: () => undefined, tasks: () => undefined, harvestGitLab: () => undefined,
  }));
  const enqueue = vi.fn(async () => undefined);
  const runner = { checkAuth: vi.fn(async () => 0), executePrompt: vi.fn(async () => { throw new Error("synthetic docker failure"); }) };
  const attribution = { credentialId: "cred-native", ownerUsername: "owner", label: "fixture", source: "project" as const, method: "oauth" as const };
  const ax = backend === "ax" ? axRuntime(config) : undefined;
  if (ax) {
    ax.ensureTaskSandbox = (input) => ensureAxWorkerSandbox(ax, store, input);
    ax.prepareMergeRequestWorkspace = (input) => prepareAxWorkerWorkspace(ax, store, input);
    ax.observeExecutionFailure = (input) => observeAxWorkerExecutionFailure(ax, input);
  }
  const worker = workerModule.createWorkerForQueue({
    store, config, runner: runner as unknown as DockerAgentRunner,
    reporter: { reportSuccess: vi.fn(async () => {}), reportFailure: vi.fn(async () => {}) } as unknown as GitLabReporter,
    queue: { enqueue, enqueueReportRetry: async () => undefined } as never,
    taskHandlers: { registry, ports: {} as ModulePorts },
    ...(ax ? { ax } : {}),
    resolveCredentialAttribution: async () => attribution,
    credentialScopeGate: async (): Promise<CredentialScopeGateOutcome> => ({ kind: "allowed", halt: false, attribution,
      resolution: { ...attribution, ok: true, bindingId: "binding-native", ownerGitlabUserId: 79, exclusions: [] } }),
  });
  // What the task looked like when its AX preparation ran; the preparation then fails, ending the run there.
  const seen: { runnerRoute?: unknown }[] = [];
  remote.prepare.mockImplementation(async (input: { store: InMemoryStore; taskId: string }) => {
    seen.push({ runnerRoute: ((await input.store.getTask(input.taskId))!.payload as Record<string, unknown>).runnerRoute });
    throw new Error("synthetic preparation stop");
  });
  return { store, task, worker, enqueue, seen };
}

/** A task a crashed process left RUNNING: its claim expired, with the given payload. */
async function interrupted(store: InMemoryStore, taskId: string, payload: Record<string, unknown>) {
  return store.updateTask(taskId, { status: "RUNNING", runOwner: "crashed-process",
    runClaimUntil: new Date(Date.now() - 60_000).toISOString(), payload });
}

const logsOf = async (store: InMemoryStore, taskId: string) => (await store.getLogs(taskId)).map((log) => log.message);

describe("an AX main backend records its route at the claim (D-72 MR-5)", () => {
  it("writes runnerRoute: ax when it claims a PENDING task, before the AX preparation runs", async () => {
    const { store, task, worker, seen } = await setup("ax");
    await worker.processTask(task.id);

    expect(seen).toEqual([{ runnerRoute: "ax" }]);
    expect(((await store.getTask(task.id))!.payload as Record<string, unknown>).runnerRoute).toBe("ax");
  });
});

describe("a RUNNING task an AX main backend claimed but never started on AX (D-72 MR-5, R2b)", () => {
  it("goes back to PENDING under the new claim and is enqueued again, touching nothing on AX", async () => {
    const { store, task, worker, enqueue } = await setup("ax");
    await interrupted(store, task.id, payloadWithRunnerRoute({}, "ax"));

    await worker.processTask(task.id);

    const after = (await store.getTask(task.id))!;
    expect(after.status).toBe("PENDING");
    expect(after.runOwner).toBeUndefined();
    expect(after.runClaimUntil).toBeUndefined();
    expect((after.payload as Record<string, unknown>).runnerRoute).toBe("ax");
    expect(await logsOf(store, task.id)).toContain(REQUEUED);
    // Delayed (AX_DETACHED_RETRY_MS in worker.ts): an undelayed BullMQ job would reuse the id the running job holds.
    expect(enqueue).toHaveBeenCalledWith(task.id, { delayMs: 1_000 });
    expect(remote.prepare).not.toHaveBeenCalled();
  });

  it("then runs normally when it is processed again", async () => {
    const { store, task, worker, seen } = await setup("ax");
    await interrupted(store, task.id, payloadWithRunnerRoute({}, "ax"));
    await worker.processTask(task.id);

    await worker.processTask(task.id);

    expect(seen).toEqual([{ runnerRoute: "ax" }]);
  });

  it("is left to its live owner when another process still holds its claim", async () => {
    const { store, task, worker, enqueue } = await setup("ax");
    await store.updateTask(task.id, { status: "RUNNING", runOwner: "live-process",
      runClaimUntil: new Date(Date.now() + 60_000).toISOString(), payload: payloadWithRunnerRoute({}, "ax") });

    await worker.processTask(task.id);

    expect(await store.getTask(task.id)).toMatchObject({ status: "RUNNING", runOwner: "live-process" });
    expect(await logsOf(store, task.id)).not.toContain(REQUEUED);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("still refuses a RUNNING task without the route: it may have started on Docker before the switch", async () => {
    const { store, task, worker, enqueue } = await setup("ax");
    await interrupted(store, task.id, {});

    await worker.processTask(task.id);

    expect(await store.getTask(task.id)).toMatchObject({ status: "RUNNING", runOwner: "crashed-process" });
    const logs = await logsOf(store, task.id);
    expect(logs).toContain(REFUSED);
    expect(logs).not.toContain(REQUEUED);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("does not requeue a task that already has an AX record: it is recovered on AX as before", async () => {
    const { store, task, worker } = await setup("ax");
    await interrupted(store, task.id, { ...payloadWithRunnerRoute({}, "ax"),
      runnerSandbox: { version: 1, backend: "ax", name: "sandbox", atespace: "ci-agent", image: "ci-agent-ax-runner:local" } });

    await worker.processTask(task.id);

    expect((await store.getTask(task.id))!.status).not.toBe("PENDING");
    expect(await logsOf(store, task.id)).not.toContain(REQUEUED);
  });
});

describe("a Docker main backend (D-72 MR-5)", () => {
  it("writes no route at the claim, as before", async () => {
    const { store, task, worker } = await setup("docker");
    await worker.processTask(task.id);

    // Claimed and run (it fails later, at the credential injection, which does not matter here).
    expect((await logsOf(store, task.id))).toContain("Starting SLASH_REVIEW with codex");
    expect((await store.getTask(task.id))!.payload).not.toHaveProperty("runnerRoute");
    expect(remote.prepare).not.toHaveBeenCalled();
  });
});
