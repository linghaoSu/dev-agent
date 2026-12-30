import { describe, expect, it, vi, type SuiteCollector } from "vitest";

import {
  makeMergeRequestLifecycleKey,
  MERGE_REQUEST_SESSION_SOURCE_TRIGGERS,
  CredentialBindingConflictError,
  CredentialInputError,
  type CreateCredentialInput,
  type CreateTaskInput,
  type ExpiredSession,
  type GitLabUserCredential,
  type MergeRequestLifecycle,
  type TaskStore,
} from "../../apps/server/src/store.ts";
import { publicMrQuestionDedupeSuffix } from "../../apps/server/src/review-question/public-task.ts";
import { modelRequestEvidence, modelRequestReceipt, modelRequestSummary } from "../../apps/server/src/model-request.ts";
import { resolvePromptLanguage } from "../../apps/server/src/prompt-language.ts";
import { mergeProviderResolvedPayload, providerResolvedFromTask } from "../../apps/server/src/provider-config.ts";
import { REDACT_STORED_TEXT_LOG_PAGE } from "../../apps/server/src/prisma-store.ts";
import {
  GITLAB_REVIEW_NOTE_RERUN_REASON,
  TASK_QUEUE_FILTERS,
  compareTaskGroups,
  createTaskRedactor,
  discoversTaskGroup,
  taskGroupKey,
  taskMatchesFilter,
  type TaskGroupCursor,
} from "../../packages/shared/src/index.ts";
import { defineReviewViewHoverStoreContract } from "./review-view-hover-store-contract.ts";
import { defineReviewViewStoreContract } from "./review-view-store-contract.ts";
import { defineWebhookInboxStoreContract } from "./webhook-inbox-store-contract.ts";
import type { AgentSession, IssueContextSnapshot, RunnerExecutionCheckpoint, Task } from "../../packages/shared/src/index.ts";
import { PROFILE_EMBEDDING_TOKEN_PHASE, REVIEW_VIEW_COMPARE_TOKEN_PHASE, tokenUsagePhaseLog } from "../../packages/shared/src/index.ts";

export interface TaskStoreTestHandle {
  store: TaskStore;
  cleanup?: () => Promise<void>;
  /**
   * Forces the given audit rows to share one `createdAt`. Neither store lets a
   * caller choose it — the in-memory one stamps `new Date()` and Prisma uses
   * `@default(now())` — so without this the same-millisecond tiebreak case
   * would only fire by luck. Each entry point implements it against its own
   * backing storage.
   */
  pinAuditCreatedAt?: (ids: readonly string[], iso: string) => Promise<void>;
}

export interface TaskStoreContractOptions {
  name: string;
  createStore: () => Promise<TaskStoreTestHandle> | TaskStoreTestHandle;
  describeFn?: typeof describe | typeof describe.skip;
  /**
   * Timeout for the two cases that write a full redaction page of log rows
   * (REDACT_STORED_TEXT_LOG_PAGE, one row at a time). Unset keeps the suite's
   * default; a store backed by a remote database passes a longer one.
   */
  pagedLogTimeoutMs?: number;
}

export interface LatestHeadTaskStore extends TaskStore {
  reserveMergeRequestReviewTask(input: CreateTaskInput): Promise<{
    task?: Pick<Task, "id" | "headSha" | "status">;
    enqueueTaskId?: string;
    status: "enqueue" | "pending_latest_head" | "ignored";
    reason?: "head_sha_already_active" | "head_sha_already_reviewed" | "merge_request_closed" | "stale_lifecycle_generation";
    preemptedTaskId?: string;
  }>;
  finalizeMergeRequestReviewTask(input: {
    runOwner?: string;
    taskId: string;
    status: "COMPLETED" | "FAILED" | "BLOCKED_AUTH";
    completedAt: string;
    errorMessage?: string;
  }): Promise<{
    task: Pick<Task, "id" | "status">;
    shouldReport: boolean;
    followUpTaskId?: string;
  }>;
}

interface SessionLookupTaskStore extends TaskStore {
  resolveLatestOpenMergeRequestSession(
    projectId: number,
    mergeRequestIid: number,
    now: string,
  ): Promise<{ task: Task; session: AgentSession } | undefined>;
  closeExpiredOpenSessions(now: string): Promise<ExpiredSession[]>;
  closeOpenSessions(now?: string): Promise<string[]>;
}

const processClaimAt = new Date(100_000).toISOString();
const processClaimUntil = new Date(160_000).toISOString();
const expiredProcessClaimUntil = new Date(90_000).toISOString();

