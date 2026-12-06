// Phase 2 2.3-6b-3: a review view on AX resumes its review's Codex session (Worker.prepareAxSnapshotResume) and starts
// cold under its own execution when the resume fails (runResumable).
//
// Mocked modules (paths checked against the Worker's own imports, as tests/worker-ax-snapshot.test.ts):
// - ../apps/server/src/runtime/ax/workspace/ax-task-workspace.ts ("./runtime/ax/workspace/ax-task-workspace.ts"): the sandbox workspace preparation;
// - ../apps/server/src/workspace-snapshot.ts ("./workspace-snapshot.ts"): the host snapshot;
// - ../apps/server/src/runtime/ax/session/ax-source-sandbox-read.ts ("./runtime/ax/session/ax-source-sandbox-read.ts", dynamic import): readAxSourceSessionHistory,
//   whose own lease / resume / read is tests/ax-source-sandbox-read.test.ts;
// - ../apps/server/src/runtime/ax/execution/ax-task-agent.ts ("./runtime/ax/execution/ax-task-agent.ts"): runTaskAxNativeAgent only (axRoundStage and the rest are real).
// The Worker's preparation, context reuse, runResumable and the AX dispatch run for real. A test handler stands for the
// review view's (both declare AX supported since 2.3-8) so the cases need no review view rows.
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { AgentTaskHandler } from "../apps/server/src/ports/task-handler.ts";
import type { WorkerPreparationDependencies } from "../apps/server/src/worker.ts";
import { loadConfig } from "../apps/server/src/config.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { mergeRunnerContextReusePayload, NATIVE_RESUME_FALLBACK_PREFIX, runnerContextReuseEnabled, runnerContextReuseFromPayload } from "../apps/server/src/context-reuse.ts";
import type { AxTask } from "../packages/runner/src/ax/client.ts";
import type { AgentRunner } from "../packages/runner/src/agent-runner.ts";
import { createEnforceWorker, defaultTaskHandlers } from "./helpers/enforce-worker.ts";

const remote = vi.hoisted(() => ({ prepare: vi.fn(), operate: vi.fn(), snapshot: vi.fn(), read: vi.fn(), run: vi.fn(), history: vi.fn() }));
vi.mock("../apps/server/src/runtime/ax/workspace/ax-task-workspace.ts", async (original) => ({ ...await original<object>(),
  prepareTaskAxWorkspace: remote.prepare, operateTaskAxWorkspace: remote.operate }));
vi.mock("../apps/server/src/workspace-snapshot.ts", async (original) => ({ ...await original<object>(), prepareReviewViewSnapshot: remote.snapshot }));
vi.mock("../apps/server/src/runtime/ax/session/ax-source-sandbox-read.ts", async (original) => ({ ...await original<object>(), readAxSourceSessionHistory: remote.read }));
vi.mock("../apps/server/src/runtime/ax/execution/ax-task-agent.ts", async (original) => ({ ...await original<object>(), runTaskAxNativeAgent: remote.run }));
// 2.3-6b-4: the history each AX round's execution exported, read back after the round (its own parsing is tested in
// tests/ax-session-history.test.ts and tests/ax-task-session-history.test.ts).
vi.mock("../apps/server/src/runtime/ax/session/history.ts", async (original) => ({ ...await original<object>(), readAxExecutionSessionHistory: remote.history }));

const HEAD = "a".repeat(40);
const SANDBOX = "/workspace/.ci-agent-runtime/repositories/1-commits-view";
const HISTORY = { path: ".codex/sessions/2026/12/01/review-session.jsonl", content: Buffer.from("{\"type\":\"session_meta\"}\n") };
let root: string | undefined;
afterEach(async () => {
  vi.clearAllMocks();
  for (const fn of Object.values(remote)) fn.mockReset();
  if (root) await rm(root, { recursive: true, force: true });
  root = undefined;
});

