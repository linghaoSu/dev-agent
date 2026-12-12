import { gzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createEnforceServerApp } from "./helpers/enforce-app.ts";
import { createEnforceWorker } from "./helpers/enforce-worker.ts";
import { setupEnforce } from "./helpers/enforce-fixture.ts";
import type { GitLabReporter } from "../apps/server/src/reporter.ts";
import { SubstrateReviewDispatcher, substrateReviewLog } from "../apps/server/src/runtime/substrate/review-dispatch.ts";
import { SubstrateReviewIndexDispatcher } from "../apps/server/src/runtime/substrate/review-index-dispatch.ts";
import type { SubstrateActorService } from "../apps/server/src/runtime/substrate/actor-service.ts";
import type { SubstrateReviewInput } from "../apps/server/src/runtime/substrate/review-receipt.ts";
import { isPinnedSubstrateReview } from "../apps/server/src/runner-route.ts";
import type { AgentRunner } from "../packages/runner/src/index.ts";
import type { AxGuestClient } from "../packages/runner/src/ax/guest.ts";
import { buildAxReviewCodeIndexes } from "../apps/server/src/runtime/ax/review/ax-review-code-index.ts";
import { AX_WORKSPACE_ROOT } from "../apps/server/src/runtime/ax/workspace/ax-workspace.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { Worker, type WorkerAxRuntime } from "../apps/server/src/worker.ts";
import type { Task } from "../packages/shared/src/index.ts";
import { CodeIndex, CodeIndexStore, CODE_INDEX_VERSION } from "../apps/server/src/services/code-index/code-index.ts";
import { DEFAULT_REVIEW_INCREMENTAL_CONFIG, loadConfig } from "../apps/server/src/config.ts";
import { affectedCallers, codeImpactProvider, codeImpactSnapshotOf } from "../apps/server/src/services/code-index/code-impact.ts";
import {
  decideIncrementalReview,
  incrementalReviewMarkerOf,
  incrementalReviewStatement,
  parseChangedRanges,
  previousCompletedReview,
  REVIEW_INCREMENTAL_PAYLOAD_KEY,
} from "../apps/server/src/review-incremental.ts";

/**
 * docs/design/review-view-design.md §19.6.2: deciding whether an
 * MR_UPDATED_REVIEW reviews only what changed since the last completed
 * review, its scope, and the statement the prompt gets.
 */

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

const lines = (count: number) => Array.from({ length: count }, (_, index) => `export const v${index + 1} = ${index + 1};`).join("\n") + "\n";

function repo() {
  dir = mkdtempSync(path.join(tmpdir(), "review-incremental-"));
  const cwd = dir;
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const commit = (files: Record<string, string>) => {
    for (const [file, text] of Object.entries(files)) writeFileSync(path.join(cwd, file), text);
    git("add", "-A");
    git("commit", "-qm", "c");
    return git("rev-parse", "HEAD");
  };
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  // The MR changes ten lines of a.ts and one of b.ts; the push after the review changes a.ts line 5 again.
  const changed = (text: string, values: Record<number, string>) => Object.entries(values).reduce((acc, [n, value]) => acc.replace(`v${n} = ${n};`, `v${n} = ${value};`), text);
  const many = Object.fromEntries(Array.from({ length: 10 }, (_, index) => [index + 1, `${(index + 1) * 10}`]));
  const base = commit({ "a.ts": lines(40), "b.ts": lines(40) });
  const reviewed = commit({ "a.ts": changed(lines(40), many), "b.ts": changed(lines(40), { 20: "200" }) });
  const head = commit({ "a.ts": changed(lines(40), { ...many, 5: "51" }) });
  return { cwd, git, base, reviewed, head };
}

const index = new CodeIndex({
  version: CODE_INDEX_VERSION,
  files: {
    "a.ts": { hash: "a", symbols: [{ id: "a.ts#v5", kind: "value", line: 5, end: 5 }], edges: [] },
    "c.ts": { hash: "c", symbols: [{ id: "c.ts#use", kind: "function", line: 1, end: 3 }], edges: [{ from: "c.ts#use", to: "a.ts#v5", kind: "call", line: 2 }] },
  },
}, "head");

/** The previous head's index: `a.ts#gone` (line 20) is used by `d.ts#old`, and `a.ts#Shape` (line 30) by `e.ts#user` as a type. */
const previousIndex = new CodeIndex({
  version: CODE_INDEX_VERSION,
  files: {
    "a.ts": { hash: "a", symbols: [{ id: "a.ts#gone", kind: "function", line: 20, end: 22 }, { id: "a.ts#Shape", kind: "type", line: 30, end: 30 }], edges: [] },
    "d.ts": { hash: "d", symbols: [{ id: "d.ts#old", kind: "function", line: 1, end: 3 }], edges: [{ from: "d.ts#old", to: "a.ts#gone", kind: "call", line: 2 }] },
    "e.ts": { hash: "e", symbols: [{ id: "e.ts#user", kind: "function", line: 1, end: 3 }], edges: [{ from: "e.ts#user", to: "a.ts#Shape", kind: "type", line: 1 }] },
  },
}, "previous");