export function defineTaskStoreContract({
  name,
  createStore,
  describeFn = describe,
  pagedLogTimeoutMs,
}: TaskStoreContractOptions): SuiteCollector {
  return describeFn(`TaskStore contract (${name})`, () => {
    it("selects only public first-claim times from the same project, trigger and Agent", async () => {
      await withStore(createStore, async store => {
        const base = createReviewInput({ agent: "addon-agy" });
        const kept = await store.createTask(base);
        const startedAt = new Date(Date.now() + 60_000).toISOString();
        await store.updateTask(kept.id, { startedAt, status: "COMPLETED" });
        const rows = [
          { ...base, project: { id: 456, pathWithNamespace: "other/private" } },
          { ...base, agent: "addon-other" },
          { ...base, trigger: "SLASH_REVIEW" },
          base,
        ] as const;
        for (const [index, input] of rows.entries()) {
          const row = await store.createTask({ ...input, rerunReason: "sample-" + index });
          await store.updateTask(row.id, { startedAt, status: index === 3 ? "CANCELLED" : "COMPLETED" });
        }
        const query = { projectId: kept.project.id, trigger: kept.trigger, agent: kept.agent,
          since: kept.createdAt, before: new Date(Date.now() + 120_000).toISOString(), limit: 10 };
        expect(await store.listProjectQueueHistory(query)).toEqual([{ createdAt: kept.createdAt, startedAt }]);
        expect(await store.listProjectQueueHistory({ ...query, before: startedAt })).toEqual([]);
      });
    });

    it("refuses session creation and reopen under an AX retirement owner even after lease expiry", async () => {
      await withStore(createStore, async (store) => {
        const task = await store.createTask(createReviewInput());
        const expiry = new Date(Date.now() + 60_000).toISOString();
        await store.createSession(task.id, "codex", "original-token", expiry);
        await store.closeSession(task.id);
        await store.updateTask(task.id, { runOwner: "ax-retirement-owner", runClaimUntil: new Date(0).toISOString() });
        await expect(store.createSession(task.id, "codex", "replacement-token", expiry)).rejects.toThrow("沙箱正在回收");
        expect(await store.getSession(task.id)).toMatchObject({ status: "CLOSED", attachTokenHash: "original-token" });
        await store.updateTask(task.id, { runOwner: "docker-owner" });
        expect(await store.createSession(task.id, "codex", "docker-token", expiry)).toMatchObject({ status: "OPEN", attachTokenHash: "docker-token" });
      });
    });

    it("serializes a Docker task terminal against a slash opening on the same workspace", async () => {
      await withStore(createStore, async store => {
        const headSha = "a".repeat(40);
        const review = await store.createTask(createReviewInput({ headSha }));
        await store.updateTask(review.id, { status: "COMPLETED", startedAt: new Date().toISOString() });
        const command = await store.createTask(createReviewInput({ headSha, trigger: "SESSION_OPEN" }));
        const expiry = new Date(Date.now() + 60_000).toISOString();
        const owner = { gitlabUserId: 7, gitlabUsername: "fixture" };
        const workspacePath = review.workspacePath;
        const dockerSource = { headSha, generation: 1, containerId: review.containerId! };
        const open = () => store.createSession(review.id, "codex", undefined, expiry, { owner, workspacePath, dockerSource });
        const attempts = await Promise.allSettled([open(), store.createSession(command.id, "codex", undefined, expiry, { workspacePath })]);
        expect(attempts.filter(result => result.status === "fulfilled")).toHaveLength(1);
        expect(attempts.find(result => result.status === "rejected")).toMatchObject({ reason: { reason: "session_busy" } });
        await store.closeSession(command.id);
        const first = await open();
        expect((await open()).id).toBe(first.id);
        await store.closeSession(review.id, first.id, owner.gitlabUserId);
        const reopened = await open();
        expect(reopened.id).not.toBe(first.id);
        expect(await store.closeSession(review.id, first.id, owner.gitlabUserId)).toBeUndefined();
        await expect(store.createSession(review.id, "codex", undefined, expiry, {
          owner, workspacePath: "/tmp/synthetic/another", dockerSource,
        })).rejects.toMatchObject({ reason: "task_changed" });
        expect(await store.getSession(review.id)).toMatchObject({ id: reopened.id, status: "OPEN" });
      });
    });

    it("finds the MR's most recently started review, fix or plan task for /session open (phase 2 2.10-4)", async () => {
      // Pins the derived set to today's review triggers plus the MR context-reuse triggers (isMergeRequestContextReuseTask).
      expect([...MERGE_REQUEST_SESSION_SOURCE_TRIGGERS].sort()).toEqual([
        "CI_COMMITS", "CI_REBASE", "MR_ASSIGNED_REVIEW", "MR_AUTO_FIX", "MR_FIX_PLAN", "MR_FIX_PLAN_APPROVED_IMPLEMENTATION", "MR_FIX_PLAN_REVISED",
        "MR_REVIEW_FOLLOWUP", "MR_UPDATED_REVIEW", "SLASH_BATCH", "SLASH_FIX", "SLASH_REVIEW",
      ]);
      await withStore(createStore, async (store) => {
        expect(await store.getLatestStartedMergeRequestTask(123, 45)).toBeUndefined();
        const startedAt = async (input: CreateTaskInput, at: number | undefined) => {
          const task = await store.createTask(input);
          return at === undefined ? task : store.updateTask(task.id, { status: "RUNNING", startedAt: new Date(at).toISOString() });
        };
        await startedAt(createReviewInput({ headSha: "sha-review", dedupeSuffix: "review" }), 1_000);
        const fix = await startedAt(createReviewInput({ trigger: "SLASH_FIX", headSha: "sha-fix", dedupeSuffix: "fix" }), 3_000);
        // Started later but not a container task, never started, or on another MR: all skipped.
        await startedAt(createReviewInput({ trigger: "MR_REVIEW_VIEW", headSha: "sha-view", dedupeSuffix: "view" }), 5_000);
        await startedAt(createReviewInput({ trigger: "SESSION_OPEN", headSha: "sha-session", dedupeSuffix: "session" }), 6_000);
        await startedAt(createReviewInput({ trigger: "SLASH_REVIEW", headSha: "sha-queued", dedupeSuffix: "queued" }), undefined);
        await startedAt(createReviewInput({ headSha: "sha-other", dedupeSuffix: "other", mergeRequest: { iid: 99, sourceBranch: "other", targetBranch: "main" } }), 9_000);

        expect((await store.getLatestStartedMergeRequestTask(123, 45))?.id).toBe(fix.id);
      });
    });

    it.each(["docker", "substrate"])("joins active %s review requests only on compatible revisions", async backend => {
      await withStore(createStore, async store => {
        const note = (id: number, head: string) => createReviewInput({
          trigger: "SLASH_REVIEW", command: { kind: "review", scope: "diff" }, generation: 1,
          payload: { object_kind: "note", user: { id, username: "fixture" }, object_attributes: { id, note: "/review" },
            merge_request: { last_commit: { id: head } } },
          triggerActor: { gitlabUserId: id, username: "fixture" },
          rerunReason: GITLAB_REVIEW_NOTE_RERUN_REASON, headSha: backend === "docker" ? undefined : head,
        });
        const a = "a".repeat(40), b = "b".repeat(40);
        const [first, second] = await Promise.all([store.tryCreateTask(note(1, a)), store.tryCreateTask(note(2, b))]);
        expect(first.created && second.created).toBe(true);
        expect(first.task.id).not.toBe(second.task.id);
        await store.updateTask(first.task.id, { headSha: a, status: "RUNNING" });
        expect(await store.tryCreateTask(note(3, a))).toMatchObject({ created: false,
          task: { id: first.task.id, status: "RUNNING", triggerActor: { gitlabUserId: 1 } } });
        expect(await store.tryCreateTask(note(4, b))).toMatchObject({ created: false,
          task: { id: second.task.id, status: "PENDING", triggerActor: { gitlabUserId: 2 } } });
        expect((await store.tryCreateTask(note(3, b))).task.id).toBe(first.task.id);
        expect(await store.tryCreateTask({ ...note(3, a), project: { id: 234, pathWithNamespace: "other/project" } }))
          .toMatchObject({ created: true });
        expect(await store.listTasks()).toHaveLength(3);
      });
    });

    it("deduplicates direct and joined GitLab review notes through log compaction", async () => {
      await withStore(createStore, async store => {
        const note = (id: number, patch: Partial<CreateTaskInput> = {}) => createReviewInput({
          trigger: "SLASH_REVIEW", command: { kind: "review", scope: "diff" },
          payload: { object_kind: "note", user: { id: 17, username: "fixture-reviewer" }, object_attributes: { id, note: "/review" } },
          rerunReason: GITLAB_REVIEW_NOTE_RERUN_REASON, headSha: undefined, ...patch,
        });
        const prior = await store.createTask(note(70, { rerunReason: undefined }));
        await store.updateTask(prior.id, { status: "COMPLETED", completedAt: new Date().toISOString() });
        expect(await store.tryCreateTask(note(70, { agent: "claude" }))).toMatchObject({ created: false, task: { id: prior.id } });

        const [first, duplicate] = await Promise.all([store.tryCreateTask(note(71)), store.tryCreateTask(note(71))]);
        expect([first, duplicate].filter(result => result.created)).toHaveLength(1);
        expect(duplicate.task.id).toBe(first.task.id);
        const joined = await Promise.all([store.tryCreateTask(note(72)), store.tryCreateTask(note(72))]);
        for (const reservation of joined) expect(reservation).toMatchObject({ created: false, task: { id: first.task.id } });
        expect((await store.getLogs(first.task.id)).filter(log => log.stream === "gitlab")).toHaveLength(1);
        await store.updateTask(first.task.id, { status: "COMPLETED", completedAt: new Date().toISOString() });
        await store.addLog(first.task.id, "stdout", "Completed review");
        const epoch = new Date(0).toISOString();
        await store.applyRetention({ terminalTaskCompletedBefore: epoch, closedLifecycleClosedBefore: epoch,
          closedSessionExpiredBefore: epoch, promptTextCreatedBefore: epoch, maxLogsPerTask: 1 });
        expect(await store.tryCreateTask(note(71))).toMatchObject({ created: false, task: { id: first.task.id } });
        expect(await store.tryCreateTask(note(72, { generation: 2 }))).toMatchObject({ created: false, task: { id: first.task.id } });
        expect(await store.tryCreateTask(note(73))).toMatchObject({ created: true, task: { status: "PENDING" } });
      });
    });

    it.each(["COMPLETED", "FAILED"] as const)("replays a reported AX note and claims a %s replacement after 429", async status => {
      await withStore(createStore, async (store) => {
        const input = (noteId: number): CreateTaskInput => createReviewInput({
          trigger: "SESSION_ASK",
          command: { kind: "ask", message: "Which finding applies?" },
          triggerActor: { gitlabUserId: 17, username: "fixture-reviewer", email: "fixture-reviewer@example.invalid" },
          dedupeSuffix: publicMrQuestionDedupeSuffix(noteId),
          headSha: "a".repeat(40),
          generation: 1,
          containerId: undefined,
          workspacePath: undefined,
          payload: { runnerRoute: "ax", axPublicMrQuestion: { reviewTaskId: "source", credentialId: "oauth", gitlabUserId: 17, noteId } },
        });
        const firstReservations = await Promise.all([store.tryCreateTask(input(101)), store.tryCreateTask(input(101))]);
        const created = firstReservations.filter(reservation => reservation.created);
        expect(created).toHaveLength(1);
        const firstId = created[0]!.task.id;
        expect(firstReservations.map(reservation => reservation.task.id)).toEqual([firstId, firstId]);
        await store.updateTask(firstId, { status: "COMPLETED", reportStatus: "REPORTED", statusNoteId: "77" });

        const replay = await store.tryCreateTask(input(101));
        expect(replay).toMatchObject({ created: false, task: { id: firstId, reportStatus: "REPORTED", statusNoteId: "77" } });
        const different = await store.tryCreateTask(input(102));
        expect(different.created).toBe(true);
        expect(different.task.id).not.toBe(firstId);

        const reportClaim = { reportAttempts: 1, nextReportAt: new Date(Date.now() + 60_000).toISOString() };
        await store.updateTask(different.task.id, {
          status, reportStatus: "SENDING", statusNoteState: "RETRYABLE", ...reportClaim,
        });
        await expect(store.claimStatusNoteCreation(different.task.id, { ...reportClaim, reportAttempts: 0 })).resolves.toBeUndefined();
        const noteClaims = await Promise.all([
          store.claimStatusNoteCreation(different.task.id, reportClaim),
          store.claimStatusNoteCreation(different.task.id, reportClaim),
        ]);
        expect(noteClaims.filter(Boolean)).toEqual([expect.objectContaining({ statusNoteState: "CREATING" })]);
      });
    });

    it("lists every PENDING or RUNNING task, whatever its claim, and nothing finished (2.9 orphaned AX warning)", async () => {
      await withStore(createStore, async (store) => {
        const mr = (iid: number) => ({ mergeRequest: { iid, title: "t", sourceBranch: `b${iid}`, targetBranch: "main" } });
        const pending = await store.createTask(createReviewInput(mr(201)));
        const claimed = await store.createTask(createReviewInput(mr(202)));
        await store.updateTask(claimed.id, { status: "RUNNING", runOwner: "live", runClaimUntil: new Date(Date.now() + 3_600_000).toISOString() });
        const done = await store.createTask(createReviewInput(mr(203)));
        await store.updateTask(done.id, { status: "FAILED", completedAt: new Date().toISOString() });
        // Created in the same millisecond possibly: the order between them is not pinned, only that both and nothing else come back.
        expect((await store.listUnfinishedTasks()).map((task) => task.id).sort()).toEqual([pending.id, claimed.id].sort());
      });
    });

    it("reports whether an MR has ever had an automatic review task, in any status", async () => {
      await withStore(createStore, async (store) => {
        expect(await store.hasAutomaticMergeRequestReviewTask(123, 45)).toBe(false);
        await store.createTask(createReviewInput({ trigger: "SLASH_REVIEW" }));
        await store.createTask(createReviewInput({ trigger: "MR_ASSIGNED_REVIEW", mergeRequest: { iid: 99, sourceBranch: "other", targetBranch: "main" } }));
        expect(await store.hasAutomaticMergeRequestReviewTask(123, 45)).toBe(false);
        const failed = await store.createTask(createReviewInput({ trigger: "MR_UPDATED_REVIEW" }));
        await store.updateTask(failed.id, { status: "FAILED", completedAt: new Date(0).toISOString() });
        expect(await store.hasAutomaticMergeRequestReviewTask(123, 45)).toBe(true);
        expect(await store.hasAutomaticMergeRequestReviewTask(124, 45)).toBe(false);
      });
    });

    it("pages one task's logs by an opaque sequence cursor without duplicates or other tasks' rows", async () => {
      await withStore(createStore, async (store) => {
        const task = await store.createTask(createReviewInput());
        const other = await store.createTask(createReviewInput({ mergeRequest: { iid: 99, sourceBranch: "other", targetBranch: "main" } }));
        await store.addLog(task.id, "stdout", "one");
        await store.addLog(other.id, "stdout", "other task");
        await store.addLog(task.id, "stderr", "two");
        await store.addLog(task.id, "system", "three");
        const first = await store.getLogPage(task.id, { limit: 2 });
        expect(first.logs.map((log) => log.message)).toEqual(["one", "two"]);
        expect(first.hasMore).toBe(true);
        expect(first.cursor).toBe(first.logs[1]!.sequence);
        expect(BigInt(first.logs[0]!.sequence) < BigInt(first.logs[1]!.sequence)).toBe(true);
        const second = await store.getLogPage(task.id, { after: first.cursor, limit: 2 });
        expect(second.logs.map((log) => log.message)).toEqual(["three"]);
        expect(second.hasMore).toBe(false);
        expect(await store.getLogPage(task.id, { after: second.cursor })).toEqual({ logs: [], cursor: second.cursor, hasMore: false });
        expect((await store.getLogs(task.id)).map((log) => log.message)).toEqual(["one", "two", "three"]);
        await expect(store.getLogPage(task.id, { limit: 201 })).rejects.toThrow("limit must");
      });
    });

    it("commits execution identity and consumed logs under a live worker lease and revision", async () => {
      await withStore(createStore, async (store) => {
        const task = await store.createTask(createReviewInput({ payload: { runnerExecution: { phase: "exited", exitCode: 0 } } }));
        expect(task.runnerExecution).toBeUndefined();
        const now = new Date();
        await store.claimProcessTask({ taskId: task.id, runOwner: "worker-a", now: now.toISOString(),
          claimUntil: new Date(now.getTime() + 60_000).toISOString(), workerPhase: "EXECUTING" });
        const prepared: RunnerExecutionCheckpoint = { backend: "ax", revision: 0, phase: "prepared", offsets: { stdout: 0, stderr: 0 },
          execution: { task: { atespace: "ci-agent", name: "task-1" }, executionId: "attempt-1", requestHash: "a".repeat(64),
            requestPath: "/workspace/input/request.json", directory: "/workspace/execution" },
        };
        const save = (checkpoint: RunnerExecutionCheckpoint, logs?: Array<{ stream: "stdout"; message: string }>, runOwner = "worker-a") =>
          store.checkpointRunnerExecution({ taskId: task.id, runOwner, expectedRevision: checkpoint.revision - 1, checkpoint, logs });
        expect((await save(prepared))?.runnerExecution).toEqual(prepared);
        const starting: RunnerExecutionCheckpoint = { ...prepared, revision: 1, phase: "starting" };
        await save(starting);
        const running: RunnerExecutionCheckpoint = { ...starting, revision: 2, phase: "running", processId: "process-1", offsets: { stdout: 6, stderr: 0 } };
        expect(await save(running, [{ stream: "stdout", message: "日志" }], "worker-b")).toBeUndefined();
        expect(await store.getLogs(task.id)).toHaveLength(0);
        await save(running, [{ stream: "stdout", message: "日志" }]);
        expect(await save(running, [{ stream: "stdout", message: "duplicate" }])).toBeUndefined();
        expect((await store.getLogs(task.id)).map((log) => log.message)).toEqual(["日志"]);
        expect((await store.getTask(task.id))?.runnerExecution).toEqual(running);
        await expect(save({ ...running, revision: 3, offsets: { stdout: 0, stderr: 0 } }, [{ stream: "stdout", message: "bad" }])).rejects.toThrow("replay");
        await expect(save({ ...running, revision: 3, phase: "prepared", processId: undefined, offsets: { stdout: 0, stderr: 0 } })).rejects.toThrow("replay");
        await expect(save({ ...running, revision: 3, processId: "replacement" })).rejects.toThrow("replay");
        expect((await store.getTask(task.id))?.runnerExecution).toEqual(running);
        expect(await store.getLogs(task.id)).toHaveLength(1);
        await store.updateTask(task.id, { runClaimUntil: new Date(now.getTime() - 1).toISOString() });
        expect(await save({ ...running, revision: 3 })).toBeUndefined();
        await store.updateTask(task.id, { runClaimUntil: new Date(now.getTime() + 60_000).toISOString(), status: "CANCELLED" });
        expect(await save({ ...running, revision: 3 })).toBeUndefined();
        await store.updateTask(task.id, { runOwner: "cleanup-owner" });
        const cleanup = { taskId: task.id, runOwner: "cleanup-owner", cleanupStatus: "CANCELLED" as const, expectedRevision: 2 };
        await expect(store.checkpointRunnerExecution({ ...cleanup, checkpoint: { ...prepared, revision: 3, execution: { ...prepared.execution, executionId: "replacement" } } })).rejects.toThrow("cannot prepare");
        const exited = { ...running, revision: 3, phase: "exited" as const, exitCode: 143 };
        expect(await store.checkpointRunnerExecution({ ...cleanup, checkpoint: exited,
          logs: [{ stream: "system", message: "remote exit confirmed" }] })).toMatchObject({ status: "CANCELLED", runnerExecution: exited });
        expect(await store.checkpointRunnerExecution({ ...cleanup, expectedRevision: 3, runOwner: "worker-a", checkpoint: { ...exited, revision: 4 } })).toBeUndefined();
        await store.updateTask(task.id, { runClaimUntil: new Date(0).toISOString() });
        expect(await store.checkpointRunnerExecution({ ...cleanup, expectedRevision: 3, checkpoint: { ...exited, revision: 4 } })).toBeUndefined();
      });
    });

    it("commits prepared AX workspace metadata only after confirmed success under a live lease", async () => {
      await withStore(createStore, async (store) => {
        const headSha = "a".repeat(40);
        const task = await store.createTask(createReviewInput({ headSha }));
        await store.claimProcessTask({ taskId: task.id, runOwner: "owner", now: new Date().toISOString(),
          claimUntil: new Date(Date.now() + 60_000).toISOString(), workerPhase: "PREPARING" });
        const checkpoint: RunnerExecutionCheckpoint = { backend: "ax", revision: 0, phase: "prepared", offsets: { stdout: 0, stderr: 0 },
          execution: { task: { atespace: "ci-agent", name: "task" }, executionId: "prepare", requestHash: "b".repeat(64),
            requestPath: "/workspace/request.json", directory: "/workspace/result" } };
        const save = (next: RunnerExecutionCheckpoint, preparedWorkspace?: { headSha: string; workspacePath: string }) =>
          store.checkpointRunnerExecution({ taskId: task.id, runOwner: "owner", expectedRevision: next.revision - 1, checkpoint: next, preparedWorkspace });
        await save(checkpoint);
        const workspace = { headSha, workspacePath: "/workspace/.ci-agent-runtime/repositories/1-mr-1" };
        await expect(save({ ...checkpoint, revision: 1, phase: "starting" }, workspace)).rejects.toThrow("metadata");
        await save({ ...checkpoint, revision: 1, phase: "starting" });
        const exited = { ...checkpoint, revision: 2, phase: "exited" as const, exitCode: 0 };
        await save(exited);
        await expect(save({ ...exited, revision: 3 }, { ...workspace, workspacePath: "/tmp/outside" })).rejects.toThrow("metadata");
        expect((await store.getTask(task.id))?.workspacePath).toBe(task.workspacePath);
        expect(await save({ ...exited, revision: 3 }, workspace)).toMatchObject(workspace);
        await store.updateTask(task.id, { runClaimUntil: new Date(Date.now() - 1).toISOString() });
        expect(await save({ ...exited, revision: 4 }, { ...workspace, workspacePath: "/workspace/.ci-agent-runtime/repositories/replaced" })).toBeUndefined();
        expect(await store.getTask(task.id)).toMatchObject(workspace);
      });
    });
    defineReviewViewStoreContract((run) => withStore(createStore, run));
    defineReviewViewHoverStoreContract((run) => withStore(createStore, run));
    defineWebhookInboxStoreContract((run) => withStore(createStore, run));

    it("round-trips an audit event credentialId through the store contract", async () => {
      await withStore(createStore, async (store) => {
        await store.createAuditEvent({
          action: "credential_bind",
          source: "console",
          result: "success",
          projectId: 0,
          credentialId: "cred-1",
        });
        await store.createAuditEvent({
          action: "rerun",
          source: "console",
          result: "success",
          projectId: 7,
        });

        const events = await store.listAuditEvents({});
        expect(events.find((event) => event.action === "credential_bind")?.credentialId).toBe("cred-1");
        expect(events.find((event) => event.action === "rerun")?.credentialId).toBeUndefined();
      });
    });

    it("lists integrated projects without the profile's own system tasks (project profile §2.7.1)", async () => {
      await withStore(createStore, async (store) => {
        const { mergeRequest: _mr, ...bare } = createReviewInput();
        await store.createTask(createReviewInput({ project: { id: 21, pathWithNamespace: "acme/fe" } }));
        await store.createTask({ ...bare, trigger: "PROFILE_HARVEST", project: { id: 22, pathWithNamespace: "acme/harvest-only" } });
        await store.createTask({ ...bare, trigger: "PROFILE_DEPENDENCY_SCAN", project: { id: 23, pathWithNamespace: "acme/scan-only" } });
        await store.createTask({ ...bare, trigger: "PROFILE_DEPENDENCY_SCAN", project: { id: 21, pathWithNamespace: "acme/fe" } });
        await store.createTask(createReviewInput({ trigger: "SLASH_REVIEW", project: { id: 5, pathWithNamespace: "acme/be" }, rerunReason: "second" }));
        expect(await store.listIntegratedProjectIds()).toEqual([5, 21]);
      });
    });

    it("groups a dependency-scan batch under the task that started it (project profile §2.7.7)", async () => {
      await withStore(createStore, async (store) => {
        const { mergeRequest: _mr, ...bare } = createReviewInput();
        const scan = (projectId: number, payload: Record<string, unknown>) => store.createTask({
          ...bare,
          trigger: "PROFILE_DEPENDENCY_SCAN",
          project: { id: projectId, pathWithNamespace: `acme/p${projectId}` },
          payload: { profileDependencyScan: payload },
        });
        const sweep = await scan(1, { kind: "manifest-sweep" });
        const first = await scan(2, { kind: "symbols", batchTaskId: sweep.id });
        const second = await scan(3, { kind: "symbols", batchTaskId: sweep.id });
        const ids = (await store.listTaskGroupTasks(`scan:${sweep.id}`)).map((task) => task.id).sort();
        expect(ids).toEqual([sweep.id, first.id, second.id].sort());
        const page = await store.listTaskGroupPage({ limit: 10 });
        expect(page.groups.find((group) => group.key === `scan:${sweep.id}`)).toMatchObject({ kind: "scan", taskCount: 3 });
      });
    });

    it("prunes dependency rows outside the scan scope, keeping change sets (project profile §2.7.3)", async () => {
      await withStore(createStore, async (store) => {
        const at = "2026-11-19T03:00:00.000Z";
        const scan = (projectId: number) => ({
          projectId, pathWithNamespace: `acme/p${projectId}`, scopeGroup: "acme", visibility: "internal" as const, repositoryAccess: "enabled" as const,
          forkedFromId: null, defaultBranch: "main", manifestStatus: "ok" as const, manifestSha: "s", manifestScannedAt: at, rawDeps: [],
          resolvedCatalogVersion: null, symbolStatus: null, symbolSha: null, symbolScannedAt: null, lastError: null,
        });
        const pkg = (projectId: number, packageName: string) => ({
          projectId, ecosystem: "npm" as const, packageName, manifestPath: "package.json", private: false, primary: true,
          role: "source" as const, sourceProjectId: null, version: null, scannedSha: "s", scannedAt: at,
        });
        const dep = (consumerProjectId: number, providerProjectId: number, packageName: string) => ({
          consumerProjectId, providerProjectId, ecosystem: "npm" as const, packageName, versionSpec: "1", manifestPath: "package.json",
          depKind: "dependencies" as const, scannedSha: "s", scannedAt: at,
        });
        // 1 integrated, 2 its upstream, 3 out of scope; 2 and 3 each also depend on something.
        await store.replaceProjectManifest(1, { scan: scan(1), packages: [pkg(1, "one")], dependencies: [dep(1, 2, "two"), dep(1, 3, "three")], apiRoots: [] });
        await store.replaceProjectManifest(2, { scan: scan(2), packages: [pkg(2, "two")], dependencies: [dep(2, 1, "one")], apiRoots: [] });
        await store.replaceProjectManifest(3, { scan: scan(3), packages: [pkg(3, "three")], dependencies: [dep(3, 2, "two")], apiRoots: [] });
        for (const consumer of [1, 3]) {
          await store.replaceDependencySymbolUsage(consumer, [{
            consumerProjectId: consumer, language: "ts", packageName: "two", entry: ".", exportName: "x", schemaRef: null, precision: "symbol",
            count: 1, samples: [], scannedSha: "s", scannedAt: at,
          }], { symbolStatus: "ok", symbolSha: "s", symbolScannedAt: at });
        }
        const changeSet = await store.saveExportChangeSet({ projectId: 3, mergeRequestIid: 1, baseSha: "b", headSha: "h", status: "ready", items: [], impact: {} });

        expect(await store.pruneDependencyScope({ projectIds: [1, 2], consumerProjectIds: [1] })).toBe(1);
        expect((await store.listDependencyScanProjects()).map((row) => row.projectId)).toEqual([1, 2]);
        expect((await store.listProjectPackages()).map((row) => row.projectId)).toEqual([1, 2]);
        const edges = [...await store.listProjectDependencies({ consumerProjectId: 1 }), ...await store.listProjectDependencies({ consumerProjectId: 2 }), ...await store.listProjectDependencies({ consumerProjectId: 3 })];
        expect(edges.map((row) => [row.consumerProjectId, row.providerProjectId])).toEqual([[1, 2]]);
        expect([...await store.listDependencySymbolUsage({ consumerProjectId: 1 }), ...await store.listDependencySymbolUsage({ consumerProjectId: 3 })].map((row) => row.consumerProjectId)).toEqual([1]);
        expect(await store.getExportChangeSet({ id: changeSet.id })).toBeDefined();
      });
    });

    describe("audit event filtering (#82 P4-1)", () => {
      const seed = async (store: TaskStore) => {
        const ids: string[] = [];
        for (const input of [
          { action: "credential_used" as const, credentialId: "cred-a" },
          { action: "credential_denied" as const, credentialId: "cred-a" },
          { action: "credential_bind" as const, credentialId: "cred-a" },
          { action: "credential_used" as const, credentialId: "cred-b" },
          { action: "rerun" as const },
        ]) {
          const event = await store.createAuditEvent({
            source: "console",
            result: "success",
            projectId: 0,
            ...input,
          });
          ids.push(event.id);
        }
        return ids;
      };

      it("filters by credentialId without leaking another credential's rows", async () => {
        await withAuditStore(createStore, async (store) => {
          await seed(store);
          const events = await store.listAuditEvents({ credentialId: "cred-a" });
          expect(events).toHaveLength(3);
          expect(new Set(events.map((event) => event.credentialId))).toEqual(new Set(["cred-a"]));
        });
      });

      it("filters by actions, and treats an empty actions array as no filter", async () => {
        await withAuditStore(createStore, async (store) => {
          await seed(store);
          const denied = await store.listAuditEvents({ credentialId: "cred-a", actions: ["credential_denied"] });
          expect(denied.map((event) => event.action)).toEqual(["credential_denied"]);

          const two = await store.listAuditEvents({
            credentialId: "cred-a",
            actions: ["credential_denied", "credential_used"],
          });
          expect(new Set(two.map((event) => event.action))).toEqual(
            new Set(["credential_denied", "credential_used"]),
          );

          const unfiltered = await store.listAuditEvents({ credentialId: "cred-a", actions: [] });
          expect(unfiltered).toHaveLength(3);
        });
      });

      it("combines a time window with credentialId", async () => {
        await withAuditStore(createStore, async (store, pinCreatedAt) => {
          const ids = await seed(store);
          await pinCreatedAt(ids.slice(0, 1), "2020-01-01T00:00:00.000Z");
          const recent = await store.listAuditEvents({
            credentialId: "cred-a",
            from: "2021-01-01T00:00:00.000Z",
          });
          expect(recent.map((event) => event.id)).not.toContain(ids[0]);

          const old = await store.listAuditEvents({
            credentialId: "cred-a",
            to: "2021-01-01T00:00:00.000Z",
          });
          expect(old.map((event) => event.id)).toEqual([ids[0]]);
        });
      });

      /**
       * The point of the id tiebreak: with every row on the same millisecond a
       * `createdAt`-only ordering gives no stable page boundary, and a scroll
       * both repeats and drops rows.
       */
      it("pages descending by [createdAt, id] without dropping or repeating same-millisecond rows", async () => {
        await withAuditStore(createStore, async (store, pinCreatedAt) => {
          const ids = await seed(store);
          const credentialIds = ids.slice(0, 3);
          await pinCreatedAt(credentialIds, "2025-03-03T03:03:03.000Z");

          const seen: string[] = [];
          let before: { createdAt: string; id: string } | undefined;
          for (let page = 0; page < 5; page += 1) {
            const rows = await store.listAuditEvents({
              credentialId: "cred-a",
              order: "desc",
              limit: 2,
              ...(before ? { before } : {}),
            });
            seen.push(...rows.map((event) => event.id));
            const last = rows.at(-1);
            if (rows.length < 2 || !last) break;
            before = { createdAt: last.createdAt, id: last.id };
          }

          expect(new Set(seen)).toEqual(new Set(credentialIds));
          expect(seen).toHaveLength(credentialIds.length);
        });
      });

      it("keeps the default ascending order for existing taskId callers", async () => {
        await withAuditStore(createStore, async (store, pinCreatedAt) => {
          const first = await store.createAuditEvent({
            action: "rerun", source: "console", result: "success", projectId: 7, taskId: "t-1",
          });
          const second = await store.createAuditEvent({
            action: "cancel", source: "console", result: "success", projectId: 7, taskId: "t-1",
          });
          await pinCreatedAt([first.id, second.id], "2025-05-05T05:05:05.000Z");

          const events = await store.listAuditEvents({ taskId: "t-1" });
          const ordered = [first.id, second.id].sort();
          expect(events.map((event) => event.id)).toEqual(ordered);
        });
      });

      it("rejects limit combined with an actor filter in both stores", async () => {
        await withAuditStore(createStore, async (store) => {
          await expect(store.listAuditEvents({ limit: 1, actorUsername: "alice" })).rejects.toThrow(/limit/);
          await expect(store.listAuditEvents({ limit: 1, actorGitLabUserId: 7 })).rejects.toThrow(/limit/);
        });
      });
    });

    it("conditions OAuth token replacement and deletion on the current selector", async () => {
      await withStore(createStore, async (store) => {
        const credential: GitLabUserCredential = {
          gitlabUserId: 42,
          username: "alice",
          encryptedAccessToken: "access-old",
          encryptedRefreshToken: "refresh-old",
          accessTokenExpiresAt: new Date(1_000).toISOString(),
          scopes: ["read_api"],
          selectorHash: "selector-current",
        };
        await store.upsertGitLabUserCredential(credential);
        const patch = {
          encryptedAccessToken: "access-new",
          encryptedRefreshToken: "refresh-new",
          accessTokenExpiresAt: new Date(2_000).toISOString(),
          scopes: ["api"],
        };

        await expect(store.replaceGitLabUserTokens(42, "selector-stale", patch)).resolves.toBeUndefined();
        await store.deleteGitLabUserCredential(42, "selector-stale");
        await expect(store.getGitLabUserCredential(42)).resolves.toEqual(credential);
        await expect(store.listUsageActorNames([42, 99])).resolves.toEqual(new Map([[42, "alice"]]));
        await expect(store.listUsageActorNames([99])).resolves.toEqual(new Map());

        await expect(store.replaceGitLabUserTokens(42, credential.selectorHash, patch)).resolves.toMatchObject(patch);
        await store.deleteGitLabUserCredential(42, credential.selectorHash);
        await expect(store.getGitLabUserCredential(42)).resolves.toBeUndefined();
        await expect(store.listUsageActorNames([42])).resolves.toEqual(new Map());
      });
    });

    it.each(["task_token", "substrate_actor"] as const)("deduplicates %s model receipts by task and response, without adding to the token ledger", async gateway => {
      await withStore(createStore, async store => {
        const task = await store.createTask(createReviewInput());
        const processed = (id: string, ref: string | null = null) => modelRequestReceipt(task.id, gateway, 12, {
          result: "processed", responseId: id, totalTokens: 17,
        }, ref);
        const rejected = modelRequestReceipt(task.id, gateway, 1, { result: "rejected" }, null);
        const missing = modelRequestReceipt(task.id, gateway, 8, { result: "usage_missing", responseId: "resp_private" });
        await Promise.all([
          processed("resp_1"), processed("resp_1"), processed("resp_retry"), rejected, rejected, missing, missing,
        ].map(receipt => store.recordModelRequest(receipt)));
        const events = await store.listAuditEvents({ taskId: task.id, projectId: task.project.id });
        expect(JSON.stringify(events)).not.toContain("resp_");
        const rows = modelRequestEvidence(task, events);
        expect(rows).toHaveLength(4);
        expect(rows.filter(row => row.outcome === "processed")).toHaveLength(2);
        expect(rows).toEqual(expect.arrayContaining([
          expect.objectContaining({ gateway, outcome: "processed", totalTokens: 17, durationMs: 12 }),
          expect.objectContaining({ gateway, outcome: "rejected", totalTokens: null }),
          expect.objectContaining({ gateway, outcome: "usage_missing", totalTokens: null }),
        ]));
        await store.recordModelRequest(processed("resp_private"));
        await store.recordModelRequest(missing);
        const replayed = await store.listAuditEvents({ taskId: task.id, projectId: task.project.id });
        expect(replayed).toHaveLength(4);
        expect(modelRequestEvidence(task, replayed).find(row => row.requestRef === missing.id))
          .toMatchObject({ outcome: "processed", totalTokens: 17 });
        // Only the original interrupted receipt predates dispatch tracking.
        expect(modelRequestSummary(task, replayed)).toMatchObject({ retryCount: null, expiredAuthorizationCount: null });

        const first = modelRequestReceipt(task.id, gateway, 8, { result: "usage_missing", responseId: "resp_pair" }, "first");
        const second = processed("resp_pair", "second");
        await store.recordModelRequest(first);
        await Promise.all([second, second].map(receipt => store.recordModelRequest(receipt)));
        const pair = (await store.listAuditEvents({ taskId: task.id })).filter(event => event.id === first.id);
        expect(pair).toMatchObject([{ result: "processed" }]);
        const summary = (...ids: string[]) => modelRequestSummary(task, [...pair, ...ids.map(id => ({
          ...pair[0]!, id, action: "model_dispatch" as const, result: "observed",
          detail: JSON.stringify({ gateway, retryCount: 1, expiredAuthorizationCount: 0 }),
        }))]);
        expect(summary("second").retryCount).toBeNull();
        expect(summary("first").retryCount).toBeNull();
        expect(summary("first", "second")).toMatchObject({ retryCount: 2, expiredAuthorizationCount: 0 });
        expect(await store.listTokenUsageEvents(new Date(0).toISOString(), new Date().toISOString())).toEqual([]);
      });
    });

    it("creates, dedupes, lists, and updates tasks through the store contract", async () => {
      await withStore(createStore, async (store) => {
        const first = await store.createTask(createReviewInput());
        const duplicate = await store.createTask(createReviewInput());
        const nextHead = await store.createTask(
          createReviewInput({
            trigger: "MR_UPDATED_REVIEW",
            headSha: "sha-2",
            rerunReason: "head_sha_changed",
          }),
        );

        expect(duplicate.id).toBe(first.id);
        expect(nextHead.id).not.toBe(first.id);
        await expect(store.getTask(first.id)).resolves.toEqual(first);
        expect((await store.listTasks()).map((task) => task.id)).toEqual(expect.arrayContaining([first.id, nextHead.id]));
        expect((await store.pendingTasks()).map((task) => task.id)).toEqual(expect.arrayContaining([first.id, nextHead.id]));

        const running = await store.updateTask(first.id, {
          status: "RUNNING",
          startedAt: new Date(0).toISOString(),
        });

        expect(running.status).toBe("RUNNING");
        expect((await store.pendingTasks()).map((task) => task.id)).not.toContain(first.id);
        expect((await store.listActiveMergeRequestTasks(123, 45)).map((task) => task.id)).toEqual(
          expect.arrayContaining([first.id, nextHead.id]),
        );

        await expect(
          store.updateTaskIfStatus(nextHead.id, "RUNNING", {
            status: "CANCELLED",
            completedAt: new Date(1).toISOString(),
          }),
        ).resolves.toBeUndefined();
        expect((await store.getTask(nextHead.id))?.status).toBe("PENDING");
        expect((await store.updateTaskIfStatus(nextHead.id, "PENDING", {
          status: "RUNNING",
          startedAt: new Date(2).toISOString(),
        }))?.status).toBe("RUNNING");
        await store.updateTask(nextHead.id, {
          status: "COMPLETED",
          completedAt: new Date(3).toISOString(),
        });
        await expect(
          store.updateTaskIfStatus(nextHead.id, "RUNNING", {
            status: "CANCELLED",
            completedAt: new Date(4).toISOString(),
          }),
        ).resolves.toBeUndefined();
        expect((await store.getTask(nextHead.id))?.status).toBe("COMPLETED");
      });
    });

    it("round-trips promptComposition through create, update, and reload", async () => {
      await withStore(createStore, async (store) => {
        const task = await store.createTask(createReviewInput());
        expect(task.promptComposition).toBeUndefined();

        const composition = {
          blocks: [
            { id: "header", hash: "a".repeat(64) },
            { id: "skill-prompt", hash: "b".repeat(64) },
          ],
          promptHash: "c".repeat(64),
          feSkillsSnapshotHit: true,
        };

        const updated = await store.updateTask(task.id, { promptComposition: composition });
        expect(updated.promptComposition).toEqual(composition);

        const reloaded = await store.getTask(task.id);
        expect(reloaded?.promptComposition).toEqual(composition);

        const cleared = await store.updateTask(task.id, { promptComposition: undefined });
        expect(cleared.promptComposition).toBeUndefined();
        expect((await store.getTask(task.id))?.promptComposition).toBeUndefined();
      });
    });

    it("round-trips a promptComposition carrying skippedBlocks (#61)", async () => {
      await withStore(createStore, async (store) => {
        const task = await store.createTask(createReviewInput());

        const composition = {
          blocks: [{ id: "header", hash: "a".repeat(64) }],
          promptHash: "c".repeat(64),
          feSkillsSnapshotHit: true,
          feSkillsStatus: "degraded" as const,
          skippedBlocks: [
            {
              id: "commitlint-commit-instructions",
              verdict: "available" as const,
              ownedBy: "gl-fix-mr-comments",
              reason: "owned by the `/gl-fix-mr-comments` legacy-skill-pack skill (capability `fix-methodology`)",
            },
          ],
        };

        await store.updateTask(task.id, { promptComposition: composition });

        expect((await store.getTask(task.id))?.promptComposition).toEqual(composition);
      });
    });

    it("round-trips the legacy-skill-pack probe through create, update, and reload", async () => {
      await withStore(createStore, async (store) => {
        const task = await store.createTask(createReviewInput());
        expect(task.feSkillsProbe).toBeUndefined();

        const probe = {
          status: "degraded" as const,
          dir: "/opt/legacy-skill-pack",
          missing: ["reference:gl-fix-mr-comments:gitlab-access.md"],
          skills: [{ name: "gl-fix-mr-comments", contentHash: "d".repeat(64) }],
          probedAt: "2026-08-07T00:00:00.000Z",
        };

        const updated = await store.updateTask(task.id, { feSkillsProbe: probe });
        expect(updated.feSkillsProbe).toEqual(probe);

        const reloaded = await store.getTask(task.id);
        expect(reloaded?.feSkillsProbe).toEqual(probe);
        // Any task is queryable for the runtime legacy-skill-pack names + content hashes.
        expect(reloaded?.feSkillsProbe?.skills.map((skill) => skill.contentHash)).toEqual(["d".repeat(64)]);

        const cleared = await store.updateTask(task.id, { feSkillsProbe: undefined });
        expect(cleared.feSkillsProbe).toBeUndefined();
        expect((await store.getTask(task.id))?.feSkillsProbe).toBeUndefined();
      });
    });

    it("persists and clears the review extraction funnel metric on a task", async () => {
      await withStore(createStore, async (store) => {
        const task = await store.createTask(createReviewInput());
        expect(task.reviewExtractionFunnel).toBeUndefined();

        const withFunnel = await store.updateTask(task.id, {
          reviewExtractionFunnel: { candidateBlocks: 3, parsedBlocks: 1, extractedComments: 0 },
        });
        expect(withFunnel.reviewExtractionFunnel).toEqual({
          candidateBlocks: 3,
          parsedBlocks: 1,
          extractedComments: 0,
        });

        const reloaded = await store.getTask(task.id);
        expect(reloaded?.reviewExtractionFunnel).toEqual({
          candidateBlocks: 3,
          parsedBlocks: 1,
          extractedComments: 0,
        });

        const cleared = await store.updateTask(task.id, { reviewExtractionFunnel: undefined });
        expect(cleared.reviewExtractionFunnel).toBeUndefined();
      });
    });

    it("persists and clears the review parse failure record on a task", async () => {
      await withStore(createStore, async (store) => {
        const task = await store.createTask(createReviewInput());
        expect(task.reviewParseFailure).toBeUndefined();

        const failure = {
          kind: "both" as const,
          parseErrors: 1,
          schemaErrors: 2,
          details: [
            { kind: "parse" as const, message: "Unexpected token }", rawPreview: "{\"comments\":[],}" },
            { kind: "schema" as const, message: "Expected string, received number", path: "changeSummary" },
          ],
          detectedAt: "2026-08-07T00:00:00.000Z",
        };

        const withFailure = await store.updateTask(task.id, { reviewParseFailure: failure });
        expect(withFailure.reviewParseFailure).toEqual(failure);

        const reloaded = await store.getTask(task.id);
        expect(reloaded?.reviewParseFailure).toEqual(failure);

        const cleared = await store.updateTask(task.id, { reviewParseFailure: undefined });
        expect(cleared.reviewParseFailure).toBeUndefined();
      });
    });

    it("lists PENDING tasks awaiting a specific actor's OAuth", async () => {
      await withStore(createStore, async (store) => {
        const waiting = await store.createTask(createIssueInput({
          trigger: "ISSUE_PLAN_APPROVED_IMPLEMENTATION",
          dedupeSuffix: "await",
          triggerActor: { gitlabUserId: 42, username: "alice" },
        }));
        await store.updateTask(waiting.id, {
          awaitingActorOauthSince: new Date(1).toISOString(),
          awaitingActorOauthUserId: 42,
        });
        // Different user awaiting.
        const other = await store.createTask(createIssueInput({
          trigger: "ISSUE_PLAN_APPROVED_IMPLEMENTATION",
          dedupeSuffix: "await-other",
          triggerActor: { gitlabUserId: 99, username: "bob" },
        }));
        await store.updateTask(other.id, {
          awaitingActorOauthSince: new Date(2).toISOString(),
          awaitingActorOauthUserId: 99,
        });

        const forAlice = await store.listTasksAwaitingActorOAuth(42);
        expect(forAlice.map((task) => task.id)).toEqual([waiting.id]);

        // Once cleared it no longer appears.
        await store.updateTask(waiting.id, {
          awaitingActorOauthSince: undefined,
          awaitingActorOauthUserId: undefined,
        });
        expect(await store.listTasksAwaitingActorOAuth(42)).toEqual([]);

        // Non-PENDING tasks are excluded.
        await store.updateTask(other.id, { status: "CANCELLED" });
        expect(await store.listTasksAwaitingActorOAuth(99)).toEqual([]);
      });
    });

    it("reserves no-plan work against active plan/write tasks and dedupes note replays", async () => {
      await withStore(createStore, async (store) => {
        const activePlan = await store.createTask(createReviewInput({
          trigger: "MR_FIX_PLAN",
          command: { kind: "fix", instruction: "plan first" },
          generation: 2,
          dedupeSuffix: "plan",
        }));
        const noPlanInput = createReviewInput({
          trigger: "SLASH_FIX",
          command: { kind: "fix", instruction: "implement now", noPlan: true },
          generation: 2,
          dedupeSuffix: "slash:fix:101",
        });

        const conflict = await store.tryCreateTask(noPlanInput);
        expect(conflict).toMatchObject({ created: false, conflict: true });
        expect(conflict.task.id).toBe(activePlan.id);

        await store.updateTask(activePlan.id, {
          status: "COMPLETED",
          completedAt: new Date(1).toISOString(),
        });
        const created = await store.tryCreateTask(noPlanInput);
        expect(created.created).toBe(true);
        expect(created.conflict).toBeUndefined();

        const blockedApproval = await store.tryCreateTask(createReviewInput({
          trigger: "MR_FIX_PLAN_APPROVED_IMPLEMENTATION",
          command: { kind: "plan", action: "approve" },
          generation: 2,
          dedupeSuffix: "approval-blocked",
        }));
        expect(blockedApproval).toMatchObject({
          created: false,
          conflict: true,
          task: { id: created.task.id },
        });

        await store.updateTask(created.task.id, {
          status: "FAILED",
          completedAt: new Date(2).toISOString(),
        });
        const replay = await store.tryCreateTask(noPlanInput);
        expect(replay.created).toBe(false);
        expect(replay.conflict).toBeUndefined();
        expect(replay.task.id).toBe(created.task.id);

        const rerunInput = {
          ...noPlanInput,
          dedupeSuffix: `rerun:${created.task.id}`,
          rerunReason: "manual_task_rerun",
        };
        const rerun = await store.tryCreateTask(rerunInput);
        expect(rerun.created).toBe(true);
        const activeRerun = await store.tryCreateTask(rerunInput);
        expect(activeRerun).toMatchObject({ created: false, task: { id: rerun.task.id } });
        await store.updateTask(rerun.task.id, {
          status: "COMPLETED",
          completedAt: new Date(3).toISOString(),
        });
        const nextRerun = await store.tryCreateTask(rerunInput);
        expect(nextRerun.created).toBe(true);
        expect(nextRerun.task.id).not.toBe(rerun.task.id);
        await store.updateTask(nextRerun.task.id, {
          status: "COMPLETED",
          completedAt: new Date(4).toISOString(),
        });

        const approval = await store.tryCreateTask(createReviewInput({
          trigger: "MR_FIX_PLAN_APPROVED_IMPLEMENTATION",
          command: { kind: "plan", action: "approve" },
          generation: 2,
          dedupeSuffix: "approval",
        }));
        expect(approval.created).toBe(true);
      });
    });

    it.each(["docker", "substrate"] as const)("reserves a comment once across concurrent deliveries and terminal states (%s)", async backend => {
      await withStore(createStore, async store => {
        const route = backend === "substrate" ? { runnerSubstrateReview: true } : { runnerRoute: "docker" };
        const webhook = { object_kind: "note", object_attributes: { id: 753 } };
        const revision = createIssueInput({ trigger: "ISSUE_PLAN_REVISED", rerunReason: "plan_revision",
          command: { kind: "plan", action: "revise", feedback: "update" }, payload: { ...route, ...webhook } });
        const results = await Promise.all([store.tryCreateTask(revision), store.tryCreateTask(revision)]);
        expect(results.filter(row => row.created)).toHaveLength(1);
        const [first] = results;
        expect(results.find(row => !row.created)).toMatchObject({ noteReplay: true, task: { id: first.task.id } });
        await store.updateTask(first.task.id, { status: "COMPLETED" });
        expect(await store.tryCreateTask({ ...revision, agent: "claude" })).toMatchObject({ created: false, noteReplay: true });
        const other = { id: 456, pathWithNamespace: "group/other" };
        expect((await store.tryCreateTask({ ...revision, project: other })).created).toBe(true);
        const approval = createReviewInput({ trigger: "MR_FIX_PLAN_APPROVED_IMPLEMENTATION",
          rerunReason: "mr_plan_approved", command: { kind: "plan", action: "approve" }, payload: { ...route, webhook } });
        const task = await store.createTask(approval);
        await store.updateTask(task.id, { status: "FAILED" });
        expect(await store.tryCreateTask({ ...approval, headSha: "another", generation: 2, rerunReason: "mr_plan_approved_retry",
          payload: { ...route, webhook: { object_attributes: { note_id: "753" } } } }))
          .toMatchObject({ created: false, noteReplay: true, task: { id: task.id } });
        expect((await store.tryCreateTask({ ...approval, rerunReason: "manual_task_rerun" })).created).toBe(true);

        const event = { projectId: 123, action: "gitlab_note" as const, source: "gitlab" as const, result: "queued", detail: "GitLab note #753" };
        const recorded = await store.createAuditEvent({ ...event, taskId: first.task.id });
        await store.createAuditEvent({ ...event, projectId: other.id });
        await store.createAuditEvent({ ...event, detail: "GitLab note #7530" });
        expect(await store.listAuditEvents({ projectId: 123, detail: event.detail, actions: ["gitlab_note"], limit: 1 }))
          .toEqual([recorded]);
      });
    });

    it("finds only no-plan tasks for the current MR head and generation", async () => {
      await withStore(createStore, async (store) => {
        const ordinary = await store.createTask(createReviewInput({
          trigger: "SLASH_FIX",
          command: { kind: "fix", instruction: "ordinary slash task" },
          generation: 2,
          dedupeSuffix: "ordinary",
        }));
        await store.updateTask(ordinary.id, {
          status: "COMPLETED",
          completedAt: new Date(1).toISOString(),
        });
        await store.createTask(createReviewInput({
          trigger: "SLASH_FIX",
          command: { kind: "fix", instruction: "old head", noPlan: true },
          headSha: "sha-old",
          generation: 2,
          dedupeSuffix: "old-head",
        }));
        await store.createTask(createReviewInput({
          trigger: "SLASH_BATCH",
          command: { kind: "batch", items: ["old generation"], raw: "old generation", noPlan: true },
          generation: 1,
          dedupeSuffix: "old-generation",
        }));
        const current = await store.createTask(createReviewInput({
          trigger: "SLASH_BATCH",
          command: { kind: "batch", items: ["current"], raw: "current", noPlan: true },
          generation: 2,
          dedupeSuffix: "current",
        }));

        await expect(store.getLatestMergeRequestNoPlanTask(123, 45, "sha-1", 2)).resolves.toMatchObject({
          id: current.id,
        });
        await expect(store.getLatestMergeRequestNoPlanTask(123, 45, "missing", 2)).resolves.toBeUndefined();
      });
    });

    it("persists execution-policy status and report retry state through the store contract", async () => {
      await withStore(createStore, async (store) => {
        const task = await store.createTask(createReviewInput());
        const nextReportAt = new Date(60_000).toISOString();

        expect(task.reportStatus).toBeUndefined();
        expect(task.reportAttempts).toBe(0);
        expect(task.nextReportAt).toBeUndefined();
        expect(task.lastReportError).toBeUndefined();

        const updated = await store.updateTask(task.id, {
          status: "COMPLETED_WITH_POLICY_VIOLATION",
          completedAt: new Date(0).toISOString(),
          reportStatus: "RETRY_SCHEDULED",
          reportAttempts: 2,
          nextReportAt,
          lastReportError: "GitLab request failed 503: unavailable",
        });

        expect(updated.status).toBe("COMPLETED_WITH_POLICY_VIOLATION");
        expect(updated.reportStatus).toBe("RETRY_SCHEDULED");
        expect(updated.reportAttempts).toBe(2);
        expect(updated.nextReportAt).toBe(nextReportAt);
        expect(updated.lastReportError).toContain("GitLab request failed 503");

        const reloaded = await store.getTask(task.id);
        expect(reloaded?.status).toBe("COMPLETED_WITH_POLICY_VIOLATION");
        expect(reloaded?.reportStatus).toBe("RETRY_SCHEDULED");
        expect(reloaded?.reportAttempts).toBe(2);
        expect(reloaded?.nextReportAt).toBe(nextReportAt);
        expect(reloaded?.lastReportError).toContain("GitLab request failed 503");

        const cleared = await store.updateTask(task.id, {
          reportStatus: "REPORTED",
          nextReportAt: undefined,
          lastReportError: undefined,
        });
        expect(cleared.reportStatus).toBe("REPORTED");
        expect(cleared.nextReportAt).toBeUndefined();
        expect(cleared.lastReportError).toBeUndefined();

        const reloadedCleared = await store.getTask(task.id);
        expect(reloadedCleared?.reportStatus).toBe("REPORTED");
        expect(reloadedCleared?.nextReportAt).toBeUndefined();
        expect(reloadedCleared?.lastReportError).toBeUndefined();
      });
    });

    it("persists task-owned GitLab context snapshots through the store contract", async () => {
      await withStore(createStore, async (store) => {
        const task = await store.createTask(createIssueInput());
        const first = createIssueSnapshot(task.id, {
          contextSnapshotId: "ctx-1",
          contextFetchedAt: new Date(10_000).toISOString(),
          latestIncludedNoteId: 3,
        });
        const second = createIssueSnapshot(task.id, {
          contextSnapshotId: "ctx-2",
          contextFetchedAt: new Date(20_000).toISOString(),
          latestIncludedNoteId: 4,
        });

        await expect(store.saveGitLabContextSnapshot(first)).resolves.toEqual(first);
        await expect(store.saveGitLabContextSnapshot(second)).resolves.toEqual(second);

        await expect(store.getGitLabContextSnapshot(first.contextSnapshotId)).resolves.toEqual(first);
        await expect(store.getGitLabContextSnapshot("missing")).resolves.toBeUndefined();
        await expect(store.getLatestGitLabContextSnapshotForTask(task.id)).resolves.toEqual(second);
      });
    });

    /**
     * The post-run sweep (#82 P2-5). Both stores must agree, because the
     * in-memory one is what every worker test runs against and the Prisma one
     * is what production runs against.
     */
    it("re-redacts stored task text through the store contract", async () => {
      await withStore(createStore, async (store) => {
        const task = await store.createTask(createIssueInput());
        const other = await store.createTask(createIssueInput({ issue: { ...createIssueInput().issue!, iid: 99 } }));
        const REFRESHED = "refreshed-token-value-000";
        const LAUNCH = "launch-token-value-00000";

        await store.addLog(task.id, "stdout", `used ${REFRESHED} to push`);
        await store.addLog(task.id, "stdout", "nothing sensitive here");
        await store.addLog(other.id, "stdout", `other task saw ${REFRESHED}`);
        await store.setPromptBlocks(task.id, [
          { ordinal: 0, blockId: "gitlab-context", contentHash: "hash-0", content: `env ${REFRESHED}` },
        ]);
        await store.saveGitLabContextSnapshot(createIssueSnapshot(task.id, {
          contextSnapshotId: "ctx-redact",
          issue: { iid: 7, title: "Plan rollout", description: `token ${LAUNCH}`, state: "opened" },
        }));

        const redactors = {
          // Logs and prompt blocks were written through the task redactor, so
          // only a value that appeared mid-run is still missing.
          text: createTaskRedactor({ secrets: [REFRESHED], patterns: false }),
          // The snapshot predates credential resolution, so it needs both.
          snapshot: createTaskRedactor({ secrets: [LAUNCH, REFRESHED], patterns: false }),
        };
        const counts = await store.redactStoredTaskText(task.id, redactors);
        expect(counts).toEqual({ logs: 1, promptBlocks: 1, contextSnapshots: 1 });

        const logs = await store.getLogs(task.id);
        expect(logs.map((log) => log.message)).toEqual(["used [REDACTED] to push", "nothing sensitive here"]);
        expect((await store.getPromptBlocks(task.id))[0]!.content).toBe("env [REDACTED]");
        // The hash still identifies the ORIGINAL prompt, which is its job.
        expect((await store.getPromptBlocks(task.id))[0]!.contentHash).toBe("hash-0");
        const snapshot = await store.getGitLabContextSnapshot("ctx-redact") as IssueContextSnapshot;
        expect(snapshot.issue.description).toBe("token [REDACTED]");

        // Another task's rows are untouched, however similar their text.
        expect((await store.getLogs(other.id))[0]!.message).toBe(`other task saw ${REFRESHED}`);

        // Idempotent: nothing left to change on a second pass.
        await expect(store.redactStoredTaskText(task.id, redactors)).resolves.toEqual({
          logs: 0,
          promptBlocks: 0,
          contextSnapshots: 0,
        });
      });
    });

    /**
     * The Prisma sweep pages by a cursor over `AgentLog.id` while ordering by
     * `sequence`, and the ids are random UUIDs with no relation to that order.
     * A task shorter than one page never advances the cursor even once, so a
     * broken advance (wrong field, missing `skip: 1`) would pass every other
     * case here and then loop forever or skip rows in production.
     */
    it("re-redacts every log row across more than one page", async () => {
      await withStore(createStore, async (store) => {
        const task = await store.createTask(createIssueInput());
        const SECRET = "paged-token-value-000000";
        const total = REDACT_STORED_TEXT_LOG_PAGE + 7;
        for (let index = 0; index < total; index += 1) {
          await store.addLog(task.id, "stdout", `line ${index} ${SECRET}`);
        }

        const redactor = createTaskRedactor({ secrets: [SECRET], patterns: false });
        await expect(store.redactStoredTaskText(task.id, { text: redactor, snapshot: redactor }))
          .resolves.toMatchObject({ logs: total });

        const logs = await store.getLogs(task.id);
        expect(logs).toHaveLength(total);
        expect(logs.some((log) => log.message.includes(SECRET))).toBe(false);
        expect(logs[total - 1]!.message).toBe(`line ${total - 1} [REDACTED]`);
      });
    }, pagedLogTimeoutMs);

    /**
     * A sweep that saw every row must never claim it was truncated, whatever
     * the row count does relative to the page size. The warning this flag
     * raises tells an operator that secrets may still be sitting in the log
     * table, so a false one is worse than no flag at all.
     */
    it("does not report truncation when every log row was swept", async () => {
      await withStore(createStore, async (store) => {
        const task = await store.createTask(createIssueInput());
        const SECRET = "exact-page-token-000000";
        for (let index = 0; index < REDACT_STORED_TEXT_LOG_PAGE; index += 1) {
          await store.addLog(task.id, "stdout", `line ${index} ${SECRET}`);
        }

        const redactor = createTaskRedactor({ secrets: [SECRET], patterns: false });
        const result = await store.redactStoredTaskText(task.id, { text: redactor, snapshot: redactor });
        expect(result.logs).toBe(REDACT_STORED_TEXT_LOG_PAGE);
        expect(result.logScanTruncated).toBeFalsy();
      });
    }, pagedLogTimeoutMs);

    /**
     * `rewrites`, not `active`: a redactor carrying only the pattern fallback
     * holds no value, so an `active` check would skip exactly the case the
     * fallback exists for.
     */
    it("does nothing at all when neither redactor rewrites", async () => {
      await withStore(createStore, async (store) => {
        const task = await store.createTask(createIssueInput());
        await store.addLog(task.id, "stdout", "plain output");
        const inert = createTaskRedactor({ secrets: [], patterns: false });

        await expect(store.redactStoredTaskText(task.id, { text: inert, snapshot: inert })).resolves.toEqual({
          logs: 0,
          promptBlocks: 0,
          contextSnapshots: 0,
        });
        expect((await store.getLogs(task.id))[0]!.message).toBe("plain output");
      });
    });

    it("lists active issue plan tasks for a single issue", async () => {
      await withStore(createStore, async (store) => {
        const pendingPlan = await store.createTask(createIssueInput());
        const runningPlan = await store.createTask(createIssueInput({
          trigger: "ISSUE_PLAN_REVISED",
          command: { kind: "plan", action: "revise", feedback: "补充风险" },
          dedupeSuffix: "revision-1",
        }));
        await store.updateTask(runningPlan.id, {
          status: "RUNNING",
          startedAt: new Date(0).toISOString(),
        });
        const completedPlan = await store.createTask(createIssueInput({ dedupeSuffix: "completed" }));
        await store.updateTask(completedPlan.id, {
          status: "COMPLETED",
          completedAt: new Date(1).toISOString(),
        });
        await store.createTask(createIssueInput({
          issue: { iid: 8, title: "Other issue" },
          dedupeSuffix: "other-issue",
        }));
        await store.createTask({
          ...createReviewInput({ headSha: "sha-plan-adjacent" }),
          issue: {
            iid: 7,
            title: "Plan rollout",
            description: "Need a plan.",
            state: "opened",
          },
        });

        const active = await store.listActiveIssuePlanTasks(123, 7);

        expect(active.map((task) => task.id)).toEqual(expect.arrayContaining([pendingPlan.id, runningPlan.id]));
        expect(active.map((task) => task.id)).not.toContain(completedPlan.id);
        expect(active.every((task) => task.project.id === 123 && task.issue?.iid === 7)).toBe(true);
        expect(active.every((task) => task.trigger === "ISSUE_ASSIGNED_PLAN" || task.trigger === "ISSUE_PLAN_REVISED")).toBe(true);
      });
    });

    it("finds recent context reuse tasks for issue and merge request targets", async () => {
      await withStore(createStore, async (store) => {
        const issueTask = await store.createTask(createIssueInput({
          trigger: "ISSUE_PLAN_REVISED",
          command: { kind: "plan", action: "revise", feedback: "补充上下文" },
          dedupeSuffix: "issue-context",
        }));
        await store.updateTask(issueTask.id, {
          status: "FAILED",
          completedAt: new Date(10).toISOString(),
          errorMessage: "plan failed before artifact",
        });
        await store.createTask(createIssueInput({
          issue: { iid: 8, title: "Other issue" },
          dedupeSuffix: "other-context",
        }));

        await expect(store.getLatestIssueContextTask(123, 7)).resolves.toMatchObject({
          id: issueTask.id,
          errorMessage: "plan failed before artifact",
        });

        const oldHeadTask = await store.createTask(createReviewInput({
          trigger: "MR_FIX_PLAN",
          headSha: "old-head",
          generation: 1,
          dedupeSuffix: "old-head-context",
        }));
        await store.updateTask(oldHeadTask.id, {
          status: "COMPLETED",
          completedAt: new Date(20).toISOString(),
        });
        const currentTask = await store.createTask(createReviewInput({
          trigger: "MR_FIX_PLAN_REVISED",
          headSha: "current-head",
          generation: 2,
          dedupeSuffix: "current-head-context",
        }));
        await store.updateTask(currentTask.id, {
          status: "FAILED",
          completedAt: new Date(30).toISOString(),
          errorMessage: "current head failed before artifact",
        });

        await expect(store.getLatestMergeRequestContextTask(123, 45, "current-head", 2)).resolves.toMatchObject({
          staleLifecycleReference: false,
          task: {
            id: currentTask.id,
            headSha: "current-head",
            generation: 2,
          },
        });
        await expect(store.getLatestMergeRequestContextTask(123, 45, "missing-head", 2)).resolves.toMatchObject({
          staleLifecycleReference: false,
          task: {
            id: currentTask.id,
            headSha: "current-head",
            generation: 2,
          },
        });
        await expect(store.getLatestMergeRequestContextTask(123, 45, "missing-head", 3)).resolves.toMatchObject({
          staleLifecycleReference: true,
          task: expect.objectContaining({
            mergeRequest: expect.objectContaining({ iid: 45 }),
          }),
        });
      });
    });

    it("keeps the pending Issue plan when an expired, replaced or cancelled worker tries to publish", async () => {
      await withStore(createStore, async store => {
        const task = await store.createTask(createIssueInput());
        const revision = await store.createTask(createIssueInput({ trigger: "ISSUE_PLAN_REVISED", dedupeSuffix: "revision" }));
        const source = (taskId: string) => ({
          taskId, projectId: task.project.id, issueIid: task.issue!.iid, planHash: taskId,
          sourcePath: `/tmp/${taskId}/source.md`, sourceTokenHash: taskId,
          publicSourceUrl: "https://robot.example/source", plannotatorUrl: "https://robot.example/plan",
        });
        const claim = { workerPhase: "EXECUTING", now: new Date().toISOString(),
          claimUntil: new Date(Date.now() + 60_000).toISOString() } as const;
        await store.claimProcessTask({ ...claim, taskId: task.id, runOwner: "original" });
        const pending = await store.createIssuePlanArtifact(source(task.id), "original");
        expect(pending?.approvalStatus).toBe("PENDING");
        await store.updateTask(task.id, { status: "COMPLETED" });

        const expired = await store.claimProcessTask({ taskId: revision.id, workerPhase: "PREPARING", runOwner: "old",
          now: new Date(40_000).toISOString(), claimUntil: expiredProcessClaimUntil });
        expect(expired?.runOwner).toBe("old");
        expect(await store.createIssuePlanArtifact(source(revision.id), "old")).toBeUndefined();
        const recovered = await store.claimProcessTask({ ...claim, taskId: revision.id, runOwner: "replacement" });
        expect(recovered?.runOwner).toBe("replacement");
        expect(await store.createIssuePlanArtifact(source(revision.id), "old")).toBeUndefined();
        await store.updateTaskIfStatusAndRunOwner(revision.id, "RUNNING", "replacement", { status: "CANCELLED" });
        expect(await store.createIssuePlanArtifact(source(revision.id), "replacement")).toBeUndefined();
        expect(await store.getIssuePlanArtifactForTask(revision.id)).toBeUndefined();
        expect(await store.getLatestIssuePlanArtifact(task.project.id, task.issue!.iid)).toEqual(pending);
      });
    });

    it("persists issue plan artifacts and idempotent approvals through the store contract", async () => {
      await withStore(createStore, async (store) => {
        const task = await store.createTask(createIssueInput());
        const staleArtifact = await store.createIssuePlanArtifact({
          id: "artifact-stale",
          taskId: task.id,
          projectId: task.project.id,
          issueIid: task.issue?.iid ?? 7,
          planHash: "plan-hash-1",
          sourcePath: "/tmp/plan.md",
          sourceTokenHash: "source-token-hash",
          publicSourceUrl: "https://robot.example/web/plans/artifact-1/source.md?token=secret",
          plannotatorUrl: "https://plannotator.example/a/plan",
          plannotatorJson: { url: "https://plannotator.example/a/plan" },
        });
        const newerTask = await store.createTask(createIssueInput({ trigger: "ISSUE_PLAN_REVISED", dedupeSuffix: "newer-issue-plan" }));
        const artifact = await store.createIssuePlanArtifact({
          id: "artifact-current",
          taskId: newerTask.id,
          projectId: task.project.id,
          issueIid: task.issue?.iid ?? 7,
          planHash: "plan-hash-2",
          sourcePath: "/tmp/plan-2.md",
          sourceTokenHash: "source-token-hash-2",
          publicSourceUrl: "https://robot.example/web/plans/artifact-2/source.md?token=secret-2",
          plannotatorUrl: "https://plannotator.example/a/plan-2",
          plannotatorJson: { url: "https://plannotator.example/a/plan-2" },
        });

        await expect(store.getIssuePlanArtifact(artifact.id)).resolves.toEqual(artifact);
        await expect(store.getIssuePlanArtifactForTask(task.id)).resolves.toMatchObject({ id: staleArtifact.id, approvalStatus: "SUPERSEDED" });
        await expect(store.getIssuePlanArtifactForTask(newerTask.id)).resolves.toEqual(artifact);
        await expect(store.getIssuePlanArtifactForTask("missing-task")).resolves.toBeUndefined();
        await expect(
          store.getIssuePlanArtifactForSourceToken(artifact.id, "source-token-hash-2"),
        ).resolves.toEqual(artifact);
        await expect(
          store.getIssuePlanArtifactForSourceToken(artifact.id, "wrong"),
        ).resolves.toBeUndefined();
        await expect(store.getLatestIssuePlanArtifact(task.project.id, task.issue?.iid ?? 7)).resolves.toEqual(artifact);

        const stale = await store.approveIssuePlanArtifact({
          artifactId: staleArtifact.id,
          approvalNoteId: "1000",
          approvedByUsername: "carol",
          implementationTaskId: "implementation-task-stale",
        });

        const first = await store.approveIssuePlanArtifact({
          artifactId: artifact.id,
          approvalNoteId: "1001",
          approvedByUsername: "alice",
          implementationTaskId: "implementation-task-1",
        });
        const duplicate = await store.approveIssuePlanArtifact({
          artifactId: artifact.id,
          approvalNoteId: "1002",
          approvedByUsername: "bob",
          implementationTaskId: "implementation-task-2",
        });

        expect(stale.status).toBe("stale");
        expect(stale.artifact.implementationTaskId).toBeUndefined();
        expect(first.status).toBe("approved");
        expect(first.artifact.implementationTaskId).toBe("implementation-task-1");
        expect(duplicate.status).toBe("duplicate");
        expect(duplicate.artifact.implementationTaskId).toBe("implementation-task-1");

        const retryInput = {
          artifactId: artifact.id,
          expectedPreviousImplementationTaskId: "implementation-task-1",
          approvalNoteId: "1003",
          approvedByUsername: "dave",
          implementationTaskId: "implementation-task-retry",
        };
        const contender = {
          ...retryInput,
          implementationTaskId: "implementation-task-contender",
          approvalNoteId: "1004",
          approvedByUsername: "erin",
        };
        const results = await Promise.all([
          store.retryIssuePlanArtifactImplementation(retryInput),
          store.retryIssuePlanArtifactImplementation(contender),
        ]);
        expect(results.filter(Boolean)).toHaveLength(1);
        const winningInput = results[0] ? retryInput : contender;
        const losingInput = results[0] ? contender : retryInput;
        const retry = results.find(Boolean);
        expect(retry).toMatchObject({
          approvalStatus: "APPROVED",
          implementationTaskId: winningInput.implementationTaskId,
          approvalNoteId: winningInput.approvalNoteId,
          approvedByUsername: winningInput.approvedByUsername,
        });
        await expect(store.retryIssuePlanArtifactImplementation(losingInput)).resolves.toBeUndefined();
        await expect(store.retryIssuePlanArtifactImplementation({ ...winningInput, requireTransition: true }))
          .resolves.toBeUndefined();
        await expect(store.retryIssuePlanArtifactImplementation({
          ...winningInput,
          approvalNoteId: "must-not-overwrite",
        })).resolves.toEqual(retry);

        const secondRetry = {
          ...retryInput,
          expectedPreviousImplementationTaskId: winningInput.implementationTaskId,
          implementationTaskId: "implementation-task-second-retry",
        };
        await expect(store.retryIssuePlanArtifactImplementation(secondRetry)).resolves.toMatchObject({
          implementationTaskId: secondRetry.implementationTaskId,
        });
        await store.completeIssuePlanDraftMergeRequest({
          artifactId: artifact.id,
          draftMergeRequestIid: 88,
          draftMergeRequestWebUrl: "https://gitlab.example/group/project/-/merge_requests/88",
        });
        await expect(store.retryIssuePlanArtifactImplementation({
          ...secondRetry,
          expectedPreviousImplementationTaskId: secondRetry.implementationTaskId,
          implementationTaskId: "implementation-task-after-mr",
        })).resolves.toBeUndefined();

        const revisionAction = await store.createIssuePlanAction({
          artifactId: artifact.id,
          projectId: task.project.id,
          issueIid: task.issue?.iid ?? 7,
          action: "revise",
          source: "archive",
          actorUsername: "alice",
          feedback: "narrow rollout",
          gitlabNoteId: "1005",
          resultStatus: "queued",
          resultTaskId: "revision-task-1",
        });
        const approvalAction = await store.createIssuePlanAction({
          artifactId: artifact.id,
          projectId: task.project.id,
          issueIid: task.issue?.iid ?? 7,
          action: "approve",
          source: "gitlab",
          actorUsername: "bob",
          gitlabNoteId: "1006",
          resultStatus: "duplicate",
          resultTaskId: "implementation-task-retry",
        });
        await store.createIssuePlanAction({
          projectId: task.project.id,
          issueIid: 99,
          action: "status",
          source: "gitlab",
          resultStatus: "reported",
        });

        await expect(store.listIssuePlanActions(task.project.id, task.issue?.iid ?? 7)).resolves.toEqual([
          revisionAction,
          approvalAction,
        ]);
      });
    });

    it("archives only pending plan artifacts without overwriting completed states", async () => {
      await withStore(createStore, async (store) => {
        const issueTask = await store.createTask(createIssueInput());
        const issueArtifact = await store.createIssuePlanArtifact({
          id: "issue-plan-to-archive",
          taskId: issueTask.id,
          projectId: issueTask.project.id,
          issueIid: issueTask.issue?.iid ?? 7,
          planHash: "issue-plan-to-archive-hash",
          sourcePath: "/tmp/issue-plan-to-archive.md",
          sourceTokenHash: "issue-plan-to-archive-token",
          publicSourceUrl: "https://robot.example/web/plans/issue-plan-to-archive/source.md?token=secret",
          plannotatorUrl: "https://plannotator.example/a/issue-plan-to-archive",
        });
        const [approval, archived] = await Promise.all([
          store.approveIssuePlanArtifact({
            artifactId: issueArtifact.id,
            approvalNoteId: "archive-race-approval",
            implementationTaskId: "archive-race-task",
          }),
          store.supersedeIssuePlanArtifact(issueArtifact.id),
        ]);
        expect((approval.status === "approved") !== Boolean(archived)).toBe(true);
        await expect(store.supersedeIssuePlanArtifact(issueArtifact.id)).resolves.toBeUndefined();

        const archivedArtifact = await store.createIssuePlanArtifact({
          id: "issue-plan-after-archive",
          taskId: issueTask.id,
          projectId: issueTask.project.id,
          issueIid: issueTask.issue?.iid ?? 7,
          planHash: "issue-plan-after-archive-hash",
          sourcePath: "/tmp/issue-plan-after-archive.md",
          sourceTokenHash: "issue-plan-after-archive-token",
          publicSourceUrl: "https://robot.example/web/plans/issue-plan-after-archive/source.md?token=secret",
          plannotatorUrl: "https://plannotator.example/a/issue-plan-after-archive",
        });
        await expect(store.supersedeIssuePlanArtifact(archivedArtifact.id)).resolves.toMatchObject({
          approvalStatus: "SUPERSEDED",
        });
        await expect(store.approveIssuePlanArtifact({
          artifactId: archivedArtifact.id,
          approvalNoteId: "approval-after-archive",
          implementationTaskId: "task-after-archive",
        })).resolves.toMatchObject({ status: "stale" });
        await expect(store.createIssuePlanArtifact({
          id: "new-pending-issue-plan",
          taskId: issueTask.id,
          projectId: issueTask.project.id,
          issueIid: issueTask.issue?.iid ?? 7,
          planHash: "new-pending-issue-plan-hash",
          sourcePath: "/tmp/new-pending-issue-plan.md",
          sourceTokenHash: "new-pending-issue-plan-token",
          publicSourceUrl: "https://robot.example/web/plans/new-pending-issue-plan/source.md?token=secret",
          plannotatorUrl: "https://plannotator.example/a/new-pending-issue-plan",
        })).resolves.toMatchObject({ approvalStatus: "PENDING" });

        const mergeRequestTask = await store.createTask(createReviewInput({
          trigger: "MR_FIX_PLAN",
          dedupeSuffix: "approved-plan-not-archived",
        }));
        const mergeRequestArtifact = await store.createMergeRequestPlanArtifact({
          id: "approved-mr-plan",
          taskId: mergeRequestTask.id,
          projectId: mergeRequestTask.project.id,
          mergeRequestIid: mergeRequestTask.mergeRequest?.iid ?? 45,
          headSha: mergeRequestTask.headSha ?? "head-sha",
          generation: mergeRequestTask.generation ?? 1,
          sourceBranch: mergeRequestTask.mergeRequest?.sourceBranch ?? "feature",
          targetBranch: mergeRequestTask.mergeRequest?.targetBranch ?? "main",
          planHash: "approved-mr-plan-hash",
          sourcePath: "/tmp/approved-mr-plan.md",
          sourceTokenHash: "approved-mr-plan-token",
          publicSourceUrl: "https://robot.example/web/plans/approved-mr-plan/source.md?token=secret",
          plannotatorUrl: "https://plannotator.example/a/approved-mr-plan",
        });
        await store.approveMergeRequestPlanArtifact({
          artifactId: mergeRequestArtifact.id,
          approvalNoteId: "approved-mr-note",
          implementationTaskId: "approved-mr-task",
          expectedHeadSha: mergeRequestArtifact.headSha,
          expectedGeneration: mergeRequestArtifact.generation,
        });
        await expect(store.supersedeMergeRequestPlanArtifact(mergeRequestArtifact.id)).resolves.toBeUndefined();
        await expect(store.getMergeRequestPlanArtifact(mergeRequestArtifact.id)).resolves.toMatchObject({
          approvalStatus: "APPROVED",
          implementationTaskId: "approved-mr-task",
        });
      });
    });

    it("persists context clear markers and resolves scope-specific latest markers", async () => {
      await withStore(createStore, async (store) => {
        vi.useFakeTimers();
        try {
          vi.setSystemTime(new Date(1_000));
          const allMarker = await store.createContextClearMarker({
            projectId: 123,
            mergeRequestIid: 45,
            scope: "all",
            actorUsername: "bob",
            gitlabNoteId: "1002",
          });

          await expect(store.getLatestContextClearMarker({
            projectId: 123,
            mergeRequestIid: 45,
            scope: "fix",
          })).resolves.toMatchObject({ id: allMarker.id, scope: "all" });

          vi.setSystemTime(new Date(2_000));
          const fixMarker = await store.createContextClearMarker({
            projectId: 123,
            mergeRequestIid: 45,
            scope: "fix",
            actorUsername: "carol",
            gitlabNoteId: "1003",
          });

          await expect(store.getLatestContextClearMarker({
            projectId: 123,
            mergeRequestIid: 45,
            scope: "fix",
          })).resolves.toMatchObject({ id: fixMarker.id, scope: "fix" });
          await expect(store.getLatestContextClearMarker({
            projectId: 123,
            issueIid: 7,
            scope: "fix",
          })).resolves.toBeUndefined();
        } finally {
          vi.useRealTimers();
        }
      });
    });

    it("persists merge request plan artifacts and head-bound approvals through the store contract", async () => {
      await withStore(createStore, async (store) => {
        const task = await store.createTask(createReviewInput({
          trigger: "MR_FIX_PLAN",
          headSha: "sha-plan",
          generation: 2,
        }));
        const runningPlan = await store.createTask(createReviewInput({
          trigger: "MR_FIX_PLAN_REVISED",
          headSha: "sha-plan",
          generation: 2,
          dedupeSuffix: "mr-plan-revised",
        }));
        await store.updateTask(runningPlan.id, {
          status: "RUNNING",
          startedAt: new Date(1).toISOString(),
        });
        await store.createTask(createReviewInput({
          trigger: "MR_FIX_PLAN",
          headSha: "other-head",
          generation: 2,
          dedupeSuffix: "mr-plan-other-head",
        }));

        const activePlanTasks = await store.listActiveMergeRequestPlanTasks(123, 45, "sha-plan", 2);
        expect(activePlanTasks.map((candidate) => candidate.id)).toEqual(expect.arrayContaining([task.id, runningPlan.id]));
        expect(activePlanTasks.every((candidate) => candidate.headSha === "sha-plan")).toBe(true);
        expect(activePlanTasks.every((candidate) => candidate.generation === 2)).toBe(true);

        const staleArtifact = await store.createMergeRequestPlanArtifact({
          id: "mr-artifact-stale",
          taskId: task.id,
          projectId: task.project.id,
          mergeRequestIid: task.mergeRequest?.iid ?? 45,
          headSha: "sha-plan",
          generation: 2,
          sourceBranch: task.mergeRequest?.sourceBranch ?? "feature",
          targetBranch: task.mergeRequest?.targetBranch ?? "main",
          planHash: "mr-plan-hash-1",
          sourcePath: "/tmp/mr-plan.md",
          sourceTokenHash: "mr-source-token-hash",
          publicSourceUrl: "https://robot.example/web/plans/mr-artifact-1/source.md?token=secret",
          plannotatorUrl: "https://plannotator.example/a/mr-plan",
          plannotatorJson: { url: "https://plannotator.example/a/mr-plan" },
        });
        const artifact = await store.createMergeRequestPlanArtifact({
          id: "mr-artifact-current",
          taskId: runningPlan.id,
          projectId: task.project.id,
          mergeRequestIid: task.mergeRequest?.iid ?? 45,
          headSha: "sha-plan",
          generation: 2,
          sourceBranch: task.mergeRequest?.sourceBranch ?? "feature",
          targetBranch: task.mergeRequest?.targetBranch ?? "main",
          planHash: "mr-plan-hash-2",
          sourcePath: "/tmp/mr-plan-2.md",
          sourceTokenHash: "mr-source-token-hash-2",
          publicSourceUrl: "https://robot.example/web/plans/mr-artifact-2/source.md?token=secret-2",
          plannotatorUrl: "https://plannotator.example/a/mr-plan-2",
          plannotatorJson: { url: "https://plannotator.example/a/mr-plan-2" },
        });

        await expect(store.getMergeRequestPlanArtifact(staleArtifact.id)).resolves.toMatchObject({
          approvalStatus: "SUPERSEDED",
        });
        await expect(store.getMergeRequestPlanArtifact(artifact.id)).resolves.toEqual(artifact);
        await expect(store.getMergeRequestPlanArtifactForTask(task.id)).resolves.toMatchObject({
          id: staleArtifact.id, approvalStatus: "SUPERSEDED",
        });
        await expect(store.getMergeRequestPlanArtifactForTask(runningPlan.id)).resolves.toEqual(artifact);
        await expect(store.getMergeRequestPlanArtifactForTask("missing-task")).resolves.toBeUndefined();
        await expect(
          store.getMergeRequestPlanArtifactForSourceToken(artifact.id, "mr-source-token-hash-2"),
        ).resolves.toEqual(artifact);
        await expect(store.getLatestMergeRequestPlanArtifact(123, 45, "sha-plan", 2)).resolves.toEqual(artifact);

        const staleApproval = await store.approveMergeRequestPlanArtifact({
          artifactId: artifact.id,
          approvalNoteId: "2000",
          approvedByUsername: "carol",
          implementationTaskId: "mr-implementation-stale",
          expectedHeadSha: "sha-new",
          expectedGeneration: 2,
        });
        const first = await store.approveMergeRequestPlanArtifact({
          artifactId: artifact.id,
          approvalNoteId: "2001",
          approvedByUsername: "alice",
          implementationTaskId: "mr-implementation-1",
          expectedHeadSha: "sha-plan",
          expectedGeneration: 2,
        });
        const duplicate = await store.approveMergeRequestPlanArtifact({
          artifactId: artifact.id,
          approvalNoteId: "2002",
          approvedByUsername: "bob",
          implementationTaskId: "mr-implementation-2",
          expectedHeadSha: "sha-plan",
          expectedGeneration: 2,
        });

        expect(staleApproval.status).toBe("stale");
        expect(first.status).toBe("approved");
        expect(first.artifact.implementationTaskId).toBe("mr-implementation-1");
        expect(duplicate.status).toBe("duplicate");
        expect(duplicate.artifact.implementationTaskId).toBe("mr-implementation-1");

        const retry = await store.retryMergeRequestPlanArtifactImplementation({
          artifactId: artifact.id,
          approvalNoteId: "2003",
          approvedByUsername: "dave",
          implementationTaskId: "mr-implementation-retry",
          expectedHeadSha: "sha-plan",
          expectedGeneration: 2,
        });
        expect(retry).toMatchObject({
          approvalStatus: "APPROVED",
          approvalNoteId: "2003",
          approvedByUsername: "dave",
          implementationTaskId: "mr-implementation-retry",
        });
        await expect(store.retryMergeRequestPlanArtifactImplementation({
          artifactId: artifact.id,
          approvalNoteId: "2004",
          implementationTaskId: "mr-implementation-wrong-head",
          expectedHeadSha: "sha-new",
          expectedGeneration: 2,
        })).resolves.toBeUndefined();

        const revisionAction = await store.createMergeRequestPlanAction({
          artifactId: artifact.id,
          projectId: task.project.id,
          mergeRequestIid: task.mergeRequest?.iid ?? 45,
          action: "revise",
          source: "archive",
          actorUsername: "alice",
          feedback: "narrow rollout",
          gitlabNoteId: "2005",
          resultStatus: "queued",
          resultTaskId: "mr-revision-task-1",
        });
        const approvalAction = await store.createMergeRequestPlanAction({
          artifactId: artifact.id,
          projectId: task.project.id,
          mergeRequestIid: task.mergeRequest?.iid ?? 45,
          action: "approve",
          source: "gitlab",
          actorUsername: "bob",
          gitlabNoteId: "2006",
          resultStatus: "duplicate",
          resultTaskId: "mr-implementation-retry",
        });
        await store.createMergeRequestPlanAction({
          projectId: task.project.id,
          mergeRequestIid: 99,
          action: "status",
          source: "gitlab",
          resultStatus: "reported",
        });

        await expect(store.listMergeRequestPlanActions(task.project.id, task.mergeRequest?.iid ?? 45)).resolves.toEqual([
          revisionAction,
          approvalAction,
        ]);
      });
    });

    it("lists only pending issue and merge request plan artifacts with their tasks", async () => {
      await withStore(createStore, async (store) => {
        const issueTask = await store.createTask(createIssueInput());
        const approvedIssueTask = await store.createTask(createIssueInput({
          issue: { iid: 8, title: "Approved issue", state: "opened" },
          dedupeSuffix: "approved-issue",
        }));
        const mrTask = await store.createTask(createReviewInput({
          trigger: "MR_FIX_PLAN",
          headSha: "pending-head",
          generation: 3,
          dedupeSuffix: "pending-mr-plan",
        }));
        const pendingIssue = await store.createIssuePlanArtifact({
          id: "pending-issue-plan",
          taskId: issueTask.id,
          projectId: issueTask.project.id,
          issueIid: issueTask.issue?.iid ?? 7,
          planHash: "pending-issue-hash",
          sourcePath: "/tmp/pending-issue.md",
          sourceTokenHash: "pending-issue-token",
          publicSourceUrl: "https://robot.example/web/plans/pending-issue/source.md?token=secret",
          plannotatorUrl: "https://plannotator.example/a/pending-issue",
          plannotatorJson: { url: "https://plannotator.example/a/pending-issue" },
        });
        const approvedIssue = await store.createIssuePlanArtifact({
          id: "approved-issue-plan",
          taskId: approvedIssueTask.id,
          projectId: approvedIssueTask.project.id,
          issueIid: approvedIssueTask.issue?.iid ?? 8,
          planHash: "approved-issue-hash",
          sourcePath: "/tmp/approved-issue.md",
          sourceTokenHash: "approved-issue-token",
          publicSourceUrl: "https://robot.example/web/plans/approved/source.md?token=secret",
          plannotatorUrl: "https://plannotator.example/a/approved",
          plannotatorJson: { url: "https://plannotator.example/a/approved" },
        });
        await store.approveIssuePlanArtifact({
          artifactId: approvedIssue.id,
          approvalNoteId: "approved-note",
          approvedByUsername: "alice",
          implementationTaskId: "approved-task",
        });
        const staleMr = await store.createMergeRequestPlanArtifact({
          id: "stale-mr-plan",
          taskId: mrTask.id,
          projectId: mrTask.project.id,
          mergeRequestIid: mrTask.mergeRequest?.iid ?? 45,
          headSha: "pending-head",
          generation: 3,
          sourceBranch: "feature",
          targetBranch: "main",
          planHash: "stale-mr-hash",
          sourcePath: "/tmp/stale-mr.md",
          sourceTokenHash: "stale-mr-token",
          publicSourceUrl: "https://robot.example/web/plans/stale-mr/source.md?token=secret",
          plannotatorUrl: "https://plannotator.example/a/stale-mr",
          plannotatorJson: { url: "https://plannotator.example/a/stale-mr" },
        });
        const pendingMr = await store.createMergeRequestPlanArtifact({
          id: "pending-mr-plan",
          taskId: mrTask.id,
          projectId: mrTask.project.id,
          mergeRequestIid: mrTask.mergeRequest?.iid ?? 45,
          headSha: "pending-head",
          generation: 3,
          sourceBranch: "feature",
          targetBranch: "main",
          planHash: "pending-mr-hash",
          sourcePath: "/tmp/pending-mr.md",
          sourceTokenHash: "pending-mr-token",
          publicSourceUrl: "https://robot.example/web/plans/pending-mr/source.md?token=secret",
          plannotatorUrl: "https://plannotator.example/a/pending-mr",
          plannotatorJson: { url: "https://plannotator.example/a/pending-mr" },
        });

        const pending = await store.listPendingPlanArtifacts();

        expect(pending.map((item) => item.artifact.id)).toEqual(expect.arrayContaining([pendingIssue.id, pendingMr.id]));
        expect(pending.map((item) => item.artifact.id)).not.toContain(approvedIssue.id);
        expect(pending.map((item) => item.artifact.id)).not.toContain(staleMr.id);
        expect(pending.every((item) => item.artifact.approvalStatus === "PENDING")).toBe(true);
        expect(pending.find((item) => item.artifact.id === pendingIssue.id)).toMatchObject({
          type: "issue",
          task: { id: issueTask.id },
        });
        expect(pending.find((item) => item.artifact.id === pendingMr.id)).toMatchObject({
          type: "merge_request",
          task: { id: mrTask.id },
        });

        const { projectId, mergeRequestIid, headSha, generation } = pendingMr;
        const lifecycle = { projectId, mergeRequestIid, headSha, generation, status: "OPEN" as const,
          containerId: "", workspacePath: "" };
        const listed = async () => (await store.listPendingPlanArtifacts()).some(item => item.artifact.id === pendingMr.id);
        await store.upsertMergeRequestLifecycle({ ...lifecycle, headSha: "other-head" });
        expect(await listed()).toBe(false);
        await store.upsertMergeRequestLifecycle(lifecycle);
        expect(await listed()).toBe(true);
        await store.updateTask(mrTask.id, { status: "COMPLETED" });
        // Direct implementation must be strictly newer, even with millisecond timestamps.
        await new Promise(resolve => setTimeout(resolve, 5));
        const direct = await store.createTask(createReviewInput({
          trigger: "SLASH_FIX", headSha, generation, command: { kind: "fix", instruction: "apply", noPlan: true },
        }));
        await store.updateTask(direct.id, { status: "COMPLETED" });
        expect(await listed()).toBe(false);
        await store.updateTask(direct.id, { status: "FAILED" });
        expect(await listed()).toBe(true);
        await store.upsertMergeRequestLifecycle({ ...lifecycle, generation: generation + 1 });
        expect(await listed()).toBe(false);
      });
    });

    it.each(["docker", "substrate"] as const)("keeps superseded work out of the approval inbox after late events (%s)", async backend => {
      await withStore(createStore, async store => {
        const payload = backend === "substrate" ? { runnerSubstrateReview: true } : { runnerRoute: "docker" };
        const source = (name: string) => ({
          projectId: 123, planHash: name, sourcePath: `/tmp/${name}.md`, sourceTokenHash: `${name}-token`,
          publicSourceUrl: `https://robot.example/${name}`, plannotatorUrl: `https://plannotator.example/${name}`,
        });
        const publish = async (headSha: string) => {
          const task = await store.createTask(createReviewInput({ payload, trigger: "MR_FIX_PLAN", headSha, generation: 1 }));
          await store.updateTask(task.id, { status: "COMPLETED" });
          return store.createMergeRequestPlanArtifact({
            ...source(headSha), taskId: task.id, mergeRequestIid: 45, generation: 1, headSha, sourceBranch: "feature", targetBranch: "main",
          });
        };
        const pending = async () => (await store.listPendingPlanArtifacts()).map(item => item.artifact.id);
        const old = await publish("first");
        expect(await pending()).toEqual([old.id]);
        await new Promise(resolve => setTimeout(resolve, 5));
        const newer = await publish("next");
        expect(await pending()).toEqual([newer.id]);
        await store.supersedeMergeRequestPlanArtifact(newer.id);
        expect(await pending()).toEqual([]);
        await store.upsertMergeRequestLifecycle({ projectId: 123, mergeRequestIid: 45, headSha: old.headSha,
          generation: 1, status: "OPEN", containerId: "", workspacePath: "" });
        expect(await pending()).toEqual([]);
        expect(await store.getMergeRequestPlanArtifact(old.id)).toBeDefined();

        const plan = await store.createTask(createIssueInput({ payload }));
        await store.updateTask(plan.id, { status: "COMPLETED" });
        const issue = await store.createIssuePlanArtifact({ ...source("issue"), taskId: plan.id, issueIid: 7 });
        await new Promise(resolve => setTimeout(resolve, 5));
        const direct = createIssueInput({ trigger: "ISSUE_PLANNED_IMPLEMENTATION", payload });
        await store.createTask({ ...direct, project: { id: 456, pathWithNamespace: "group/other" } });
        expect(await pending()).toEqual([issue.id]);
        const attempt = await store.createTask(direct);
        expect(await pending()).toEqual([]);
        await store.updateTask(attempt.id, { status: "FAILED" });
        expect(await pending()).toEqual([issue.id]);
        const applied = await store.createTask(direct);
        await store.updateTask(applied.id, { status: "COMPLETED" });
        const failed = await store.createTask(direct);
        await store.updateTask(failed.id, { status: "FAILED" });
        expect(await pending()).toEqual([]);
        expect(await store.getIssuePlanArtifact(issue.id)).toBeDefined();
      });
    });

    it("lists only recoverable report retry work through the store contract", async () => {
      await withStore(createStore, async (store) => {
        const pending = await createClaimableReportRetry(store, {
          reportAttempts: 0,
          reportStatus: "PENDING",
          nextReportAt: undefined,
        });
        const dueRetry = await createClaimableReportRetry(store, {
          reportAttempts: 0,
          reportStatus: "RETRY_SCHEDULED",
          nextReportAt: new Date(60_000).toISOString(),
        });
        const sending = await createClaimableReportRetry(store, {
          reportAttempts: 0,
          reportStatus: "SENDING",
          nextReportAt: new Date(90_000).toISOString(),
        });
        const terminalNote = await createClaimableReportRetry(store, {
          reportAttempts: 0,
          reportStatus: undefined,
          nextReportAt: undefined,
        });
        await store.updateTask(terminalNote.id, {
          status: "CANCELLED",
          errorMessage: "Task cancelled",
          statusNoteId: "status-note-1",
          statusNoteState: "CREATED",
          reportStatus: undefined,
          reportAttempts: undefined,
          nextReportAt: undefined,
          lastReportError: undefined,
        });
        const terminalCreating = await createClaimableReportRetry(store, {
          reportAttempts: 0,
          reportStatus: undefined,
          nextReportAt: undefined,
        });
        await store.updateTask(terminalCreating.id, {
          status: "SUPERSEDED",
          errorMessage: "Task superseded",
          statusNoteState: "CREATING",
          reportStatus: undefined,
          reportAttempts: undefined,
          nextReportAt: undefined,
          lastReportError: undefined,
        });
        const reported = await createClaimableReportRetry(store, {
          reportAttempts: 0,
          reportStatus: "REPORTED",
          nextReportAt: undefined,
        });

        const recoverable = await store.listRecoverableReportTasks();

        expect(recoverable.map((task) => task.id)).toEqual([
          pending.id,
          terminalNote.id,
          terminalCreating.id,
          dueRetry.id,
          sending.id,
        ]);
        expect(recoverable.map((task) => task.id)).not.toContain(reported.id);
      });
    });

    it("claims report retries atomically through the store contract", async () => {
      await withStore(createStore, async (store) => {
        const nextReportAt = new Date(60_000).toISOString();
        const claimUntil = new Date(120_000).toISOString();
        const task = await createClaimableReportRetry(store, {
          reportAttempts: 1,
          nextReportAt,
        });

        const claimed = await store.claimReportRetry(task.id, 1, nextReportAt, claimUntil);
        expect(claimed?.reportStatus).toBe("SENDING");
        expect(claimed?.reportAttempts).toBe(1);
        expect(claimed?.nextReportAt).toBe(claimUntil);
        expect(claimed?.lastReportError).toBe("report send in progress");

        const claimedState = await store.getTask(task.id);
        await expect(store.claimReportRetry(task.id, 1, nextReportAt, new Date(180_000).toISOString())).resolves.toBeUndefined();
        expect(await store.getTask(task.id)).toEqual(claimedState);

        const staleAttemptTask = await createClaimableReportRetry(store, {
          reportAttempts: 2,
          nextReportAt,
        });
        const staleAttemptState = await store.getTask(staleAttemptTask.id);
        await expect(store.claimReportRetry(staleAttemptTask.id, 1, nextReportAt, claimUntil)).resolves.toBeUndefined();
        expect(await store.getTask(staleAttemptTask.id)).toEqual(staleAttemptState);

        const staleTimeTask = await createClaimableReportRetry(store, {
          reportAttempts: 1,
          nextReportAt,
        });
        const staleTimeState = await store.getTask(staleTimeTask.id);
        await expect(
          store.claimReportRetry(staleTimeTask.id, 1, new Date(30_000).toISOString(), claimUntil),
        ).resolves.toBeUndefined();
        expect(await store.getTask(staleTimeTask.id)).toEqual(staleTimeState);

        const pendingReportTask = await createClaimableReportRetry(store, {
          reportAttempts: 0,
          nextReportAt: undefined,
          reportStatus: "PENDING",
        });
        const claimedPendingReport = await store.claimReportRetry(pendingReportTask.id, 0, "", claimUntil);
        expect(claimedPendingReport?.reportStatus).toBe("SENDING");
        expect(claimedPendingReport?.nextReportAt).toBe(claimUntil);
        expect(claimedPendingReport?.lastReportError).toBe("report send in progress");

        const terminalTask = await createClaimableReportRetry(store, {
          reportAttempts: 1,
          nextReportAt,
          reportStatus: "FAILED_FINAL",
        });
        const terminalState = await store.getTask(terminalTask.id);
        await expect(store.claimReportRetry(terminalTask.id, 1, nextReportAt, claimUntil)).resolves.toBeUndefined();
        expect(await store.getTask(terminalTask.id)).toEqual(terminalState);
      });
    });

    it("updates report state only while the report claim token still matches", async () => {
      await withStore(createStore, async (store) => {
        const nextReportAt = new Date(60_000).toISOString();
        const claimUntil = new Date(120_000).toISOString();
        const task = await createClaimableReportRetry(store, {
          reportAttempts: 1,
          nextReportAt,
        });

        const claimed = await store.claimReportRetry(task.id, 1, nextReportAt, claimUntil);
        expect(claimed?.reportStatus).toBe("SENDING");
        const claimedState = await store.getTask(task.id);

        await expect(store.updateTaskIfReportState({
          id: task.id,
          reportStatus: "SENDING",
          reportAttempts: 1,
          nextReportAt,
          patch: {
            reportStatus: "REPORTED",
            nextReportAt: undefined,
            lastReportError: undefined,
          },
        })).resolves.toBeUndefined();
        expect(await store.getTask(task.id)).toEqual(claimedState);

        const reported = await store.updateTaskIfReportState({
          id: task.id,
          reportStatus: "SENDING",
          reportAttempts: 1,
          nextReportAt: claimUntil,
          patch: {
            reportStatus: "REPORTED",
            reportAttempts: 2,
            nextReportAt: undefined,
            lastReportError: undefined,
          },
        });
        expect(reported?.reportStatus).toBe("REPORTED");
        expect(reported?.reportAttempts).toBe(2);
        expect(reported?.nextReportAt).toBeUndefined();

        await expect(store.updateTaskIfReportState({
          id: task.id,
          reportStatus: "SENDING",
          reportAttempts: 1,
          nextReportAt: claimUntil,
          patch: {
            reportStatus: "FAILED_FINAL",
            nextReportAt: undefined,
          },
        })).resolves.toBeUndefined();
        expect((await store.getTask(task.id))?.reportStatus).toBe("REPORTED");
      });
    });

    it("round-trips a stamped run preference through the payload Json column (#82 P1b-6)", async () => {
      await withStore(createStore, async (store) => {
        const task = await store.createTask(createReviewInput({ headSha: "pref-roundtrip" }));
        const claimed = await store.claimProcessTask({
          taskId: task.id,
          runOwner: "worker-a",
          claimUntil: processClaimUntil,
          workerPhase: "EXECUTING",
          now: processClaimAt,
        });
        expect(claimed?.status).toBe("RUNNING");

        const preference = {
          model: { value: "row-model", source: "project", ref: "123" },
          // No `ref`: the layer carries no reference worth showing, and the
          // Json column must not materialise the key as null on the way back.
          effort: { value: "high", source: "user" },
        } as const;
        const stamped = await store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", "worker-a", {
          payload: mergeProviderResolvedPayload(task.payload, { provider: "default" }, { preference }),
        });
        expect(providerResolvedFromTask({ payload: stamped?.payload })?.preference).toEqual(preference);

        const reloaded = await store.getTask(task.id);
        expect(providerResolvedFromTask({ payload: reloaded?.payload })?.preference).toEqual(preference);
        expect(
          "ref" in (providerResolvedFromTask({ payload: reloaded?.payload })?.preference?.effort ?? {}),
        ).toBe(false);
      });
    });

    it("claims process tasks with worker leases and ignores duplicate delivery", async () => {
      await withStore(createStore, async (store) => {
        const task = await store.createTask(createReviewInput({ headSha: "claim-process" }));

        const claimed = await store.claimProcessTask({
          taskId: task.id,
          runOwner: "worker-a",
          claimUntil: processClaimUntil,
          workerPhase: "PREPARING",
          now: processClaimAt,
        });

        expect(claimed?.status).toBe("RUNNING");
        expect(claimed?.startedAt).toBe(processClaimAt);
        expect(claimed?.runOwner).toBe("worker-a");
        expect(claimed?.runClaimUntil).toBe(processClaimUntil);
        expect(claimed?.workerPhase).toBe("PREPARING");

        const claimedState = await store.getTask(task.id);
        await expect(store.claimProcessTask({
          taskId: task.id,
          runOwner: "worker-b",
          claimUntil: new Date(220_000).toISOString(),
          workerPhase: "PREPARING",
          now: new Date(120_000).toISOString(),
        })).resolves.toBeUndefined();
        expect(await store.getTask(task.id)).toEqual(claimedState);
      });
    });

    it.each(["inherited", "different workspace", "already pinned", "saved Docker route"])(
      "isolates only an inherited Docker location on the first native MR claim (%s)", async scenario => {
        await withStore(createStore, async store => {
          const input = createReviewInput({ trigger: "MR_FIX_PLAN", generation: 2,
            payload: scenario === "already pinned" ? { runnerSubstrateReview: true }
              : scenario === "saved Docker route" ? { runnerRoute: "docker" } : {} });
          const docker = { containerId: input.containerId!, workspacePath: input.workspacePath! };
          await store.upsertMergeRequestLifecycle({
            projectId: 123, mergeRequestIid: 45, generation: 2, status: "OPEN", headSha: input.headSha, ...docker,
          });
          const task = await store.createTask({ ...input,
            workspacePath: scenario === "different workspace" ? "/tmp/other" : docker.workspacePath });
          const claim = await store.claimProcessTask({
            taskId: task.id, runOwner: "native", workerPhase: "PREPARING", substrateReview: true,
            now: processClaimAt, claimUntil: processClaimUntil,
          });
          if (scenario === "saved Docker route") expect(claim).toBeUndefined();
          else expect(claim?.payload).toMatchObject({ runnerSubstrateReview: true });
          expect(await store.getTask(task.id)).toMatchObject(scenario === "inherited"
            ? { containerId: "", workspacePath: "" } : { containerId: task.containerId, workspacePath: task.workspacePath });
          expect(await store.getMergeRequestLifecycle(123, 45)).toMatchObject(docker);
        });
      },
    );

    it("does not claim pending process tasks before processAfter", async () => {
      await withStore(createStore, async (store) => {
        const task = await store.createTask(createReviewInput({
          headSha: "claim-process-delayed",
          processAfter: new Date(120_000).toISOString(),
        }));

        await expect(store.claimProcessTask({
          taskId: task.id,
          runOwner: "worker-early",
          claimUntil: processClaimUntil,
          workerPhase: "PREPARING",
          now: new Date(100_000).toISOString(),
        })).resolves.toBeUndefined();

        const claimed = await store.claimProcessTask({
          taskId: task.id,
          runOwner: "worker-due",
          claimUntil: new Date(220_000).toISOString(),
          workerPhase: "PREPARING",
          now: new Date(120_000).toISOString(),
        });

        expect(claimed).toMatchObject({
          id: task.id,
          status: "RUNNING",
          runOwner: "worker-due",
        });
      });
    });

    it("preserves the first language choice and browser opt-out under a stale claimant's new lease", async () => {
      await withStore(createStore, async store => {
        const task = await store.createTask(createReviewInput({ payload: {
          object_kind: "merge_request", taskPromptLanguage: { taskId: "another-task", value: "en" },
        } }));
        const claim = { taskId: task.id, workerPhase: "PREPARING", substrateReview: true } as const;
        await store.claimProcessTask({ ...claim, runOwner: "worker-a", promptLanguage: "none", reviewBrowserOff: true,
          claimUntil: expiredProcessClaimUntil, now: new Date(40_000).toISOString() });
        const recovered = await store.claimProcessTask({ ...claim, runOwner: "worker-b", promptLanguage: "zh-CN", reviewBrowserOff: false,
          claimUntil: processClaimUntil, now: processClaimAt });
        expect(recovered?.payload).toMatchObject({
          object_kind: "merge_request", runnerSubstrateReview: true, taskPromptLanguage: { taskId: task.id, value: "none" },
          reviewBrowserOffTaskId: task.id,
        });
        const retry = await store.createTask(createReviewInput({ dedupeSuffix: "retry", retryPromptLanguage: "none", retryReviewBrowserOff: true }));
        expect(retry.id).not.toBe(task.id);
        expect(retry.payload).toMatchObject({ taskPromptLanguage: { taskId: retry.id, value: "none" }, reviewBrowserOffTaskId: retry.id });
      });
    });

    it("reclaims expired running process tasks with a fresh owner lease", async () => {
      await withStore(createStore, async (store) => {
        const task = await store.createTask(createReviewInput({ headSha: "reclaim-expired-process" }));
        await store.claimProcessTask({
          taskId: task.id,
          runOwner: "worker-a",
          claimUntil: expiredProcessClaimUntil,
          workerPhase: "EXECUTING",
          now: new Date(40_000).toISOString(),
        });

        const reclaimed = await store.claimProcessTask({
          taskId: task.id,
          runOwner: "worker-b",
          claimUntil: new Date(220_000).toISOString(),
          workerPhase: "PREPARING",
          now: new Date(100_000).toISOString(),
        });

        expect(reclaimed?.status).toBe("RUNNING");
        expect(reclaimed?.startedAt).toBe(new Date(40_000).toISOString());
        expect(reclaimed?.runOwner).toBe("worker-b");
        expect(reclaimed?.runClaimUntil).toBe(new Date(220_000).toISOString());
        expect(reclaimed?.workerPhase).toBe("PREPARING");

        const reclaimedState = await store.getTask(task.id);
        await expect(store.claimProcessTask({
          taskId: task.id,
          runOwner: "worker-c",
          claimUntil: new Date(230_000).toISOString(),
          workerPhase: "PREPARING",
          now: new Date(120_000).toISOString(),
        })).resolves.toBeUndefined();
        expect(await store.getTask(task.id)).toEqual(reclaimedState);
      });
    });

    it("reclaims legacy running process tasks that predate owner leases", async () => {
      await withStore(createStore, async (store) => {
        const task = await store.createTask(createReviewInput({ headSha: "reclaim-legacy-running-process" }));
        await store.updateTask(task.id, {
          status: "RUNNING",
          startedAt: new Date(40_000).toISOString(),
        });

        const reclaimed = await store.claimProcessTask({
          taskId: task.id,
          runOwner: "worker-b",
          claimUntil: new Date(220_000).toISOString(),
          workerPhase: "PREPARING",
          now: new Date(100_000).toISOString(),
        });

        expect(reclaimed?.status).toBe("RUNNING");
        expect(reclaimed?.startedAt).toBe(new Date(40_000).toISOString());
        expect(reclaimed?.runOwner).toBe("worker-b");
        expect(reclaimed?.runClaimUntil).toBe(new Date(220_000).toISOString());
        expect(reclaimed?.workerPhase).toBe("PREPARING");
      });
    });

    it("lists pending and expired running process tasks as recoverable outbox markers", async () => {
      await withStore(createStore, async (store) => {
        const pending = await store.createTask(createReviewInput({ headSha: "recover-pending" }));
        const freshRunning = await store.createTask(createReviewInput({ headSha: "recover-fresh" }));
        const expiredRunning = await store.createTask(createReviewInput({ headSha: "recover-expired" }));
        const legacyRunning = await store.createTask(createReviewInput({ headSha: "recover-legacy-running" }));
        const completed = await store.createTask(createReviewInput({ headSha: "recover-completed" }));

        await store.claimProcessTask({
          taskId: freshRunning.id,
          runOwner: "worker-fresh",
          claimUntil: new Date(220_000).toISOString(),
          workerPhase: "EXECUTING",
          now: processClaimAt,
        });
        await store.claimProcessTask({
          taskId: expiredRunning.id,
          runOwner: "worker-expired",
          claimUntil: expiredProcessClaimUntil,
          workerPhase: "EXECUTING",
          now: new Date(40_000).toISOString(),
        });
        await store.updateTask(completed.id, {
          status: "COMPLETED",
          completedAt: new Date(110_000).toISOString(),
        });
        await store.updateTask(legacyRunning.id, {
          status: "RUNNING",
          startedAt: new Date(30_000).toISOString(),
        });

        const recoverable = await store.listRecoverableProcessTasks(new Date(100_000).toISOString());

        expect(recoverable.map((item) => item.id)).toEqual([expiredRunning.id, legacyRunning.id, pending.id]);
        expect(recoverable.map((item) => item.status)).toEqual(["RUNNING", "RUNNING", "PENDING"]);
        expect(recoverable.map((item) => item.workerPhase)).toEqual(["EXECUTING", undefined, undefined]);
      });
    });

    it("excludes session command control tasks from process recovery", async () => {
      await withStore(createStore, async (store) => {
        const recoverableSlash = await store.createTask(createReviewInput({ headSha: "recover-slash" }));
        const sessionOpen = await store.createTask(createReviewInput({
          trigger: "SESSION_OPEN",
          headSha: "session-open",
          command: { kind: "session", action: "open" },
        }));
        const sessionClose = await store.createTask(createReviewInput({
          trigger: "SESSION_CLOSE",
          headSha: "session-close",
          command: { kind: "session", action: "close" },
        }));

        const recoverable = await store.listRecoverableProcessTasks(new Date(100_000).toISOString());

        expect(recoverable.map((task) => task.id)).toContain(recoverableSlash.id);
        expect(recoverable.map((task) => task.id)).not.toContain(sessionOpen.id);
        expect(recoverable.map((task) => task.id)).not.toContain(sessionClose.id);
      });
    });

    it("keeps logs, sessions, and skills accessible through the store contract", async () => {
      await withStore(createStore, async (store) => {
        const task = await store.createTask(createReviewInput());

        const log = await store.addLog(task.id, "system", "queued");
        await expect(store.getLogs(task.id)).resolves.toEqual([log]);

        const expiresAt = new Date(Date.now() + 60_000).toISOString();
        const session = await store.createSession(task.id, "codex", "hashed-token", expiresAt, {
          containerId: "ci-agent-mr-123-45",
          workspacePath: "/tmp/ci-agent/group/project/mr-45",
        });
        await expect(store.getSession(task.id)).resolves.toEqual(session);
        expect(session).toMatchObject({
          containerId: "ci-agent-mr-123-45",
          workspacePath: "/tmp/ci-agent/group/project/mr-45",
        });
        await expect(store.bindSessionUser(task.id, 1, "alice")).resolves.toMatchObject({
          gitlabUserId: 1,
          gitlabUsername: "alice",
        });
        await expect(store.setSessionAttachToken(task.id, "cli-token", 1, expiresAt)).resolves.toBeDefined();
        expect((await store.closeSession(task.id))?.status).toBe("CLOSED");

        const reopened = await store.createSession(task.id, "codex", undefined, expiresAt);
        await expect(store.getSession(task.id)).resolves.toEqual(reopened);
        expect(reopened.containerId).toBeUndefined();
        expect(reopened.workspacePath).toBeUndefined();
        expect(reopened.attachTokenHash).toBeUndefined();
        expect(reopened.attachTokenUserId).toBeUndefined();
        expect(reopened.attachTokenExpiresAt).toBeUndefined();
        expect(reopened.gitlabUserId).toBeUndefined();
        expect(reopened.gitlabUsername).toBeUndefined();
        await expect(store.bindSessionUser(task.id, 2, "bob")).resolves.toMatchObject({
          gitlabUserId: 2,
          gitlabUsername: "bob",
        });
        expect((await store.closeSession(task.id))?.status).toBe("CLOSED");

        const skills = [
          {
            id: "skill-1",
            taskId: task.id,
            name: "review-style",
            source: "global" as const,
            contentHash: "hash",
            content: "Use concise findings.",
            createdAt: new Date(0).toISOString(),
          },
        ];
        await store.setSkills(task.id, skills);
        await expect(store.getSkills(task.id)).resolves.toEqual(skills);
      });
    });

    it("persists idempotent token increments across context reuse", async () => {
      await withStore(createStore, async (store) => {
        const previous = await store.createTask(createReviewInput({ headSha: "token-previous" }));
        const current = await store.createTask(createReviewInput({
          headSha: "token-current",
          payload: {
            runnerContextReuse: {
              inheritContext: true,
              target: "mr_fix_plan",
              previous: { source: "task", taskId: previous.id },
            },
          },
        }));
        await store.addLog(previous.id, "stdout", `${JSON.stringify({
          type: "turn.completed",
          thread_id: "thread-1",
          usage: { input_tokens: 100, output_tokens: 40, total_tokens: 140 },
        })}\n`);
        await store.addLog(current.id, "stdout", `${JSON.stringify({
          type: "turn.completed",
          thread_id: "thread-1",
          usage: { input_tokens: 130, output_tokens: 55, total_tokens: 185 },
        })}\n`);

        const beforeBackfill = await store.listTokenUsageEvents(
          "1970-01-01T00:00:00.000Z",
          "2100-01-01T00:00:00.000Z",
        );
        expect(beforeBackfill.map(({ totalTokens }) => totalTokens)).toEqual([140, 45]);
        await expect(store.backfillTokenUsage()).resolves.toBe(0);
        await expect(store.backfillTokenUsage()).resolves.toBe(0);
        await expect(store.listTokenUsageEvents(
          "1970-01-01T00:00:00.000Z",
          "2100-01-01T00:00:00.000Z",
        )).resolves.toEqual(beforeBackfill);
      });
    });

    it("keeps the charged user and credential per event, including separate embedding calls on the same task", async () => {
      await withStore(createStore, async (store) => {
        const task = await store.createTask(createReviewInput({
          triggerActor: { gitlabUserId: 11, username: "trigger" },
          approvalActor: { gitlabUserId: 12, username: "approver" },
          payload: { providerResolved: { actual: "custom", credentialId: "review" } },
        }));
        const frame = (session_id: string, total: number) => JSON.stringify({
          session_id, credentialId: "from-stdout",
          usage: { prompt_tokens: total, completion_tokens: 0, total_tokens: total },
        }) + "\n";
        await store.addLog(task.id, "stdout", frame("review", 23), { credentialId: "not-an-embedding" });
        await store.addLog(task.id, "system", tokenUsagePhaseLog(PROFILE_EMBEDDING_TOKEN_PHASE));
        await store.addLog(task.id, "stdout", frame("vector", 5), { credentialId: "embedding" });
        await store.addLog(task.id, "stdout", frame("unknown", 3));
        await store.addLog(task.id, "system", tokenUsagePhaseLog(undefined));
        await store.updateTask(task.id, { payload: { providerResolved: { actual: "custom", credentialId: "later" } } });

        const range = ["1970-01-01T00:00:00.000Z", "2100-01-01T00:00:00.000Z"] as const;
        const visible = await store.listTokenUsageEvents(...range, { projectId: task.project.id });
        expect(visible).toHaveLength(3);
        for (const event of visible) {
          expect(event).not.toHaveProperty("credentialId");
          expect(event).not.toHaveProperty("usageActorGitlabUserId");
        }
        const review = { credentialId: "review", projectId: task.project.id };
        expect(await store.listTokenUsageEvents(...range, review)).toMatchObject([
          { credentialId: "review", usageActorGitlabUserId: 12, triggerActorUsername: "trigger", totalTokens: 23 },
        ]);
        expect(await store.listTokenUsageEvents(...range, { credentialId: "embedding" })).toMatchObject([
          { credentialId: "embedding", usageActorGitlabUserId: 12, totalTokens: 5 },
        ]);
        const launch = { ...review, taskId: task.id, source: "system", result: "ok", action: "credential_used" } as const;
        await store.createAuditEvent({ ...launch, projectId: task.project.id + 1 });
        await store.createAuditEvent({ ...launch, action: "credential_denied" });
        expect(await store.listTokenUsageEvents(...range, review)).toHaveLength(1);
        await store.createAuditEvent(launch);
        await store.createAuditEvent(launch);
        const withLegacy = await store.listTokenUsageEvents(...range, review);
        expect(withLegacy.map(row => row.totalTokens).sort((a, b) => a - b)).toEqual([3, 23]);
        expect(await store.listTokenUsageEvents(...range, { ...review, projectId: task.project.id + 1 })).toEqual([]);
      });
    });

    it("counts a plan question response once for the asking user without changing the finished task", async () => {
      await withStore(createStore, async store => {
        const task = await store.createTask(createIssueInput({
          triggerActor: { gitlabUserId: 11, username: "planner" },
          payload: { providerResolved: { actual: "custom", credentialId: "original" } },
        }));
        await store.updateTask(task.id, { status: "COMPLETED", completedAt: new Date().toISOString() });
        const usage = {
          taskId: task.id, project: task.project, credentialId: "current", usageActorGitlabUserId: 12,
          model: "fixture", responseId: "resp_synthetic_ask", inputTokens: 10, outputTokens: 5,
          cachedInputTokens: 2, totalTokens: 15,
        };
        await store.recordPlanQuestionUsage(usage);
        await store.recordPlanQuestionUsage(usage);
        const range = ["1970-01-01T00:00:00.000Z", "2100-01-01T00:00:00.000Z"] as const;
        const rows = await store.listTokenUsageEvents(...range, { credentialId: "current" });
        expect(rows).toMatchObject([{
          taskId: task.id, credentialId: "current", usageActorGitlabUserId: 12, phase: "plan_question",
          totalTokens: 15, inputTokens: 10, outputTokens: 5, cachedInputTokens: 2,
        }]);
        expect(JSON.stringify(rows)).not.toContain(usage.responseId);
        expect(await store.listTokenUsageEvents(...range, { credentialId: "original" })).toEqual([]);
        expect(await store.listTokenUsageEvents(...range, { projectId: task.project.id })).toEqual([]);
        expect(await store.listTaskUsageSamples(task.project.id, task.id)).toEqual([]);
        expect(await store.getLogs(task.id)).toEqual([]);
        expect((await store.getTask(task.id))?.status).toBe("COMPLETED");
      });
    });

    it("tags the token events between two phase markers with their phase (review-view-design §15.4)", async () => {
      await withStore(createStore, async (store) => {
        const task = await store.createTask(createReviewInput({ headSha: "token-phase" }));
        const frame = (total: number) => `${JSON.stringify({
          type: "turn.completed",
          thread_id: "thread-phase",
          usage: { input_tokens: total - 10, output_tokens: 10, total_tokens: total },
        })}\n`;
        await store.addLog(task.id, "stdout", frame(100));
        await store.addLog(task.id, "system", tokenUsagePhaseLog(REVIEW_VIEW_COMPARE_TOKEN_PHASE));
        await store.addLog(task.id, "stdout", frame(130));
        // An agent printing the marker on stdout cannot move itself into another phase.
        await store.addLog(task.id, "stdout", `${tokenUsagePhaseLog(undefined)}\n`);
        await store.addLog(task.id, "stdout", frame(150));
        await store.addLog(task.id, "system", tokenUsagePhaseLog(undefined));
        await store.addLog(task.id, "stdout", frame(160));

        const events = await store.listTokenUsageEvents("1970-01-01T00:00:00.000Z", "2100-01-01T00:00:00.000Z");
        expect(events.map(({ totalTokens, phase }) => [totalTokens, phase ?? null])).toEqual([
          [100, null],
          [30, REVIEW_VIEW_COMPARE_TOKEN_PHASE],
          [20, REVIEW_VIEW_COMPARE_TOKEN_PHASE],
          [10, null],
        ]);
      });
    });

    it("retains the task and log of an open terminal past task expiry until close", async () => {
      await withStore(createStore, async (store) => {
        const task = await store.createTask(createReviewInput({ headSha: "terminal-held" }));
        await store.updateTask(task.id, { status: "COMPLETED", completedAt: new Date(1_000).toISOString() });
        const log = await store.addLog(task.id, "system", "terminal host");
        const session = await store.createSession(task.id, "codex", undefined, new Date(Date.now() + 60_000).toISOString());
        const cutoff = new Date(500_000).toISOString();
        const sweep = () => store.applyRetention({
          terminalTaskCompletedBefore: cutoff, closedLifecycleClosedBefore: cutoff,
          closedSessionExpiredBefore: cutoff, promptTextCreatedBefore: cutoff, maxLogsPerTask: 100,
        });
        expect(await sweep()).toMatchObject({ terminalTasksDeleted: 0, sessionsDeleted: 0 });
        expect(await store.getTask(task.id)).toMatchObject({ status: "COMPLETED" });
        expect(await store.getSession(task.id)).toEqual(session);
        expect(await store.getLogs(task.id)).toEqual([log]);
        await store.closeSession(task.id, session.id);
        expect(await sweep()).toMatchObject({ terminalTasksDeleted: 1, sessionsDeleted: 1 });
        expect(await store.getTask(task.id)).toBeUndefined();
        expect(await store.getSession(task.id)).toBeUndefined();
      });
    });

    it("keeps context-reuse deltas after the predecessor is retention-deleted", async () => {
      await withStore(createStore, async (store) => {
        const previous = await store.createTask(createReviewInput({ headSha: "token-prev-retained" }));
        await store.addLog(previous.id, "stdout", `${JSON.stringify({
          type: "turn.completed",
          thread_id: "thread-reuse",
          usage: { input_tokens: 100, output_tokens: 40, total_tokens: 140 },
        })}\n`);
        // Predecessor finishes and is pruned by retention BEFORE the continuation
        // task is created and ingests its own logs.
        await store.updateTask(previous.id, {
          status: "COMPLETED",
          completedAt: new Date(1_000).toISOString(),
        });
        const current = await store.createTask(createReviewInput({
          headSha: "token-current-retained",
          payload: {
            runnerContextReuse: {
              inheritContext: true,
              target: "mr_fix_plan",
              previous: { source: "task", taskId: previous.id },
            },
          },
        }));
        await store.applyRetention({
          terminalTaskCompletedBefore: new Date(500_000).toISOString(),
          closedLifecycleClosedBefore: new Date(500_000).toISOString(),
          closedSessionExpiredBefore: new Date(500_000).toISOString(),
          promptTextCreatedBefore: new Date(0).toISOString(),
          maxLogsPerTask: 1_000,
        });
        expect(await store.getTask(previous.id)).toBeUndefined();

        await store.addLog(current.id, "stdout", `${JSON.stringify({
          type: "turn.completed",
          thread_id: "thread-reuse",
          usage: { input_tokens: 130, output_tokens: 55, total_tokens: 185 },
        })}\n`);

        // The predecessor's own event survives retention (TokenUsageEvent has no
        // FK to Task), and the continuation records only its delta (185 - 140 =
        // 45), not the full cumulative 185 — no double-counting despite the
        // predecessor's ingest state being pruned.
        const events = await store.listTokenUsageEvents(
          "1970-01-01T00:00:00.000Z",
          "2100-01-01T00:00:00.000Z",
        );
        const byTask = new Map(events.map((event) => [event.taskId, event.totalTokens]));
        expect(events).toHaveLength(2);
        expect(byTask.get(previous.id)).toBe(140);
        expect(byTask.get(current.id)).toBe(45);
      });
    });

    it("stores, reads, idempotently revokes and sweeps proxy task tokens", async () => {
      await withStore(createStore, async (store) => {
        const created = await store.createProxyTaskToken({
          tokenHash: "hash-live",
          taskId: "task-1",
          credentialId: "cred-1",
          containerId: "container-1",
          expiresAt: new Date(900_000).toISOString(),
        });
        expect(created).toMatchObject({
          tokenHash: "hash-live",
          taskId: "task-1",
          credentialId: "cred-1",
          containerId: "container-1",
        });
        expect(created.revokedAt).toBeUndefined();
        expect(await store.getProxyTaskToken("hash-live")).toMatchObject({ credentialId: "cred-1" });
        expect(await store.getProxyTaskToken("hash-missing")).toBeUndefined();

        await store.createProxyTaskToken({
          tokenHash: "hash-same-credential",
          taskId: "task-2",
          credentialId: "cred-1",
          expiresAt: new Date(900_000).toISOString(),
        });
        await store.createProxyTaskToken({
          tokenHash: "hash-other-credential",
          taskId: "task-3",
          credentialId: "cred-2",
          expiresAt: new Date(900_000).toISOString(),
        });

        expect(await store.revokeProxyTaskTokens({ taskId: "task-1" })).toBe(1);
        // Revoking twice is the NORMAL case (cancel then task-finish), so the
        // second call must report zero rather than move the timestamp or throw.
        expect(await store.revokeProxyTaskTokens({ taskId: "task-1" })).toBe(0);
        expect((await store.getProxyTaskToken("hash-live"))?.revokedAt).toBeDefined();

        expect(await store.revokeProxyTaskTokens({ credentialId: "cred-1" })).toBe(1);
        expect((await store.getProxyTaskToken("hash-other-credential"))?.revokedAt).toBeUndefined();

        // Only rows whose expiresAt is older than the cutoff go; a revoked row
        // that has not yet expired stays, so both kinds of token get the same
        // retention window measured from expiry.
        await store.createProxyTaskToken({
          tokenHash: "hash-long-expired",
          taskId: "task-4",
          credentialId: "cred-3",
          expiresAt: new Date(1_000).toISOString(),
        });
        const swept = await store.applyRetention({
          terminalTaskCompletedBefore: new Date(0).toISOString(),
          closedLifecycleClosedBefore: new Date(0).toISOString(),
          closedSessionExpiredBefore: new Date(0).toISOString(),
          promptTextCreatedBefore: new Date(0).toISOString(),
          maxLogsPerTask: 1_000,
          proxyTaskTokenExpiredBefore: new Date(500_000).toISOString(),
        });
        expect(swept.proxyTaskTokensDeleted).toBe(1);
        expect(await store.getProxyTaskToken("hash-long-expired")).toBeUndefined();
        expect(await store.getProxyTaskToken("hash-live")).toBeDefined();
      });
    });

    it("scopes proxy task token revocation by Session and exact hash", async () => {
      await withStore(createStore, async (store) => {
        const expiresAt = new Date(Date.now() + 60_000).toISOString();
        await store.createProxyTaskToken({ tokenHash: "hash-business", taskId: "task-s", credentialId: "cred-s", expiresAt });
        const scoped = await store.createProxyTaskToken({ tokenHash: "hash-session-a", taskId: "task-s", credentialId: "cred-s",
          sessionId: "session-a", gitlabUserId: 7, expiresAt });
        await store.createProxyTaskToken({ tokenHash: "hash-session-b", taskId: "task-s", credentialId: "cred-s",
          sessionId: "session-a", gitlabUserId: 7, expiresAt });
        expect(scoped).toMatchObject({ sessionId: "session-a", gitlabUserId: 7 });
        expect(await store.getProxyTaskToken("hash-business")).not.toHaveProperty("sessionId");

        // Without sessionId the task filter keeps its business-token meaning.
        expect(await store.revokeProxyTaskTokens({ taskId: "task-s" })).toBe(1);
        expect((await store.getProxyTaskToken("hash-session-a"))?.revokedAt).toBeUndefined();
        expect(await store.revokeProxyTaskTokens({ tokenHash: "hash-session-b" })).toBe(1);
        expect((await store.getProxyTaskToken("hash-session-a"))?.revokedAt).toBeUndefined();
        expect(await store.revokeProxyTaskTokens({ taskId: "task-s", sessionId: "session-a" })).toBe(1);
        expect((await store.getProxyTaskToken("hash-session-a"))?.revokedAt).toBeDefined();

        await store.createProxyTaskToken({ tokenHash: "hash-business-2", taskId: "task-t", credentialId: "cred-t", expiresAt });
        await store.createProxyTaskToken({ tokenHash: "hash-session-2", taskId: "task-t", credentialId: "cred-t",
          sessionId: "session-t", gitlabUserId: 8, expiresAt });
        expect(await store.revokeProxyTaskTokens({ credentialId: "cred-t" })).toBe(2);
      });
    });

    it("resolves the latest open MR session and closes expired or startup-open sessions", async () => {
      await withStore(createStore, async (store) => {
        const sessionStore = store as SessionLookupTaskStore;
        vi.useFakeTimers();
        try {
          const base = new Date("2026-06-17T00:00:00.000Z");
          vi.setSystemTime(base);
          const older = await store.createTask(createReviewInput({ headSha: "session-old" }));
          await store.createSession(older.id, "codex", "old-hash", "2026-06-17T02:00:00.000Z");

          vi.setSystemTime(new Date("2026-06-17T00:00:01.000Z"));
          const latest = await store.createTask(createReviewInput({ headSha: "session-latest" }));
          await store.createSession(latest.id, "claude", "latest-hash", "2026-06-17T02:00:00.000Z");

          vi.setSystemTime(new Date("2026-06-17T00:00:02.000Z"));
          const expired = await store.createTask(createReviewInput({ headSha: "session-expired" }));
          const expiringSession = await store.createSession(expired.id, "codex", "expired-hash", "2026-06-17T00:10:00.000Z");

          vi.setSystemTime(new Date("2026-06-17T00:00:03.000Z"));
          const closed = await store.createTask(createReviewInput({ headSha: "session-closed" }));
          await store.createSession(closed.id, "codex", "closed-hash", "2026-06-17T02:00:00.000Z");
          await store.closeSession(closed.id);

          vi.setSystemTime(new Date("2026-06-17T00:00:04.000Z"));
          const otherMr = await store.createTask(createReviewInput({
            headSha: "session-other-mr",
            mergeRequest: {
              iid: 46,
              title: "Other MR",
              sourceBranch: "feature-2",
              targetBranch: "main",
            },
          }));
          await store.createSession(otherMr.id, "opencode", "other-hash", "2026-06-17T02:00:00.000Z");

          const now = "2026-06-17T00:30:00.000Z";
          await expect(sessionStore.resolveLatestOpenMergeRequestSession(123, 45, now)).resolves.toMatchObject({
            task: { id: latest.id },
            session: { taskId: latest.id, attachTokenHash: "latest-hash", status: "OPEN" },
          });
          await expect(sessionStore.resolveLatestOpenMergeRequestSession(123, 99, now)).resolves.toBeUndefined();

          await expect(sessionStore.closeExpiredOpenSessions(now)).resolves.toEqual([
            { id: expiringSession.id, taskId: expired.id, expiresAt: expiringSession.expiresAt, createdAt: expiringSession.createdAt },
          ]);
          await expect(store.getSession(expired.id)).resolves.toMatchObject({ status: "CLOSED" });
          await expect(store.listAuditEvents({ taskId: expired.id, actions: ["session_close"] })).resolves.toEqual([
            expect.objectContaining({ taskId: expired.id, action: "session_close", source: "system", result: "expired",
              detail: JSON.stringify({ sessionId: expiringSession.id, openedAt: expiringSession.createdAt, expiresAt: expiringSession.expiresAt, via: "sweep" }) }),
          ]);
          await expect(store.listAuditEvents({ taskId: closed.id, actions: ["session_close"] })).resolves.toEqual([]);

          const offline = await store.createTask(createReviewInput({ headSha: "session-expired-offline" }));
          const offlineSession = await store.createSession(offline.id, "codex", undefined, "2026-06-17T00:12:00.000Z");
          const startupClosed = await sessionStore.closeOpenSessions(now);
          expect(new Set(startupClosed)).toEqual(new Set([older.id, latest.id, otherMr.id, offline.id]));
          await expect(store.listAuditEvents({ taskId: offline.id, actions: ["session_close"] })).resolves.toEqual([
            expect.objectContaining({ source: "system", result: "expired",
              detail: JSON.stringify({ sessionId: offlineSession.id, openedAt: offlineSession.createdAt, expiresAt: offlineSession.expiresAt, via: "startup" }) }),
          ]);
          await expect(store.listAuditEvents({ taskId: latest.id, actions: ["session_close"] })).resolves.toEqual([]);
          await expect(store.getSession(older.id)).resolves.toMatchObject({ status: "CLOSED" });
          await expect(store.getSession(latest.id)).resolves.toMatchObject({ status: "CLOSED" });
          await expect(store.getSession(otherMr.id)).resolves.toMatchObject({ status: "CLOSED" });
          await expect(store.getSession(closed.id)).resolves.toMatchObject({ status: "CLOSED" });
        } finally {
          vi.useRealTimers();
        }
      });
    });

    it("inserts a missing-only lifecycle with the prepared workspace and pinned head", async () => {
      await withStore(createStore, async (store) => {
        const lifecycle = await store.upsertMergeRequestLifecycle({
          projectId: 123,
          mergeRequestIid: 45,
          generation: 1,
          generationStartedAt: new Date(10).toISOString(),
          containerId: "",
          workspacePath: "/workspace/mr-45",
          headSha: "sha-prepared",
          status: "OPEN",
          onlyIfMissing: true,
        });

        expect(lifecycle).toMatchObject({
          key: makeMergeRequestLifecycleKey(123, 45),
          generation: 1,
          generationStartedAt: new Date(10).toISOString(),
          containerId: "",
          workspacePath: "/workspace/mr-45",
          headSha: "sha-prepared",
          status: "OPEN",
        });
        expect(lifecycle).not.toHaveProperty("onlyIfMissing");
        expect(await store.getMergeRequestLifecycle(123, 45)).toEqual(lifecycle);
        expect(await store.listOpenMergeRequestLifecycles()).toEqual([lifecycle]);
      });
    });

    it.each([
      { status: "OPEN" as const, generation: 1, incomingGeneration: 1 },
      { status: "CLOSED" as const, generation: 1, incomingGeneration: 2 },
      { status: "OPEN" as const, generation: 2, incomingGeneration: 3 },
    ])("preserves an existing $status generation $generation missing-only lifecycle exactly", async ({
      status,
      generation,
      incomingGeneration,
    }) => {
      await withStore(createStore, async (store) => {
        await store.upsertMergeRequestLifecycle({
          projectId: 123,
          mergeRequestIid: 45,
          generation,
          generationStartedAt: new Date(10).toISOString(),
          containerId: "existing-container",
          workspacePath: "/existing/workspace",
          headSha: "sha-current",
          lastReviewedSha: "sha-reviewed",
          activeTaskId: "active-task",
          activeHeadSha: "sha-active",
          pendingTaskId: "pending-task",
          pendingHeadSha: "sha-pending",
          credentialId: "existing-credential",
          status: "OPEN",
        });
        if (status === "CLOSED") await store.closeMergeRequestLifecycle(123, 45);
        const existing = structuredClone(await store.getMergeRequestLifecycle(123, 45));
        expect(existing?.status).toBe(status);

        const result = await store.upsertMergeRequestLifecycle({
          projectId: 123,
          mergeRequestIid: 45,
          generation: incomingGeneration,
          generationStartedAt: new Date(20).toISOString(),
          containerId: "",
          workspacePath: "/new/prepared/workspace",
          headSha: "sha-stale-prepared",
          lastReviewedSha: "sha-other-reviewed",
          activeTaskId: "other-active-task",
          activeHeadSha: "sha-other-active",
          pendingTaskId: "other-pending-task",
          pendingHeadSha: "sha-other-pending",
          credentialId: null,
          status: "OPEN",
          onlyIfMissing: true,
        });

        expect(result).toEqual(existing);
        expect(await store.getMergeRequestLifecycle(123, 45)).toEqual(existing);
        expect(await store.listOpenMergeRequestLifecycles()).toEqual(status === "OPEN" ? [existing] : []);
      });
    });

    it("persists one unchanged missing-only lifecycle when prepared workspaces race", async () => {
      await withStore(createStore, async (store) => {
        const inputs = ["a", "b"].map((suffix) => ({
          projectId: 123,
          mergeRequestIid: 45,
          generation: 1,
          generationStartedAt: new Date(suffix === "a" ? 10 : 20).toISOString(),
          containerId: "",
          workspacePath: `/workspace/${suffix}`,
          headSha: `sha-${suffix}`,
          status: "OPEN" as const,
          onlyIfMissing: true,
        }));
        const results = await Promise.all(inputs.map((input) => store.upsertMergeRequestLifecycle(input)));
        const persisted = await store.getMergeRequestLifecycle(123, 45);

        expect(persisted).toBeDefined();
        expect(results).toEqual([persisted, persisted]);
        expect(await store.listOpenMergeRequestLifecycles()).toEqual([persisted]);
        expect(inputs).toContainEqual(expect.objectContaining({
          workspacePath: persisted?.workspacePath,
          headSha: persisted?.headSha,
          generationStartedAt: persisted?.generationStartedAt,
        }));
      });
    });

    it("upserts and closes merge request lifecycles through the store contract", async () => {
      await withStore(createStore, async (store) => {
        const lifecycle = await store.upsertMergeRequestLifecycle({
          projectId: 123,
          mergeRequestIid: 45,
          containerId: "ci-agent-mr-123-45",
          workspacePath: "/tmp/ci-agent/group/project/mr-45",
          headSha: "sha-1",
          status: "OPEN",
        });

        expect(lifecycle.key).toBe(makeMergeRequestLifecycleKey(123, 45));
        expect((await store.getMergeRequestLifecycle(123, 45))?.headSha).toBe("sha-1");

        const updated = await store.upsertMergeRequestLifecycle({
          projectId: 123,
          mergeRequestIid: 45,
          containerId: "ci-agent-mr-123-45",
          workspacePath: "/tmp/ci-agent/group/project/mr-45",
          headSha: "sha-2",
          lastReviewedSha: "sha-1",
          status: "OPEN",
        });

        expect(updated.key).toBe(lifecycle.key);
        expect(updated.lastReviewedSha).toBe("sha-1");
        expect(updated.headSha).toBe("sha-2");
        expect((await store.listOpenMergeRequestLifecycles()).map((item) => item.key)).toContain(lifecycle.key);
        const guardedTask = await store.createTask(createReviewInput({
          trigger: "MR_UPDATED_REVIEW",
          headSha: "sha-guard",
        }));
        await store.updateTask(guardedTask.id, {
          status: "RUNNING",
          startedAt: new Date(5).toISOString(),
        });
        expect((await store.updateTaskIfStatusAndMergeRequestLifecycleNotClosed(
          guardedTask.id,
          "RUNNING",
          123,
          45,
          {
            status: "FAILED",
            completedAt: new Date(6).toISOString(),
            errorMessage: "runner failed",
          },
        ))?.status).toBe("FAILED");
        expect((await store.closeMergeRequestLifecycle(123, 45))?.status).toBe("CLOSED");
        expect((await store.getMergeRequestLifecycle(123, 45))?.status).toBe("CLOSED");
        expect((await store.listOpenMergeRequestLifecycles()).map((item) => item.key)).not.toContain(lifecycle.key);
        const closedGuardTask = await store.createTask(createReviewInput({
          trigger: "MR_UPDATED_REVIEW",
          headSha: "sha-closed",
        }));
        await store.updateTask(closedGuardTask.id, {
          status: "RUNNING",
          startedAt: new Date(7).toISOString(),
        });
        await expect(store.updateTaskIfStatusAndMergeRequestLifecycleNotClosed(
          closedGuardTask.id,
          "RUNNING",
          123,
          45,
          {
            status: "FAILED",
            completedAt: new Date(8).toISOString(),
            errorMessage: "runner failed",
          },
        )).resolves.toBeUndefined();
        expect((await store.getTask(closedGuardTask.id))?.status).toBe("RUNNING");
        const closedTombstone = await store.closeMergeRequestLifecycle(999, 45);
        expect(closedTombstone?.status).toBe("CLOSED");
        expect((await store.getMergeRequestLifecycle(999, 45))?.status).toBe("CLOSED");
        const expectedGenerationTombstone = await store.closeMergeRequestLifecycle(999, 46, {
          expectedGeneration: 2,
          eventTime: new Date(9).toISOString(),
        });
        expect(expectedGenerationTombstone?.status).toBe("CLOSED");
        expect(expectedGenerationTombstone?.generation).toBe(2);
        expect((await store.getMergeRequestLifecycle(999, 46))?.generation).toBe(2);
        const ignoredReopen = await store.upsertMergeRequestLifecycle({
          projectId: 999,
          mergeRequestIid: 45,
          containerId: "ci-agent-mr-999-45",
          workspacePath: "/tmp/ci-agent/group/project/mr-45",
          headSha: "sha-3",
          status: "OPEN",
        });
        expect(ignoredReopen.status).toBe("CLOSED");
        const directReopen = await store.upsertMergeRequestLifecycle({
          projectId: 999,
          mergeRequestIid: 45,
          generation: 2,
          generationStartedAt: new Date(10).toISOString(),
          containerId: "",
          workspacePath: "",
          headSha: "sha-reopened",
          status: "OPEN",
        });
        expect(directReopen.status).toBe("OPEN");
        expect(directReopen.generation).toBe(2);
        expect(directReopen.closedAt).toBeUndefined();
        const staleOpen = await store.upsertMergeRequestLifecycle({
          projectId: 999,
          mergeRequestIid: 45,
          generation: 1,
          generationStartedAt: new Date(5).toISOString(),
          containerId: "ci-agent-mr-999-45",
          workspacePath: "/tmp/ci-agent/stale",
          headSha: "sha-stale",
          status: "OPEN",
        });
        expect(staleOpen.generation).toBe(2);
        expect(staleOpen.headSha).toBe("sha-reopened");
      });
    });

    it("reserves and finalizes latest MR heads through the store contract", async () => {
      await withStore(createStore, async (store) => {
        const latestStore: LatestHeadTaskStore = store;

        const active = await latestStore.reserveMergeRequestReviewTask(createReviewInput({ trigger: "SLASH_REVIEW", headSha: "sha-a" }));
        expect(active.status).toBe("enqueue");
        expect(active.enqueueTaskId).toBe(active.task?.id);

        const duplicatePendingActive = await latestStore.reserveMergeRequestReviewTask(createReviewInput({ headSha: "sha-a" }));
        expect(duplicatePendingActive.status).toBe("enqueue");
        expect(duplicatePendingActive.task?.id).toBe(active.task?.id);
        expect(duplicatePendingActive.enqueueTaskId).toBe(active.task?.id);
        expect(await store.listTasks()).toHaveLength(1);

        await store.updateTask(active.task?.id ?? "", {
          status: "RUNNING",
          startedAt: new Date(0).toISOString(),
        });
        const duplicateRunningActive = await latestStore.reserveMergeRequestReviewTask(createReviewInput({ headSha: "sha-a" }));
        expect(duplicateRunningActive.status).toBe("ignored");
        expect(duplicateRunningActive.reason).toBe("head_sha_already_active");
        expect(duplicateRunningActive.enqueueTaskId).toBeUndefined();
        expect(await store.listTasks()).toHaveLength(1);

        const pending = await latestStore.reserveMergeRequestReviewTask(createReviewInput({
          trigger: "MR_UPDATED_REVIEW",
          headSha: "sha-b",
          rerunReason: "head_sha_changed",
        }));
        expect(pending.status).toBe("pending_latest_head");
        expect(pending.enqueueTaskId).toBeUndefined();

        const duplicatePending = await latestStore.reserveMergeRequestReviewTask(createReviewInput({
          trigger: "MR_UPDATED_REVIEW",
          headSha: "sha-b",
          rerunReason: "head_sha_changed",
        }));
        expect(duplicatePending.status).toBe("pending_latest_head");
        expect(duplicatePending.task?.id).toBe(pending.task?.id);
        expect(await store.listTasks()).toHaveLength(2);

        const latest = await latestStore.reserveMergeRequestReviewTask(createReviewInput({
          trigger: "MR_UPDATED_REVIEW",
          headSha: "sha-c",
          rerunReason: "head_sha_changed",
        }));
        expect(latest.status).toBe("pending_latest_head");
        expect((await store.getTask(pending.task?.id ?? ""))?.status).toBe("SUPERSEDED");
        const tasksAfterLatest = await store.listTasks();
        expect(tasksAfterLatest).toHaveLength(3);
        expect(tasksAfterLatest.filter((task) =>
          task.id !== active.task?.id && task.status === "PENDING",
        ).map((task) => task.headSha)).toEqual(["sha-c"]);

        const lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
        expect(lifecycle.activeTaskId).toBe(active.task?.id);
        expect(lifecycle.activeHeadSha).toBe("sha-a");
        expect(lifecycle.pendingTaskId).toBe(latest.task?.id);
        expect(lifecycle.pendingHeadSha).toBe("sha-c");

        const finalized = await latestStore.finalizeMergeRequestReviewTask({
          taskId: active.task?.id ?? "",
          status: "COMPLETED",
          completedAt: new Date(1).toISOString(),
        });
        expect(finalized.task.status).toBe("SUPERSEDED");
        expect(finalized.shouldReport).toBe(false);
        expect(finalized.followUpTaskId).toBe(latest.task?.id);

        const promotedLifecycle = await requireMergeRequestLifecycle(store, 123, 45);
        expect(promotedLifecycle.activeTaskId).toBe(latest.task?.id);
        expect(promotedLifecycle.activeHeadSha).toBe("sha-c");
        expect(promotedLifecycle.pendingTaskId).toBeUndefined();
        expect(promotedLifecycle.pendingHeadSha).toBeUndefined();
        expect(promotedLifecycle.lastReviewedSha).not.toBe("sha-a");
      });
    });

    it("interrupts an automatic review RUNNING on an older head and reserves the new head as active", async () => {
      await withStore(createStore, async (store) => {
        const latestStore: LatestHeadTaskStore = store;
        const active = await latestStore.reserveMergeRequestReviewTask(createReviewInput({ headSha: "sha-a" }));
        await store.updateTask(active.task?.id ?? "", {
          status: "RUNNING",
          startedAt: new Date(0).toISOString(),
          runOwner: "worker-a",
          runClaimUntil: new Date(60_000).toISOString(),
          workerPhase: "EXECUTING",
        });
        await store.addLog(active.task?.id ?? "", "stdout", "partial review output");

        const newer = await latestStore.reserveMergeRequestReviewTask(createReviewInput({
          trigger: "MR_UPDATED_REVIEW",
          headSha: "sha-b",
          rerunReason: "head_sha_changed",
        }));

        expect(newer.status).toBe("enqueue");
        expect(newer.preemptedTaskId).toBe(active.task?.id);
        expect(newer.enqueueTaskId).toBe(newer.task?.id);
        expect(newer.task?.headSha).toBe("sha-b");
        const preempted = await store.getTask(active.task?.id ?? "");
        expect(preempted?.status).toBe("SUPERSEDED");
        expect(preempted?.errorMessage).toBe("Superseded by newer merge request head");
        expect(preempted?.completedAt).toBeDefined();
        expect(preempted?.runOwner).toBeUndefined();
        expect(preempted?.runClaimUntil).toBeUndefined();
        expect(preempted?.workerPhase).toBeUndefined();
        // What the interrupted run already wrote is kept.
        expect((await store.getLogs(active.task?.id ?? "")).map((log) => log.message)).toContain("partial review output");
        const lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
        expect(lifecycle.headSha).toBe("sha-b");
        expect(lifecycle.activeTaskId).toBe(newer.task?.id);
        expect(lifecycle.activeHeadSha).toBe("sha-b");
        expect(lifecycle.pendingTaskId).toBeUndefined();
        expect(lifecycle.pendingHeadSha).toBeUndefined();
        expect(lifecycle.lastReviewedSha).toBeUndefined();
        expect((await store.getTask(newer.task?.id ?? ""))?.status).toBe("PENDING");
      });
    });

    it("supersedes a queued automatic review of an older head unrun and reserves the new head as active", async () => {
      await withStore(createStore, async (store) => {
        const latestStore: LatestHeadTaskStore = store;
        const queued = await latestStore.reserveMergeRequestReviewTask(createReviewInput({ headSha: "sha-a" }));
        expect((await store.getTask(queued.task?.id ?? ""))?.status).toBe("PENDING");

        const newer = await latestStore.reserveMergeRequestReviewTask(createReviewInput({
          trigger: "MR_UPDATED_REVIEW",
          headSha: "sha-b",
          rerunReason: "head_sha_changed",
        }));

        expect(newer.status).toBe("enqueue");
        expect(newer.preemptedTaskId).toBe(queued.task?.id);
        expect(await store.getTask(queued.task?.id ?? "")).toMatchObject({
          status: "SUPERSEDED",
          errorMessage: "Superseded by newer merge request head",
        });
        const lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
        expect(lifecycle.activeTaskId).toBe(newer.task?.id);
        expect(lifecycle.activeHeadSha).toBe("sha-b");
        expect(lifecycle.pendingTaskId).toBeUndefined();
      });
    });

    it("keeps the webhook's newer review when an older push tries to replace the same slot", async () => {
      await withStore(createStore, async store => {
        await store.reserveMergeRequestReviewTask(createReviewInput({ headSha: "sha-a" }));
        const newer = await store.reserveMergeRequestReviewTask(createReviewInput({
          trigger: "MR_UPDATED_REVIEW", headSha: "sha-c",
        }));
        const late = await store.reserveMergeRequestReviewTask(createReviewInput({
          trigger: "MR_UPDATED_REVIEW", headSha: "sha-b", onlyIfHeadSha: "sha-a",
        }));
        expect(late.status).toBe("ignored");
        expect(await requireMergeRequestLifecycle(store, 123, 45)).toMatchObject({
          headSha: "sha-c", activeTaskId: newer.task?.id,
        });
        expect((await store.getTask(newer.task!.id))?.status).toBe("PENDING");
      });
    });

    it("turns an interrupted MR_ASSIGNED_REVIEW successor into MR_UPDATED_REVIEW", async () => {
      await withStore(createStore, async (store) => {
        const latestStore: LatestHeadTaskStore = store;
        const active = await latestStore.reserveMergeRequestReviewTask(createReviewInput({ headSha: "sha-a" }));
        await store.updateTask(active.task?.id ?? "", { status: "RUNNING", startedAt: new Date(0).toISOString() });

        // A stale route read can still label the new head MR_ASSIGNED_REVIEW.
        const newer = await latestStore.reserveMergeRequestReviewTask(createReviewInput({ headSha: "sha-b" }));

        expect(newer.preemptedTaskId).toBe(active.task?.id);
        const reserved = await store.getTask(newer.enqueueTaskId ?? "");
        expect(reserved?.trigger).toBe("MR_UPDATED_REVIEW");
        expect(reserved?.rerunReason).toBe("head_sha_changed");
      });
    });

    it("interrupts the running review and adopts an already-pending task of the same new head", async () => {
      await withStore(createStore, async (store) => {
        const latestStore: LatestHeadTaskStore = store;
        // A pending head recorded before this behaviour shipped: an automatic
        // review RUNNING on sha-a with sha-b already waiting behind it.
        const active = await latestStore.reserveMergeRequestReviewTask(createReviewInput({ headSha: "sha-a" }));
        await store.updateTask(active.task?.id ?? "", { status: "RUNNING", startedAt: new Date(0).toISOString() });
        const pendingTask = await store.createTask(createReviewInput({
          trigger: "MR_UPDATED_REVIEW",
          headSha: "sha-b",
          rerunReason: "head_sha_changed",
          generation: 1,
        }));
        const pending = { task: pendingTask };
        const current = await requireMergeRequestLifecycle(store, 123, 45);
        await store.upsertMergeRequestLifecycle({
          ...current,
          headSha: "sha-b",
          pendingTaskId: pendingTask.id,
          pendingHeadSha: "sha-b",
        });

        const again = await latestStore.reserveMergeRequestReviewTask(createReviewInput({
          trigger: "MR_UPDATED_REVIEW",
          headSha: "sha-b",
          rerunReason: "head_sha_changed",
        }));

        expect(again.status).toBe("enqueue");
        expect(again.preemptedTaskId).toBe(active.task?.id);
        expect(again.enqueueTaskId).toBe(pending.task?.id);
        expect(await store.listTasks()).toHaveLength(2);
        const lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
        expect(lifecycle.activeTaskId).toBe(pending.task?.id);
        expect(lifecycle.pendingTaskId).toBeUndefined();
      });
    });

    it.each(["SLASH_REVIEW", "SLASH_FIX", "MR_AUTO_FIX"] as const)(
      "keeps a newer head pending behind a RUNNING %s on an older head",
      async (holderTrigger) => {
        await withStore(createStore, async (store) => {
          const latestStore: LatestHeadTaskStore = store;
          const active = await latestStore.reserveMergeRequestReviewTask(createReviewInput({ trigger: holderTrigger, headSha: "sha-a" }));
          await store.updateTask(active.task?.id ?? "", { status: "RUNNING", startedAt: new Date(0).toISOString() });

          const newer = await latestStore.reserveMergeRequestReviewTask(createReviewInput({
            trigger: "MR_UPDATED_REVIEW",
            headSha: "sha-b",
            rerunReason: "head_sha_changed",
          }));

          expect(newer.status).toBe("pending_latest_head");
          expect(newer.preemptedTaskId).toBeUndefined();
          expect((await store.getTask(active.task?.id ?? ""))?.status).toBe("RUNNING");
          const lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
          expect(lifecycle.activeTaskId).toBe(active.task?.id);
          expect(lifecycle.pendingTaskId).toBe(newer.task?.id);
          expect(lifecycle.pendingHeadSha).toBe("sha-b");
        });
      },
    );

    it("leaves a RUNNING automatic review alone when the same head arrives again", async () => {
      await withStore(createStore, async (store) => {
        const latestStore: LatestHeadTaskStore = store;
        const active = await latestStore.reserveMergeRequestReviewTask(createReviewInput({ headSha: "sha-a" }));
        await store.updateTask(active.task?.id ?? "", { status: "RUNNING", startedAt: new Date(0).toISOString() });

        const same = await latestStore.reserveMergeRequestReviewTask(createReviewInput({
          trigger: "MR_UPDATED_REVIEW",
          headSha: "sha-a",
          rerunReason: "head_sha_changed",
        }));

        expect(same.status).toBe("ignored");
        expect(same.reason).toBe("head_sha_already_active");
        expect(same.preemptedTaskId).toBeUndefined();
        expect((await store.getTask(active.task?.id ?? ""))?.status).toBe("RUNNING");
        expect(await store.listTasks()).toHaveLength(1);
      });
    });

    it("does nothing harmful when an interrupted review's runner finishes right after the interruption", async () => {
      await withStore(createStore, async (store) => {
        const latestStore: LatestHeadTaskStore = store;
        const active = await latestStore.reserveMergeRequestReviewTask(createReviewInput({ headSha: "sha-a" }));
        await store.updateTask(active.task?.id ?? "", {
          status: "RUNNING",
          startedAt: new Date(0).toISOString(),
          runOwner: "worker-a",
        });
        const newer = await latestStore.reserveMergeRequestReviewTask(createReviewInput({
          trigger: "MR_UPDATED_REVIEW",
          headSha: "sha-b",
          rerunReason: "head_sha_changed",
        }));
        expect(newer.preemptedTaskId).toBe(active.task?.id);
        const lifecycleBefore = await requireMergeRequestLifecycle(store, 123, 45);

        // The worker that ran it finalizes as it would on a clean exit — with
        // and without its run owner — and as it would on a failure.
        for (const finalize of [
          { status: "COMPLETED" as const, runOwner: "worker-a" },
          { status: "COMPLETED" as const },
          { status: "FAILED" as const, errorMessage: "runner killed" },
        ]) {
          const result = await latestStore.finalizeMergeRequestReviewTask({
            taskId: active.task?.id ?? "",
            completedAt: new Date(5).toISOString(),
            ...finalize,
          });
          expect(result.task.status).toBe("SUPERSEDED");
          expect(result.shouldReport).toBe(false);
          expect(result.followUpTaskId).toBeUndefined();
        }

        const preempted = await store.getTask(active.task?.id ?? "");
        expect(preempted?.status).toBe("SUPERSEDED");
        expect(preempted?.errorMessage).toBe("Superseded by newer merge request head");
        const lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
        expect(lifecycle.activeTaskId).toBe(newer.task?.id);
        expect(lifecycle.activeHeadSha).toBe("sha-b");
        expect(lifecycle.headSha).toBe(lifecycleBefore.headSha);
        expect(lifecycle.lastReviewedSha).toBe(lifecycleBefore.lastReviewedSha);
        expect(lifecycle.pendingTaskId).toBeUndefined();
        expect((await store.getTask(newer.task?.id ?? ""))?.status).toBe("PENDING");
      });
    });

    it("atomically cancels an active MR review and promotes its pending head", async () => {
      await withStore(createStore, async (store) => {
        const active = await store.reserveMergeRequestReviewTask(createReviewInput({ trigger: "SLASH_REVIEW", headSha: "sha-a" }));
        await store.updateTask(active.task?.id ?? "", {
          status: "RUNNING",
          startedAt: new Date(0).toISOString(),
        });
        const pending = await store.reserveMergeRequestReviewTask(createReviewInput({
          trigger: "MR_UPDATED_REVIEW",
          headSha: "sha-b",
          rerunReason: "head_sha_changed",
        }));

        const cancelled = await store.cancelMergeRequestReviewTask({
          taskId: active.task?.id ?? "",
          completedAt: new Date(1).toISOString(),
        });

        expect(cancelled.cancelled).toBe(true);
        expect(cancelled.task.status).toBe("CANCELLED");
        expect(cancelled.followUpTaskId).toBe(pending.task?.id);
        expect((await store.getTask(pending.task?.id ?? ""))?.status).toBe("PENDING");
        const lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
        expect(lifecycle.status).toBe("OPEN");
        expect(lifecycle.activeTaskId).toBe(pending.task?.id);
        expect(lifecycle.activeHeadSha).toBe("sha-b");
        expect(lifecycle.pendingTaskId).toBeUndefined();
        expect(lifecycle.pendingHeadSha).toBeUndefined();

        const staleFinalization = await store.finalizeMergeRequestReviewTask({
          taskId: active.task?.id ?? "",
          status: "COMPLETED",
          completedAt: new Date(2).toISOString(),
        });
        expect(staleFinalization.task.status).toBe("CANCELLED");
        expect(staleFinalization.followUpTaskId).toBeUndefined();
      });
    });

    it("cancels only a pending MR review and preserves the running active head", async () => {
      await withStore(createStore, async (store) => {
        const active = await store.reserveMergeRequestReviewTask(createReviewInput({ trigger: "SLASH_REVIEW", headSha: "sha-a" }));
        await store.updateTask(active.task?.id ?? "", {
          status: "RUNNING",
          startedAt: new Date(0).toISOString(),
        });
        const pending = await store.reserveMergeRequestReviewTask(createReviewInput({
          trigger: "MR_UPDATED_REVIEW",
          headSha: "sha-b",
          rerunReason: "head_sha_changed",
        }));

        const cancelled = await store.cancelMergeRequestReviewTask({
          taskId: pending.task?.id ?? "",
          completedAt: new Date(1).toISOString(),
        });

        expect(cancelled.cancelled).toBe(true);
        expect(cancelled.followUpTaskId).toBeUndefined();
        expect((await store.getTask(active.task?.id ?? ""))?.status).toBe("RUNNING");
        const lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
        expect(lifecycle.status).toBe("OPEN");
        expect(lifecycle.activeTaskId).toBe(active.task?.id);
        expect(lifecycle.activeHeadSha).toBe("sha-a");
        expect(lifecycle.pendingTaskId).toBeUndefined();
        expect(lifecycle.pendingHeadSha).toBeUndefined();
      });
    });

    it("keeps the lifecycle open when cancelling an active review without a pending head", async () => {
      await withStore(createStore, async (store) => {
        const active = await store.reserveMergeRequestReviewTask(createReviewInput({ headSha: "sha-a" }));

        const cancelled = await store.cancelMergeRequestReviewTask({
          taskId: active.task?.id ?? "",
          completedAt: new Date(1).toISOString(),
        });
        const duplicate = await store.cancelMergeRequestReviewTask({
          taskId: active.task?.id ?? "",
          completedAt: new Date(2).toISOString(),
        });

        expect(cancelled.cancelled).toBe(true);
        expect(duplicate.cancelled).toBe(false);
        const lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
        expect(lifecycle.status).toBe("OPEN");
        expect(lifecycle.activeTaskId).toBeUndefined();
        expect(lifecycle.activeHeadSha).toBeUndefined();
      });
    });

    it("does not change current lifecycle pointers when cancelling an old-generation review", async () => {
      await withStore(createStore, async (store) => {
        const current = await store.reserveMergeRequestReviewTask(createReviewInput({
          headSha: "sha-current",
          generation: 2,
        }));
        const old = await store.createTask(createReviewInput({
          headSha: "sha-old",
          generation: 1,
        }));

        const cancelled = await store.cancelMergeRequestReviewTask({
          taskId: old.id,
          completedAt: new Date(1).toISOString(),
        });

        expect(cancelled.cancelled).toBe(true);
        const lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
        expect(lifecycle.generation).toBe(2);
        expect(lifecycle.activeTaskId).toBe(current.task?.id);
        expect(lifecycle.activeHeadSha).toBe("sha-current");
      });
    });

    it("records the cancel reason on the task when cancelling an active MR review", async () => {
      await withStore(createStore, async (store) => {
        const active = await store.reserveMergeRequestReviewTask(createReviewInput({ headSha: "sha-a" }));

        const cancelled = await store.cancelMergeRequestReviewTask({
          taskId: active.task?.id ?? "",
          completedAt: new Date(1).toISOString(),
          errorMessage: "Credential scope denied before launch",
        });

        expect(cancelled.cancelled).toBe(true);
        const task = await store.getTask(active.task?.id ?? "");
        expect(task?.status).toBe("CANCELLED");
        expect(task?.errorMessage).toBe("Credential scope denied before launch");
        const lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
        expect(lifecycle.activeTaskId).toBeUndefined();
      });
    });

    it("finalizes a review normally when the lifecycle's active pointer names a task that already ended", async () => {
      // Regression: a reserved review cancelled by a plain status flip left
      // `activeTaskId` on a CANCELLED row, and a later console rerun that never
      // took the slot was marked SUPERSEDED at finalize with no follow-up.
      await withStore(createStore, async (store) => {
        const latestStore: LatestHeadTaskStore = store;
        const stale = await latestStore.reserveMergeRequestReviewTask(createReviewInput({ headSha: "sha-a" }));
        await store.updateTask(stale.task?.id ?? "", {
          status: "CANCELLED",
          completedAt: new Date(1).toISOString(),
        });
        const rerun = await store.createTask(createReviewInput({
          trigger: "SLASH_REVIEW",
          headSha: "sha-a",
          generation: 1,
        }));
        await store.updateTask(rerun.id, { status: "RUNNING", startedAt: new Date(2).toISOString() });

        const finalized = await latestStore.finalizeMergeRequestReviewTask({
          taskId: rerun.id,
          status: "COMPLETED",
          completedAt: new Date(3).toISOString(),
        });

        expect(finalized.task.status).toBe("COMPLETED");
        expect(finalized.shouldReport).toBe(true);
        const lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
        expect(lifecycle.activeTaskId).toBeUndefined();
        expect(lifecycle.lastReviewedSha).toBe("sha-a");
      });
    });

    it("still supersedes a review when the lifecycle's active task is live", async () => {
      await withStore(createStore, async (store) => {
        const latestStore: LatestHeadTaskStore = store;
        const live = await latestStore.reserveMergeRequestReviewTask(createReviewInput({ headSha: "sha-a" }));
        await store.updateTask(live.task?.id ?? "", { status: "RUNNING", startedAt: new Date(1).toISOString() });
        const other = await store.createTask(createReviewInput({
          trigger: "SLASH_REVIEW",
          headSha: "sha-a",
          generation: 1,
        }));
        await store.updateTask(other.id, { status: "RUNNING", startedAt: new Date(2).toISOString() });

        const finalized = await latestStore.finalizeMergeRequestReviewTask({
          taskId: other.id,
          status: "COMPLETED",
          completedAt: new Date(3).toISOString(),
        });

        expect(finalized.task.status).toBe("SUPERSEDED");
        expect(finalized.shouldReport).toBe(false);
        const lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
        expect(lifecycle.activeTaskId).toBe(live.task?.id);
      });
    });

    it("records report eligibility when a current MR review is finalized", async () => {
      await withStore(createStore, async (store) => {
        const latestStore: LatestHeadTaskStore = store;
        const reserved = await latestStore.reserveMergeRequestReviewTask(createReviewInput({
          headSha: "sha-reportable",
          lifecycleEventTime: new Date(10_000).toISOString(),
        }));
        await store.updateTask(reserved.task?.id ?? "", {
          status: "RUNNING",
          startedAt: new Date(20_000).toISOString(),
        });

        const finalized = await latestStore.finalizeMergeRequestReviewTask({
          taskId: reserved.task?.id ?? "",
          status: "COMPLETED",
          completedAt: new Date(30_000).toISOString(),
        });

        expect(finalized.shouldReport).toBe(true);
        const task = await store.getTask(reserved.task?.id ?? "");
        expect(task?.status).toBe("COMPLETED");
        expect(task?.generation).toBe(1);
        expect(task?.reportableGeneration).toBe(1);
        expect(task?.reportableHeadSha).toBe("sha-reportable");
        expect(task?.reportDecisionAt).toBe(new Date(30_000).toISOString());
        const lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
        expect(lifecycle.generation).toBe(1);
        expect(lifecycle.generationStartedAt).toBe(new Date(10_000).toISOString());
      });
    });

    it("starts a fresh lifecycle generation for reassignment after close", async () => {
      await withStore(createStore, async (store) => {
        const latestStore: LatestHeadTaskStore = store;
        const first = await latestStore.reserveMergeRequestReviewTask(createReviewInput({
          headSha: "sha-reassign",
          lifecycleEventTime: new Date(10_000).toISOString(),
        }));
        await store.updateTask(first.task?.id ?? "", {
          status: "RUNNING",
          startedAt: new Date(20_000).toISOString(),
        });
        await latestStore.finalizeMergeRequestReviewTask({
          taskId: first.task?.id ?? "",
          status: "COMPLETED",
          completedAt: new Date(30_000).toISOString(),
        });
        const closed = await store.closeMergeRequestLifecycle(123, 45, {
          eventTime: new Date(40_000).toISOString(),
        });
        expect(closed?.status).toBe("CLOSED");
        expect(closed?.generation).toBe(1);
        expect(closed?.closedAt).toBe(new Date(40_000).toISOString());

        const second = await latestStore.reserveMergeRequestReviewTask(createReviewInput({
          headSha: "sha-reassign",
          lifecycleEventTime: new Date(50_000).toISOString(),
        }));

        expect(second.status).toBe("enqueue");
        expect(second.task?.id).not.toBe(first.task?.id);
        const secondTask = await store.getTask(second.task?.id ?? "");
        expect(secondTask?.generation).toBe(2);
        expect(secondTask?.containerId).toBeUndefined();
        expect(secondTask?.workspacePath).toBeUndefined();
        const reopened = await requireMergeRequestLifecycle(store, 123, 45);
        expect(reopened.status).toBe("OPEN");
        expect(reopened.generation).toBe(2);
        expect(reopened.generationStartedAt).toBe(new Date(50_000).toISOString());
        expect(reopened.containerId).toBe("");
        expect(reopened.workspacePath).toBe("");
        expect(reopened.activeTaskId).toBe(second.task?.id);

        const staleClose = await store.closeMergeRequestLifecycle(123, 45, {
          eventTime: new Date(30_000).toISOString(),
        });
        expect(staleClose?.status).toBe("OPEN");
        expect(staleClose?.generation).toBe(2);
        expect((await store.getMergeRequestLifecycle(123, 45))?.status).toBe("OPEN");
      });
    });

    it("does not let stale close events regress closedAt or reopen eligibility", async () => {
      await withStore(createStore, async (store) => {
        const latestStore: LatestHeadTaskStore = store;
        const first = await latestStore.reserveMergeRequestReviewTask(createReviewInput({
          headSha: "sha-close-regression",
          lifecycleEventTime: new Date(10_000).toISOString(),
        }));
        await store.updateTask(first.task?.id ?? "", {
          status: "RUNNING",
          startedAt: new Date(20_000).toISOString(),
        });
        await latestStore.finalizeMergeRequestReviewTask({
          taskId: first.task?.id ?? "",
          status: "COMPLETED",
          completedAt: new Date(30_000).toISOString(),
        });

        await store.closeMergeRequestLifecycle(123, 45, {
          eventTime: new Date(40_000).toISOString(),
        });
        const staleClosed = await store.closeMergeRequestLifecycle(123, 45, {
          eventTime: new Date(35_000).toISOString(),
        });

        expect(staleClosed?.status).toBe("CLOSED");
        expect(staleClosed?.closedAt).toBe(new Date(40_000).toISOString());
        const staleAssignment = await latestStore.reserveMergeRequestReviewTask(createReviewInput({
          headSha: "sha-close-regression",
          lifecycleEventTime: new Date(37_000).toISOString(),
        }));
        expect(staleAssignment.status).toBe("ignored");
        expect(staleAssignment.reason).toBe("merge_request_closed");

        const freshAssignment = await latestStore.reserveMergeRequestReviewTask(createReviewInput({
          headSha: "sha-close-regression",
          lifecycleEventTime: new Date(50_000).toISOString(),
        }));
        expect(freshAssignment.status).toBe("enqueue");
        expect((await requireMergeRequestLifecycle(store, 123, 45)).generation).toBe(2);

        const staleOpenAssignment = await latestStore.reserveMergeRequestReviewTask(createReviewInput({
          headSha: "sha-before-reopen",
          lifecycleEventTime: new Date(45_000).toISOString(),
        }));
        const reopenedLifecycle = await requireMergeRequestLifecycle(store, 123, 45);
        expect(staleOpenAssignment.status).toBe("ignored");
        expect(staleOpenAssignment.reason).toBe("stale_lifecycle_generation");
        expect(reopenedLifecycle.generation).toBe(2);
        expect(reopenedLifecycle.generationStartedAt).toBe(new Date(50_000).toISOString());
        expect(reopenedLifecycle.headSha).toBe("sha-close-regression");
      });
    });

    it("re-enqueues a duplicate PENDING active head while preserving an existing pending latest head", async () => {
      await withStore(createStore, async (store) => {
        const latestStore: LatestHeadTaskStore = store;

        const active = await latestStore.reserveMergeRequestReviewTask(createReviewInput({ trigger: "SLASH_REVIEW", headSha: "sha-a" }));
        expect(active.status).toBe("enqueue");
        expect(active.enqueueTaskId).toBe(active.task?.id);

        const pending = await latestStore.reserveMergeRequestReviewTask(createReviewInput({
          trigger: "MR_UPDATED_REVIEW",
          headSha: "sha-b",
          rerunReason: "head_sha_changed",
        }));
        expect(pending.status).toBe("pending_latest_head");
        expect(pending.enqueueTaskId).toBeUndefined();

        const duplicateActive = await latestStore.reserveMergeRequestReviewTask(createReviewInput({ trigger: "SLASH_REVIEW", headSha: "sha-a" }));
        expect(duplicateActive.status).toBe("enqueue");
        expect(duplicateActive.task?.id).toBe(active.task?.id);
        expect(duplicateActive.enqueueTaskId).toBe(active.task?.id);
        expect(await store.listTasks()).toHaveLength(2);
        expect((await store.getTask(active.task?.id ?? ""))?.status).toBe("PENDING");
        expect((await store.getTask(pending.task?.id ?? ""))?.status).toBe("PENDING");

        const lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
        expect(lifecycle.activeTaskId).toBe(active.task?.id);
        expect(lifecycle.activeHeadSha).toBe("sha-a");
        expect(lifecycle.pendingTaskId).toBe(pending.task?.id);
        expect(lifecycle.pendingHeadSha).toBe("sha-b");
      });
    });

    it.each(["COMPLETED", "FAILED", "BLOCKED_AUTH"] as const)(
      "suppresses stale %s finalization when lifecycle active pointers no longer match",
      async (finalStatus) => {
        await withStore(createStore, async (store) => {
          const latestStore: LatestHeadTaskStore = store;
          const stale = await latestStore.reserveMergeRequestReviewTask(createReviewInput({ headSha: "sha-a" }));
          await store.updateTask(stale.task?.id ?? "", {
            status: "RUNNING",
            startedAt: new Date(0).toISOString(),
          });
          const current = await store.createTask(createReviewInput({
            trigger: "MR_UPDATED_REVIEW",
            headSha: "sha-c",
            rerunReason: "head_sha_changed",
          }));
          await store.updateTask(current.id, {
            status: "RUNNING",
            startedAt: new Date(1).toISOString(),
          });
          await store.upsertMergeRequestLifecycle({
            projectId: 123,
            mergeRequestIid: 45,
            containerId: "ci-agent-mr-123-45",
            workspacePath: "/tmp/ci-agent/group/project/mr-45",
            headSha: "sha-c",
            activeTaskId: current.id,
            activeHeadSha: "sha-c",
            status: "OPEN",
          });

          const finalized = await latestStore.finalizeMergeRequestReviewTask({
            taskId: stale.task?.id ?? "",
            status: finalStatus,
            completedAt: new Date(2).toISOString(),
            errorMessage: finalStatus === "COMPLETED" ? undefined : "stale runner result",
          });

          expect(finalized.task.status).toBe("SUPERSEDED");
          expect(finalized.shouldReport).toBe(false);
          expect(finalized.followUpTaskId).toBeUndefined();
          expect((await store.getTask(current.id))?.status).toBe("RUNNING");
          const lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
          expect(lifecycle.activeTaskId).toBe(current.id);
          expect(lifecycle.activeHeadSha).toBe("sha-c");
          expect(lifecycle.pendingTaskId).toBeUndefined();
          expect(lifecycle.pendingHeadSha).toBeUndefined();
          expect(lifecycle.lastReviewedSha).not.toBe("sha-a");
        });
      },
    );

    it.each(["COMPLETED", "FAILED", "CANCELLED"] as const)(
      "does not rewrite terminal %s stale tasks when active pointers no longer match",
      async (terminalStatus) => {
        await withStore(createStore, async (store) => {
          const latestStore: LatestHeadTaskStore = store;
          const stale = await latestStore.reserveMergeRequestReviewTask(createReviewInput({ headSha: "sha-a" }));
          await store.updateTask(stale.task?.id ?? "", {
            status: terminalStatus,
            completedAt: new Date(0).toISOString(),
            errorMessage: terminalStatus === "COMPLETED" ? undefined : "terminal result",
            lastReviewedSha: terminalStatus === "COMPLETED" ? "sha-a" : undefined,
          });
          const current = await store.createTask(createReviewInput({
            trigger: "MR_UPDATED_REVIEW",
            headSha: "sha-c",
            rerunReason: "head_sha_changed",
          }));
          await store.updateTask(current.id, {
            status: "RUNNING",
            startedAt: new Date(1).toISOString(),
          });
          await store.upsertMergeRequestLifecycle({
            projectId: 123,
            mergeRequestIid: 45,
            containerId: "ci-agent-mr-123-45",
            workspacePath: "/tmp/ci-agent/group/project/mr-45",
            headSha: "sha-c",
            activeTaskId: current.id,
            activeHeadSha: "sha-c",
            status: "OPEN",
          });

          const finalized = await latestStore.finalizeMergeRequestReviewTask({
            taskId: stale.task?.id ?? "",
            status: "FAILED",
            completedAt: new Date(2).toISOString(),
            errorMessage: "retried stale finalization",
          });

          expect(finalized.task.status).toBe(terminalStatus);
          expect(finalized.shouldReport).toBe(false);
          expect(finalized.followUpTaskId).toBeUndefined();
          expect((await store.getTask(stale.task?.id ?? ""))?.status).toBe(terminalStatus);
          expect((await store.getTask(current.id))?.status).toBe("RUNNING");
          const lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
          expect(lifecycle.activeTaskId).toBe(current.id);
          expect(lifecycle.activeHeadSha).toBe("sha-c");
        });
      },
    );

    it.each(["COMPLETED", "FAILED", "CANCELLED"] as const)(
      "does not promote pending heads from terminal %s active tasks",
      async (terminalStatus) => {
        await withStore(createStore, async (store) => {
          const latestStore: LatestHeadTaskStore = store;
          const active = await latestStore.reserveMergeRequestReviewTask(createReviewInput({ trigger: "SLASH_REVIEW", headSha: "sha-a" }));
          const pending = await latestStore.reserveMergeRequestReviewTask(createReviewInput({
            trigger: "MR_UPDATED_REVIEW",
            headSha: "sha-c",
            rerunReason: "head_sha_changed",
          }));
          await store.updateTask(active.task?.id ?? "", {
            status: terminalStatus,
            completedAt: new Date(0).toISOString(),
            errorMessage: terminalStatus === "COMPLETED" ? undefined : "terminal result",
            lastReviewedSha: terminalStatus === "COMPLETED" ? "sha-a" : undefined,
          });

          const finalized = await latestStore.finalizeMergeRequestReviewTask({
            taskId: active.task?.id ?? "",
            status: "FAILED",
            completedAt: new Date(1).toISOString(),
            errorMessage: "retried stale finalization",
          });

          expect(finalized.task.status).toBe(terminalStatus);
          expect(finalized.shouldReport).toBe(false);
          expect(finalized.followUpTaskId).toBeUndefined();
          expect((await store.getTask(active.task?.id ?? ""))?.status).toBe(terminalStatus);
          expect((await store.getTask(pending.task?.id ?? ""))?.status).toBe("PENDING");
          const lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
          expect(lifecycle.activeTaskId).toBe(active.task?.id);
          expect(lifecycle.activeHeadSha).toBe("sha-a");
          expect(lifecycle.pendingTaskId).toBe(pending.task?.id);
          expect(lifecycle.pendingHeadSha).toBe("sha-c");
        });
      },
    );

    it("promotes an existing pending head when the recorded active task is already terminal", async () => {
      await withStore(createStore, async (store) => {
        const latestStore: LatestHeadTaskStore = store;
        const active = await latestStore.reserveMergeRequestReviewTask(createReviewInput({ headSha: "sha-a" }));
        const pending = await latestStore.reserveMergeRequestReviewTask(createReviewInput({
          trigger: "MR_UPDATED_REVIEW",
          headSha: "sha-c",
          rerunReason: "head_sha_changed",
        }));
        await store.updateTask(active.task?.id ?? "", {
          status: "FAILED",
          completedAt: new Date(0).toISOString(),
          errorMessage: "terminal result",
        });

        const promoted = await latestStore.reserveMergeRequestReviewTask(createReviewInput({
          trigger: "MR_UPDATED_REVIEW",
          headSha: "sha-c",
          rerunReason: "head_sha_changed",
        }));

        expect(promoted.status).toBe("enqueue");
        expect(promoted.task?.id).toBe(pending.task?.id);
        expect(promoted.enqueueTaskId).toBe(pending.task?.id);
        let lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
        expect(lifecycle.activeTaskId).toBe(pending.task?.id);
        expect(lifecycle.activeHeadSha).toBe("sha-c");
        expect(lifecycle.pendingTaskId).toBeUndefined();
        expect(lifecycle.pendingHeadSha).toBeUndefined();

        await store.updateTask(pending.task?.id ?? "", {
          status: "RUNNING",
          startedAt: new Date(1).toISOString(),
        });
        const newer = await latestStore.reserveMergeRequestReviewTask(createReviewInput({
          trigger: "MR_UPDATED_REVIEW",
          headSha: "sha-d",
          rerunReason: "head_sha_changed",
        }));

        // The promoted automatic review is now RUNNING on sha-c: a newer head
        // interrupts it instead of waiting behind it.
        expect(newer.status).toBe("enqueue");
        expect(newer.preemptedTaskId).toBe(pending.task?.id);
        expect((await store.getTask(pending.task?.id ?? ""))?.status).toBe("SUPERSEDED");
        lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
        expect(lifecycle.activeTaskId).toBe(newer.task?.id);
        expect(lifecycle.activeHeadSha).toBe("sha-d");
        expect(lifecycle.pendingTaskId).toBeUndefined();
        expect(lifecycle.pendingHeadSha).toBeUndefined();
      });
    });

    it.each(["PENDING", "RUNNING"] as const)(
      "adopts a legacy %s MR review task without active lifecycle pointers",
      async (legacyStatus) => {
        await withStore(createStore, async (store) => {
          const latestStore: LatestHeadTaskStore = store;
          const legacy = await store.createTask(createReviewInput({ headSha: "sha-a" }));
          if (legacyStatus === "RUNNING") {
            await store.updateTask(legacy.id, {
              status: "RUNNING",
              startedAt: new Date(0).toISOString(),
            });
          }
          await store.upsertMergeRequestLifecycle({
            projectId: 123,
            mergeRequestIid: 45,
            containerId: "ci-agent-mr-123-45",
            workspacePath: "/tmp/ci-agent/group/project/mr-45",
            headSha: "sha-a",
            status: "OPEN",
          });

          const reserved = await latestStore.reserveMergeRequestReviewTask(createReviewInput({
            trigger: "MR_UPDATED_REVIEW",
            headSha: "sha-b",
            rerunReason: "head_sha_changed",
          }));

          expect(reserved.status).toBe("pending_latest_head");
          expect(reserved.enqueueTaskId).toBeUndefined();
          expect((await store.getTask(legacy.id))?.status).toBe(legacyStatus);
          const lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
          expect(lifecycle.activeTaskId).toBe(legacy.id);
          expect(lifecycle.activeHeadSha).toBe("sha-a");
          expect(lifecycle.pendingTaskId).toBe(reserved.task?.id);
          expect(lifecycle.pendingHeadSha).toBe("sha-b");
        });
      },
    );

    it.each(["PENDING", "RUNNING"] as const)(
      "persists active pointers when adopting a same-head legacy %s MR review task",
      async (legacyStatus) => {
        await withStore(createStore, async (store) => {
          const latestStore: LatestHeadTaskStore = store;
          const legacy = await store.createTask(createReviewInput({ headSha: "sha-a" }));
          if (legacyStatus === "RUNNING") {
            await store.updateTask(legacy.id, {
              status: "RUNNING",
              startedAt: new Date(0).toISOString(),
            });
          }

          const reserved = await latestStore.reserveMergeRequestReviewTask(createReviewInput({ headSha: "sha-a" }));

          if (legacyStatus === "PENDING") {
            expect(reserved).toMatchObject({
              status: "enqueue",
              enqueueTaskId: legacy.id,
            });
          } else {
            expect(reserved).toMatchObject({
              status: "ignored",
              reason: "head_sha_already_active",
            });
            expect(reserved.enqueueTaskId).toBeUndefined();
          }
          expect(reserved.task?.id).toBe(legacy.id);
          const lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
          expect(lifecycle.activeTaskId).toBe(legacy.id);
          expect(lifecycle.activeHeadSha).toBe("sha-a");
        });
      },
    );

    it.each(["PENDING", "RUNNING"] as const)(
      "prevents concurrent enqueue when a legacy %s MR review task has no headSha",
      async (legacyStatus) => {
        await withStore(createStore, async (store) => {
          const latestStore: LatestHeadTaskStore = store;
          const legacy = await store.createTask(createReviewInput({ headSha: undefined }));
          if (legacyStatus === "RUNNING") {
            await store.updateTask(legacy.id, {
              status: "RUNNING",
              startedAt: new Date(0).toISOString(),
            });
          }

          const reserved = await latestStore.reserveMergeRequestReviewTask(createReviewInput({ headSha: "sha-a" }));

          if (legacyStatus === "PENDING") {
            expect(reserved.status).toBe("enqueue");
            expect(reserved.enqueueTaskId).not.toBe(legacy.id);
            expect(reserved.task?.headSha).toBe("sha-a");
            expect((await store.getTask(legacy.id))?.status).toBe("SUPERSEDED");
            const lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
            expect(lifecycle.activeTaskId).toBe(reserved.task?.id);
            expect(lifecycle.activeHeadSha).toBe("sha-a");
            return;
          }

          expect(reserved.status).toBe("pending_latest_head");
          expect(reserved.enqueueTaskId).toBeUndefined();
          expect(reserved.task?.headSha).toBe("sha-a");
          expect((await store.getTask(legacy.id))?.status).toBe("RUNNING");
          const lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
          expect(lifecycle.activeTaskId).toBe(legacy.id);
          expect(lifecycle.activeHeadSha).toBeUndefined();
          expect(lifecycle.pendingTaskId).toBe(reserved.task?.id);
          expect(lifecycle.pendingHeadSha).toBe("sha-a");
        });
      },
    );

    it("supersedes a same-head pending duplicate when a no-head running task resolves to that head", async () => {
      await withStore(createStore, async (store) => {
        const latestStore: LatestHeadTaskStore = store;
        const legacy = await store.createTask(createReviewInput({ headSha: undefined }));
        await store.updateTask(legacy.id, {
          status: "RUNNING",
          startedAt: new Date(0).toISOString(),
        });
        const reserved = await latestStore.reserveMergeRequestReviewTask(createReviewInput({ headSha: "sha-a" }));
        await store.updateTask(legacy.id, { headSha: "sha-a" });

        const finalized = await latestStore.finalizeMergeRequestReviewTask({
          taskId: legacy.id,
          status: "COMPLETED",
          completedAt: new Date(1).toISOString(),
        });

        expect(finalized.task.status).toBe("COMPLETED");
        expect(finalized.shouldReport).toBe(true);
        expect(finalized.followUpTaskId).toBeUndefined();
        expect((await store.getTask(reserved.task?.id ?? ""))?.status).toBe("SUPERSEDED");
        const lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
        expect(lifecycle.lastReviewedSha).toBe("sha-a");
        expect(lifecycle.activeTaskId).toBeUndefined();
        expect(lifecycle.pendingTaskId).toBeUndefined();
        expect(lifecycle.pendingHeadSha).toBeUndefined();
      });
    });

    it("promotes a known head when the lifecycle active pointer is a no-head PENDING task", async () => {
      await withStore(createStore, async (store) => {
        const latestStore: LatestHeadTaskStore = store;
        const legacy = await store.createTask(createReviewInput({ headSha: undefined }));
        await store.upsertMergeRequestLifecycle({
          projectId: 123,
          mergeRequestIid: 45,
          containerId: "ci-agent-mr-123-45",
          workspacePath: "/tmp/ci-agent/group/project/mr-45",
          activeTaskId: legacy.id,
          status: "OPEN",
        });

        const reserved = await latestStore.reserveMergeRequestReviewTask(createReviewInput({ headSha: "sha-a" }));

        expect(reserved.status).toBe("enqueue");
        expect(reserved.enqueueTaskId).toBe(reserved.task?.id);
        expect(reserved.task?.id).not.toBe(legacy.id);
        expect((await store.getTask(legacy.id))?.status).toBe("SUPERSEDED");
        const lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
        expect(lifecycle.activeTaskId).toBe(reserved.task?.id);
        expect(lifecycle.activeHeadSha).toBe("sha-a");
        expect(lifecycle.pendingTaskId).toBeUndefined();
        expect(lifecycle.pendingHeadSha).toBeUndefined();
      });
    });

    it("clears stale activeHeadSha when a missing active pointer falls back to a no-head RUNNING task", async () => {
      await withStore(createStore, async (store) => {
        const latestStore: LatestHeadTaskStore = store;
        const legacy = await store.createTask(createReviewInput({ headSha: undefined }));
        await store.updateTask(legacy.id, {
          status: "RUNNING",
          startedAt: new Date(0).toISOString(),
        });
        await store.upsertMergeRequestLifecycle({
          projectId: 123,
          mergeRequestIid: 45,
          containerId: "ci-agent-mr-123-45",
          workspacePath: "/tmp/ci-agent/group/project/mr-45",
          headSha: "sha-stale",
          activeTaskId: "missing-active-task",
          activeHeadSha: "sha-stale",
          status: "OPEN",
        });

        const reserved = await latestStore.reserveMergeRequestReviewTask(createReviewInput({ headSha: "sha-a" }));

        expect(reserved.status).toBe("pending_latest_head");
        expect(reserved.enqueueTaskId).toBeUndefined();
        const lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
        expect(lifecycle.activeTaskId).toBe(legacy.id);
        expect(lifecycle.activeHeadSha).toBeUndefined();
        expect(lifecycle.pendingTaskId).toBe(reserved.task?.id);
        expect(lifecycle.pendingHeadSha).toBe("sha-a");
      });
    });

    it("repairs lifecycle pointers when reusing an existing same-head pending task behind a fallback active task", async () => {
      await withStore(createStore, async (store) => {
        const latestStore: LatestHeadTaskStore = store;
        const active = await store.createTask(createReviewInput({ headSha: "sha-a" }));
        await store.updateTask(active.id, {
          status: "RUNNING",
          startedAt: new Date(0).toISOString(),
        });
        const pending = await store.createTask(createReviewInput({
          trigger: "MR_UPDATED_REVIEW",
          headSha: "sha-b",
          rerunReason: "head_sha_changed",
        }));
        await store.upsertMergeRequestLifecycle({
          projectId: 123,
          mergeRequestIid: 45,
          containerId: "ci-agent-mr-123-45",
          workspacePath: "/tmp/ci-agent/group/project/mr-45",
          headSha: "sha-stale",
          activeTaskId: "missing-active-task",
          activeHeadSha: "sha-stale",
          pendingTaskId: pending.id,
          pendingHeadSha: "sha-b",
          status: "OPEN",
        });

        const reserved = await latestStore.reserveMergeRequestReviewTask(createReviewInput({
          trigger: "MR_UPDATED_REVIEW",
          headSha: "sha-b",
          rerunReason: "head_sha_changed",
        }));

        expect(reserved.status).toBe("pending_latest_head");
        expect(reserved.task?.id).toBe(pending.id);
        let lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
        expect(lifecycle.activeTaskId).toBe(active.id);
        expect(lifecycle.activeHeadSha).toBe("sha-a");
        expect(lifecycle.pendingTaskId).toBe(pending.id);
        expect(lifecycle.pendingHeadSha).toBe("sha-b");

        const finalized = await latestStore.finalizeMergeRequestReviewTask({
          taskId: active.id,
          status: "COMPLETED",
          completedAt: new Date(1).toISOString(),
        });

        expect(finalized.task.status).toBe("SUPERSEDED");
        expect(finalized.shouldReport).toBe(false);
        expect(finalized.followUpTaskId).toBe(pending.id);
        lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
        expect(lifecycle.activeTaskId).toBe(pending.id);
        expect(lifecycle.activeHeadSha).toBe("sha-b");
        expect(lifecycle.pendingTaskId).toBeUndefined();
        expect(lifecycle.pendingHeadSha).toBeUndefined();
      });
    });

    it("prefers a legacy RUNNING MR review task over an older legacy PENDING task", async () => {
      await withStore(createStore, async (store) => {
        const latestStore: LatestHeadTaskStore = store;
        const olderPending = await store.createTask(createReviewInput({ headSha: "sha-a" }));
        const running = await store.createTask(createReviewInput({ headSha: "sha-b" }));
        await store.updateTask(running.id, {
          status: "RUNNING",
          startedAt: new Date(0).toISOString(),
        });

        const reserved = await latestStore.reserveMergeRequestReviewTask(createReviewInput({ headSha: "sha-a" }));

        expect(reserved.status).toBe("pending_latest_head");
        expect(reserved.enqueueTaskId).toBeUndefined();
        expect(reserved.task?.id).not.toBe(olderPending.id);
        expect(reserved.task?.headSha).toBe("sha-a");
        expect((await store.getTask(olderPending.id))?.status).toBe("SUPERSEDED");
        const lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
        expect(lifecycle.activeTaskId).toBe(running.id);
        expect(lifecycle.activeHeadSha).toBe("sha-b");
        expect(lifecycle.pendingTaskId).toBe(reserved.task?.id);
        expect(lifecycle.pendingHeadSha).toBe("sha-a");
      });
    });

    it("does not let a stray no-head RUNNING task displace a valid active lifecycle pointer", async () => {
      await withStore(createStore, async (store) => {
        const latestStore: LatestHeadTaskStore = store;
        const active = await latestStore.reserveMergeRequestReviewTask(createReviewInput({ trigger: "SLASH_REVIEW", headSha: "sha-a" }));
        await store.updateTask(active.task?.id ?? "", {
          status: "RUNNING",
          startedAt: new Date(0).toISOString(),
        });
        const stray = await store.createTask(createReviewInput({ headSha: undefined }));
        await store.updateTask(stray.id, {
          status: "RUNNING",
          startedAt: new Date(0).toISOString(),
        });

        const reserved = await latestStore.reserveMergeRequestReviewTask(createReviewInput({
          trigger: "MR_UPDATED_REVIEW",
          headSha: "sha-b",
          rerunReason: "head_sha_changed",
        }));

        expect(reserved.status).toBe("pending_latest_head");
        expect(reserved.enqueueTaskId).toBeUndefined();
        expect((await store.getTask(stray.id))?.status).toBe("RUNNING");
        const lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
        expect(lifecycle.activeTaskId).toBe(active.task?.id);
        expect(lifecycle.activeHeadSha).toBe("sha-a");
        expect(lifecycle.pendingTaskId).toBe(reserved.task?.id);
        expect(lifecycle.pendingHeadSha).toBe("sha-b");
      });
    });

    it("suppresses stale failed MR finalization through the store contract", async () => {
      await withStore(createStore, async (store) => {
        const latestStore: LatestHeadTaskStore = store;

        const active = await latestStore.reserveMergeRequestReviewTask(createReviewInput({ trigger: "SLASH_REVIEW", headSha: "sha-a" }));
        const pending = await latestStore.reserveMergeRequestReviewTask(createReviewInput({
          trigger: "MR_UPDATED_REVIEW",
          headSha: "sha-c",
          rerunReason: "head_sha_changed",
        }));
        await store.updateTask(active.task?.id ?? "", {
          status: "RUNNING",
          startedAt: new Date(0).toISOString(),
        });

        const finalized = await latestStore.finalizeMergeRequestReviewTask({
          taskId: active.task?.id ?? "",
          status: "FAILED",
          completedAt: new Date(1).toISOString(),
          errorMessage: "runner failed",
        });

        expect(finalized.task.status).toBe("SUPERSEDED");
        expect(finalized.shouldReport).toBe(false);
        expect(finalized.followUpTaskId).toBe(pending.task?.id);
        expect((await store.getTask(active.task?.id ?? ""))?.errorMessage).toBe("runner failed");
        const promotedLifecycle = await requireMergeRequestLifecycle(store, 123, 45);
        expect(promotedLifecycle.activeTaskId).toBe(pending.task?.id);
        expect(promotedLifecycle.activeHeadSha).toBe("sha-c");
        expect(promotedLifecycle.pendingTaskId).toBeUndefined();
        expect(promotedLifecycle.pendingHeadSha).toBeUndefined();
        expect(promotedLifecycle.lastReviewedSha).not.toBe("sha-a");
      });
    });

    it("suppresses stale blocked-auth MR finalization through the store contract", async () => {
      await withStore(createStore, async (store) => {
        const latestStore: LatestHeadTaskStore = store;

        const active = await latestStore.reserveMergeRequestReviewTask(createReviewInput({ trigger: "SLASH_REVIEW", headSha: "sha-a" }));
        const pending = await latestStore.reserveMergeRequestReviewTask(createReviewInput({
          trigger: "MR_UPDATED_REVIEW",
          headSha: "sha-c",
          rerunReason: "head_sha_changed",
        }));
        await store.updateTask(active.task?.id ?? "", {
          status: "RUNNING",
          startedAt: new Date(0).toISOString(),
        });

        const finalized = await latestStore.finalizeMergeRequestReviewTask({
          taskId: active.task?.id ?? "",
          status: "BLOCKED_AUTH",
          completedAt: new Date(1).toISOString(),
          errorMessage: "auth token expired",
        });

        expect(finalized.task.status).toBe("SUPERSEDED");
        expect(finalized.shouldReport).toBe(false);
        expect(finalized.followUpTaskId).toBe(pending.task?.id);
        expect((await store.getTask(active.task?.id ?? ""))?.errorMessage).toBe("auth token expired");
        const promotedLifecycle = await requireMergeRequestLifecycle(store, 123, 45);
        expect(promotedLifecycle.activeTaskId).toBe(pending.task?.id);
        expect(promotedLifecycle.activeHeadSha).toBe("sha-c");
        expect(promotedLifecycle.pendingTaskId).toBeUndefined();
        expect(promotedLifecycle.pendingHeadSha).toBeUndefined();
        expect(promotedLifecycle.lastReviewedSha).not.toBe("sha-a");
      });
    });

    it("finalizes an active MR review through the store contract when no pending head exists", async () => {
      await withStore(createStore, async (store) => {
        const latestStore: LatestHeadTaskStore = store;

        const active = await latestStore.reserveMergeRequestReviewTask(createReviewInput({ headSha: "sha-a" }));
        expect(active.status).toBe("enqueue");
        await store.updateTask(active.task?.id ?? "", {
          status: "RUNNING",
          startedAt: new Date(0).toISOString(),
        });

        const finalized = await latestStore.finalizeMergeRequestReviewTask({
          taskId: active.task?.id ?? "",
          status: "COMPLETED",
          completedAt: new Date(1).toISOString(),
        });

        expect(finalized.task.status).toBe("COMPLETED");
        expect(finalized.shouldReport).toBe(true);
        expect(finalized.followUpTaskId).toBeUndefined();
        const completed = await store.getTask(active.task?.id ?? "");
        expect(completed?.lastReviewedSha).toBe("sha-a");
        const lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
        expect(lifecycle.lastReviewedSha).toBe("sha-a");
        expect(lifecycle.activeTaskId).toBeUndefined();
        expect(lifecycle.activeHeadSha).toBeUndefined();
        expect(lifecycle.pendingTaskId).toBeUndefined();
        expect(lifecycle.pendingHeadSha).toBeUndefined();
      });
    });

    it("finalizes a failed active MR review through the store contract when no pending head exists", async () => {
      await withStore(createStore, async (store) => {
        const latestStore: LatestHeadTaskStore = store;

        const active = await latestStore.reserveMergeRequestReviewTask(createReviewInput({ headSha: "sha-a" }));
        expect(active.status).toBe("enqueue");
        await store.updateTask(active.task?.id ?? "", {
          status: "RUNNING",
          startedAt: new Date(0).toISOString(),
        });

        const finalized = await latestStore.finalizeMergeRequestReviewTask({
          taskId: active.task?.id ?? "",
          status: "FAILED",
          completedAt: new Date(1).toISOString(),
          errorMessage: "runner failed",
        });

        expect(finalized.task.status).toBe("FAILED");
        expect(finalized.shouldReport).toBe(true);
        expect(finalized.followUpTaskId).toBeUndefined();
        const failed = await store.getTask(active.task?.id ?? "");
        expect(failed?.errorMessage).toBe("runner failed");
        expect(failed?.lastReviewedSha).toBeUndefined();
        const lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
        expect(lifecycle.lastReviewedSha).toBeUndefined();
        expect(lifecycle.activeTaskId).toBeUndefined();
        expect(lifecycle.activeHeadSha).toBeUndefined();
        expect(lifecycle.pendingTaskId).toBeUndefined();
        expect(lifecycle.pendingHeadSha).toBeUndefined();
      });
    });

    it("reserves a re-requested review on an already reviewed head", async () => {
      await withStore(createStore, async (store) => {
        const latestStore: LatestHeadTaskStore = store;
        const reviewed = await store.createTask(createReviewInput({ headSha: "sha-a" }));
        await store.updateTask(reviewed.id, { status: "COMPLETED", completedAt: new Date(0).toISOString(), lastReviewedSha: "sha-a" });
        await store.upsertMergeRequestLifecycle({
          projectId: 123,
          mergeRequestIid: 45,
          containerId: "ci-agent-mr-123-45",
          workspacePath: "/tmp/ci-agent/group/project/mr-45",
          headSha: "sha-a",
          lastReviewedSha: "sha-a",
          status: "OPEN",
        });

        expect((await latestStore.reserveMergeRequestReviewTask(createReviewInput({ headSha: "sha-a" }))).reason)
          .toBe("head_sha_already_reviewed");
        const reRequested = await latestStore.reserveMergeRequestReviewTask(createReviewInput({ headSha: "sha-a", rerunReason: "review_re_requested" }));
        expect(reRequested.status).toBe("enqueue");
        expect(reRequested.task?.id).not.toBe(reviewed.id);
        expect((await store.getTask(reRequested.enqueueTaskId!))).toMatchObject({ headSha: "sha-a", rerunReason: "review_re_requested" });
      });
    });

    it("ignores already reviewed MR heads through the store contract", async () => {
      await withStore(createStore, async (store) => {
        const latestStore: LatestHeadTaskStore = store;
        const reviewed = await store.createTask(createReviewInput({ headSha: "sha-a" }));
        await store.updateTask(reviewed.id, {
          status: "COMPLETED",
          completedAt: new Date(0).toISOString(),
          lastReviewedSha: "sha-a",
        });
        await store.upsertMergeRequestLifecycle({
          projectId: 123,
          mergeRequestIid: 45,
          containerId: "ci-agent-mr-123-45",
          workspacePath: "/tmp/ci-agent/group/project/mr-45",
          headSha: "sha-c",
          lastReviewedSha: "sha-c",
          status: "OPEN",
        });

        const duplicateReviewed = await latestStore.reserveMergeRequestReviewTask(createReviewInput({ headSha: "sha-a" }));

        expect(duplicateReviewed.status).toBe("ignored");
        expect(duplicateReviewed.reason).toBe("head_sha_already_reviewed");
        expect(duplicateReviewed.enqueueTaskId).toBeUndefined();
        expect(await store.listTasks()).toHaveLength(1);

        const newHead = await latestStore.reserveMergeRequestReviewTask(createReviewInput({
          trigger: "MR_UPDATED_REVIEW",
          headSha: "sha-d",
          rerunReason: "head_sha_changed",
        }));
        expect(newHead.status).toBe("enqueue");
        expect(newHead.task?.headSha).toBe("sha-d");
        expect(newHead.enqueueTaskId).toBe(newHead.task?.id);
        expect(await store.listTasks()).toHaveLength(2);
      });
    });

    it("scopes already-reviewed SHA dedupe to project and MR", async () => {
      await withStore(createStore, async (store) => {
        const latestStore: LatestHeadTaskStore = store;
        const reviewed = await store.createTask(createReviewInput({ headSha: "sha-shared" }));
        await store.updateTask(reviewed.id, {
          status: "COMPLETED",
          completedAt: new Date(0).toISOString(),
          lastReviewedSha: "sha-shared",
        });
        await store.upsertMergeRequestLifecycle({
          projectId: 123,
          mergeRequestIid: 45,
          containerId: "ci-agent-mr-123-45",
          workspacePath: "/tmp/ci-agent/group/project/mr-45",
          headSha: "sha-shared",
          lastReviewedSha: "sha-shared",
          status: "OPEN",
        });

        const sameProjectOtherMr = await latestStore.reserveMergeRequestReviewTask(createReviewInput({
          project: { id: 123, pathWithNamespace: "group/project" },
          mergeRequest: {
            iid: 46,
            title: "Other feature",
            sourceBranch: "feature-other",
            targetBranch: "main",
          },
          headSha: "sha-shared",
          containerId: "ci-agent-mr-123-46",
          workspacePath: "/tmp/ci-agent/group/project/mr-46",
        }));
        const otherProjectSameMr = await latestStore.reserveMergeRequestReviewTask(createReviewInput({
          project: { id: 124, pathWithNamespace: "group/other-project" },
          mergeRequest: {
            iid: 45,
            title: "Other project feature",
            sourceBranch: "feature-other-project",
            targetBranch: "main",
          },
          headSha: "sha-shared",
          containerId: "ci-agent-mr-124-45",
          workspacePath: "/tmp/ci-agent/group/other-project/mr-45",
        }));

        expect(sameProjectOtherMr.status).toBe("enqueue");
        expect(sameProjectOtherMr.task?.headSha).toBe("sha-shared");
        expect(otherProjectSameMr.status).toBe("enqueue");
        expect(otherProjectSameMr.task?.headSha).toBe("sha-shared");
        expect(await store.listTasks()).toHaveLength(3);
        const sameProjectLifecycle = await requireMergeRequestLifecycle(store, 123, 46);
        expect(sameProjectLifecycle.activeTaskId).toBe(sameProjectOtherMr.task?.id);
        const otherProjectLifecycle = await requireMergeRequestLifecycle(store, 124, 45);
        expect(otherProjectLifecycle.activeTaskId).toBe(otherProjectSameMr.task?.id);
      });
    });

    it("reserves independent active heads per project and MR", async () => {
      await withStore(createStore, async (store) => {
        const latestStore: LatestHeadTaskStore = store;
        const first = await latestStore.reserveMergeRequestReviewTask(createReviewInput({
          headSha: "sha-45",
        }));
        const sameProjectOtherMr = await latestStore.reserveMergeRequestReviewTask(createReviewInput({
          project: { id: 123, pathWithNamespace: "group/project" },
          mergeRequest: {
            iid: 46,
            title: "Other feature",
            sourceBranch: "feature-other",
            targetBranch: "main",
          },
          headSha: "sha-46",
          containerId: "ci-agent-mr-123-46",
          workspacePath: "/tmp/ci-agent/group/project/mr-46",
        }));
        const otherProjectSameMr = await latestStore.reserveMergeRequestReviewTask(createReviewInput({
          project: { id: 124, pathWithNamespace: "group/other-project" },
          mergeRequest: {
            iid: 45,
            title: "Other project feature",
            sourceBranch: "feature-other-project",
            targetBranch: "main",
          },
          headSha: "sha-124-45",
          containerId: "ci-agent-mr-124-45",
          workspacePath: "/tmp/ci-agent/group/other-project/mr-45",
        }));

        expect(first.status).toBe("enqueue");
        expect(sameProjectOtherMr.status).toBe("enqueue");
        expect(otherProjectSameMr.status).toBe("enqueue");
        expect(await store.listTasks()).toHaveLength(3);

        const firstLifecycle = await requireMergeRequestLifecycle(store, 123, 45);
        expect(firstLifecycle.activeTaskId).toBe(first.task?.id);
        expect(firstLifecycle.activeHeadSha).toBe("sha-45");
        expect(firstLifecycle.pendingTaskId).toBeUndefined();
        const sameProjectLifecycle = await requireMergeRequestLifecycle(store, 123, 46);
        expect(sameProjectLifecycle.activeTaskId).toBe(sameProjectOtherMr.task?.id);
        expect(sameProjectLifecycle.activeHeadSha).toBe("sha-46");
        const otherProjectLifecycle = await requireMergeRequestLifecycle(store, 124, 45);
        expect(otherProjectLifecycle.activeTaskId).toBe(otherProjectSameMr.task?.id);
        expect(otherProjectLifecycle.activeHeadSha).toBe("sha-124-45");
      });
    });

    it("does not treat failed, blocked-auth, or superseded historical heads as reviewed", async () => {
      for (const terminalStatus of ["FAILED", "BLOCKED_AUTH", "SUPERSEDED"] as const) {
        await withStore(createStore, async (store) => {
          const latestStore: LatestHeadTaskStore = store;
          const historical = await store.createTask(createReviewInput({ headSha: "sha-retry" }));
          await store.updateTask(historical.id, {
            status: terminalStatus,
            completedAt: new Date(0).toISOString(),
            errorMessage: "previous attempt did not complete review",
          });
          await store.upsertMergeRequestLifecycle({
            projectId: 123,
            mergeRequestIid: 45,
            containerId: "ci-agent-mr-123-45",
            workspacePath: "/tmp/ci-agent/group/project/mr-45",
            headSha: "sha-current",
            status: "OPEN",
          });

          const retry = await latestStore.reserveMergeRequestReviewTask(createReviewInput({ headSha: "sha-retry" }));

          expect(retry.status).toBe("enqueue");
          expect(retry.task?.id).not.toBe(historical.id);
          expect(retry.task?.headSha).toBe("sha-retry");
          expect(retry.enqueueTaskId).toBe(retry.task?.id);
          expect(await store.listTasks()).toHaveLength(2);
        });
      }
    });

    it("ignores MR reservations when a closed lifecycle tombstone exists", async () => {
      await withStore(createStore, async (store) => {
        const latestStore: LatestHeadTaskStore = store;
        await store.closeMergeRequestLifecycle(123, 45);

        const ignored = await latestStore.reserveMergeRequestReviewTask(createReviewInput({ headSha: "sha-a" }));

        expect(ignored.status).toBe("ignored");
        expect(ignored.reason).toBe("merge_request_closed");
        expect(ignored.enqueueTaskId).toBeUndefined();
        expect(await store.listTasks()).toHaveLength(0);
        expect((await store.getMergeRequestLifecycle(123, 45))?.status).toBe("CLOSED");
      });
    });

    it("clears latest-head lifecycle pointers when closing an MR lifecycle", async () => {
      await withStore(createStore, async (store) => {
        const latestStore: LatestHeadTaskStore = store;
        const active = await latestStore.reserveMergeRequestReviewTask(createReviewInput({ headSha: "sha-a" }));
        const pending = await latestStore.reserveMergeRequestReviewTask(createReviewInput({
          trigger: "MR_UPDATED_REVIEW",
          headSha: "sha-c",
          rerunReason: "head_sha_changed",
        }));
        expect(active.task?.id).toBeDefined();
        expect(pending.task?.id).toBeDefined();

        const closed = requireLifecycle(await store.closeMergeRequestLifecycle(123, 45), "123!45");

        expect(closed.status).toBe("CLOSED");
        expect(closed.activeTaskId).toBeUndefined();
        expect(closed.activeHeadSha).toBeUndefined();
        expect(closed.pendingTaskId).toBeUndefined();
        expect(closed.pendingHeadSha).toBeUndefined();
      });
    });

    it("does not promote pending heads when stale finalization races with lifecycle close", async () => {
      await withStore(createStore, async (store) => {
        const latestStore: LatestHeadTaskStore = store;
        const active = await latestStore.reserveMergeRequestReviewTask(createReviewInput({ headSha: "sha-a" }));
        const pending = await latestStore.reserveMergeRequestReviewTask(createReviewInput({
          trigger: "MR_UPDATED_REVIEW",
          headSha: "sha-c",
          rerunReason: "head_sha_changed",
        }));
        await store.updateTask(active.task?.id ?? "", {
          status: "RUNNING",
          startedAt: new Date(0).toISOString(),
        });
        await store.closeMergeRequestLifecycle(123, 45);

        const finalized = await latestStore.finalizeMergeRequestReviewTask({
          taskId: active.task?.id ?? "",
          status: "COMPLETED",
          completedAt: new Date(2).toISOString(),
        });

        expect(finalized.task.status).toBe("CANCELLED");
        expect(finalized.shouldReport).toBe(false);
        expect(finalized.followUpTaskId).toBeUndefined();
        expect((await store.getTask(pending.task?.id ?? ""))?.status).toBe("PENDING");
        const lifecycle = await requireMergeRequestLifecycle(store, 123, 45);
        expect(lifecycle.status).toBe("CLOSED");
        expect(lifecycle.activeTaskId).toBeUndefined();
        expect(lifecycle.activeHeadSha).toBeUndefined();
        expect(lifecycle.pendingTaskId).toBeUndefined();
        expect(lifecycle.pendingHeadSha).toBeUndefined();
      });
    });

    /**
     * The console pages the queue with a keyset cursor, so the page boundary
     * has to be exact: an off-by-one either drops a task from the operator's
     * view entirely or repeats it forever as they scroll.
     */
    it("walks the whole queue exactly once through the page cursor", async () => {
      await withStore(createStore, async (store) => {
        const created: string[] = [];
        for (let index = 0; index < 7; index += 1) {
          const task = await store.createTask(createReviewInput({
            trigger: "MR_UPDATED_REVIEW",
            headSha: `page-${index}`,
            rerunReason: `page-${index}`,
          }));
          created.push(task.id);
        }

        const seen: string[] = [];
        let cursor = undefined as Awaited<ReturnType<TaskStore["listTaskPage"]>>["nextCursor"];
        let pages = 0;
        do {
          const page = await store.listTaskPage({ limit: 3, ...(cursor ? { cursor } : {}) });
          seen.push(...page.tasks.map((task) => task.id));
          cursor = page.nextCursor;
          pages += 1;
          // Guards against a cursor that never advances, which would otherwise
          // hang the suite rather than fail it.
          expect(pages).toBeLessThanOrEqual(5);
        } while (cursor);

        expect(seen).toHaveLength(created.length);
        expect(new Set(seen).size).toBe(created.length);
        expect([...seen].sort()).toEqual([...created].sort());
        // Newest first by the cursor's own total order. Deliberately NOT
        // compared against `listTasks`: that orders by `createdAt` alone,
        // which is ambiguous for rows created in the same millisecond — the
        // very case the id tiebreak exists to resolve.
        const positions = await Promise.all(seen.map(async (id) => {
          const task = await store.getTask(id);
          return `${task!.createdAt}|${task!.id}`;
        }));
        expect(positions).toEqual([...positions].sort().reverse());
      });
    });

    /**
     * The counts drive the status tiles, which describe the queue rather than
     * the page — reporting the page's counts would make the tiles change as
     * the operator scrolls.
     */
    it("reports whole-queue status counts per project alongside a page", async () => {
      await withStore(createStore, async (store) => {
        const running = await store.createTask(createReviewInput({ headSha: "counts-running" }));
        await store.updateTask(running.id, { status: "RUNNING", startedAt: new Date(0).toISOString() });
        const failed = await store.createTask(createReviewInput({
          trigger: "MR_UPDATED_REVIEW",
          headSha: "counts-failed",
          rerunReason: "counts-failed",
        }));
        await store.updateTask(failed.id, { status: "FAILED", completedAt: new Date(1).toISOString() });
        const done = await store.createTask(createReviewInput({
          trigger: "MR_UPDATED_REVIEW",
          headSha: "counts-done",
          rerunReason: "counts-done",
        }));
        await store.updateTask(done.id, { status: "COMPLETED", completedAt: new Date(2).toISOString() });
        // A clean run whose report never landed needs attention, so it counts
        // as failed rather than completed.
        const reportFailed = await store.createTask(createReviewInput({
          trigger: "MR_UPDATED_REVIEW",
          headSha: "counts-report-failed",
          rerunReason: "counts-report-failed",
        }));
        await store.updateTask(reportFailed.id, {
          status: "COMPLETED",
          completedAt: new Date(3).toISOString(),
          reportStatus: "FAILED_FINAL",
        });

        // A page of one, so any count derived from the page would be wrong.
        const page = await store.listTaskPage({ limit: 1 });
        expect(page.tasks).toHaveLength(1);
        const counts = page.statusCounts.find((entry) => entry.projectId === 123);
        expect(counts).toMatchObject({ all: 4, running: 1, failed: 2, completed: 1, blocked: 0 });
      });
    });

    /**
     * A RUNNING task at a page boundary routinely completes before the next
     * request arrives. Locating the cursor row then failed — it no longer
     * matched the filter — and the scroll ended early with matching tasks
     * still unread.
     */
    it("keeps paging when the cursor task stops matching the filter", async () => {
      await withStore(createStore, async (store) => {
        const running: string[] = [];
        for (let index = 0; index < 4; index += 1) {
          const task = await store.createTask(createReviewInput({
            trigger: "MR_UPDATED_REVIEW",
            headSha: `cursor-gone-${index}`,
            rerunReason: `cursor-gone-${index}`,
          }));
          await store.updateTask(task.id, { status: "RUNNING", startedAt: new Date(index).toISOString() });
          running.push(task.id);
        }

        const first = await store.listTaskPage({ limit: 2, filter: "running" });
        expect(first.tasks).toHaveLength(2);
        expect(first.nextCursor).toBeDefined();

        // The page-boundary task finishes between the two requests.
        await store.updateTask(first.tasks[1]!.id, {
          status: "COMPLETED",
          completedAt: new Date(9).toISOString(),
        });

        const second = await store.listTaskPage({ limit: 2, filter: "running", cursor: first.nextCursor! });
        // The two still-running tasks after the cursor must still arrive.
        expect(second.tasks).toHaveLength(2);
        const seen = [...first.tasks, ...second.tasks].map((task) => task.id);
        expect([...seen].sort()).toEqual([...running].sort());
      });
    });

    it("omits the whole-queue counts when the caller says it already has them", async () => {
      await withStore(createStore, async (store) => {
        await store.createTask(createReviewInput({ headSha: "skip-counts" }));

        const page = await store.listTaskPage({ limit: 10, skipStatusCounts: true });
        // Each count set is a full-queue aggregate; a request that reads
        // several pages must not pay for it more than once.
        expect(page.statusCounts).toEqual([]);
        expect(page.tasks.length).toBeGreaterThan(0);
      });
    });

    it("filters the page in the store, and the filter narrows both page and cursor", async () => {
      await withStore(createStore, async (store) => {
        const runningIds: string[] = [];
        for (let index = 0; index < 3; index += 1) {
          const task = await store.createTask(createReviewInput({
            trigger: "MR_UPDATED_REVIEW",
            headSha: `filter-running-${index}`,
            rerunReason: `filter-running-${index}`,
          }));
          await store.updateTask(task.id, { status: "RUNNING", startedAt: new Date(index).toISOString() });
          runningIds.push(task.id);
        }
        const completed = await store.createTask(createReviewInput({
          trigger: "MR_UPDATED_REVIEW",
          headSha: "filter-completed",
          rerunReason: "filter-completed",
        }));
        await store.updateTask(completed.id, { status: "COMPLETED", completedAt: new Date(9).toISOString() });

        const first = await store.listTaskPage({ limit: 2, filter: "running" });
        expect(first.tasks).toHaveLength(2);
        expect(first.nextCursor).toBeDefined();
        const second = await store.listTaskPage({ limit: 2, filter: "running", cursor: first.nextCursor! });
        const seen = [...first.tasks, ...second.tasks].map((task) => task.id);

        expect([...seen].sort()).toEqual([...runningIds].sort());
        expect(seen).not.toContain(completed.id);
      });
    });

    /**
     * The grouped queue (docs/design/task-list-grouping.md). Postgres groups
     * with `groupBy … having`, the in-memory store in JS; both are checked
     * against one reference built from `listTasks` with the shared rules, for
     * every filter, walking small pages so each boundary is crossed.
     */
    it("pages the queue by group, identically under every filter", async () => {
      await withStore(createStore, async (store) => {
        await seedGroupedQueue(store);
        const all = await store.listTasks();
        // Every MR / issue / standalone task got the key the shared rule gives.
        expect(new Set(all.map((task) => taskGroupKey(task)))).toEqual(
          new Set([`mr:123:45`, `mr:123:46`, `issue:123:7`, `mr:456:9`, "project:123:SKILL_COMMAND", "project:123:PROFILE_HARVEST", "project:456:PROFILE_HARVEST"]),
        );

        for (const filter of TASK_QUEUE_FILTERS) {
          const rows = all
            // A status filter also finds groups by their view tasks (discoversTaskGroup).
            .filter((task) => discoversTaskGroup(task, filter) && taskMatchesFilter(task, filter))
            .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
          const expected = new Map<string, { count: number; latest: string; lastActivityAt: string }>();
          for (const task of rows) {
            const key = taskGroupKey(task);
            const entry = expected.get(key);
            if (entry) entry.count += 1;
            else expected.set(key, { count: 1, latest: task.id, lastActivityAt: task.createdAt });
          }

          const seen: Array<{ key: string; lastActivityAt: string }> = [];
          let cursor: TaskGroupCursor | undefined;
          let counted = 0;
          let pages = 0;
          do {
            const page = await store.listTaskGroupPage({ limit: 2, filter, ...(cursor ? { cursor } : {}) });
            if (pages === 0) {
              const total = page.statusCounts.reduce((sum, entry) => sum + (filter === "all" ? entry.all : entry[filter]), 0);
              // The tiles count rows, so they must equal the sum of the groups' counts.
              expect(total, filter).toBe(rows.length);
            }
            for (const group of page.groups) {
              const want = expected.get(group.key);
              expect(want, `${filter} ${group.key}`).toBeDefined();
              expect(group.taskCount, `${filter} ${group.key}`).toBe(want!.count);
              expect(group.latestTask.id, `${filter} ${group.key}`).toBe(want!.latest);
              expect(group.lastActivityAt, `${filter} ${group.key}`).toBe(want!.lastActivityAt);
              counted += group.taskCount;
              seen.push({ key: group.key, lastActivityAt: group.lastActivityAt });
            }
            cursor = page.nextCursor;
            pages += 1;
            expect(pages).toBeLessThanOrEqual(10);
          } while (cursor);

          expect(seen.map((group) => group.key).sort(), filter).toEqual([...expected.keys()].sort());
          expect(seen, filter).toEqual([...seen].sort(compareTaskGroups));
          expect(counted, filter).toBe(rows.length);
        }
      });
    });

    it("limits grouped pages and all status counts to one project", async () => {
      await withStore(createStore, async (store) => {
        await seedGroupedQueue(store);
        const all = await store.listTasks();
        const scoped = all.filter((task) => task.project.id === 456);
        const page = await store.listTaskGroupPage({ limit: 10, projectId: 456 });
        expect(page.groups.map((group) => group.key).sort()).toEqual(["mr:456:9", "project:456:PROFILE_HARVEST"]);
        expect(page.statusCounts).toEqual([{
          projectId: 456,
          ...Object.fromEntries(TASK_QUEUE_FILTERS.map((filter) =>
            [filter, scoped.filter((task) => discoversTaskGroup(task, filter) && taskMatchesFilter(task, filter)).length])),
        }]);
      });
    });

    it("filters project object kinds before paging and counting", async () => {
      await withStore(createStore, async (store) => {
        await seedGroupedQueue(store);
        const issues = await store.listTaskGroupPage({ limit: 1, projectId: 123, kind: "issue" });
        expect(issues.groups.map((group) => group.key)).toEqual(["issue:123:7"]);
        expect(issues.nextCursor).toBeUndefined();
        expect(issues.statusCounts).toMatchObject([{ projectId: 123, all: issues.groups[0]?.taskCount }]);
        const other = await store.listTaskGroupPage({ limit: 1, projectId: 456, kind: "issue" });
        expect(other).toEqual({ groups: [], statusCounts: [] });
      });
    });

    it("summarizes a group with its title and kind, and never lists review-view tasks as rows", async () => {
      await withStore(createStore, async (store) => {
        await seedGroupedQueue(store);
        const page = await store.listTaskGroupPage({ limit: 50 });
        const mr = page.groups.find((group) => group.key === "mr:123:45");
        expect(mr).toMatchObject({ kind: "mr", iid: 45, title: "Add feature", project: { id: 123 } });
        // Three reviews and a fix; the two view tasks are not rows.
        expect(mr?.taskCount).toBe(4);
        expect(page.groups.find((group) => group.key === "issue:123:7")).toMatchObject({ kind: "issue", iid: 7, title: "Plan rollout" });
        expect(page.groups.find((group) => group.key === "project:123:SKILL_COMMAND")).toMatchObject({ kind: "project", taskCount: 1 });
        // One row per project for its harvests, however they were started.
        expect(page.groups.find((group) => group.key === "project:123:PROFILE_HARVEST")).toMatchObject({ kind: "project", taskCount: 3, project: { id: 123 } });
        expect(page.groups.find((group) => group.key === "project:456:PROFILE_HARVEST")).toMatchObject({ kind: "project", taskCount: 1 });
        expect(page.groups.some((group) => group.latestTask.trigger === "MR_REVIEW_VIEW")).toBe(false);
        const singleRun = page.groups.find(group => group.key === "mr:123:46");
        expect(singleRun).toMatchObject({ taskCount: 1, expandable: false });
        const view = await store.createTask(createReviewInput({
          trigger: "MR_REVIEW_VIEW",
          mergeRequest: singleRun!.latestTask.mergeRequest!,
          headSha: singleRun!.latestTask.headSha!,
          payload: { reviewView: { viewId: "group-single-view", reviewTaskId: singleRun!.latestTask.id } },
          rerunReason: "group-single-view",
        }));
        await store.updateTask(view.id, { status: "RUNNING" });
        const withView = await store.listTaskGroupPage({ limit: 50 });
        expect(withView.groups.find(group => group.key === "mr:123:46")).toMatchObject({ taskCount: 1, expandable: true });
        const running = await store.listTaskGroupPage({ limit: 50, filter: "running" });
        expect(running.groups.find(group => group.key === "mr:123:46")).toMatchObject({
          latestTask: { id: view.id }, taskCount: 1, expandable: false,
        });
      });
    });

    it("lists every task of one group, review-view tasks included, newest first", async () => {
      await withStore(createStore, async (store) => {
        const seed = await seedGroupedQueue(store);
        const tasks = await store.listTaskGroupTasks("mr:123:45");
        expect(tasks).toHaveLength(6);
        expect(tasks.map((task) => task.id)).toEqual(expect.arrayContaining(seed.viewTaskIds));
        const positions = tasks.map((task) => `${task.createdAt}|${task.id}`);
        expect(positions).toEqual([...positions].sort().reverse());
        expect(await store.listTaskGroupTasks("project:123:SKILL_COMMAND")).toEqual([
          expect.objectContaining({ id: seed.standalone.id }),
        ]);
        expect(await store.listTaskGroupTasks("mr:999:1")).toEqual([]);
      });
    });

    describe("agent credentials and bindings", () => {
      it("conditionally updates a credential without overwriting changed identity, files or disable state", async () => {
        await withStore(createStore, async (store) => {
          const credential = await store.createCredential(credentialInput({ id: "cred-guard", fingerprint: "fp-1",
            disabledReason: "ax_backend_stopped_without_auth_sync" }));
          const patch = { verifiedOk: true, disabledReason: null };
          for (const change of [
            { ownerGitlabUserId: 99 }, { ownerUsername: "other" }, { storageDir: "replacement" },
            { fingerprint: "fp-2" }, { disabledReason: "owner_blocked" },
          ]) {
            await store.updateCredential(credential.id, change);
            expect(await store.updateCredential(credential.id, patch, credential)).toBeUndefined();
            expect((await store.getCredential(credential.id))?.verifiedOk).toBeUndefined();
            await store.updateCredential(credential.id, { ownerGitlabUserId: credential.ownerGitlabUserId,
              ownerUsername: credential.ownerUsername, storageDir: credential.storageDir ?? null,
              fingerprint: credential.fingerprint ?? null, disabledReason: credential.disabledReason ?? null });
          }
          expect(await store.updateCredential(credential.id, patch, credential)).toMatchObject({ verifiedOk: true });
          expect((await store.getCredential(credential.id))?.disabledReason).toBeUndefined();
          await store.deleteCredential(credential.id);
          expect(await store.updateCredential(credential.id, patch, credential)).toBeUndefined();
        });
      });

      it("round-trips credentials by id and owner", async () => {
        await withStore(createStore, async (store) => {
          const mine = await store.createCredential(credentialInput({ id: "cred-a", label: "alpha" }));
          const also = await store.createCredential(credentialInput({ id: "cred-b", label: "beta" }));
          await store.createCredential(credentialInput({
            id: "cred-c",
            label: "gamma",
            ownerGitlabUserId: 99,
            ownerUsername: "other",
          }));

          expect(await store.getCredential(mine.id)).toEqual(mine);
          expect(await store.getCredential("missing")).toBeUndefined();
          expect((await store.listCredentialsByOwner(7)).map((item) => item.id)).toEqual([mine.id, also.id]);
          expect((await store.listAllCredentials()).map((item) => item.id)).toEqual(["cred-a", "cred-b", "cred-c"]);
        });
      });

      it("updates only the patched columns", async () => {
        await withStore(createStore, async (store) => {
          const credential = await store.createCredential(credentialInput({ id: "cred-update" }));

          await store.updateCredential(credential.id, {
            verifiedOk: true,
            verifiedAt: new Date(1000).toISOString(),
            disabledReason: "owner_blocked",
          });
          const afterVerify = await store.getCredential(credential.id);
          expect(afterVerify?.verifiedOk).toBe(true);
          expect(afterVerify?.disabledReason).toBe("owner_blocked");

          await store.updateCredential(credential.id, { label: "renamed" });
          const afterLabel = await store.getCredential(credential.id);
          expect(afterLabel?.label).toBe("renamed");
          expect(afterLabel?.verifiedOk).toBe(true);
          expect(afterLabel?.disabledReason).toBe("owner_blocked");
        });
      });

      it("hands ownership over without touching the other columns", async () => {
        await withStore(createStore, async (store) => {
          const credential = await store.createCredential(
            credentialInput({ id: "cred-owner", label: "migrated-codex", verifiedOk: true }),
          );
          await store.updateCredential(credential.id, { disabledReason: "migration_owner_missing" });

          await store.updateCredential(credential.id, {
            ownerGitlabUserId: 42,
            ownerUsername: "new.owner",
          });
          const handed = await store.getCredential(credential.id);
          expect(handed?.ownerGitlabUserId).toBe(42);
          expect(handed?.ownerUsername).toBe("new.owner");
          expect(handed?.label).toBe("migrated-codex");
          expect(handed?.verifiedOk).toBe(true);
          expect(handed?.disabledReason).toBe("migration_owner_missing");

          // A later patch that omits the owner keys must not roll them back.
          await store.updateCredential(credential.id, { label: "renamed", disabledReason: null });
          const afterLabel = await store.getCredential(credential.id);
          expect(afterLabel?.ownerGitlabUserId).toBe(42);
          expect(afterLabel?.ownerUsername).toBe("new.owner");
          expect(afterLabel?.disabledReason).toBeUndefined();
        });
      });

      it("clears a column only when the patch value is explicitly null", async () => {
        await withStore(createStore, async (store) => {
          const credential = await store.createCredential(credentialInput({ id: "cred-tri-state" }));
          await store.updateCredential(credential.id, {
            disabledReason: "owner_blocked",
            verificationCode: "abc",
          });

          await store.updateCredential(credential.id, { disabledReason: undefined });
          expect((await store.getCredential(credential.id))?.disabledReason).toBe("owner_blocked");

          await store.updateCredential(credential.id, { disabledReason: null });
          const cleared = await store.getCredential(credential.id);
          expect(cleared?.disabledReason).toBeUndefined();
          expect(cleared?.verificationCode).toBe("abc");
        });
      });

      it("returns undefined when updating a missing credential", async () => {
        await withStore(createStore, async (store) => {
          await expect(store.updateCredential("missing", { label: "x" })).resolves.toBeUndefined();
        });
      });

      it("cascades binding deletion when a credential is deleted", async () => {
        await withStore(createStore, async (store) => {
          const credential = await store.createCredential(credentialInput({ id: "cred-cascade" }));
          await store.createCredentialBinding(bindingInput({ credentialId: credential.id, targetRef: "42" }));
          await store.createCredentialBinding(bindingInput({ credentialId: credential.id, targetKind: "system" }));

          expect(await store.deleteCredential(credential.id)).toBe(true);
          expect(await store.deleteCredential(credential.id)).toBe(false);
          expect(await store.listCredentialBindingsByCredential(credential.id)).toEqual([]);
          expect(await store.listCredentialBindingsByTarget("project", "42")).toEqual([]);
        });
      });

      it("rejects a duplicate binding on the same target", async () => {
        await withStore(createStore, async (store) => {
          const credential = await store.createCredential(credentialInput({ id: "cred-dup" }));
          await store.createCredentialBinding(bindingInput({ credentialId: credential.id, targetRef: "42" }));

          await expect(
            store.createCredentialBinding(bindingInput({ credentialId: credential.id, targetRef: "42" })),
          ).rejects.toBeInstanceOf(CredentialBindingConflictError);
          expect(await store.listCredentialBindingsByCredential(credential.id)).toHaveLength(1);
        });
      });

      it("rejects a duplicate system binding even though its targetRef is null", async () => {
        await withStore(createStore, async (store) => {
          const credential = await store.createCredential(credentialInput({ id: "cred-dup-system" }));
          await store.createCredentialBinding(bindingInput({ credentialId: credential.id, targetKind: "system" }));

          await expect(
            store.createCredentialBinding(bindingInput({ credentialId: credential.id, targetKind: "system" })),
          ).rejects.toBeInstanceOf(CredentialBindingConflictError);
          expect(await store.listCredentialBindingsByCredential(credential.id)).toHaveLength(1);
        });
      });

      it("drops the targetRef supplied for a system binding", async () => {
        await withStore(createStore, async (store) => {
          const credential = await store.createCredential(credentialInput({ id: "cred-system-ref" }));
          const binding = await store.createCredentialBinding(bindingInput({
            credentialId: credential.id,
            targetKind: "system",
            targetRef: "whatever",
          }));

          expect(binding.targetRef).toBeUndefined();
          await expect(
            store.createCredentialBinding(bindingInput({ credentialId: credential.id, targetKind: "system" })),
          ).rejects.toBeInstanceOf(CredentialBindingConflictError);
        });
      });

      it("keeps secret material out of every credential summary", async () => {
        await withStore(createStore, async (store) => {
          const credential = await store.createCredential(credentialInput({
            id: "cred-secret",
            storageDir: "cred-secret",
            encryptedMaterial: Uint8Array.from([1, 2, 3]),
            fingerprint: "fp-1",
            verificationCode: "code-1",
          }));
          await store.createCredentialBinding(bindingInput({ credentialId: credential.id, targetRef: "42" }));

          const summaries = [
            (await store.listCredentialBindingsByTarget("project", "42"))[0]!.credential,
            (await store.listAllCredentialSummaries())[0]!,
            (await store.listCredentialSummariesByOwner(7))[0]!,
          ];
          for (const summary of summaries) {
            expect(summary).not.toHaveProperty("encryptedMaterial");
            expect(summary).not.toHaveProperty("verificationCode");
            expect(summary).not.toHaveProperty("storageDir");
            expect(summary).not.toHaveProperty("fingerprint");
            expect(summary.label).toBe("alpha");
            expect(summary.method).toBe("apikey");
            expect(summary.ownerUsername).toBe("owner");
            expect(summary.ownerGitlabUserId).toBe(7);
          }

          // The full-row methods are the server-internal ones and must keep it.
          expect((await store.listAllCredentials())[0]?.encryptedMaterial).toEqual(Uint8Array.from([1, 2, 3]));
        });
      });

      it("accepts a copilot credential without an agent", async () => {
        await withStore(createStore, async (store) => {
          const credential = await store.createCredential(credentialInput({
            id: "cred-copilot",
            method: "copilot",
            agent: undefined,
          }));
          await store.createCredentialBinding(bindingInput({ credentialId: credential.id, targetRef: "42" }));

          const bindings = await store.listCredentialBindingsByTarget("project", "42");
          expect(bindings).toHaveLength(1);
          expect(bindings[0]?.credential.agent).toBeUndefined();
          expect(bindings[0]?.credential.method).toBe("copilot");
        });
      });

      it("enforces the agent/method invariant", async () => {
        await withStore(createStore, async (store) => {
          await expect(
            store.createCredential(credentialInput({ id: "cred-bad-1", method: "oauth", agent: undefined })),
          ).rejects.toBeInstanceOf(CredentialInputError);
          await expect(
            store.createCredential(credentialInput({ id: "cred-bad-2", method: "copilot", agent: "codex" })),
          ).rejects.toBeInstanceOf(CredentialInputError);
        });
      });

      it("rejects a binding for a credential that does not exist", async () => {
        await withStore(createStore, async (store) => {
          await expect(
            store.createCredentialBinding(bindingInput({ credentialId: "nope", targetRef: "42" })),
          ).rejects.toBeInstanceOf(CredentialInputError);
        });
      });

      it("resolves bindings for several targets in one query", async () => {
        await withStore(createStore, async (store) => {
          const first = await store.createCredential(credentialInput({ id: "cred-multi-1" }));
          const second = await store.createCredential(credentialInput({ id: "cred-multi-2" }));
          await store.createCredentialBinding(bindingInput({ credentialId: first.id, targetRef: "42" }));
          await store.createCredentialBinding(bindingInput({
            credentialId: first.id,
            targetKind: "group",
            targetRef: "a/b",
          }));
          await store.createCredentialBinding(bindingInput({
            credentialId: first.id,
            targetKind: "group",
            targetRef: "other/x",
          }));
          await store.createCredentialBinding(bindingInput({ credentialId: first.id, targetKind: "system" }));
          await store.createCredentialBinding(bindingInput({ credentialId: second.id, targetKind: "system" }));

          const resolved = await store.listCredentialBindingsForTargets([
            { targetKind: "project", targetRef: "42" },
            { targetKind: "group", targetRef: "a/b" },
            { targetKind: "system" },
          ]);

          expect(resolved).toHaveLength(4);
          expect(resolved.map((binding) => binding.targetRef).filter(Boolean).sort()).toEqual(["42", "a/b"]);
          expect(resolved.filter((binding) => binding.targetKind === "system")).toHaveLength(2);
          expect(await store.listCredentialBindingsForTargets([])).toEqual([]);
        });
      });

      it("refuses a blank targetRef instead of widening the query", async () => {
        await withStore(createStore, async (store) => {
          const credential = await store.createCredential(credentialInput({ id: "cred-blank" }));

          await expect(store.listCredentialBindingsByTarget("group")).rejects.toBeInstanceOf(CredentialInputError);
          await expect(store.listCredentialBindingsByTarget("project", "")).rejects.toBeInstanceOf(CredentialInputError);
          await expect(store.listCredentialBindingsByTarget("group", "  ")).rejects.toBeInstanceOf(CredentialInputError);
          await expect(store.listCredentialBindingsForTargets([
            { targetKind: "project", targetRef: "42" },
            { targetKind: "group" },
          ])).rejects.toBeInstanceOf(CredentialInputError);
          await expect(
            store.createCredentialBinding(bindingInput({ credentialId: credential.id, targetRef: "" })),
          ).rejects.toBeInstanceOf(CredentialInputError);
        });
      });

      it("orders same-target bindings by boundAt descending", async () => {
        await withStore(createStore, async (store) => {
          const older = await store.createCredential(credentialInput({ id: "cred-older" }));
          const newer = await store.createCredential(credentialInput({ id: "cred-newer" }));
          await store.createCredentialBinding(bindingInput({
            credentialId: older.id,
            targetRef: "42",
            boundAt: new Date(1_000).toISOString(),
          }));
          await store.createCredentialBinding(bindingInput({
            credentialId: newer.id,
            targetRef: "42",
            boundAt: new Date(2_000).toISOString(),
          }));

          const bindings = await store.listCredentialBindingsByTarget("project", "42");
          expect(bindings.map((binding) => binding.credentialId)).toEqual([newer.id, older.id]);
        });
      });

      it("reprioritizes a binding without deleting it", async () => {
        await withStore(createStore, async (store) => {
          const older = await store.createCredential(credentialInput({ id: "cred-priority-old" }));
          const newer = await store.createCredential(credentialInput({ id: "cred-priority-new" }));
          const binding = await store.createCredentialBinding(bindingInput({
            credentialId: older.id,
            targetKind: "system",
            boundAt: "2026-09-10T10:00:00.000Z",
          }));
          await store.createCredentialBinding(bindingInput({
            credentialId: newer.id,
            targetKind: "system",
            boundAt: "2026-09-10T11:00:00.000Z",
          }));

          await expect(store.prioritizeCredentialBinding(
            binding.id,
            "2026-09-10T12:00:00.000Z",
          )).resolves.toMatchObject({ id: binding.id, boundByUserId: binding.boundByUserId });
          expect((await store.listCredentialBindingsByTarget("system")).map((item) => item.credentialId))
            .toEqual([older.id, newer.id]);
          await expect(store.prioritizeCredentialBinding("missing", new Date().toISOString()))
            .resolves.toBeUndefined();
        });
      });

      it("normalizes offset timestamps to UTC so both stores order bindings alike", async () => {
        await withStore(createStore, async (store) => {
          // `+08:00` is 18:00 local = 10:00 UTC, i.e. genuinely earlier than the
          // 11:00Z sibling even though it sorts later as a plain string.
          const offset = await store.createCredential(credentialInput({
            id: "cred-offset",
            verifiedAt: "2026-09-10T18:00:00+08:00",
          }));
          const utc = await store.createCredential(credentialInput({ id: "cred-utc" }));
          expect(offset.verifiedAt).toBe("2026-09-10T10:00:00.000Z");
          expect((await store.getCredential(offset.id))?.verifiedAt).toBe("2026-09-10T10:00:00.000Z");

          await store.createCredentialBinding(bindingInput({
            credentialId: offset.id,
            targetRef: "77",
            boundAt: "2026-09-10T18:00:00+08:00",
          }));
          await store.createCredentialBinding(bindingInput({
            credentialId: utc.id,
            targetRef: "77",
            boundAt: "2026-09-10T11:00:00Z",
          }));

          const bindings = await store.listCredentialBindingsByTarget("project", "77");
          expect(bindings.map((binding) => binding.credentialId)).toEqual([utc.id, offset.id]);
          expect(bindings[1]?.boundAt).toBe("2026-09-10T10:00:00.000Z");

          const updated = await store.updateCredential(utc.id, { verifiedAt: "2026-09-10T18:00:00+08:00" });
          expect(updated?.verifiedAt).toBe("2026-09-10T10:00:00.000Z");
          await expect(
            store.createCredentialBinding(bindingInput({ credentialId: utc.id, targetRef: "78", boundAt: "nope" })),
          ).rejects.toBeInstanceOf(CredentialInputError);
        });
      });

      it("rejects a credential whose explicit id already exists", async () => {
        await withStore(createStore, async (store) => {
          const first = await store.createCredential(credentialInput({ id: "cred-dup", label: "first" }));
          await expect(
            store.createCredential(credentialInput({ id: "cred-dup", label: "second" })),
          ).rejects.toBeInstanceOf(CredentialInputError);
          expect((await store.getCredential(first.id))?.label).toBe("first");
        });
      });

      it("does not remove a deployment binding reprioritized or remapped after confirmation", async () => {
        await withStore(createStore, async (store) => {
          const credential = await store.createCredential(credentialInput({ id: "cred-unset" }));
          const initial = await store.createCredentialBinding({
            ...bindingInput({ credentialId: credential.id, targetKind: "system" }), runnerAgent: "codex",
          });
          const current = await store.prioritizeCredentialBinding(initial.id, "2099-01-01T00:00:00.000Z");
          expect(current).toBeDefined();
          expect(await store.deleteCredentialBinding(initial.id, initial)).toBe(false);
          const updated = await store.updateCredentialBindingModelMapping(initial.id, { model: "example" });
          expect(updated).toBeDefined();
          expect(await store.deleteCredentialBinding(initial.id, current!)).toBe(false);
          expect(await store.deleteCredentialBinding(initial.id, updated!)).toBe(true);
        });
      });

      it("deletes a binding without touching its credential", async () => {
        await withStore(createStore, async (store) => {
          const credential = await store.createCredential(credentialInput({ id: "cred-unbind" }));
          const binding = await store.createCredentialBinding(bindingInput({
            credentialId: credential.id,
            targetRef: "42",
          }));

          expect(await store.getCredentialBinding(binding.id)).toMatchObject({ targetRef: "42" });
          expect(await store.deleteCredentialBinding(binding.id)).toBe(true);
          expect(await store.deleteCredentialBinding(binding.id)).toBe(false);
          expect(await store.getCredential(credential.id)).toBeDefined();
        });
      });

      it("keeps a lifecycle credentialId across upserts that omit it", async () => {
        await withStore(createStore, async (store) => {
          const base = {
            projectId: 601,
            mergeRequestIid: 1,
            containerId: "ci-agent-mr-601-1",
            workspacePath: "/tmp/ci-agent/group/project/mr-1",
            status: "OPEN",
          } as const;

          await store.upsertMergeRequestLifecycle({ ...base, credentialId: "cred-1" });
          expect((await store.getMergeRequestLifecycle(601, 1))?.credentialId).toBe("cred-1");

          await store.upsertMergeRequestLifecycle({ ...base });
          expect((await store.getMergeRequestLifecycle(601, 1))?.credentialId).toBe("cred-1");

          // What a resolver-driven caller writes when nothing resolved.
          await store.upsertMergeRequestLifecycle({ ...base, credentialId: undefined });
          expect((await store.getMergeRequestLifecycle(601, 1))?.credentialId).toBe("cred-1");

          await store.upsertMergeRequestLifecycle({ ...base, credentialId: "cred-2" });
          expect((await store.getMergeRequestLifecycle(601, 1))?.credentialId).toBe("cred-2");

          // null 是「这次没有凭证」的显式写入：留着旧值会让按凭证反查停掉一个
          // 与该凭证无关的容器，也会与容器标签（此时不写该键）不一致。
          await store.upsertMergeRequestLifecycle({ ...base, credentialId: null });
          expect((await store.getMergeRequestLifecycle(601, 1))?.credentialId).toBeUndefined();
          expect(await store.listOpenMergeRequestLifecyclesByCredential("cred-2")).toEqual([]);
        });
      });

      it("lists only open lifecycles for the given credential", async () => {
        await withStore(createStore, async (store) => {
          await store.upsertMergeRequestLifecycle({
            projectId: 602,
            mergeRequestIid: 1,
            containerId: "ci-agent-mr-602-1",
            workspacePath: "/tmp/ci-agent/group/project/mr-1",
            status: "OPEN",
            credentialId: "cred-1",
          });
          await store.upsertMergeRequestLifecycle({
            projectId: 602,
            mergeRequestIid: 2,
            containerId: "ci-agent-mr-602-2",
            workspacePath: "/tmp/ci-agent/group/project/mr-2",
            status: "CLOSED",
            closedAt: new Date(0).toISOString(),
            credentialId: "cred-1",
          });
          await store.upsertMergeRequestLifecycle({
            projectId: 602,
            mergeRequestIid: 3,
            containerId: "ci-agent-mr-602-3",
            workspacePath: "/tmp/ci-agent/group/project/mr-3",
            status: "OPEN",
            credentialId: "cred-2",
          });

          const open = await store.listOpenMergeRequestLifecyclesByCredential("cred-1");
          expect(open.map((lifecycle) => lifecycle.key)).toEqual([makeMergeRequestLifecycleKey(602, 1)]);
          expect(await store.listOpenMergeRequestLifecyclesByCredential("unknown")).toEqual([]);
        });
      });
    });

    describe("scope settings", () => {
      it("resolves prompt language through nested groups and clears a choice without touching the project prompt", async () => {
        await withStore(createStore, async (store) => {
          const project = { id: 42, pathWithNamespace: "org/sub/team/app" };
          const effective = () => resolvePromptLanguage(store, project);
          await store.updateSystemSettings({ promptLanguage: "zh-CN" });
          await store.updateGroupSettings("org", { promptLanguage: "en" });
          await store.updateGroupSettings("org/sub", { promptLanguage: "none" });
          await store.updateProjectSettings(42, { promptLanguage: "zh-CN" });
          await store.updateProjectSettings(42, { projectPrompt: "Check changes" });
          const overrides = await store.listPromptLanguageOverrides();
          expect(overrides.projectIds).toContain(42);
          expect(overrides.groupPaths).toEqual(expect.arrayContaining(["org", "org/sub"]));
          expect(await effective()).toEqual({ value: "zh-CN", source: { layer: "project" } });
          await store.updateProjectSettings(42, { promptLanguage: null });
          expect((await store.getProjectSettings(42)).projectPrompt).toBe("Check changes");
          expect(await effective()).toEqual({ value: "none", source: { layer: "group", groupPath: "org/sub" } });
          await store.updateGroupSettings("org/sub", { promptLanguage: null });
          const cleared = await store.listPromptLanguageOverrides();
          expect(cleared.projectIds).not.toContain(42);
          expect(cleared.groupPaths).not.toContain("org/sub");
          expect(await effective()).toEqual({ value: "en", source: { layer: "group", groupPath: "org" } });
          await store.updateGroupSettings("org", { promptLanguage: null });
          expect(await effective()).toEqual({ value: "zh-CN", source: { layer: "system" } });
          await store.updateSystemSettings({ promptLanguage: null });
          expect(await effective()).toEqual({ value: "none", source: { layer: "default" } });
        });
      });

      it("defaults the project's review view to inherit and keeps one row per project", async () => {
        await withStore(createStore, async (store) => {
          expect(await store.getProjectSettings(42)).toEqual({ projectId: 42, reviewViewMode: "inherit", reviewViewIgnoreRules: [], reviewAutoResolveMode: "inherit", reviewVisualVerification: null, reviewViewTiming: "inherit" });

          const enabled = await store.updateProjectSettings(42, { reviewViewMode: "on" }, 7);
          expect(enabled).toMatchObject({ projectId: 42, reviewViewMode: "on", updatedByUserId: 7 });
          expect(enabled.updatedAt).toEqual(expect.any(String));
          expect(await store.getProjectSettings(42)).toMatchObject({ reviewViewMode: "on", updatedByUserId: 7 });
          // Another project is untouched.
          expect(await store.getProjectSettings(43)).toEqual({ projectId: 43, reviewViewMode: "inherit", reviewViewIgnoreRules: [], reviewAutoResolveMode: "inherit", reviewVisualVerification: null, reviewViewTiming: "inherit" });

          // An empty patch keeps the value; a new author replaces the old one.
          expect(await store.updateProjectSettings(42, {}, 8)).toMatchObject({ reviewViewMode: "on", updatedByUserId: 8 });
          expect(await store.updateProjectSettings(42, { reviewViewMode: "off" })).toMatchObject({
            reviewViewMode: "off",
            updatedByUserId: 8,
          });
        });
      });

      it("stores the auto-resolve switch apart from the review view switch at every layer", async () => {
        await withStore(createStore, async (store) => {
          expect((await store.getSystemSettings()).reviewAutoResolveMode).toBe("default_off");
          await store.updateSystemSettings({ reviewAutoResolveMode: "default_on" }, 1);
          expect(await store.getSystemSettings()).toMatchObject({ reviewAutoResolveMode: "default_on", reviewViewMode: "default_off" });
          await store.updateProjectSettings(42, { reviewAutoResolveMode: "off" });
          expect(await store.getProjectSettings(42)).toMatchObject({ reviewAutoResolveMode: "off", reviewViewMode: "inherit" });
          await store.updateProjectSettings(42, { reviewViewMode: "on" });
          expect((await store.getProjectSettings(42)).reviewAutoResolveMode).toBe("off");
          await store.updateGroupSettings("org", { reviewAutoResolveMode: "on" });
          expect((await store.listGroupSettings(["org", "org/x"])).map((group) => group.reviewAutoResolveMode)).toEqual(["on", "inherit"]);
        });
      });

      it("stores the §20 generation timing apart from the switch at every layer", async () => {
        await withStore(createStore, async (store) => {
          expect((await store.getSystemSettings()).reviewViewTiming).toBe("on_open");
          await store.updateSystemSettings({ reviewViewTiming: "immediate" }, 1);
          expect(await store.getSystemSettings()).toMatchObject({ reviewViewTiming: "immediate", reviewViewMode: "default_off" });
          await store.updateProjectSettings(42, { reviewViewTiming: "on_open" });
          expect(await store.getProjectSettings(42)).toMatchObject({ reviewViewTiming: "on_open", reviewViewMode: "inherit" });
          await store.updateProjectSettings(42, { reviewViewMode: "on" });
          expect((await store.getProjectSettings(42)).reviewViewTiming).toBe("on_open");
          await store.updateGroupSettings("org", { reviewViewTiming: "immediate" });
          expect((await store.listGroupSettings(["org", "org/x"])).map((group) => group.reviewViewTiming)).toEqual(["immediate", "inherit"]);
        });
      });

      it("lists group settings in the order asked, defaulting groups without a row", async () => {
        await withStore(createStore, async (store) => {
          expect(await store.listGroupSettings([])).toEqual([]);
          await store.updateGroupSettings("org", { reviewViewMode: "on" }, 5);
          await store.updateGroupSettings("org/team", { reviewViewMode: "off" });
          const chain = await store.listGroupSettings(["org/team/sub", "org/team", "org"]);
          expect(chain.map((group) => [group.groupPath, group.reviewViewMode])).toEqual([
            ["org/team/sub", "inherit"],
            ["org/team", "off"],
            ["org", "on"],
          ]);
          expect(chain[2]).toMatchObject({ updatedByUserId: 5, updatedAt: expect.any(String) });
          // Paths match exactly, like a run preference's group scope.
          expect((await store.listGroupSettings(["Org"]))[0]?.reviewViewMode).toBe("inherit");
          expect(await store.updateGroupSettings("org", { reviewViewMode: "inherit" })).toMatchObject({
            groupPath: "org",
            reviewViewMode: "inherit",
            updatedByUserId: 5,
          });
        });
      });

      it("lists ignore rule preview targets per view, judging a group scope by each view's own task (§18.2.5)", async () => {
        await withStore(createStore, async (store) => {
          const addView = async (path: string, iid: number, headSha: string) => {
            const task = await store.createTask(createReviewInput({
              project: { id: 77, pathWithNamespace: path },
              mergeRequest: { iid, title: `MR ${iid} @ ${path}`, sourceBranch: "b", targetBranch: "main" },
              containerId: `ci-agent-mr-77-${iid}-${headSha}`,
              headSha,
            }));
            const { view } = await store.createReviewView({
              projectId: 77, mergeRequestIid: iid, generation: 1, headSha, baseSha: "b", startSha: "b", reviewTaskId: task.id, status: "GENERATING",
            });
            await store.updateReviewView(view.id, { diff: { baseSha: "b", startSha: "b", headSha, truncated: false, files: [] } });
            await new Promise((resolve) => setTimeout(resolve, 5));
            return view.id;
          };
          // The project moved from old/team to private/team; its old tasks stay.
          const before = await addView("old/team/app", 1, "h1");
          const after = await addView("private/team/app", 2, "h2");
          const ids = async (filter: Parameters<typeof store.listReviewViewPreviewTargets>[0]) =>
            (await store.listReviewViewPreviewTargets(filter)).map((target) => target.viewId);
          expect(await ids({ groupPath: "old/team", limit: 20 })).toEqual([before]);
          // Many later views in the new group must not crowd the old one's out of the limit.
          for (let iid = 10; iid < 22; iid += 1) await addView("private/team/app", iid, `n${iid}`);
          expect(await ids({ groupPath: "old/team", limit: 1 })).toEqual([before]);
          expect((await ids({ groupPath: "private", limit: 20 })).at(-1)).toEqual(after);
          expect((await ids({ projectId: 77, limit: 20 })).slice(-2)).toEqual([after, before]);
          expect(await ids({ limit: 1 })).not.toEqual([before]);
          // `_` is a literal character in a group path, never a wildcard.
          const underscored = await addView("a_b/app", 30, "u1");
          await addView("axb/app", 31, "u2");
          expect(await ids({ groupPath: "a_b", limit: 20 })).toEqual([underscored]);
          const [target] = await store.listReviewViewPreviewTargets({ groupPath: "old", limit: 20 });
          expect(target).toMatchObject({ projectPath: "old/team/app", title: "MR 1 @ old/team/app", mergeRequestIid: 1 });
        });
      });

      it("knows a project's path from its newest task (§18.2.5)", async () => {
        await withStore(createStore, async (store) => {
          expect(await store.getKnownProjectPath(123)).toBeUndefined();
          await store.createTask(createReviewInput());
          expect(await store.getKnownProjectPath(123)).toBe((await store.listTasks())[0]!.project.pathWithNamespace);
          expect(await store.getKnownProjectPath(999)).toBeUndefined();
        });
      });

      it("keeps each layer's ignore rules apart from its mode (§18.2.4)", async () => {
        await withStore(createStore, async (store) => {
          const rules = [
            { match: { kind: "glob" as const, pattern: "src/gen/**" }, action: "ignore" as const, note: "接口生成" },
            { match: { kind: "type" as const, type: "binary" as const }, action: "off" as const },
          ];
          await store.updateProjectSettings(42, { reviewViewMode: "on" });
          expect(await store.updateProjectSettings(42, { reviewViewIgnoreRules: rules }, 9)).toMatchObject({
            reviewViewMode: "on",
            reviewViewIgnoreRules: rules,
            updatedByUserId: 9,
          });
          // A mode change leaves the rules alone, and the other way round.
          expect(await store.updateProjectSettings(42, { reviewViewMode: "off" })).toMatchObject({ reviewViewIgnoreRules: rules });
          expect((await store.updateProjectSettings(42, { reviewViewIgnoreRules: [] })).reviewViewIgnoreRules).toEqual([]);
          expect((await store.getProjectSettings(42)).reviewViewMode).toBe("off");

          await store.updateGroupSettings("org", { reviewViewIgnoreRules: rules.slice(0, 1) });
          expect((await store.listGroupSettings(["org", "org/team"])).map((group) => group.reviewViewIgnoreRules)).toEqual([rules.slice(0, 1), []]);

          expect((await store.getSystemSettings()).reviewViewIgnoreRules).toEqual([]);
          expect((await store.updateSystemSettings({ reviewViewIgnoreRules: rules.slice(0, 1) })).reviewViewIgnoreRules).toEqual(rules.slice(0, 1));
        });
      });

      it("defaults the system review view to default_off and keeps a single row", async () => {
        await withStore(createStore, async (store) => {
          expect(await store.getSystemSettings()).toEqual({ reviewViewMode: "default_off", reviewViewIgnoreRules: [], reviewAutoResolveMode: "default_off", reviewVisualVerification: false, reviewViewTiming: "on_open" });
          expect(await store.updateSystemSettings({ reviewViewMode: "default_on" }, 3)).toMatchObject({
            reviewViewMode: "default_on",
            updatedByUserId: 3,
            updatedAt: expect.any(String),
          });
          expect(await store.updateSystemSettings({ reviewViewMode: "disabled" })).toMatchObject({
            reviewViewMode: "disabled",
            updatedByUserId: 3,
          });
          expect(await store.getSystemSettings()).toMatchObject({ reviewViewMode: "disabled" });
        });
      });
    });

    it("lists tasks by id and token usage events by project", async () => {
      await withStore(createStore, async (store) => {
        const first = await store.createTask(createReviewInput());
        const other = await store.createTask(createReviewInput({
          project: { id: 999, pathWithNamespace: "other/project" },
          containerId: "ci-agent-mr-999-45",
        }));
        const byId = await store.listTasksByIds([first.id, other.id, first.id, "missing"]);
        expect(byId.map((task) => task.id).sort()).toEqual([first.id, other.id].sort());
        expect(await store.listTasksByIds([])).toEqual([]);

        for (const task of [first, other]) {
          await store.addLog(task.id, "stdout", `${JSON.stringify({
            type: "turn.completed",
            thread_id: `thread-${task.id}`,
            usage: { input_tokens: 100, cached_input_tokens: 60, output_tokens: 40, total_tokens: 140 },
          })}\n`);
        }
        const all = await store.listTokenUsageEvents("1970-01-01T00:00:00.000Z", "2100-01-01T00:00:00.000Z");
        expect(all).toHaveLength(2);
        const scoped = await store.listTokenUsageEvents(
          "1970-01-01T00:00:00.000Z",
          "2100-01-01T00:00:00.000Z",
          { projectId: 123 },
        );
        expect(scoped.map((event) => event.taskId)).toEqual([first.id]);
      });
    });

    describe("run preferences", () => {
      it("round-trips the system row without a scopeRef", async () => {
        await withStore(createStore, async (store) => {
          const created = await store.upsertRunPreference({ scopeKind: "system" }, { defaultAgent: "claude" });
          expect(created.scopeKind).toBe("system");
          expect(created).not.toHaveProperty("scopeRef");
          expect(created.defaultAgent).toBe("claude");

          const loaded = await store.getRunPreference({ scopeKind: "system" });
          expect(loaded?.id).toBe(created.id);
          expect(loaded?.defaultAgent).toBe("claude");
          expect(await store.getRunPreference({ scopeKind: "project", scopeRef: "42" })).toBeUndefined();
        });
      });

      it("merges each patched field and leaves the rest alone", async () => {
        await withStore(createStore, async (store) => {
          await store.upsertRunPreference({ scopeKind: "system" }, { defaultAgent: "codex" });
          await store.upsertRunPreference({ scopeKind: "system" }, { perAgent: { codex: { model: "gpt-5" } } });
          const afterCodex = await store.getRunPreference({ scopeKind: "system" });
          expect(afterCodex?.defaultAgent).toBe("codex");
          expect(afterCodex?.perAgent).toEqual({ codex: { model: "gpt-5" } });

          await store.upsertRunPreference({ scopeKind: "system" }, { perAgent: { claude: { effort: "high" } } });
          const afterClaude = await store.getRunPreference({ scopeKind: "system" });
          expect(afterClaude?.perAgent).toEqual({ codex: { model: "gpt-5" }, claude: { effort: "high" } });
          expect(afterClaude?.defaultAgent).toBe("codex");
        });
      });

      it("clears only what the patch sets to null and keeps the row itself", async () => {
        await withStore(createStore, async (store) => {
          await store.upsertRunPreference({ scopeKind: "system" }, {
            defaultAgent: "codex",
            perAgent: { codex: { model: "gpt-5", effort: "high" }, claude: { model: "sonnet" } },
          });

          const withoutModel = await store.upsertRunPreference({ scopeKind: "system" }, {
            perAgent: { codex: { model: null } },
          });
          expect(withoutModel.perAgent).toEqual({ codex: { effort: "high" }, claude: { model: "sonnet" } });

          const withoutCodex = await store.upsertRunPreference({ scopeKind: "system" }, {
            perAgent: { codex: null },
          });
          expect(withoutCodex.perAgent).toEqual({ claude: { model: "sonnet" } });

          const emptied = await store.upsertRunPreference({ scopeKind: "system" }, {
            defaultAgent: null,
            perAgent: null,
          });
          expect(emptied).not.toHaveProperty("perAgent");
          expect(emptied).not.toHaveProperty("defaultAgent");
          // An emptied row still exists: "cleared here" and "never configured
          // here" are different answers for scope resolution.
          expect(await store.getRunPreference({ scopeKind: "system" })).toBeDefined();
        });
      });

      it("keeps one row per scope across repeated upserts", async () => {
        await withStore(createStore, async (store) => {
          const first = await store.upsertRunPreference({ scopeKind: "system" }, { defaultAgent: "codex" });
          const second = await store.upsertRunPreference({ scopeKind: "system" }, { defaultAgent: "claude" });
          expect(second.id).toBe(first.id);
          expect(await store.listRunPreferences([{ scopeKind: "system" }])).toHaveLength(1);
        });
      });

      it("lists only the scopes it was asked for", async () => {
        await withStore(createStore, async (store) => {
          await store.upsertRunPreference({ scopeKind: "system" }, { defaultAgent: "codex" });
          await store.upsertRunPreference({ scopeKind: "project", scopeRef: "42" }, { defaultAgent: "claude" });
          await store.upsertRunPreference({ scopeKind: "group", scopeRef: "team/sub" }, { defaultAgent: "opencode" });
          await store.upsertRunPreference({ scopeKind: "user", scopeRef: "7" }, { defaultAgent: "codex" });

          const all = await store.listRunPreferences([
            { scopeKind: "system" },
            { scopeKind: "project", scopeRef: "42" },
            { scopeKind: "group", scopeRef: "team/sub" },
            { scopeKind: "user", scopeRef: "7" },
            { scopeKind: "project", scopeRef: "999" },
          ]);
          expect(all.map((row) => `${row.scopeKind}:${row.scopeRef ?? ""}`).sort()).toEqual([
            "group:team/sub",
            "project:42",
            "system:",
            "user:7",
          ]);
          expect(await store.listRunPreferences([])).toEqual([]);
        });
      });

      it("rejects blank scope refs and values models.json would refuse", async () => {
        await withStore(createStore, async (store) => {
          await expect(store.upsertRunPreference({ scopeKind: "project", scopeRef: "  " }, {}))
            .rejects.toThrowError(expect.objectContaining({ name: "RunPreferenceInputError" }));
          await expect(store.getRunPreference({ scopeKind: "group", scopeRef: "" }))
            .rejects.toThrowError(expect.objectContaining({ name: "RunPreferenceInputError" }));
          for (const patch of [
            { defaultAgent: "gemini" },
            { perAgent: { gemini: { model: "x" } } },
            { perAgent: { codex: { model: "gpt 5" } } },
            { perAgent: { codex: { model: "x".repeat(129) } } },
            { perAgent: { codex: { effort: "insane" } } },
          ]) {
            await expect(
              store.upsertRunPreference({ scopeKind: "system" }, patch as never),
            ).rejects.toThrowError(expect.objectContaining({ name: "RunPreferenceInputError" }));
          }
        });
      });

      it("deletes a row once and reports whether it deleted anything", async () => {
        await withStore(createStore, async (store) => {
          await store.upsertRunPreference({ scopeKind: "project", scopeRef: "42" }, { defaultAgent: "claude" });
          expect(await store.deleteRunPreference({ scopeKind: "project", scopeRef: "42" })).toBe(true);
          expect(await store.deleteRunPreference({ scopeKind: "project", scopeRef: "42" })).toBe(false);
          expect(await store.getRunPreference({ scopeKind: "project", scopeRef: "42" })).toBeUndefined();
        });
      });

      it("returns copies, not the stored perAgent object", async () => {
        await withStore(createStore, async (store) => {
          const created = await store.upsertRunPreference({ scopeKind: "system" }, {
            perAgent: { codex: { model: "gpt-5" } },
          });
          created.perAgent!.codex!.model = "tampered";
          expect((await store.getRunPreference({ scopeKind: "system" }))?.perAgent)
            .toEqual({ codex: { model: "gpt-5" } });
        });
      });
    });
  });
}