/** A review view handler that declares AX supported (tests only) and runs the platform's default round. */
function viewHandler(): AgentTaskHandler {
  return {
    kind: "agent", triggers: ["MR_REVIEW_VIEW"], workspace: "snapshot", reportsToGitLab: false,
    backendSupport: () => ({ status: "supported" }),
    snapshotShas: async () => [],
    prompt: () => "view prompt",
    async prepare() { return { state: {} }; },
    async complete() {},
    async fail() { throw new Error("fixture() replaces this fail"); },
  };
}

/** A handler replaces the default test handler. */
async function fixture(options: { handler?: AgentTaskHandler; agent?: "codex" | "claude" } = {}) {
  root = await mkdtemp(path.join(tmpdir(), "worker-ax-resume-"));
  const home = path.join(root, "auth");
  await mkdir(home);
  await writeFile(path.join(home, "auth.json"), JSON.stringify({ tokens: { access_token: "fixture-access", refresh_token: "fixture-refresh" } }), { mode: 0o600 });
  const hostSnapshot = path.join(root, "host-snapshot");
  await mkdir(hostSnapshot);
  const config = loadConfig({ GITLAB_URL: "https://gitlab.example", GITLAB_FE_PR_TOKEN: "fixture-token", CODEX_HOME: home });
  const store = new InMemoryStore();
  const project = { id: 1, pathWithNamespace: "test/ax" };
  const mergeRequest = { iid: 1, sourceBranch: "feature", targetBranch: "main" };
  const review = await store.createTask({ trigger: "MR_ASSIGNED_REVIEW", agent: "codex", project, mergeRequest, headSha: HEAD, payload: {} });
  // The automatic view of that review, resumable as modules/review-view/task.ts reviewViewTaskInput builds it.
  const payload = mergeRunnerContextReusePayload({}, runnerContextReuseEnabled("mr_review", { source: "task", taskId: review.id,
    taskTrigger: review.trigger, taskStatus: "COMPLETED", headSha: HEAD, generation: 1, projectId: project.id, mergeRequestIid: mergeRequest.iid }));
  const task = await store.createTask({ trigger: "MR_REVIEW_VIEW", agent: options.agent ?? "codex", project, mergeRequest, headSha: HEAD,
    generation: 1, payload, dedupeSuffix: "view" });
  const sandboxes = new Map<string, AxTask>();
  const ax = { finishWorkspaceWriter: vi.fn(async () => undefined), guest: { stopProcess: vi.fn(), writeFile: vi.fn(async () => undefined) }, db: { $queryRaw: async () => [{ now: new Date() }] },
    atespace: "ci-agent", image: "ci-agent-ax-runner:local", timeoutMs: 1000,
    client: { ensureTask: vi.fn(async (sandbox: AxTask) => {
      if (!sandboxes.has(sandbox.metadata.name)) sandboxes.set(sandbox.metadata.name, { ...sandbox, status: { phase: "Suspended" } });
      return sandboxes.get(sandbox.metadata.name)!;
    }), resumeTask: vi.fn(async (metadata: { name: string }) => {
      const sandbox = sandboxes.get(metadata.name)!;
      sandbox.status = { phase: "Running" };
      return sandbox;
    }), waitForReady: vi.fn(async (metadata: unknown) => ({ metadata })), getTask: vi.fn(), suspendTask: vi.fn() },
    workspaceConfig: { gitlabUrl: config.gitlabUrl, gitlabToken: "fixture-token", defaultBranch: "main" } } as unknown as NonNullable<WorkerPreparationDependencies["ax"]>;
  remote.snapshot.mockResolvedValue({ path: hostSnapshot, elapsedMs: 1, retain: () => () => undefined, release: vi.fn(async () => undefined) });
  remote.prepare.mockImplementation(async (context: { taskId: string }) => {
    await store.updateTask(context.taskId, { workspacePath: SANDBOX, runnerExecution: { backend: "ax", revision: 1, phase: "exited", exitCode: 0,
      execution: { task: { name: "sandbox", atespace: "ci-agent" }, executionId: "ws-prepare-1", requestHash: "d".repeat(64), requestPath: "/r", directory: "/d" },
      offsets: { stdout: 0, stderr: 0 } } } as never);
    return { workspacePath: SANDBOX, headSha: HEAD, executionId: "ws-prepare-1" };
  });
  remote.run.mockResolvedValue(0);
  const preparation: WorkerPreparationDependencies = { ax };
  const handler = options.handler ?? viewHandler();
  // Failures end at the handler's fail: the production view handler's, which writes the terminal status.
  const production = defaultTaskHandlers(store, config, preparation).registry.forTrigger("MR_REVIEW_VIEW") as AgentTaskHandler;
  handler.fail = (failedTask, input, runOwner, ports) => production.fail(failedTask, input, runOwner, ports);
  preparation.taskHandlers = defaultTaskHandlers(store, config, preparation, { handlers: [handler] });
  const docker = { executePrompt: vi.fn(), executePromptInContainer: vi.fn(), checkAuth: vi.fn(), ensurePersistentContainer: vi.fn() };
  const worker = await createEnforceWorker(store, config, docker as unknown as AgentRunner, undefined, preparation);
  return { worker, store, task, review, ax };
}

