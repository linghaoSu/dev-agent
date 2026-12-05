import { PrismaClient } from "@prisma/client";
import type { AgentRunner } from "@ci-agent/runner";
import { AxClient, type AxTaskRef } from "@ci-agent/runner/src/ax/client.ts";
import { AxGuestClient } from "@ci-agent/runner/src/ax/guest.ts";
import { startAxExecution } from "@ci-agent/runner/src/ax/execution.ts";
import { AxSubstrateReadClient } from "@ci-agent/runner/src/ax/substrate-read.ts";
import type { AppConfig } from "./config.ts";
import type { CredentialDelivery } from "./credential-delivery.ts";
import { PrismaTaskStore, TERMINAL_TASK_STATUSES } from "./prisma-store.ts";
import type { TaskStore } from "./store.ts";
import type { WorkerPreparationDependencies } from "./worker.ts";
import { suspendIdleAxTaskSandboxes, sweepAxSandboxRetirement } from "./ax-retention.ts";
import { AX_NATIVE_CREDENTIAL_AGENTS, AxOpencodeLogin } from "./ax-opencode-login.ts";
import { AxOAuthSessions } from "./ax-oauth-session.ts";
import { PrismaTaskControlStore } from "./task-control.ts";
import { parseEncryptionKey } from "./token-cipher.ts";
import { ensureTaskAxControlledBackend, prepareTaskAxControlledRuntime } from "./task-controlled-backend.ts";
import { cleanupTaskAxNativeAgent } from "./ax-task-agent.ts";
import { runAxExecution, stopOwnedAxExecution } from "./ax-execution.ts";
import type { AxControlledBackendStopAdapter } from "./ax-controlled-backend-stop.ts";
import type { ControlledRuntimeRecord } from "./task-control-types.ts";
import { axControlClientOptions, axGuestClientOptions } from "./ax-client-options.ts";
import { AxToolSandboxInvocation } from "./container-exec/ax-tool-sandbox-invocation.ts";
import { sweepAxToolSandboxRetirement } from "./container-exec/ax-tool-sandbox-retirement.ts";
import { AxToolSandboxStore } from "./container-exec/ax-tool-sandbox-store.ts";
import { prepareAxWorkspaceExecution, readAxPreparedWorkspace } from "./ax-workspace.ts";
import { createScopedAxToolRunner } from "./container-exec/ax-tool.ts";
import { inertSecretRedactor } from "@ci-agent/shared";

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
  options: { credentialDelivery: CredentialDelivery; backendStop?: AxControlledBackendStopAdapter },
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
    let controlled: NonNullable<WorkerPreparationDependencies["ax"]>["controlled"];
    if (config.taskControl) {
      if (!config.ax.substrateAddress) throw new Error("AX controlled tasks require Substrate provenance configuration");
      const key = parseEncryptionKey(config.gitlabUserTokenEncryptionKey);
      if (!key) throw new Error("AX controlled tasks require the configured private input encryption key");
      // Check the whole durable aggregate projection before advertising CLI
      // input capability. Default AX/Compose startup never queries this table.
      await db.$queryRawUnsafe('SELECT "taskId", "revision", "epoch", "mode", "bindingHash", "stateJson" FROM "TaskControl" LIMIT 0');
      const controlStore = new PrismaTaskControlStore(db, key);
      substrate = new AxSubstrateReadClient({ address: config.ax.substrateAddress,
        insecure: config.ax.substrateInsecure ?? false, caFile: config.ax.substrateCaFile,
        tokenFile: config.ax.substrateTokenFile, authority: config.ax.substrateAuthority });
      // `db` answers only the database clock for Task claim checks.
      const scope = { store, db, client, guest, substrate, image: config.ax.image, workerOptIn: config.ax.workerOptIn };
      controlled = { store: controlStore,
        ensure: input => ensureTaskAxControlledBackend({ ...scope, ...input, atespace: config.ax!.atespace,
          resources: config.ax!.resources, timeoutMs: config.ax!.timeoutMs }),
        prepare: (task, runOwner) => prepareTaskAxControlledRuntime({ ...scope, taskId: task.id, runOwner }) };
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
        const worker = await reader.getWorker(assignment.worker.name);
        if (!worker || worker.metadata.name !== assignment.worker.name || !worker.metadata.uid
          || worker.workerPodUid !== assignment.workerPodUid) throw new Error("AX backend stop identity is unconfirmed");
        return { ...expected, workerUid: worker.metadata.uid, workerPodUid: worker.workerPodUid };
      },
      terminate: (ref, identity) => axClient.stopTaskBackend(ref, identity),
      readReceipt: (ref, identity) => axClient.readBackendStopReceipt(ref, identity),
    } : undefined);
    const worker: NonNullable<WorkerPreparationDependencies["ax"]> = {
      db, client, guest, atespace: config.ax.atespace, image: config.ax.image,
      workerOptIn: config.ax.workerOptIn,
      cancelSavedProcess: async (taskId, expectedRevision) => {
        // Cleanup may have advanced the checkpoint since the watcher detached.
        // Only the observed terminal revision can supply the remote identity.
        const task = await store.getTask(taskId);
        const state = task?.runnerExecution;
        if (!task || !TERMINAL_TASK_STATUSES.some(status => status === task.status) ||
            state?.backend !== "ax" || state.revision !== expectedRevision ||
            state.phase === "exited" || state.phase === "prepared") return false;
        if (!state.processId) throw new Error("AX start is unconfirmed; cancellation retains its reservation for reconciliation");
        await stopOwnedAxExecution(axGuest, state.execution, state.processId);
        return true;
      },
      recoverSavedExecution: ({ taskId, runOwner, redactor, signal }) =>
        runAxExecution({ store, guest: axGuest, taskId, runOwner, timeoutMs: worker.timeoutMs, redactor, signal }),
      resources: config.ax.resources, timeoutMs: config.ax.timeoutMs,
      ...(controlled ? { controlled } : {}),
      ...(controlled && backendStop ? { backendStop } : {}),
      workspaceConfig: { gitlabUrl: config.gitlabUrl, gitlabToken: config.gitlabToken,
        gitlabUsername: config.botUsername, defaultBranch: config.defaultBranch,
        gitUserName: config.agentGitUserName, gitUserEmail: config.agentGitUserEmail,
        gitCoAuthorPolicy: config.agentGitCoAuthorPolicy },
    };
    const unsupported = (operation: string): never => { throw new Error(`AX ${operation} is not wired yet; refusing Docker fallback`); };
    // AX user Sessions run through SessionManager's AX adapter, not this runner
    // (startInteractive stays refused). Native auth probes and interactive
    // logins run in their own sandboxes; the server confirms each stopped
    // (confirmProbeStopped / confirmLoginStopped) before releasing the
    // credential reservation.
    const login = new AxOpencodeLogin({ db, client, guest, config, store });
    const sessions = new AxOAuthSessions({ db, client, guest, config, store, delivery: options.credentialDelivery });
    const runner: AgentRunner = {
      imageId: async () => undefined,
      imageLabels: async () => undefined,
      containerLaunch: async () => unsupported("container inspection"),
      listRunningContainerMountSources: async () => unsupported("local workspace retention"),
      checkAuth: (options, events) => login.probe(options, events, "auth"),
      listModels: (options, events) => login.probe(options, events, "models"),
      executePrompt: async () => unsupported("unclaimed execution"),
      executePromptInContainer: async () => unsupported("container execution"),
      startInteractive: () => unsupported("interactive session"),
      startInteractiveLogin: options => login.start(options),
      removeContainersByLabel: async () => unsupported("container label cleanup"),
      ensurePersistentContainer: async () => unsupported("persistent Docker container"),
      stopPersistentContainer: async () => unsupported("persistent Docker container stop"),
      cancelTask: async (taskId) => {
        const task = await store.getTask(taskId);
        if (!task) return;
        const state = task.runnerExecution;
        if (!state || state.backend !== "ax") {
          if (task.containerId) unsupported("cancel of a Docker task");
          return; // No AX execution was recorded; launch requires its checkpoint.
        }
        if (state.phase === "prepared" || state.phase === "exited") return;
        const owned = (state as typeof state & { controlledRuntime?: ControlledRuntimeRecord }).controlledRuntime;
        if (task.status === "CANCELLED" && owned?.phase === "running" && !owned.frozen
          && owned.initialize.state === "PLANNED" && owned.threadStart.state === "PLANNED") {
          // The strict adapter is enabled only after the complete protocol
          // chain is deployed. Generic StopProcess is no whole-backend ACK.
          if (!worker.backendStop) unsupported("cancelled bootstrap strict backend stop");
          await cleanupTaskAxNativeAgent({ store, db, config, guest: worker.guest, taskId, timeoutMs: worker.timeoutMs,
            redactor: inertSecretRedactor, backendStop: worker.backendStop });
          return;
        }
        if (!state.processId) return unsupported("cancel without a saved process identity");
        await stopOwnedAxExecution(worker.guest, state.execution, state.processId);
        // Receipt/credential synchronization remains under the Worker's cleanup claim.
      },
    };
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
        if (followed.process.processId !== started.processId || followed.process.state !== "PROCESS_STATE_EXITED" ||
            followed.process.exitCode !== 0) throw new Error("AX tool workspace checkout did not exit successfully");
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