function credentialInput(patch: Partial<CreateCredentialInput> = {}): CreateCredentialInput {
  return {
    agent: "codex",
    method: "apikey",
    label: "alpha",
    ownerGitlabUserId: 7,
    ownerUsername: "owner",
    ...patch,
  };
}

function bindingInput(patch: {
  credentialId: string;
  targetKind?: "project" | "group" | "system";
  targetRef?: string;
  boundAt?: string;
}): {
  credentialId: string;
  targetKind: "project" | "group" | "system";
  targetRef?: string;
  boundByUserId: number;
  boundAt?: string;
} {
  return {
    credentialId: patch.credentialId,
    targetKind: patch.targetKind ?? "project",
    targetRef: patch.targetRef,
    boundByUserId: 7,
    ...(patch.boundAt !== undefined ? { boundAt: patch.boundAt } : {}),
  };
}

function createReviewInput(patch: Partial<CreateTaskInput> = {}): CreateTaskInput {
  return {
    trigger: "MR_ASSIGNED_REVIEW",
    project: { id: 123, pathWithNamespace: "group/project" },
    mergeRequest: {
      iid: 45,
      title: "Add feature",
      sourceBranch: "feature",
      targetBranch: "main",
    },
    agent: "codex",
    payload: { object_kind: "merge_request" },
    headSha: "sha-1",
    containerId: "ci-agent-mr-123-45",
    workspacePath: "/tmp/ci-agent/group/project/mr-45",
    ...patch,
  };
}