const logsOf = async (f: Awaited<ReturnType<typeof fixture>>) => (await f.store.getLogs(f.task.id)).map((log) => log.message);
const nativeResumeOf = async (f: Awaited<ReturnType<typeof fixture>>) => runnerContextReuseFromPayload((await f.store.getTask(f.task.id))!.payload)?.nativeResume;
type RunInput = { stage: string; options: { continuation?: { kind: "resume" | "fork"; id: string } }; privateFiles?: Array<{ path: string }> };
const runs = () => remote.run.mock.calls.map((call) => call[0] as RunInput);

describe("a review view on AX resumes its review's session (2.3-6b-3)", () => {
  it("reads the review's history in its sandbox and resumes it in the first round, with the history as a private file", async () => {
    const f = await fixture();
    remote.read.mockResolvedValue({ status: "resumed", sessionId: "review-session", files: [HISTORY] });
    await f.worker.processTask(f.task.id);
    expect(remote.read).toHaveBeenCalledOnce();
    expect(remote.read.mock.calls[0]![0]).toMatchObject({ sourceTaskId: f.review.id, workspace: SANDBOX, task: { id: f.task.id },
      client: f.ax.client, db: f.ax.db, guest: f.ax.guest, timeoutMs: 1000 });
    expect(runs()).toHaveLength(1);
    expect(runs()[0]).toMatchObject({ stage: "initial", options: { continuation: { kind: "resume", id: "review-session" } } });
    expect(runs()[0]!.privateFiles?.map((file) => file.path)).toContain(HISTORY.path);
    expect(await nativeResumeOf(f)).toMatchObject({ attempted: true, succeeded: true, sessionId: "review-session", fallbackUsed: false });
    expect(await logsOf(f)).toContain(`AX review session review-session read from task ${f.review.id}`);
  });

  it("starts cold under its own execution, without the history, when the resumed round fails", async () => {
    const f = await fixture();
    remote.read.mockResolvedValue({ status: "resumed", sessionId: "review-session", files: [HISTORY] });
    remote.run.mockResolvedValueOnce(1).mockResolvedValueOnce(0);
    await f.worker.processTask(f.task.id);
    expect(runs().map((run) => run.stage)).toEqual(["initial", "round-initial-cold"]);
    // The cold round neither resumes nor carries the history: the "initial" stage is the resume, which would only replay.
    expect(runs()[1]!.options.continuation).toBeUndefined();
    expect(runs()[1]!.privateFiles?.map((file) => file.path)).not.toContain(HISTORY.path);
    expect(await nativeResumeOf(f)).toMatchObject({ attempted: true, succeeded: false, fallbackUsed: true,
      failedReason: "codex exec resume review-session exited with code 1" });
  });

  it.each([
    ["source_credential_differs", "Previous context not resumed on AX: source_credential_differs"],
    ["source_sandbox_reclaimed", "Previous context not resumed on AX: source_sandbox_reclaimed"],
    ["source_has_no_main_conversation", "AX history unavailable: source_has_no_main_conversation"],
    ["source_history_not_exported", "AX history unavailable: source_history_not_exported"],
  ])("starts cold when it cannot resume (%s), saying why in the log and nativeResume", async (reason, failedReason) => {
    const f = await fixture();
    remote.read.mockResolvedValue({ status: "fresh", reason, files: [] });
    await f.worker.processTask(f.task.id);
    expect(runs()).toHaveLength(1);
    expect(runs()[0]).toMatchObject({ stage: "initial" });
    expect(runs()[0]!.options.continuation).toBeUndefined();
    expect(await nativeResumeOf(f)).toEqual({ attempted: true, succeeded: false, failedReason, fallbackUsed: true });
    expect(await logsOf(f)).toContain(`${NATIVE_RESUME_FALLBACK_PREFIX}: ${failedReason}`);
  });

  it.each([
    ["busy", async () => { const { AxSourceSandboxBusyError } = await import("../apps/server/src/runtime/ax/session/ax-source-sandbox-read.ts");
      return new AxSourceSandboxBusyError("another claim holds the source task"); },
      "评审沙箱暂时被占用，审查视图没能续接评审会话，请稍后在页面上重新生成", "AX source sandbox is busy: another claim holds the source task"],
    ["unavailable", async () => { const { AxSourceSandboxUnavailableError } = await import("../apps/server/src/runtime/ax/session/ax-source-sandbox-read.ts");
      return new AxSourceSandboxUnavailableError("sandbox is Failed"); },
      "评审沙箱已不可用，本次无法续接评审会话，请在页面上重新生成（将不带续接）", "AX source sandbox is unavailable: sandbox is Failed"],
    ["any other read failure", async () => new Error("AX task session history source is invalid or its identity changed"),
      "审查视图没能读取评审沙箱里的会话，请稍后在页面上重新生成", "AX task session history source is invalid or its identity changed"],
  ])("fails the view with its own explanation, never starting it cold, when the review's sandbox is %s", async (_name, error, explanation, technical) => {
    const f = await fixture();
    remote.read.mockRejectedValue(await error());
    await f.worker.processTask(f.task.id);
    const failed = (await f.store.getTask(f.task.id))!;
    expect(failed.status).toBe("FAILED");
    expect(failed.errorMessage).toContain(explanation);
    expect(failed.errorMessage).toContain(technical);
    expect(remote.run).not.toHaveBeenCalled();
  });

  it("reads nothing for a view whose agent is not Codex, as Docker resumes only Codex", async () => {
    const f = await fixture({ agent: "claude" });
    await f.worker.processTask(f.task.id).catch(() => undefined);
    expect(remote.read).not.toHaveBeenCalled();
    expect(await nativeResumeOf(f)).toBeUndefined();
  });
});

