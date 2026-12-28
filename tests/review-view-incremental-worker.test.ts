import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_REVIEW_VIEW_CONFIG, type AppConfig, type ReviewViewConfig } from "../apps/server/src/config.ts";
import { createCodexNativeOAuthCredentialDelivery, createCredentialDeliveryRegistry } from "../apps/server/src/credential-delivery.ts";
import { createProxyTaskTokenService } from "../apps/server/src/proxy-task-token.ts";
import { GitLabReporter } from "../apps/server/src/reporter.ts";
import { requestCompareExplanation } from "../apps/server/src/modules/review-view/compare-task.ts";
import { createReviewViewTask, startDeferredReviewView, supersedeQueuedReviewViews } from "../apps/server/src/modules/review-view/task.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import type { WorkerPreparationDependencies } from "../apps/server/src/worker.ts";
import { createEnforceWorker } from "./helpers/enforce-worker.ts";
import type { DockerAgentRunner, RunnerEvents } from "../packages/runner/src/index.ts";
import { taskEnqueuePort } from "../apps/server/src/module-ports.ts";

/**
 * review-view-design §16 through the real Worker and a real git workspace:
 * the view task is enqueued at once and a stale one stands down without an
 * agent run (§16.2); a view on a later head carries what still fits from the
 * last READY view, with the git line map and the git verifier (§16.3).
 */

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