/**
 * A queue with every grouping shape: one MR with reviews, a fix and two
 * review-view tasks, a second MR, an issue, an MR in another project, and a
 * task with neither MR nor issue. Statuses vary so each filter selects a
 * different subset of each group.
 */
async function seedGroupedQueue(store: TaskStore): Promise<{ standalone: Task; viewTaskIds: string[] }> {
  const statuses: Array<Task["status"]> = ["COMPLETED", "FAILED", "RUNNING", "BLOCKED_AUTH", "COMPLETED", "PENDING"];
  let next = 0;
  const create = async (input: CreateTaskInput): Promise<Task> => {
    const task = await store.createTask({ ...input, rerunReason: `group-seed-${next}` });
    const status = statuses[next % statuses.length]!;
    next += 1;
    return store.updateTask(task.id, {
      status,
      ...(status === "COMPLETED" || status === "FAILED" ? { completedAt: new Date(next).toISOString() } : {}),
    });
  };
  const reviews: Task[] = [];
  for (let index = 0; index < 3; index += 1) {
    reviews.push(await create(createReviewInput({ trigger: "MR_UPDATED_REVIEW", headSha: `group-review-${index}` })));
  }
  await create(createReviewInput({ trigger: "SLASH_FIX", headSha: "group-fix" }));
  const viewTaskIds: string[] = [];
  for (const [index, review] of reviews.slice(0, 2).entries()) {
    const view = await create(createReviewInput({
      trigger: "MR_REVIEW_VIEW",
      headSha: `group-review-${index}`,
      payload: { reviewView: { viewId: `view-${index}`, reviewTaskId: review.id, coldStart: false } },
    }));
    viewTaskIds.push(view.id);
  }
  await create(createReviewInput({
    headSha: "group-mr-46",
    mergeRequest: { iid: 46, title: "Other MR", sourceBranch: "other", targetBranch: "main" },
  }));
  await create(createIssueInput());
  await create(createIssueInput({ trigger: "ISSUE_PLAN_REVISED" }));
  await create(createReviewInput({
    headSha: "group-other-project",
    project: { id: 456, pathWithNamespace: "group/other" },
    mergeRequest: { iid: 9, title: "Elsewhere", sourceBranch: "x", targetBranch: "main" },
  }));
  const standalone = await create(createReviewInput({ trigger: "SKILL_COMMAND", mergeRequest: undefined, headSha: undefined }));
  // Project-level harvests: daily, manual and a backfill batch share the project's group.
  for (const [index, harvest] of [{ manual: false }, { manual: true }, { manual: false, backfill: { batch: 1 } }].entries()) {
    await create(createReviewInput({
      trigger: "PROFILE_HARVEST",
      mergeRequest: undefined,
      headSha: undefined,
      payload: { profileHarvest: harvest },
      dedupeSuffix: `group-harvest-${index}`,
    }));
  }
  await create(createReviewInput({
    trigger: "PROFILE_HARVEST",
    project: { id: 456, pathWithNamespace: "group/other" },
    mergeRequest: undefined,
    headSha: undefined,
    payload: { profileHarvest: { manual: false } },
    dedupeSuffix: "group-harvest-other",
  }));
  return { standalone, viewTaskIds };
}