/** A completed AX agent result for one execution, as releaseAxCredentialReservation / recordAxProviderAgentResult keep it. */
function completed(executionId: string) {
  const execution = { task: { name: "sandbox", atespace: "ci-agent" }, executionId, requestHash: "e".repeat(64),
    requestPath: `/workspace/input/${executionId}/request.json`, directory: `/workspace/${executionId}` };
  return { ...execution, agentResult: { execution, exitCode: 0, providerResolved: { actual: "default" } } };
}

describe("an AX snapshot task carries each round's Codex session to the next rounds (2.3-6b-4)", () => {
  type Seen = { promoted?: string | undefined; uncarriedFork?: { ok: boolean; reason?: string } };
  /** Drives its own rounds: the default round, a promotion, a fork of what it promoted, then a resume of an unknown session. */
  function roundsHandler(seen: Seen): AgentTaskHandler {
    const handler = viewHandler();
    handler.runAgent = async (_ctx, state, rounds) => {
      await rounds.runMain({ taskView: () => rounds.task(), captureLogs: false });
      seen.promoted = await rounds.promoteSession();
      await rounds.runRound({ taskView: rounds.task(), attempt: "g1-fork",
        session: seen.promoted ? { kind: "fork", id: seen.promoted } : { kind: "cold" } });
      await rounds.runRound({ taskView: rounds.task(), attempt: "c1", session: { kind: "resume", id: "unknown-session" } });
      // A group round (run beside others: `parallel`, with its own cold retry in rounds.ts) and the comparison round (none).
      seen.uncarriedFork = (await rounds.runRound({ taskView: rounds.task(), attempt: "g2-fork", session: { kind: "fork", id: "never-carried" },
        parallel: { executionId: `${rounds.task().id}-g2`, signal: new AbortController().signal } })).outcome;
      await rounds.runRound({ taskView: rounds.task(), attempt: "compare", session: { kind: "fork", id: "never-carried" } });
      return { exitCode: 0, state, finalPromotion: "skip" };
    };
    return handler;
  }

  async function roundsFixture(history: (executionId: string) => unknown) {
    const seen: Seen = {};
    const f = await fixture({ handler: roundsHandler(seen) });
    remote.read.mockResolvedValue({ status: "fresh", reason: "source_credential_differs", files: [] });
    const { taskAxAgentExecutionId } = await import("../apps/server/src/runtime/ax/execution/ax-task-agent.ts");
    // Each run leaves its completed result on the task, as the real stage does.
    remote.run.mockImplementation(async (input: { taskId: string; stage: string }) => {
      const id = taskAxAgentExecutionId(input.taskId, input.stage);
      const current = (await f.store.getTask(input.taskId))!;
      const payload = current.payload as Record<string, unknown>;
      await f.store.updateTask(input.taskId, { payload: { ...payload, axNativeResult: completed(id),
        ...(input.stage === "initial" ? {} : { axNativeStageResults: { ...(payload.axNativeStageResults as object ?? {}), [id]: completed(id) } }) } } as never);
      return 0;
    });
    remote.history.mockImplementation(async (input: { execution: { executionId: string } }) => history(input.execution.executionId));
    await f.worker.processTask(f.task.id);
    return { f, seen, stageOf: (stage: string) => taskAxAgentExecutionId(f.task.id, stage) };
  }

  it("hands an output callback only to a run whose output is parsed: a handler's round, not an uncaptured default round (!662 review)", async () => {
    await roundsFixture(() => ({ status: "fresh", reason: "x", files: [] }));
    const calls = remote.run.mock.calls.map((call) => call[0] as { stage: string; onOutput?: unknown });
    // runMain without captureLogs (the default round): nothing to parse, so nothing held.
    expect(calls[0]).toMatchObject({ stage: "initial" });
    expect(calls[0]!.onOutput).toBeUndefined();
    // Every handler's round is parsed.
    expect(calls.slice(1).every((call) => typeof call.onOutput === "function")).toBe(true);
  });

  it("reads back each round's session, promotes it, and hands it to the round that forks it as a private file", async () => {
    const { f, seen, stageOf } = await roundsFixture((executionId) => ({ status: "resumed", sessionId: `s-${executionId.slice(-6)}`,
      files: [{ path: `.codex/sessions/2026/12/01/s-${executionId.slice(-6)}.jsonl`, content: Buffer.from("{}\n") }] }));
    const initial = stageOf("initial");
    // Read back after every round, from that round's own execution, in this task's sandbox workspace.
    expect(remote.history.mock.calls.map((call) => (call[0] as { execution: { executionId: string } }).execution.executionId))
      .toEqual([initial, stageOf("round-g1-fork"), stageOf("round-c1"), stageOf("round-compare")]);
    expect(remote.history.mock.calls[0]![0]).toMatchObject({ sourceWorkspace: SANDBOX, workspace: SANDBOX, exitCode: 0, task: { id: f.task.id } });
    // The run's redaction secrets (here the AX bot token the run state starts with) are redacted from what is carried.
    expect((remote.history.mock.calls[0]![0] as { currentSecrets: string[] }).currentSecrets).toContain("fixture-token");
    expect(seen.promoted).toBe(`s-${initial.slice(-6)}`);
    const fork = runs()[1]!;
    expect(fork).toMatchObject({ stage: "round-g1-fork", options: { continuation: { kind: "fork", id: seen.promoted } } });
    expect(fork.privateFiles?.map((file) => file.path)).toContain(`.codex/sessions/2026/12/01/${seen.promoted}.jsonl`);
  });

  it("starts a round cold, saying so, when the session it names was never carried", async () => {
    const { f } = await roundsFixture((executionId) => ({ status: "resumed", sessionId: `s-${executionId.slice(-6)}`,
      files: [{ path: `.codex/sessions/2026/12/01/s-${executionId.slice(-6)}.jsonl`, content: Buffer.from("{}\n") }] }));
    const resume = runs()[2]!;
    expect(resume.stage).toBe("round-c1");
    expect(resume.options.continuation).toBeUndefined();
    expect(await logsOf(f)).toContain("AX session unknown-session was not carried to this round; it starts cold");
  });

  it("does not run a group round's fork of a session never carried (it fails for the cold retry); the comparison round runs cold", async () => {
    const { f, seen } = await roundsFixture((executionId) => ({ status: "resumed", sessionId: `s-${executionId.slice(-6)}`,
      files: [{ path: `.codex/sessions/2026/12/01/s-${executionId.slice(-6)}.jsonl`, content: Buffer.from("{}\n") }] }));
    expect(seen.uncarriedFork).toEqual({ ok: false, reason: "AX session never-carried was not carried to this round" });
    expect(runs().map((run) => run.stage)).toEqual(["initial", "round-g1-fork", "round-c1", "round-compare"]);
    expect(await logsOf(f)).toContain("AX session never-carried was not carried to this round; the fork is not run");
    const compare = runs()[3]!;
    expect(compare.options.continuation).toBeUndefined();
    expect(await logsOf(f)).toContain("AX session never-carried was not carried to this round; it starts cold");
  });

  it("promotes nothing when a round's session cannot be read back, so the next round starts cold", async () => {
    const { f, seen } = await roundsFixture(() => ({ status: "fresh", reason: "source_history_not_exported", files: [] }));
    expect(seen.promoted).toBeUndefined();
    const fork = runs()[1]!;
    expect(fork.options.continuation).toBeUndefined();
    expect(await logsOf(f)).toContain("AX session of stage initial not carried: source_history_not_exported");
  });
});

