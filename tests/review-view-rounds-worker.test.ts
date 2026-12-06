import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_REVIEW_VIEW_CONFIG, type AppConfig } from "../apps/server/src/config.ts";
import { GitLabReporter } from "../apps/server/src/reporter.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import type { WorkerPreparationDependencies } from "../apps/server/src/worker.ts";
import { createEnforceWorker } from "./helpers/enforce-worker.ts";
import { enforceCredentialId } from "./helpers/enforce-fixture.ts";
import { REVIEW_VIEW_COMPARE_TOKEN_PHASE, tokenUsagePhaseLog, type AgentLog } from "../packages/shared/src/index.ts";
import type { DockerAgentRunner, RunnerEvents } from "../packages/runner/src/index.ts";

/**
 * consolidation-plan-2026-11「1.2 的 MR 拆分」M8d-0: the review view's agent rounds through the real Worker, pinned
 * before M8d-1 / M8d-2 / M8d-3 move them behind the agent task handler (phase1-1.2-m8d-rounds-interface). Per kind of
 * round — single, single + comparison, batched (plan + parallel groups, one fork falling back cold), batched + comparison,
 * and the comparison round's three sessions (resume / fork / cold) — it pins:
 * - the runner calls: kind, session (resumed / forked / cold) and executionId;
 * - the log: a held round's lines in one block, a fork frame right before the forked round's lines, the comparison
 *   round between its two token phase markers;
 * - how often the Codex session is promoted (each promotion attempt writes exactly one system line);
 * - the task's status and the view row (and the comparison row).
 * M8d-1 / M8d-2 / M8d-3 must keep these assertions as they are.
 */

let dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