function createIssueInput(patch: Partial<CreateTaskInput> = {}): CreateTaskInput {
  return {
    trigger: "ISSUE_ASSIGNED_PLAN",
    project: { id: 123, pathWithNamespace: "group/project" },
    issue: {
      iid: 7,
      title: "Plan rollout",
      description: "Need a plan.",
      state: "opened",
    },
    agent: "codex",
    payload: { object_kind: "issue" },
    ...patch,
  };
}

function createIssueSnapshot(
  taskId: string,
  patch: Partial<IssueContextSnapshot> = {},
): IssueContextSnapshot {
  return {
    contextSnapshotId: "ctx-1",
    taskId,
    trigger: "ISSUE_ASSIGNED_PLAN",
    selector: "issue-plan",
    contextFetchedAt: new Date(10_000).toISOString(),
    maxItems: 5,
    maxBytes: 1_000,
    includedBytes: 24,
    truncated: false,
    omittedItemCount: 0,
    latestIncludedNoteId: 3,
    latestQueriedNoteId: 3,
    redaction: { applied: false, rules: [] },
    issue: {
      iid: 7,
      title: "Plan rollout",
      description: "Need a plan.",
      state: "opened",
    },
    notes: [
      {
        id: 3,
        orderKey: "2026-06-01T00:03:00.000Z:3",
        authorUsername: "maintainer",
        authorIsBot: false,
        system: false,
        createdAt: "2026-06-01T00:03:00.000Z",
        updatedAt: "2026-06-01T00:03:00.000Z",
        body: "Context note",
        redactedBodyHash: "a".repeat(64),
        redacted: false,
      },
    ],
    ...patch,
  };
}

