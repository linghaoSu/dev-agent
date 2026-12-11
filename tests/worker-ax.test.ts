import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { createPrivateQuestionEvidenceReader } from "../apps/server/src/modules/review-view/question-evidence.ts";
import type { TaskExecutionCancellation } from "../apps/server/src/ports/task-execution-cancellation.ts";
import type { ReviewViewAskSelection } from "../apps/server/src/ports/review-view-question.ts";
import type { ControlledTaskStart } from "../apps/server/src/ports/controlled-task-execution.ts";
import type { WorkerPreparationDependencies } from "../apps/server/src/worker.ts";
import { createEnforceWorker } from "./helpers/enforce-worker.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { GitLabClient, GitLabRequestError } from "../packages/gitlab/src/client.ts";
import { AxAgentExecutionPendingError, taskAxAgentExecutionId } from "../apps/server/src/runtime/ax/execution/ax-task-agent.ts";
import { runAxExecution } from "../apps/server/src/runtime/ax/execution/checkpoint.ts";
import { expireAxOwnedTerminalClaim } from "../apps/server/src/runtime/ax/credentials/ax-credential-reservation.ts";
import { ensureTaskAxControlledBackend } from "../apps/server/src/runtime/ax/task/task-controlled-backend.ts";
import { prepareControlledRuntime, type ControlledRuntimeRecord } from "../apps/server/src/task-control-runtime.ts";
import { PrismaTaskControlStore, registerTaskControlInitialTurn, claimTaskControlInitialTurn, reduceTaskControl, reduceTaskControlUsage,
  taskControlHash, type TaskControlState } from "../apps/server/src/task-control.ts";
import { createTaskControlledStopAttestation } from "../apps/server/src/task-controlled-retention.ts";
import { syntheticBirth, syntheticIsolationPolicy, syntheticIsolationRecord } from "./helpers/controlled-runtime-fixture.ts";
import { planAxExecution } from "../packages/runner/src/ax/execution.ts";
import { codexBridgeBindingHash } from "../packages/runner/src/codex-controlled-bridge.ts";
import { loadConfig } from "../apps/server/src/config.ts";
import { createCopilotCredentialDelivery } from "../apps/server/src/credential-delivery.ts";
import { createProxyTaskTokenService } from "../apps/server/src/proxy-task-token.ts";
import * as credentialStorage from "../apps/server/src/credential-storage.ts";
import { enableAxStatusNoteDrain, drainAxStatusNoteWork, scheduleClaimedQueuedStatusNote, scheduleRunningStatusNoteUpdate } from "../apps/server/src/status-note.ts";
import { mergeRunnerContextReusePayload, runnerContextReuseEnabled, type ResolvedRunnerContextReuse } from "../apps/server/src/context-reuse.ts";
import { planHash } from "../apps/server/src/plan-artifacts.ts";
import { buildIssueRunnerContextReuse } from "../apps/server/src/http/task-rerun.ts";
import { takePlanStatusNote } from "../apps/server/src/http/plan-chain.ts";
import type { AgentRunner } from "../packages/runner/src/agent-runner.ts";
import { GitLabReporter } from "../apps/server/src/reporter.ts";
import type { AxTask } from "../packages/runner/src/ax/client.ts";
import type { AxSubstrateReader } from "../packages/runner/src/ax/substrate-read.ts";
import type { AgentLog, Task } from "../packages/shared/src/index.ts";
import { enforceCredentialId } from "./helpers/enforce-fixture.ts";
import { GIT_CREDENTIAL_PATH, GIT_CREDENTIAL_URL_ENV, taskGitCredentialEnv } from "../apps/server/src/git-credential-grant.ts";
import { savedRunnerRoute } from "../apps/server/src/runner-route.ts";

const remote = vi.hoisted(() => ({ prepare: vi.fn(), run: vi.fn(), providerRun: vi.fn(), controlledRun: vi.fn(), finish: vi.fn(), operate: vi.fn() }));
vi.mock("../apps/server/src/runtime/ax/workspace/ax-task-workspace.ts", () => ({ prepareTaskAxWorkspace: remote.prepare, operateTaskAxWorkspace: remote.operate }));
vi.mock("../apps/server/src/runtime/ax/execution/ax-task-agent.ts", async (original) => ({ ...await original<object>(), runTaskAxNativeAgent: remote.run,
  runTaskAxProviderAgent: remote.providerRun }));
vi.mock("../apps/server/src/runtime/ax/execution/ax-task-controlled-agent.ts", () => ({ runTaskAxControlledAgent: remote.controlledRun }));
let root: string;
/** Fake `SELECT clock_timestamp()`: follows the (possibly fake) timer clock, like Date.now() did on the AX branch. */
const databaseNow = async () => [{ now: new Date() }];
afterEach(async () => { vi.useRealTimers(); vi.restoreAllMocks(); vi.clearAllMocks(); remote.run.mockReset(); remote.providerRun.mockReset(); remote.controlledRun.mockReset(); remote.prepare.mockReset(); remote.finish.mockReset(); remote.operate.mockReset(); if (root) await rm(root, { recursive: true, force: true }); });

async function fixture(trigger: "SLASH_REVIEW" | "SLASH_FIX" | "MR_FIX_PLAN_REVISED" | "SESSION_ASK" = "SLASH_REVIEW", pinned = true, contextHead = "b".repeat(40), agent: "codex" | "opencode" = "codex") {
  root = await mkdtemp(path.join(tmpdir(), "worker-ax-"));
  const home = path.join(root, "auth");
  await mkdir(home);
  await writeFile(path.join(home, "auth.json"), JSON.stringify({ tokens: { access_token: "fixture-access", refresh_token: "fixture-refresh" } }), { mode: 0o600 });
  const config = loadConfig({ GITLAB_URL: "https://gitlab.example", GITLAB_FE_PR_TOKEN: "fixture-token", CODEX_HOME: home });
  const store = new InMemoryStore();
  const task = await store.createTask({ trigger, ...(trigger === "SLASH_FIX" ? { command: { kind: "fix" as const, instruction: "Fix the fixture", noPlan: true } }
    : trigger === "MR_FIX_PLAN_REVISED" ? { command: { kind: "plan" as const, action: "revise" as const, feedback: "REVISE_FEEDBACK_KEEP_FROZEN_SCOPE" } }
    : trigger === "SESSION_ASK" ? { command: { kind: "ask" as const, message: "Ask about the old session" } } : {}), agent, project: { id: 1, pathWithNamespace: "test/ax" },
    mergeRequest: { iid: 1, sourceBranch: "feature", targetBranch: "main" }, ...(pinned ? { headSha: "a".repeat(40) } : {}), payload: {} });
  const docker = { executePrompt: vi.fn(), executePromptInContainer: vi.fn(), checkAuth: vi.fn(), ensurePersistentContainer: vi.fn() };
  const reporter = { reportSuccess: vi.fn(async (_task: Task, _logs: AgentLog[]) => {}), reportFailure: vi.fn(async () => {}) };
  const stopProcess = vi.fn(async (_ref: { atespace: string; name: string }, _processId: string) => ({
    state: "PROCESS_STATE_EXITED", exitCode: 0,
  }));
  const cancelSavedProcess = vi.fn<TaskExecutionCancellation["cancelSavedProcess"]>(async (taskId, revision) => {
    const checkpoint = (await store.getTask(taskId))?.runnerExecution;
    if (checkpoint?.revision !== revision || checkpoint.phase === "prepared" || checkpoint.phase === "exited") return { status: "not-applicable" };
    if (!checkpoint.processId) throw new Error("Expected the fixture's saved process");
    await stopProcess(checkpoint.execution.task, checkpoint.processId);
    return { status: "stopped" };
  });
  const sandboxes = new Map<string, AxTask>();
  // main judges AX leases on the database clock (databaseClock); the fake answers it.
  const ax = { finishWorkspaceWriter: remote.finish, guest: { stopProcess }, cancelSavedProcess, db: { $queryRaw: databaseNow }, atespace: "ci-agent", image: "ci-agent-ax-runner:local",
    client: { getTask: vi.fn(async (metadata) => sandboxes.get(metadata.name)),
      ensureTask: vi.fn(async (task: AxTask) => {
      if (!sandboxes.has(task.metadata.name)) sandboxes.set(task.metadata.name, { ...task, status: { phase: "Suspended" } });
      return sandboxes.get(task.metadata.name)!;
    }), resumeTask: vi.fn(async (metadata) => {
      const task = sandboxes.get(metadata.name)!;
      task.status = { phase: "Running" };
      return task;
    }),
      waitForReady: vi.fn(async (metadata) => ({ metadata })) },
    workspaceConfig: { gitlabUrl: config.gitlabUrl, gitlabToken: "fixture-token", defaultBranch: "main" }, timeoutMs: 1000 } as unknown as NonNullable<WorkerPreparationDependencies["ax"]>;
  ax.expireOwnedTerminalClaim = (input) => expireAxOwnedTerminalClaim(ax.db, store, input);
  const preparation: WorkerPreparationDependencies = {
    ax,
    contextProvider: pinned ? undefined : { getMergeRequestContext: async input => ({
      contextSnapshotId: `context-${task.id}`, taskId: input.taskId, trigger: input.trigger, selector: input.selector,
      contextFetchedAt: new Date().toISOString(), maxItems: input.maxItems, maxBytes: input.maxBytes,
      includedBytes: 0, truncated: false, omittedItemCount: 0, redaction: { applied: false, rules: [] },
      mergeRequest: { iid: 1, title: "Fixture", state: "opened", headSha: contextHead }, discussions: [],
    }) },
  };
  const worker = await createEnforceWorker(store, config, docker as unknown as AgentRunner, reporter as unknown as GitLabReporter, preparation);
  return { worker, config, store, task, ax, docker, reporter, stopProcess, cancelSavedProcess, preparation };
}

async function planRevisionFixture(agent: "codex" | "opencode" = "codex", trigger: "MR_FIX_PLAN_REVISED" | "SESSION_ASK" = "MR_FIX_PLAN_REVISED") {
  const f = await fixture(trigger, true, "b".repeat(40), agent);
  f.config.plannotatorExecutable = undefined;
  const previousTask = await f.store.createTask({ trigger: "MR_FIX_PLAN", agent, project: f.task.project,
    mergeRequest: f.task.mergeRequest, headSha: "c".repeat(40), generation: 2, payload: {} });
  // A persisted plan remains usable after its source runtime has been retired.
  await f.store.updateTask(previousTask.id, { status: "FAILED", completedAt: new Date(0).toISOString() });
  await f.store.addLog(previousTask.id, "stdout", "OLD_LOG_MUST_NOT_ENTER_REVISION_PROMPT");
  const markdown = "# Pinned prior plan\n\nFIRST_PINNED_PLAN_LINE\n" +
    Array.from({ length: 12 }, (_, i) => `- Frozen plan detail ${i + 1}`).join("\n") + "\nLAST_PINNED_PLAN_LINE\n";
  const sourcePath = path.join(root, "previous-plan.md");
  await writeFile(sourcePath, markdown, { mode: 0o600 });
  const artifact = await f.store.createMergeRequestPlanArtifact({ taskId: previousTask.id, projectId: f.task.project.id,
    mergeRequestIid: f.task.mergeRequest!.iid, headSha: previousTask.headSha!, generation: previousTask.generation!,
    sourceBranch: f.task.mergeRequest!.sourceBranch, targetBranch: f.task.mergeRequest!.targetBranch,
    planHash: planHash(markdown), sourcePath, sourceTokenHash: "fixture-source-hash",
    publicSourceUrl: "https://ci-agent.example/previous-plan.md", plannotatorUrl: "https://ci-agent.example/previous-plan" });
  const reuse = runnerContextReuseEnabled("mr_fix_plan", { source: "plan_artifact", taskId: previousTask.id,
    artifactId: artifact.id, planHash: artifact.planHash, projectId: artifact.projectId, mergeRequestIid: artifact.mergeRequestIid,
    headSha: artifact.headSha, generation: artifact.generation, sessionId: "OLD_NATIVE_SESSION_REFERENCE",
    contextSnapshotId: "OLD_CONTEXT_SNAPSHOT_REFERENCE" });
  const task = await f.store.updateTask(f.task.id, { generation: 1,
    payload: mergeRunnerContextReusePayload({ mrFixPlan: { source: { kind: "plan_revision" },
      previousArtifactId: artifact.id, previousPlanHash: artifact.planHash, previousTaskId: previousTask.id } }, reuse) });
  const boundary = f.worker as unknown as {
    prepareAxTask(task: Task, owner: string): Promise<Task>;
    prepareRunnerContextReuse(task: Task, owner: string): Promise<{ task: Task; contextReuse?: ResolvedRunnerContextReuse; codexResumeSessionId?: string }>;
  };
  const claim = async () => {
    const owner = "pinned-plan-revision";
    await f.store.claimProcessTask({ taskId: task.id, runOwner: owner, now: new Date().toISOString(),
      claimUntil: new Date(Date.now() + 60_000).toISOString(), workerPhase: "PREPARING" });
    return { task: (await f.store.getTask(task.id))!, owner };
  };
  return { ...f, task, previousTask, artifact, markdown, reuse, boundary, claim };
}

async function issuePlanTextFixture(
  mode: "revision" | "failed-revision",
  edit: "normal" | "clear" | "no-inherit" | "string-project" = "normal",
) {
  const f = await fixture();
  const { store } = f;
  const project = f.task.project;
  const issue = { iid: 9, title: "Issue plan fixture" };
  const markdown = "# Pinned issue plan\n\nISSUE_PLAN_MARKDOWN_SENTINEL\n";
  const sourcePath = path.join(root, "issue-plan-source.md");
  await writeFile(sourcePath, markdown);
  const plan = await store.createTask({ trigger: "ISSUE_ASSIGNED_PLAN", agent: "codex", project, issue, payload: {} });
  await store.updateTask(plan.id, { status: "FAILED", completedAt: new Date(0).toISOString() });
  const artifact = mode === "failed-revision" ? undefined : await store.createIssuePlanArtifact({
    taskId: plan.id, projectId: project.id, issueIid: issue.iid, planHash: planHash(markdown), sourcePath,
    sourceTokenHash: "fixture-hash", publicSourceUrl: "https://robot.example/plan.md", plannotatorUrl: "https://robot.example/plan",
  });
  const previous = plan;
  await store.updateTask(previous.id, { status: "FAILED_POLICY", completedAt: new Date(1).toISOString() });
  await store.addLog(previous.id, "stdout", "FAILED_ISSUE_RUN_SENTINEL");
  if (edit === "clear") {
    await store.createContextClearMarker({ projectId: project.id, issueIid: issue.iid, scope: "fix", actorUsername: "alice", gitlabNoteId: "clear" });
  }
  const command = { kind: "plan", action: "revise", feedback: "revise this issue",
    ...(edit === "no-inherit" ? { inheritContext: false } : {}) } as const;
  const reuse = await buildIssueRunnerContextReuse({ store, projectId: project.id, issueIid: issue.iid, command, latestArtifact: artifact });
  if (edit === "string-project" && reuse.previous) reuse.previous.projectId = String(project.id);
  const task = await store.createTask({
    trigger: "ISSUE_PLAN_REVISED", agent: "codex", project, issue, command,
    payload: mergeRunnerContextReusePayload({}, reuse),
  });
  const owner = "issue-plan-text";
  await store.claimProcessTask({ taskId: task.id, runOwner: owner, now: new Date().toISOString(),
    claimUntil: new Date(Date.now() + 60_000).toISOString(), workerPhase: "PREPARING" });
  const boundary = f.worker as unknown as {
    prepareAxTask(task: Task, owner: string): Promise<Task>;
    prepareRunnerContextReuse(task: Task, owner: string): Promise<{ contextReuse?: ResolvedRunnerContextReuse; codexResumeSessionId?: string }>;
  };
  const load = async () => (await store.getTask(task.id))!;
  return { ...f, task, previous, sourcePath, markdown,
    prepareSandbox: async () => boundary.prepareAxTask(await load(), owner),
    prepare: async () => boundary.prepareRunnerContextReuse(await load(), owner),
  };
}

