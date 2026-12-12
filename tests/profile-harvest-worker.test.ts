import { SubstrateReviewDispatcher } from "../apps/server/src/runtime/substrate/review-dispatch.ts";
import type { SubstrateReviewInput } from "../apps/server/src/runtime/substrate/review-receipt.ts";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_REVIEW_VIEW_CONFIG, type AppConfig } from "../apps/server/src/config.ts";
import { createCodexNativeOAuthCredentialDelivery, createCredentialDeliveryRegistry } from "../apps/server/src/credential-delivery.ts";
import { createProxyTaskTokenService } from "../apps/server/src/proxy-task-token.ts";
import { harvestResultOf } from "../apps/server/src/modules/project-profile/harvest-apply.ts";
import type { ProfileHarvestGitLab } from "../apps/server/src/modules/project-profile/harvest-collect.ts";
import { enqueueProfileHarvest } from "../apps/server/src/modules/project-profile/harvest-scheduler.ts";
import { projectProfileScope } from "../apps/server/src/project-profile.ts";
import { taskEnqueuePort } from "../apps/server/src/module-ports.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import type { WorkerAxRuntime } from "../apps/server/src/worker.ts";
import { createEnforceWorker } from "./helpers/enforce-worker.ts";
import type { BatchExecutionOptions, DockerAgentRunner, RunnerEvents } from "../packages/runner/src/index.ts";

/**
 * A PROFILE_HARVEST task through the real Worker (project-profile-design
 * §2.2.9): phase 1 writes harvest-input.json into a scratch directory the
 * runner mounts, phase 3 reads the agent's JSON. The cursor moves only when
 * the whole run succeeded; the directory is gone afterwards either way.
 */

let root: string | undefined;
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

const PROJECT_ID = 2048;
const MR_URL = "https://gitlab.example/fe/app/-/merge_requests/12";
const CURSOR = { cursorAt: "2026-11-10T00:00:00.000Z", cursorIid: 5 };

function config(workspaceRoot: string): AppConfig {
  return {
    port: 8787,
    publicBaseUrl: "https://agent.example",
    gitlabUrl: "https://gitlab.example",
    gitlabToken: "token",
    botUsername: "dev-agent-bot",
    agentGitUserName: "CI Agent",
    agentGitUserEmail: "ci-agent@example.com",
    ignoredUsers: [],
    mrAutoFixEnabled: false,
    defaultAgent: "codex",
    runnerImage: "runner:latest",
    workspaceRoot,
    defaultBranch: "main",
    reviewView: { ...DEFAULT_REVIEW_VIEW_CONFIG },
  };
}

const agentMessage = (text: string) => `${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } })}\n`;

function harvestGitLab(noteBody: string): ProfileHarvestGitLab {
  return {
    listEndedMergeRequests: vi.fn(async (_project: number | string, options: { state: string }) => ({
      items: options.state === "merged"
        ? [{ iid: 12, title: "金额", merged_at: "2026-11-16T08:00:00.000Z", updated_at: "2026-11-16T08:00:00.000Z", web_url: MR_URL, sha: "head12" }]
        : [],
      truncated: false,
    })),
    listAllMergeRequestDiscussions: vi.fn(async () => [{ id: "d1", notes: [{ id: 9912, body: noteBody, author: { username: "li.wei" }, created_at: "2026-11-12T00:00:00.000Z" }] }]),
    listMergeRequestCommits: vi.fn(async () => []),
    getCommitDiff: vi.fn(async () => []),
    getFileBlame: vi.fn(async () => []),
    compareRefs: vi.fn(async () => ({ diffs: [] })),
    getProjectFileRaw: vi.fn(async () => ""),
    listRepositoryTree: vi.fn(async () => ({ items: [], truncated: false })),
    getProject: vi.fn(async () => ({ id: PROJECT_ID, path_with_namespace: "fe/app", web_url: "https://gitlab.example/fe/app", default_branch: "main" })),
  };
}