describe("a resumed AX view keeps what its agent stage recorded (!658 review, before 2.3-8)", () => {
  it("records the resume's success on the payload as it is after the run, keeping the stage's axNativeResult", async () => {
    let atComplete: Record<string, unknown> | undefined;
    const handler = viewHandler();
    const f = await fixture({ handler });
    // Read where the handler completes: after the resume's status was recorded, before any terminal step.
    handler.complete = async (ctx) => { atComplete = (await f.store.getTask(ctx.task.id))!.payload as Record<string, unknown>; };
    remote.read.mockResolvedValue({ status: "resumed", sessionId: "review-session", files: [HISTORY] });
    const { taskAxAgentExecutionId } = await import("../apps/server/src/runtime/ax/execution/ax-task-agent.ts");
    // The real stage records its completed result on the payload while it runs.
    remote.run.mockImplementation(async (input: { taskId: string; stage: string }) => {
      const payload = (await f.store.getTask(input.taskId))!.payload as Record<string, unknown>;
      await f.store.updateTask(input.taskId, { payload: { ...payload, axNativeResult: completed(taskAxAgentExecutionId(input.taskId, input.stage)) } } as never);
      return 0;
    });
    await f.worker.processTask(f.task.id);
    expect(atComplete).toBeDefined();
    // Both: the stage's result (what a reclaim reads to fail closed) and the resume's success.
    expect(atComplete!.axNativeResult).toMatchObject({ executionId: taskAxAgentExecutionId(f.task.id, "initial") });
    expect(runnerContextReuseFromPayload(atComplete)?.nativeResume).toMatchObject({ attempted: true, succeeded: true, sessionId: "review-session" });
  });
});