/** Three code files in two directories; head1 changes all three, head2 changes a.go again. */
function gitRepo() {
  const dir = tempDir("review-view-rounds-worker-");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  mkdirSync(path.join(dir, "server"));
  mkdirSync(path.join(dir, "web"));
  const write = (a: string, rest: string) => {
    writeFileSync(path.join(dir, "server/a.go"), `package server\n\nfunc A() string {\n\treturn "${a}"\n}\n`);
    writeFileSync(path.join(dir, "server/b.go"), `package server\n\nfunc B() string {\n\treturn "${rest}"\n}\n`);
    writeFileSync(path.join(dir, "web/c.ts"), `export const c = "${rest}";\n`);
  };
  write("old", "old");
  git("add", ".");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  write("new", "new");
  git("commit", "-qam", "head1");
  const head1 = git("rev-parse", "HEAD");
  write("newer", "new");
  git("commit", "-qam", "head2");
  const head2 = git("rev-parse", "HEAD");
  return { workspace: dir, base, head1, head2 };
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

/** The input directory a round's prompt names; the top directory for a single round. */
function inputDirOf(prompt: string): string {
  return /`(\.ci-agent\/review-view\/groups\/g\d+)\/diff-manifest\.json`/.exec(prompt)?.[1] ?? ".ci-agent/review-view";
}

/** A view (or group) answer over every hunk of the manifest the round was given, with one suggestion item a later view can ask about. */
function viewAnswer(workspace: string, prompt: string): string {
  const manifest = JSON.parse(readFileSync(path.join(workspace, inputDirOf(prompt), "diff-manifest.json"), "utf8")) as {
    files: Array<{ newPath: string; hunks: Array<{ hunkId: string }> }>;
  };
  const first = manifest.files[0]!;
  return JSON.stringify({
    schemaVersion: 1,
    batch: { title: "返回值改动", summary: "返回值改为 new。" },
    units: [{
      unitId: "u1",
      title: "返回值改为 new",
      tier: "suggested",
      tierReason: "需要确认",
      hunkIds: manifest.files.flatMap((file) => file.hunks.map((hunk) => hunk.hunkId)),
      narrative: {
        facts: [{ text: "返回值改为 new。", evidenceId: "e1" }],
        briefed: [{ text: "统一返回值。" }],
        explained: [{ text: "所有调用方都会看到新值。" }],
        guided: [{ text: "确认取值。" }],
      },
      suggestion: { verdict: "request_changes", items: [{ text: "把返回值做成常量", evidenceIds: ["e1"] }] },
    }],
    evidence: [{ id: "e1", kind: "source", label: "源码", path: first.newPath, startLine: 1 }],
  });
}

/** The comparison round's answer: every item `previous.json` lists, status unknown. */
function compareAnswer(workspace: string): string {
  const previous = JSON.parse(readFileSync(path.join(workspace, ".ci-agent/review-view/previous.json"), "utf8")) as {
    items: Array<{ itemId: string }>;
  };
  return JSON.stringify({
    previousItems: previous.items.map((item) => ({ itemId: item.itemId, status: "unknown", note: "", evidenceIds: [] })),
    evidence: [],
  });
}

function config(codexHome: string, credentialsRoot: string, batchMaxFiles: number): AppConfig {
  return {
    port: 8787,
    publicBaseUrl: "https://agent.example",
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
    codexHome,
    credentialsRoot,
    reviewView: { ...DEFAULT_REVIEW_VIEW_CONFIG, batchMaxFiles, incrementalEnabled: false },
  };
}

type Kind = "review" | "view" | "plan" | "group" | "compare";

interface Run {
  kind: Kind;
  prompt: string;
  resumed?: string;
  forked?: string;
  executionId?: string;
  /** The Codex thread the run reported: the resumed one, or a new one for a cold or forked run. */
  thread: string;
}

type Behaviour = (run: Omit<Run, "thread">, index: number) => { exitCode?: number } | undefined;

const CWD = "/work-123-mr-7";
const PROJECT = { id: 123, pathWithNamespace: "group/project", defaultBranch: "main" };
const MERGE_REQUEST = { iid: 7, title: "Return new", sourceBranch: "feature", targetBranch: "main", webUrl: "https://gitlab.example/group/project/-/merge_requests/7" };

/** Exactly one of these system lines per promotion attempt (worker.ts promoteCodexSessionHistory). */
const PROMOTION_LINE = /^(Promoted Codex exec session for interactive resume|Codex exec session promotion (skipped|failed))/;

async function setup(options: { batchMaxFiles: number; sessions?: boolean; behaviour?: Behaviour }) {
  const { workspace, base, head1, head2 } = gitRepo();
  const current = { head: head1 };
  const credentialsRoot = tempDir("review-view-rounds-credentials-");
  const codexHome = path.join(credentialsRoot, enforceCredentialId("codex"));
  const sessionsDir = path.join(codexHome, "sessions", "2026", "11", "05");
  mkdirSync(sessionsDir, { recursive: true });
  const store = new InMemoryStore();
  await store.updateProjectSettings(PROJECT.id, { reviewViewMode: "on", reviewViewTiming: "immediate" });
  const gitlab = {
    createMergeRequestNote: vi.fn(async () => ({ id: 501 })),
    createIssueNote: vi.fn(async () => undefined),
    updateMergeRequestNote: vi.fn(async () => undefined),
    createMergeRequestDiscussion: vi.fn(async () => ({ id: "disc-1", notes: [{ id: 901 }] })),
    getMergeRequest: vi.fn(async () => ({
      title: MERGE_REQUEST.title,
      description: "",
      source_branch: "feature",
      target_branch: "main",
      diff_refs: { base_sha: base, start_sha: base, head_sha: current.head },
      changes_count: "3",
    })),
    listMergeRequestClosesIssues: vi.fn(async () => []),
    getIssue: vi.fn(async () => { throw new Error("unexpected"); }),
    listIssueNotes: vi.fn(async () => []),
    createDraftMergeRequest: vi.fn(async () => { throw new Error("unexpected"); }),
  };
  const reporter = new GitLabReporter(gitlab as never, "https://agent.example");
  const runs: Run[] = [];
  let sessionCount = 0;
  const usage = new Map<string, { input: number; output: number }>();
  let groupsStarted = 0;
  /** The order group rounds' output lines arrived in, by execution id. */
  const emitted: string[] = [];
  const runner = {
    ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-7"),
    checkAuth: vi.fn(async () => 0),
    executePromptInContainer: vi.fn(async (
      runOptions: { prompt: string; continuation?: { kind: "resume" | "fork"; id: string }; executionId?: string; workspaceHostPath?: string },
      events: RunnerEvents,
    ) => {
      const resume = runOptions.continuation?.kind === "resume" ? runOptions.continuation.id : undefined;
      const fork = runOptions.continuation?.kind === "fork" ? runOptions.continuation.id : undefined;
      const prompt = runOptions.prompt;
      const kind: Kind = prompt.includes("Review view comparison round contract")
        ? "compare"
        : prompt.includes("Review view plan contract:")
          ? "plan"
          : prompt.includes("Review view group round")
            ? "group"
            : prompt.includes("Review view result contract:") ? "view" : "review";
      const call: Omit<Run, "thread"> = {
        kind,
        prompt,
        ...(resume ? { resumed: resume } : {}),
        ...(fork ? { forked: fork } : {}),
        ...(runOptions.executionId ? { executionId: runOptions.executionId } : {}),
      };
      const plan = options.behaviour?.(call, runs.length);
      if (plan?.exitCode) {
        runs.push({ ...call, thread: "" });
        return plan.exitCode;
      }
      let thread = resume;
      if (!thread) {
        sessionCount += 1;
        thread = `sess-${sessionCount}`;
        // A cold or forked run leaves its Codex exec session behind, as the real CLI does (unless the test has none).
        if (options.sessions !== false) {
          writeFileSync(
            path.join(sessionsDir, `rollout-${sessionCount}.jsonl`),
            frame({ type: "session_meta", payload: { id: thread, cwd: CWD, originator: "codex_exec", source: "exec" } }),
          );
        }
      }
      runs.push({ ...call, thread });
      const workspacePath = runOptions.workspaceHostPath ?? workspace;
      const answer = kind === "review"
        ? reviewAnswer
        : kind === "plan"
          ? planAnswer
          : kind === "compare" ? compareAnswer(workspacePath) : viewAnswer(workspacePath, prompt);
      // Usage is cumulative per session, and a fork starts from its parent's (as codex reports it), so a resumed or forked
      // round's tokens are the difference — the same model as tests/review-view-batch-worker.test.ts.
      const before = usage.get(resume ?? fork ?? "") ?? { input: 0, output: 0 };
      const after = { input: before.input + 100, output: before.output + 10 };
      usage.set(thread, after);
      const lines = [
        frame({ type: "thread.started", thread_id: thread }),
        agentMessage(answer),
        frame({ type: "turn.completed", usage: { input_tokens: after.input, cached_input_tokens: 0, output_tokens: after.output } }),
      ];
      if (kind === "group") {
        // Parallel group rounds really overlap: each waits until the other group of the view has started (every batched view
        // here has two; the cap only keeps a broken run from hanging), then yields between its lines, so their output arrives
        // interleaved — `emitted` records the order. Only a platform that holds each round's output and writes it in one piece
        // keeps the "one block" assertions true.
        groupsStarted += 1;
        await new Promise<void>((resolve) => {
          const startedAt = Date.now();
          const poll = () => (groupsStarted % 2 === 0 || Date.now() - startedAt > 5_000 ? resolve() : setTimeout(poll, 1));
          poll();
        });
        for (const line of lines) {
          events.onStdout?.(line);
          emitted.push(runOptions.executionId ?? "");
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
        return 0;
      }
      for (const line of lines) events.onStdout?.(line);
      return 0;
    }),
  } as unknown as DockerAgentRunner;
  // review-view-design §17.2: a review view runs in a disposable container (executePrompt); everything else in the MR's.
  (runner as unknown as { executePrompt: unknown }).executePrompt = (runner as unknown as { executePromptInContainer: unknown }).executePromptInContainer;
  const deps: WorkerPreparationDependencies = {
    workspaceProvider: {
      prepareMergeRequest: vi.fn(async () => ({ workspacePath: workspace, headSha: current.head })),
      prepareIssue: vi.fn(async () => { throw new Error("unexpected"); }),
      isWorkspaceDirty: vi.fn(async () => false),
      discardIssueWorkspace: vi.fn(async () => undefined),
    },
    gitlabClient: gitlab as never,
    enqueueTask: async () => undefined,
  };
  const worker = await createEnforceWorker(store, config(codexHome, credentialsRoot, options.batchMaxFiles), runner, reporter, deps);

  /** A push of `head`: its review runs to its writeback, then its view runs; returns what the view task did. */
  const push = async (head: string, trigger: "MR_ASSIGNED_REVIEW" | "MR_UPDATED_REVIEW") => {
    current.head = head;
    const reservation = await store.reserveMergeRequestReviewTask({
      trigger, project: PROJECT, mergeRequest: MERGE_REQUEST, agent: "codex", payload: { object_kind: "merge_request" }, headSha: head,
    });
    const reviewTaskId = reservation.enqueueTaskId ?? reservation.task!.id;
    const reviewIndex = runs.length;
    await worker.processTask(reviewTaskId);
    expect((await store.getTask(reviewTaskId))?.status).toBe("COMPLETED");
    const reviewRun = runs[reviewIndex]!;
    const generating = (await store.getLatestReviewView(PROJECT.id, MERGE_REQUEST.iid))!;
    const viewIndex = runs.length;
    await worker.processTask(generating.viewTaskId!);
    const logs = await store.getLogs(generating.viewTaskId!);
    return {
      reviewRun,
      viewRuns: runs.slice(viewIndex),
      viewTaskId: generating.viewTaskId!,
      task: (await store.getTask(generating.viewTaskId!))!,
      view: (await store.getReviewView(generating.id))!,
      logs,
      promotions: logs.filter((log) => log.stream === "system" && PROMOTION_LINE.test(log.message)).length,
    };
  };
  return { store, push, head1, head2, emitted };
}

type Log = Pick<AgentLog, "stream" | "message">;

/** The index of the first log line matching `test`, from `from` on; -1 when there is none. */
function indexOf(logs: readonly Log[], test: (log: Log) => boolean, from = 0): number {
  for (let index = from; index < logs.length; index += 1) if (test(logs[index]!)) return index;
  return -1;
}

const startsThread = (thread: string) => (log: Log) => log.stream === "stdout" && log.message.includes(`"type":"thread.started","thread_id":"${thread}"`);
const forkFrameOf = (thread: string, parent: string) => (log: Log) =>
  log.stream === "stdout" && log.message.includes(`"thread_id":"${thread}"`) && log.message.includes(`"forked_from":"${parent}"`);
const isLine = (message: string) => (log: Log) => log.stream === "system" && log.message === message;

/**
 * The comparison round's lines sit between its two phase markers, as one block: the start marker, the fork frame (for a
 * forked round), the round's three output lines, the end marker — nothing in between.
 */
function expectCompareBlock(logs: readonly Log[], compare: Run): void {
  const start = indexOf(logs, isLine(tokenUsagePhaseLog(REVIEW_VIEW_COMPARE_TOKEN_PHASE)));
  expect(start).toBeGreaterThanOrEqual(0);
  let next = start + 1;
  if (compare.forked) {
    expect(forkFrameOf(compare.thread, compare.forked)(logs[next]!)).toBe(true);
    next += 1;
  }
  expect(startsThread(compare.thread)(logs[next]!)).toBe(true);
  expect(logs[next + 1]?.message).toContain("agent_message");
  expect(logs[next + 2]?.message).toContain("turn.completed");
  expect(isLine(tokenUsagePhaseLog(undefined))(logs[next + 3]!)).toBe(true);
}

describe("review view rounds through the worker, pinned before M8d (consolidation-plan-2026-11 1.2 M8d-0)", () => {
  it("single round: one run on the review's session, no comparison without a baseline, one promotion after the run", async () => {
    const { push, head1 } = await setup({ batchMaxFiles: 10 });
    const first = await push(head1, "MR_ASSIGNED_REVIEW");

    expect(first.viewRuns.map((run) => run.kind)).toEqual(["view"]);
    expect(first.viewRuns[0]).toMatchObject({ resumed: first.reviewRun.thread });
    expect(first.viewRuns[0]!.forked).toBeUndefined();
    expect(first.viewRuns[0]!.executionId).toBeUndefined();
    expect(indexOf(first.logs, isLine(tokenUsagePhaseLog(REVIEW_VIEW_COMPARE_TOKEN_PHASE)))).toBe(-1);
    expect(first.promotions).toBe(1);
    expect(first.task.status).toBe("COMPLETED");
    expect(first.view.status).toBe("READY");
  });

  it("single round + comparison on the resumed session: both rounds on the review's session, the comparison metered apart, one promotion", async () => {
    const { store, push, head1, head2 } = await setup({ batchMaxFiles: 10 });
    const first = await push(head1, "MR_ASSIGNED_REVIEW");
    const second = await push(head2, "MR_UPDATED_REVIEW");

    expect(second.viewRuns.map((run) => run.kind)).toEqual(["view", "compare"]);
    expect(second.viewRuns[0]).toMatchObject({ resumed: second.reviewRun.thread });
    expect(second.viewRuns[1]).toMatchObject({ resumed: second.reviewRun.thread });
    expect(second.viewRuns.every((run) => run.forked === undefined && run.executionId === undefined)).toBe(true);
    expectCompareBlock(second.logs, second.viewRuns[1]!);
    // Resumed: no promotion before the comparison; the one after the run (the view is not batched and was not promoted).
    expect(second.promotions).toBe(1);
    expect(second.task.status).toBe("COMPLETED");
    expect(second.view.status).toBe("READY");
    expect(second.view.stats?.compareTokens).toBeGreaterThan(0);
    expect(await store.findReviewViewComparison(first.view.id, second.view.id, "auto")).toMatchObject({ status: "READY", taskId: second.viewTaskId });
  });

  it("single round + comparison after a failed resume: the cold round is promoted once and the comparison resumes it", async () => {
    let views = 0;
    const { push, head1, head2 } = await setup({
      batchMaxFiles: 10,
      // The second view's resume of the review's session fails; its cold retry runs.
      behaviour: (run) => (run.kind === "view" && run.resumed && (views += 1) === 2 ? { exitCode: 1 } : undefined),
    });
    await push(head1, "MR_ASSIGNED_REVIEW");
    const second = await push(head2, "MR_UPDATED_REVIEW");

    expect(second.viewRuns.map((run) => run.kind)).toEqual(["view", "view", "compare"]);
    expect(second.viewRuns[0]).toMatchObject({ resumed: second.reviewRun.thread });
    expect(second.viewRuns[1]!.resumed).toBeUndefined();
    expect(second.viewRuns[1]!.forked).toBeUndefined();
    expect(second.viewRuns[2]).toMatchObject({ resumed: second.viewRuns[1]!.thread });
    expectCompareBlock(second.logs, second.viewRuns[2]!);
    // Promoted before the comparison, so not again after the run.
    expect(second.promotions).toBe(1);
    expect(second.logs.filter((log) => log.stream === "system" && PROMOTION_LINE.test(log.message))
      .map((log) => log.message)).toEqual(["Promoted Codex exec session for interactive resume"]);
    expect(second.task.status).toBe("COMPLETED");
    expect(second.view.status).toBe("READY");
  });

  it("single round + comparison with no session to resume: both rounds cold, one promotion attempt", async () => {
    const { push, head1, head2 } = await setup({ batchMaxFiles: 10, sessions: false });
    await push(head1, "MR_ASSIGNED_REVIEW");
    const second = await push(head2, "MR_UPDATED_REVIEW");

    expect(second.viewRuns.map((run) => run.kind)).toEqual(["view", "compare"]);
    expect(second.viewRuns.every((run) => run.resumed === undefined && run.forked === undefined && run.executionId === undefined)).toBe(true);
    expectCompareBlock(second.logs, second.viewRuns[1]!);
    // The attempt before the comparison finds no session; none after the run.
    expect(second.promotions).toBe(1);
    expect(second.task.status).toBe("COMPLETED");
    expect(second.view.status).toBe("READY");
  });

  it("batched: the plan on the review's session, the groups in forks of it with their own execution ids — a failed fork retried cold under the same id — and no promotion", async () => {
    const { push, head1, emitted } = await setup({
      batchMaxFiles: 2,
      behaviour: (run) => (run.kind === "group" && run.forked && run.executionId?.endsWith("-g2") ? { exitCode: 2 } : undefined),
    });
    const first = await push(head1, "MR_ASSIGNED_REVIEW");
    // The two groups' output really arrived interleaved: a line of g2 came between g1's first and last line, so the
    // one-block assertions below tell a held round from one written as it runs.
    const g1Lines = emitted.flatMap((id, index) => (id === `${first.viewTaskId}-g1` ? [index] : []));
    expect(emitted.slice(g1Lines[0], g1Lines.at(-1)).some((id) => id === `${first.viewTaskId}-g2`)).toBe(true);
    const review = first.reviewRun.thread;

    expect(first.viewRuns[0]).toMatchObject({ kind: "plan", resumed: review });
    expect(first.viewRuns[0]!.executionId).toBeUndefined();
    const groups = first.viewRuns.slice(1);
    expect(groups.map((run) => run.kind)).toEqual(["group", "group", "group"]);
    const g1 = groups.filter((run) => run.executionId === `${first.viewTaskId}-g1`);
    const g2 = groups.filter((run) => run.executionId === `${first.viewTaskId}-g2`);
    expect(g1.map((run) => run.forked)).toEqual([review]);
    // g2's fork fails (exit 2); its cold retry keeps the execution id.
    expect(g2.map((run) => run.forked)).toEqual([review, undefined]);
    expect(g2[1]!.resumed).toBeUndefined();
    // A forked round's fork frame comes right before its first line; every round's lines are one block.
    for (const run of [g1[0]!, g2[1]!]) {
      const started = indexOf(first.logs, startsThread(run.thread));
      expect(started).toBeGreaterThan(0);
      if (run.forked) expect(forkFrameOf(run.thread, run.forked)(first.logs[started - 1]!)).toBe(true);
      expect(first.logs[started + 1]?.message).toContain("agent_message");
      expect(first.logs[started + 2]?.message).toContain("turn.completed");
    }
    // A batched view promotes nothing after its run, and its resumed plan nothing before.
    expect(first.promotions).toBe(0);
    expect(first.task.status).toBe("COMPLETED");
    expect(first.view.status).toBe("READY");
  });

  it("batched + comparison on the plan's session: the comparison forks the session the groups forked, between its markers, with no execution id", async () => {
    const { store, push, head1, head2 } = await setup({ batchMaxFiles: 2 });
    const first = await push(head1, "MR_ASSIGNED_REVIEW");
    const second = await push(head2, "MR_UPDATED_REVIEW");
    const review = second.reviewRun.thread;

    expect(second.viewRuns.map((run) => run.kind)).toEqual(["plan", "group", "group", "compare"]);
    expect(second.viewRuns[0]).toMatchObject({ resumed: review });
    expect(second.viewRuns.slice(1, 3).map((run) => run.forked)).toEqual([review, review]);
    const compare = second.viewRuns[3]!;
    expect(compare).toMatchObject({ forked: review });
    expect(compare.resumed).toBeUndefined();
    expect(compare.executionId).toBeUndefined();
    expectCompareBlock(second.logs, compare);
    expect(second.promotions).toBe(0);
    expect(second.task.status).toBe("COMPLETED");
    expect(second.view.status).toBe("READY");
    expect(second.view.stats?.compareTokens).toBeGreaterThan(0);
    expect(await store.findReviewViewComparison(first.view.id, second.view.id, "auto")).toMatchObject({ status: "READY", taskId: second.viewTaskId });
  });

  it("batched + comparison after a cold plan: the plan is promoted once and the groups and the comparison fork it", async () => {
    let plans = 0;
    const { push, head1, head2 } = await setup({
      batchMaxFiles: 2,
      // The second view's plan cannot resume the review's session; it starts cold.
      behaviour: (run) => (run.kind === "plan" && run.resumed && (plans += 1) === 2 ? { exitCode: 1 } : undefined),
    });
    await push(head1, "MR_ASSIGNED_REVIEW");
    const second = await push(head2, "MR_UPDATED_REVIEW");

    expect(second.viewRuns.map((run) => run.kind)).toEqual(["plan", "plan", "group", "group", "compare"]);
    const coldPlan = second.viewRuns[1]!;
    expect(coldPlan.resumed).toBeUndefined();
    expect(second.viewRuns.slice(2).map((run) => run.forked)).toEqual([coldPlan.thread, coldPlan.thread, coldPlan.thread]);
    expectCompareBlock(second.logs, second.viewRuns[4]!);
    expect(second.promotions).toBe(1);
    // The resume failure is logged before the cold plan's lines.
    const fallback = indexOf(second.logs, (log) => log.stream === "system" && log.message.startsWith("Native resume failed; fallback used"));
    expect(fallback).toBeGreaterThanOrEqual(0);
    expect(fallback).toBeLessThan(indexOf(second.logs, startsThread(coldPlan.thread)));
    expect(second.task.status).toBe("COMPLETED");
    expect(second.view.status).toBe("READY");
  });

  it("batched + comparison with no session to fork: the groups and the comparison run cold, the groups under their execution ids", async () => {
    const { push, head1, head2 } = await setup({ batchMaxFiles: 2, sessions: false });
    await push(head1, "MR_ASSIGNED_REVIEW");
    const second = await push(head2, "MR_UPDATED_REVIEW");

    expect(second.viewRuns.map((run) => run.kind)).toEqual(["plan", "group", "group", "compare"]);
    expect(second.viewRuns.every((run) => run.resumed === undefined && run.forked === undefined)).toBe(true);
    expect(second.viewRuns.slice(1, 3).map((run) => run.executionId).sort()).toEqual([`${second.viewTaskId}-g1`, `${second.viewTaskId}-g2`]);
    expect(second.viewRuns[3]!.executionId).toBeUndefined();
    expectCompareBlock(second.logs, second.viewRuns[3]!);
    // The cold plan's promotion attempt finds no session.
    expect(second.promotions).toBe(1);
    expect(second.task.status).toBe("COMPLETED");
    expect(second.view.status).toBe("READY");
  });
});