/** index.go of 40 lines; head1 changes line 30, head2 also inserts two lines after line 1. */
function gitRepo() {
  dir = mkdtempSync(path.join(tmpdir(), "review-view-incremental-worker-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  const lines = ["package index", ...Array.from({ length: 39 }, (_, index) => `// line ${index + 2}`)];
  const write = (content: string[]) => writeFileSync(path.join(dir!, "index.go"), `${content.join("\n")}\n`);
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  write(lines);
  git("add", ".");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  lines[29] = "\treturn retry(3)";
  write(lines);
  git("commit", "-qam", "head1");
  const head1 = git("rev-parse", "HEAD");
  lines.splice(1, 0, "import \"errors\"", "import \"time\"");
  write(lines);
  git("commit", "-qam", "head2");
  const head2 = git("rev-parse", "HEAD");
  return { workspace: dir, base, head1, head2 };
}

function agentMessage(text: string): string {
  return `${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } })}\n`;
}

const reviewAnswer = JSON.stringify({
  changeSummary: "写入失败时重试",
  comments: [{ category: "suggestion", severity: "low", title: "重试次数写死", body: "body", path: "index.go", line: 30 }],
});

/** The first head's single-round answer: one unit on the retry hunk, with a key line and source evidence on line 30. */
const firstViewAnswer = JSON.stringify({
  schemaVersion: 1,
  batch: { title: "写入改为重试", summary: "失败时重试三次。" },
  units: [{
    unitId: "u1",
    title: "失败时重试",
    tier: "suggested",
    tierReason: "次数需要确认",
    hunkIds: ["f1.h1"],
    narrative: {
      facts: [{ text: "返回 retry(3)。", evidenceId: "e1" }],
      briefed: [{ text: "重试。" }],
      explained: [{ text: "review 提到次数写死。", evidenceId: "e2" }],
      guided: [{ text: "确认次数。" }],
    },
    keyLines: [{ path: "index.go", line: 30, code: "", note: "重试入口" }],
    blastRadius: [],
    conflicts: [],
    suggestion: { verdict: "request_changes", items: [{ text: "把次数做成配置", evidenceIds: ["e2"], findingIndexes: [0] }] },
  }],
  evidence: [
    { id: "e1", kind: "source", label: "第 30 行", path: "index.go", startLine: 30 },
    { id: "e2", kind: "finding", label: "Review 发现 #1", findingIndex: 0 },
  ],
});

/** A group round's answer: one unit over the manifest's hunks. */
function roundAnswer(workspace: string, prompt: string): string {
  // §17.2: a group round reads the input directory its prompt names.
  const inputDir = /`(\.ci-agent\/review-view\/groups\/g\d+)\/diff-manifest\.json`/.exec(prompt)?.[1] ?? ".ci-agent/review-view";
  return roundAnswerFromManifest(readFileSync(path.join(workspace, inputDir, "diff-manifest.json"), "utf8"));
}

function roundAnswerFromManifest(text: string): string {
  const manifest = JSON.parse(text) as {
    files: Array<{ hunks: Array<{ hunkId: string }> }>;
  };
  return JSON.stringify({
    schemaVersion: 1,
    batch: { title: "新增导入", summary: "新增两个导入。" },
    units: [{
      unitId: "u1",
      title: "新增导入",
      tier: "agentic",
      tierReason: "只是导入",
      hunkIds: manifest.files.flatMap((file) => file.hunks.map((hunk) => hunk.hunkId)),
      narrative: { facts: [{ text: "新增导入。" }], briefed: [{ text: "导入。" }], explained: [{ text: "导入。" }], guided: [{ text: "无需处理。" }] },
      keyLines: [],
      blastRadius: [],
      conflicts: [],
      suggestion: { verdict: "approve", items: [] },
    }],
    evidence: [],
  });
}

/**
 * §15.3.2: the comparison round's answer, for the items `previous.json`
 * lists: the first one still open, cited with new source evidence on the
 * retry line (line 32 on head2, where git verifies it), any other unknown.
 */
function compareAnswer(workspace: string, lineText = 32): string {
  return compareAnswerFromPrevious(readFileSync(path.join(workspace, ".ci-agent/review-view/previous.json"), "utf8"), lineText);
}

function compareAnswerFromPrevious(text: string, lineText = 32): string {
  const previous = JSON.parse(text) as {
    items: Array<{ itemId: string }>;
  };
  return JSON.stringify({
    previousItems: previous.items.map((item, index) => index === 0
      ? { itemId: item.itemId, status: "open", note: "次数仍然写死为 3", evidenceIds: ["n1"] }
      : { itemId: item.itemId, status: "unknown", note: "", evidenceIds: [] }),
    evidence: [{ id: "n1", kind: "source", label: "重试次数", path: "index.go", startLine: lineText }],
  });
}

/** §15.3.4: an explanation naming a unit of each version, with source evidence on head2's retry line. */
function explanationAnswer(workspace: string): string {
  return explanationAnswerFromInput(readFileSync(path.join(workspace, ".ci-agent/review-view/compare/compare.json"), "utf8"));
}

function explanationAnswerFromInput(text: string): string {
  const input = JSON.parse(text) as {
    from: { units: Array<{ unitId: string }> };
    to: { units: Array<{ unitId: string }> };
    rangeDiff: { files: Array<{ path: string }> };
  };
  return JSON.stringify({
    explanation: {
      summary: `这一版在 ${input.rangeDiff.files.map((file) => file.path).join("、")} 顶部新增了两个导入，重试逻辑没有变。`,
      items: [{ title: "新增导入", detail: "两行导入把重试代码下移了两行。", unitIds: [input.from.units[0]!.unitId, input.to.units[0]!.unitId, "g9.u9"], evidenceIds: ["x1"] }],
    },
    evidence: [{ id: "x1", kind: "source", label: "重试入口", path: "index.go", startLine: 32 }],
  });
}

/** A usage frame of its own thread per runner call, so each round's tokens are told apart. */
function usageFrame(thread: string, total: number): string {
  return `${JSON.stringify({ type: "turn.completed", thread_id: thread, usage: { input_tokens: total - 100, output_tokens: 100, total_tokens: total } })}\n`;
}

function config(reviewView: Partial<ReviewViewConfig> = {}): AppConfig {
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
    reviewView: { ...DEFAULT_REVIEW_VIEW_CONFIG, ...reviewView },
  };
}

const PROJECT = { id: 123, pathWithNamespace: "group/project", defaultBranch: "main" };
const MERGE_REQUEST = { iid: 7, title: "Retry writes", sourceBranch: "feature", targetBranch: "main", webUrl: "https://gitlab.example/group/project/-/merge_requests/7" };

async function setup(reviewView: Partial<ReviewViewConfig> = {}, nativeComparison = false, nativeViewGeneration = false) {
  const repo = gitRepo();
  const current = { head: repo.head1 };
  const store = new InMemoryStore();
  await store.updateProjectSettings(PROJECT.id, { reviewViewMode: "on", reviewViewTiming: "immediate" });
  const gitlab = {
    createMergeRequestNote: vi.fn(async () => ({ id: 501 })),
    createIssueNote: vi.fn(async () => undefined),
    updateMergeRequestNote: vi.fn(async () => undefined),
    createMergeRequestDiscussion: vi.fn(async () => ({ id: "disc", notes: [{ id: 901 }] })),
    getMergeRequest: vi.fn(async () => ({
      title: MERGE_REQUEST.title,
      description: "",
      source_branch: "feature",
      target_branch: "main",
      diff_refs: { base_sha: repo.base, start_sha: repo.base, head_sha: current.head },
      changes_count: "1",
    })),
    listMergeRequestClosesIssues: vi.fn(async () => []),
    getIssue: vi.fn(async () => undefined),
    listIssueNotes: vi.fn(async () => []),
    createDraftMergeRequest: vi.fn(async () => { throw new Error("unexpected"); }),
  };
  const reporter = new GitLabReporter(gitlab as never, "https://agent.example");
  const prompts: string[] = [];
  const resumes: Array<string | undefined> = [];
  const nativeAttempts: string[] = [];
  const model = { denied: false, comparisonUnavailable: false };
  /** 1.2 M8c-2: run inside the 「生成说明」 agent, before it answers (a test throws or cancels the task here). */
  const explainHooks: { before?: () => Promise<void> } = {};
  const runner = {
    ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-7"),
    checkAuth: vi.fn(async () => 0),
    executePromptInContainer: vi.fn(async (options: { prompt: string; continuation?: { kind: "resume" | "fork"; id: string }; workspaceHostPath?: string }, events: RunnerEvents) => {
      prompts.push(options.prompt);
      resumes.push(options.continuation?.kind === "resume" ? options.continuation.id : undefined);
      if (model.denied) {
        const frame = JSON.stringify({ type: "turn.failed", error: {
          message: "You do not have access to the model [private-model]. Account private-reader@example.test, token=private-token",
        } });
        events.onStdout?.(frame.slice(0, 58));
        events.onStdout?.(frame.slice(58));
        return 1;
      }
      const compare = options.prompt.includes("Review view comparison round contract");
      if (compare && model.comparisonUnavailable) throw new Error("comparison could not start");
      const explain = options.prompt.includes("Review view comparison explanation contract");
      if (explain) await explainHooks.before?.();
      const answer = explain
        ? explanationAnswer(options.workspaceHostPath ?? repo.workspace)
        : compare
        ? compareAnswer(options.workspaceHostPath ?? repo.workspace)
        : options.prompt.includes("Review view group round")
          ? roundAnswer(options.workspaceHostPath ?? repo.workspace, options.prompt)
          : options.prompt.includes("Review view result contract")
            ? firstViewAnswer
            : reviewAnswer;
      events.onStdout?.(usageFrame(`thread-${prompts.length}`, explain ? 7_000 : compare ? 3_000 : 10_000));
      events.onStdout?.(agentMessage(answer));
      return 0;
    }),
  } as unknown as DockerAgentRunner;
  // §17.2: a review view runs in a disposable container (executePrompt); everything else in the MR's.
  (runner as unknown as { executePrompt: unknown }).executePrompt = (runner as unknown as { executePromptInContainer: unknown }).executePromptInContainer;
  const enqueued: Array<{ taskId: string; delayMs?: number }> = [];
  const workerConfig = config(reviewView);
  const delivery = createCodexNativeOAuthCredentialDelivery({ config: workerConfig, tokens: createProxyTaskTokenService(store) });
  const deps: WorkerPreparationDependencies = {
    credentialDelivery: delivery,
    credentialDeliveries: createCredentialDeliveryRegistry([delivery]),
    workspaceProvider: {
      prepareMergeRequest: vi.fn(async () => ({ workspacePath: repo.workspace, headSha: current.head })),
      prepareIssue: vi.fn(async () => { throw new Error("unexpected"); }),
      isWorkspaceDirty: vi.fn(async () => false),
      discardIssueWorkspace: vi.fn(async () => undefined),
      ...((nativeComparison || nativeViewGeneration) ? { prepareVerifiedViewEvidence: async (_project: { id: number; pathWithNamespace: string }, headSha: string) => {
        const workspacePath = mkdtempSync(path.join(repo.workspace, "native-evidence-"));
        execFileSync("git", ["init", "--bare", "--template=", workspacePath]);
        execFileSync("git", ["-C", workspacePath, "fetch", "--no-tags", "--", repo.workspace, headSha]);
        return { workspacePath, release: async () => { rmSync(workspacePath, { recursive: true, force: true }); } };
      } } : {}),
    },
    ...((nativeComparison || nativeViewGeneration) ? { substrateReview: {
      supports: (task: { trigger: string }) => nativeComparison && task.trigger === "MR_REVIEW_VIEW_COMPARE",
      supportsViewGeneration: (task: { trigger: string }) => nativeViewGeneration && task.trigger === "MR_REVIEW_VIEW",
      dispatchViewRound: async (...[task, _owner, base, round, prompt, assertClaim, , , observe]:
        Parameters<NonNullable<NonNullable<WorkerPreparationDependencies["substrateReview"]>["dispatchViewRound"]>>) => {
        await assertClaim();
        nativeAttempts.push(round.attempt);
        if (round.attempt === "compare" && model.comparisonUnavailable) throw new Error("comparison could not start");
        observe?.(task.id + "-" + round.attempt, "actor-" + round.attempt);
        const contract = await prompt();
        prompts.push(contract);
        expect(base).toBe(repo.base);
        expect(contract).toContain("/run/ci-agent-output/view/");
        expect(contract).not.toContain(".ci-agent/review-view/");
        if (model.denied) return { status: "failed" as const, targetSha: task.headSha!, exitCode: 1, stage: "model-access" as const };
        let answer = firstViewAnswer;
        if (round.attempt === "compare") answer = compareAnswerFromPrevious(round.files["previous.json"]!);
        else if (round.attempt.startsWith("group-")) answer = roundAnswerFromManifest(round.files["diff-manifest.json"]!);
        return { status: "view-round-completed" as const, targetSha: task.headSha!, answer,
          usage: { input_tokens: 2900, cached_input_tokens: 100, output_tokens: 100 } };
      },
      modelProvider: "codex-native-oauth" as const,
      dispatch: async (...[task, _owner, prompt, assertClaim, _signal, _project, _skills, _identity, captured]:
        Parameters<NonNullable<WorkerPreparationDependencies["substrateReview"]>["dispatch"]>) => {
        await assertClaim();
        prompts.push(await prompt());
        resumes.push(undefined);
        if (!captured || task.headSha !== repo.head2) throw new Error("Missing pinned comparison input");
        return { status: "explained" as const, targetSha: task.headSha, explanation: explanationAnswerFromInput(captured.text),
          usage: { input_tokens: 6900, cached_input_tokens: 100, output_tokens: 100 } };
      },
    } } : {}),
    gitlabClient: gitlab as never,
    enqueueTask: async (taskId, options) => {
      enqueued.push({ taskId, ...(options?.delayMs !== undefined ? { delayMs: options.delayMs } : {}) });
    },
  };
  const worker = await createEnforceWorker(store, workerConfig, runner, reporter, deps);
  /** A push of `head`: the review is reserved (moving the lifecycle head) and run to its writeback. */
  const review = async (head: string, trigger: "MR_ASSIGNED_REVIEW" | "MR_UPDATED_REVIEW") => {
    current.head = head;
    const reservation = await store.reserveMergeRequestReviewTask({
      trigger, project: PROJECT, mergeRequest: MERGE_REQUEST, agent: "codex", payload: { object_kind: "merge_request" }, headSha: head,
    });
    const taskId = reservation.enqueueTaskId ?? reservation.task!.id;
    await worker.processTask(taskId);
    expect((await store.getTask(taskId))?.status).toBe("COMPLETED");
    return (await store.getLatestReviewView(PROJECT.id, MERGE_REQUEST.iid))!;
  };
  const pin = async (id: string) => {
    if (!nativeViewGeneration) return;
    const task = (await store.getTask(id))!;
    await store.updateTask(id, { payload: { ...(task.payload as Record<string, unknown>),
      providerResolved: { actual: "custom", gateway: "codex-native-oauth", credentialId: "fixture-credential", model: "fixture-model" },
    } });
  };
  return { explainHooks, store, worker, prompts, resumes, enqueued, review, repo, current, gitlab, runner, nativeAttempts, model, pin };
}

describe.each(["Docker", "Substrate"])("%s review view model access", backend => {
  const native = backend === "Substrate";
  const hint = "当前凭证无权使用项目配置的模型。请在项目设置中选择有权使用的模型，再重新生成审查视图。";
  it("fails the first open at the reviewed head with only the safe recovery advice", async () => {
    const { store, worker, review, repo, model, pin, gitlab, nativeAttempts } = await setup({}, false, native);
    await store.updateProjectSettings(PROJECT.id, { reviewViewTiming: "on_open" });
    const view = await review(repo.head1, "MR_ASSIGNED_REVIEW");
    expect(view.status).toBe("DEFERRED");
    const notes = gitlab.createMergeRequestNote.mock.calls.length;
    model.denied = true;
    const start = await startDeferredReviewView({ store, config: config(), tasks: taskEnqueuePort({ store }) }, view.id, { userId: 5 });
    if (start.kind !== "started") throw new Error("Deferred view did not start");
    await pin(start.task.id);
    await worker.processTask(start.task.id);

    expect(nativeAttempts).toEqual(native ? ["initial"] : []);
    const failed = await store.getReviewView(view.id);
    expect(failed).toMatchObject({ status: "FAILED", headSha: repo.head1, generationTrigger: "open", statusReason: expect.stringContaining(hint) });
    const task = await store.getTask(start.task.id);
    expect(task).toMatchObject({ status: "FAILED", headSha: repo.head1, errorMessage: expect.stringContaining(hint) });
    expect([failed?.statusReason, task?.errorMessage].join(" ")).not.toMatch(/private-|turn.failed/);
    expect((await store.getLogs(start.task.id)).map(log => log.message).join("")).not.toMatch(/private-model|private-reader|private-token/);
    expect((await store.getTask(view.reviewTaskId))?.status).toBe("COMPLETED");
    expect(gitlab.createMergeRequestNote.mock.calls.length).toBe(notes);
  });

  it("keeps the main receipt if the optional comparison cannot launch", async () => {
    const { store, worker, review, repo, model, pin } = await setup({}, false, native);
    const first = await review(repo.head1, "MR_ASSIGNED_REVIEW");
    await pin(first.viewTaskId!);
    await worker.processTask(first.viewTaskId!);
    const second = await review(repo.head2, "MR_UPDATED_REVIEW");
    await pin(second.viewTaskId!);
    model.comparisonUnavailable = true;
    await worker.processTask(second.viewTaskId!);
    expect(await store.getTask(second.viewTaskId!)).toMatchObject({ status: "COMPLETED" });
    expect(await store.findReviewViewComparison(first.id, second.id, "auto")).toMatchObject({ status: "FAILED" });
    const events = await store.listAuditEvents({ taskId: second.viewTaskId! });
    expect(events.filter(event => event.action === "execution_receipt")).toMatchObject([{ result: backend.toLowerCase() }]);
  });

  it("keeps carried content and diagnoses the failed incremental group and comparison independently", async () => {
    const { store, worker, review, repo, model, pin, nativeAttempts } = await setup({}, false, native);
    const first = await review(repo.head1, "MR_ASSIGNED_REVIEW");
    await pin(first.viewTaskId!);
    await worker.processTask(first.viewTaskId!);
    const second = await review(repo.head2, "MR_UPDATED_REVIEW");
    await pin(second.viewTaskId!);
    model.denied = true;
    await worker.processTask(second.viewTaskId!);

    expect(nativeAttempts).toEqual(native ? ["initial", "group-1-of-1-cold", "compare"] : []);
    const row = await store.getReviewView(second.id);
    expect(row).toMatchObject({ status: "READY", headSha: repo.head2, view: { incremental: { carriedUnits: 1 } } });
    const failure = row?.validation?.repairs.find(issue => issue.rule === "V11.group_failed");
    expect(failure?.message).toContain(hint);
    expect(failure?.message).not.toContain("private-");
    expect((await store.getLogs(second.viewTaskId!)).map(log => log.message).join("")).not.toMatch(/private-model|private-reader|private-token/);
    expect(await store.findReviewViewComparison(first.id, second.id, "auto")).toMatchObject({ status: "FAILED", statusReason: hint });
  });
});

describe("review view start and staleness through the worker (§16.2)", () => {
  it("enqueues the view task as soon as the review is written back, with no debounce", async () => {
    const { store, enqueued, review, repo } = await setup();
    const view = await review(repo.head1, "MR_ASSIGNED_REVIEW");

    const task = (await store.getTask(view.viewTaskId!))!;
    expect(task.processAfter).toBeUndefined();
    expect(enqueued.at(-1)).toEqual({ taskId: view.viewTaskId });
  });

  it("stands a due view task down without an agent run when the MR has a newer head", async () => {
    const { store, worker, prompts, review, repo } = await setup();
    const view = await review(repo.head1, "MR_ASSIGNED_REVIEW");
    // The next push reserves a review for head2, which moves the lifecycle head.
    await store.reserveMergeRequestReviewTask({
      trigger: "MR_UPDATED_REVIEW", project: PROJECT, mergeRequest: MERGE_REQUEST, agent: "codex", payload: { object_kind: "merge_request" }, headSha: repo.head2,
    });
    const promptsBefore = prompts.length;

    await worker.processTask(view.viewTaskId!);

    expect(prompts).toHaveLength(promptsBefore);
    const task = (await store.getTask(view.viewTaskId!))!;
    expect(task).toMatchObject({ status: "SUPERSEDED" });
    expect(task.containerId).toBeUndefined();
    const row = (await store.getReviewView(view.id))!;
    expect(row).toMatchObject({ status: "SUPERSEDED" });
    expect(row.supersededAt).toBeDefined();
    expect(row.validation?.fatal).toEqual([{ rule: "V9.stale", path: "", message: expect.stringContaining(repo.head2) }]);
  });

  it("stands down the older head's queued view task as soon as the newer head's is queued", async () => {
    const { store, review, repo } = await setup();
    const first = await review(repo.head1, "MR_ASSIGNED_REVIEW");
    const second = await review(repo.head2, "MR_UPDATED_REVIEW");

    expect(second.headSha).toBe(repo.head2);
    expect((await store.getReviewView(first.id))?.status).toBe("SUPERSEDED");
    expect((await store.getTask(first.viewTaskId!))?.status).toBe("SUPERSEDED");
    expect((await store.getTask(second.viewTaskId!))?.status).toBe("PENDING");
    expect((await store.getReviewView(second.id))?.status).toBe("GENERATING");
  });

  it("leaves a running older view task to V9 and a READY view alone", async () => {
    const store = new InMemoryStore();
    const create = (headSha: string) => store.createReviewView({
      projectId: 1, mergeRequestIid: 2, generation: 1, headSha, baseSha: "b", startSha: "b", reviewTaskId: "r", status: "GENERATING",
    });
    const running = (await create("h1")).view;
    const ready = (await create("h2")).view;
    const current = (await create("h3")).view;
    const source = await store.createTask({
      trigger: "MR_ASSIGNED_REVIEW", project: { id: 1, pathWithNamespace: "g/p" }, mergeRequest: { iid: 2, title: "", sourceBranch: "s", targetBranch: "main" },
      agent: "codex", payload: {}, headSha: "h1",
    });
    const bound = await createReviewViewTask({ store, tasks: taskEnqueuePort({ store }), view: running, sourceTask: source, reviewTaskId: source.id, coldStart: false, dedupeNonce: "auto", generationTrigger: "immediate" });
    if (!bound.ok) throw new Error(bound.reason);
    await store.updateTask(bound.task.id, { status: "RUNNING" });
    await store.updateReviewView(ready.id, { status: "READY" });

    expect(await supersedeQueuedReviewViews(store, current)).toBe(0);
    expect((await store.getReviewView(running.id))?.status).toBe("GENERATING");
    expect((await store.getReviewView(ready.id))?.status).toBe("READY");
  });
});

describe("incremental review view through the worker (§16.3)", () => {
  it("carries the unchanged unit from the last READY view and organizes only the new hunk", async () => {
    const { store, worker, prompts, review, repo } = await setup({});
    const first = await review(repo.head1, "MR_ASSIGNED_REVIEW");
    await worker.processTask(first.viewTaskId!);
    const firstReady = (await store.getReviewView(first.id))!;
    expect(firstReady.status).toBe("READY");
    expect(firstReady.baselineViewId).toBeUndefined();

    const second = await review(repo.head2, "MR_UPDATED_REVIEW");
    const promptsBefore = prompts.length;
    await worker.processTask(second.viewTaskId!);

    const viewPrompts = prompts.slice(promptsBefore);
    // No planning round; one round for the group, over the inserted hunk only,
    // then (§15.3.2) the comparison round for the first view's suggestion item.
    expect(viewPrompts).toHaveLength(2);
    expect(viewPrompts[0]).toContain("Review view group round 1 of 1");
    expect(viewPrompts[1]).toContain("Review view comparison round contract");
    const row = (await store.getReviewView(second.id))!;
    expect(row.status).toBe("READY");
    expect(row.baselineViewId).toBe(first.id);
    const content = row.view!;
    expect(content.incremental).toMatchObject({ baselineViewId: first.id, totalHunks: 2, carriedHunks: 1, carriedUnits: 1, rerunHunks: 1, carriedGroups: 0, rerunGroups: 1 });

    const carried = content.units.find((unit) => unit.carriedFrom)!;
    expect(carried).toMatchObject({ carriedFrom: { viewId: first.id, headSha: repo.head1, unitId: "u1" }, hunkIds: ["f1.h2"] });
    // Two lines were inserted above: the key line follows the code to line 32 and reads head2's text.
    expect(carried.keyLines[0]).toMatchObject({ line: 32, code: "\treturn retry(3)" });
    const source = content.evidence.find((item) => item.kind === "source")!;
    expect(source).toMatchObject({ startLine: 32, verification: "verified", anchor: { hunkId: "f1.h2", newLine: 32 } });
    // The second review raised the same finding again: the reference points at its index there.
    expect(content.evidence.find((item) => item.kind === "finding")).toMatchObject({ findingIndex: 0, verification: "verified" });
    expect(row.validation?.warnings.map((issue) => issue.rule)).toContain("V12.incremental");
    expect(row.stats).toMatchObject({ carriedUnits: 1, rerunHunks: 1 });
    expect((await store.getReviewView(first.id))?.status).toBe("SUPERSEDED");
  });

  it("runs the pinned view and its incremental plus comparison rounds natively through the Worker", async () => {
    const { store, worker, review, repo, gitlab, runner, nativeAttempts, pin } = await setup({}, false, true);
    const first = await review(repo.head1, "MR_ASSIGNED_REVIEW");
    await pin(first.viewTaskId!);
    const beforeFirst = vi.mocked(runner.executePromptInContainer).mock.calls.length;
    await worker.processTask(first.viewTaskId!);
    expect((await store.getReviewView(first.id))?.status).toBe("READY");
    expect(vi.mocked(runner.executePromptInContainer).mock.calls.length).toBe(beforeFirst);
    const second = await review(repo.head2, "MR_UPDATED_REVIEW");
    await pin(second.viewTaskId!);
    const beforeSecond = vi.mocked(runner.executePromptInContainer).mock.calls.length;
    const notes = gitlab.createMergeRequestNote.mock.calls.length;
    await worker.processTask(second.viewTaskId!);

    expect(nativeAttempts).toEqual(["initial", "group-1-of-1-cold", "compare"]);
    expect(vi.mocked(runner.executePromptInContainer).mock.calls.length).toBe(beforeSecond);
    expect(gitlab.createMergeRequestNote.mock.calls.length).toBe(notes);
    expect(await store.getTask(second.viewTaskId!)).toMatchObject({ status: "COMPLETED" });
    expect(await store.getReviewView(second.id)).toMatchObject({ status: "READY", baselineViewId: first.id,
      view: { incremental: { carriedUnits: 1, rerunHunks: 1 } } });
  });

  it("recomputes in full, and says why, when incremental recompute is switched off", async () => {
    const { store, worker, prompts, review, repo } = await setup({ incrementalEnabled: false });
    const first = await review(repo.head1, "MR_ASSIGNED_REVIEW");
    await worker.processTask(first.viewTaskId!);
    const second = await review(repo.head2, "MR_UPDATED_REVIEW");
    const promptsBefore = prompts.length;
    await worker.processTask(second.viewTaskId!);

    expect(prompts.slice(promptsBefore).every((prompt) => !prompt.includes("Review view group round"))).toBe(true);
    const row = (await store.getReviewView(second.id))!;
    expect(row.baselineViewId).toBeUndefined();
    expect(row.validation?.warnings.find((issue) => issue.rule === "V12.full")?.message).toContain("REVIEW_VIEW_INCREMENTAL_ENABLED=false");
  });

  it("recomputes in full when the baseline predates the outside-in reading path (§18.15, !245 review)", async () => {
    const { store, worker, prompts, review, repo } = await setup({});
    const first = await review(repo.head1, "MR_ASSIGNED_REVIEW");
    await worker.processTask(first.viewTaskId!);
    // A view stored before the upgrade: its units read inside out and carry no readingPath.
    const { readingPath, ...old } = (await store.getReviewView(first.id))!.view!;
    expect(readingPath).toBeDefined();
    await store.updateReviewView(first.id, { view: old });

    const second = await review(repo.head2, "MR_UPDATED_REVIEW");
    const promptsBefore = prompts.length;
    await worker.processTask(second.viewTaskId!);

    expect(prompts.slice(promptsBefore).some((prompt) => prompt.includes("Review view group round"))).toBe(false);
    const row = (await store.getReviewView(second.id))!;
    expect(row.status).toBe("READY");
    expect(row.view!.units.some((unit) => unit.carriedFrom)).toBe(false);
    expect(row.view!.readingPath).toBeDefined();
    expect(row.validation?.warnings.find((issue) => issue.rule === "V12.full")?.message).toContain("早于由外向内的阅读路径");
  });

  it("recomputes in full when the baseline head's commit is gone from the workspace", async () => {
    const { store, worker, prompts, review, repo } = await setup({});
    const first = await review(repo.head1, "MR_ASSIGNED_REVIEW");
    await worker.processTask(first.viewTaskId!);
    // The last READY view was built on a head the workspace no longer has (a force push that was gc'd).
    const firstReady = (await store.getReviewView(first.id))!;
    const gone = "0".repeat(40);
    const { view: orphan } = await store.createReviewView({
      projectId: PROJECT.id, mergeRequestIid: MERGE_REQUEST.iid, generation: 1, headSha: gone,
      baseSha: repo.base, startSha: repo.base, reviewTaskId: first.reviewTaskId, status: "GENERATING",
    });
    await store.updateReviewView(orphan.id, { status: "READY", diff: { ...firstReady.diff!, headSha: gone }, view: firstReady.view!, readyAt: new Date().toISOString() });
    await store.updateReviewView(first.id, { status: "SUPERSEDED" });

    const second = await review(repo.head2, "MR_UPDATED_REVIEW");
    const promptsBefore = prompts.length;
    await worker.processTask(second.viewTaskId!);

    expect(prompts.slice(promptsBefore).some((prompt) => prompt.includes("Review view group round"))).toBe(false);
    const row = (await store.getReviewView(second.id))!;
    expect(row.status).toBe("READY");
    expect(row.validation?.warnings.find((issue) => issue.rule === "V12.full")?.message).toContain("无法比较基线 head 00000000");
  });

  it("never takes a GENERATING view's partial content as the baseline (§17.1)", async () => {
    const { store, worker, prompts, review, repo } = await setup({});
    const first = await review(repo.head1, "MR_ASSIGNED_REVIEW");
    await worker.processTask(first.viewTaskId!);
    const firstReady = (await store.getReviewView(first.id))!;
    // The first view is still being organized: it has published content but is not READY.
    await store.updateReviewView(first.id, { status: "GENERATING", readyAt: null, progress: { phase: "units", groupsDone: 1, groupsTotal: 2 } });
    expect((await store.getReviewView(first.id))!.view).toEqual(firstReady.view);

    const second = await review(repo.head2, "MR_UPDATED_REVIEW");
    const promptsBefore = prompts.length;
    await worker.processTask(second.viewTaskId!);

    // A full single round, not an incremental group round, and no warning: there simply is no baseline.
    expect(prompts.slice(promptsBefore).some((prompt) => prompt.includes("Review view group round"))).toBe(false);
    const row = (await store.getReviewView(second.id))!;
    expect(row.status).toBe("READY");
    expect(row.baselineViewId).toBeUndefined();
    expect(row.view!.incremental).toBeUndefined();
    expect(row.validation?.warnings.some((issue) => issue.rule === "V12.full")).toBe(false);
  });
});

describe("automatic comparison round through the worker (§15.3.2, §15.4)", () => {
  it("asks the same task what became of the last READY view's suggestions, applies V16 and meters the round apart", async () => {
    const { store, worker, prompts, review, repo } = await setup({ incrementalEnabled: false });
    const first = await review(repo.head1, "MR_ASSIGNED_REVIEW");
    await worker.processTask(first.viewTaskId!);
    // The first view has no baseline: no comparison round, and none is counted.
    expect(prompts.some((prompt) => prompt.includes("Review view comparison round contract"))).toBe(false);
    expect((await store.getReviewView(first.id))?.stats).toMatchObject({ tokens: 10_000, compareTokens: 0 });

    const second = await review(repo.head2, "MR_UPDATED_REVIEW");
    const promptsBefore = prompts.length;
    await worker.processTask(second.viewTaskId!);
    const roundPrompts = prompts.slice(promptsBefore);
    expect(roundPrompts).toHaveLength(2);
    expect(roundPrompts[1]).toContain(".ci-agent/review-view/previous.json");

    const row = (await store.getReviewView(second.id))!;
    expect(row.status).toBe("READY");
    // The view's own tokens and the round's, apart.
    expect(row.stats).toMatchObject({ tokens: 10_000, compareTokens: 3_000 });
    const events = (await store.listTokenUsageEvents("1970-01-01T00:00:00.000Z", "2100-01-01T00:00:00.000Z"))
      .filter((event) => event.taskId === second.viewTaskId);
    expect(events.map((event) => [event.totalTokens, event.phase ?? null])).toEqual([
      [10_000, null],
      [3_000, "review_view_compare"],
    ]);

    const comparison = (await store.findReviewViewComparison(first.id, second.id, "auto"))!;
    expect(comparison).toMatchObject({ status: "READY", taskId: second.viewTaskId, tokens: 3_000 });
    const baselineItem = (await store.getReviewView(first.id))!.view!.units[0]!.suggestion.items[0]!;
    expect(comparison.content).toEqual({
      items: [{
        itemId: baselineItem.itemId,
        unitId: "u1",
        text: "把次数做成配置",
        status: "open",
        note: "次数仍然写死为 3",
        evidenceIds: ["c.n1"],
      }],
      evidence: [expect.objectContaining({ id: "c.n1", kind: "source", startLine: 32, verification: "verified" })],
    });

    // §15.3.1: the retry line now sits in the server's 「未归类」 unit, which pairs with the first view's unit.
    const paired = row.view!.units.find((unit) => unit.matchedPrevious);
    expect(paired?.matchedPrevious).toEqual({ viewId: first.id, headSha: repo.head1, unitId: "u1", similarity: 1 });
  });

  it("skips the round — no row, no tokens — once the project no longer gets review views", async () => {
    const { store, worker, prompts, review, repo } = await setup({ incrementalEnabled: false });
    const first = await review(repo.head1, "MR_ASSIGNED_REVIEW");
    await worker.processTask(first.viewTaskId!);
    const second = await review(repo.head2, "MR_UPDATED_REVIEW");
    await store.updateProjectSettings(PROJECT.id, { reviewViewMode: "off" });
    const promptsBefore = prompts.length;
    await worker.processTask(second.viewTaskId!);

    expect(prompts.slice(promptsBefore)).toHaveLength(1);
    expect(prompts.slice(promptsBefore)[0]).not.toContain("Review view comparison round contract");
    expect(await store.findReviewViewComparison(first.id, second.id, "auto")).toBeUndefined();
    expect((await store.getReviewView(second.id))?.stats).toMatchObject({ tokens: 10_000, compareTokens: 0 });
    const logs = await store.getLogs(second.viewTaskId!);
    expect(logs.some((log) => log.message.includes("comparison skipped, 本项目未开启审查视图"))).toBe(true);
  });
});

describe("「生成说明」 through the worker (§15.3.4)", () => {
  it.each([false, true])("stores the checked comparison explanation and its tokens without writing to GitLab (native=%s)", async native => {
    const { store, worker, prompts, resumes, review, repo, gitlab } = await setup({ incrementalEnabled: false }, native);
    const first = await review(repo.head1, "MR_ASSIGNED_REVIEW");
    await worker.processTask(first.viewTaskId!);
    const second = await review(repo.head2, "MR_UPDATED_REVIEW");
    await worker.processTask(second.viewTaskId!);
    const from = (await store.getReviewView(first.id))!;
    const to = (await store.getReviewView(second.id))!;
    const sourceTask = (await store.getTask(to.viewTaskId!))!;
    const requested = await requestCompareExplanation({
      store, tasks: taskEnqueuePort({ store }), from, to, sourceTask, actor: { username: "dev", name: "Dev", gitlabUserId: 42 }, triggeredByUserId: 42,
    });
    if (requested.kind !== "queued") throw new Error(requested.kind);
    if (native) await store.updateTask(requested.task.id, { payload: {
      ...(requested.task.payload as Record<string, unknown>),
      providerResolved: { actual: "custom", gateway: "codex-native-oauth", credentialId: "fixture-credential", model: "fixture-model" },
    } });
    const notesBefore = gitlab.createMergeRequestNote.mock.calls.length;
    const promptsBefore = prompts.length;

    await worker.processTask(requested.task.id);

    expect(await store.getTask(requested.task.id)).toMatchObject({
      status: "COMPLETED", payload: { providerResolved: { actual: "custom", gateway: "codex-native-oauth" } },
    });
    expect(prompts.slice(promptsBefore)).toHaveLength(1);
    expect(prompts.at(-1)).toContain(native ? "/run/ci-agent-output/compare.json" : ".ci-agent/review-view/compare/compare.json");
    // A cold start: no session is resumed.
    expect(resumes.at(-1)).toBeUndefined();
    const comparison = (await store.getReviewViewComparison(requested.comparison.id))!;
    expect(comparison).toMatchObject({ status: "READY", tokens: 7_000, triggeredByUserId: 42, taskId: requested.task.id });
    expect(comparison.content).toEqual({
      summary: "这一版在 index.go 顶部新增了两个导入，重试逻辑没有变。",
      // Both versions call their unit u1: named once; the unknown g9.u9 is dropped.
      items: [{ title: "新增导入", detail: "两行导入把重试代码下移了两行。", unitIds: ["u1"], evidenceIds: ["c.x1"] }],
      evidence: [expect.objectContaining({ id: "c.x1", startLine: 32, verification: "verified" })],
    });
    expect(gitlab.createMergeRequestNote.mock.calls.length).toBe(notesBefore);
    // §15.4: its tokens count as the manual comparison's.
    const events = (await store.listTokenUsageEvents("1970-01-01T00:00:00.000Z", "2100-01-01T00:00:00.000Z"))
      .filter((event) => event.taskId === requested.task.id);
    expect(events.map((event) => [event.totalTokens, event.phase ?? null])).toEqual([[7_000, null]]);
  });

  /** Two versions of the view and a queued 「生成说明」 between them, for the failure paths below (1.2 M8c-2). */
  async function requestedExplanation() {
    const harness = await setup({ incrementalEnabled: false });
    const { store, worker, review, repo } = harness;
    const first = await review(repo.head1, "MR_ASSIGNED_REVIEW");
    await worker.processTask(first.viewTaskId!);
    const second = await review(repo.head2, "MR_UPDATED_REVIEW");
    await worker.processTask(second.viewTaskId!);
    const from = (await store.getReviewView(first.id))!;
    const to = (await store.getReviewView(second.id))!;
    const requested = await requestCompareExplanation({
      store, tasks: taskEnqueuePort({ store }), from, to, sourceTask: (await store.getTask(to.viewTaskId!))!,
      actor: { username: "dev", name: "Dev", gitlabUserId: 42 }, triggeredByUserId: 42,
    });
    if (requested.kind !== "queued") throw new Error(requested.kind);
    return { ...harness, requested };
  }

  it("fails the comparison row with the task when the explanation agent fails, and writes nothing to GitLab (M8c-2)", async () => {
    const { store, worker, gitlab, explainHooks, requested } = await requestedExplanation();
    explainHooks.before = async () => {
      throw new Error("explain agent crashed");
    };
    const notesBefore = gitlab.createMergeRequestNote.mock.calls.length;

    await worker.processTask(requested.task.id);

    expect((await store.getTask(requested.task.id))).toMatchObject({ status: "FAILED", errorMessage: "explain agent crashed" });
    expect((await store.getReviewViewComparison(requested.comparison.id))?.status).toBe("FAILED");
    const logs = (await store.getLogs(requested.task.id)).map((log) => log.message);
    expect(logs).toContain("Review view comparison marked FAILED");
    expect(logs).toContain("Task failed: explain agent crashed");
    expect(gitlab.createMergeRequestNote.mock.calls.length).toBe(notesBefore);
  });

  it("stays CANCELLED when the 「生成说明」 task is cancelled while its agent runs (M8c-2)", async () => {
    const { store, worker, explainHooks, requested } = await requestedExplanation();
    explainHooks.before = async () => {
      await store.updateTask(requested.task.id, { status: "CANCELLED" });
    };

    await worker.processTask(requested.task.id);

    expect((await store.getTask(requested.task.id))?.status).toBe("CANCELLED");
    const logs = (await store.getLogs(requested.task.id)).map((log) => log.message);
    expect(logs.some((message) => message.startsWith("Task cancelled: "))).toBe(true);
    expect(logs).not.toContain("Task completed");
  });
});