describe("an AX round's output is collected within bounds, whichever AX path ran it (!662 review)", () => {
  it("parses the round's final answer after more than the stdout bound and a flood of stderr", async () => {
    const { AX_ROUND_OUTPUT_MAX_BYTES } = await import("../apps/server/src/runtime/ax/execution/round-output.ts");
    let outcome: { ok: boolean; finalMessage?: string; reason?: string } | undefined;
    const handler = viewHandler();
    handler.runAgent = async (_ctx, state, rounds) => {
      outcome = (await rounds.runRound({ taskView: rounds.task(), attempt: "c1", session: { kind: "cold" } })).outcome;
      return { exitCode: 0, state, finalPromotion: "skip" };
    };
    const f = await fixture({ handler });
    remote.read.mockResolvedValue({ status: "fresh", reason: "source_credential_differs", files: [] });
    remote.history.mockResolvedValue({ status: "fresh", reason: "x", files: [] });
    const answer = `${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "final answer" } })}\n`;
    const big = `${"x".repeat(AX_ROUND_OUTPUT_MAX_BYTES.stdout / 2)}\n`;
    // The Worker's own callback, as both runTaskAxNativeAgent and runTaskAxProviderAgent get it (the provider path hands it
    // each row as persisted, with no bound of its own): the bound is the Worker's.
    remote.run.mockImplementation(async (input: { onOutput?: (stream: "stdout" | "stderr", chunk: string) => void }) => {
      for (const chunk of [big, big, big, answer]) input.onOutput?.("stdout", chunk);
      for (let i = 0; i < 4; i += 1) input.onOutput?.("stderr", `${"e".repeat(1024 * 1024)}\n`);
      return 0;
    });
    await f.worker.processTask(f.task.id);
    expect(outcome).toMatchObject({ ok: true, finalMessage: "final answer" });
    expect(await logsOf(f)).toContainEqual(expect.stringContaining("AX round output exceeded 16 MiB on stdout"));
  });
});