async function setup(options: {
  native?: boolean;
  noteBody?: string;
  answer?: string;
  modelOverride?: { model: string };
  ax?: WorkerAxRuntime;
  oauthGateway?: boolean;
  /** consolidation-plan-2026-11 1.3 H5b: the runner throws this instead of answering. */
  runnerError?: string;
  /** H5b: done inside the runner, before it answers or throws. */
  during?: (store: InMemoryStore, taskId: string) => Promise<void>;
  /** H5b: harvest state written before the task is queued. */
  state?: Parameters<InMemoryStore["updateProfileHarvestState"]>[1];
} = {}) {
  root = mkdtempSync(path.join(tmpdir(), "profile-harvest-worker-"));
  const store = new InMemoryStore();
  await store.updateProfileHarvestState(PROJECT_ID, { enabled: true, ...CURSOR, ...options.state });
  let runningTaskId = "";
  const gitlab = harvestGitLab(options.noteBody ?? "接口层的金额字段一律用 string 传输，不要用 number，避免精度丢失");
  const seen: Array<Pick<BatchExecutionOptions, "prompt" | "workspaceHostPath" | "workspaceContainerPath" | "commandConfig"> &
    { input?: unknown; inputBytes?: string }> = [];
  const answer = options.answer ?? JSON.stringify({
    candidates: [
      { action: "new", title: "接口金额字段用 string", body: "接口层表示金额的字段必须用 string。", category: "correctness", strength: "must", globs: ["src/api/**"], evidence: ["note:12:9912"], confidence: 0.8 },
      { action: "new", title: "编造的规则", body: "没有证据。", category: "style", strength: "should", evidence: ["note:99:1"], confidence: 0.9 },
    ],
    replies: [],
  });
  const runner = {
    executePrompt: vi.fn(async (runOptions: BatchExecutionOptions, events: RunnerEvents) => {
      const file = runOptions.workspaceHostPath ? path.join(runOptions.workspaceHostPath, "harvest-input.json") : undefined;
      const inputBytes = file && existsSync(file) ? readFileSync(file, "utf8") : undefined;
      seen.push({
        prompt: runOptions.prompt,
        workspaceHostPath: runOptions.workspaceHostPath,
        workspaceContainerPath: runOptions.workspaceContainerPath,
        commandConfig: runOptions.commandConfig,
        input: inputBytes === undefined ? undefined : JSON.parse(inputBytes),
        inputBytes,
      });
      await options.during?.(store, runningTaskId);
      if (options.runnerError) throw new Error(options.runnerError);
      events.onStdout?.(agentMessage(answer));
      return 0;
    }),
  } as unknown as DockerAgentRunner;
  const workerConfig = config(root);
  const tokens = createProxyTaskTokenService(store);
  const oauthDelivery = createCodexNativeOAuthCredentialDelivery({ config: workerConfig, tokens });
  const project = { id: PROJECT_ID, pathWithNamespace: "fe/app" };
  const targetSha = "e".repeat(40);
  const start = vi.fn();
  let staged: SubstrateReviewInput | undefined;
  const substrateReview = options.native ? new SubstrateReviewDispatcher({
    project, gitlabOrigin: "https://gitlab.example", modelProvider: "codex-native-oauth",
    allowProjectChangeNotice: true, gitlab: gitlab as never, actors: { start }, runs: { get: async () => undefined },
    receipts: {
      stageInput: async (_id, _owner, _run, input) => { staged = input; return true; },
      stagedInput: async () => staged,
      result: async () => start.mock.calls.length ? { targetSha, status: "profile-harvest", draft: answer,
        usage: { input_tokens: 21, cached_input_tokens: 4, output_tokens: 8 } } : undefined,
    },
    plan: async () => ({ atespace: "ci", actorTemplate: { atespace: "ci", name: "profile" }, templateVersion: "v1", rules: [] }),
  }) : undefined;
  const worker = await createEnforceWorker(store, workerConfig, runner, undefined, {
    substrateReview, harvestGitLab: gitlab, enqueueTask: async () => undefined, ...(options.ax ? { ax: options.ax } : {}),
    ...(options.oauthGateway ? {
      credentialDelivery: oauthDelivery,
      credentialDeliveries: createCredentialDeliveryRegistry([oauthDelivery]),
    } : {}),
  });
  const queued = await enqueueProfileHarvest(
    { store, gitlab, tasks: taskEnqueuePort({ store, enqueue: async () => undefined,
      projectSnapshot: options.native ? { config: workerConfig, substrateChangeNoticeProject: project,
        gitlab: { getProject: gitlab.getProject, getBranchHeadSha: async () => targetSha } } : undefined }), config: { defaultAgent: "codex" } },
    { state: { projectId: PROJECT_ID, ...(options.modelOverride ? { modelOverride: options.modelOverride } : {}) }, now: new Date() },
  );
  if ("refused" in queued) throw new Error(queued.refused);
  const { task } = queued;
  runningTaskId = task.id;
  return { store, worker, runner, seen, tokens, taskId: task.id, start, staged: () => staged };
}

