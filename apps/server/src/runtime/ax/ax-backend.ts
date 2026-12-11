import { PrismaClient } from "@prisma/client";
import { GitLabClient } from "@ci-agent/gitlab";
import { AxClient, type AxTaskRef } from "@ci-agent/runner/src/ax/client.ts";
import { AxGuestClient } from "@ci-agent/runner/src/ax/guest.ts";
import { startAxExecution } from "@ci-agent/runner/src/ax/execution.ts";
import { AxSubstrateReadClient } from "@ci-agent/runner/src/ax/substrate-read.ts";
import type { AppConfig } from "../../config.ts";
import type { Task } from "@ci-agent/shared";
import type { CredentialDelivery } from "../../credential-delivery.ts";
import { PrismaTaskStore, TERMINAL_TASK_STATUSES } from "../../prisma-store.ts";
import type { TaskStore } from "../../store.ts";
import { discardAxIssueWorkspace, ensureAxWorkerSandbox, observeAxIssuePlanWorkspace, observeAxWorkerExecutionFailure,
  prepareAxWorkerWorkspace, type WorkerAxRuntime } from "./worker-runtime.ts";
import { suspendIdleAxTaskSandboxes, sweepAxSandboxRetirement } from "./task/retention.ts";
import { AX_NATIVE_CREDENTIAL_AGENTS, AxOpencodeLogin } from "./native-credentials.ts";
import { AxOAuthSessions } from "./session/oauth.ts";
import { createAxRoundHistoryReader } from "./session/round-history.ts";
import { createAxReviewSourceHistoryReader } from "./session/source-review-history.ts";
import { PrismaTaskControlStore } from "../../task-control.ts";
import { parseEncryptionKey } from "../../token-cipher.ts";
import { runTaskAxControlledAgent } from "./execution/ax-task-controlled-agent.ts";
import { taskAxSandboxRef } from "./task/sandbox.ts";
import { ensureTaskAxControlledBackend, prepareTaskAxControlledRuntime } from "./task/task-controlled-backend.ts";
import { canStopUnconfirmedAxExecution, runAxExecution, stopOwnedAxExecution, stopUnconfirmedAxExecution,
  withAxCheckpointGuest, type WithAxProjectPreparerGuest } from "./execution/checkpoint.ts";
import { cleanupTaskAxNativeAgent, finishTaskAxWorkspaceWriter } from "./execution/ax-task-agent.ts";
import { expireAxOwnedTerminalClaim, listAxTerminalCleanupTaskIds } from "./credentials/ax-credential-reservation.ts";
import type { AxControlledBackendStopAdapter } from "./task/ax-controlled-backend-stop.ts";
import { axControlClientOptions, axGuestClientOptions } from "./client-options.ts";
import { AxToolSandboxInvocation } from "./tool/ax-tool-sandbox-invocation.ts";
import { sweepAxToolSandboxRetirement } from "./tool/ax-tool-sandbox-retirement.ts";
import { AxToolSandboxStore } from "./tool/ax-tool-sandbox-store.ts";
import { prepareAxWorkspaceExecution, readAxPreparedWorkspace } from "./workspace/ax-workspace.ts";
import { preparePinnedAxProjectInputs, type PreparedAxProjectReference } from "./workspace/ax-project-reference-inputs.ts";
import { seedPinnedAxProjectReference, type AxProjectReferencePlan } from "./workspace/ax-project-reference-seed.ts";
import { createScopedAxToolRunner } from "./tool/ax-tool.ts";
import { startAxWorkerTask } from "./execution/worker-task-start.ts";
import { createAxRunner } from "./agent-runner.ts";
import { prepareAxFilesForStage } from "./execution/task-files.ts";
import { retireAxBrowserPublisher } from "./browser-publisher.ts";