const enabled = { ...DEFAULT_REVIEW_INCREMENTAL_CONFIG, enabled: true, maxChangedRatio: 0.5 };

describe("§19.6.2 incremental re-review", () => {
  it("uses the latest prior review and pinned Git evidence through an authenticated MR push and native Worker", async () => {
    const { cwd, base, reviewed, head } = repo();
    const project = { id: 7, pathWithNamespace: "fixture/review" };
    const mergeRequest = { iid: 11, title: "Scoped review", sourceBranch: "topic", targetBranch: "main" };
    const store = new InMemoryStore();
    const model = "native-update-fixture-model";
    await store.upsertRunPreference({ scopeKind: "system" }, { perAgent: { codex: { model } } });
    const { config, launchGate, workerDeps, credentials } = await setupEnforce(store, {
      ...loadConfig({ GITLAB_FE_PR_TOKEN: "fixture", GITLAB_URL: "https://gitlab.example" }),
      botUsername: "review-bot", mergeRequestReviewTrigger: "reviewer" as const,
      webhookSecret: "native-review-fixture", reviewIncremental: enabled,
    });
    for (const [headSha, completedAt, summary] of [
      [base, "2026-01-01T00:00:00.000Z", "Older finding"],
      [reviewed, "2026-01-02T00:00:00.000Z", "Previous exact-head finding"],
    ] as const) {
      const prior = await store.createTask({ project, mergeRequest, generation: 1, trigger: "MR_ASSIGNED_REVIEW",
        agent: "codex", headSha, payload: {} });
      await store.updateTask(prior.id, { status: "COMPLETED", completedAt });
      await store.addLog(prior.id, "stdout", substrateReviewLog({ comments: [{
        title: summary, body: summary, severity: "high", path: "a.ts", line: 5,
      }] }, prior.id));
    }
    await store.upsertMergeRequestLifecycle({ projectId: project.id, mergeRequestIid: mergeRequest.iid, generation: 1,
      status: "OPEN", headSha: reviewed, lastReviewedSha: reviewed, containerId: "", workspacePath: "" });
    const getMergeRequest = vi.fn(async () => ({
      iid: mergeRequest.iid, project_id: project.id, source_project_id: project.id, state: "opened", sha: head,
      source_branch: mergeRequest.sourceBranch, target_branch: mergeRequest.targetBranch,
      diff_refs: { head_sha: head, base_sha: base, start_sha: base },
    }));
    const gitlab = { getMergeRequest, createDraftMergeRequest: vi.fn(),
      getProject: vi.fn(async () => ({ id: project.id, path_with_namespace: project.pathWithNamespace })) };
    let staged: SubstrateReviewInput | undefined;
    const start = vi.fn(), indexCleanup = vi.fn(async () => undefined);
    const indexOwns = vi.fn(async () => true);
    const indexStart = vi.fn<SubstrateActorService["start"]>(async (plan, _, assertOwner) => {
      if (!assertOwner) throw new Error("The index fixture requires the recovery authorization");
      await assertOwner();
      indexOwns.mockResolvedValueOnce(false);
      await expect(assertOwner()).rejects.toThrow("Review index lost its task claim");
      return { ...plan, actor: { atespace: plan.atespace, name: "fixture-index" },
        planHash: "fixture", revision: 2, progress: { state: "starting" } };
    });
    const indexRunId = "review-index-" + "1".repeat(40);
    const indexStage = vi.fn<ConstructorParameters<typeof SubstrateReviewIndexDispatcher>[0]["receipts"]["stage"]>()
      .mockImplementation(async (_claim, value) => ({ ...value, runId: indexRunId }));
    const indexBuilder = new SubstrateReviewIndexDispatcher({ project, gitlabBaseUrl: config.gitlabUrl,
      actors: { start: indexStart, cleanup: indexCleanup }, runs: { get: async () => undefined },
      receipts: { stage: indexStage, ownsActiveRun: indexOwns, abandon: vi.fn(async () => false), result: async () => indexStart.mock.calls.length ? {
        status: "completed", headSha: head, indexes: [{ sha: head, gzip: gzipSync(JSON.stringify(index.data)).toString("base64") }],
      } : undefined },
      plan: async () => ({ atespace: "ci", actorTemplate: { atespace: "ci", name: "index" }, templateVersion: "index-v1", rules: [] }),
    });
    const dispatcher = new SubstrateReviewDispatcher({
      project, gitlabOrigin: config.gitlabUrl, modelProvider: "codex-native-oauth", allowUpdatedReview: true,
      buildCodeIndexes: indexBuilder.build.bind(indexBuilder), gitlab, actors: { start }, runs: { get: async () => undefined },
      receipts: {
        stageInput: async (_taskId, _owner, _runId, value) => { staged = value; return true; },
        stagedInput: async () => staged,
        result: async () => start.mock.calls.length
          ? { status: "completed", targetSha: head, review: { changeSummary: "Native result", comments: [] } } : undefined,
      },
      plan: async () => ({ atespace: "ci", actorTemplate: { atespace: "ci", name: "codex" }, templateVersion: "v1", rules: [] }),
    });
    const ensurePersistentContainer = vi.fn(), executePrompt = vi.fn(), prepareMergeRequest = vi.fn();
    const runner = { ensurePersistentContainer, executePrompt } as unknown as AgentRunner;
    const queue = { enqueue: vi.fn(), enqueueReportRetry: vi.fn(), start: vi.fn(), close: vi.fn() };
    const app = await createEnforceServerApp({ config, store, runner, queue, launchGate, gitlabClient: gitlab });
    try {
      const push = (nextHead: string, oldrev: string) => app.inject({ method: "POST", url: "/gitlab/webhook",
        headers: { "x-gitlab-token": config.webhookSecret! },
        payload: { object_kind: "merge_request", user: { username: "alice" }, reviewers: [{ username: "review-bot" }],
          project: { id: project.id, path_with_namespace: project.pathWithNamespace, default_branch: "main" },
          object_attributes: { iid: mergeRequest.iid, title: mergeRequest.title, state: "opened", action: "update",
            source_branch: mergeRequest.sourceBranch, target_branch: mergeRequest.targetBranch, oldrev, last_commit: { id: nextHead } },
        } });
      const response = await push(head, reviewed);
      const { status, taskId } = response.json<{ status: string; taskId: string }>();
      expect(response.statusCode).toBe(200);
      expect(status).toBe("queued");
      expect(queue.enqueue).toHaveBeenCalledWith(taskId);
      expect(await store.getTask(taskId)).toMatchObject({ trigger: "MR_UPDATED_REVIEW", headSha: head });
      const fetchMergeRequestCommits = vi.fn(async (scratch: string, _project: unknown, _mergeRequest: unknown, shas: string[]) => {
        execFileSync("git", ["fetch", "--quiet", "--no-tags", cwd, ...shas], { cwd: scratch });
      });
      const indexes = new CodeIndexStore({ root: path.join(cwd, "indexes") });
      const fixtureIndex = path.join(cwd, "index.json.gz");
      writeFileSync(fixtureIndex, gzipSync(JSON.stringify(previousIndex.data)));
      await indexes.save(project.id, reviewed, fixtureIndex);
      expect(await indexes.has(project.id, head)).toBe(false);
      const reportSuccess = vi.fn(async () => undefined);
      const reporter = { reportSuccess, reportFailure: vi.fn() } as unknown as GitLabReporter;
      const worker = await createEnforceWorker(store, config, runner, reporter, { ...workerDeps, gitlabClient: gitlab,
        substrateReview: dispatcher, reviewContext: { promptContext: async () => [], codeImpact: codeImpactProvider(indexes) },
        workspaceProvider: { prepareMergeRequest, fetchMergeRequestCommits,
          prepareIssue: vi.fn(), isWorkspaceDirty: vi.fn(), discardIssueWorkspace: vi.fn() },
      });
      await worker.processTask(taskId);
      const completed = await store.getTask(taskId);
      expect(completed?.status, completed?.errorMessage).toBe("COMPLETED");
      expect(completed && isPinnedSubstrateReview(completed)).toBe(true);
      expect(completed?.payload).toMatchObject({ providerResolved: { gateway: "codex-native-oauth",
        credentialId: credentials.codex?.id, model } });
      const reviewDecision = (await store.getLogs(taskId)).find(log => log.message.startsWith("增量重审："))?.message;
      expect(incrementalReviewMarkerOf(completed?.payload), reviewDecision).toEqual({ fromHeadSha: reviewed });
      expect(fetchMergeRequestCommits).toHaveBeenCalledWith(expect.any(String), expect.objectContaining(project),
        expect.any(Object), [head], expect.any(AbortSignal));
      expect(staged).toMatchObject({ baseSha: base, targetSha: head, reviewMode: "updated" });
      expect(staged?.prompt).toContain(`the previous review covered ${reviewed}`);
      expect(staged?.prompt).toContain("Previous exact-head finding");
      expect(staged?.prompt).not.toContain("Older finding");
      expect(indexStage).toHaveBeenCalledWith(expect.objectContaining({ taskId }), expect.objectContaining({
        headSha: head, previousHeadSha: reviewed, commits: [head],
      }));
      expect(indexStart).toHaveBeenCalledOnce();
      expect(indexStart).toHaveBeenCalledWith(expect.objectContaining({ targetSha: head, taskId, runId: indexRunId }),
        expect.any(AbortSignal), expect.any(Function));
      expect(indexCleanup).toHaveBeenCalledWith(indexRunId, expect.any(AbortSignal));
      expect(await indexes.has(project.id, head)).toBe(true);
      expect(start).toHaveBeenCalledWith(expect.objectContaining({ targetSha: head, taskId }), expect.any(AbortSignal), expect.any(Function));
      expect(reportSuccess).toHaveBeenCalledTimes(1);
      expect((await push(reviewed, base)).json()).toMatchObject({ status: "ignored", reason: "stale_merge_request_head" });
      expect(queue.enqueue).toHaveBeenCalledTimes(1);
      expect(prepareMergeRequest).not.toHaveBeenCalled();
      expect(ensurePersistentContainer).not.toHaveBeenCalled();
      expect(executePrompt).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });

  it.each([true, false])("releases an aborted index run only when its claim is still current (%s)", async ownsClaim => {
    const project = { id: 7, pathWithNamespace: "fixture/review" };
    const headSha = "a".repeat(40), previousHeadSha = "b".repeat(40);
    const task = await new InMemoryStore().createTask({
      project, mergeRequest: { iid: 11, sourceBranch: "topic", targetBranch: "main" },
      trigger: "MR_UPDATED_REVIEW", agent: "codex", headSha, payload: {},
    });
    const stopped = new AbortController();
    const cleanup = vi.fn(), abandon = vi.fn(async () => ownsClaim);
    const runId = "review-index-" + "d".repeat(40);
    const dispatcher = new SubstrateReviewIndexDispatcher({ project, gitlabBaseUrl: "https://git.fixture",
      actors: { start: vi.fn(async () => { stopped.abort(); throw stopped.signal.reason; }), cleanup },
      runs: { get: async () => undefined },
      receipts: { stage: async (_claim, value) => ({ ...value, runId }), ownsActiveRun: async () => ownsClaim,
        result: async () => undefined, abandon },
      plan: async () => ({ atespace: "ci", actorTemplate: { atespace: "ci", name: "index" }, templateVersion: "v1", rules: [] }),
    });
    await expect(dispatcher.build(task, "owner", previousHeadSha, [headSha], stopped.signal)).rejects.toThrow();
    expect(abandon).toHaveBeenCalledWith({ taskId: task.id, runOwner: "owner" }, runId);
    if (ownsClaim) expect(cleanup).toHaveBeenCalledWith(runId, expect.any(AbortSignal));
    else expect(cleanup).not.toHaveBeenCalled();
  });

  it("is off by default and configurable", () => {
    expect(loadConfig({}).reviewIncremental).toEqual(DEFAULT_REVIEW_INCREMENTAL_CONFIG);
    expect(DEFAULT_REVIEW_INCREMENTAL_CONFIG.enabled).toBe(false);
    expect(loadConfig({ REVIEW_INCREMENTAL_ENABLED: "true", REVIEW_INCREMENTAL_MAX_CHANGED_RATIO: "0.4", REVIEW_INCREMENTAL_FULL_EVERY: "3", REVIEW_INCREMENTAL_AFFECTED_MAX_FILES: "10" }).reviewIncremental)
      .toEqual({ enabled: true, maxChangedRatio: 0.4, fullEvery: 3, affectedMaxFiles: 10 });
  });

  it("reviews only what changed since the previous review, with the direct callers and the old findings", async () => {
    const { cwd, base, reviewed, head } = repo();
    const decision = await decideIncrementalReview({
      config: enabled,
      task: { trigger: "MR_UPDATED_REVIEW", headSha: head },
      cwd,
      baseSha: base,
      previous: { headSha: reviewed, findings: [{ title: "v5 越界", body: "说明", severity: "high", location: { path: "a.ts", line: 5 } }, { body: "无位置" }], streak: 0 },
      codeImpact: codeImpactSnapshotOf(index, previousIndex),
    });
    expect(decision.kind).toBe("incremental");
    if (decision.kind !== "incremental") return;
    const { scope } = decision;
    expect(scope.files).toEqual([{ path: "a.ts", ranges: [[5, 5]] }]);
    expect(scope.affected).toEqual([{ path: "c.ts", symbol: "c.ts#use", calls: "a.ts#v5" }]);
    expect(scope.previousFindings).toEqual([{ title: "v5 越界", severity: "high", path: "a.ts", line: 5 }]);
    expect(scope.changedLines).toBe(2);
    // The MR: a.ts lines 1–10 replaced (10 + 10), b.ts line 20 (1 + 1).
    expect(scope.totalLines).toBe(22);
    const statement = incrementalReviewStatement(scope);
    expect(statement).toContain(`the previous review covered ${reviewed}`);
    expect(statement).toContain("- a.ts: lines 5");
    expect(statement).toContain("- c.ts (c.ts#use calls a.ts#v5)");
    expect(statement).toContain("- [high] v5 越界 (a.ts:5 at");
  });

  it("builds only missing indexes after Git validation and keeps another builder's published result", async () => {
    const { cwd, git, base, reviewed, head } = repo();
    const store = new CodeIndexStore({ root: path.join(cwd, "indexes") });
    const compress = (value: CodeIndex) => gzipSync(JSON.stringify(value.data));
    const write = async (sha: string, value: CodeIndex) => {
      const file = path.join(cwd, "ready.json.gz");
      writeFileSync(file, compress(value));
      await store.save(1, sha, file);
    };
    await write(reviewed, previousIndex);
    const build = vi.fn(async (shas: readonly string[]) => {
      expect(shas).toEqual([head]);
      // The other builder publishes after our cached-index miss.
      await write(head, index);
      return new Map([[head, compress(previousIndex)]]);
    });
    const provider = codeImpactProvider(store);
    const diff = (from: string) => git("diff", "-U0", "--no-color", "--no-ext-diff", "--find-renames", from, head);
    const range = { config: enabled, task: { trigger: "MR_UPDATED_REVIEW" as const, headSha: head }, cwd,
      baseSha: base, previous: { headSha: reviewed, streak: 0, findings: [] },
      readCodeImpact: () => provider.snapshot(1, head, reviewed, build) };
    expect(await decideIncrementalReview({ ...range, readGitEvidence: async () => ({ ancestor: false }) })).toMatchObject({ kind: "full" });
    expect(build).not.toHaveBeenCalled();
    const result = await decideIncrementalReview({ ...range,
      readGitEvidence: async () => ({ ancestor: true, incremental: diff(reviewed), full: diff(base) }) });
    expect(result).toMatchObject({ kind: "incremental", scope: { affected: [{ path: "c.ts" }] } });
    expect(build).toHaveBeenCalledTimes(1);
    expect((await store.load(1, head))?.data).toEqual(index.data);
    expect((await store.load(1, reviewed))?.data).toEqual(previousIndex.data);

    const corrupt = path.join(cwd, "corrupt.json.gz");
    writeFileSync(corrupt, "not gzip");
    await store.save(1, head, corrupt);
    const rebuilt = await provider.snapshot(1, head, reviewed, async () => new Map([[head, compress(index)]]));
    expect(rebuilt.ok).toBe(true);
    expect(await store.load(1, head)).toBeUndefined();

  });

  it("stops only the index process it started when the receipt stream fails", async () => {
    const failure = new Error("stream cancelled");
    const task = { name: "fixture", atespace: "fixture" };
    const process = { processId: "index-pid", state: "PROCESS_STATE_EXITED" as const, exitCode: 143 };
    const stopProcess = vi.fn<AxGuestClient["stopProcess"]>().mockResolvedValue(process);
    await expect(buildAxReviewCodeIndexes({
      task, workspace: `${AX_WORKSPACE_ROOT}/repositories/fixture`, head: "a".repeat(40), shas: ["b".repeat(40)],
      signal: new AbortController().signal,
      guest: { startProcess: vi.fn<AxGuestClient["startProcess"]>().mockResolvedValue(process),
        followProcess: vi.fn<AxGuestClient["followProcess"]>().mockRejectedValue(failure), stopProcess },
    })).rejects.toBe(failure);
    expect(stopProcess.mock.calls).toEqual([[task, process.processId]]);
  });

  it("uses the claimed AX Actor for exact Git and both missing indexes, and rejects a mismatched range receipt", async () => {
    const { cwd, git, base, reviewed, head } = repo();
    const project = { id: 7, pathWithNamespace: "fixture/review" };
    const mergeRequest = { iid: 11, title: "Scoped review", sourceBranch: "topic", targetBranch: "main" };
    const store = new InMemoryStore();
    const previous = await store.createTask({ project, mergeRequest, generation: 1, trigger: "MR_ASSIGNED_REVIEW",
      agent: "codex", headSha: reviewed, payload: {} });
    await store.updateTask(previous.id, { status: "COMPLETED", completedAt: new Date().toISOString() });
    const task = await store.createTask({ project, mergeRequest, generation: 1, trigger: "MR_UPDATED_REVIEW",
      agent: "codex", headSha: head, payload: {} });
    const actor = { name: `ci-agent-${createHash("sha256").update(task.id).digest("hex").slice(0, 40)}`, atespace: "fixture" };
    const workspace = `${AX_WORKSPACE_ROOT}/repositories/7-mr-11`;
    const runOwner = "fixture-claim";
    await store.updateTask(task.id, { status: "RUNNING", runOwner,
      runClaimUntil: new Date(Date.now() + 60_000).toISOString(), workspacePath: workspace,
      payload: { runnerSandbox: { ...actor, version: 1, backend: "ax", image: "fixture:runner" } },
    });
    const checkpoint = { backend: "ax" as const, revision: 0, offsets: { stdout: 0, stderr: 0 },
      execution: { task: actor, requestHash: "c".repeat(64), executionId: "ws-fixture-prepare", requestPath: "/fixture/request", directory: "/fixture" } };
    await store.checkpointRunnerExecution({ taskId: task.id, runOwner, expectedRevision: -1, checkpoint: { ...checkpoint, phase: "prepared" } });
    await store.checkpointRunnerExecution({ taskId: task.id, runOwner, expectedRevision: 0, checkpoint: { ...checkpoint, revision: 1, phase: "starting" } });
    const claimed = (await store.checkpointRunnerExecution({ taskId: task.id, runOwner, expectedRevision: 1,
      checkpoint: { ...checkpoint, revision: 2, phase: "exited", exitCode: 0 } }))!;
    await store.upsertMergeRequestLifecycle({ projectId: project.id, mergeRequestIid: mergeRequest.iid, generation: 1,
      status: "OPEN", headSha: head, containerId: "", workspacePath: workspace });
    const diff = (from: string) => git("diff", "-U0", "--no-color", "--no-ext-diff", "--find-renames", from, head);
    const receipt = { fromHeadSha: reviewed, toHeadSha: head, baseSha: base, ancestor: true, incremental: diff(reviewed), full: diff(base) };
    const terminal = { processId: "fixture-read", state: "PROCESS_STATE_EXITED" as const, exitCode: 0 };
    const indexTerminal = { ...terminal, processId: "fixture-index" };
    const retainedIndexes = new CodeIndexStore({ root: path.join(cwd, "worker-indexes") });
    const indexes = ([[head, index], [reviewed, previousIndex]] as const).map(([sha, value]) => {
      const compressed = gzipSync(JSON.stringify(value.data));
      return { sha, gzip: compressed.toString("base64") };
    });
    const startProcess = vi.fn<AxGuestClient["startProcess"]>().mockImplementation(async (_actor, request) =>
      request.command.includes("ax-review-index") ? indexTerminal : terminal);
    const followProcess = vi.fn<AxGuestClient["followProcess"]>().mockImplementation(async (_actor, pid, input) => {
      const indexing = pid === indexTerminal.processId;
      const bytes = Buffer.from(JSON.stringify(indexing ? { head, indexes } : receipt));
      const offsets = { stdout: bytes.length, stderr: 0 };
      await input.onOutput?.("stdout", bytes, offsets);
      return { process: indexing ? indexTerminal : terminal, offsets };
    });
    const ax = { guest: { startProcess, followProcess }, db: { $queryRaw: async () => [{ now: new Date() }] } } as unknown as WorkerAxRuntime;
    const config = { ...loadConfig({ GITLAB_FE_PR_TOKEN: "fixture", GITLAB_URL: "https://gitlab.example" }), reviewIncremental: enabled };
    const worker = new Worker(store, config, {} as AgentRunner, undefined, {
      gitlabClient: { createDraftMergeRequest: async () => { throw new Error("Not used"); }, getMergeRequest: async () => ({ iid: mergeRequest.iid, project_id: project.id, sha: head, state: "opened",
        diff_refs: { base_sha: base, head_sha: head, start_sha: base } }) },
      reviewContext: { promptContext: async () => [], codeImpact: codeImpactProvider(retainedIndexes) },
    });
    const decision = (task: Task) => (worker as unknown as {
      incrementalReviewFor(task: Task, owner: string, signal: AbortSignal, runtime: WorkerAxRuntime): Promise<string | undefined>;
    }).incrementalReviewFor(task, runOwner, new AbortController().signal, ax);
    const statement = await decision(claimed);
    expect(statement).toContain(`the previous review covered ${reviewed}`);
    expect(statement).toContain("- a.ts: lines 5");
    expect(statement).not.toContain("- b.ts:");
    expect(startProcess.mock.calls[0]?.[0]).toEqual(actor);
    expect(startProcess.mock.calls[0]?.[1].command.slice(-4)).toEqual([workspace, reviewed, head, base]);
    expect(startProcess.mock.calls[1]?.[0]).toEqual(actor);
    expect(startProcess.mock.calls[1]?.[1].command.slice(-5, -2)).toEqual([workspace, head, JSON.stringify([head, reviewed])]);
    expect(await retainedIndexes.has(project.id, head)).toBe(true);
    expect(await retainedIndexes.has(project.id, reviewed)).toBe(true);
    expect(incrementalReviewMarkerOf((await store.getTask(task.id))?.payload)).toEqual({ fromHeadSha: reviewed });
    receipt.fromHeadSha = base;
    expect(await decision((await store.getTask(task.id))!)).toBeUndefined();
    expect(incrementalReviewMarkerOf((await store.getTask(task.id))?.payload)).toBeUndefined();
    expect((await store.getLogs(task.id)).some(log => log.message.includes("无法验证 AX 工作区范围，全量审查"))).toBe(true);
    receipt.fromHeadSha = reviewed;
    expect(await decision((await store.getTask(task.id))!)).toContain("Incremental re-review");
    const sealed = (await store.checkpointRunnerExecution({ taskId: task.id, runOwner, expectedRevision: 2,
      checkpoint: { ...checkpoint, revision: 3, phase: "prepared",
        execution: { ...checkpoint.execution, executionId: "agent-fixture" } } }))!;
    expect(await decision(sealed)).toBeUndefined();
    expect(incrementalReviewMarkerOf((await store.getTask(task.id))?.payload)).toEqual({ fromHeadSha: reviewed });
  });

  it("reviews it all when off, not an update, without a previous review or index, after a force push, or when too much changed", async () => {
    const { cwd, git, base, reviewed, head } = repo();
    const input = {
      config: enabled,
      task: { trigger: "MR_UPDATED_REVIEW" as const, headSha: head },
      cwd,
      baseSha: base,
      previous: { headSha: reviewed, findings: [], streak: 0 },
      codeImpact: codeImpactSnapshotOf(index, previousIndex),
    };
    const reason = async (patch: Partial<Parameters<typeof decideIncrementalReview>[0]>) => {
      const decision = await decideIncrementalReview({ ...input, ...patch });
      return decision.kind === "full" ? decision.reason : "incremental";
    };
    expect(await reason({ config: DEFAULT_REVIEW_INCREMENTAL_CONFIG })).toBe("增量重审未开启");
    expect(await reason({ task: { trigger: "SLASH_REVIEW", headSha: head } })).toBe("不是新提交触发的重审");
    expect(await reason({ previous: undefined })).toBe("没有上一次完成的审查");
    expect(await reason({ previous: { ...input.previous, streak: 5 } })).toBe("已连续 5 次增量，这次全量");
    const { codeImpact: _codeImpact, ...withoutIndex } = input;
    expect((await decideIncrementalReview(withoutIndex)).kind).toBe("full");
    // Either side's index missing: the users of what changed cannot be found reliably (!254 review).
    expect(await reason({ codeImpact: codeImpactSnapshotOf(index, undefined) })).toBe("上次审查的提交没有代码索引，无法可靠找出受影响的调用方");
    expect(await reason({ codeImpact: codeImpactSnapshotOf(undefined, previousIndex) })).toBe("当前 head 没有代码索引，无法可靠找出受影响的调用方");
    git("checkout", "-q", "--orphan", "other");
    writeFileSync(path.join(cwd, "a.ts"), "x\n");
    git("add", "-A");
    git("commit", "-qm", "unrelated");
    const unrelated = git("rev-parse", "HEAD");
    expect(await reason({ previous: { ...input.previous, headSha: unrelated } })).toMatch(/不是当前 head 的祖先/u);
    expect(await reason({ config: { ...enabled, maxChangedRatio: 0.05 } })).toMatch(/改动占 MR 的 9%，超过 5%/u);
  });

  it("finds the previous completed review on another head and counts the incremental streak", () => {
    const review = (id: string, headSha: string, completedAt: string, incremental = false, status: Task["status"] = "COMPLETED") => ({
      id, trigger: "MR_UPDATED_REVIEW", status, headSha, completedAt, generation: 1,
      payload: incremental ? { [REVIEW_INCREMENTAL_PAYLOAD_KEY]: { fromHeadSha: "x" } } : {},
    }) as unknown as Task;
    const tasks = [
      review("r1", "h1", "2026-11-12T01:00:00Z"),
      review("r2", "h2", "2026-11-12T02:00:00Z", true),
      review("r3", "h3", "2026-11-12T03:00:00Z", true),
      review("r4", "h4", "2026-11-12T04:00:00Z", false, "FAILED"),
      { ...review("v", "h3", "2026-11-12T05:00:00Z"), trigger: "MR_REVIEW_VIEW" } as Task,
    ];
    const found = previousCompletedReview(tasks, { id: "now", headSha: "h5", generation: 1 })!;
    expect(found.review.id).toBe("r3");
    expect(found.streak).toBe(2);
    expect(previousCompletedReview(tasks, { id: "now", headSha: "h3", generation: 1 })!.review.id).toBe("r2");
    expect(previousCompletedReview(tasks, { id: "now", headSha: "h5", generation: 2 })).toBeUndefined();
    expect(incrementalReviewMarkerOf(tasks[1]!.payload)).toEqual({ fromHeadSha: "x" });
    expect(incrementalReviewMarkerOf({})).toBeUndefined();
  });

  it("parses changed ranges, deletions and new files, and finds callers outside the changed files", () => {
    const parsed = parseChangedRanges([
      "--- a/a.ts", "+++ b/a.ts", "@@ -3,2 +3 @@", "@@ -10,0 +10,2 @@",
      "--- /dev/null", "+++ b/new.ts", "@@ -0,0 +1,3 @@",
      "--- a/gone.ts", "+++ /dev/null", "@@ -1,4 +0,0 @@",
    ].join("\n"));
    expect([...parsed.files]).toEqual([
      ["a.ts", { oldPath: "a.ts", newPath: "a.ts", newRanges: [[3, 3], [10, 11]], oldRanges: [[3, 4]] }],
      ["new.ts", { oldPath: null, newPath: "new.ts", newRanges: [[1, 3]], oldRanges: [] }],
      ["gone.ts", { oldPath: "gone.ts", newPath: null, newRanges: [[1, 1]], oldRanges: [[1, 4]] }],
    ]);
    expect(parsed.changedLines).toBe(3 + 2 + 3 + 4);
    const ranges = (entries: Array<[string, Array<[number, number]>]>) => new Map(entries);
    expect(affectedCallers([{ index, ranges: ranges([["a.ts", [[5, 5]]]]) }], new Set(["a.ts"]), 0)).toEqual([]);
    expect(affectedCallers([{ index, ranges: ranges([["a.ts", [[5, 5]]]]) }], new Set(["a.ts", "c.ts"]), 5)).toEqual([]);
  });

  it("reviews it all when a file moved, or a changed file is outside the code index (!254 review)", async () => {
    const { cwd, git, base, reviewed } = repo();
    const input = (head: string) => ({
      config: enabled,
      task: { trigger: "MR_UPDATED_REVIEW" as const, headSha: head },
      cwd,
      baseSha: base,
      previous: { headSha: reviewed, findings: [], streak: 0 },
      codeImpact: codeImpactSnapshotOf(index, previousIndex),
    });
    const commitFiles = (files: Record<string, string | null>) => {
      for (const [file, text] of Object.entries(files)) {
        if (text === null) git("rm", "-q", file);
        else writeFileSync(path.join(cwd, file), text);
      }
      git("add", "-A");
      git("commit", "-qm", "c");
      return git("rev-parse", "HEAD");
    };
    const lots = Array.from({ length: 200 }, (_, n) => `line ${n}`).join("\n") + "\n";
    const pad = commitFiles({ "big.md": lots });
    // A pure move of b.ts plus a one-line change elsewhere.
    git("mv", "b.ts", "moved.ts");
    const moved = commitFiles({ "a.ts": readFileSync(path.join(cwd, "a.ts"), "utf8").replace("v40 = 40", "v40 = 41") });
    const reasonOf = async (head: string, from = reviewed) => {
      const decision = await decideIncrementalReview({ ...input(head), previous: { headSha: from, findings: [], streak: 0 } });
      return decision.kind === "full" ? decision.reason : "incremental";
    };
    expect(await reasonOf(moved, pad)).toBe("有文件被移动或重命名（b.ts → moved.ts）");
    // A tsconfig change: not in the index.
    const config = commitFiles({ "tsconfig.json": "{\"compilerOptions\":{\"paths\":{}}}\n" });
    expect(await reasonOf(config, moved)).toBe("改动的 tsconfig.json 不在代码索引里，找不出它的使用方");
    const data = commitFiles({ "settings.json": '{"retries":3}\n' });
    expect(await reasonOf(data, config)).toBe("改动的 settings.json 不在代码索引里，找不出它的使用方");
    // A Markdown change needs no index.
    const doc = commitFiles({ "big.md": lots.replace("line 5\n", "line five\n") });
    expect(await reasonOf(doc, data)).toBe("incremental");
  });

  it("finds users through type edges, and on each side through its own index: insertions on the head, deletions on the previous head (!254 review)", () => {
    const ranges = (entries: Array<[string, Array<[number, number]>]>) => new Map(entries);
    // A type changed: its users come through `type` edges.
    expect(affectedCallers([{ index: previousIndex, ranges: ranges([["a.ts", [[30, 30]]]]) }], new Set(["a.ts"]), 30))
      .toEqual([{ path: "e.ts", symbol: "e.ts#user", calls: "a.ts#Shape" }]);
    // A function deleted: only the previous head's index still has it, and its caller.
    const deletion = affectedCallers(
      [{ index, ranges: ranges([["a.ts", [[20, 20]]]]) }, { index: previousIndex, ranges: ranges([["a.ts", [[20, 22]]]]) }],
      new Set(["a.ts"]),
      30,
    );
    expect(deletion).toEqual([{ path: "d.ts", symbol: "d.ts#old", calls: "a.ts#gone" }]);
    // A pure insertion inside v5 (no old lines): the head's index finds it.
    expect(affectedCallers([{ index, ranges: ranges([["a.ts", [[5, 5]]]]) }, { index: previousIndex, ranges: ranges([]) }], new Set(["a.ts"]), 30))
      .toEqual([{ path: "c.ts", symbol: "c.ts#use", calls: "a.ts#v5" }]);
  });

  it("reads both heads' indexes from the store, a missing or failing load counting as no index (1.2 M4b)", async () => {
    const storeOf = (indexes: Record<string, CodeIndex | "throws">) => ({
      load: async (_projectId: number, sha: string) => {
        const found = indexes[sha];
        if (found === "throws") throw new Error("broken");
        return found;
      },
    }) as unknown as CodeIndexStore;
    expect(await codeImpactProvider(undefined).snapshot(7, "head", "prev")).toEqual({ ok: false, missing: "head" });
    expect(await codeImpactProvider(storeOf({ prev: previousIndex })).snapshot(7, "head", "prev")).toEqual({ ok: false, missing: "head" });
    expect(await codeImpactProvider(storeOf({ head: index, prev: "throws" })).snapshot(7, "head", "prev")).toEqual({ ok: false, missing: "previous" });
    const both = await codeImpactProvider(storeOf({ head: index, prev: previousIndex })).snapshot(7, "head", "prev");
    expect(both.ok).toBe(true);
    if (!both.ok) return;
    expect(both.snapshot.covers("head", "c.ts")).toBe(true);
    expect(both.snapshot.covers("previous", "c.ts")).toBe(false);
  });
});