let claimableTaskCounter = 0;

async function createClaimableReportRetry(
  store: TaskStore,
    options: {
      reportAttempts: number;
      nextReportAt?: string;
      reportStatus?: Task["reportStatus"];
    },
): Promise<Task> {
  claimableTaskCounter += 1;
  const task = await store.createTask(createReviewInput({
    trigger: "MR_UPDATED_REVIEW",
    headSha: `claim-${claimableTaskCounter}`,
    rerunReason: `claim-${claimableTaskCounter}`,
  }));
  return store.updateTask(task.id, {
    status: "COMPLETED",
    completedAt: new Date(0).toISOString(),
    reportStatus: options.reportStatus ?? "RETRY_SCHEDULED",
    reportAttempts: options.reportAttempts,
    nextReportAt: options.nextReportAt,
    lastReportError: "GitLab request failed 503: unavailable",
  });
}

/** `withStore` plus the handle's `pinAuditCreatedAt`, defaulting to a no-op for stores that cannot pin. */
async function withAuditStore(
  createStore: TaskStoreContractOptions["createStore"],
  run: (store: TaskStore, pinCreatedAt: (ids: readonly string[], iso: string) => Promise<void>) => Promise<void>,
): Promise<void> {
  const handle = await createStore();
  try {
    await run(handle.store, handle.pinAuditCreatedAt ?? (async () => {}));
  } finally {
    await handle.cleanup?.();
  }
}

async function withStore(
  createStore: TaskStoreContractOptions["createStore"],
  run: (store: TaskStore) => Promise<void>,
): Promise<void> {
  const handle = await createStore();
  try {
    await run(handle.store);
  } finally {
    await handle.cleanup?.();
  }
}

async function requireMergeRequestLifecycle(
  store: Pick<TaskStore, "getMergeRequestLifecycle">,
  projectId: number,
  mergeRequestIid: number,
): Promise<MergeRequestLifecycle> {
  return requireLifecycle(
    await store.getMergeRequestLifecycle(projectId, mergeRequestIid),
    `${projectId}!${mergeRequestIid}`,
  );
}

function requireLifecycle(
  lifecycle: MergeRequestLifecycle | undefined,
  label: string,
): MergeRequestLifecycle {
  if (!lifecycle) {
    throw new Error(`Expected merge request lifecycle ${label}`);
  }
  return lifecycle;
}