describe("an AX round's output of very many small chunks (!662 review)", () => {
  it("parses the captured main round and a handler's round when the chunks are far more than a call's argument limit", async () => {
    let main: { outcome: { ok: boolean; finalMessage?: string } } | undefined;
    let round: { ok: boolean; finalMessage?: string } | undefined;
    const handler = viewHandler();
    handler.runAgent = async (_ctx, state, rounds) => {
      main = await rounds.runMain({ taskView: () => rounds.task(), captureLogs: true }) as never;
      round = (await rounds.runRound({ taskView: rounds.task(), attempt: "c1", session: { kind: "cold" } })).outcome;
      return { exitCode: 0, state, finalPromotion: "skip" };
    };
    const f = await fixture({ handler });
    remote.read.mockResolvedValue({ status: "fresh", reason: "source_credential_differs", files: [] });
    remote.history.mockResolvedValue({ status: "fresh", reason: "x", files: [] });
    const answer = `${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "final answer" } })}\n`;
    // 300 000 rows of two bytes: well under the stdout bound, well over what a spread into push() takes.
    remote.run.mockImplementation(async (input: { onOutput?: (stream: "stdout" | "stderr", chunk: string) => void }) => {
      for (let i = 0; i < 300_000; i += 1) input.onOutput?.("stdout", "x\n");
      input.onOutput?.("stdout", answer);
      return 0;
    });
    await f.worker.processTask(f.task.id);
    expect(main?.outcome).toMatchObject({ ok: true, finalMessage: "final answer" });
    expect(round).toMatchObject({ ok: true, finalMessage: "final answer" });
  });
});