/** Imported only for RUNNER_BACKEND=ax. No Docker runner is constructed. */
// Finished Tasks are suspended a minute after completion, newest first, at
// most a few sandboxes per tick. There is no upper age: a Task whose execution
// exited only at a later terminal cleanup is suspended too (each sandbox is
// read once per process; retirement deletes it at the terminal TTL).
const IDLE_SUSPEND_DELAY_MS = 60_000;
// AX uploads the whole workspace snapshot inside SuspendTask; the 10s default
// RPC deadline canceled a ~500 MB upload and left the sandbox in Suspending.
const IDLE_SUSPEND_TIMEOUT_MS = 5 * 60_000;
const TOOL_IDLE_RETIRE_DELAY_MS = 60_000;
const TOOL_RETIRE_RETRY_DELAY_MS = 60_000;
const TOOL_RETIRE_LIMITS = { fresh: 2, retry: 2 };

export async function createAxBackend(
  config: AppConfig,
  store: TaskStore,
  // credentialDelivery: the AX OAuth Sessions revoke their per-Session proxy tokens through it (consolidation-plan-2026-11 1.6 C3).
  options: {
    credentialDelivery: CredentialDelivery;
    userAuth?: import("../../http/gitlab-user-auth.ts").GitLabUserAuth;
    backendStop?: AxControlledBackendStopAdapter;
    /** Server-owned lookup of the pinned template or previously prepared reference for the claimed task. */
    resolveProjectReference?(task: Task, signal: AbortSignal): Promise<PreparedAxProjectReference | AxProjectReferencePlan | undefined>;
    withProjectPreparerGuest?: WithAxProjectPreparerGuest;
  },
) {
  const idleSuspendSettled = new Set<string>();
  // 2.9 R1: AX is configured either as the main backend or for the rollout projects; loadConfig sets `ax` for exactly those.
  if (!config.ax || !config.databaseUrl || !(store instanceof PrismaTaskStore)) {
    throw new Error("AX backend requires its explicit configuration and Prisma TaskStore");
  }
  // Independent client, same durable database; keeps the existing store API intact.
  const db = new PrismaClient({ datasources: { db: { url: config.databaseUrl } } });
  let client: AxClient | undefined;
  let guest: AxGuestClient | undefined;
  let substrate: AxSubstrateReadClient | undefined;
  try {
    await db.axCredentialReservation.count(); // Fail startup if the AX migration is missing.
    await db.axSessionRuntime.count();
    await db.axSessionHistoryArchive.count();
    // Guest channel authorization (mTLS or the explicit isolated-network mode)
    // is decided by axGuestClientOptions; it refuses a config without one.
    client = new AxClient(axControlClientOptions(config.ax));
    guest = new AxGuestClient(axGuestClientOptions(config.ax));
    const resolveProjectReference = options.resolveProjectReference;
    const projectGitLab = resolveProjectReference ? new GitLabClient({ baseUrl: config.gitlabUrl, token: config.gitlabToken }) : undefined;
    if (config.taskControl || resolveProjectReference) {
      if (!config.ax.substrateAddress) {
        throw new Error(config.taskControl ? "AX controlled tasks require Substrate provenance configuration" :
          "AX project references require Substrate provenance configuration");
      }
      substrate = new AxSubstrateReadClient({ address: config.ax.substrateAddress,
        insecure: config.ax.substrateInsecure ?? false, caFile: config.ax.substrateCaFile,
        tokenFile: config.ax.substrateTokenFile, authority: config.ax.substrateAuthority });
    }
    let controlled: WorkerAxRuntime["controlled"];
    if (config.taskControl && substrate) {
      const key = parseEncryptionKey(config.gitlabUserTokenEncryptionKey);
      if (!key) throw new Error("AX controlled tasks require the configured private input encryption key");
      // Check the whole durable aggregate projection before advertising CLI
      // input capability. Default AX/Compose startup never queries this table.
      await db.$queryRawUnsafe('SELECT "taskId", "revision", "epoch", "mode", "bindingHash", "stateJson" FROM "TaskControl" LIMIT 0');
      const controlStore = new PrismaTaskControlStore(db, key);
      // `db` answers only the database clock for Task claim checks.
      const scope = { store, db, client, guest, substrate, image: config.ax.image, workerOptIn: config.ax.workerOptIn };
      controlled = { store: controlStore,
        ensure: input => ensureTaskAxControlledBackend({ ...scope, ...input, atespace: config.ax!.atespace,
          resources: config.ax!.resources, timeoutMs: config.ax!.timeoutMs,
          confirmNoControlledStartupState: taskId => db.$transaction(async tx =>
            await tx.taskControl.count({ where: { taskId } }) === 0 &&
            await tx.axCredentialReservation.count({ where: { taskId } }) === 0 &&
            await tx.proxyTaskToken.count({ where: { taskId, revokedAt: null } }) === 0),
        }),
        prepare: (task, runOwner) => prepareTaskAxControlledRuntime({ ...scope, taskId: task.id, runOwner }),
        run: (task, input) => runTaskAxControlledAgent({
          ...input, store, db, config, guest: scope.guest, controlStore,
          taskRef: taskAxSandboxRef(task), taskId: task.id, stage: "initial", timeoutMs: config.ax!.timeoutMs,
        }),
      };
    }
    const axClient = client, axGuest = guest, reader = substrate;
    const backendStop: AxControlledBackendStopAdapter | undefined = options.backendStop ?? (controlled && reader && config.ax.backendStopEnabled ? {
      inspect: async (ref, expected) => {
        const task = await axClient.getTask(ref);
        if (!task || task.metadata.name !== ref.name || task.metadata.atespace !== ref.atespace
          || task.status?.phase !== "Running" || task.status.actor !== ref.name
          || !task.status.conditions?.some(value => value.type === "Ready" && value.status === "True")) {
          throw new Error("AX backend stop identity is unconfirmed");
        }
        const actor = await reader.getActor(ref), assignment = actor?.status.workerAssignment;
        if (!actor || actor.metadata.name !== ref.name || actor.metadata.atespace !== ref.atespace
          || actor.metadata.uid !== expected.actorUid || actor.status.state !== 2
          || actor.status.currentActorTemplateUid !== expected.actorTemplateUid || !assignment?.worker?.name || !assignment.workerPodUid) {
          throw new Error("AX backend stop identity is unconfirmed");
        }
        const worker = await reader.getWorkerForActor(assignment.worker.name, {
          actor: ref, ...expected, workerPodUid: assignment.workerPodUid,
        });
        if (!worker || worker.metadata.name !== assignment.worker.name || !worker.metadata.uid
          || worker.workerPodUid !== assignment.workerPodUid) throw new Error("AX backend stop identity is unconfirmed");
        return { ...expected, workerUid: worker.metadata.uid, workerPodUid: worker.workerPodUid };
      },
      terminate: (ref, identity) => axClient.stopTaskBackend(ref, identity),
      readReceipt: (ref, identity) => axClient.readBackendStopReceipt(ref, identity),
    } : undefined);
    const prepareProjectInputs: WorkerAxRuntime["prepareProjectInputs"] =
      resolveProjectReference && reader && projectGitLab ? async ({ task, runOwner, signal, redactor, beforeExecution }) => {
        if (task.trigger !== "PROFILE_HARVEST" && task.trigger !== "PROFILE_CHANGE_NOTICE") {
          throw new Error("AX project inputs require a project platform task");
        }
        const reference = await resolveProjectReference(task, signal);
        if (!reference) throw new Error("AX 项目任务没有可用的可信工作区");
        const context = { store, db, client: axClient, guest: axGuest, substrate: reader,
          taskId: task.id, runOwner, trigger: task.trigger, signal, redactor, beforeExecution,
          timeoutMs: worker.timeoutMs, config: worker.workspaceConfig } as const;
        let preparedReference: PreparedAxProjectReference;
        if ("preparerLaunch" in reference) {
          if (!options.withProjectPreparerGuest) throw new Error("AX 项目工作区缺少可信的准备端连接");
          preparedReference = await seedPinnedAxProjectReference({ ...context, plan: reference, withPreparer: options.withProjectPreparerGuest,
            resolveHead: async project => {
              const branch = project.defaultBranch ?? (await projectGitLab.getProject(project.id)).default_branch;
              if (!branch) throw new Error("AX 项目没有可用于选定提交的默认分支");
              return projectGitLab.getBranchHeadSha(project.id, branch);
            },
          });
        } else {
          preparedReference = reference;
        }
        return preparePinnedAxProjectInputs({ ...context, preparedReference });
      } : undefined;
    const worker: WorkerAxRuntime = {
      db, client, guest, atespace: config.ax.atespace, image: config.ax.image,
      workerOptIn: config.ax.workerOptIn,
      ensureTaskSandbox: (input) => ensureAxWorkerSandbox(worker, store, input),
      startTask: (input) => startAxWorkerTask(store, config, worker, input),
      prepareIssueWorkspace: (input) => prepareAxWorkerWorkspace(worker, store, input),
      prepareMergeRequestWorkspace: (input) => prepareAxWorkerWorkspace(worker, store, input),
      observeExecutionFailure: (input) => observeAxWorkerExecutionFailure(worker, input),
      observeIssuePlanWorkspace: (input) => observeAxIssuePlanWorkspace(worker, store, input),
      discardIssueWorkspace: (input) => discardAxIssueWorkspace(worker, store, input),
      cancelSavedProcess: async (taskId, expectedRevision) => {
        // Cleanup may have advanced the checkpoint since the watcher detached.
        // Only the observed terminal revision can supply the remote identity.
        const task = await store.getTask(taskId);
        const state = task?.runnerExecution;
        if (!task || !TERMINAL_TASK_STATUSES.some(status => status === task.status) ||
            state?.backend !== "ax" || state.revision !== expectedRevision ||
            state.phase === "exited" || state.phase === "prepared") return { status: "not-applicable" };
        try {
          await withAxCheckpointGuest(state.execution, axGuest, options.withProjectPreparerGuest, async (savedGuest) => {
            if (state.processId) await stopOwnedAxExecution(savedGuest, state.execution, state.processId);
            else if (task.status === "CANCELLED" && canStopUnconfirmedAxExecution(state)) await stopUnconfirmedAxExecution(savedGuest, state.execution);
            else throw new Error("AX start is unconfirmed; cancellation retains its reservation for reconciliation");
          });
          return { status: "stopped" };
        } catch (cause) {
          return { status: "unconfirmed", cause };
        }
      },
      finishWorkspaceWriter: (input) => finishTaskAxWorkspaceWriter({ ...input, store, db }),
      listTerminalCleanupTasks: () => listAxTerminalCleanupTaskIds(db),
      expireOwnedTerminalClaim: (input) => expireAxOwnedTerminalClaim(db, store, input),
      cleanupTerminalExecution: ({ taskId, redactor }) =>
        cleanupTaskAxNativeAgent({ store, db, config, client: axClient, guest: axGuest, taskId, timeoutMs: worker.timeoutMs, redactor, backendStop: worker.backendStop,
          withProjectPreparerGuest: options.withProjectPreparerGuest }),
      retireTaskBrowserPublisher: (taskId) => retireAxBrowserPublisher(store, axClient, taskId),
      recoverSavedExecution: async ({ taskId, runOwner, redactor, signal }) => {
        const execution = (await store.getTask(taskId))?.runnerExecution?.execution;
        if (!execution) throw new Error("AX recovery requires its persisted execution");
        return withAxCheckpointGuest(execution, axGuest, options.withProjectPreparerGuest, (savedGuest) =>
          runAxExecution({ store, guest: savedGuest, execution, resumeOnly: true, taskId, runOwner,
            timeoutMs: worker.timeoutMs, redactor, signal }));
      },
      readRoundSessionHistory: createAxRoundHistoryReader(store, axGuest),
      readReviewSourceSessionHistory: createAxReviewSourceHistoryReader({ db, client: axClient, guest: axGuest, store,
        timeoutMs: config.ax.timeoutMs }, config.gitlabToken),
      resources: config.ax.resources, timeoutMs: config.ax.timeoutMs,
      ...(controlled ? { controlled } : {}),
      ...(controlled && backendStop ? { backendStop } : {}),
      prepareTaskFiles: prepareAxFilesForStage(config),
      ...(prepareProjectInputs ? { prepareProjectInputs } : {}),
      workspaceConfig: { gitlabUrl: config.gitlabUrl, gitlabToken: config.gitlabToken,
        gitlabUsername: config.botUsername, defaultBranch: config.defaultBranch,
        gitUserName: config.agentGitUserName, gitUserEmail: config.agentGitUserEmail,
        gitCoAuthorPolicy: config.agentGitCoAuthorPolicy },
    };
    const login = new AxOpencodeLogin({ db, client, guest, config, store });
    const sessions = new AxOAuthSessions({ db, client, guest, config, store, delivery: options.credentialDelivery, userAuth: options.userAuth });
    const runner = createAxRunner({ store, db, config, login, runtime: worker });
    const toolOccupancy = new AxToolSandboxStore(db);
    const toolGuest = guest;
    const toolInvocation = new AxToolSandboxInvocation(db);
    const runScopedTool = createScopedAxToolRunner(config, { ...worker,
      occupancy: toolOccupancy, invocation: toolInvocation,
      prepareCheckout: async (task, project, source, signal) => {
        const headSha = source.kind === "project" ? source.headSha : source.shas[0]!;
        const execution = await prepareAxWorkspaceExecution(toolGuest, task, `ws-${source.ownerId}`, {
          config: worker.workspaceConfig, project, expectedHeadSha: headSha, source,
        }, signal);
        const started = await startAxExecution(toolGuest, execution, worker.timeoutMs, signal);
        const followed = await toolGuest.followProcess(task, started.processId, { signal, timeoutMs: worker.timeoutMs });
        if (followed.process.exitCode !== 0) throw new Error("AX tool workspace checkout did not exit successfully");
        return readAxPreparedWorkspace(toolGuest, execution, headSha, signal);
      },
    });
    return { runner, worker, sessions, nativeCredentialAgents: AX_NATIVE_CREDENTIAL_AGENTS,
      confirmLoginStopped: (name: string, options?: { discardAuth?: boolean }) => login.confirmStopped(name, options),
      confirmProbeStopped: (name: string) => login.confirmStopped(name),
      runScopedTool,
      retireToolSandboxes: async (signal: AbortSignal, onError: (ref: AxTaskRef, error: unknown) => void) => {
        const outcomes = await Promise.allSettled([
          sweepAxToolSandboxRetirement(toolOccupancy, axClient, {
            atespace: worker.atespace, before: new Date(Date.now() - TOOL_IDLE_RETIRE_DELAY_MS),
            limits: TOOL_RETIRE_LIMITS, retryDelayMs: TOOL_RETIRE_RETRY_DELAY_MS, signal, onError,
          }),
          toolInvocation.recoverExpired(worker.atespace, toolGuest, {
            limit: TOOL_RETIRE_LIMITS.retry, retryDelayMs: TOOL_RETIRE_RETRY_DELAY_MS, signal, onError,
          }),
        ] as const);
        const [retirement, recovery] = outcomes;
        if (retirement.status === "rejected") throw retirement.reason;
        if (recovery.status === "rejected") throw recovery.reason;
        return retirement.value;
      },
      retireRemoteSandboxes: (input: Parameters<typeof sweepAxSandboxRetirement>[2]) => sweepAxSandboxRetirement(db, client!, input),
      suspendIdleSandboxes: (onError?: (error: unknown) => void) => {
        const now = Date.now();
        return suspendIdleAxTaskSandboxes(db, client!, {
          completedBefore: new Date(now - IDLE_SUSPEND_DELAY_MS), max: 10, settled: idleSuspendSettled,
          // A route-only Task's sandbox may still be resumed by a ResumeTask its run sent (bounded by AX_TIMEOUT_MS).
          routeOnlySettledBefore: new Date(now - config.ax!.timeoutMs),
          suspendTimeoutMs: Math.min(config.ax!.timeoutMs, IDLE_SUSPEND_TIMEOUT_MS), ...(onError ? { onError } : {}) });
      }, close: async () => { substrate?.close(); guest!.close(); client!.close(); await db.$disconnect(); } };
  } catch (error) {
    substrate?.close(); guest?.close(); client?.close(); await db.$disconnect();
    throw error;
  }
}
