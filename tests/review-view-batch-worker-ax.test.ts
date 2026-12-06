// !658 review ①: a batched review view on AX through the real Worker and the production view handler, the agent's output
// reaching the round parsers through the real execution checkpoints (runAxExecution), as in production.
//
// tests/review-view-batch-worker.test.ts drives the same view on Docker, where the runner hands its output to the Worker's
// line callbacks. On AX the output reaches the Task's log only through runAxExecution's checkpoints; before this fix the
// round parsers saw none of it, so the plan fell back to directory groups and every group failed.
//
// Mocked modules (paths checked against the importing files):
// - ../apps/server/src/runtime/ax/workspace/ax-task-workspace.ts (loaded by worker.ts and ax-agent-input-writer.ts): the
//   sandbox workspace preparation, and the input installation, which copies the staged inputs into a local mirror of the
//   sandbox's workspace so the stand-in agent reads the manifests the handler wrote;
// - ../apps/server/src/workspace-snapshot.ts ("./workspace-snapshot.ts"): the host snapshot is the fixture's git repository;
// - ../apps/server/src/runtime/ax/session/ax-source-sandbox-read.ts (dynamic import in worker.ts): the review ran on Docker, so no history;
// - ../apps/server/src/runtime/ax/session/history.ts ("./runtime/ax/session/history.ts"): each round's exported session, carried on;
// - ../apps/server/src/runtime/ax/execution/ax-task-agent.ts ("./runtime/ax/execution/ax-task-agent.ts"): runTaskAxNativeAgent only, standing for its credential
//   steps; it runs the REAL runAxExecution with the callback the Worker gives it, as the real one does
//   (tests/ax-task-agent-output.test.ts);
// - ../packages/runner/src/ax/execution.ts ("@ci-agent/runner/src/ax/execution.ts" in runtime/ax/execution/checkpoint.ts): the process start
//   and follow, which stream the stand-in agent's frames through the real checkpoint coordinator.
// The production view handler runs as it is; only its backendSupport is replaced to declare AX supported (2.3-8 does that).
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_REVIEW_VIEW_CONFIG, loadConfig } from "../apps/server/src/config.ts";
import { runAxExecution } from "../apps/server/src/runtime/ax/execution/checkpoint.ts";
import { taskEnqueuePort } from "../apps/server/src/module-ports.ts";
import { createReviewViewTask } from "../apps/server/src/modules/review-view/task.ts";
import type { AgentTaskHandler } from "../apps/server/src/ports/task-handler.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import type { WorkerPreparationDependencies } from "../apps/server/src/worker.ts";
import type { AgentRunner } from "../packages/runner/src/agent-runner.ts";
import type { AxTask } from "../packages/runner/src/ax/client.ts";
import { REVIEW_VIEW_COMPARE_TOKEN_PHASE } from "../packages/shared/src/index.ts";
import { createEnforceWorker, defaultTaskHandlers } from "./helpers/enforce-worker.ts";

const lower = vi.hoisted(() => ({ prepare: vi.fn(), operate: vi.fn(), snapshot: vi.fn(), read: vi.fn(), history: vi.fn(), agent: vi.fn(),
  start: vi.fn(), recover: vi.fn(), follow: vi.fn() }));
vi.mock("../apps/server/src/runtime/ax/workspace/ax-task-workspace.ts", async (original) => ({ ...await original<object>(),
  prepareTaskAxWorkspace: lower.prepare, operateTaskAxWorkspace: lower.operate }));
vi.mock("../apps/server/src/workspace-snapshot.ts", async (original) => ({ ...await original<object>(), prepareReviewViewSnapshot: lower.snapshot }));
vi.mock("../apps/server/src/runtime/ax/session/ax-source-sandbox-read.ts", async (original) => ({ ...await original<object>(), readAxSourceSessionHistory: lower.read }));
vi.mock("../apps/server/src/runtime/ax/session/history.ts", async (original) => ({ ...await original<object>(), readAxExecutionSessionHistory: lower.history }));
vi.mock("../apps/server/src/runtime/ax/execution/ax-task-agent.ts", async (original) => ({ ...await original<object>(), runTaskAxNativeAgent: lower.agent }));
vi.mock("../packages/runner/src/ax/execution.ts", async (original) => ({ ...await original<object>(),
  startAxExecution: lower.start, recoverAxExecution: lower.recover, followAxExecution: lower.follow }));