describe("an AX snapshot task's later rounds stay under the worker shutdown (!658 review ③)", () => {
  it("starts no cold fallback once a shutdown began after the resumed round finalized (the same check as a round's)", async () => {
    const f = await fixture();
    let shutdown: Promise<unknown> | undefined;
    remote.read.mockResolvedValue({ status: "resumed", sessionId: "review-session", files: [HISTORY] });
    // The resumed round finalizes (onFinalizing takes the task's controller out of the shutdown set), the shutdown begins,
    // then the resume reports failure: its cold fallback would be a second remote execution.
    remote.run.mockImplementationOnce(async (input: { onFinalizing?: () => void }) => {
      input.onFinalizing?.();
      shutdown = f.worker.shutdown(5_000).then(() => undefined, (error: unknown) => error);
      return 1;
    });
    await f.worker.processTask(f.task.id);
    expect(await shutdown).toBeUndefined();
    expect(runs().map((run) => run.stage)).toEqual(["initial"]);
    expect((await f.store.getTask(f.task.id))?.status).toBe("RUNNING");
  });

  it("starts no further round once a shutdown began after an earlier round finalized, and detaches the run for it", async () => {
    let worker: Awaited<ReturnType<typeof fixture>>["worker"] | undefined;
    let shutdown: Promise<unknown> | undefined;
    let roundError: unknown;
    const handler = viewHandler();
    handler.runAgent = async (_ctx, state, rounds) => {
      // The default round finalizes (onFinalizing takes the task's controller out of the shutdown set), then the shutdown begins.
      await rounds.runMain({ taskView: () => rounds.task(), captureLogs: false });
      shutdown = worker!.shutdown(5_000).then(() => undefined, (error: unknown) => error);
      try {
        await rounds.runRound({ taskView: rounds.task(), attempt: "g1", session: { kind: "cold" } });
      } catch (error) {
        roundError = error;
        throw error;
      }
      return { exitCode: 0, state, finalPromotion: "skip" };
    };
    const f = await fixture({ handler });
    worker = f.worker;
    remote.read.mockResolvedValue({ status: "fresh", reason: "source_credential_differs", files: [] });
    remote.history.mockResolvedValue({ status: "resumed", sessionId: "s-initial", files: [{ path: ".codex/sessions/2026/12/01/s-initial.jsonl", content: Buffer.from("{}\n") }] });
    const { taskAxAgentExecutionId } = await import("../apps/server/src/runtime/ax/execution/ax-task-agent.ts");
    remote.run.mockImplementation(async (input: { taskId: string; stage: string; onFinalizing?: () => void }) => {
      const id = taskAxAgentExecutionId(input.taskId, input.stage);
      const payload = (await f.store.getTask(input.taskId))!.payload as Record<string, unknown>;
      await f.store.updateTask(input.taskId, { payload: { ...payload, axNativeResult: completed(id) } } as never);
      input.onFinalizing?.();
      return 0;
    });
    await f.worker.processTask(f.task.id);
    // The drain finished: the task's work ended instead of running the next round past the deadline.
    expect(await shutdown).toBeUndefined();
    expect(remote.run).toHaveBeenCalledOnce();
    expect((roundError as Error | undefined)?.message).toBe("AX worker shutdown");
    // Detached for the shutdown (failRun), left to the next boot: neither failed nor completed here.
    expect((await f.store.getTask(f.task.id))?.status).toBe("RUNNING");
  });
});