describe("PROFILE_HARVEST through the worker", () => {
  it.each(["docker", "ax"] as const)("routes %s harvest through the existing OAuth binding", async (backend) => {
    const startTask = vi.fn<WorkerAxRuntime["startTask"]>();
    const workspacePath = "/workspace/.ci-agent-runtime/repositories/platform-input-fixture";
    const ax = backend === "ax" ? {
      startTask,
      prepareProjectInputs: vi.fn(async () => ({
        workspacePath, writer: { path: `${workspacePath}/harvest-input.json`, writeInput: vi.fn(async () => {}) },
      })),
      workspaceConfig: { gitlabUrl: "https://gitlab.example", gitlabToken: "fixture-token", defaultBranch: "main" },
      db: { $queryRaw: async () => [{ now: new Date() }] },
    } as unknown as WorkerAxRuntime : undefined;
    const { store, worker, runner, tokens, taskId } = await setup({ ax, oauthGateway: true });
    const issue = vi.spyOn(tokens, "issue");
    startTask.mockImplementation(async input => {
      // AX records output through its execution checkpoint. The completion
      // handler reads the saved transcript rather than the optional observer.
      await store.addLog(input.task.id, "stdout", agentMessage('{"candidates":[],"replies":[]}'));
      return 0;
    });

    await worker.processTask(taskId);

    const completed = await store.getTask(taskId);
    expect(completed?.status, completed?.errorMessage).toBe("COMPLETED");
    expect(issue).toHaveBeenCalledOnce();
    expect(issue).toHaveBeenCalledWith(expect.objectContaining({ taskId }));
    const launch = ax ? startTask.mock.calls[0]?.[0].options : vi.mocked(runner.executePrompt).mock.calls[0]?.[0];
    const { token } = await issue.mock.results[0]!.value;
    expect(launch?.env?.CODEX_API_KEY).toBe(token);
    expect(launch?.env).not.toHaveProperty("CODEX_HOME");
    expect(launch?.commandConfig?.overrides).toEqual(expect.arrayContaining(["model_provider=ci_agent_chatgpt_oauth"]));
    expect(await tokens.resolve(token)).toBeUndefined();
  });

  it("runs scheduled collection in the pinned profile Actor and applies only evidenced proposals", async () => {
    const { store, worker, runner, taskId, start, staged } = await setup({ native: true, modelOverride: { model: "fixture-model" } });
    await worker.processTask(taskId);
    const task = (await store.getTask(taskId))!;
    expect(task.status, task.errorMessage).toBe("COMPLETED");
    expect(runner.executePrompt).not.toHaveBeenCalled();
    expect(start).toHaveBeenCalledOnce();
    expect(staged()).toMatchObject({ workspaceKind: "project-reference", targetSha: "e".repeat(40),
      targetBranch: "main", prompt: expect.stringContaining("/run/ci-agent-project-input/harvest-input.json") });
    expect(JSON.parse(staged()!.profileHarvest!.inputJson)).toMatchObject({ window: { mergeRequests: [12] },
      comments: [expect.objectContaining({ key: "note:12:9912" })] });
    expect(await store.listProfileRules(projectProfileScope(PROJECT_ID))).toEqual([
      expect.objectContaining({ status: "candidate", origin: "harvest_comment" }),
    ]);
    expect(harvestResultOf(task.payload)).toMatchObject({ candidatesCreated: 1, droppedEntries: 1, agentRan: true });
  });

  it("runs the agent on harvest-input.json mounted at /work and folds its candidates in", async () => {
    const { store, worker, runner, seen, taskId } = await setup();

    await worker.processTask(taskId);

    const task = (await store.getTask(taskId))!;
    expect(task.status).toBe("COMPLETED");
    expect(runner.executePrompt).toHaveBeenCalledTimes(1);
    expect(seen[0]!.workspaceContainerPath).toBe("/work");
    expect(seen[0]!.workspaceHostPath).toBe(path.join(root!, ".profile-harvest", taskId));
    expect(seen[0]!.input).toMatchObject({ comments: [expect.objectContaining({ key: "note:12:9912" })], window: { mergeRequests: [12] } });
    expect(seen[0]!.inputBytes).toBe(`${JSON.stringify(seen[0]!.input, null, 2)}\n`);
    expect(seen[0]!.prompt).toContain("/work/harvest-input.json");
    expect(seen[0]!.prompt).toContain("Scope: the whole project");
    // The scratch directory is removed once the task is done.
    expect(existsSync(seen[0]!.workspaceHostPath!)).toBe(false);

    const rules = await store.listProfileRules(projectProfileScope(PROJECT_ID));
    expect(rules).toEqual([expect.objectContaining({ status: "candidate", origin: "harvest_comment", title: "接口金额字段用 string" })]);
    expect(rules[0]!.evidence).toEqual([expect.objectContaining({ url: `${MR_URL}#note_9912` })]);
    expect(harvestResultOf(task.payload)).toMatchObject({ mergeRequests: 1, candidatesCreated: 1, droppedEntries: 1, agentRan: true });
    expect(await store.getProfileHarvestState(PROJECT_ID)).toMatchObject({
      cursorAt: "2026-11-16T08:00:00.000Z",
      cursorIid: 12,
      lastTaskId: taskId,
      consecutiveFailures: 0,
    });
  });

  it("gives the ordinary AX Worker's module the runtime-owned input writer", async () => {
    const workspacePath = "/workspace/repositories/fixture-project-input";
    const writeInput = vi.fn(async () => undefined);
    const prepareProjectInputs = vi.fn(async () => ({
      workspacePath, writer: { path: `${workspacePath}/harvest-input.json`, writeInput },
    }));
    const ax = {
      prepareProjectInputs,
      workspaceConfig: { gitlabUrl: "https://gitlab.example", gitlabToken: "fixture-token", defaultBranch: "main" },
      db: { $queryRaw: async () => [{ now: new Date() }] },
    } as unknown as WorkerAxRuntime;
    const { store, worker, runner, taskId } = await setup({ ax, noteBody: "LGTM" });

    await worker.processTask(taskId);

    expect(prepareProjectInputs).toHaveBeenCalledOnce();
    expect(prepareProjectInputs).toHaveBeenCalledWith(expect.objectContaining({
      task: expect.objectContaining({ id: taskId, trigger: "PROFILE_HARVEST" }),
      runOwner: expect.any(String),
    }));
    expect(writeInput).toHaveBeenCalledOnce();
    expect(writeInput).toHaveBeenCalledWith(expect.objectContaining({
      window: expect.objectContaining({ mergeRequests: [12] }),
    }));
    expect(await store.getTask(taskId)).toMatchObject({ status: "COMPLETED", workspacePath });
    expect(runner.executePrompt).not.toHaveBeenCalled();
    expect(existsSync(path.join(root!, ".profile-harvest", taskId))).toBe(false);
  });

  it("launches the agent with the project's harvest model override", async () => {
    const { store, worker, seen, taskId } = await setup({ modelOverride: { model: "gpt-harvest-mini" } });

    await worker.processTask(taskId);

    expect((await store.getTask(taskId))!.status).toBe("COMPLETED");
    expect(seen[0]!.commandConfig?.overrides).toContain("model=gpt-harvest-mini");
  });

  it("completes without a runner and without tokens when nothing is worth extracting", async () => {
    const { store, worker, runner, taskId } = await setup({ noteBody: "LGTM" });

    await worker.processTask(taskId);

    const task = (await store.getTask(taskId))!;
    expect(task.status).toBe("COMPLETED");
    expect(runner.executePrompt).not.toHaveBeenCalled();
    expect(harvestResultOf(task.payload)).toMatchObject({ agentRan: false, tokens: 0, mergeRequests: 1, candidatesCreated: 0 });
    // The MR was looked at: the cursor moves past it.
    expect(await store.getProfileHarvestState(PROJECT_ID)).toMatchObject({ cursorIid: 12, monthTokens: 0 });
    expect(existsSync(path.join(root!, ".profile-harvest", taskId))).toBe(false);
  });

  it("fails on output that is not the JSON, leaves the cursor and counts the failure (acceptance 3)", async () => {
    const { store, worker, taskId } = await setup({ answer: "没有找到可以推广的约定。" });

    await worker.processTask(taskId);

    const task = (await store.getTask(taskId))!;
    expect(task.status).toBe("FAILED");
    expect(task.errorMessage).toContain("没有合法的候选 JSON");
    const state = await store.getProfileHarvestState(PROJECT_ID);
    expect(state).toMatchObject({ ...CURSOR, consecutiveFailures: 1, lastError: expect.stringContaining("没有合法的候选 JSON") });
    expect(state.pausedReason).toBeUndefined();
    expect(await store.listProfileRules(projectProfileScope(PROJECT_ID))).toEqual([]);
    expect(existsSync(path.join(root!, ".profile-harvest", taskId))).toBe(false);
  });
});