async function issueImplementationRetryTextFixture() {
  const f = await fixture();
  const project = f.task.project;
  const issue = { iid: 9, title: "Issue implementation fixture" };
  const plan = await f.store.createTask({ trigger: "ISSUE_ASSIGNED_PLAN", agent: "codex", project, issue, payload: {} });
  const markdown = "# Approved issue plan\n";
  const sourcePath = path.join(root, "approved-issue-plan.md");
  await writeFile(sourcePath, markdown);
  const artifact = await f.store.createIssuePlanArtifact({
    taskId: plan.id, projectId: project.id, issueIid: issue.iid, planHash: planHash(markdown), sourcePath,
    sourceTokenHash: "fixture-source-hash", publicSourceUrl: "https://robot.example/plan.md", plannotatorUrl: "https://robot.example/plan",
  });
  const pin = { artifactId: artifact.id, planHash: artifact.planHash };
  const source = await f.store.createTask({
    trigger: "ISSUE_PLAN_APPROVED_IMPLEMENTATION", agent: "codex", project, issue, payload: { approvedPlan: pin },
  });
  await f.store.updateTask(source.id, { status: "FAILED_POLICY", completedAt: new Date(1).toISOString() });
  await f.store.addLog(source.id, "stdout", "FAILED_IMPLEMENTATION_TEXT");
  await f.store.approveIssuePlanArtifact({ artifactId: artifact.id, approvalNoteId: "approve", implementationTaskId: source.id });
  const reuse = runnerContextReuseEnabled("issue_plan", {
    source: "task", taskId: source.id, taskTrigger: source.trigger, taskStatus: "FAILED_POLICY", projectId: String(project.id), issueIid: issue.iid,
    sessionId: "DO_NOT_RESUME_PREVIOUS_SESSION",
  });
  const task = await f.store.createTask({
    trigger: "ISSUE_PLAN_APPROVED_IMPLEMENTATION", agent: "codex", project, issue,
    payload: mergeRunnerContextReusePayload({ approvedPlan: { ...pin, previousTaskId: source.id, previousContextSource: "task" } }, reuse),
  });
  await f.store.retryIssuePlanArtifactImplementation({
    artifactId: artifact.id, expectedPreviousImplementationTaskId: source.id, approvalNoteId: "retry", implementationTaskId: task.id,
  });
  const owner = "retry-text-owner";
  await f.store.claimProcessTask({ taskId: task.id, runOwner: owner, now: new Date().toISOString(),
    claimUntil: new Date(Date.now() + 60_000).toISOString(), workerPhase: "PREPARING" });
  const boundary = f.worker as unknown as {
    prepareAxTask(task: Task, owner: string): Promise<Task>;
    prepareRunnerContextReuse(task: Task, owner: string): Promise<{ contextReuse?: ResolvedRunnerContextReuse; codexResumeSessionId?: string }>;
  };
  const load = async () => (await f.store.getTask(task.id))!;
  return { ...f, source, task, pin, artifact,
    prepareSandbox: async () => boundary.prepareAxTask(await load(), owner),
    prepare: async () => boundary.prepareRunnerContextReuse(await load(), owner),
  };
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

async function slowRunningNoteFixture() {
  const f = await fixture(), noteEntered = deferred(), releaseNote = deferred();
  const tokens = await credentialStorage.readCredentialTokenFields(f.config.codexHome!, "codex");
  vi.spyOn(credentialStorage, "readCredentialTokenFields").mockResolvedValue(tokens);
  vi.useFakeTimers(); enableAxStatusNoteDrain(f.store);
  const notePut = vi.fn(async (task: Task) => task.statusNoteId);
  notePut.mockImplementationOnce(async task => { noteEntered.resolve(); await releaseNote.promise; return task.statusNoteId; });
  const reporter = Object.assign(f.reporter, { reportSuppressedStatus: notePut });
  remote.prepare.mockImplementation(async input => { await input.store.updateTask(input.taskId, { workspacePath: "/workspace/.ci-agent-runtime/repositories/mr-1" }); });
  return { ...f, reporter, notePut, noteEntered, releaseNote };
}

async function saveNoteNativeExecution(input: Parameters<typeof import("../apps/server/src/runtime/ax/execution/ax-task-agent.ts").runTaskAxNativeAgent>[0]) {
  const execution = planAxExecution(input.taskRef, { executionId: "status-note-original-native", workspace: "/workspace/state",
    cwd: input.options.workspaceContainerPath!, command: ["/native/codex"], prompt: "synthetic original native" }).execution;
  let state: NonNullable<Task["runnerExecution"]> = { backend: "ax", revision: -1, phase: "prepared", execution, offsets: { stdout: 0, stderr: 0 } };
  for (const phase of ["prepared", "starting", "running"] as const) {
    state = { ...state, revision: state.revision + 1, phase, ...(phase === "running" ? { processId: "status-note-original-pid" } : {}) };
    await input.store.checkpointRunnerExecution({ taskId: input.taskId, runOwner: input.runOwner, expectedRevision: state.revision - 1, checkpoint: state });
  }
  return state;
}

async function controlledFixture(
  trigger: "SLASH_REVIEW" | "SLASH_FIX" = "SLASH_REVIEW",
  method: "oauth" | "apikey" | "copilot" = "oauth",
  routeMode: "primary" | "rollout" | "rollout-without-runtime" = "primary",
) {
  const f = await fixture(trigger);
  if (trigger === "SLASH_FIX") {
    await f.store.updateTask(f.task.id, { generation: 1 });
    await f.store.upsertMergeRequestLifecycle({ projectId: 1, mergeRequestIid: 1, status: "OPEN", generation: 1, headSha: f.task.headSha,
      containerId: "synthetic-ax-lifecycle", workspacePath: "/workspace/.ci-agent-runtime/repositories/mr-1" });
  }
  const credentialId = "controlled-native-credential", credentialRoot = path.join(root, "credentials");
  await mkdir(path.join(credentialRoot, credentialId), { recursive: true });
  await writeFile(path.join(credentialRoot, credentialId, "auth.json"), JSON.stringify(method === "apikey" ? { OPENAI_API_KEY: "controlled-fixture-api-key" } :
    { tokens: { access_token: "controlled-fixture-access", refresh_token: "controlled-fixture-refresh" } }), { mode: 0o600 });
  await f.store.createCredential({ id: credentialId, ...(method === "copilot" ? {} : { agent: "codex" as const }), method, label: "Native fixture", ownerGitlabUserId: 79, ownerUsername: "original-user", storageDir: credentialId });
  await f.store.createCredentialBinding({ id: "fixture-binding", credentialId, runnerAgent: "codex", targetKind: "project", targetRef: "1", boundByUserId: 79 });
  await f.store.updateTask(f.task.id, { triggerActor: { gitlabUserId: 79, username: "original-user", name: "Original User", email: "original@example.test" } });
  f.config.credentialsRoot = f.config.credentialsRootHost = credentialRoot;
  f.config.taskControl = { codexModel: "fixture-native-model" };
  const events: string[] = [];
  const route = { name: `ci-agent-${createHash("sha256").update(f.task.id).digest("hex").slice(0, 40)}`, atespace: f.ax.atespace };
  const runtime = { executable: "/native/codex", executableHash: taskControlHash("fixture-codex-ELF"),
    pins: { bridgeModuleHash: taskControlHash("bridge"), censusModuleHash: taskControlHash("census"), executeModuleHash: taskControlHash("execute"), environmentModuleHash: taskControlHash("environment"),
      gitProof: { workspaceModuleHash: taskControlHash("workspace"), gitExecutableHash: taskControlHash("git") } },
    isolationPolicy: syntheticIsolationPolicy("ax", taskControlHash("backend-owned-namespace")), assertPrepared: vi.fn(async () => {}) };
  let controlState: TaskControlState | undefined;
  const controlled = {
    store: { get: vi.fn(async () => controlState && structuredClone(controlState)),
      getControlledReportLogs: vi.fn(async () => f.store.getLogs(f.task.id)) } as unknown as NonNullable<NonNullable<WorkerPreparationDependencies["ax"]>["controlled"]>["store"],
    ensure: vi.fn(async ({ taskId, runOwner }: { taskId: string; runOwner: string }) => {
      events.push("controlled sandbox");
      const current = (await f.store.getTask(taskId))!;
      expect(current).toMatchObject({ status: "RUNNING", runOwner });
      await f.store.updateTaskIfStatusAndRunOwner(taskId, "RUNNING", runOwner, { payload: { ...(current.payload as Record<string, unknown>),
        runnerSandbox: { version: 1, backend: "ax", ...route, image: f.ax.image },
        runnerControlledBackend: { version: 1, taskId, backend: "ax", kind: "dedicated-task-guest", state: "ready", ref: route,
          receipt: { hash: runtime.isolationPolicy.receiptHash } } } });
      return route;
    }),
    prepare: vi.fn(async () => { events.push("controlled runtime"); return runtime; }),
    run: async (task: Task, input: ControlledTaskStart): Promise<number> => {
      const { taskAxSandboxRef } = await import("../apps/server/src/runtime/ax/task/sandbox.ts");
      const { runTaskAxControlledAgent } = await import("../apps/server/src/runtime/ax/execution/ax-task-controlled-agent.ts");
      return runTaskAxControlledAgent({
        ...input, taskId: task.id, taskRef: taskAxSandboxRef(task), stage: "initial",
        store: f.store, db: f.ax.db, config: f.config, guest: f.ax.guest, timeoutMs: f.ax.timeoutMs,
        controlStore: controlled.store,
      });
    },
  };
  f.ax.controlled = controlled;
  const mr = { iid: 1, project_id: 1, target_project_id: 1, source_project_id: 2, source_branch: "feature", target_branch: "main",
    state: "opened", sha: f.task.headSha, diff_refs: { head_sha: f.task.headSha } };
  const branch = { name: "feature", can_push: true, commit: { id: f.task.headSha } };
  if (trigger === "SLASH_FIX") {
    vi.spyOn(GitLabClient.prototype, "getMergeRequest").mockImplementation(async () => structuredClone(mr));
    vi.spyOn(GitLabClient.prototype, "getRepositoryBranch").mockImplementation(async () => structuredClone(branch));
  }
  remote.prepare.mockImplementation(async input => {
    events.push("workspace");
    await f.store.updateTask(input.taskId, { workspacePath: "/workspace/.ci-agent-runtime/repositories/mr-1" });
  });
  const attribution = { credentialId, ownerUsername: "original-user", label: "Native fixture", source: "project" as const, method };
  if (routeMode !== "primary") f.config.axProjects = [f.task.project.pathWithNamespace];
  const worker = await createEnforceWorker(f.store, f.config, f.docker as unknown as AgentRunner, f.reporter as unknown as GitLabReporter, {
    ...(routeMode === "primary" ? { ax: f.ax } : {}),
    ...(routeMode === "rollout" ? { axRollout: f.ax } : {}),
    resolveCredentialAttribution: async () => attribution,
    enqueueReportRetry: vi.fn(async () => {}),
    credentialScopeGate: async () => ({ kind: "allowed", halt: false, attribution,
      resolution: { ...attribution, ok: true, bindingId: "fixture-binding", ownerGitlabUserId: 79, exclusions: [] } }),
    userAuth: { authenticateUserId: async () => ({ id: 79, username: "original-user", name: "Original User", email: "original@example.test", accessToken: "fixture-actor-token", scopes: ["api", "write_repository"] }), hasWriteScope: () => true },
  });
  const saveControlledIntent = async (input: Parameters<typeof import("../apps/server/src/runtime/ax/execution/ax-task-controlled-agent.ts").runTaskAxControlledAgent>[0]) => {
    const prepared = prepareControlledRuntime({ backend: "ax", route: input.taskRef, binding: { taskId: input.taskId, userId: 79, credentialId,
      provider: "default", model: input.runtime.model, modelProvider: input.runtime.modelProvider, cwd: input.options.workspaceContainerPath! },
      executionRoot: "/workspace/.ci-agent-runtime", executionId: taskAxAgentExecutionId(input.taskId, "initial"), executable: runtime.executable,
      executableHash: runtime.executableHash, sandbox: "workspace-write", pins: runtime.pins, isolationPolicy: runtime.isolationPolicy,
      writeScope: input.writeScope });
    await f.store.checkpointRunnerExecution({ taskId: input.taskId, runOwner: input.runOwner, expectedRevision: -1,
      checkpoint: { backend: "ax", revision: 0, phase: "prepared", offsets: { stdout: 0, stderr: 0 },
        execution: prepared.plan.execution, controlledRuntime: { version: 1, plan: prepared.plan, phase: "prepared" } } as NonNullable<typeof f.task.runnerExecution> });
    return prepared.plan;
  };
  // Synthetic adapter and transaction receipts exercise actual Worker proof
  // consumers. They are not PostgreSQL, native-process or model evidence.
  const taskRow = async () => {
    const current = (await f.store.getTask(f.task.id))!;
    return { id: current.id, dedupeKey: current.dedupeKey, status: current.status, agent: current.agent, trigger: current.trigger,
      projectId: current.project.id, projectPath: current.project.pathWithNamespace, mergeRequestIid: current.mergeRequest!.iid,
      sourceBranch: current.mergeRequest!.sourceBranch, targetBranch: current.mergeRequest!.targetBranch,
      sourceProjectId: current.mergeRequest!.sourceProject?.id ?? null, sourceProjectPath: current.mergeRequest!.sourceProject?.pathWithNamespace ?? null,
      issueIid: null, commandJson: current.command, headSha: current.headSha, generation: current.generation, workspacePath: current.workspacePath,
      triggerActorJson: current.triggerActor, approvalActorJson: current.approvalActor ?? null, payloadJson: current.payload,
      runnerExecutionJson: current.runnerExecution, createdAt: new Date(current.createdAt), runOwner: current.runOwner,
      runClaimUntil: new Date(current.runClaimUntil!) };
  };
  const tx = { $queryRawUnsafe: vi.fn(async (sql: string) => {
    if (sql.includes("AS live")) return [{ live: true }];
    if (sql.includes('FROM "TaskControl"')) return [];
    if (sql.includes('FROM "MergeRequestLifecycle"')) return [await f.store.getMergeRequestLifecycle(1, 1)];
    if (sql.includes('FROM "Task"')) return [await taskRow()];
    throw new Error("unexpected synthetic registration SQL");
  }), $executeRawUnsafe: vi.fn(async (_sql: string, ...args: unknown[]) => { controlState = JSON.parse(args[5] as string); return 1; }),
    $queryRaw: vi.fn(async (query: { sql: string }) => {
      if (query.sql.includes('FROM "TaskControl"')) return [{ ...controlState, stateJson: structuredClone(controlState) }];
      if (query.sql.includes('FROM "MergeRequestLifecycle"')) return [await f.store.getMergeRequestLifecycle(1, 1)];
      if (query.sql.includes('FROM "Task"')) return [{ id: f.task.id }];
      throw new Error("unexpected synthetic postflight SQL");
    }), task: { findUnique: taskRow, updateMany: vi.fn(async ({ data }: { data: { payloadJson: unknown } }) => {
      const current = (await f.store.getTask(f.task.id))!;
      await f.store.updateTaskIfStatusAndRunOwner(current.id, "RUNNING", current.runOwner!, { payload: data.payloadJson }); return { count: 1 };
    }) }, axCredentialReservation: { findFirst: vi.fn(async () => undefined) } };
  // main judges AX leases on the database clock; the fake answers it outside the transaction too.
  const db = { $transaction: async (fn: (value: typeof tx) => unknown) => fn(tx), $queryRaw: databaseNow };
  f.ax.db = db as unknown as typeof f.ax.db;
  const saveControlledCompletion = async (input: Parameters<typeof import("../apps/server/src/runtime/ax/execution/ax-task-controlled-agent.ts").runTaskAxControlledAgent>[0], status: "completed" | "failed" = "completed") => {
    const plan = await saveControlledIntent(input), key = randomBytes(32);
    let state = await new PrismaTaskControlStore(db as any, key).registerLaunch({ taskId: input.taskId, runOwner: input.runOwner, launch: plan.launch });
    const native = { processId: "synthetic-native", pid: 123, birthTime: taskControlHash(syntheticBirth(123)), threadId: "synthetic-thread",
      model: plan.launch.model, modelProvider: plan.launch.modelProvider, cwd: plan.launch.cwd, executableHash: plan.launch.executableHash };
    const fresh = taskControlHash("synthetic-fresh-thread"), end = taskControlHash("synthetic-end");
    state = registerTaskControlInitialTurn(state, { native, freshThreadReceiptHash: fresh, prompt: "original task" }, key);
    state = claimTaskControlInitialTurn(state, key).state;
    state = reduceTaskControl(state, { kind: "initial_turn_ack", native, bridgeOpId: state.initial!.opId, bridgeBodyHash: state.initial!.bodyHash,
      turnId: "original-auto", receiptHash: taskControlHash("synthetic-start-ack") });
    state.journal = { offset: "999", lastSequence: 1, lastLogCursor: "42", batches: [], turnLogs: [{ turnId: "original-auto", epoch: 0, count: 1, firstCursor: "42", lastCursor: "42" }] };
    state = reduceTaskControlUsage(state, { turnId: "original-auto", epoch: 0, eventId: taskControlHash("synthetic-usage"), journalSequence: 1, model: plan.launch.model,
      threadTotal: { inputTokens: 2, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 1, reasoningOutputTokens: 0, totalTokens: 3 } }).state;
    state = reduceTaskControl(state, { kind: "turn_end", nativeHash: taskControlHash(native), turnId: "original-auto", epoch: 0, status, receiptHash: end });
    state = reduceTaskControl(state, { kind: "quiescence", receipt: { kind: "codex_bridge_tools_quiescent", nativeHash: taskControlHash(native), executionId: plan.launch.initialExecutionId,
      requestHash: plan.launch.initialRequestHash, turnId: "original-auto", epoch: 0, turnEndReceiptHash: end, journalCursor: "999", evidenceHash: taskControlHash("synthetic-census") } });
    state = reduceTaskControl(state, { kind: "claim_completion", turnId: "original-auto", epoch: 0, endReceiptHash: end,
      quiescenceHash: taskControlHash(state.activeTurn!.quiescence), logCursor: "42" });
    controlState = state;
    const record: ControlledRuntimeRecord = syntheticIsolationRecord({ version: 1, plan, phase: "running", processId: native.processId, ownerPid: 2,
      initialize: { state: "ACKNOWLEDGED", receipt: { ...plan.bootstrap.initialize, kind: "initialize", state: "ACKNOWLEDGED" } },
      threadStart: { state: "ACKNOWLEDGED", receipt: { ...plan.bootstrap.threadStart, kind: "thread-start", state: "ACKNOWLEDGED" } },
      frozen: { daemonBirth: syntheticBirth(124), nativeBirth: syntheticBirth(123), native, freshThread: true, threadStartReceiptHash: fresh } });
    const completionHash = taskControlHash(state.completion), quietFence = { journalCursor: "999", turnEndReceiptHash: end,
      turnId: "original-auto", epoch: 0, threadId: native.threadId, nativeBirthHash: native.birthTime };
    const opId = taskControlHash({ kind: "shutdown", taskId: input.taskId, executionId: plan.execution.executionId, requestHash: plan.execution.requestHash, completionHash, quietFence });
    record.phase = "exited"; record.shutdown = { opId, bodyHash: taskControlHash({ version: 1, bindingHash: codexBridgeBindingHash(plan.bridgeLaunch.binding), kind: "shutdown", opId, quietFence }),
      completionHash, quietFence, state: "CONFIRMED", receipt: { nativeExitHash: taskControlHash("synthetic-native-exit"), acknowledgementHash: taskControlHash("synthetic-stop-ack"),
        journalCursor: "2000", postCensusHash: taskControlHash("synthetic-post-census"), owner: { processId: native.processId, executionId: plan.execution.executionId,
          requestHash: plan.execution.requestHash, exitCode: 0, resultHash: taskControlHash("synthetic-result"), offsets: { stdout: 42, stderr: 0 } } } };
    for (const phase of ["starting", "running", "exited"] as const) {
      const current = (await f.store.getTask(input.taskId))!, previous = current.runnerExecution!;
      await f.store.checkpointRunnerExecution({ taskId: input.taskId, runOwner: input.runOwner, expectedRevision: previous.revision,
        checkpoint: { ...previous, revision: previous.revision + 1, phase,
          ...(phase !== "starting" ? { processId: native.processId } : {}), ...(phase === "exited" ? { exitCode: 0, controlledRuntime: record } : {}) } });
    }
    const current = (await f.store.getTask(input.taskId))!;
    await f.store.updateTaskIfStatusAndRunOwner(input.taskId, "RUNNING", input.runOwner, {
      payload: { ...(current.payload as Record<string, unknown>), runnerControlledStop: createTaskControlledStopAttestation(input.taskId, state, record) } });
    await f.store.addLog(input.taskId, "stdout", JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Original AUTO fixture result" } }));
  };
  const savePostflight = async (input: { taskId: string; runOwner: string; taskRef: { name: string; atespace: string } }, scope: NonNullable<Parameters<typeof saveControlledIntent>[0]["writeScope"]>) => {
    const execution = planAxExecution(input.taskRef, { executionId: "synthetic-postflight", workspace: "/workspace/state", cwd: "/workspace/.ci-agent-runtime/repositories/mr-1",
      command: ["node", "/opt/ci-agent/ax-workspace.mjs"], prompt: "synthetic-postflight" }).execution;
    for (const phase of ["prepared", "starting", "running", "exited"] as const) {
      const previous = (await f.store.getTask(input.taskId))!.runnerExecution!;
      await f.store.checkpointRunnerExecution({ taskId: input.taskId, runOwner: input.runOwner, expectedRevision: previous.revision,
        checkpoint: { backend: "ax", revision: previous.revision + 1, phase, execution, offsets: { stdout: 0, stderr: 0 },
          ...(["running", "exited"].includes(phase) ? { processId: "synthetic-postflight-owner" } : {}), ...(phase === "exited" ? { exitCode: 0 } : {}) } });
    }
    return { kind: "controlledMrPostflight" as const, value: { baseSha: scope.headSha, finalHeadSha: scope.headSha,
      sourceProjectId: scope.sourceProjectId, sourceBranch: scope.sourceBranch, attributionHash: taskControlHash("synthetic-attribution") } };
  };
  return { ...f, worker, controlled, events, route, runtime, saveControlledIntent, saveControlledCompletion, savePostflight, tx, mr, branch };
}

describe("private AX review question worker", () => {
  it.each(["denied", "allowed", "unavailable-before", "unavailable-after"] as const)("keeps question output private (evidence: %s)", async evidenceStatus => {
    const dispatched = evidenceStatus === "allowed" || evidenceStatus === "unavailable-after";
    const unavailable = evidenceStatus.startsWith("unavailable");
    const f = await fixture();
    f.config.codexExecutable = "/opt/fixture/private-codex";
    const secretQuestion = "private-question-fixture-nonce";
    const secretAnswer = "private-answer-fixture-nonce";
    const created = await f.store.createTask({ trigger: "SESSION_ASK", agent: "codex", project: f.task.project,
      mergeRequest: f.task.mergeRequest, headSha: f.task.headSha, generation: 1, payload: { runnerRoute: "ax" } });
    await f.store.updateTask(created.id, { status: "PENDING", ...{ privateReviewQuestion: true } });
    const stage = vi.fn(async () => true);
    const fail = vi.fn(async (_id: string, runOwner: string) => Boolean(await f.store.updateTaskIfStatusAndRunOwner(
      created.id, "RUNNING", runOwner, { status: "FAILED", runOwner: undefined, runClaimUntil: undefined })));
    const settle = vi.fn(async (_id: string, runOwner: string) => Boolean(await f.store.updateTaskIfStatusAndRunOwner(
      created.id, "RUNNING", runOwner, { status: "COMPLETED", runOwner: undefined, runClaimUntil: undefined })));
    const ref = { processId: "workspace-init", state: "PROCESS_STATE_EXITED", exitCode: 0 };
    Object.assign(f.ax.guest, {
      startProcess: vi.fn(async () => ref), followProcess: vi.fn(async () => ({ process: ref })),
    });
    const userAuth = { authenticateUserId: async () => ({ id: 1, username: "fixture-owner", name: "Owner",
      email: "fixture@example.test", accessToken: "fixture-user", scopes: ["read_api"],
      accessTokenExpiresAt: new Date(Date.now() + 60_000).toISOString() }), hasWriteScope: () => false };
    const load = async () => ({ questionId: "private-question", gitlabUserId: 1, question: secretQuestion,
      selection: {} as ReviewViewAskSelection, stagedExecution: null });
    const gitlabForUser = vi.fn(() => { throw new Error("Private diff must not be read when access is unavailable"); });
    const readUnavailableEvidence = createPrivateQuestionEvidenceReader({
      questions: { load }, userAuth, gitlabForUser, projectAccess: async () => "unavailable",
    });
    const worker = await createEnforceWorker(f.store, f.config, f.docker as unknown as AgentRunner, f.reporter as unknown as GitLabReporter, {
      ax: f.ax,
      userAuth,
      privateQuestions: {
        load,
        readEvidence: async (task, runOwner, signal) => {
          if (evidenceStatus === "denied") return undefined;
          if (evidenceStatus === "unavailable-before" || (evidenceStatus === "unavailable-after" && stage.mock.calls.length)) {
            return readUnavailableEvidence(task, runOwner, signal);
          }
          return "pinned selected evidence";
        },
        stage, settle, fail,
      },
    });
    remote.run.mockImplementationOnce(async input => {
      expect(input).toMatchObject({ evidenceOnly: true, options: {
        prompt: expect.stringContaining(secretQuestion), env: {},
        executables: { codex: "/opt/fixture/private-codex" },
      } });
      expect(input.options.prompt).toContain("pinned selected evidence");
      expect(input.onOutput).toBeUndefined();
      expect(input.options.continuation).toBeUndefined();
      const execution = planAxExecution(input.taskRef, { executionId: taskAxAgentExecutionId(created.id, "initial"),
        workspace: "/workspace/state", cwd: input.options.workspaceContainerPath, command: ["/native/codex"] }).execution;
      for (const [revision, phase] of (["prepared", "starting", "running", "exited"] as const).entries()) {
        expect(await f.store.checkpointRunnerExecution({ taskId: created.id, runOwner: input.runOwner, expectedRevision: revision - 1,
          checkpoint: { backend: "ax", revision, phase, execution, offsets: { stdout: 0, stderr: 0 },
            ...(revision >= 2 ? { processId: "fixture-native" } : {}), ...(phase === "exited" ? { exitCode: 0 } : {}) },
        })).toBeDefined();
      }
      await input.privateQuestion.stage(created.id, input.runOwner, execution, secretAnswer);
      return 0;
    });

    await worker.processTask(created.id);

    expect(await f.store.getTask(created.id)).toMatchObject({
      status: unavailable ? "RUNNING" : dispatched ? "COMPLETED" : "FAILED",
    });
    if (evidenceStatus === "unavailable-after") {
      expect((await f.store.getTask(created.id))?.runnerExecution).toMatchObject({ phase: "exited", exitCode: 0 });
    }
    expect(gitlabForUser).not.toHaveBeenCalled();
    expect(remote.run).toHaveBeenCalledTimes(dispatched ? 1 : 0);
    expect(stage).toHaveBeenCalledTimes(dispatched ? 1 : 0);
    expect(settle).toHaveBeenCalledTimes(evidenceStatus === "allowed" ? 1 : 0);
    expect(fail).toHaveBeenCalledTimes(evidenceStatus === "denied" ? 1 : 0);
    expect(f.ax.client.ensureTask).toHaveBeenCalledTimes(dispatched ? 1 : 0);
    expect(remote.prepare).not.toHaveBeenCalled();
    expect(f.reporter.reportSuccess).not.toHaveBeenCalled();
    expect(f.reporter.reportFailure).not.toHaveBeenCalled();
    expect(await f.store.getPromptBlocks(created.id)).toEqual([]);
    const ordinary = JSON.stringify([await f.store.getTask(created.id), await f.store.getLogs(created.id)]);
    expect(ordinary).not.toContain(secretQuestion);
    expect(ordinary).not.toContain(secretAnswer);
  });
});

describe("Worker public controlled AX execution", () => {
  it("fails an OAuth rollout review before executing when AX confirms the original startup failed", async () => {
    const f = await controlledFixture("SLASH_REVIEW", "oauth", "rollout");
    const image = `registry.test/runner@sha256:${"a".repeat(64)}`;
    const substrate = { getActor: vi.fn(async () => undefined) } as unknown as AxSubstrateReader;
    const confirmNoControlledStartupState = vi.fn(async (_taskId: string) => true);
    let observer: AxTask | undefined;
    vi.mocked(f.ax.client.getTask).mockImplementation(async () => observer);
    const ensure = vi.mocked(f.ax.client.ensureTask).mockImplementation(async (launch, options) => {
      expect(launch.spec.command?.[0]).toBe("/usr/local/bin/node");
      const created: AxTask = { ...launch, metadata: { ...launch.metadata, creationTimestamp: { seconds: "1796688000", nanos: 0 } },
        status: { id: "original-controlled-startup", phase: "Suspended" } };
      options?.onCreated?.(created);
      observer = { ...created, status: { id: "original-controlled-startup", phase: "Failed",
        conditions: [{ type: "ResumeFailureConfirmed", status: "True", reason: "OriginalActorReleased" }] } };
      return created;
    });
    vi.mocked(f.ax.client.resumeTask).mockRejectedValue(new Error("opaque AX Resume error"));
    f.controlled.ensure.mockImplementation(claim => ensureTaskAxControlledBackend({ ...claim, store: f.store,
      db: f.ax.db, client: f.ax.client, guest: f.ax.guest, image, atespace: f.ax.atespace, timeoutMs: f.ax.timeoutMs,
      substrate, confirmNoControlledStartupState }));

    await f.worker.processTask(f.task.id);

    expect(await f.store.getTask(f.task.id)).toMatchObject({ status: "FAILED", errorMessage: expect.stringContaining("AX 控制面确认原工位启动失败"),
      payload: { runnerRoute: "ax", runnerControlledBackend: { state: "create-intent" } } });
    const task = (await f.store.getTask(f.task.id))!;
    expect(task.payload).not.toHaveProperty("axRecoveryRetention");
    expect(task.runnerExecution).toBeUndefined();
    expect(confirmNoControlledStartupState.mock.calls).toEqual([[f.task.id]]);
    expect(remote.prepare).not.toHaveBeenCalled();
    expect(remote.controlledRun).not.toHaveBeenCalled();
    await f.worker.processTask(f.task.id);
    expect(ensure).toHaveBeenCalledOnce();
  });

  it("finishes a synthetic controlled turn on the explicitly configured rollout", async () => {
    const f = await controlledFixture("SLASH_REVIEW", "oauth", "rollout");
    remote.controlledRun.mockImplementationOnce(async (input) => {
      expect(await f.store.getTask(input.taskId)).toMatchObject({
        payload: { runnerRoute: "ax", runnerControlledBackend: { ref: f.route } },
        status: "RUNNING",
        runOwner: input.runOwner,
      });
      expect(input.injection).toMatchObject({ agent: "codex", method: "oauth" });
      await f.saveControlledCompletion(input);
      return 0;
    });

    await f.worker.processTask(f.task.id);

    expect((await f.store.getTask(f.task.id))?.status).toBe("COMPLETED");
    expect(remote.controlledRun).toHaveBeenCalledOnce();
    expect(remote.run).not.toHaveBeenCalled();
    expect(f.docker.executePrompt).not.toHaveBeenCalled();
    expect(f.docker.executePromptInContainer).not.toHaveBeenCalled();
  });

  it("leaves the listed controlled candidate pending when its rollout runtime is unavailable", async () => {
    const f = await controlledFixture("SLASH_REVIEW", "oauth", "rollout-without-runtime");

    await f.worker.processTask(f.task.id);

    expect((await f.store.getTask(f.task.id))?.status).toBe("PENDING");
    expect((await f.store.getLogs(f.task.id)).map((log) => log.message))
      .toContain("AX task requires its AX Worker; refusing Docker fallback");
    expect(f.controlled.ensure).not.toHaveBeenCalled();
    expect(remote.controlledRun).not.toHaveBeenCalled();
    expect(f.docker.executePrompt).not.toHaveBeenCalled();
    expect(f.docker.executePromptInContainer).not.toHaveBeenCalled();
  });

  it("creates a missing MR lifecycle before registering a manual controlled review", async () => {
    const f = await controlledFixture();
    expect(await f.store.getMergeRequestLifecycle(1, 1)).toBeUndefined();
    remote.controlledRun.mockImplementation(async input => {
      const task = (await f.store.getTask(input.taskId))!;
      expect(await f.store.getMergeRequestLifecycle(1, 1)).toMatchObject({
        status: "OPEN", generation: task.generation, headSha: task.headSha,
        containerId: "", workspacePath: task.workspacePath,
      });
      await f.saveControlledCompletion(input);
      return 0;
    });
    await f.worker.processTask(f.task.id);
    expect(remote.controlledRun).toHaveBeenCalledOnce();
    expect(f.tx.$executeRawUnsafe).toHaveBeenCalledOnce();
    expect(await f.store.getTask(f.task.id)).toMatchObject({ status: "COMPLETED" });
    for (const method of Object.values(f.docker)) expect(method).not.toHaveBeenCalled();
  });

  it.each(["new HEAD", "closed", "new generation"] as const)("preserves a lifecycle that becomes %s during AX workspace preparation", async change => {
    const f = await controlledFixture();
    let concurrent: Awaited<ReturnType<InMemoryStore["upsertMergeRequestLifecycle"]>>;
    remote.prepare.mockImplementation(async input => {
      await f.store.updateTask(input.taskId, { workspacePath: "/workspace/.ci-agent-runtime/repositories/mr-1" });
      concurrent = await f.store.upsertMergeRequestLifecycle({
        projectId: 1, mergeRequestIid: 1, status: change === "closed" ? "CLOSED" : "OPEN",
        generation: change === "new generation" ? 2 : 1,
        headSha: change === "new HEAD" ? "b".repeat(40) : f.task.headSha,
        containerId: "other-runtime", workspacePath: "/workspace/other-runtime",
      });
    });
    remote.controlledRun.mockImplementation(async input => { await f.saveControlledCompletion(input); return 0; });
    await f.worker.processTask(f.task.id);
    expect(await f.store.getMergeRequestLifecycle(1, 1)).toEqual(concurrent!);
    expect(f.tx.$executeRawUnsafe).not.toHaveBeenCalled();
    if (change === "new HEAD") {
      expect(remote.controlledRun).toHaveBeenCalledOnce();
      expect(await f.store.getTask(f.task.id)).toMatchObject({ status: "RUNNING" });
      expect((await f.store.getLogs(f.task.id)).map(log => log.message).join("\n")).toContain("merge_request_freshness_required");
    } else {
      expect(remote.controlledRun).not.toHaveBeenCalled();
      expect(await f.store.getTask(f.task.id)).toMatchObject({ status: "CANCELLED" });
    }
  });

  it("keeps user cancellation active after finalization begins and shutdown stops aborting it", async () => {
    const f = await controlledFixture(), entered = deferred<any>(), cancelled = deferred(), release = deferred();
    vi.useFakeTimers();
    remote.controlledRun.mockImplementation(async input => {
      await f.saveControlledIntent(input);
      for (const phase of ["starting", "running"] as const) {
        const previous = (await f.store.getTask(input.taskId))!.runnerExecution!;
        await f.store.checkpointRunnerExecution({ taskId: input.taskId, runOwner: input.runOwner, expectedRevision: previous.revision,
          checkpoint: { ...previous, revision: previous.revision + 1, phase, ...(phase === "running" ? { processId: "original-controlled-pid" } : {}) } });
      }
      input.onFinalizing();
      input.options.abortSignal.addEventListener("abort", () => cancelled.resolve(), { once: true });
      entered.resolve(input); await cancelled.promise; await release.promise;
      throw new AxAgentExecutionPendingError(new Error("explicit cancellation"));
    });
    const work = f.worker.processTask(f.task.id);
    void work.then(() => entered.resolve(undefined));
    const input = await entered.promise;
    expect(input, JSON.stringify(await f.store.getLogs(f.task.id))).toBeDefined();
    try {
      const shutdown = f.worker.shutdown();
      expect(input.options.abortSignal.aborted).toBe(false);
      await f.store.updateTask(f.task.id, { status: "CANCELLED" });
      await vi.advanceTimersByTimeAsync(1000);
      await cancelled.promise;
      expect(input.options.abortSignal.aborted).toBe(true);
      expect(f.stopProcess).toHaveBeenCalledWith(f.route, "original-controlled-pid");
      release.resolve(); await Promise.all([work, shutdown]);
      expect((await f.store.getTask(f.task.id))?.status).toBe("CANCELLED");
      expect(f.reporter.reportSuccess).not.toHaveBeenCalled();
    } finally { cancelled.resolve(); release.resolve(); await work; }
  });

  it("reports only the durable final AUTO turn in both initial delivery and report retry", async () => {
    const f = await controlledFixture();
    await f.store.addLog(f.task.id, "stdout", "earlier interrupted AUTO output");
    await f.store.addLog(f.task.id, "stdout", "HUMAN answer must not become the task report");
    await f.store.addLog(f.task.id, "stdout", JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Final original AUTO result" } }));
    const finalLogs = (await f.store.getLogs(f.task.id)).slice(-1);
    const scopedLogs = vi.fn(async () => finalLogs);
    f.controlled.store = { get: vi.fn(async () => ({ taskId: f.task.id, completion: { turnId: "final-auto", epoch: 2, logCursor: "44" } })),
      getControlledReportLogs: scopedLogs } as any;
    // Synthetic adapter/store receipts exercise public Worker reporting only;
    // they do not claim native completion or a model call.
    remote.controlledRun.mockImplementation(async input => {
      const current = (await f.store.getTask(input.taskId))!;
      await f.store.updateTaskIfStatusAndRunOwner(input.taskId, "RUNNING", input.runOwner, {
        payload: { ...(current.payload as Record<string, unknown>), runnerControlledStop: { version: 1, taskId: input.taskId } },
      });
      return 0;
    });
    f.reporter.reportSuccess.mockRejectedValueOnce(new Error("synthetic first report delivery failed"));
    await f.worker.processTask(f.task.id);
    expect(f.reporter.reportSuccess.mock.calls[0]?.[1]).toEqual(finalLogs);
    await f.store.updateTask(f.task.id, { reportStatus: "RETRY_SCHEDULED", nextReportAt: new Date(0).toISOString() });
    await f.worker.processReportRetry(f.task.id, new Date());
    expect(f.reporter.reportSuccess).toHaveBeenCalledTimes(2);
    expect(f.reporter.reportSuccess.mock.calls[1]?.[1]).toEqual(finalLogs);
    expect(scopedLogs).toHaveBeenCalledTimes(2);
    expect(f.controlled.store.get).toHaveBeenCalledTimes(2);
    expect(scopedLogs).toHaveBeenLastCalledWith({ taskId: f.task.id, turnId: "final-auto", epoch: 2, logCursor: "44" });
    expect((await f.store.getTask(f.task.id))?.reportStatus).toBe("REPORTED");
  });

  it("does not report unscoped history when a controlled completion record is missing", async () => {
    const f = await controlledFixture();
    f.controlled.store = { get: vi.fn(async () => undefined), getControlledReportLogs: vi.fn() } as any;
    remote.controlledRun.mockImplementation(async input => {
      const current = (await f.store.getTask(input.taskId))!;
      await f.store.updateTaskIfStatusAndRunOwner(input.taskId, "RUNNING", input.runOwner, {
        payload: { ...(current.payload as Record<string, unknown>), runnerControlledStop: { version: 1, taskId: input.taskId } },
      });
      return 0;
    });
    await f.worker.processTask(f.task.id);
    expect(f.reporter.reportSuccess).not.toHaveBeenCalled();
    expect(f.controlled.store.getControlledReportLogs).not.toHaveBeenCalled();
  });

  it.each(["SLASH_REVIEW", "SLASH_FIX"] as const)("keeps the default flag-off %s on the original native adapter even when a controlled dependency is present", async trigger => {
    const f = await controlledFixture(trigger);
    f.config.taskControl = undefined;
    remote.run.mockResolvedValue(0);
    await f.worker.processTask(f.task.id);
    expect((await f.store.getTask(f.task.id))?.status).toBe("COMPLETED");
    expect(remote.run).toHaveBeenCalledOnce(); expect(remote.controlledRun).not.toHaveBeenCalled();
    // Phase 2 2.3-1: a task's single run stays the "initial" AX stage (same execution id and private files as before).
    expect(remote.run.mock.calls[0]![0]).toMatchObject({ stage: "initial" });
    expect(f.controlled.ensure).not.toHaveBeenCalled(); expect(f.controlled.prepare).not.toHaveBeenCalled();
    expect(f.controlled.store.get).not.toHaveBeenCalled(); expect(f.tx.$queryRaw).not.toHaveBeenCalled(); expect(f.tx.$queryRawUnsafe).not.toHaveBeenCalled();
    expect(f.ax.client.ensureTask).toHaveBeenCalledOnce(); expect(f.reporter.reportSuccess).toHaveBeenCalledOnce();
    for (const method of Object.values(f.docker)) expect(method).not.toHaveBeenCalled();
  });

  it("keeps an eligible new controlled Codex API-key task on the native controlled path", async () => {
    const f = await controlledFixture("SLASH_REVIEW", "apikey");
    remote.controlledRun.mockImplementation(async input => {
      expect(input.injection).toMatchObject({ method: "apikey", serverDir: expect.any(String) });
      expect(input.options.env.OPENAI_API_KEY).toBeUndefined();
      expect(input.runtime.modelProvider).toBe("openai");
      await f.saveControlledCompletion(input);
      return 0;
    });
    await f.worker.processTask(f.task.id);
    const after = await f.store.getTask(f.task.id);
    expect(after).toMatchObject({ status: "COMPLETED", payload: {
      runnerControlledBackend: expect.any(Object), providerResolved: { actual: "default", nativeMethod: "apiKey" },
    } });
    expect(remote.controlledRun).toHaveBeenCalledOnce();
    expect(remote.providerRun).not.toHaveBeenCalled();
  });

  it("does not mark a Copilot credential as controlled during sandbox preparation", async () => {
    const f = await controlledFixture("SLASH_REVIEW", "copilot");
    await f.worker.processTask(f.task.id);
    expect(f.controlled.ensure).not.toHaveBeenCalled();
    expect(f.controlled.prepare).not.toHaveBeenCalled();
    expect(f.ax.client.ensureTask).toHaveBeenCalledOnce();
    expect((await f.store.getTask(f.task.id))?.payload).not.toHaveProperty("runnerControlledBackend");
    expect(remote.controlledRun).not.toHaveBeenCalled();
  });

  it.each(["checkpoint-null", "checkpoint-undefined", "stop-null-scope", "postflight-null", "failure-null", "failure-undefined", "failure-empty"])(
    "rejects a durable writer marker with a lost or malformed aggregate (%s)", async marker => {
      const f = await controlledFixture();
      const task = { ...(await f.store.getTask(f.task.id))! };
      if (marker.startsWith("checkpoint")) task.runnerExecution = { controlledRuntime: { plan: { launch: { writeScope: marker === "checkpoint-null" ? null : undefined } } } } as any;
      else if (marker === "stop-null-scope") task.payload = { runnerControlledStop: { record: { plan: { launch: { writeScope: null } } } } };
      else if (marker === "postflight-null") task.payload = { runnerControlledMrPostflight: null };
      else task.payload = { runnerControlledFailureStop: marker === "failure-null" ? null : marker === "failure-undefined" ? undefined : {} };
      const boundary = f.worker as unknown as { controlledMrWriterState(task: Task): Promise<TaskControlState | undefined> };
      await expect(boundary.controlledMrWriterState(task)).rejects.toThrow("lost its frozen launch scope");
      vi.mocked(f.controlled.store.get).mockResolvedValueOnce({ taskId: task.id } as TaskControlState);
      await expect(boundary.controlledMrWriterState(task)).rejects.toThrow("lost its frozen launch scope");
      expect(f.controlled.store.get).toHaveBeenCalledTimes(2);
      expect(remote.run).not.toHaveBeenCalled(); expect(remote.controlledRun).not.toHaveBeenCalled();
    });

  it.each(["source permission", "changed remote HEAD", "unknown source project"])("does not launch a fresh controlled writer with %s", async fault => {
    const f = await controlledFixture("SLASH_FIX");
    if (fault === "source permission") f.branch.can_push = false;
    else if (fault === "changed remote HEAD") f.mr.sha = f.mr.diff_refs.head_sha = "b".repeat(40);
    else vi.mocked(GitLabClient.prototype.getMergeRequest).mockResolvedValueOnce({ ...f.mr, source_project_id: undefined });
    await f.worker.processTask(f.task.id);
    expect(remote.controlledRun).not.toHaveBeenCalled(); expect(remote.run).not.toHaveBeenCalled();
    expect(remote.operate).not.toHaveBeenCalled(); expect(remote.finish).not.toHaveBeenCalled(); expect(f.reporter.reportSuccess).not.toHaveBeenCalled();
    expect((await f.store.getTask(f.task.id))?.runnerExecution).toBeUndefined();
    expect((await f.store.listTasks()).map(task => task.id)).toEqual([f.task.id]);
  });

  it("waits for controlled native finalization before MR postflight, writer release and the original report", async () => {
    const f = await controlledFixture("SLASH_FIX");
    f.config.providerAuthDir = path.join(root, "native-model-selection");
    await mkdir(f.config.providerAuthDir);
    await writeFile(path.join(f.config.providerAuthDir, "models.json"), JSON.stringify({ codex: { model: "selected-native-model" } }));
    let enter!: () => void, complete!: (code: number) => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const finalized = new Promise<number>(resolve => { complete = resolve; });
    remote.controlledRun.mockImplementation(async input => {
      f.events.push("controlled execution");
      expect(input.taskId).toBe(f.task.id); expect(input.taskRef).toEqual(f.route);
      expect(input.injection).toMatchObject({ credentialId: "controlled-native-credential", agent: "codex", method: "oauth" });
      expect(input.options).toMatchObject({ taskId: f.task.id, projectPath: f.task.project.pathWithNamespace,
        workspaceContainerPath: "/workspace/.ci-agent-runtime/repositories/mr-1", volumeMounts: [] });
      expect(input.runtime).toMatchObject({ model: "selected-native-model", modelProvider: "openai" });
      expect(input.writeScope).toMatchObject({ kind: "ax-mr-writer", sourceProjectId: 2, sourceBranch: "feature", headSha: f.task.headSha });
      expect(input.runtime.pins.gitProof).toEqual(f.runtime.pins.gitProof);
      expect(input.options.commandConfig?.overrides).toContain("model=selected-native-model");
      expect((await f.store.getTask(f.task.id))?.payload).toMatchObject({ providerResolved: { actual: "default", model: "selected-native-model" } });
      await input.assertRunnable(); enter();
      const code = await finalized; await f.saveControlledCompletion(input); f.events.push("native finalized"); return code;
    });
    remote.operate.mockImplementation(async (input, operation) => {
      f.events.push("postflight"); expect(operation.kind).toBe("controlledMrPostflight");
      return f.savePostflight(input, operation.scope);
    });
    remote.finish.mockImplementation(async input => { expect(input.controlledMr).toMatchObject({ generation: 1, local: { sourceProjectId: 2 } }); f.events.push("writer release"); });
    f.reporter.reportSuccess.mockImplementation(async () => { f.events.push("original report"); });
    const running = f.worker.processTask(f.task.id);
    await Promise.race([entered, running.then(() => { throw new Error("Worker finished before entering controlled execution"); })]);
    expect((await f.store.getTask(f.task.id))?.status).toBe("RUNNING");
    expect(remote.operate).not.toHaveBeenCalled(); expect(remote.finish).not.toHaveBeenCalled(); expect(f.reporter.reportSuccess).not.toHaveBeenCalled();
    complete(0); await running;
    expect((await f.store.getTask(f.task.id))?.status).toBe("COMPLETED");
    expect(f.events).toEqual(["controlled sandbox", "workspace", "controlled runtime", "controlled execution", "native finalized", "postflight", "writer release", "original report"]);
    expect(remote.run).not.toHaveBeenCalled(); expect(remote.controlledRun).toHaveBeenCalledOnce(); expect(f.ax.client.ensureTask).not.toHaveBeenCalled();
    expect(f.reporter.reportSuccess).toHaveBeenCalledOnce();
    expect(GitLabClient.prototype.getRepositoryBranch).toHaveBeenCalledWith(2, "feature");
    expect((await f.store.getTask(f.task.id))?.payload).toHaveProperty("runnerControlledMrPostflight");
    for (const method of Object.values(f.docker)) expect(method).not.toHaveBeenCalled();
  });

  it("proves and releases the MR writer of a finalized failed AUTO turn, then reports the turn error", async () => {
    const f = await controlledFixture("SLASH_FIX");
    remote.controlledRun.mockImplementation(async input => {
      await f.saveControlledCompletion(input, "failed");
      await f.store.addLog(input.taskId, "stdout", JSON.stringify({ type: "error", error: { name: "turn_failed", data: { message: "workspace routing discovery unauthorized (401)" } } }));
      f.events.push("native finalized"); return 1;
    });
    remote.operate.mockImplementation(async (input, operation) => {
      f.events.push("postflight"); expect(operation.kind).toBe("controlledMrPostflight");
      return f.savePostflight(input, operation.scope);
    });
    remote.finish.mockImplementation(async input => { expect(input.controlledMr).toMatchObject({ generation: 1, local: { sourceProjectId: 2 } }); f.events.push("writer release"); });
    f.reporter.reportFailure.mockImplementation(async () => { f.events.push("failure report"); });
    await f.worker.processTask(f.task.id);
    // The persisted turn error reaches the report; a rejected credential blocks on auth.
    expect(await f.store.getTask(f.task.id)).toMatchObject({ status: "BLOCKED_AUTH" });
    expect((await f.store.getTask(f.task.id))?.errorMessage).toContain("Runner exited with code 1: workspace routing discovery unauthorized (401)");
    expect(f.events).toEqual(["controlled sandbox", "workspace", "controlled runtime", "native finalized", "postflight", "writer release", "failure report"]);
    expect(remote.finish).toHaveBeenCalledOnce(); expect(f.reporter.reportSuccess).not.toHaveBeenCalled();
    expect((await f.store.listTasks()).map(task => task.id)).toEqual([f.task.id]);
  });

  it("prepares a fresh controlled workspace when enqueue copied an earlier sandbox's lifecycle path", async () => {
    const f = await controlledFixture("SLASH_FIX");
    // /fix enqueue copies the open lifecycle's workspace; on AX it belongs to the previous Task's retired sandbox.
    // The lifecycle also still holds the HEAD that earlier Task started from: no webhook reports its own push.
    await f.store.upsertMergeRequestLifecycle({ projectId: 1, mergeRequestIid: 1, status: "OPEN", generation: 1, headSha: "c".repeat(40),
      containerId: "", workspacePath: "/workspace/.ci-agent-runtime/repositories/mr-1" });
    await f.store.updateTask(f.task.id, { workspacePath: "/workspace/.ci-agent-runtime/repositories/mr-1" });
    const ensure = f.controlled.ensure.getMockImplementation()!;
    f.controlled.ensure.mockImplementation(async input => {
      expect((await f.store.getTask(input.taskId))?.workspacePath).toBeFalsy();
      return ensure(input);
    });
    remote.controlledRun.mockImplementation(async input => { await f.saveControlledCompletion(input); f.events.push("native finalized"); return 0; });
    remote.operate.mockImplementation(async (input, operation) => { f.events.push("postflight"); return f.savePostflight(input, operation.scope); });
    remote.finish.mockImplementation(async () => { f.events.push("writer release"); });
    await f.worker.processTask(f.task.id);
    expect(await f.store.getTask(f.task.id)).toMatchObject({ status: "COMPLETED", workspacePath: "/workspace/.ci-agent-runtime/repositories/mr-1" });
    expect(f.events.slice(0, 4)).toEqual(["controlled sandbox", "workspace", "controlled runtime", "native finalized"]);
    expect((await f.store.getLogs(f.task.id)).map(log => log.message))
      .toContain("Preparing a fresh AX workspace; /workspace/.ci-agent-runtime/repositories/mr-1 belongs to an earlier task's sandbox");
    expect(await f.store.getMergeRequestLifecycle(1, 1)).toMatchObject({ status: "OPEN", generation: 1, headSha: f.task.headSha });
    for (const method of Object.values(f.docker)) expect(method).not.toHaveBeenCalled();
  });

  it("keeps a lifecycle HEAD that another push changed during preparation and refuses the writer", async () => {
    const f = await controlledFixture("SLASH_FIX");
    await f.store.upsertMergeRequestLifecycle({ projectId: 1, mergeRequestIid: 1, status: "OPEN", generation: 1, headSha: "c".repeat(40),
      containerId: "", workspacePath: "/workspace/.ci-agent-runtime/repositories/mr-1" });
    remote.prepare.mockImplementation(async input => {
      await f.store.updateTask(input.taskId, { workspacePath: "/workspace/.ci-agent-runtime/repositories/mr-1" });
      await f.store.upsertMergeRequestLifecycle({ projectId: 1, mergeRequestIid: 1, status: "OPEN", generation: 1, headSha: "d".repeat(40),
        containerId: "", workspacePath: "/workspace/.ci-agent-runtime/repositories/mr-1" });
    });
    await f.worker.processTask(f.task.id);
    expect(await f.store.getMergeRequestLifecycle(1, 1)).toMatchObject({ headSha: "d".repeat(40) });
    expect((await f.store.getLogs(f.task.id)).map(log => log.message))
      .toContain("AX execution retained for recovery: Controlled MR writer observed an unrelated remote HEAD");
    expect(await f.store.getTask(f.task.id)).toMatchObject({ status: "RUNNING" });
    expect(remote.controlledRun).not.toHaveBeenCalled();
  });

  it("retains an unconfirmed controlled operation without postflight, report, legacy fallback or a replacement task", async () => {
    const f = await controlledFixture("SLASH_FIX");
    remote.controlledRun.mockImplementation(async input => {
      await f.saveControlledIntent(input);
      throw new AxAgentExecutionPendingError(new Error("native acknowledgement is unresolved"));
    });
    await f.worker.processTask(f.task.id);
    expect(await f.store.getTask(f.task.id)).toMatchObject({ status: "RUNNING", runnerExecution: { phase: "prepared", controlledRuntime: { phase: "prepared" } } });
    expect((await f.store.getTask(f.task.id))?.runnerExecution).toMatchObject({ controlledRuntime: { plan: { launch: { writeScope: { sourceProjectId: 2 } }, pins: { gitProof: f.runtime.pins.gitProof } } } });
    expect(remote.controlledRun).toHaveBeenCalledOnce(); expect(remote.run).not.toHaveBeenCalled();
    expect(remote.operate).not.toHaveBeenCalled(); expect(remote.finish).not.toHaveBeenCalled(); expect(f.reporter.reportSuccess).not.toHaveBeenCalled(); expect(f.reporter.reportFailure).not.toHaveBeenCalled();
    expect((await f.store.listTasks()).map(task => task.id)).toEqual([f.task.id]);
  });

  it("recovers the existing legacy execution on its saved route when control is enabled later", async () => {
    const f = await controlledFixture();
    f.config.taskControl = undefined;
    vi.useFakeTimers();
    remote.run.mockImplementationOnce(async input => {
      for (const [revision, phase] of (["prepared", "starting", "running"] as const).entries()) {
        await f.store.checkpointRunnerExecution({ taskId: input.taskId, runOwner: input.runOwner, expectedRevision: revision - 1,
          checkpoint: { backend: "ax", revision, phase, offsets: { stdout: 0, stderr: 0 },
            ...(phase === "running" ? { processId: "saved-legacy-process" } : {}),
            execution: { task: input.taskRef, executionId: "agent-saved-legacy", requestHash: "a".repeat(64), requestPath: "/workspace/request.json", directory: "/workspace/execution" } } });
      }
      throw new AxAgentExecutionPendingError(new Error("legacy result pending"));
    });
    await f.worker.processTask(f.task.id);
    f.config.taskControl = { codexModel: "fixture-native-model" };
    const saved = (await f.store.getTask(f.task.id))!.runnerExecution!;
    remote.run.mockImplementationOnce(async input => {
      expect(input.taskRef).toEqual(saved.execution.task);
      expect((await f.store.getTask(input.taskId))?.runnerExecution).toEqual(saved);
      return 0;
    });
    await vi.advanceTimersByTimeAsync(30_001); await f.worker.processTask(f.task.id);
    expect((await f.store.getTask(f.task.id))?.status).toBe("COMPLETED"); expect(remote.run).toHaveBeenCalledTimes(2);
    expect(f.controlled.ensure).not.toHaveBeenCalled(); expect(f.controlled.prepare).not.toHaveBeenCalled(); expect(remote.controlledRun).not.toHaveBeenCalled();
    expect(f.controlled.store.get).not.toHaveBeenCalled(); expect(f.tx.$queryRaw).not.toHaveBeenCalled(); expect(f.tx.$queryRawUnsafe).not.toHaveBeenCalled();
    for (const method of Object.values(f.docker)) expect(method).not.toHaveBeenCalled();
  });

  it("continues a saved controlled API-key checkpoint without switching to the gateway", async () => {
    const f = await controlledFixture("SLASH_REVIEW", "apikey");
    vi.useFakeTimers();
    remote.controlledRun.mockImplementationOnce(async input => {
      await f.saveControlledIntent(input);
      throw new AxAgentExecutionPendingError(new Error("controlled result pending"));
    });
    await f.worker.processTask(f.task.id);
    const saved = (await f.store.getTask(f.task.id))!.runnerExecution!;
    expect(saved).toHaveProperty("controlledRuntime");
    remote.controlledRun.mockImplementationOnce(async input => {
      expect((await f.store.getTask(f.task.id))?.runnerExecution).toEqual(saved);
      expect(input.injection).toMatchObject({ method: "apikey", serverDir: expect.any(String) });
      expect(input.options.env.OPENAI_API_KEY).toBeUndefined();
      throw new AxAgentExecutionPendingError(new Error("controlled result still pending"));
    });
    await vi.advanceTimersByTimeAsync(30_001);
    await f.worker.processTask(f.task.id);
    expect(remote.controlledRun).toHaveBeenCalledTimes(2);
    expect(remote.providerRun).not.toHaveBeenCalled();
    expect(remote.run).not.toHaveBeenCalled();
  });

  it.each(["backend missing", "control disabled", "runtime configuration refused"] as const)("does not replay or change a saved controlled task when its assembly is unavailable (%s)", async mode => {
    const f = await controlledFixture();
    vi.useFakeTimers();
    remote.controlledRun.mockImplementationOnce(async input => {
      await f.saveControlledIntent(input);
      throw new AxAgentExecutionPendingError(new Error("controlled result pending"));
    });
    await f.worker.processTask(f.task.id);
    const saved = (await f.store.getTask(f.task.id))!.runnerExecution!;
    if (mode === "runtime configuration refused") f.controlled.prepare.mockRejectedValueOnce(new Error("configured image evidence is unavailable"));
    else f.ax.controlled = undefined;
    if (mode === "control disabled") f.config.taskControl = undefined;
    await vi.advanceTimersByTimeAsync(30_001); await f.worker.processTask(f.task.id);
    expect(await f.store.getTask(f.task.id)).toMatchObject({ status: "RUNNING", runnerExecution: saved });
    expect(remote.controlledRun).toHaveBeenCalledOnce(); expect(remote.run).not.toHaveBeenCalled(); expect(remote.prepare).toHaveBeenCalledOnce();
    expect(f.controlled.ensure).toHaveBeenCalledTimes(mode === "runtime configuration refused" ? 2 : 1);
    expect(f.controlled.prepare).toHaveBeenCalledTimes(mode === "runtime configuration refused" ? 2 : 1);
    expect(f.ax.client.ensureTask).not.toHaveBeenCalled(); expect(remote.finish).not.toHaveBeenCalled(); expect(f.reporter.reportSuccess).not.toHaveBeenCalled(); expect(f.reporter.reportFailure).not.toHaveBeenCalled();
    for (const method of Object.values(f.docker)) expect(method).not.toHaveBeenCalled();
  });
});

describe("Worker optional AX path", () => {
  it("passes shutdown through AX workspace preparation without launching an agent", async () => {
    const f = await fixture(), entered = deferred<AbortSignal>();
    remote.prepare.mockImplementation(async input => {
      expect(input.signal).toBeInstanceOf(AbortSignal);
      entered.resolve(input.signal);
      await new Promise<void>(resolve => input.signal.addEventListener("abort", () => resolve(), { once: true }));
      input.signal.throwIfAborted();
    });
    const work = f.worker.processTask(f.task.id), signal = await entered.promise;
    await Promise.all([work, f.worker.shutdown()]);
    expect(signal.aborted).toBe(true);
    expect(await f.store.getTask(f.task.id)).toMatchObject({ status: "RUNNING", payload: { runnerSandbox: { backend: "ax" } } });
    expect((await f.store.getTask(f.task.id))?.runOwner).toBeUndefined();
    expect(remote.run).not.toHaveBeenCalled(); expect(f.stopProcess).not.toHaveBeenCalled();
  });

  it("awaits an already issued heartbeat and ignores a cancelled watcher read after stop", async () => {
    const f = await fixture(), heartbeat = deferred<{ count: number }>(), read = deferred<Task>();
    vi.useFakeTimers();
    const updateMany = vi.fn(() => heartbeat.promise);
    f.ax.db = { task: { updateMany }, $queryRaw: databaseNow } as any;
    const boundary = f.worker as any;
    const stopHeartbeat = boundary.startProcessClaimHeartbeat(f.task.id, "owner") as () => Promise<void>;
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(updateMany).toHaveBeenCalledOnce();
    let heartbeatDone = false;
    const drained = stopHeartbeat().then(() => { heartbeatDone = true; });
    await Promise.resolve(); expect(heartbeatDone).toBe(false);
    heartbeat.resolve({ count: 1 }); await drained;
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(updateMany).toHaveBeenCalledOnce();
    vi.spyOn(f.store, "getTask").mockReturnValueOnce(read.promise);
    const controller = new AbortController(), onCancel = vi.fn();
    const stopWatcher = boundary.startRunnerCancellationWatcher(f.task.id, "owner", controller, onCancel) as () => Promise<void>;
    let watcherDone = false;
    const stopped = stopWatcher().then(() => { watcherDone = true; });
    await Promise.resolve(); expect(watcherDone).toBe(false);
    read.resolve({ ...f.task, status: "CANCELLED", runnerExecution: { backend: "ax", revision: 1, phase: "running", processId: "pid",
      execution: { task: { name: "task", atespace: "ci-agent" }, executionId: "agent", requestHash: "a".repeat(64), requestPath: "/workspace/request.json", directory: "/workspace/execution" }, offsets: { stdout: 0, stderr: 0 } } });
    await stopped;
    expect(onCancel).not.toHaveBeenCalled(); expect(controller.signal.aborted).toBe(false); expect(f.stopProcess).not.toHaveBeenCalled();
  });

  it("does not revoke another run's proxy token when AX startup issued no token", async () => {
    const f = await fixture();
    const revoke = vi.fn(async () => 1);
    f.preparation.credentialDelivery = { revoke } as any;
    remote.prepare.mockRejectedValueOnce(new Error("workspace reply lost"));
    await f.worker.processTask(f.task.id);
    expect(revoke).not.toHaveBeenCalled();
  });

  it.each(["completed", "retained", "taken over"] as const)("revokes only its issued hash if a newer token exists before the AX finally, and none when the execution is retained (%s)", async (outcome) => {
    // Non-controlled setup (no taskControl, no controlled backend): a Copilot
    // credential attributed through the scope gate makes the Worker issue a
    // per-task proxy token for this run.
    const f = await fixture();
    const credentialId = "copilot-credential", credentialRoot = path.join(root, "credentials");
    await mkdir(path.join(credentialRoot, credentialId), { recursive: true });
    await f.store.createCredential({ id: credentialId, method: "copilot", label: "Copilot fixture", ownerGitlabUserId: 79, ownerUsername: "original-user", storageDir: credentialId });
    await f.store.createCredentialBinding({ id: "fixture-binding", credentialId, runnerAgent: "codex", targetKind: "project", targetRef: "1", boundByUserId: 79 });
    await f.store.updateTask(f.task.id, { triggerActor: { gitlabUserId: 79, username: "original-user", name: "Original User", email: "original@example.test" } });
    f.config.credentialsRoot = f.config.credentialsRootHost = credentialRoot;
    f.config.providerAuthDir = path.join(root, "providers");
    await mkdir(f.config.providerAuthDir);
    await writeFile(path.join(f.config.providerAuthDir, "github-copilot.json"), JSON.stringify({ githubToken: "synthetic-github-token", login: "fixture", connectedAt: new Date().toISOString() }));
    vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
      if (String(input).endsWith("/copilot_internal/v2/token")) return Response.json({ token: "synthetic-bearer", expires_at: Math.floor(Date.now() / 1000) + 1800 });
      throw new Error("Unexpected fixture request");
    });
    const current = (await f.store.getTask(f.task.id))!;
    await f.store.updateTask(f.task.id, { payload: { ...current.payload as object, providerRequest: { provider: "copilot" } } });
    remote.prepare.mockImplementation(async input => { await input.store.updateTask(input.taskId, { workspacePath: "/workspace/.ci-agent-runtime/repositories/mr-1" }); });
    const proxy = createProxyTaskTokenService(f.store), issue = vi.spyOn(proxy, "issue"), revoke = vi.spyOn(proxy, "revoke");
    const attribution = { credentialId, ownerUsername: "original-user", label: "Copilot fixture", source: "project" as const, method: "copilot" as const };
    let newer: Awaited<ReturnType<typeof proxy.issue>> | undefined;
    // Synthetic adapter exercises token cleanup only. Since phase2 2.8 N4 a Copilot credential row runs on AX through the
    // provider path (runTaskAxProviderAgent), so that is the entry this stand-in replaces; before N4 it was the native
    // entry, which refused the Copilot route before any execution.
    remote.providerRun.mockImplementation(async () => {
      // Retained: no second issue here. issue() rotates (revokes) the Task's older tokens, so a newer token would revoke
      // the issued one by itself and hide whether the finally revoked it.
      if (outcome === "retained") throw new AxAgentExecutionPendingError(new Error("observer reply lost"));
      if (outcome === "taken over") {
        // Another Worker took the claim over while this one still observed: it recovers the same execution with this token.
        const running = (await f.store.getTask(f.task.id))!;
        await f.store.updateTask(f.task.id, { runOwner: "replacement-owner" });
        expect(running.status).toBe("RUNNING");
        throw new AxAgentExecutionPendingError(new Error("process claim owner changed"));
      }
      newer = await proxy.issue({ taskId: f.task.id, credentialId });
      return 0;
    });
    const worker = await createEnforceWorker(f.store, f.config, f.docker as unknown as AgentRunner, f.reporter as unknown as GitLabReporter, {
      ax: f.ax, credentialDelivery: createCopilotCredentialDelivery({ tokens: proxy, config: f.config }), resolveCredentialAttribution: async () => attribution,
      credentialScopeGate: async () => ({ kind: "allowed", halt: false, attribution,
        resolution: { ...attribution, ok: true, bindingId: "fixture-binding", ownerGitlabUserId: 79, exclusions: [] } }),
    } as WorkerPreparationDependencies);
    await worker.processTask(f.task.id).catch(() => undefined);
    expect(issue, JSON.stringify(await f.store.getLogs(f.task.id))).toHaveBeenCalledTimes(outcome === "completed" ? 2 : 1);
    const issued = await issue.mock.results[0]!.value;
    if (outcome === "completed") {
      expect(revoke).toHaveBeenCalledOnce();
      expect(revoke).toHaveBeenCalledWith({ tokenHash: issued.tokenHash });
      expect(revoke.mock.calls[0]![0]).not.toHaveProperty("taskId");
    } else {
      // phase2 2.8 N4: retained for recovery, or taken over by another Worker, the execution keeps its token (the recovering
      // Worker issues none).
      if (outcome === "retained") expect((await f.store.getLogs(f.task.id)).map((log) => log.message)).toContain("AX execution retained for recovery: observer reply lost");
      else expect((await f.store.getTask(f.task.id))).toMatchObject({ status: "RUNNING", runOwner: "replacement-owner" });
      expect(revoke).not.toHaveBeenCalled();
      expect(await proxy.resolve(issued.token)).toEqual({ taskId: f.task.id, credentialId });
    }
    if (outcome === "completed") expect(await proxy.resolve(newer!.token)).toEqual({ taskId: f.task.id, credentialId });
    expect(JSON.stringify(await f.store.getLogs(f.task.id))).not.toContain(issued.token);
    expect(remote.run).not.toHaveBeenCalled();
  });

  it("drains a claim RPC crossing shutdown and returns an unprepared task to PENDING", async () => {
    const f = await fixture(), entered = deferred(), release = deferred();
    const claim = f.store.claimProcessTask.bind(f.store);
    vi.spyOn(f.store, "claimProcessTask").mockImplementation(async input => {
      entered.resolve(); await release.promise; return claim(input);
    });
    const work = f.worker.processTask(f.task.id);
    await entered.promise;
    try {
      const shutdown = f.worker.shutdown();
      release.resolve(); await Promise.all([work, shutdown]);
      expect(await f.store.getTask(f.task.id)).toMatchObject({ status: "PENDING" });
      expect((await f.store.getTask(f.task.id))?.runOwner).toBeUndefined();
      expect(f.ax.client.ensureTask).not.toHaveBeenCalled();
      expect(remote.run).not.toHaveBeenCalled();
      expect(f.reporter.reportFailure).not.toHaveBeenCalled();
      await f.worker.processTask(f.task.id);
      expect(f.store.claimProcessTask).toHaveBeenCalledOnce();
    } finally { release.resolve(); await work; }
  });

  it("detaches but keeps its live claim until the original AX RPC and checkpoint finish", async () => {
    const f = await fixture(), entered = deferred<any>(), detached = deferred(), release = deferred();
    remote.prepare.mockImplementation(async input => { await input.store.updateTask(input.taskId, { workspacePath: "/workspace/.ci-agent-runtime/repositories/mr-1" }); });
    remote.run.mockImplementation(async input => {
      let state: NonNullable<Task["runnerExecution"]> = { backend: "ax", revision: 0, phase: "prepared", offsets: { stdout: 0, stderr: 0 },
        execution: { task: input.taskRef, executionId: "original-agent", requestHash: "a".repeat(64), requestPath: "/workspace/request.json", directory: "/workspace/execution" } };
      await input.store.checkpointRunnerExecution({ taskId: input.taskId, runOwner: input.runOwner, expectedRevision: -1, checkpoint: state });
      for (const phase of ["starting", "running"] as const) {
        state = { ...state, revision: state.revision + 1, phase, ...(phase === "running" ? { processId: "original-pid", offsets: { stdout: 7, stderr: 0 } } : {}) };
        await input.store.checkpointRunnerExecution({ taskId: input.taskId, runOwner: input.runOwner, expectedRevision: state.revision - 1, checkpoint: state });
      }
      input.options.abortSignal.addEventListener("abort", () => detached.resolve(), { once: true });
      entered.resolve(input); await detached.promise; await release.promise;
      await input.store.checkpointRunnerExecution({ taskId: input.taskId, runOwner: input.runOwner, expectedRevision: state.revision,
        checkpoint: { ...state, revision: state.revision + 1, phase: "unconfirmed" } });
      throw new AxAgentExecutionPendingError(new Error("observer detached"));
    });
    const work = f.worker.processTask(f.task.id);
    void work.then(() => entered.resolve(undefined));
    const input = await entered.promise;
    expect(input, JSON.stringify(await f.store.getLogs(f.task.id))).toBeDefined();
    try {
      let done = false;
      const shutdown = f.worker.shutdown().then(() => { done = true; });
      await detached.promise;
      expect(input.options.abortSignal.aborted).toBe(true);
      expect(done).toBe(false);
      const owned = (await f.store.getTask(f.task.id))!;
      expect(Date.parse(owned.runClaimUntil!)).toBeGreaterThan(Date.now());
      expect(await f.store.claimProcessTask({ taskId: f.task.id, runOwner: "replacement", workerPhase: "PREPARING", now: new Date().toISOString(), claimUntil: new Date(Date.now() + 60_000).toISOString() })).toBeUndefined();
      release.resolve(); await Promise.all([work, shutdown]);
      expect(await f.store.getTask(f.task.id)).toMatchObject({ status: "RUNNING", runnerExecution: { phase: "unconfirmed", processId: "original-pid", offsets: { stdout: 7 }, execution: { executionId: "original-agent" } } });
      expect((await f.store.getTask(f.task.id))?.runOwner).toBeUndefined();
      expect((await f.store.getTask(f.task.id))?.processAfter).toBeUndefined();
      expect(f.stopProcess).not.toHaveBeenCalled();
      expect(f.reporter.reportFailure).not.toHaveBeenCalled();
      const recover = vi.fn(async next => {
        expect(next.runOwner).not.toBe(input.runOwner);
        expect((await next.store.getTask(next.taskId)).runnerExecution).toMatchObject({ phase: "unconfirmed", processId: "original-pid", offsets: { stdout: 7 }, execution: { executionId: "original-agent" } });
        throw new AxAgentExecutionPendingError(new Error("still observing original process"));
      });
      remote.run.mockImplementation(recover);
      const replacement = await createEnforceWorker(f.store, f.config, f.docker as unknown as AgentRunner, f.reporter as unknown as GitLabReporter, f.preparation);
      await replacement.processTask(f.task.id);
      expect(recover).toHaveBeenCalledOnce();
      expect(remote.prepare).toHaveBeenCalledOnce();
      expect(f.stopProcess).not.toHaveBeenCalled();
    } finally { detached.resolve(); release.resolve(); await work; }
  });

  it("holds its claim through the same Task's timed-out RUNNING note PUT before AX handoff", async () => {
    const f = await slowRunningNoteFixture(), entered = deferred<any>(), detached = deferred();
    await f.store.updateTask(f.task.id, { statusNoteId: "original-running-note", statusNoteState: "CREATED" });
    const enqueue = vi.fn(async () => {}); f.preparation.enqueueTask = enqueue;
    remote.run.mockImplementationOnce(async input => {
      const state = await saveNoteNativeExecution(input);
      input.options.abortSignal.addEventListener("abort", () => detached.resolve(), { once: true });
      entered.resolve(input); await detached.promise;
      await input.store.checkpointRunnerExecution({ taskId: input.taskId, runOwner: input.runOwner, expectedRevision: state.revision,
        checkpoint: { ...state, revision: state.revision + 1, phase: "unconfirmed" } });
      throw new AxAgentExecutionPendingError(new Error("observer detached"));
    });
    const work = f.worker.processTask(f.task.id); await f.noteEntered.promise;
    await vi.advanceTimersByTimeAsync(45_001);
    const input = await entered.promise;
    const shutdown = f.worker.shutdown();
    try {
      await detached.promise; await vi.advanceTimersByTimeAsync(0);
      const owned = (await f.store.getTask(f.task.id))!;
      expect(owned).toMatchObject({ status: "RUNNING", runOwner: input.runOwner, runnerExecution: { phase: "unconfirmed", processId: "status-note-original-pid" } });
      expect(Date.parse(owned.runClaimUntil!)).toBeGreaterThan(Date.now());
      expect(await f.store.claimProcessTask({ taskId: f.task.id, runOwner: "replacement-probe", workerPhase: "PREPARING",
        now: new Date().toISOString(), claimUntil: new Date(Date.now() + 60_000).toISOString() })).toBeUndefined();
      expect(enqueue).not.toHaveBeenCalled();
      f.releaseNote.resolve(); await Promise.all([work, shutdown, drainAxStatusNoteWork(f.store)]);
      expect((await f.store.getTask(f.task.id))?.runOwner).toBeUndefined();
      expect(enqueue).not.toHaveBeenCalled();
      const recover = vi.fn(async next => {
        expect(next.runOwner).not.toBe(input.runOwner);
        expect((await next.store.getTask(next.taskId)).runnerExecution).toMatchObject({ phase: "unconfirmed", processId: "status-note-original-pid" });
        throw new AxAgentExecutionPendingError(new Error("still observing original process"));
      });
      remote.run.mockImplementationOnce(recover);
      const replacement = await createEnforceWorker(f.store, f.config, f.docker as unknown as AgentRunner, f.reporter as unknown as GitLabReporter, f.preparation);
      await replacement.processTask(f.task.id);
      expect(recover).toHaveBeenCalledOnce(); expect(remote.prepare).toHaveBeenCalledOnce();
      expect(f.stopProcess).not.toHaveBeenCalled(); expect(f.reporter.reportFailure).not.toHaveBeenCalled();
    } finally { detached.resolve(); f.releaseNote.resolve(); await Promise.all([work, shutdown, drainAxStatusNoteWork(f.store)]); }
  });

  it("does not wait for another Task's slow note PUT in the same store before AX handoff", async () => {
    const f = await slowRunningNoteFixture();
    const other = await f.store.createTask({ trigger: "SLASH_REVIEW", agent: "codex", project: f.task.project,
      mergeRequest: { iid: 2, sourceBranch: "other-feature", targetBranch: "main" }, headSha: "b".repeat(40), payload: {} });
    await f.store.claimProcessTask({ taskId: other.id, runOwner: "other-owner", workerPhase: "EXECUTING",
      now: new Date().toISOString(), claimUntil: new Date(Date.now() + 60_000).toISOString() });
    await f.store.updateTask(other.id, { statusNoteId: "other-running-note", statusNoteState: "CREATED" });
    const otherNote = scheduleRunningStatusNoteUpdate(other.id, f.store, f.reporter);
    await f.noteEntered.promise; await vi.advanceTimersByTimeAsync(45_001); await otherNote;
    let noteDrained = false;
    const allNotes = drainAxStatusNoteWork(f.store).then(() => { noteDrained = true; });
    const enqueue = vi.fn(async () => {}); f.preparation.enqueueTask = enqueue;
    remote.prepare.mockRejectedValueOnce(new Error("workspace observation reply lost"));
    const work = f.worker.processTask(f.task.id);
    try {
      await work;
      expect(await f.store.getTask(f.task.id)).toMatchObject({ status: "RUNNING" });
      expect((await f.store.getTask(f.task.id))?.runOwner).toBeUndefined();
      expect(enqueue).toHaveBeenCalledOnce(); expect(noteDrained).toBe(false);
      expect(f.stopProcess).not.toHaveBeenCalled();
    } finally { f.releaseNote.resolve(); await Promise.all([work, otherNote, allNotes]); }
  });

  it.each([0, 1])("settles the old RUNNING note before terminal CAS and report for native exit %s", async exitCode => {
    const f = await slowRunningNoteFixture(), entered = deferred();
    await f.store.updateTask(f.task.id, { statusNoteId: "original-running-note", statusNoteState: "CREATED" });
    remote.run.mockImplementationOnce(async input => {
      const state = await saveNoteNativeExecution(input);
      await input.store.checkpointRunnerExecution({ taskId: input.taskId, runOwner: input.runOwner, expectedRevision: state.revision,
        checkpoint: { ...state, revision: state.revision + 1, phase: "exited", exitCode } });
      input.onFinalizing(); entered.resolve(); return exitCode;
    });
    const work = f.worker.processTask(f.task.id); await f.noteEntered.promise;
    await vi.advanceTimersByTimeAsync(45_001); await entered.promise;
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(await f.store.getTask(f.task.id)).toMatchObject({ status: "RUNNING", runnerExecution: { phase: "exited", exitCode } });
      expect(f.reporter.reportSuccess).not.toHaveBeenCalled(); expect(f.reporter.reportFailure).not.toHaveBeenCalled();
      f.releaseNote.resolve(); await Promise.all([work, drainAxStatusNoteWork(f.store)]);
      expect(await f.store.getTask(f.task.id)).toMatchObject({ status: exitCode === 0 ? "COMPLETED" : "FAILED", reportStatus: "REPORTED" });
      expect(exitCode === 0 ? f.reporter.reportSuccess : f.reporter.reportFailure).toHaveBeenCalledOnce();
      expect(f.stopProcess).not.toHaveBeenCalled();
    } finally { f.releaseNote.resolve(); await Promise.all([work, drainAxStatusNoteWork(f.store)]); }
  });

  it("retains a completed native process's business claim when its old note chain cannot drain", async () => {
    const f = await fixture(), queuedEntered = deferred(), queued = deferred<string>(), exited = deferred();
    vi.useFakeTimers(); enableAxStatusNoteDrain(f.store);
    const claimed = await f.store.claimStatusNoteCreation(f.task.id);
    const addLog = f.store.addLog.bind(f.store);
    vi.spyOn(f.store, "addLog").mockImplementation(async (...args) => {
      if (/^(Created GitLab status note|Failed to create GitLab status note)/.test(args[2])) throw new Error("note log database unavailable");
      return addLog(...args);
    });
    scheduleClaimedQueuedStatusNote(claimed, f.store, {
      reportQueued: async () => { queuedEntered.resolve(); return queued.promise; },
    });
    await queuedEntered.promise;
    remote.prepare.mockImplementation(async input => { await input.store.updateTask(input.taskId, { workspacePath: "/workspace/.ci-agent-runtime/repositories/mr-1" }); });
    remote.run.mockImplementationOnce(async input => {
      const state = await saveNoteNativeExecution(input);
      await input.store.checkpointRunnerExecution({ taskId: input.taskId, runOwner: input.runOwner, expectedRevision: state.revision,
        checkpoint: { ...state, revision: state.revision + 1, phase: "exited", exitCode: 0 } });
      input.onFinalizing(); exited.resolve(); return 0;
    });
    const work = f.worker.processTask(f.task.id);
    const failed = work.then(() => undefined, error => error);
    await exited.promise;
    queued.resolve("late-note");
    expect(await failed).toMatchObject({ message: "AX status note drain failed; pending writeback state retained" });
    const owned = (await f.store.getTask(f.task.id))!;
    expect(owned).toMatchObject({ status: "RUNNING", runnerExecution: { phase: "exited", exitCode: 0 } });
    expect(owned.runOwner).toBeDefined(); expect(Date.parse(owned.runClaimUntil!)).toBeGreaterThan(Date.now());
    expect(f.reporter.reportSuccess).not.toHaveBeenCalled(); expect(f.reporter.reportFailure).not.toHaveBeenCalled();
    expect(f.stopProcess).not.toHaveBeenCalled(); expect(vi.getTimerCount()).toBe(0);
  });

  it("releases an AX recovery claim and enqueues only after asynchronous finally cleanup", async () => {
    const f = await fixture(), entered = deferred(), release = deferred();
    remote.prepare.mockRejectedValue(new Error("workspace reply lost"));
    const enqueue = vi.fn(async () => {});
    f.preparation.enqueueTask = enqueue;
    vi.spyOn(f.worker as any, "startProcessClaimHeartbeat").mockReturnValue(async () => { entered.resolve(); await release.promise; });
    const work = f.worker.processTask(f.task.id);
    await entered.promise;
    try {
      const owned = (await f.store.getTask(f.task.id))!;
      expect(Date.parse(owned.runClaimUntil!)).toBeGreaterThan(Date.now());
      expect(enqueue).not.toHaveBeenCalled();
      release.resolve(); await work;
      expect((await f.store.getTask(f.task.id))?.runOwner).toBeUndefined();
      expect(enqueue).toHaveBeenCalledOnce();
    } finally { release.resolve(); await work; }
  });

  it("leaves a recovery-retained task alone when it is no longer this run's by the end of teardown", async () => {
    // consolidation-plan-2026-11 H3c: the teardown's early return (finalizeRun returning true) — no recovery log, no
    // claim release, no re-enqueue, and the run still ends normally.
    const f = await fixture();
    remote.prepare.mockRejectedValue(new Error("workspace reply lost"));
    const enqueue = vi.fn(async () => {});
    f.preparation.enqueueTask = enqueue;
    vi.spyOn(f.worker as any, "startProcessClaimHeartbeat").mockReturnValue(async () => {
      await f.store.updateTask(f.task.id, { status: "CANCELLED" });
    });

    await expect(f.worker.processTask(f.task.id)).resolves.toBeUndefined();

    const logs = (await f.store.getLogs(f.task.id)).map((log) => log.message);
    expect(logs.some((message) => message.startsWith("AX execution retained for recovery"))).toBe(false);
    expect((await f.store.getTask(f.task.id))?.status).toBe("CANCELLED");
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("retains its claim when finally cleanup cannot confirm a successful drain", async () => {
    const f = await fixture(), entered = deferred(), release = deferred();
    remote.prepare.mockRejectedValueOnce(new Error("workspace reply lost"));
    vi.spyOn(f.worker as any, "startProcessClaimHeartbeat").mockReturnValue(async () => {
      entered.resolve(); await release.promise; throw new Error("cleanup unconfirmed");
    });
    const work = f.worker.processTask(f.task.id);
    const failedWork = expect(work).rejects.toThrow("cleanup unconfirmed");
    await entered.promise;
    const shutdown = f.worker.shutdown();
    const failedShutdown = expect(shutdown).rejects.toThrow("unfinished claims retained");
    release.resolve(); await Promise.all([failedWork, failedShutdown]);
    const owned = (await f.store.getTask(f.task.id))!;
    expect(owned.status).toBe("RUNNING"); expect(owned.runOwner).toBeDefined();
    expect(Date.parse(owned.runClaimUntil!)).toBeGreaterThan(Date.now());
    expect(f.stopProcess).not.toHaveBeenCalled();
  });

  it("drains a pending credential warning before task completion and shutdown", async () => {
    const f = await fixture(), entered = deferred(), release = deferred(), persisted = deferred(), agentExited = deferred();
    const tokens = await credentialStorage.readCredentialTokenFields(f.config.codexHome!, "codex");
    // The mock Agent leaves auth unchanged; reuse its tokens after one reader fault.
    vi.spyOn(credentialStorage, "readCredentialTokenFields").mockResolvedValue(tokens)
      .mockRejectedValueOnce(new Error("credential reader unavailable"));
    const addLog = f.store.addLog.bind(f.store), prefix = "凭证 token 读取失败";
    vi.spyOn(f.store, "addLog").mockImplementation(async (...args) => {
      const warning = args[2].startsWith(prefix);
      if (warning) { entered.resolve(); await release.promise; }
      const log = await addLog(...args);
      if (warning) persisted.resolve();
      return log;
    });
    remote.prepare.mockImplementation(async input => { await input.store.updateTask(input.taskId, { workspacePath: "/workspace/.ci-agent-runtime/repositories/mr-1" }); });
    remote.run.mockImplementation(async () => { agentExited.resolve(); return 0; });
    let taskDone = false, shutdownDone = false;
    const work = f.worker.processTask(f.task.id).then(() => { taskDone = true; });
    await Promise.all([entered.promise, agentExited.promise]);
    await new Promise<void>(resolve => setImmediate(resolve));
    const shutdown = f.worker.shutdown().then(() => { shutdownDone = true; });
    try {
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(taskDone).toBe(false); expect(shutdownDone).toBe(false);
      expect(await f.store.getTask(f.task.id)).toMatchObject({ status: "RUNNING", workerPhase: "EXECUTING" });
      release.resolve(); await Promise.all([work, shutdown, persisted.promise]);
      expect(await f.store.getTask(f.task.id)).toMatchObject({ status: "COMPLETED", reportStatus: "REPORTED" });
      expect((await f.store.getLogs(f.task.id)).filter(log => log.message.startsWith(prefix))).toEqual([
        // Enforce reads the resolved credential's own directory, not the global CODEX_HOME.
        expect.objectContaining({ stream: "system", message: `凭证 token 读取失败（1/1 个来源）：${path.join(f.config.credentialsRoot!, enforceCredentialId("codex"))}` }),
      ]);
      expect(f.stopProcess).not.toHaveBeenCalled();
    } finally { release.resolve(); await Promise.all([work, shutdown, persisted.promise]); }
  });

  it("lets completion and report delivery finish during shutdown", async () => {
    const f = await fixture(), entered = deferred(), release = deferred();
    let signal: AbortSignal | undefined;
    remote.prepare.mockImplementation(async input => { await input.store.updateTask(input.taskId, { workspacePath: "/workspace/.ci-agent-runtime/repositories/mr-1" }); });
    remote.run.mockImplementation(async input => { signal = input.options.abortSignal; return 0; });
    f.reporter.reportSuccess.mockImplementation(async () => { entered.resolve(); await release.promise; });
    const work = f.worker.processTask(f.task.id); await entered.promise;
    try {
      let done = false;
      const shutdown = f.worker.shutdown().then(() => { done = true; });
      await Promise.resolve();
      expect(done).toBe(false);
      expect(signal?.aborted).toBe(false);
      release.resolve(); await Promise.all([work, shutdown]);
      expect(await f.store.getTask(f.task.id)).toMatchObject({ status: "COMPLETED", reportStatus: "REPORTED" });
      expect(f.stopProcess).not.toHaveBeenCalled();
    } finally { release.resolve(); await work; }
  });

  it("keeps native user cancellation active during refresh after confirmed exit", async () => {
    const f = await fixture(), entered = deferred<any>(), cancelled = deferred(), release = deferred();
    vi.useFakeTimers();
    remote.prepare.mockImplementation(async input => { await input.store.updateTask(input.taskId, { workspacePath: "/workspace/.ci-agent-runtime/repositories/mr-1" }); });
    remote.run.mockImplementation(async input => {
      let revision = -1;
      for (const phase of ["prepared", "starting", "running", "exited"] as const) {
        await f.store.checkpointRunnerExecution({ taskId: input.taskId, runOwner: input.runOwner, expectedRevision: revision,
          checkpoint: { backend: "ax", revision: ++revision, phase, offsets: { stdout: 0, stderr: 0 },
            execution: { task: input.taskRef, executionId: "original-native", requestHash: "a".repeat(64), requestPath: "/workspace/request.json", directory: "/workspace/execution" },
            ...(["running", "exited"].includes(phase) ? { processId: "original-native-pid" } : {}), ...(phase === "exited" ? { exitCode: 0 } : {}) } });
      }
      input.onFinalizing();
      input.options.abortSignal.addEventListener("abort", () => cancelled.resolve(), { once: true });
      entered.resolve(input); await cancelled.promise; await release.promise;
      throw new AxAgentExecutionPendingError(new Error("explicit cancellation during refresh"));
    });
    const work = f.worker.processTask(f.task.id);
    void work.then(() => entered.resolve(undefined));
    const input = await entered.promise;
    expect(input, JSON.stringify(await f.store.getLogs(f.task.id))).toBeDefined();
    try {
      const shutdown = f.worker.shutdown();
      expect(input.options.abortSignal.aborted).toBe(false);
      await f.store.updateTask(f.task.id, { status: "CANCELLED" });
      await vi.advanceTimersByTimeAsync(1000); await cancelled.promise;
      expect(input.options.abortSignal.aborted).toBe(true);
      release.resolve(); await Promise.all([work, shutdown]);
      expect((await f.store.getTask(f.task.id))?.status).toBe("CANCELLED");
      expect(f.reporter.reportSuccess).not.toHaveBeenCalled();
      expect(f.stopProcess).not.toHaveBeenCalled(); // The saved native process has already exited.
    } finally { cancelled.resolve(); release.resolve(); await work; }
  });

  it("drains an active report retry and preserves its retry schedule when admission is closed", async () => {
    const f = await fixture(), entered = deferred(), release = deferred();
    remote.prepare.mockImplementation(async input => { await input.store.updateTask(input.taskId, { workspacePath: "/workspace/.ci-agent-runtime/repositories/mr-1" }); });
    remote.run.mockResolvedValue(0);
    let admissionClosed = false;
    const enqueue = vi.fn(async () => { if (admissionClosed) throw new Error("Task queue is closed"); });
    f.preparation.enqueueReportRetry = enqueue;
    await f.worker.processTask(f.task.id);
    await f.store.updateTask(f.task.id, { reportStatus: "RETRY_SCHEDULED", nextReportAt: new Date(0).toISOString() });
    f.reporter.reportSuccess.mockImplementation(async () => { entered.resolve(); await release.promise; throw new Error("GitLab request failed 503: unavailable"); });
    const work = f.worker.processReportRetry(f.task.id, new Date()); await entered.promise;
    try {
      let done = false;
      const before = enqueue.mock.calls.length;
      admissionClosed = true;
      const shutdown = f.worker.shutdown().then(() => { done = true; });
      await Promise.resolve(); expect(done).toBe(false);
      release.resolve(); await Promise.all([work, shutdown]);
      expect(await f.store.getTask(f.task.id)).toMatchObject({ status: "COMPLETED", reportStatus: "RETRY_SCHEDULED", lastReportError: "GitLab request failed 503: unavailable" });
      expect(enqueue).toHaveBeenCalledTimes(before);
      await f.worker.processReportRetry(f.task.id, new Date(Date.now() + 60 * 60_000));
      expect(f.reporter.reportSuccess).toHaveBeenCalledTimes(2);
    } finally { release.resolve(); await work; }
  });

  it("waits for the actual report RPC after the public writeback timeout has returned", async () => {
    const f = await fixture(), entered = deferred(), release = deferred();
    vi.useFakeTimers();
    f.preparation.enqueueReportRetry = vi.fn(async () => {});
    remote.prepare.mockImplementation(async input => { await input.store.updateTask(input.taskId, { workspacePath: "/workspace/.ci-agent-runtime/repositories/mr-1" }); });
    remote.run.mockResolvedValue(0);
    f.reporter.reportSuccess.mockImplementation(async () => { entered.resolve(); await release.promise; });
    const work = f.worker.processTask(f.task.id); await entered.promise;
    try {
      await vi.advanceTimersByTimeAsync(45_001); await work;
      expect((await f.store.getTask(f.task.id))?.reportStatus).toBe("RETRY_SCHEDULED");
      let done = false;
      const shutdown = f.worker.shutdown().then(() => { done = true; });
      await Promise.resolve(); await Promise.resolve(); expect(done).toBe(false);
      release.resolve(); await shutdown; expect(done).toBe(true);
    } finally { release.resolve(); await work; }
  });

  it("waits for the actual diagnostics CAS after its bounded wait times out", async () => {
    const f = await fixture(), entered = deferred(), release = deferred<Task>();
    vi.useFakeTimers();
    vi.spyOn(f.store, "updateTask").mockImplementationOnce(() => { entered.resolve(); return release.promise; });
    const write = (f.worker as any).persistReviewExtractionOutcome(f.task, { funnel: {}, parseFailure: undefined }) as Promise<void>;
    await entered.promise;
    try {
      await vi.advanceTimersByTimeAsync(5001); await write;
      let done = false;
      const shutdown = f.worker.shutdown().then(() => { done = true; });
      await Promise.resolve(); await Promise.resolve(); expect(done).toBe(false);
      release.resolve(f.task); await shutdown; expect(done).toBe(true);
    } finally { release.resolve(f.task); await write; }
  });

  it.each(["codex", "opencode"] as const)("prepares a fresh %s fix with default inheritance and no previous context", async agent => {
    const f = await fixture("SLASH_FIX", false, "b".repeat(40), agent), reuse = runnerContextReuseEnabled("mr_fix_plan");
    f.ax.workerOptIn = "business-tasks-only";
    vi.mocked(f.ax.client.waitForReady).mockImplementation(async metadata => ({ apiVersion: "ax.io/v1alpha1", kind: "Task", metadata,
      spec: vi.mocked(f.ax.client.ensureTask).mock.calls[0]![0].spec, status: { phase: "Running", workerOptIn: "business-tasks-only" } }));
    expect(reuse.inheritContext).toBe(true); expect(reuse).not.toHaveProperty("previous");
    await f.store.updateTask(f.task.id, { payload: mergeRunnerContextReusePayload(f.task.payload, reuse) });
    const owner = "empty-context-prepare";
    await f.store.claimProcessTask({ taskId: f.task.id, runOwner: owner, now: new Date().toISOString(),
      claimUntil: new Date(Date.now() + 60_000).toISOString(), workerPhase: "PREPARING" });
    remote.prepare.mockImplementation(async input => {
      expect(input.expectedHeadSha).toBe("b".repeat(40));
      await input.store.updateTask(input.taskId, { workspacePath: "/workspace/.ci-agent-runtime/repositories/mr-1", headSha: "b".repeat(40) });
    });
    const boundary = f.worker as unknown as { prepareAxTask(candidate: Task, owner: string): Promise<Task> };
    const ready = await boundary.prepareAxTask((await f.store.getTask(f.task.id))!, owner);
    expect(ready).toMatchObject({ agent, status: "RUNNING", headSha: "b".repeat(40), workspacePath: "/workspace/.ci-agent-runtime/repositories/mr-1" });
    expect(f.ax.client.ensureTask).toHaveBeenCalledOnce(); expect(f.ax.client.resumeTask).toHaveBeenCalledOnce();
    expect(vi.mocked(f.ax.client.ensureTask).mock.calls[0]![0].spec.workerOptIn).toBe("business-tasks-only");
    expect(ready.payload).toMatchObject({ runnerSandbox: { workerOptIn: "business-tasks-only" } });
    expect(remote.prepare).toHaveBeenCalledOnce(); expect(remote.run).not.toHaveBeenCalled(); expect(remote.controlledRun).not.toHaveBeenCalled();
    for (const method of Object.values(f.docker)) expect(method).not.toHaveBeenCalled();
  });

  it.each(["codex", "opencode"] as const)("runs a fresh %s plan revision with the complete pinned artifact and no native inheritance", async agent => {
    const f = await planRevisionFixture(agent);
    // Enforce routes opencode natively only with a configured model (provider-config.ts).
    await f.store.upsertRunPreference({ scopeKind: "project", scopeRef: String(f.task.project.id) },
      { perAgent: { opencode: { model: "anthropic/claude-sonnet-4-5" } } });
    const nativeResume = vi.spyOn(f.worker as any, "tryPrepareNativeResume").mockRejectedValue(new Error("Host native history must not be read"));
    const oldLogs = vi.spyOn(f.store, "getLogs");
    const oldSnapshot = vi.spyOn(f.store, "getGitLabContextSnapshot").mockRejectedValue(new Error("Old snapshots must not be resolved"));
    const readArtifact = vi.spyOn(f.store, "getMergeRequestPlanArtifact");
    remote.prepare.mockImplementation(async input => {
      expect(input.taskId).toBe(f.task.id); expect(input.expectedHeadSha).toBe(f.task.headSha);
      await input.store.updateTask(input.taskId, { workspacePath: "/workspace/.ci-agent-runtime/repositories/mr-1" });
    });
    remote.run.mockImplementation(async input => {
      expect(input.taskId).toBe(f.task.id);
      expect(input.taskRef.name).toBe(`ci-agent-${createHash("sha256").update(f.task.id).digest("hex").slice(0, 40)}`);
      expect(input.options.prompt).toContain(f.markdown);
      expect(input.options.prompt).toContain("REVISE_FEEDBACK_KEEP_FROZEN_SCOPE");
      for (const old of ["OLD_LOG_MUST_NOT_ENTER_REVISION_PROMPT", "OLD_NATIVE_SESSION_REFERENCE", "OLD_CONTEXT_SNAPSHOT_REFERENCE"]) {
        expect(input.options.prompt).not.toContain(old);
      }
      expect(input.options.continuation).toBeUndefined();
      expect(oldLogs).not.toHaveBeenCalledWith(f.previousTask.id); expect(oldSnapshot).not.toHaveBeenCalled();
      return 0;
    });
    await f.worker.processTask(f.task.id);
    expect(await f.store.getTask(f.task.id), JSON.stringify((await f.store.getLogs(f.task.id)).map(log => log.message)))
      .toMatchObject({ status: "COMPLETED", headSha: f.task.headSha, generation: 1 });
    expect(await f.store.getTask(f.previousTask.id)).toMatchObject({ status: "FAILED", headSha: "c".repeat(40), generation: 2 });
    expect((await f.store.getTask(f.previousTask.id))?.runnerExecution).toBeUndefined();
    expect(readArtifact).toHaveBeenCalledTimes(2);
    expect(f.ax.client.ensureTask).toHaveBeenCalledOnce(); expect(remote.prepare).toHaveBeenCalledOnce(); expect(remote.run).toHaveBeenCalledOnce();
    expect(nativeResume).not.toHaveBeenCalled(); expect(oldSnapshot).not.toHaveBeenCalled(); expect(remote.controlledRun).not.toHaveBeenCalled();
    for (const method of Object.values(f.docker)) expect(method).not.toHaveBeenCalled();
    const savedReuse = (await f.store.getTask(f.task.id))?.payload as { runnerContextReuse?: Record<string, unknown> };
    expect(savedReuse.runnerContextReuse).not.toHaveProperty("nativeResume");
    expect(JSON.stringify(savedReuse)).not.toContain("FIRST_PINNED_PLAN_LINE");
  });

  it("releases the completed AX plan claim when its successor takes over the status note", async () => {
    const f = await planRevisionFixture();
    await f.store.updateTask(f.task.id, { statusNoteId: "plan-note", statusNoteState: "CREATED" });
    remote.prepare.mockImplementation(async input => {
      await input.store.updateTask(input.taskId, { workspacePath: "/workspace/.ci-agent-runtime/repositories/mr-1" });
    });
    remote.run.mockResolvedValue(0);
    const claimReportRetry = f.store.claimReportRetry.bind(f.store);
    const reportAttempt = vi.spyOn(f.store, "claimReportRetry").mockImplementation(async (...args) => {
      const before = await f.store.getTask(f.task.id);
      expect(before).toMatchObject({ status: "COMPLETED", reportStatus: "PENDING", runOwner: expect.any(String) });
      const takeover = await takePlanStatusNote(f.store, { taskId: f.task.id });
      expect(takeover.statusNoteId).toBe("plan-note");
      return claimReportRetry(...args);
    });

    await f.worker.processTask(f.task.id);

    expect(reportAttempt).toHaveBeenCalledOnce();
    expect(f.reporter.reportSuccess).not.toHaveBeenCalled();
    const completed = await f.store.getTask(f.task.id);
    expect(completed).toMatchObject({ status: "COMPLETED", reportStatus: "SUPPRESSED" });
    expect(completed?.runOwner).toBeUndefined();
    expect(completed?.runClaimUntil).toBeUndefined();
  });

  it.each(["id", "taskId", "projectId", "mergeRequestIid", "headSha", "generation", "planHash"] as const)(
    "rejects a changed artifact %s before creating the revision sandbox", async field => {
      const f = await planRevisionFixture(), claimed = await f.claim();
      const changed = { ...f.artifact, [field]: typeof f.artifact[field] === "number" ? 999 : `changed-${f.artifact[field]}` };
      vi.spyOn(f.store, "getMergeRequestPlanArtifact").mockResolvedValue(changed as typeof f.artifact);
      await expect(f.boundary.prepareAxTask(claimed.task, claimed.owner)).rejects.toThrow();
      expect(f.ax.client.ensureTask).not.toHaveBeenCalled(); expect(remote.prepare).not.toHaveBeenCalled(); expect(remote.run).not.toHaveBeenCalled();
    },
  );

  it.each(["previousArtifactId", "previousPlanHash", "previousTaskId"] as const)(
    "rejects an inconsistent revision payload %s before creating a sandbox", async field => {
      const f = await planRevisionFixture();
      const payload = f.task.payload as { mrFixPlan: Record<string, unknown> };
      await f.store.updateTask(f.task.id, { payload: { ...payload, mrFixPlan: { ...payload.mrFixPlan, [field]: "different-pin" } } });
      const claimed = await f.claim();
      await expect(f.boundary.prepareAxTask(claimed.task, claimed.owner)).rejects.toThrow();
      expect(f.ax.client.ensureTask).not.toHaveBeenCalled(); expect(remote.prepare).not.toHaveBeenCalled(); expect(remote.run).not.toHaveBeenCalled();
    },
  );

  it.each(["projectId", "mergeRequestIid"] as const)("rejects an internally matching artifact for another %s", async field => {
    const f = await planRevisionFixture(), artifact = { ...f.artifact, [field]: 999 };
    vi.spyOn(f.store, "getMergeRequestPlanArtifact").mockResolvedValue(artifact);
    const reuse = { ...f.reuse, previous: { ...f.reuse.previous!, [field]: 999 } };
    await f.store.updateTask(f.task.id, { payload: mergeRunnerContextReusePayload(f.task.payload, reuse) });
    const claimed = await f.claim();
    await expect(f.boundary.prepareAxTask(claimed.task, claimed.owner)).rejects.toThrow();
    expect(f.ax.client.ensureTask).not.toHaveBeenCalled(); expect(remote.prepare).not.toHaveBeenCalled();
  });

  it.each(["missing artifact", "changed markdown", "unreadable source"] as const)("rejects %s before creating the revision sandbox", async kind => {
    const f = await planRevisionFixture();
    if (kind === "missing artifact") vi.spyOn(f.store, "getMergeRequestPlanArtifact").mockResolvedValue(undefined);
    else if (kind === "changed markdown") await writeFile(f.artifact.sourcePath, `${f.markdown}\nChanged after pinning\n`);
    else await rm(f.artifact.sourcePath);
    const claimed = await f.claim();
    await expect(f.boundary.prepareAxTask(claimed.task, claimed.owner)).rejects.toThrow();
    expect(f.ax.client.ensureTask).not.toHaveBeenCalled(); expect(remote.prepare).not.toHaveBeenCalled(); expect(remote.run).not.toHaveBeenCalled();
  });

  it("rechecks pinned markdown after workspace preparation without falling back to old logs", async () => {
    const f = await planRevisionFixture(), claimed = await f.claim();
    remote.prepare.mockImplementation(async input => {
      await input.store.updateTask(input.taskId, { workspacePath: "/workspace/.ci-agent-runtime/repositories/mr-1" });
    });
    const ready = await f.boundary.prepareAxTask(claimed.task, claimed.owner);
    await writeFile(f.artifact.sourcePath, "A different plan after workspace preparation");
    await expect(f.boundary.prepareRunnerContextReuse(ready, claimed.owner)).rejects.toThrow();
    expect(f.ax.client.ensureTask).toHaveBeenCalledOnce(); expect(remote.prepare).toHaveBeenCalledOnce(); expect(remote.run).not.toHaveBeenCalled();
  });

  it("accepts the pinned artifact fallback without optional revision payload pins", async () => {
    const f = await planRevisionFixture();
    await f.store.updateTask(f.task.id, { payload: mergeRunnerContextReusePayload({ mrFixPlan: { source: { kind: "plan_revision" } } }, f.reuse) });
    const claimed = await f.claim();
    remote.prepare.mockImplementation(async input => {
      await input.store.updateTask(input.taskId, { workspacePath: "/workspace/.ci-agent-runtime/repositories/mr-1" });
    });
    const ready = await f.boundary.prepareAxTask(claimed.task, claimed.owner);
    const resolved = await f.boundary.prepareRunnerContextReuse(ready, claimed.owner);
    expect(resolved.contextReuse?.previous?.planMarkdown).toBe(f.markdown);
    expect(resolved.contextReuse?.previous?.sessionId).toBeUndefined();
    expect(resolved.contextReuse?.previous?.contextSnapshotId).toBeUndefined();
    expect(resolved.contextReuse?.previous?.contextSnapshot).toBeUndefined();
    expect(resolved.contextReuse?.previous?.recentLogs).toBeUndefined();
    expect(resolved.codexResumeSessionId).toBeUndefined(); expect(f.ax.client.ensureTask).toHaveBeenCalledOnce();
  });

  it("does not read a previous artifact when inheritance is disabled", async () => {
    const f = await planRevisionFixture();
    await rm(f.artifact.sourcePath);
    const readArtifact = vi.spyOn(f.store, "getMergeRequestPlanArtifact").mockRejectedValue(new Error("Disabled context must not query artifacts"));
    await f.store.updateTask(f.task.id, { payload: mergeRunnerContextReusePayload(f.task.payload, { ...f.reuse, inheritContext: false }) });
    const claimed = await f.claim();
    remote.prepare.mockImplementation(async input => {
      await input.store.updateTask(input.taskId, { workspacePath: "/workspace/.ci-agent-runtime/repositories/mr-1" });
    });
    const ready = await f.boundary.prepareAxTask(claimed.task, claimed.owner);
    const resolved = await f.boundary.prepareRunnerContextReuse(ready, claimed.owner);
    expect(resolved.contextReuse?.inheritContext).toBe(false); expect(resolved.codexResumeSessionId).toBeUndefined();
    expect(resolved.contextReuse?.previous).toBeUndefined();
    expect(readArtifact).not.toHaveBeenCalled(); expect(f.ax.client.ensureTask).toHaveBeenCalledOnce();
  });

  it.each(["native resume", "issue target", "task source", "ask"] as const)("does not widen AX admission for %s", async kind => {
    const f = await planRevisionFixture("codex", kind === "ask" ? "SESSION_ASK" : "MR_FIX_PLAN_REVISED");
    const reuse = kind === "native resume" ? { ...f.reuse, nativeResume: { attempted: true, succeeded: true, sessionId: "old-session", fallbackUsed: false } }
      : kind === "issue target" ? { ...f.reuse, target: "issue_plan" as const }
      : kind === "task source" ? { ...f.reuse, previous: { ...f.reuse.previous!, source: "task" as const } } : f.reuse;
    await f.store.updateTask(f.task.id, { payload: mergeRunnerContextReusePayload(f.task.payload, reuse) });
    const claimed = await f.claim();
    await expect(f.boundary.prepareAxTask(claimed.task, claimed.owner)).rejects.toThrow(
      kind === "ask" ? "只能恢复原有执行" : "without a Docker container or native resume");
    expect(f.ax.client.ensureTask).not.toHaveBeenCalled(); expect(remote.prepare).not.toHaveBeenCalled(); expect(remote.run).not.toHaveBeenCalled();
    expect(remote.controlledRun).not.toHaveBeenCalled();
    for (const method of Object.values(f.docker)) expect(method).not.toHaveBeenCalled();
  });

  it.each(["unreviewed head", "reviewed head", "concurrent review", "moved head", "wrong execution"] as const)(
    "recovers only the sealed AX ask through the worker with GitLab unavailable (%s)", async scenario => {
      const f = await fixture("SESSION_ASK");
      const workspace = "/workspace/.ci-agent-runtime/repositories/mr-1";
      const taskRef = { name: `ci-agent-${createHash("sha256").update(f.task.id).digest("hex").slice(0, 40)}`, atespace: f.ax.atespace };
      const executionId = taskAxAgentExecutionId(f.task.id, scenario === "wrong execution" ? "other" : "initial");
      const { execution } = planAxExecution(taskRef, { executionId, workspace: "/workspace/state",
        cwd: workspace, command: ["/native/codex"], prompt: "sealed fixed MR context" });
      const previousOwner = "original-worker";
      await f.store.updateTask(f.task.id, { status: "RUNNING", generation: 1, workspacePath: workspace,
        runOwner: previousOwner, runClaimUntil: new Date(Date.now() + 60_000).toISOString(),
        payload: {
          runnerSandbox: { version: 1, backend: "ax", ...taskRef, image: f.ax.image },
          providerResolved: { actual: "default", requested: "default", nativeMethod: "oauth", credentialId: enforceCredentialId("codex") },
        },
      });
      const review = scenario === "concurrent review" ? await f.store.createTask({
        trigger: "MR_ASSIGNED_REVIEW", agent: "codex", project: f.task.project, mergeRequest: f.task.mergeRequest,
        headSha: "d".repeat(40), payload: {},
      }) : undefined;
      await f.store.upsertMergeRequestLifecycle({ projectId: 1, mergeRequestIid: 1, generation: 1, status: "OPEN",
        headSha: scenario === "moved head" ? "b".repeat(40) : f.task.headSha, containerId: "", workspacePath: workspace,
        lastReviewedSha: scenario === "reviewed head" ? f.task.headSha : undefined,
        ...(review ? { activeTaskId: review.id, activeHeadSha: "d".repeat(40) } : {}),
      });
      const lifecycleBefore = await f.store.getMergeRequestLifecycle(1, 1);
      let revision = -1;
      for (const phase of ["prepared", "starting", "running"] as const) {
        await f.store.checkpointRunnerExecution({ taskId: f.task.id, runOwner: previousOwner, expectedRevision: revision,
          checkpoint: { backend: "ax", revision: ++revision, phase, execution, offsets: { stdout: 0, stderr: 0 },
            ...(phase === "running" ? { processId: "original-agent-process" } : {}) } });
      }
      await f.store.updateTask(f.task.id, { runClaimUntil: new Date(0).toISOString() });
      const unavailable = vi.fn(async () => { throw new Error("GitLab 503"); });
      const startProcess = vi.fn();
      const readFile = vi.fn(async function* (_task: typeof taskRef, file: string) {
        if (file.endsWith("/result.json")) yield Buffer.from(JSON.stringify({
          version: 1, executionId, requestHash: execution.requestHash, exitCode: 0,
        }));
        if (file.endsWith("/stdout.log")) yield Buffer.from("original-answer-from-durable-result\n");
      });
      Object.assign(f.ax.guest, { startProcess, readFile });
      const worker = await createEnforceWorker(f.store, f.config, f.docker as unknown as AgentRunner, f.reporter as unknown as GitLabReporter, {
        ...f.preparation, gitlabClient: { createDraftMergeRequest: vi.fn(), getMergeRequest: unavailable, listMergeRequestDiffVersions: unavailable,
          getMergeRequestDiffVersion: unavailable },
      });
      remote.run.mockImplementationOnce(async (input: Parameters<typeof import("../apps/server/src/runtime/ax/execution/ax-task-agent.ts").runTaskAxNativeAgent>[0]) => {
        expect(input.resumeExecution).toEqual(execution);
        expect(input.taskRef).toEqual(taskRef);
        expect(input.privateFiles).toBeUndefined();
        expect(input.options.env).not.toHaveProperty("GITLAB_TOKEN");
        return runAxExecution({ ...input, signal: input.options.abortSignal });
      });

      await worker.processTask(f.task.id);
      const after = await f.store.getTask(f.task.id);
      if (scenario === "unreviewed head" || scenario === "reviewed head" || scenario === "concurrent review") {
        expect(after?.status, JSON.stringify(await f.store.getLogs(f.task.id))).toBe("COMPLETED");
        expect(after?.runnerExecution).toMatchObject({ execution, phase: "exited" });
        expect(remote.run).toHaveBeenCalledOnce();
        expect(f.reporter.reportSuccess).toHaveBeenCalledOnce();
        expect(after?.lastReviewedSha).toBeUndefined();
        expect(await f.store.getMergeRequestLifecycle(1, 1)).toEqual(lifecycleBefore);
        if (review) expect((await f.store.getTask(review.id))?.status).toBe("PENDING");
        if (scenario === "unreviewed head") {
          await expect(f.store.reserveMergeRequestReviewTask({
            trigger: "MR_ASSIGNED_REVIEW", agent: "codex", project: f.task.project, mergeRequest: f.task.mergeRequest,
            headSha: f.task.headSha, payload: {},
          })).resolves.toMatchObject({ status: "enqueue" });
        }
        expect((await f.store.getLogs(f.task.id)).map(log => log.message)).toContain("original-answer-from-durable-result\n");
      } else {
        expect(remote.run).not.toHaveBeenCalled();
        expect(f.reporter.reportSuccess).not.toHaveBeenCalled();
        expect(readFile).not.toHaveBeenCalled();
      }
      expect(unavailable).not.toHaveBeenCalled();
      expect(startProcess).not.toHaveBeenCalled();
      expect(f.ax.client.ensureTask).not.toHaveBeenCalled();
      expect(remote.prepare).not.toHaveBeenCalled();
    },
  );

  it("retries GitLab outages and refuses an AX question after membership is downgraded or the note is deleted", async () => {
    const f = await fixture("SESSION_ASK");
    const actor = { id: 31, username: "fixture", email: "fixture@example.com", scopes: ["read_api"],
      accessToken: "synthetic-oauth", accessTokenExpiresAt: new Date(Date.now() + 60_000).toISOString() };
    const credentialId = "synthetic-ax-public-question-oauth";
    await f.store.createCredential({ id: credentialId, agent: "codex", method: "oauth", label: "fixture",
      ownerGitlabUserId: actor.id, ownerUsername: actor.username });
    const task = await f.store.updateTask(f.task.id, { generation: 1,
      triggerActor: { gitlabUserId: actor.id, username: actor.username, email: actor.email },
      payload: { axPublicMrQuestion: { gitlabUserId: actor.id, noteId: 32, reviewTaskId: "fixture-review", credentialId } } });
    await f.store.upsertMergeRequestLifecycle({ projectId: 1, mergeRequestIid: 1, generation: 1, status: "OPEN",
      headSha: task.headSha!, containerId: "", workspacePath: "" });
    const worker = await createEnforceWorker(f.store, f.config, f.docker as unknown as AgentRunner, f.reporter as unknown as GitLabReporter,
      { ...f.preparation, userAuth: { authenticateUserId: async () => actor, hasWriteScope: () => false } });
    vi.spyOn(GitLabClient.prototype, "getMergeRequest").mockResolvedValue({ id: 44, iid: 1, project_id: 1, state: "opened", sha: task.headSha });
    vi.spyOn(GitLabClient.prototype, "getMergeRequestNote")
      .mockRejectedValueOnce(new GitLabRequestError(503, "temporary GitLab read error"))
      .mockRejectedValueOnce(new GitLabRequestError(404, "note deleted"))
      .mockResolvedValue({ id: 32, author: { id: actor.id }, body: "/ask Ask about the old session", system: false, internal: false });
    const membership = vi.spyOn(GitLabClient.prototype, "getProjectAccessLevel").mockResolvedValue(20);
    const boundary = worker as unknown as { axPublicMrQuestionAuthorized(input: Task): Promise<boolean> };
    await expect(boundary.axPublicMrQuestionAuthorized(task)).rejects.toMatchObject({ statusCode: 503 });
    await expect(boundary.axPublicMrQuestionAuthorized(task)).resolves.toBe(false);
    await expect(boundary.axPublicMrQuestionAuthorized(task)).resolves.toBe(true);
    membership.mockResolvedValueOnce(10);
    await expect(boundary.axPublicMrQuestionAuthorized(task)).resolves.toBe(false);
    membership.mockRejectedValueOnce(new GitLabRequestError(503, "temporary GitLab membership error"));
    await expect(boundary.axPublicMrQuestionAuthorized(task)).rejects.toMatchObject({ statusCode: 503 });
  });

  it("reports an AX question failure after GitLab explicitly rejected the queued note", async () => {
    const f = await fixture("SESSION_ASK");
    const headSha = f.task.headSha!;
    await f.store.upsertMergeRequestLifecycle({ projectId: 1, mergeRequestIid: 1, generation: 1, status: "OPEN",
      headSha, containerId: "", workspacePath: "" });
    await f.store.updateTask(f.task.id, { generation: 1, status: "FAILED", reportStatus: "RETRY_SCHEDULED",
      reportableGeneration: 1, reportableHeadSha: headSha, statusNoteState: "RETRYABLE",
      nextReportAt: new Date(0).toISOString(), errorMessage: "Synthetic execution failed",
      triggerActor: { gitlabUserId: 31, username: "fixture", email: "fixture@example.com" },
      payload: { runnerRoute: "ax", axPublicMrQuestion: { gitlabUserId: 31, noteId: 32,
        reviewTaskId: "fixture-published-review", credentialId: enforceCredentialId("codex") } },
    });
    const createMergeRequestNote = vi.fn(async () => ({ id: 101 }));
    const updateMergeRequestNote = vi.fn(async () => {});
    const reporter = new GitLabReporter({ createMergeRequestNote, updateMergeRequestNote, createIssueNote: async () => {} }, "https://agent.example.com");
    const worker = await createEnforceWorker(f.store, f.config, f.docker as unknown as AgentRunner, reporter,
      { ...f.preparation, enqueueReportRetry: async () => {} });
    vi.spyOn(worker as unknown as { axPublicMrQuestionAuthorized(): Promise<boolean> }, "axPublicMrQuestionAuthorized").mockResolvedValue(true);

    await worker.processReportRetry(f.task.id, new Date());

    expect(createMergeRequestNote).toHaveBeenCalledOnce();
    expect(updateMergeRequestNote).toHaveBeenCalledOnce();
    expect(updateMergeRequestNote).toHaveBeenCalledWith(expect.objectContaining({
      noteId: "101", body: expect.stringContaining("Synthetic execution failed"),
    }));
    expect(await f.store.getTask(f.task.id)).toMatchObject({ reportStatus: "REPORTED", statusNoteId: "101" });
  });

  it.each(["unchanged", "edited", "deleted", "withdrawn", "withdrawn-retry"])("checks %s evidence and authorization before writing the AX answer", async evidence => {
    const f = await fixture("SESSION_ASK");
    const head = f.task.headSha!;
    const base = "b".repeat(40);
    const start = "c".repeat(40);
    const workspacePath = "/workspace/.ci-agent-runtime/repositories/mr-1";
    await f.store.updateTask(f.task.id, { generation: 1, statusNoteId: "fixture-note", statusNoteState: "CREATED",
      triggerActor: { gitlabUserId: 31, username: "fixture", email: "fixture@example.com" },
      payload: { ...(f.task.payload as Record<string, unknown>), axPublicMrQuestion: {
        gitlabUserId: 31, noteId: 32, reviewTaskId: "fixture-published-review", credentialId: enforceCredentialId("codex"),
      } },
    });
    await f.store.upsertMergeRequestLifecycle({ projectId: 1, mergeRequestIid: 1, generation: 1, status: "OPEN",
      headSha: head, containerId: "", workspacePath });
    const version = { id: 9, merge_request_id: 32, state: "collected",
      head_commit_sha: head, base_commit_sha: base, start_commit_sha: start };
    const getDiff = vi.fn(async () => ({ ...version, diffs: [
      { old_path: "test.ts", new_path: "test.ts", diff: "@@ -1 +1 @@\n-old\n+new" },
    ] }));
    const gitlabClient = {
      createDraftMergeRequest: vi.fn(),
      getMergeRequest: vi.fn(async () => ({ id: 32, iid: 1, project_id: 1, state: "opened", sha: head,
        diff_refs: { head_sha: head, base_sha: base, start_sha: start } })),
      listMergeRequestDiffVersions: vi.fn(async () => [version]),
      getMergeRequestDiffVersion: getDiff,
    };
    const notePut = vi.fn(async (task: Task, _options: Parameters<GitLabReporter["reportSuppressedStatus"]>[1]) => task.statusNoteId);
    if (evidence === "withdrawn-retry") notePut.mockRejectedValueOnce(new GitLabRequestError(503, "fixture note unavailable"));
    const reporter = Object.assign(f.reporter, {
      reportSuppressedStatus: vi.fn<GitLabReporter["reportSuppressedStatus"]>((task, options) =>
        options.status === "RUNNING" ? Promise.resolve(task.statusNoteId) : notePut(task, options)),
    });
    const enqueueReportRetry = vi.fn(async () => {});
    const worker = await createEnforceWorker(f.store, f.config, f.docker as unknown as AgentRunner, reporter as unknown as GitLabReporter,
      { ...f.preparation, gitlabClient, enqueueReportRetry });
    // Keep this fixture focused on the exact diff and the evidence-only runner.
    const workspace = worker as unknown as {
      prepareAxTask(task: Task): Promise<Task>;
      prepareAxAskPublishedReview(): Promise<{ text: string; fingerprint: string } | undefined>;
      axPublicMrQuestionAuthorized(): Promise<boolean>;
    };
    const published = { text: "fixture-published-text", fingerprint: "a".repeat(64) };
    const recheck = evidence === "deleted" ? undefined : evidence === "edited"
      ? { ...published, fingerprint: "b".repeat(64) } : published;
    const loadReview = vi.spyOn(workspace, "prepareAxAskPublishedReview")
      .mockResolvedValueOnce(published).mockResolvedValue(recheck);
    vi.spyOn(workspace, "axPublicMrQuestionAuthorized").mockImplementation(async () =>
      !evidence.startsWith("withdrawn") || loadReview.mock.calls.length < 2);
    vi.spyOn(workspace, "prepareAxTask").mockImplementation(task => {
      const payload = task.payload && typeof task.payload === "object" && !Array.isArray(task.payload) ? task.payload : {};
      return f.store.updateTask(task.id, { workspacePath, payload: { ...payload, runnerSandbox: {
        version: 1, backend: "ax", name: `ci-agent-${createHash("sha256").update(task.id).digest("hex").slice(0, 40)}`,
        atespace: f.ax.atespace, image: f.ax.image,
      } } });
    });
    remote.run.mockImplementationOnce(async (input: Parameters<typeof import("../apps/server/src/runtime/ax/execution/ax-task-agent.ts").runTaskAxNativeAgent>[0]) => {
      expect(input.resumeExecution).toBeUndefined();
      expect(input.options.env).not.toHaveProperty("GITLAB_TOKEN");
      expect(input.privateFiles).toBeUndefined();
      expect(input.evidenceOnly).toBe(true);
      expect(input.options.prompt).toContain(version.head_commit_sha);
      expect(input.options.prompt).toContain("Pinned GitLab diff:");
      expect(input.options.prompt).toContain("fixture-published-text");
      return 0;
    });

    await worker.processTask(f.task.id);
    expect(getDiff).toHaveBeenCalledOnce();
    expect(getDiff).toHaveBeenCalledWith(1, 1, 9, expect.any(AbortSignal));
    expect(gitlabClient.getMergeRequest).toHaveBeenCalledTimes(2);
    expect(remote.run).toHaveBeenCalledOnce();
    expect(loadReview).toHaveBeenCalledTimes(2);
    const finished = await f.store.getTask(f.task.id);
    expect(finished?.status, JSON.stringify(await f.store.getLogs(f.task.id))).toBe("COMPLETED");
    if (evidence === "unchanged") {
      expect(f.reporter.reportSuccess).toHaveBeenCalledOnce();
      expect(finished?.reportStatus).toBe("REPORTED");
    } else {
      expect(f.reporter.reportSuccess).not.toHaveBeenCalled();
      expect(notePut).toHaveBeenCalledWith(expect.objectContaining({ statusNoteId: "fixture-note" }),
        expect.objectContaining({ lines: ["公开问答未发布，原提问、评审内容或访问授权已变更。"] }));
      if (evidence === "withdrawn-retry") {
        expect(finished?.reportStatus).toBe("RETRY_SCHEDULED");
        expect(enqueueReportRetry).toHaveBeenCalledWith(f.task.id, expect.any(Number));
        await worker.processReportRetry(f.task.id, new Date(finished!.nextReportAt!));
        expect(notePut).toHaveBeenCalledTimes(2);
        expect(f.reporter.reportSuccess).not.toHaveBeenCalled();
        expect(loadReview).toHaveBeenCalledTimes(2);
        expect((await f.store.getTask(f.task.id))?.reportStatus).toBe("SUPPRESSED");
      } else {
        expect(notePut).toHaveBeenCalledOnce();
        expect(finished?.reportStatus).toBe("SUPPRESSED");
      }
    }
  });

  it("still rejects a native resume reference before creating any AX sandbox", async () => {
    const f = await fixture("SLASH_FIX", false);
    const reuse = runnerContextReuseEnabled("mr_fix_plan", { source: "task", taskId: "previous-task", sessionId: "previous-native-session" });
    const payload = mergeRunnerContextReusePayload(f.task.payload,
      { ...reuse, nativeResume: { attempted: true, succeeded: true, sessionId: "previous-native-session", fallbackUsed: false } });
    const task = await f.store.updateTask(f.task.id, { payload });
    const boundary = f.worker as unknown as { prepareAxTask(candidate: Task, owner: string): Promise<Task> };
    await expect(boundary.prepareAxTask(task, "owner")).rejects.toThrow("without a Docker container or native resume");
    expect(await f.store.getTask(task.id)).toEqual(task);
    expect(f.ax.client.ensureTask).not.toHaveBeenCalled(); expect(remote.prepare).not.toHaveBeenCalled(); expect(remote.run).not.toHaveBeenCalled();
    expect(remote.controlledRun).not.toHaveBeenCalled();
    for (const method of Object.values(f.docker)) expect(method).not.toHaveBeenCalled();
  });

  it("passes only pinned issue plan text to AX revision with a historical string project ID", async () => {
    const f = await issuePlanTextFixture("revision", "string-project");
    const run = await f.prepare();
    expect(run.contextReuse?.previous?.planMarkdown).toBe(f.markdown);
    expect(run.contextReuse?.previous?.recentLogs).toBeUndefined();
    expect(run.codexResumeSessionId).toBeUndefined();
  });

  it.each(["clear", "no-inherit"] as const)("omits earlier issue text after %s", async edit => {
    const f = await issuePlanTextFixture("revision", edit);
    const readArtifact = vi.spyOn(f.store, "getIssuePlanArtifact");
    const run = await f.prepare();
    expect(run.contextReuse?.previous).toBeUndefined();
    expect(readArtifact).not.toHaveBeenCalled();
    expect(run.codexResumeSessionId).toBeUndefined();
  });

  it("passes a pinned failed issue run as text when there is no saved plan artifact", async () => {
    const f = await issuePlanTextFixture("failed-revision", "string-project");
    const run = await f.prepare();
    expect(run.contextReuse?.previous).toMatchObject({
      taskId: f.previous.id, taskStatus: "FAILED_POLICY",
      recentLogs: [expect.objectContaining({ message: "FAILED_ISSUE_RUN_SENTINEL" })],
    });
    expect(run.codexResumeSessionId).toBeUndefined();
  });

  it.each(["missing task", "another issue"] as const)("refuses a revision referencing %s before allocating a sandbox", async change => {
    const f = await issuePlanTextFixture("failed-revision");
    const getTask = f.store.getTask.bind(f.store);
    vi.spyOn(f.store, "getTask").mockImplementation(async id => {
      const task = await getTask(id);
      if (id !== f.previous.id || !task) return task;
      return change === "missing task" ? undefined : { ...task, issue: { ...task.issue, iid: 10 } };
    });
    const getLogs = vi.spyOn(f.store, "getLogs");
    await expect(f.prepareSandbox()).rejects.toThrow();
    expect(getLogs).not.toHaveBeenCalledWith(f.previous.id);
    expect(f.ax.client.ensureTask).not.toHaveBeenCalled();
  });

  it("checks the issue plan artifact again after workspace preparation", async () => {
    const f = await issuePlanTextFixture("revision");
    remote.prepare.mockImplementation(async input => {
      const workspace = { workspacePath: "/workspace/.ci-agent-runtime/repositories/issue-9", headSha: "a".repeat(40) };
      await input.store.updateTask(input.taskId, workspace);
      return workspace;
    });
    await f.prepareSandbox();
    expect(remote.prepare).toHaveBeenCalledOnce();
    await writeFile(f.sourcePath, "# Other issue plan\n");
    await expect(f.prepare()).rejects.toThrow(/source hash/);
    expect(remote.run).not.toHaveBeenCalled();
  });

  it("carries the prior failed implementation as text and rechecks its approved plan at execution", async () => {
    const f = await issueImplementationRetryTextFixture();
    remote.prepare.mockImplementation(async input => {
      const workspace = { workspacePath: "/workspace/.ci-agent-runtime/repositories/issue-9", headSha: "a".repeat(40) };
      await input.store.updateTask(input.taskId, workspace);
      return workspace;
    });
    await f.prepareSandbox();
    const run = await f.prepare();
    expect(run.contextReuse?.previous).toMatchObject({
      taskId: f.source.id,
      recentLogs: [expect.objectContaining({ message: "FAILED_IMPLEMENTATION_TEXT" })],
    });
    expect(run.contextReuse?.previous?.sessionId).toBeUndefined();
    expect(run.codexResumeSessionId).toBeUndefined();
    await f.store.updateTask(f.source.id, { payload: { approvedPlan: { ...f.pin, artifactId: "different-plan" } } });
    await expect(f.prepare()).rejects.toThrow(/pinned issue plan/);
  });

  it("still prepares retry context when the same task already published its Draft MR", async () => {
    const f = await issueImplementationRetryTextFixture();
    await f.store.completeIssuePlanDraftMergeRequest({
      artifactId: f.artifact.id, draftMergeRequestIid: 91, draftMergeRequestWebUrl: "https://gitlab.example/example/-/merge_requests/91",
    });
    await expect(f.prepare()).resolves.toMatchObject({ contextReuse: { previous: { taskId: f.source.id } } });
  });

  it("rejects the wrong implementation binding before creating a retry sandbox", async () => {
    const f = await issueImplementationRetryTextFixture();
    vi.spyOn(f.store, "getIssuePlanArtifact").mockResolvedValue({ ...f.artifact, approvalStatus: "APPROVED", implementationTaskId: f.source.id });
    await expect(f.prepareSandbox()).rejects.toThrow(/pinned issue plan/);
    expect(f.ax.client.ensureTask).not.toHaveBeenCalled();
    expect(remote.run).not.toHaveBeenCalled();
  });

  async function inheritedFixFixture(previousTarget: { projectId?: number; mergeRequestIid?: number } = {}) {
    const f = await fixture("SLASH_FIX", false);
    const previousTask = await f.store.createTask({ trigger: "SLASH_FIX", command: { kind: "fix" as const, instruction: "First fix", noPlan: true },
      agent: "codex", project: { ...f.task.project, id: previousTarget.projectId ?? f.task.project.id },
      mergeRequest: { ...f.task.mergeRequest!, iid: previousTarget.mergeRequestIid ?? f.task.mergeRequest!.iid }, headSha: "c".repeat(40), payload: {} });
    await f.store.updateTask(previousTask.id, { status: "COMPLETED", completedAt: new Date(0).toISOString() });
    await f.store.addLog(previousTask.id, "stdout", "PREVIOUS_FIX_LOG_LINE");
    const snapshot = await f.store.saveGitLabContextSnapshot({ contextSnapshotId: `context-${previousTask.id}`, taskId: previousTask.id,
      trigger: "SLASH_FIX", selector: "mr-auto-fix", contextFetchedAt: new Date(0).toISOString(), maxItems: 10, maxBytes: 1000,
      includedBytes: 0, truncated: false, omittedItemCount: 0, redaction: { applied: false, rules: [] },
      mergeRequest: { iid: previousTask.mergeRequest!.iid, title: "PREVIOUS_SNAPSHOT_TITLE", state: "opened", headSha: "c".repeat(40) }, discussions: [] });
    // Same shape the /fix enqueue writes: the previous task, its snapshot and an old native session id.
    const reuse = runnerContextReuseEnabled("mr_fix_plan", { source: "task", taskId: previousTask.id, taskTrigger: "SLASH_FIX",
      taskStatus: "COMPLETED", headSha: previousTask.headSha, generation: 1, projectId: previousTask.project.id,
      mergeRequestIid: previousTask.mergeRequest!.iid, contextSnapshotId: snapshot.contextSnapshotId, sessionId: "OLD_NATIVE_SESSION_REFERENCE" });
    // The enqueue also copies the open lifecycle's workspace, which on AX belongs to the previous sandbox.
    await f.store.upsertMergeRequestLifecycle({ projectId: 1, mergeRequestIid: 1, status: "OPEN", generation: 1, headSha: previousTask.headSha,
      containerId: "", workspacePath: "/workspace/.ci-agent-runtime/repositories/mr-1" });
    const task = await f.store.updateTask(f.task.id, { workspacePath: "/workspace/.ci-agent-runtime/repositories/mr-1",
      payload: mergeRunnerContextReusePayload(f.task.payload, reuse) });
    return { ...f, task, previousTask, snapshot };
  }

  it("runs a second /fix with the previous task's persisted context in a new sandbox", async () => {
    const f = await inheritedFixFixture();
    const nativeResume = vi.spyOn(f.worker as any, "tryPrepareNativeResume").mockRejectedValue(new Error("Host native history must not be read"));
    remote.prepare.mockImplementation(async input => {
      await input.store.updateTask(input.taskId, { workspacePath: "/workspace/.ci-agent-runtime/repositories/mr-1", headSha: "b".repeat(40) });
    });
    remote.run.mockImplementation(async input => {
      expect(input.options.prompt).toContain(`Previous task: ${f.previousTask.id}`);
      expect(input.options.prompt).toContain("PREVIOUS_FIX_LOG_LINE");
      expect(input.options.prompt).toContain(f.snapshot.contextSnapshotId);
      expect(input.options.prompt).toContain("the previous native session is not resumed");
      expect(input.options.prompt).not.toContain("OLD_NATIVE_SESSION_REFERENCE");
      expect(input.options.continuation).toBeUndefined();
      return 0;
    });
    remote.operate.mockResolvedValue(undefined);
    await f.worker.processTask(f.task.id);
    expect(await f.store.getTask(f.task.id)).toMatchObject({ status: "COMPLETED", headSha: "b".repeat(40) });
    expect(remote.prepare).toHaveBeenCalledOnce(); expect(remote.run).toHaveBeenCalledOnce(); expect(nativeResume).not.toHaveBeenCalled();
    for (const method of Object.values(f.docker)) expect(method).not.toHaveBeenCalled();
    expect((await f.store.getLogs(f.task.id)).map(log => log.message))
      .toContain(`Inherited context from task ${f.previousTask.id} as text: AX runs this task in a new sandbox; the previous native session is not resumed`);
    const saved = (await f.store.getTask(f.task.id))?.payload as { runnerContextReuse?: Record<string, unknown> };
    expect(saved.runnerContextReuse).not.toHaveProperty("nativeResume");
  });

  it("accepts an inherited MR plan artifact reference on a direct fix", async () => {
    const f = await fixture("SLASH_FIX", false);
    const reuse = runnerContextReuseEnabled("mr_fix_plan", { source: "plan_artifact", artifactId: "previous-artifact", planHash: "previous-plan" });
    await f.store.updateTask(f.task.id, { payload: mergeRunnerContextReusePayload(f.task.payload, reuse) });
    remote.prepare.mockImplementation(async input => {
      await input.store.updateTask(input.taskId, { workspacePath: "/workspace/.ci-agent-runtime/repositories/mr-1", headSha: "b".repeat(40) });
    });
    await f.store.claimProcessTask({ taskId: f.task.id, runOwner: "owner", now: new Date().toISOString(),
      claimUntil: new Date(Date.now() + 60_000).toISOString(), workerPhase: "PREPARING" });
    const boundary = f.worker as unknown as { prepareAxTask(candidate: Task, owner: string): Promise<Task> };
    await expect(boundary.prepareAxTask((await f.store.getTask(f.task.id))!, "owner")).resolves.toMatchObject({ status: "RUNNING" });
    expect(f.ax.client.ensureTask).toHaveBeenCalledOnce();
  });

  it.each([["another merge request", { mergeRequestIid: 99 }], ["another project", { projectId: 99 }]] as const)(
    "rejects an inherited task from %s before creating any AX sandbox", async (_name, target) => {
      const f = await inheritedFixFixture(target);
      const boundary = f.worker as unknown as { prepareAxTask(candidate: Task, owner: string): Promise<Task> };
      await expect(boundary.prepareAxTask(f.task, "owner")).rejects.toThrow("does not belong to this merge request");
      expect(f.ax.client.ensureTask).not.toHaveBeenCalled(); expect(remote.prepare).not.toHaveBeenCalled(); expect(remote.run).not.toHaveBeenCalled();
    },
  );

  it("rejects an inherited snapshot recorded for a different task", async () => {
    const f = await inheritedFixFixture();
    const other = await f.store.createTask({ trigger: "SLASH_REVIEW", agent: "codex", project: f.task.project, mergeRequest: f.task.mergeRequest, payload: {} });
    vi.spyOn(f.store, "getGitLabContextSnapshot").mockResolvedValue({ ...f.snapshot, taskId: other.id });
    const boundary = f.worker as unknown as { prepareAxTask(candidate: Task, owner: string): Promise<Task> };
    await expect(boundary.prepareAxTask(f.task, "owner")).rejects.toThrow("does not belong to this merge request");
    expect(f.ax.client.ensureTask).not.toHaveBeenCalled();
  });

  it.each(["SLASH_REVIEW", "SLASH_FIX"] as const)("pins GitLab HEAD for an initially unpinned %s before remote workspace preparation", async (trigger) => {
    const f = await fixture(trigger, false);
    remote.prepare.mockImplementation(async input => {
      expect(input.expectedHeadSha).toBe("b".repeat(40));
      expect(await input.store.getTask(input.taskId)).toMatchObject({ headSha: "b".repeat(40) });
      await input.store.updateTask(input.taskId, { workspacePath: "/workspace/.ci-agent-runtime/repositories/mr-1", headSha: "b".repeat(40) });
    });
    remote.run.mockImplementation(async input => {
      expect(await input.store.getTask(input.taskId)).toMatchObject({ headSha: "b".repeat(40) });
      expect(await input.store.getMergeRequestLifecycle(1, 1)).toMatchObject({
        status: "OPEN", generation: 1, headSha: "b".repeat(40), containerId: "",
        workspacePath: "/workspace/.ci-agent-runtime/repositories/mr-1",
      });
      return 0;
    });
    remote.operate.mockResolvedValue(undefined);
    await f.worker.processTask(f.task.id);
    expect(await f.store.getTask(f.task.id)).toMatchObject({ status: "COMPLETED", headSha: "b".repeat(40) });
    expect(remote.prepare).toHaveBeenCalledOnce();
    expect(remote.run).toHaveBeenCalledOnce();
    for (const method of Object.values(f.docker)) expect(method).not.toHaveBeenCalled();
  });

  it("refuses an unpinned slash agent if remote preparation did not persist its HEAD", async () => {
    const f = await fixture("SLASH_REVIEW", false);
    remote.prepare.mockImplementation(async input => {
      await input.store.updateTask(input.taskId, { workspacePath: "/workspace/.ci-agent-runtime/repositories/mr-1", headSha: undefined });
    });
    await f.worker.processTask(f.task.id);
    expect(await f.store.getTask(f.task.id)).toMatchObject({ status: "RUNNING" });
    expect((await f.store.getLogs(f.task.id)).map(log => log.message).join("\n")).toContain("AX prepared MR workspace has no pinned HEAD");
    expect(remote.run).not.toHaveBeenCalled();
    for (const method of Object.values(f.docker)) expect(method).not.toHaveBeenCalled();
  });

  it("fails before sandbox creation when GitLab cannot provide a valid MR HEAD", async () => {
    const f = await fixture("SLASH_REVIEW", false, "");
    await f.worker.processTask(f.task.id);
    expect(await f.store.getTask(f.task.id)).toMatchObject({ status: "FAILED" });
    expect(f.ax.client.ensureTask).not.toHaveBeenCalled();
    expect(remote.prepare).not.toHaveBeenCalled();
    expect(remote.run).not.toHaveBeenCalled();
  });

  it("still requires the enqueue-time SHA for an automatic MR review", async () => {
    const f = await fixture();
    const task = await f.store.createTask({ trigger: "MR_ASSIGNED_REVIEW", agent: "codex", project: f.task.project,
      mergeRequest: f.task.mergeRequest, payload: {} });
    await f.worker.processTask(task.id);
    expect(await f.store.getTask(task.id)).toMatchObject({ status: "FAILED" });
    expect(f.ax.client.ensureTask).not.toHaveBeenCalled();
    expect(remote.prepare).not.toHaveBeenCalled();
    expect(remote.run).not.toHaveBeenCalled();
  });

  it("prepares a remote MR, executes with its private paths and reports through the normal flow without Docker calls", async () => {
    const f = await fixture();
    f.ax.resources = { requests: { cpu: "2", memory: "4Gi" }, limits: { cpu: "4", memory: "8Gi" } };
    const incarnation = { id: "task-fixture-create", created: { seconds: "1796688000", nanos: 123 } };
    let created: AxTask;
    vi.mocked(f.ax.client.ensureTask).mockImplementationOnce(async (launch, options) => {
      created = { ...launch, metadata: { ...launch.metadata, creationTimestamp: incarnation.created },
        status: { id: incarnation.id, phase: "Suspended" } };
      options?.onCreated?.(created);
      return created;
    });
    vi.mocked(f.ax.client.resumeTask).mockImplementationOnce(async () => {
      expect((await f.store.getTask(f.task.id))?.payload).toMatchObject({ runnerSandbox: { incarnation } });
      return { ...created, status: { id: incarnation.id, phase: "Running" } };
    });
    vi.mocked(f.ax.client.waitForReady).mockImplementationOnce(async () => ({ ...created, status: { id: incarnation.id, phase: "Running" } }));
    const workspacePath = "/workspace/.ci-agent-runtime/repositories/mr-1";
    remote.prepare.mockImplementation(async (input) => {
      expect(input.expectedHeadSha).toBe("a".repeat(40));
      await input.store.updateTask(input.taskId, { workspacePath, headSha: input.expectedHeadSha });
      return { workspacePath, headSha: input.expectedHeadSha };
    });
    remote.run.mockImplementation(async (input) => {
      expect(input.options.workspaceContainerPath).toBe(workspacePath);
      expect(input.options.volumeMounts).toEqual([]);
      expect(input.runOwner).toBe((await f.store.getTask(f.task.id))?.runOwner);
      expect(input.options.prompt).toContain("review");
      await f.store.addLog(f.task.id, "stdout", "review finished");
      return 0;
    });
    await f.worker.processTask(f.task.id);
    expect((await f.store.getTask(f.task.id))?.status).toBe("COMPLETED");
    expect(f.ax.client.ensureTask).toHaveBeenCalledWith(expect.objectContaining({ spec: expect.objectContaining({ resources: f.ax.resources }) }),
      { onCreated: expect.any(Function) });
    expect((await f.store.getTask(f.task.id))?.payload).toMatchObject({ runnerSandbox: { incarnation, resources: f.ax.resources } });
    expect(remote.prepare).toHaveBeenCalledOnce();
    expect(remote.run).toHaveBeenCalledOnce();
    // phase2 2.8 N4: a native credential route never takes the provider path.
    expect(remote.providerRun).not.toHaveBeenCalled();
    expect(f.reporter.reportSuccess).toHaveBeenCalledOnce();
    for (const method of Object.values(f.docker)) expect(method).not.toHaveBeenCalled();
  });

  it.each(["checkpoint", "ledger", "completed", "legacy-apikey"] as const)("preserves original attribution when recovering AX native work (%s)", async (mode) => {
    const f = await fixture();
    vi.useFakeTimers();
    // Under enforce the original attempt stamped its credential; recovery re-derives the injection from it.
    const legacyKey = mode === "legacy-apikey";
    const credentialId = legacyKey ? "sealed-native-apikey" : enforceCredentialId("codex");
    if (legacyKey) await f.store.createCredential({
      id: credentialId, agent: "codex", method: "apikey", label: "Original key", ownerGitlabUserId: 79, ownerUsername: "original-owner",
    });
    const original = { actual: "default", nativeMethod: legacyKey ? "apiKey" : "oauth", model: "original-model", ownerUsername: "original-owner",
      credentialId };
    remote.prepare.mockImplementation(async (input) => {
      await input.store.updateTask(input.taskId, { workspacePath: "/workspace/.ci-agent-runtime/repositories/mr-1" });
      let revision = -1;
      for (const phase of ["prepared", "starting", "running", "exited"] as const) {
        await input.store.checkpointRunnerExecution({ taskId: input.taskId, runOwner: input.runOwner, expectedRevision: revision,
          checkpoint: { backend: "ax", revision: ++revision, phase, offsets: { stdout: 0, stderr: 0 },
            execution: { task: input.taskRef, executionId: "workspace-prepare",
              requestHash: "a".repeat(64), requestPath: "/workspace/request.json", directory: "/workspace/execution" },
            ...(phase === "running" || phase === "exited" ? { processId: "prepare-pid" } : {}), ...(phase === "exited" ? { exitCode: 0 } : {}) } });
      }
    });
    remote.run.mockImplementationOnce(async (input) => {
      await input.store.updateTask(input.taskId, { payload: { ...(await input.store.getTask(input.taskId)).payload,
        providerResolved: original, ...(mode === "completed" ? { axNativeResult: { receipt: true } } : {}) } });
      if (mode === "checkpoint" || legacyKey) {
        await input.store.checkpointRunnerExecution({ taskId: input.taskId, runOwner: input.runOwner, expectedRevision: 3,
          checkpoint: { backend: "ax", revision: 4, phase: "prepared", offsets: { stdout: 0, stderr: 0 },
            execution: { task: input.taskRef, executionId: "agent-old",
              requestHash: "a".repeat(64), requestPath: "/workspace/request.json", directory: "/workspace/execution" } } });
      }
      throw new AxAgentExecutionPendingError(new Error("reply lost"));
    });
    await f.worker.processTask(f.task.id);
    expect((await f.store.getTask(f.task.id))?.status).toBe("RUNNING");
    const attribution = vi.fn(async () => { throw new Error("current binding must not be resolved"); });
    const ledger = vi.fn(async () => mode === "ledger" ? { key: "sealed" } : null);
    f.ax.db = { axCredentialReservation: { findFirst: ledger }, $queryRaw: databaseNow } as never;
    const preferences = vi.spyOn(f.store, "listRunPreferences").mockRejectedValue(new Error("current preferences must not be resolved"));
    remote.run.mockImplementationOnce(async (input) => {
      expect((await input.store.getTask(input.taskId)).payload.providerResolved).toEqual(original);
      if (legacyKey) {
        expect(input.injection).toMatchObject({ credentialId, method: "apikey", hostDir: expect.any(String) });
        expect(input.options.env.OPENAI_API_KEY).toBeUndefined();
      }
      if (mode === "checkpoint" || legacyKey) {
        let state = (await input.store.getTask(input.taskId)).runnerExecution;
        for (const phase of ["starting", "running", "exited"] as const) {
          state = { ...state, revision: state.revision + 1, phase,
            ...(phase !== "starting" ? { processId: "native-pid" } : {}), ...(phase === "exited" ? { exitCode: 0 } : {}) };
          await input.store.checkpointRunnerExecution({ taskId: input.taskId, runOwner: input.runOwner, expectedRevision: state.revision - 1, checkpoint: state });
        }
      }
      return 0;
    });
    const replacement = await createEnforceWorker(f.store, loadConfig({ GITLAB_URL: "https://gitlab.example", GITLAB_FE_PR_TOKEN: "fixture-token", CODEX_HOME: path.join(root, "auth") }),
      f.docker as unknown as AgentRunner, f.reporter as unknown as GitLabReporter,
      { ax: f.ax, resolveCredentialAttribution: attribution });
    await vi.advanceTimersByTimeAsync(30_001);
    await replacement.processTask(f.task.id);
    expect((await f.store.getTask(f.task.id))?.payload).toMatchObject({ providerResolved: original });
    expect((await f.store.getTask(f.task.id))?.status, JSON.stringify(await f.store.getLogs(f.task.id))).toBe("COMPLETED");
    expect(attribution).not.toHaveBeenCalled();
    expect(preferences).not.toHaveBeenCalled();
    expect(remote.run).toHaveBeenCalledTimes(2);
    expect(remote.providerRun).not.toHaveBeenCalled();
  });

  it("recovers a sealed Copilot credential attempt on the provider path, keeping its route and issuing no new token (2.8 N4)", async () => {
    const f = await fixture();
    vi.useFakeTimers();
    // The attempt the first worker sealed: a credential row's Copilot route (the stamp N4 dispatches on).
    await f.store.createCredential({ id: "sealed-copilot", method: "copilot", label: "Copilot fixture", ownerGitlabUserId: 79,
      ownerUsername: "original-owner", encryptedMaterial: Buffer.from("synthetic-copilot-material") } as never);
    const original = { actual: "copilot", requested: "copilot", ownerUsername: "original-owner", credentialId: "sealed-copilot" };
    remote.prepare.mockImplementation(async (input) => {
      await input.store.updateTask(input.taskId, { workspacePath: "/workspace/.ci-agent-runtime/repositories/mr-1" });
      let revision = -1;
      for (const phase of ["prepared", "starting", "running", "exited"] as const) {
        await input.store.checkpointRunnerExecution({ taskId: input.taskId, runOwner: input.runOwner, expectedRevision: revision,
          checkpoint: { backend: "ax", revision: ++revision, phase, offsets: { stdout: 0, stderr: 0 },
            execution: { task: input.taskRef, executionId: "workspace-prepare",
              requestHash: "a".repeat(64), requestPath: "/workspace/request.json", directory: "/workspace/execution" },
            ...(phase === "running" || phase === "exited" ? { processId: "prepare-pid" } : {}), ...(phase === "exited" ? { exitCode: 0 } : {}) } });
      }
    });
    // The first worker's attempt: it leaves the Copilot stamp and a prepared agent execution, then loses the reply.
    remote.run.mockImplementationOnce(async (input) => {
      await input.store.updateTask(input.taskId, { payload: { ...(await input.store.getTask(input.taskId)).payload, providerResolved: original } });
      await input.store.checkpointRunnerExecution({ taskId: input.taskId, runOwner: input.runOwner, expectedRevision: 3,
        checkpoint: { backend: "ax", revision: 4, phase: "prepared", offsets: { stdout: 0, stderr: 0 },
          execution: { task: input.taskRef, executionId: "agent-old",
            requestHash: "a".repeat(64), requestPath: "/workspace/request.json", directory: "/workspace/execution" } } });
      throw new AxAgentExecutionPendingError(new Error("reply lost"));
    });
    await f.worker.processTask(f.task.id);
    expect((await f.store.getTask(f.task.id))?.status).toBe("RUNNING");

    f.ax.db = { axCredentialReservation: { findFirst: vi.fn(async () => null) }, $queryRaw: databaseNow } as never;
    const replacementConfig = loadConfig({ GITLAB_URL: "https://gitlab.example", GITLAB_FE_PR_TOKEN: "fixture-token", CODEX_HOME: path.join(root, "auth") });
    const tokens = createProxyTaskTokenService(f.store);
    // The token the first worker's launch carried (sealed into its request); still live when recovery starts.
    const sealedToken = await tokens.issue({ taskId: f.task.id, credentialId: "sealed-copilot" });
    const issue = vi.spyOn(tokens, "issue"), revoke = vi.spyOn(tokens, "revoke");
    remote.providerRun.mockImplementationOnce(async (input) => {
      expect(await tokens.resolve(sealedToken.token)).toEqual({ taskId: f.task.id, credentialId: "sealed-copilot" });
      // Recovered on its sealed route, not restamped; no upstream key to withhold (Copilot), as recovery has no launch.
      expect((await input.store.getTask(input.taskId)).payload.providerResolved).toEqual(original);
      expect(input.withheldSecrets).toEqual([]);
      let state = (await input.store.getTask(input.taskId)).runnerExecution;
      for (const phase of ["starting", "running", "exited"] as const) {
        state = { ...state, revision: state.revision + 1, phase,
          ...(phase !== "starting" ? { processId: "provider-pid" } : {}), ...(phase === "exited" ? { exitCode: 0 } : {}) };
        await input.store.checkpointRunnerExecution({ taskId: input.taskId, runOwner: input.runOwner, expectedRevision: state.revision - 1, checkpoint: state });
      }
      return 0;
    });
    const replacement = await createEnforceWorker(f.store, replacementConfig, f.docker as unknown as AgentRunner, f.reporter as unknown as GitLabReporter,
      { ax: f.ax, resolveCredentialAttribution: vi.fn(async () => { throw new Error("current binding must not be resolved"); }),
        credentialDelivery: createCopilotCredentialDelivery({ tokens, config: replacementConfig }) });
    await vi.advanceTimersByTimeAsync(30_001);
    await replacement.processTask(f.task.id);

    const after = (await f.store.getTask(f.task.id))!;
    expect(after.status, JSON.stringify(await f.store.getLogs(f.task.id))).toBe("COMPLETED");
    expect(after.payload).toMatchObject({ providerResolved: original });
    expect((await f.store.getLogs(f.task.id)).map((log) => log.message)).not.toContain("AX recovery requires its original native provider attribution");
    expect(remote.providerRun).toHaveBeenCalledOnce();
    expect(remote.run).toHaveBeenCalledOnce(); // only the first worker's native attempt
    // Issuing would rotate (revoke) the token the sealed execution is using.
    expect(issue).not.toHaveBeenCalled();
    // Done: the recovering run revokes the Task's tokens, the sealed one among them, rather than leaving it to its TTL.
    expect(revoke).toHaveBeenCalledWith({ taskId: f.task.id });
    expect(await tokens.resolve(sealedToken.token)).toBeUndefined();
  });

  it("runs pinned MR fixes and checks commit attribution before releasing the writer or reporting", async () => {
    const f = await fixture("SLASH_FIX");
    remote.prepare.mockImplementation(async (input) => {
      await input.store.updateTask(input.taskId, { workspacePath: "/workspace/.ci-agent-runtime/repositories/mr-1" });
    });
    remote.run.mockResolvedValueOnce(0);
    remote.operate.mockImplementationOnce(async (context, operation) => {
      expect(context.config.gitlabToken).toBe("");
      expect(operation).toMatchObject({ kind: "attribution", range: `${f.task.headSha}..HEAD` });
      expect(remote.finish).not.toHaveBeenCalled();
      expect(f.reporter.reportSuccess).not.toHaveBeenCalled();
    });
    await f.worker.processTask(f.task.id);
    expect((await f.store.getTask(f.task.id))?.status).toBe("COMPLETED");
    expect(remote.prepare).toHaveBeenCalledOnce();
    expect(remote.run).toHaveBeenCalledOnce();
    expect(remote.operate).toHaveBeenCalledOnce();
    expect(remote.finish).toHaveBeenCalledOnce();
    for (const method of Object.values(f.docker)) expect(method).not.toHaveBeenCalled();
  });

  it("refuses to move an already running unbound task to AX", async () => {
    const f = await fixture();
    await f.store.updateTask(f.task.id, { status: "RUNNING", workspacePath: "/tmp/docker-workspace" });
    await f.worker.processTask(f.task.id);
    expect(await f.store.getTask(f.task.id)).toMatchObject({ status: "RUNNING", workspacePath: "/tmp/docker-workspace" });
    expect(f.ax.client.ensureTask).not.toHaveBeenCalled();
    expect(remote.prepare).not.toHaveBeenCalled();
    expect(remote.run).not.toHaveBeenCalled();
    expect(f.reporter.reportFailure).not.toHaveBeenCalled();
  });

  it.each(["same-process owner transfer", "replacement-stage owner transfer", "same-owner lease expiry", "nonterminal PENDING"] as const)(
    "detaches without stopping an observed AX process after %s", async (transition) => {
    const f = await fixture();
    const checkpoint: NonNullable<typeof f.task.runnerExecution> = { backend: "ax", revision: 2, phase: "running", processId: "old-process", offsets: { stdout: 0, stderr: 0 },
      execution: { task: { name: "task-1", atespace: "ci-agent" }, executionId: "old-stage", requestHash: "a".repeat(64),
        requestPath: "/workspace/input/request.json", directory: "/workspace/execution" } };
    const record = { ...f.task, status: "RUNNING" as const, runOwner: "old-owner", runClaimUntil: new Date(Date.now() + 60_000).toISOString(), runnerExecution: checkpoint };
    const read = vi.spyOn(f.store, "getTask").mockResolvedValue(record);
    vi.useFakeTimers();
    const controller = new AbortController();
    const watcher = f.worker as unknown as { startRunnerCancellationWatcher(taskId: string, owner: string, controller: AbortController, onCancel: () => void): () => void };
    const onDetach = vi.fn();
    const stop = watcher.startRunnerCancellationWatcher(f.task.id, "old-owner", controller, onDetach);
    try {
      // Flush the initial owned/live sample before changing ownership or expiry.
      await vi.advanceTimersByTimeAsync(1);
      expect(read).toHaveBeenCalledOnce();
      expect(controller.signal.aborted).toBe(false);
      expect(onDetach).not.toHaveBeenCalled();
      expect(f.stopProcess).not.toHaveBeenCalled();
      if (transition === "replacement-stage owner transfer") {
        read.mockResolvedValue({ ...record, runOwner: "replacement-owner", runnerExecution: { ...checkpoint, revision: 5, processId: "replacement-process",
          execution: { ...checkpoint.execution, executionId: "replacement-stage", requestHash: "b".repeat(64) } } });
      } else if (transition === "same-process owner transfer") {
        read.mockResolvedValue({ ...record, runOwner: "replacement-owner" });
      } else if (transition === "same-owner lease expiry") {
        read.mockResolvedValue({ ...record, runClaimUntil: new Date(Date.now() - 1).toISOString() });
      } else {
        read.mockResolvedValue({ ...record, status: "PENDING", runOwner: undefined });
      }
      await vi.advanceTimersByTimeAsync(1000);
      expect(read).toHaveBeenCalledTimes(2);
      expect(controller.signal.aborted).toBe(true);
      expect(onDetach).toHaveBeenCalledOnce();
      expect(f.stopProcess).not.toHaveBeenCalled();
    } finally { stop(); }
  });

  it("keeps a lost sandbox-create reply recoverable and blocks Docker even before an execution checkpoint exists", async () => {
    const f = await fixture();
    vi.spyOn(f.ax.client, "ensureTask").mockRejectedValueOnce(new Error("create reply lost"));
    await f.worker.processTask(f.task.id);
    expect(await f.store.getTask(f.task.id)).toMatchObject({ status: "RUNNING", payload: { runnerSandbox: { backend: "ax", image: f.ax.image } } });
    expect((await f.store.getTask(f.task.id))?.runnerExecution).toBeUndefined();
    expect(remote.prepare).not.toHaveBeenCalled();
    expect(remote.run).not.toHaveBeenCalled();
    expect(f.reporter.reportFailure).not.toHaveBeenCalled();
    const dockerWorker = await createEnforceWorker(f.store, loadConfig({}), f.docker as unknown as AgentRunner);
    await dockerWorker.processTask(f.task.id);
    expect((await f.store.getLogs(f.task.id)).some((log) => log.message.includes("refusing Docker fallback"))).toBe(true);
    for (const method of Object.values(f.docker)) expect(method).not.toHaveBeenCalled();
  });

  it.each(["available", "available-at-deadline", "expired"] as const)("keeps confirmed admission waits out of recovery across worker replacement (%s)", async outcome => {
    const f = await fixture();
    vi.useFakeTimers();
    f.ax.timeoutMs = 30 * 60_000;
    const enqueue = vi.fn(async () => {});
    f.preparation.enqueueTask = enqueue;
    let available = false;
    const resume = vi.mocked(f.ax.client.resumeTask).getMockImplementation()!;
    vi.mocked(f.ax.client.resumeTask).mockImplementation(async (ref, options) => {
      if (available) return resume(ref, options);
      const sandbox = (await f.ax.client.getTask(ref))!;
      const detail = `resuming actor ${ref.atespace}/${ref.name}: rpc error: code = ResourceExhausted desc = no free workers available`;
      sandbox.status = { phase: "Failed", conditions: [{ type: "Ready", status: "False", reason: "ActorResumeFailed", message: detail }] };
      const details = `resuming task on substrate: resuming actor: ${detail}`;
      throw Object.assign(new Error(`13 INTERNAL: ${details}`), { code: 13, details });
    });
    remote.prepare.mockImplementation(async input => {
      await input.store.updateTask(input.taskId, { workspacePath: "/workspace/.ci-agent-runtime/repositories/mr-1" });
    });
    remote.run.mockResolvedValue(0);
    const deadlineMs = Date.now() + f.ax.timeoutMs;
    let worker = f.worker;
    for (let attempt = 1; attempt <= 20; attempt++) {
      await worker.processTask(f.task.id);
      const task = (await f.store.getTask(f.task.id))!;
      expect(task).toMatchObject({ status: "RUNNING", payload: { axWorkerCapacityWait: { deadlineMs, attempts: attempt } } });
      expect(task.payload).not.toHaveProperty("axRecoveryRetention");
      expect(task.runnerExecution).toBeUndefined();
      expect(task.runOwner).toBeUndefined();
      expect(Date.parse(task.processAfter!)).toBeGreaterThan(Date.now());
      expect(Date.parse(task.processAfter!)).toBeLessThanOrEqual(deadlineMs);
      expect(enqueue).toHaveBeenCalledTimes(attempt);
      if (attempt === 1) {
        worker = await createEnforceWorker(f.store, f.config, f.docker as unknown as AgentRunner, f.reporter as unknown as GitLabReporter, f.preparation);
        await worker.processTask(f.task.id);
        expect(f.ax.client.resumeTask).toHaveBeenCalledOnce();
      }
      vi.setSystemTime(Date.parse(task.processAfter!));
    }
    expect(remote.prepare).not.toHaveBeenCalled();
    expect(remote.run).not.toHaveBeenCalled();
    if (outcome !== "available") {
      vi.setSystemTime(deadlineMs - 1_000);
      await worker.processTask(f.task.id);
      expect(f.ax.client.resumeTask).toHaveBeenCalledTimes(21);
      const waiting = (await f.store.getTask(f.task.id))!;
      expect(Date.parse(waiting.processAfter!)).toBe(deadlineMs);
      available = outcome === "available-at-deadline";
      vi.setSystemTime(deadlineMs);
      await worker.processTask(f.task.id);
      expect(f.ax.client.resumeTask).toHaveBeenCalledTimes(22);
      expect(f.ax.client.resumeTask).toHaveBeenLastCalledWith(expect.any(Object), expect.objectContaining({ timeoutMs: 15_000 }));
      if (outcome === "expired") {
        expect((await f.store.getTask(f.task.id))?.errorMessage).toContain("等待 AX worker 超时，任务未启动");
        expect((await f.store.getTask(f.task.id))?.status).toBe("FAILED");
        expect(remote.run).not.toHaveBeenCalled();
        return;
      }
    } else {
      available = true;
      await worker.processTask(f.task.id);
    }
    expect((await f.store.getTask(f.task.id))?.status).toBe("COMPLETED");
    expect(remote.prepare).toHaveBeenCalledOnce();
    expect(remote.run).toHaveBeenCalledOnce();
  });

  it("releases the AX claim and retries when persisting a confirmed capacity wait fails", async () => {
    const f = await fixture();
    vi.useFakeTimers();
    f.ax.timeoutMs = 30 * 60_000;
    const enqueue = vi.fn(async () => {});
    f.preparation.enqueueTask = enqueue;
    vi.spyOn(f.store, "setTaskPayloadKeyIfStatus").mockRejectedValueOnce(new Error("fixture write failed"));
    vi.mocked(f.ax.client.resumeTask).mockImplementation(async ref => {
      const sandbox = (await f.ax.client.getTask(ref))!;
      const detail = `resuming actor ${ref.atespace}/${ref.name}: rpc error: code = ResourceExhausted desc = no free workers available`;
      sandbox.status = { phase: "Failed", conditions: [{ type: "Ready", status: "False", reason: "ActorResumeFailed", message: detail }] };
      throw Object.assign(new Error("fixture capacity rejection"), { code: 13, details: `resuming task on substrate: resuming actor: ${detail}` });
    });
    await f.worker.processTask(f.task.id);
    const waiting = (await f.store.getTask(f.task.id))!;
    expect(waiting.status).toBe("RUNNING");
    expect(waiting.runOwner).toBeUndefined();
    expect(waiting.payload).not.toHaveProperty("axWorkerCapacityWait");
    expect(waiting.payload).not.toHaveProperty("axRecoveryRetention");
    expect(waiting.runnerExecution).toBeUndefined();
    expect(enqueue).toHaveBeenCalledWith(f.task.id, { delayMs: 15_000 });
    vi.setSystemTime(Date.parse(waiting.processAfter!));
    await f.worker.processTask(f.task.id);
    expect((await f.store.getTask(f.task.id))?.payload).toHaveProperty("axWorkerCapacityWait.attempts", 1);
  });

  it("prevents immediate reconciliation from bypassing an AX recovery delay", async () => {
    const f = await fixture();
    vi.useFakeTimers();
    vi.spyOn(f.ax.client, "ensureTask").mockRejectedValue(new Error("no free workers available"));
    await f.worker.processTask(f.task.id);
    const retained = await f.store.getTask(f.task.id);
    expect(retained).toMatchObject({ status: "RUNNING" });
    expect(Date.parse(retained!.processAfter!)).toBeGreaterThan(Date.now());
    await f.worker.processTask(f.task.id);
    expect(f.ax.client.ensureTask).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(30_000);
    await f.worker.processTask(f.task.id);
    expect(f.ax.client.ensureTask).toHaveBeenCalledTimes(2);
    expect(remote.prepare).not.toHaveBeenCalled();
    expect(remote.run).not.toHaveBeenCalled();
    expect(f.reporter.reportFailure).not.toHaveBeenCalled();
  });

  it("persists a 30-second unconfirmed execution delay across Worker replacement", async () => {
    const f = await fixture();
    vi.useFakeTimers();
    const enqueue = vi.fn(async () => {});
    f.preparation.enqueueTask = enqueue;
    const claim = vi.spyOn(f.store, "claimProcessTask");
    remote.prepare.mockImplementation(async input => {
      await input.store.updateTask(input.taskId, { workspacePath: "/workspace/.ci-agent-runtime/repositories/mr-1" });
    });
    remote.run.mockImplementationOnce(async input => {
      for (const [revision, phase] of (["prepared", "starting", "unconfirmed"] as const).entries()) {
        await f.store.checkpointRunnerExecution({ taskId: input.taskId, runOwner: input.runOwner, expectedRevision: revision - 1,
          checkpoint: { backend: "ax", revision, phase, offsets: { stdout: 0, stderr: 0 },
            execution: { task: input.taskRef, executionId: "agent-unconfirmed", requestHash: "a".repeat(64),
              requestPath: "/workspace/request.json", directory: "/workspace/execution" } } });
      }
      throw new AxAgentExecutionPendingError(new Error("AX start is unconfirmed; inspect durable state before a new attempt"));
    });
    await f.worker.processTask(f.task.id);
    const retained = (await f.store.getTask(f.task.id))!;
    expect(retained).toMatchObject({ status: "RUNNING", runnerExecution: { phase: "unconfirmed" } });
    expect(retained.runOwner).toBeUndefined();
    expect(retained.runClaimUntil).toBeUndefined();
    expect(retained.runnerExecution!.processId).toBeUndefined();
    expect(Date.parse(retained.processAfter!)).toBe(Date.now() + 30_000);
    expect(enqueue).toHaveBeenCalledOnce();
    expect(enqueue).toHaveBeenCalledWith(f.task.id, { delayMs: 30_000 });
    const replacement = await createEnforceWorker(f.store, f.config, f.docker as unknown as AgentRunner, f.reporter as unknown as GitLabReporter, f.preparation);
    remote.run.mockImplementationOnce(async input => {
      expect(input.runOwner).not.toBe(claim.mock.calls[0]![0].runOwner);
      expect((await input.store.getTask(input.taskId))?.runnerExecution).toEqual(retained.runnerExecution);
      throw new AxAgentExecutionPendingError(new Error("original durable result is still missing"));
    });
    for (const advance of [1_000, 28_999]) {
      await vi.advanceTimersByTimeAsync(advance);
      await replacement.processTask(f.task.id);
      expect(await claim.mock.results.at(-1)!.value).toBeUndefined();
      expect(await f.store.getTask(f.task.id)).toEqual(retained);
      expect(remote.run).toHaveBeenCalledOnce();
      expect(enqueue).toHaveBeenCalledOnce();
    }
    await vi.advanceTimersByTimeAsync(1);
    await replacement.processTask(f.task.id);
    const retried = (await f.store.getTask(f.task.id))!;
    expect(remote.run).toHaveBeenCalledTimes(2);
    expect(remote.prepare).toHaveBeenCalledOnce();
    expect(retried.runnerExecution).toEqual(retained.runnerExecution);
    expect(retried.runOwner).toBeUndefined();
    expect(Date.parse(retried.processAfter!)).toBe(Date.now() + 30_000);
    expect(enqueue).toHaveBeenLastCalledWith(f.task.id, { delayMs: 30_000 });
    expect(f.stopProcess).not.toHaveBeenCalled();
    expect(f.reporter.reportSuccess).not.toHaveBeenCalled();
    expect(f.reporter.reportFailure).not.toHaveBeenCalled();
    expect((await f.store.listTasks()).map(task => task.id)).toEqual([f.task.id]);
    for (const method of Object.values(f.docker)) expect(method).not.toHaveBeenCalled();
  });

  it("redacts workspace-only GitLab auth before preparation failures reach stored text", async () => {
    const f = await fixture();
    const secret = "workspace-private-token-1234567890";
    f.ax.workspaceConfig.gitlabToken = secret;
    remote.prepare.mockRejectedValueOnce(new Error(`clone refused ${secret}`));
    await f.worker.processTask(f.task.id);
    const stored = JSON.stringify({ task: await f.store.getTask(f.task.id), logs: await f.store.getLogs(f.task.id) });
    expect(stored).not.toContain(secret);
    expect(stored).toContain("[REDACTED]");
  });

  it("retains a bound native request when its first Task checkpoint fails after workspace exit", async () => {
    const f = await fixture();
    remote.prepare.mockImplementation(async (input) => {
      await input.store.updateTask(input.taskId, { workspacePath: "/workspace/.ci-agent-runtime/repositories/mr-1" });
      let revision = -1;
      for (const phase of ["prepared", "starting", "running", "exited"] as const) {
        await f.store.checkpointRunnerExecution({ taskId: f.task.id, runOwner: input.runOwner, expectedRevision: revision,
          checkpoint: { backend: "ax", revision: ++revision, phase, offsets: { stdout: 0, stderr: 0 },
            execution: { task: { name: "task-1", atespace: f.ax.atespace }, executionId: "workspace-1", requestHash: "a".repeat(64), requestPath: "/workspace/request.json", directory: "/workspace/execution" },
            ...(phase === "running" || phase === "exited" ? { processId: "workspace-process" } : {}), ...(phase === "exited" ? { exitCode: 0 } : {}) } });
      }
    });
    remote.run.mockRejectedValueOnce(new AxAgentExecutionPendingError(new Error("checkpoint write lost")));
    await f.worker.processTask(f.task.id);
    expect(await f.store.getTask(f.task.id)).toMatchObject({ status: "RUNNING", runnerExecution: { phase: "exited", execution: { executionId: "workspace-1" } } });
    expect(f.reporter.reportFailure).not.toHaveBeenCalled();
    expect((await f.store.getTask(f.task.id))?.runClaimUntil).toBeUndefined();
  });

  it("keeps an uncertain execution recoverable without finalizing or publishing failure", async () => {
    const f = await fixture();
    remote.prepare.mockImplementation(async (input) => {
      await input.store.updateTask(input.taskId, { workspacePath: "/workspace/.ci-agent-runtime/repositories/mr-1" });
    });
    remote.run.mockImplementation(async (input) => {
      let revision = -1;
      for (const phase of ["prepared", "starting", "unconfirmed"] as const) {
        await f.store.checkpointRunnerExecution({ taskId: f.task.id, runOwner: input.runOwner, expectedRevision: revision,
          checkpoint: { backend: "ax", revision: ++revision, phase, offsets: { stdout: 0, stderr: 0 },
            execution: { task: { name: "task-1", atespace: f.ax.atespace }, executionId: "agent-1", requestHash: "a".repeat(64), requestPath: "/workspace/request.json", directory: "/workspace/execution" } } });
      }
      throw new Error("start reply lost");
    });
    await f.worker.processTask(f.task.id);
    const task = await f.store.getTask(f.task.id);
    expect(task).toMatchObject({ status: "RUNNING", runnerExecution: { phase: "unconfirmed" } });
    expect(task?.runClaimUntil).toBeUndefined();
    expect(task?.completedAt).toBeUndefined();
    expect(f.reporter.reportSuccess).not.toHaveBeenCalled();
    expect(f.reporter.reportFailure).not.toHaveBeenCalled();
  });

  it.each(["CANCELLED", "SUPERSEDED"] as const)("requests an exact stop for %s, but only detaches when the live task's ownership is lost", async (status) => {
    const f = await fixture();
    await f.store.claimProcessTask({ taskId: f.task.id, runOwner: "old", now: new Date().toISOString(), claimUntil: new Date(Date.now() + 60_000).toISOString(), workerPhase: "EXECUTING" });
    const execution = { task: { name: "task-1", atespace: f.ax.atespace }, executionId: "agent-1", requestHash: "a".repeat(64), requestPath: "/workspace/request.json", directory: "/workspace/execution" };
    let revision = -1;
    for (const phase of ["prepared", "starting", "running"] as const) {
      await f.store.checkpointRunnerExecution({ taskId: f.task.id, runOwner: "old", expectedRevision: revision,
        checkpoint: { backend: "ax", revision: ++revision, phase, execution, offsets: { stdout: 0, stderr: 0 }, ...(phase === "running" ? { processId: "p-1" } : {}) } });
    }
    const watch = (f.worker as unknown as { startRunnerCancellationWatcher: (id: string, owner: string, controller: AbortController, cancel: () => void) => () => Promise<void> }).startRunnerCancellationWatcher.bind(f.worker);
    const detach = async (owner: string) => {
      const controller = new AbortController();
      const stop = watch(f.task.id, owner, controller, () => {});
      try { await vi.waitFor(() => expect(controller.signal.aborted).toBe(true)); } finally { await stop(); }
    };
    await f.store.updateTask(f.task.id, { runClaimUntil: new Date(Date.now() - 60_000).toISOString() });
    await detach("old");
    await f.store.updateTask(f.task.id, { runOwner: "new", runClaimUntil: new Date(Date.now() + 60_000).toISOString() });
    await detach("old");
    expect(f.cancelSavedProcess).not.toHaveBeenCalled();
    expect(f.stopProcess).not.toHaveBeenCalled();

    await f.store.updateTask(f.task.id, { status });
    const confirmed = "AX remote process stop confirmed; terminal credential cleanup still requires reconciliation";
    f.cancelSavedProcess.mockResolvedValueOnce({ status: "not-applicable" });
    await detach("new");
    expect(f.cancelSavedProcess).toHaveBeenCalledOnce();
    expect(f.cancelSavedProcess).toHaveBeenCalledWith(f.task.id, revision);
    expect((await f.store.getLogs(f.task.id)).map(log => log.message)).not.toContain(confirmed);
    f.cancelSavedProcess.mockResolvedValueOnce({ status: "unconfirmed", cause: new Error("synthetic stop reply lost") });
    await detach("new");
    expect((await f.store.getLogs(f.task.id)).map(log => log.message)).toContain("AX remote process stop is unconfirmed: synthetic stop reply lost");
    expect(f.stopProcess).not.toHaveBeenCalled();
    f.cancelSavedProcess.mockClear();
    await detach("new");
    expect(f.cancelSavedProcess).toHaveBeenCalledOnce();
    expect(f.cancelSavedProcess).toHaveBeenCalledWith(f.task.id, revision);
    expect((await f.store.getLogs(f.task.id)).map(log => log.message)).toContain(confirmed);
  });

  it("leaves an existing AX execution with its owner when a Docker Worker receives it", async () => {
    const f = await fixture();
    await f.store.claimProcessTask({ taskId: f.task.id, runOwner: "ax-owner", now: new Date().toISOString(),
      claimUntil: new Date(Date.now() + 60_000).toISOString(), workerPhase: "EXECUTING" });
    await f.store.checkpointRunnerExecution({ taskId: f.task.id, runOwner: "ax-owner", expectedRevision: -1,
      checkpoint: { backend: "ax", revision: 0, phase: "prepared", offsets: { stdout: 0, stderr: 0 },
        execution: { task: { name: "task-1", atespace: f.ax.atespace }, executionId: "agent-1", requestHash: "a".repeat(64), requestPath: "/workspace/request.json", directory: "/workspace/execution" } } });
    const dockerWorker = await createEnforceWorker(f.store, loadConfig({}), f.docker as unknown as AgentRunner);
    await dockerWorker.processTask(f.task.id);
    expect(await f.store.getTask(f.task.id)).toMatchObject({ status: "RUNNING", runOwner: "ax-owner" });
    expect((await f.store.getLogs(f.task.id)).some((log) => log.message.includes("refusing Docker fallback"))).toBe(true);
    for (const method of Object.values(f.docker)) expect(method).not.toHaveBeenCalled();
  });

  it("prepares label-planned Issue implementation remotely and requires actor services before execution", async () => {
    const f = await fixture();
    const task = await f.store.createTask({ trigger: "ISSUE_PLANNED_IMPLEMENTATION", agent: "codex", project: f.task.project,
      issue: { iid: 9 }, triggerActor: { gitlabUserId: 79, username: "actor", name: "Actor", email: "actor@example.com" },
      payload: { issueAutomation: { intent: "implementation", labels: ["copilot/planned"] } } });
    const owner = "label-prepare";
    await f.store.claimProcessTask({ taskId: task.id, runOwner: owner, now: new Date().toISOString(), claimUntil: new Date(Date.now() + 60_000).toISOString(), workerPhase: "PREPARING" });
    remote.prepare.mockImplementation(async input => {
      expect(input.identity).toMatchObject({ source: "trigger", email: "actor@example.com" });
      const workspace = { workspacePath: "/workspace/.ci-agent-runtime/repositories/issue-9", headSha: "a".repeat(40) };
      await f.store.updateTask(task.id, workspace);
      return workspace;
    });
    const boundary = f.worker as unknown as { prepareAxTask(candidate: typeof task, owner: string): Promise<typeof task>; ensureIssuePolicyHooks(candidate: typeof task): Promise<void> };
    const ready = await boundary.prepareAxTask((await f.store.getTask(task.id))!, owner);
    expect(ready).toMatchObject({ workspacePath: "/workspace/.ci-agent-runtime/repositories/issue-9", headSha: "a".repeat(40) });
    expect(f.ax.client.ensureTask).toHaveBeenCalledOnce();
    expect(f.ax.client.resumeTask).toHaveBeenCalledOnce();
    expect(remote.prepare).toHaveBeenCalledOnce();
    await expect(boundary.ensureIssuePolicyHooks(ready)).rejects.toThrow("actor write credentials");
    expect(remote.run).not.toHaveBeenCalled();
    expect(f.docker.executePrompt).not.toHaveBeenCalled();
  });

  it("does not start a label implementation Agent when actor services exist but the task has no actor", async () => {
    const f = await fixture();
    const task = await f.store.createTask({ trigger: "ISSUE_PLANNED_IMPLEMENTATION", agent: "codex", project: f.task.project,
      issue: { iid: 9 }, payload: { issueAutomation: { intent: "implementation", labels: ["copilot/planned"] } } });
    remote.prepare.mockImplementation(async input => {
      const workspace = { workspacePath: "/workspace/.ci-agent-runtime/repositories/issue-9", headSha: "a".repeat(40) };
      await input.store.updateTask(input.taskId, workspace);
      return workspace;
    });
    const authenticateUserId = vi.fn(async () => undefined);
    const worker = await createEnforceWorker(f.store, loadConfig({ GITLAB_URL: "https://gitlab.example", CODEX_HOME: path.join(root, "auth") }),
      f.docker as unknown as AgentRunner, f.reporter as unknown as GitLabReporter,
      { ax: f.ax, userAuth: { authenticateUserId, hasWriteScope: () => true } });
    await worker.processTask(task.id);
    expect((await f.store.getTask(task.id))?.status).not.toBe("COMPLETED");
    expect(remote.run).not.toHaveBeenCalled();
    expect(authenticateUserId).not.toHaveBeenCalled();
    expect(f.reporter.reportSuccess).not.toHaveBeenCalled();
    for (const method of Object.values(f.docker)) expect(method).not.toHaveBeenCalled();
    expect((await f.store.getLogs(task.id)).map(log => log.message).join("\n")).toContain("actor write credentials");
  });

  it("refuses an approved Issue task with a missing artifact before creating an AX sandbox", async () => {
    const f = await fixture();
    const task = await f.store.createTask({ trigger: "ISSUE_PLAN_APPROVED_IMPLEMENTATION", agent: "codex", project: f.task.project,
      issue: { iid: 9 }, payload: { approvedPlan: { artifactId: "missing", planHash: "hash" } } });
    const prepare = (f.worker as unknown as { prepareAxTask(candidate: typeof task, owner: string): Promise<unknown> }).prepareAxTask.bind(f.worker);
    await expect(prepare(task, "owner")).rejects.toThrow("approved plan artifact does not match implementation task");
    expect(f.ax.client.ensureTask).not.toHaveBeenCalled();
    expect(remote.prepare).not.toHaveBeenCalled();
    expect(remote.run).not.toHaveBeenCalled();
  });

  it.each(["created", "recovered"] as const)("adds the bot reviewer only to a newly created AX Issue Draft MR, never to a recovered one (%s)", async (mode) => {
    const f = await fixture();
    const actor = { gitlabUserId: 79, username: "actor", name: "Actor", email: "actor@example.com" };
    const task = await f.store.createTask({ trigger: "ISSUE_PLANNED_IMPLEMENTATION", agent: "codex", project: f.task.project, issue: { iid: 9, title: "Fixture" },
      triggerActor: actor, headSha: "a".repeat(40), payload: { issueAutomation: { intent: "implementation", labels: ["copilot/planned"] } } });
    const owner = "reviewer-owner";
    await f.store.claimProcessTask({ taskId: task.id, runOwner: owner, now: new Date().toISOString(), claimUntil: new Date(Date.now() + 60_000).toISOString(), workerPhase: "EXECUTING" });
    await (await import("../apps/server/src/runtime/ax/task/sandbox.ts")).ensureTaskAxSandbox({ store: f.store,
      client: f.ax.client, taskId: task.id, runOwner: owner, atespace: f.ax.atespace, image: f.ax.image, timeoutMs: f.ax.timeoutMs });
    const ready = await f.store.updateTask(task.id, { workspacePath: "/workspace/.ci-agent-runtime/repositories/issue-9" });
    const userAuth = { authenticateUserId: async () => ({ id: 79, username: "actor", name: "Actor", email: "actor@example.com", accessToken: "actor-write-token", scopes: ["write_repository"] }), hasWriteScope: () => true };
    const config = loadConfig({ GITLAB_URL: "https://gitlab.example", ISSUE_IMPLEMENTATION_BOT_REVIEWER_ENABLED: "true" });
    const getCurrentUser = vi.fn(async () => ({ id: 42, username: config.botUsername }));
    const worker = await createEnforceWorker(f.store, config, f.docker as unknown as AgentRunner, f.reporter as unknown as GitLabReporter,
      { ax: f.ax, userAuth, gitlabClient: { createDraftMergeRequest: vi.fn(), getCurrentUser } as unknown as WorkerPreparationDependencies["gitlabClient"] });
    const finalize = (worker as unknown as { finalizeIssueImplementation(task: typeof ready, owner: string): Promise<void> }).finalizeIssueImplementation.bind(worker);
    const existing = { iid: 91, webUrl: "https://gitlab.example/test/ax/-/merge_requests/91" };
    vi.spyOn(GitLabClient.prototype, "findIssueImplementationMergeRequest").mockResolvedValue(mode === "recovered" ? existing : undefined);
    const draft = vi.spyOn(GitLabClient.prototype, "createDraftMergeRequest").mockResolvedValue(existing);
    remote.operate.mockImplementation(async (_input, operation) => ({ kind: "commitIssue", value: { branchName: operation.input.branchName, headSha: "b".repeat(40) } }));
    await finalize(ready, owner);
    expect((await f.store.getTask(task.id))?.payload).toMatchObject({ axIssueDraftPublication: { draftMergeRequestIid: 91 } });
    if (mode === "created") {
      expect(draft).toHaveBeenCalledOnce();
      expect(draft.mock.calls[0]?.[0]).toMatchObject({ reviewerIds: [42], removeSourceBranch: true });
      expect(getCurrentUser).toHaveBeenCalledOnce();
    } else {
      expect(draft).not.toHaveBeenCalled();
      expect(getCurrentUser).not.toHaveBeenCalled();
    }
    for (const method of Object.values(f.docker)) expect(method).not.toHaveBeenCalled();
  });

  it.each(["normal", "cancelled", "no-actor", "label", "label-response", "label-receipt", "label-invalid", "label-cancelled", "label-no-actor"] as const)("routes Issue postflight remotely and fences Draft MR writes (%s)", async (mode) => {
    const label = mode.startsWith("label");
    const f = await fixture();
    const plan = await f.store.createTask({ trigger: "ISSUE_ASSIGNED_PLAN", agent: "codex", project: f.task.project, issue: { iid: 9, title: "Fixture" }, payload: {} });
    const artifact = await f.store.createIssuePlanArtifact({ taskId: plan.id, projectId: plan.project.id, issueIid: 9,
      planHash: "approved-hash", sourcePath: "/tmp/plan.md", sourceTokenHash: "hash", publicSourceUrl: "https://robot.example/plan",
      plannotatorUrl: "https://robot.example/plan", plannotatorJson: { fallback: true } });
    const actor = { gitlabUserId: 79, username: "actor", name: "Actor", email: "actor@example.com" };
    const task = await f.store.createTask({ trigger: label ? "ISSUE_PLANNED_IMPLEMENTATION" : "ISSUE_PLAN_APPROVED_IMPLEMENTATION", agent: "codex", project: plan.project, issue: plan.issue,
      ...(label ? { triggerActor: actor } : { approvalActor: actor }), headSha: "a".repeat(40),
      payload: label ? { issueAutomation: { intent: "implementation", labels: ["copilot/planned"] } } : { approvedPlan: { artifactId: artifact.id, planHash: artifact.planHash } } });
    if (!label) await f.store.approveIssuePlanArtifact({ artifactId: artifact.id, approvalNoteId: "901", approvedByUsername: "actor", implementationTaskId: task.id });
    const owner = "postflight-owner";
    await f.store.claimProcessTask({ taskId: task.id, runOwner: owner, now: new Date().toISOString(), claimUntil: new Date(Date.now() + 60_000).toISOString(), workerPhase: "EXECUTING" });
    await (await import("../apps/server/src/runtime/ax/task/sandbox.ts")).ensureTaskAxSandbox({ store: f.store,
      client: f.ax.client, taskId: task.id, runOwner: owner, atespace: f.ax.atespace, image: f.ax.image, timeoutMs: f.ax.timeoutMs });
    const ready = await f.store.updateTask(task.id, { workspacePath: "/workspace/.ci-agent-runtime/repositories/issue-9" });
    const userAuth = { authenticateUserId: async () => ({ id: 79, username: "actor", name: "Actor", email: "actor@example.com", accessToken: "actor-write-token", scopes: ["write_repository"] }), hasWriteScope: () => true };
    const worker = await createEnforceWorker(f.store, loadConfig({ GITLAB_URL: "https://gitlab.example" }), f.docker as unknown as AgentRunner,
      f.reporter as unknown as GitLabReporter, { ax: f.ax, ...(mode.endsWith("no-actor") ? {} : { userAuth }) });
    const finalize = (worker as unknown as { finalizeIssueImplementation(task: typeof ready, owner: string): Promise<void> }).finalizeIssueImplementation.bind(worker);
    const lookup = vi.spyOn(GitLabClient.prototype, "findIssueImplementationMergeRequest").mockResolvedValue(undefined);
    const draft = vi.spyOn(GitLabClient.prototype, "createDraftMergeRequest").mockResolvedValue({ iid: 91, webUrl: "https://gitlab.example/test/ax/-/merge_requests/91" });
    remote.operate.mockImplementation(async (input, operation) => {
      expect(input.stage).toBe("issue-commitIssue");
      expect(input.config.gitlabToken).toBe("");
      expect(input.redactor.redact("actor-write-token")).not.toContain("actor-write-token");
      expect(operation).toMatchObject({ kind: "commitIssue", input: { project: task.project, issue: task.issue,
        workspacePath: ready.workspacePath, preparedHeadSha: "a".repeat(40), identity: { name: "Actor", email: "actor@example.com", source: label ? "trigger" : "approval" },
        auth: { token: "actor-write-token", username: "oauth2" } } });
      if (mode.endsWith("cancelled")) await f.store.updateTask(task.id, { status: "CANCELLED" });
      return { kind: "commitIssue", value: { branchName: operation.input.branchName, headSha: "b".repeat(40) } };
    });
    if (mode === "normal" || mode === "label") {
      await finalize(ready, owner);
      expect(draft).toHaveBeenCalledOnce();
      expect(draft).toHaveBeenCalledWith(expect.objectContaining({ projectId: task.project.id, targetBranch: "main", removeSourceBranch: true }));
      if (!label) expect(await f.store.getIssuePlanArtifact(artifact.id)).toMatchObject({ draftMergeRequestIid: 91 });
      expect((await f.store.getTask(task.id))?.payload).toMatchObject({ axIssueDraftPublication: { draftMergeRequestIid: 91 } });
      await finalize(ready, owner);
      expect(remote.operate).toHaveBeenCalledOnce();
      expect(draft).toHaveBeenCalledOnce();
    } else if (mode === "label-response" || mode === "label-receipt") {
      if (mode === "label-response") draft.mockRejectedValueOnce(new Error("response lost"));
      else {
        const update = f.store.updateTaskIfStatusAndRunOwner.bind(f.store);
        vi.spyOn(f.store, "updateTaskIfStatusAndRunOwner").mockImplementationOnce(update).mockRejectedValueOnce(new Error("receipt lost"));
      }
      await expect(finalize(ready, owner)).rejects.toThrow("lost");
      await expect(finalize(ready, owner)).rejects.toThrow("waiting for reconciliation");
      expect(draft).toHaveBeenCalledOnce();
      lookup.mockResolvedValueOnce({ iid: 91, webUrl: "https://gitlab.example/test/ax/-/merge_requests/91" });
      await finalize(ready, owner);
      const operations = remote.operate.mock.calls.length;
      await finalize(ready, owner);
      expect(remote.operate).toHaveBeenCalledTimes(operations);
      expect(draft).toHaveBeenCalledOnce();
      expect((await f.store.getTask(task.id))?.payload).toMatchObject({ axIssueDraftPublication: { draftMergeRequestIid: 91 } });
    } else if (mode === "label-invalid") {
      await finalize(ready, owner);
      const current = (await f.store.getTask(task.id))!;
      const payload = current.payload as Record<string, unknown>;
      await f.store.updateTask(task.id, { payload: { ...payload, axIssueDraftPublication: { ...(payload.axIssueDraftPublication as object), taskId: "other" } } });
      await expect(finalize(ready, owner)).rejects.toThrow("receipt differs from its task");
      expect(remote.operate).toHaveBeenCalledOnce();
      expect(draft).toHaveBeenCalledOnce();
    } else {
      await expect(finalize(ready, owner)).rejects.toThrow(mode.endsWith("cancelled") ? "Task cancelled before Draft MR creation" : "AX issue implementation requires actor write credentials");
      expect(draft).not.toHaveBeenCalled();
      expect(remote.operate).toHaveBeenCalledTimes(mode.endsWith("cancelled") ? 1 : 0);
    }
    for (const method of Object.values(f.docker)) expect(method).not.toHaveBeenCalled();
  });
});

describe("2.9 R4a: the rollout's AX runtime under a Docker main backend", () => {
  it("runs a listed project's task on axRollout, and leaves an unlisted project's task off AX", async () => {
    const f = await fixture();
    f.config.axProjects = ["test/ax"];
    const workspacePath = "/workspace/.ci-agent-runtime/repositories/mr-1";
    remote.prepare.mockImplementation(async (input) => {
      await input.store.updateTask(input.taskId, { workspacePath, headSha: input.expectedHeadSha });
      return { workspacePath, headSha: input.expectedHeadSha };
    });
    remote.run.mockImplementation(async (input) => {
      expect(input.options.workspaceContainerPath).toBe(workspacePath);
      await f.store.addLog(f.task.id, "stdout", "review finished");
      return 0;
    });
    // Docker is the main backend: the AX runtime is handed over only as the rollout's.
    const worker = await createEnforceWorker(f.store, f.config, f.docker as unknown as AgentRunner, f.reporter as unknown as GitLabReporter, { axRollout: f.ax });

    await worker.processTask(f.task.id);

    const listed = (await f.store.getTask(f.task.id))!;
    const logs = (await f.store.getLogs(f.task.id)).map((log) => log.message);
    expect(listed.status, JSON.stringify(logs)).toBe("COMPLETED");
    expect((listed.payload as Record<string, unknown>).runnerRoute).toBe("ax");
    expect(f.ax.client.ensureTask).toHaveBeenCalledOnce();
    expect(remote.prepare).toHaveBeenCalledOnce();
    expect(remote.run).toHaveBeenCalledOnce();
    expect(f.reporter.reportSuccess).toHaveBeenCalledOnce();
    for (const method of Object.values(f.docker)) expect(method).not.toHaveBeenCalled();
    // createEnforceWorker seeds the codex OAuth credential bound at the system layer (seedSystemCredentials) and the scope
    // gate resolves to it: not bound to this project alone, so the run warns that Docker tasks may refresh it too.
    const warned = logs.findIndex((message) => message.startsWith("AX rollout warning: codex runs on AX with a native credential bound at the system layer"));
    expect(warned, JSON.stringify(logs)).toBeGreaterThan(-1);
    // Order (debt-list D-55): the warning is written once the credential is resolved and its injection check passed — after
    // the attribution line stamped before that check — and before the AX run's own output.
    expect(logs.findIndex((message) => message.startsWith("使用凭证：")), JSON.stringify(logs)).toBeGreaterThan(-1);
    expect(logs.findIndex((message) => message.startsWith("使用凭证："))).toBeLessThan(warned);
    expect(logs.indexOf("review finished")).toBeGreaterThan(warned);

    const unlisted = await f.store.createTask({ trigger: "SLASH_REVIEW", agent: "codex", project: { id: 2, pathWithNamespace: "test/docker" },
      mergeRequest: { iid: 2, sourceBranch: "feature", targetBranch: "main" }, headSha: "a".repeat(40), payload: {} });
    await worker.processTask(unlisted.id).catch(() => undefined);

    // The unlisted task is routed to Docker and never touches the rollout's runtime (its Docker run itself is covered in
    // tests/runner-route-claim.test.ts, where the Docker runner completes it with a rollout runtime present).
    expect(((await f.store.getTask(unlisted.id))!.payload as Record<string, unknown>).runnerRoute).toBe("docker");
    expect(f.ax.client.ensureTask).toHaveBeenCalledOnce();
    expect(remote.prepare).toHaveBeenCalledOnce();
    expect(remote.run).toHaveBeenCalledOnce();
  });

  it("gives a rollout AX task with no credential binding no warning: it is refused at the injection check, before any AX run (debt-list D-55)", async () => {
    const f = await fixture();
    f.config.axProjects = ["test/ax"];
    // The AX workspace preparation (mocked prepareTaskAxWorkspace) writes the workspace path back to the task, as the
    // system-layer case above does: without it the run fails at "AX prepared MR workspace has no persisted path", before
    // the credential steps this case is about.
    const workspacePath = "/workspace/.ci-agent-runtime/repositories/mr-1";
    remote.prepare.mockImplementation(async (input) => {
      await input.store.updateTask(input.taskId, { workspacePath, headSha: input.expectedHeadSha });
      return { workspacePath, headSha: input.expectedHeadSha };
    });
    // A `{ ...config }` copy keeps the fixture's own-credential-setup mark, so createEnforceWorker builds exactly the worker
    // asked for: no scope gate and no attribution resolver, so no binding resolves. Since CREDENTIAL_SCOPE_MODE was removed
    // (consolidation M9) every launch requires a credential injection (Worker.requireInjection), so the run never goes on
    // with the deployment's own native login. The rollout warning is written only after that check, so none appears.
    const worker = await createEnforceWorker(f.store, { ...f.config }, f.docker as unknown as AgentRunner, f.reporter as unknown as GitLabReporter,
      { axRollout: f.ax });

    await worker.processTask(f.task.id).catch(() => undefined);

    const logs = (await f.store.getLogs(f.task.id)).map((log) => log.message);
    expect(((await f.store.getTask(f.task.id))!.payload as Record<string, unknown>).runnerRoute, JSON.stringify(logs)).toBe("ax");
    // Claimed, routed to AX, sandbox ensured and workspace prepared: the steps before the credential injection check ran.
    expect(logs, JSON.stringify(logs)).toContain("Starting SLASH_REVIEW with codex");
    expect(f.ax.client.ensureTask, JSON.stringify(logs)).toHaveBeenCalledOnce();
    expect(remote.prepare, JSON.stringify(logs)).toHaveBeenCalledOnce();
    expect(logs, JSON.stringify(logs)).toContain("凭证作用域已启用，但本次运行未解析到可用凭证");
    // assertInjectionUnderEnforce's no-credential branch builds its user message with no agent (userMessage(undefined)), so
    // the agent slot reads 「对应 agent」; Worker.requireInjection throws it and the failure path logs it.
    expect(logs.some((message) => message.includes("未找到可用凭证：请项目 Maintainer 绑定 对应 agent 凭证后重新触发")), JSON.stringify(logs)).toBe(true);
    expect(logs.filter((message) => message.startsWith("AX rollout warning:")), JSON.stringify(logs)).toEqual([]);
    expect(remote.run).not.toHaveBeenCalled();
    for (const method of Object.values(f.docker)) expect(method).not.toHaveBeenCalled();
  });

  it("gives a first-claimed rollout AX write task's git askpass PUBLIC_BASE_URL, reading the route written at this claim (2.9)", async () => {
    vi.stubEnv("PROVIDER_PROXY_BASE_URL", "http://server.internal:8787");
    try {
      const f = await fixture("SLASH_FIX");
      f.config.axProjects = ["test/ax"];
      // Created without a route: the claim below is the first, and it is what writes runnerRoute onto the payload.
      // Another MR: on the fixture's own MR the store's write exclusivity would hand back the fixture's actor-less task.
      const task = await f.store.createTask({ trigger: "SLASH_FIX", command: { kind: "fix" as const, instruction: "Fix the fixture", noPlan: true },
        agent: "codex", project: { id: 1, pathWithNamespace: "test/ax" }, mergeRequest: { iid: 2, sourceBranch: "feature-2", targetBranch: "main" },
        headSha: "a".repeat(40), triggerActor: { gitlabUserId: 79, username: "actor", name: "Actor", email: "actor@example.com" }, payload: {} });
      expect(task.id).not.toBe(f.task.id);
      expect(task.triggerActor?.gitlabUserId).toBe(79);
      expect(savedRunnerRoute(task)).toBeUndefined();
      remote.prepare.mockImplementation(async (input) => {
        await input.store.updateTask(input.taskId, { workspacePath: "/workspace/.ci-agent-runtime/repositories/mr-1", headSha: input.expectedHeadSha });
        return { workspacePath: "/workspace/.ci-agent-runtime/repositories/mr-1", headSha: input.expectedHeadSha };
      });
      let runEnv: Record<string, string> | undefined;
      remote.run.mockImplementation(async (input) => {
        runEnv = input.options.env;
        return 0;
      });
      const gitCredentialEnv = vi.fn(taskGitCredentialEnv(f.config, randomBytes(32)));
      const worker = await createEnforceWorker(f.store, f.config, f.docker as unknown as AgentRunner, f.reporter as unknown as GitLabReporter, {
        axRollout: f.ax,
        userAuth: {
          authenticateUserId: async () => ({ id: 79, username: "actor", name: "Actor", email: "actor@example.com", accessToken: "actor-write-token",
            scopes: ["api", "write_repository"] }),
          hasWriteScope: () => true,
          gitCredentialEnv,
        },
      });

      // Only the launch is under test; how the write task finishes afterwards is covered elsewhere.
      await worker.processTask(task.id).catch(() => undefined);

      const logs = (await f.store.getLogs(task.id)).map((log) => log.message);
      expect(((await f.store.getTask(task.id))!.payload as Record<string, unknown>).runnerRoute, JSON.stringify(logs)).toBe("ax");
      expect(gitCredentialEnv, JSON.stringify(logs)).toHaveBeenCalledOnce();
      const [, launched] = gitCredentialEnv.mock.calls[0]!;
      // The task handed to the use point carries the route this claim wrote (routedTask → runnableTask → executionTask).
      expect(savedRunnerRoute(launched)).toBe("ax");
      const publicBase = f.config.publicBaseUrl.replace(/\/$/, "");
      expect(publicBase).not.toBe("http://server.internal:8787");
      expect(gitCredentialEnv.mock.results[0]!.value[GIT_CREDENTIAL_URL_ENV]).toBe(`${publicBase}${GIT_CREDENTIAL_PATH}`);
      // And it reaches the AX run itself: the sandbox's git askpass reads this env at push time (ax/execution.ts).
      expect(remote.run).toHaveBeenCalledOnce();
      expect(runEnv?.[GIT_CREDENTIAL_URL_ENV]).toBe(`${publicBase}${GIT_CREDENTIAL_PATH}`);
      for (const method of Object.values(f.docker)) expect(method).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