const SANDBOX = "/workspace/.ci-agent-runtime/repositories/123-commits-view";
let dirs: string[] = [];
afterEach(() => {
  vi.clearAllMocks();
  for (const fn of Object.values(lower)) fn.mockReset();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

/** Three code files in two directories, all changed: over a two-file budget (as tests/review-view-batch-worker.test.ts). */
function gitRepo(): { workspace: string; base: string; head: string } {
  const dir = tempDir("review-view-batch-ax-");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  mkdirSync(path.join(dir, "server"));
  mkdirSync(path.join(dir, "web"));
  const write = (version: string) => {
    writeFileSync(path.join(dir, "server/a.go"), `package server\n\nfunc A() string {\n\treturn "${version}"\n}\n`);
    writeFileSync(path.join(dir, "server/b.go"), `package server\n\nfunc B() string {\n\treturn "${version}"\n}\n`);
    writeFileSync(path.join(dir, "web/c.ts"), `export const c = "${version}";\n`);
  };
  write("old");
  git("add", ".");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  write("new");
  git("add", ".");
  git("commit", "-qm", "head");
  return { workspace: dir, base, head: git("rev-parse", "HEAD") };
}

const frame = (value: unknown) => `${JSON.stringify(value)}\n`;
const agentMessage = (text: string) => frame({ type: "item.completed", item: { type: "agent_message", text } });
const reviewAnswer = JSON.stringify({
  changeSummary: "返回值改为 new",
  comments: [{ category: "suggestion", severity: "low", title: "常量可以集中", body: "body", path: "web/c.ts", line: 1 }],
});
const planAnswer = JSON.stringify({
  batch: { title: "返回值统一改为 new", summary: "服务端两个函数与前端常量一起改。" },
  groups: [
    { groupId: "g1", title: "服务端返回值", summary: "A 与 B 改为返回 new。", fileIds: ["f1", "f2"] },
    { groupId: "g2", title: "前端常量", summary: "常量 c 改为 new。", fileIds: ["f3"] },
  ],
});

/** §17.2: the input directory the prompt names for this round. */
function inputDirOf(prompt: string): string {
  return /`(\.ci-agent\/review-view\/groups\/g\d+)\/diff-manifest\.json`/.exec(prompt)?.[1] ?? ".ci-agent/review-view";
}

/** A group answer covering every hunk of the manifest the round was given (read from the mirror of the sandbox). */
function groupAnswer(mirror: string, prompt: string): string {
  const manifest = JSON.parse(readFileSync(path.join(mirror, inputDirOf(prompt), "diff-manifest.json"), "utf8")) as {
    files: Array<{ newPath: string; hunks: Array<{ hunkId: string }> }>;
  };
  return JSON.stringify({
    schemaVersion: 1,
    batch: { title: "本组改动", summary: "返回值改为 new。" },
    units: [{
      unitId: "u1", title: "返回值改为 new", tier: "agentic", tierReason: "机械替换",
      hunkIds: manifest.files.flatMap((file) => file.hunks.map((hunk) => hunk.hunkId)),
      narrative: {
        facts: [{ text: "返回值改为 new。", evidenceId: "e1" }], briefed: [{ text: "统一返回值。" }],
        explained: [{ text: "所有调用方都会看到新值。" }], guided: [{ text: "无需人工决定。" }],
      },
      suggestion: { verdict: "approve", items: [] },
    }],
    evidence: [{ id: "e1", kind: "source", label: "源码", path: manifest.files[0]!.newPath, startLine: 1 }],
  });
}

async function setup(options: { withComparison?: boolean; afterRun?: (kind: "plan" | "group" | "other") => void } = {}) {
  const { workspace, base, head } = gitRepo();
  const mirror = tempDir("review-view-batch-ax-sandbox-");
  const home = tempDir("review-view-batch-ax-auth-");
  writeFileSync(path.join(home, "auth.json"), JSON.stringify({ tokens: { access_token: "fixture-access", refresh_token: "fixture-refresh" } }), { mode: 0o600 });
  const config = loadConfig({ GITLAB_URL: "https://gitlab.example", GITLAB_FE_PR_TOKEN: "fixture-token", CODEX_HOME: home });
  config.reviewView = { ...DEFAULT_REVIEW_VIEW_CONFIG, batchMaxFiles: 2 };
  const store = new InMemoryStore();
  const project = { id: 123, pathWithNamespace: "group/project", defaultBranch: "main" };
  const mergeRequest = { iid: 7, title: "Return new", sourceBranch: "feature", targetBranch: "main", webUrl: "https://gitlab.example/group/project/-/merge_requests/7" };
  await store.updateProjectSettings(project.id, { reviewViewMode: "on", reviewViewTiming: "immediate" });
  // The MR as a review on AX leaves it: no Docker container (an empty name, as the lifecycle copies it, is none).
  await store.upsertMergeRequestLifecycle({ projectId: project.id, mergeRequestIid: mergeRequest.iid, generation: 1, containerId: "",
    workspacePath: workspace, headSha: head, lastReviewedSha: head, status: "OPEN" });
  // The completed review the view continues, with its answer in its log.
  const created = await store.createTask({ trigger: "MR_ASSIGNED_REVIEW", project, mergeRequest, agent: "codex", payload: {}, headSha: head, generation: 1 });
  for (const line of [frame({ type: "thread.started", thread_id: "review-session" }), agentMessage(reviewAnswer)]) await store.addLog(created.id, "stdout", line);
  const review = await store.updateTask(created.id, { status: "COMPLETED", completedAt: new Date().toISOString() });
  let baselineId: string | undefined;
  if (options.withComparison) {
    const baseline = await store.createReviewView({ projectId: project.id, mergeRequestIid: mergeRequest.iid, generation: 1,
      headSha: base, baseSha: base, startSha: base, reviewTaskId: review.id, status: "GENERATING" });
    baselineId = baseline.view.id;
    await store.updateReviewView(baselineId, {
      status: "READY",
      diff: { headSha: base, baseSha: base, startSha: base, files: [], truncated: false },
      view: {
        schemaVersion: 1, batch: { title: "上一版", summary: "上一版摘要。" }, groups: [], evidence: [],
        units: [{
          unitId: "g1.u1", groupId: "g1", title: "旧单元", tier: "human", tierReason: "",
          hunkIds: [], hunkCount: 0, keyLines: [], blastRadius: [], conflicts: [],
          narrative: { facts: [], briefed: [], explained: [], guided: [] },
          suggestion: { verdict: "request_changes",
            items: [{ itemId: "g1.u1.s1", text: "核对配置。", evidenceIds: [], findingIndexes: [] }], findingIndexes: [] },
        }],
      },
    });
  }
  const { view } = await store.createReviewView({ projectId: project.id, mergeRequestIid: mergeRequest.iid, generation: 1, headSha: head,
    baseSha: base, startSha: base, reviewTaskId: review.id, status: "GENERATING" });
  const viewTask = await createReviewViewTask({ store, tasks: taskEnqueuePort({ store }), view, sourceTask: review, reviewTaskId: review.id,
    coldStart: false, dedupeNonce: "auto", generationTrigger: "immediate" });
  if (!viewTask.ok) throw new Error(`no view task: ${viewTask.reason}`);

  const gitlab = {
    createMergeRequestNote: vi.fn(async () => ({ id: 501 })), updateMergeRequestNote: vi.fn(async () => undefined),
    createIssueNote: vi.fn(async () => undefined), createMergeRequestDiscussion: vi.fn(async () => ({ id: "disc-1", notes: [{ id: 901 }] })),
    getMergeRequest: vi.fn(async () => ({ title: "Return new", description: "", source_branch: "feature", target_branch: "main",
      diff_refs: { base_sha: base, start_sha: base, head_sha: head }, changes_count: "3" })),
    listMergeRequestClosesIssues: vi.fn(async () => []), getIssue: vi.fn(async () => { throw new Error("unexpected"); }),
    listIssueNotes: vi.fn(async () => []), createDraftMergeRequest: vi.fn(async () => { throw new Error("unexpected"); }),
  };
  const staged = new Map<string, string>();
  const sandboxes = new Map<string, AxTask>();
  const writeFile = vi.fn(async (_ref: unknown, file: string, content: string | Buffer, _signal?: AbortSignal) => {
    staged.set(file, String(content));
  });
  const ax = { finishWorkspaceWriter: vi.fn(async () => undefined), guest: { stopProcess: vi.fn(), writeFile },
    db: { $queryRaw: async () => [{ now: new Date() }] }, atespace: "ci-agent", image: "ci-agent-ax-runner:local", timeoutMs: 5_000,
    client: { ensureTask: vi.fn(async (sandbox: AxTask) => {
      if (!sandboxes.has(sandbox.metadata.name)) sandboxes.set(sandbox.metadata.name, { ...sandbox, status: { phase: "Suspended" } });
      return sandboxes.get(sandbox.metadata.name)!;
    }), resumeTask: vi.fn(async (metadata: { name: string }) => {
      const sandbox = sandboxes.get(metadata.name)!;
      sandbox.status = { phase: "Running" };
      return sandbox;
    }), waitForReady: vi.fn(async (metadata: unknown) => ({ metadata })), getTask: vi.fn(), suspendTask: vi.fn() },
    workspaceConfig: { gitlabUrl: config.gitlabUrl, gitlabToken: "fixture-token", defaultBranch: "main" } } as unknown as NonNullable<WorkerPreparationDependencies["ax"]>;

  lower.snapshot.mockResolvedValue({ path: workspace, elapsedMs: 1, retain: () => () => undefined, release: vi.fn(async () => undefined) });
  lower.prepare.mockImplementation(async (context: { taskId: string }) => {
    await store.updateTask(context.taskId, { workspacePath: SANDBOX, runnerExecution: { backend: "ax", revision: 1, phase: "exited", exitCode: 0,
      execution: { task: { name: "sandbox", atespace: "ci-agent" }, executionId: "ws-prepare-1", requestHash: "d".repeat(64), requestPath: "/r", directory: "/d" },
      offsets: { stdout: 0, stderr: 0 } } } as never);
    return { workspacePath: SANDBOX, headSha: head, executionId: "ws-prepare-1" };
  });
  // The sandbox command's installInputs: the staged files into the workspace (here its local mirror).
  lower.operate.mockImplementation(async (_context: unknown, operation: { kind: string; directory: string; staging: string; files: string[]; remove: string[] }) => {
    for (const name of operation.remove) rmSync(path.join(mirror, operation.directory, name), { recursive: true, force: true });
    for (const name of operation.files) {
      const target = path.join(mirror, operation.directory, name);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, staged.get(`${operation.staging}/${name}`) ?? "");
    }
    return { kind: operation.kind, value: null };
  });
  lower.read.mockResolvedValue({ status: "fresh", reason: "source_not_run_on_ax", files: [] });
  lower.history.mockImplementation(async (input: { execution: { executionId: string } }) => ({ status: "resumed",
    sessionId: `s-${input.execution.executionId.slice(-8)}`,
    files: [{ path: `.codex/sessions/2026/12/01/s-${input.execution.executionId.slice(-8)}.jsonl`, content: Buffer.from("{}\n") }] }));

  // The stand-in agent: what each execution prints, by the prompt it was launched with.
  const prompts = new Map<string, string>();
  const runs: Array<{ executionId: string; kind: "plan" | "group" | "other"; forked?: string }> = [];
  lower.start.mockImplementation(async (_guest: unknown, execution: { executionId: string }) => ({ processId: `process-${execution.executionId}` }));
  lower.recover.mockResolvedValue(undefined);
  lower.follow.mockImplementation(async (_guest: unknown, execution: { executionId: string }, _processId: string,
    options: { onOutput: (source: "stdout" | "stderr", data: Buffer) => Promise<void> }) => {
    const prompt = prompts.get(execution.executionId) ?? "";
    const kind = prompt.includes("Review view plan contract:") ? "plan" : prompt.includes("Review view result contract:") ? "group" : "other";
    const comparison = prompt.includes("Review view comparison round contract:");
    const answer = comparison
      ? JSON.stringify({ previousItems: [{ itemId: "g1.u1.s1", status: "unknown", note: "待核对。" }] })
      : kind === "plan" ? planAnswer : kind === "group" ? groupAnswer(mirror, prompt) : "{}";
    // A fork reports totals accumulated since the plan's thread, even when the notification and first usage share one chunk.
    const usage = kind === "plan" ? { input_tokens: 100, output_tokens: 10 }
      : comparison ? { input_tokens: 140, output_tokens: 17 } : { input_tokens: 125, output_tokens: 15 };
    await options.onOutput("stdout", Buffer.from(
      frame({ type: "thread.started", thread_id: `s-${execution.executionId.slice(-8)}` }) + agentMessage(answer) +
      frame({ type: "turn.completed", usage: { ...usage, cached_input_tokens: 0 } }),
    ));
    return { exitCode: 0, offsets: { stdout: 0, stderr: 0 } };
  });
  const { taskAxAgentExecutionId } = await import("../apps/server/src/runtime/ax/execution/ax-task-agent.ts");
  lower.agent.mockImplementation(async (input: { store: InMemoryStore; guest: never; taskRef: { name: string; atespace: string }; taskId: string;
    runOwner: string; stage: string; timeoutMs: number; redactor: never; options: { prompt: string; abortSignal?: AbortSignal; continuation?: { kind: "resume" | "fork"; id: string } };
    tokenPhase?: string; onFinalizing?: () => void; onOutput?: (stream: "stdout" | "stderr", chunk: string) => void }) => {
    const executionId = taskAxAgentExecutionId(input.taskId, input.stage);
    const execution = { task: { ...input.taskRef }, executionId, requestHash: "e".repeat(64),
      requestPath: `/workspace/.ci-agent-runtime/state/.ci-agent/executions/${executionId}/request.json`,
      directory: `/workspace/.ci-agent-runtime/state/.ci-agent/executions/${executionId}` };
    prompts.set(executionId, input.options.prompt);
    const kind = input.options.prompt.includes("Review view plan contract:") ? "plan" : input.options.prompt.includes("Review view result contract:") ? "group" : "other";
    const fork = input.options.continuation?.kind === "fork" ? input.options.continuation.id : undefined;
    runs.push({ executionId, kind, ...(fork ? { forked: fork } : {}) });
    // As the real stage: the execution runs through the checkpoint coordinator with the Worker's output callback.
    const exitCode = await runAxExecution({ store: input.store, guest: input.guest, taskId: input.taskId, runOwner: input.runOwner, execution,
      timeoutMs: input.timeoutMs, redactor: input.redactor, signal: input.options.abortSignal, onPersistedOutput: input.onOutput,
      ...(input.tokenPhase || fork ? {
        agentUsage: { tokenPhase: input.tokenPhase, forkedFrom: fork },
      } : {}),
    });
    const result = { ...execution, agentResult: { execution, exitCode, providerResolved: { actual: "default" } } };
    const payload = (await input.store.getTask(input.taskId))!.payload as Record<string, unknown>;
    await input.store.updateTask(input.taskId, { payload: { ...payload, axNativeResult: result,
      axNativeStageResults: { ...(payload.axNativeStageResults as object ?? {}), [executionId]: result } } } as never);
    input.onFinalizing?.();
    options.afterRun?.(kind);
    return exitCode;
  });

  const preparation: WorkerPreparationDependencies = { ax, gitlabClient: gitlab as never, enqueueTask: async () => undefined };
  // The production view handler, declaring AX supported as 2.3-8 makes it.
  const production = defaultTaskHandlers(store, config, preparation).registry.forTrigger("MR_REVIEW_VIEW") as AgentTaskHandler;
  const handler: AgentTaskHandler = { ...production, backendSupport: () => ({ status: "supported" }) };
  preparation.taskHandlers = defaultTaskHandlers(store, config, preparation, { handlers: [handler] });
  const docker = { executePrompt: vi.fn(), executePromptInContainer: vi.fn(), checkAuth: vi.fn(), ensurePersistentContainer: vi.fn() };
  const worker = await createEnforceWorker(store, config, docker as unknown as AgentRunner, undefined, preparation);
  return { store, worker, view, baselineId, viewTaskId: viewTask.task.id, runs, docker, ax, writeFile };
}

describe("a batched review view on AX through the worker (!658 review ①)", () => {
  it("parses the plan and every group from the output the executions persist, and publishes the planned groups", async () => {
    const f = await setup();
    await f.worker.processTask(f.viewTaskId);

    const task = (await f.store.getTask(f.viewTaskId))!;
    const view = (await f.store.getReviewView(f.view.id))!;
    expect(f.docker.executePrompt).not.toHaveBeenCalled();
    expect(task.status).toBe("COMPLETED");
    expect(f.runs.map((run) => run.kind)).toEqual(["plan", "group", "group"]);
    // Each round its own execution; the groups fork the session the plan left (carried from its execution).
    expect(new Set(f.runs.map((run) => run.executionId)).size).toBe(3);
    expect(f.runs.slice(1).every((run) => run.forked === `s-${f.runs[0]!.executionId.slice(-8)}`)).toBe(true);

    expect(view.status).toBe("READY");
    // The plan's own groups, not directory groups (V11.plan_failed) from an answer the parser never saw.
    expect(view.validation?.repairs.some((repair) => repair.rule === "V11.plan_failed")).toBeFalsy();
    expect(view.view!.batch.title).toBe("返回值统一改为 new");
    expect(view.view!.groups.map((group) => [group.groupId, group.title, group.status])).toEqual([
      ["g1", "服务端返回值", "ok"],
      ["g2", "前端常量", "ok"],
    ]);

    // Each answer is in the task's log once: the Worker took the persisted output, never persisting it again.
    const stdout = (await f.store.getLogs(f.viewTaskId)).filter((log) => log.stream === "stdout").map((log) => log.message).join("");
    expect(stdout.split("返回值统一改为 new").length - 1).toBe(1);
  });

  it("counts AX fork increments once and records automatic comparison usage separately", async () => {
    const f = await setup({ withComparison: true });
    await f.worker.processTask(f.viewTaskId);

    expect(f.runs.map((run) => run.kind)).toEqual(["plan", "group", "group", "other"]);
    expect(await f.store.getReviewView(f.view.id)).toMatchObject({ status: "READY", stats: { tokens: 170, compareTokens: 47 } });
    expect(await f.store.findReviewViewComparison(f.baselineId!, f.view.id, "auto"))
      .toMatchObject({ status: "READY", tokens: 47 });
    const events = await f.store.listTokenUsageEvents("2000-01-01", "2100-01-01");
    expect(events.filter((event) => event.taskId === f.viewTaskId).map(({ totalTokens, phase }) => [totalTokens, phase]))
      .toEqual([[110, undefined], [30, undefined], [30, undefined], [47, REVIEW_VIEW_COMPARE_TOKEN_PHASE]]);
  });

  it("starts no further execution once the shutdown began after the plan: no group's input installation, no group round (!658 review ③)", async () => {
    let shutdown: Promise<unknown> | undefined;
    let writesAtShutdown = 0;
    let operationsAtShutdown = 0;
    let f: Awaited<ReturnType<typeof setup>> | undefined;
    f = await setup({ afterRun: (kind) => {
      if (kind !== "plan" || shutdown) return;
      // The plan's execution finalized (its controller left the shutdown set); the shutdown begins before the groups.
      writesAtShutdown = (f!.ax.guest as unknown as { writeFile: { mock: { calls: unknown[] } } }).writeFile.mock.calls.length;
      operationsAtShutdown = lower.operate.mock.calls.length;
      shutdown = f!.worker.shutdown(5_000).then(() => undefined, (error: unknown) => error);
    } });
    await f.worker.processTask(f.viewTaskId);
    expect(await shutdown).toBeUndefined();
    expect(f.runs.map((run) => run.kind)).toEqual(["plan"]);
    // No group's inputs staged or installed after the shutdown began: those would be new remote executions.
    expect((f.ax.guest as unknown as { writeFile: { mock: { calls: unknown[] } } }).writeFile.mock.calls.length).toBe(writesAtShutdown);
    expect(lower.operate.mock.calls.length).toBe(operationsAtShutdown);
    // Detached for the shutdown, left to the next boot (which fails it closed, 2.3-6b-5): not failed or completed here.
    expect((await f.store.getTask(f.viewTaskId))?.status).toBe("RUNNING");
  });
  it("aborts the first group staging write already in flight when AX shutdown starts", async () => {
    let writing!: (signal: AbortSignal) => void;
    const enteredWrite = new Promise<AbortSignal>((resolve) => { writing = resolve; });
    let releaseWrite!: () => void;
    const released = new Promise<void>((resolve) => { releaseWrite = resolve; });
    let f: Awaited<ReturnType<typeof setup>>;
    f = await setup({ afterRun: (kind) => {
      if (kind !== "plan") return;
      f.writeFile.mockImplementationOnce(async (_ref, _file, _content, signal) => {
        if (!signal) throw new Error("AX staging write did not receive its cancellation signal");
        const aborted = new Promise<never>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
        writing(signal);
        await Promise.race([aborted, released]);
      });
    } });
    const work = f.worker.processTask(f.viewTaskId);
    const signal = await Promise.race([
      enteredWrite,
      work.then(() => { throw new Error("The first group never started staging its input"); }),
    ]);
    const operationsBeforeShutdown = lower.operate.mock.calls.length;
    const shutdown = await f.worker.shutdown(1_000).then(() => undefined, (error: unknown) => error);
    releaseWrite();
    await work;

    expect(shutdown).toBeUndefined();
    expect(signal.aborted).toBe(true);
    expect(lower.operate.mock.calls.length).toBe(operationsBeforeShutdown);
    expect(f.runs.map((run) => run.kind)).toEqual(["plan"]);
    const task = await f.store.getTask(f.viewTaskId);
    expect(task?.status).toBe("RUNNING");
    expect(task?.runOwner).toBeUndefined();
    expect((await f.store.getLogs(f.viewTaskId)).map((log) => log.message)).toContain("AX worker detached for shutdown");
  });

});