describe("PROFILE_HARVEST through its agent handler (consolidation-plan-2026-11 1.3 H5b)", () => {
  it("blocks on an auth failure and fails on anything else, with the same cursor and failure count either way", async () => {
    for (const [message, status] of [["codex auth expired", "BLOCKED_AUTH"], ["container crashed", "FAILED"]] as const) {
      const { store, worker, taskId } = await setup({ runnerError: message });

      await worker.processTask(taskId);

      const task = (await store.getTask(taskId))!;
      expect(task).toMatchObject({ status, errorMessage: message });
      const logs = (await store.getLogs(taskId)).map((log) => log.message);
      expect(logs).toContain(`Task failed: ${message}`);
      expect(logs).toContain("画像收集连续失败 1 次，游标未推进");
      expect(await store.getProfileHarvestState(PROJECT_ID)).toMatchObject({ ...CURSOR, consecutiveFailures: 1 });
      expect(existsSync(path.join(root!, ".profile-harvest", taskId))).toBe(false);
    }
  });

  it("stays CANCELLED when it is cancelled while the agent runs, and writes no completion", async () => {
    const { store, worker, taskId } = await setup({
      during: async (runStore, id) => {
        await runStore.updateTask(id, { status: "CANCELLED" });
      },
    });

    await worker.processTask(taskId);

    const task = (await store.getTask(taskId))!;
    expect(task.status).toBe("CANCELLED");
    const logs = (await store.getLogs(taskId)).map((log) => log.message);
    expect(logs.some((message) => message.startsWith("Task cancelled: "))).toBe(true);
    expect(logs.some((message) => message.startsWith("Task failed"))).toBe(false);
    expect(logs).not.toContain("Task completed");
    expect(existsSync(path.join(root!, ".profile-harvest", taskId))).toBe(false);
  });

  it("counts a failed run's tokens against the month and pauses the project once the month's cap is reached", async () => {
    const { store, worker, taskId } = await setup({ runnerError: "container crashed", state: { monthlyTokenCap: 100 } });
    vi.spyOn(store, "listTokenUsageEvents").mockResolvedValue([
      { id: "e1", logId: "l1", frameIndex: 0, taskId, projectPath: "fe/app", timestamp: new Date().toISOString(), inputTokens: 150, outputTokens: 0, cachedInputTokens: 0, totalTokens: 150 },
    ]);

    await worker.processTask(taskId);

    expect((await store.getTask(taskId))!.status).toBe("FAILED");
    expect((await store.getLogs(taskId)).map((log) => log.message)).toContain("画像收集：失败任务消耗的 150 token 已计入本月额度");
    expect(await store.getProfileHarvestState(PROJECT_ID)).toMatchObject({ monthTokens: 150, pausedReason: "monthly_cap" });
  });
});
