import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { PrismaClient } from "@prisma/client";
import type { SecretRedactor, Task } from "@ci-agent/shared";
import { isNonZeroAxUuid, validateAxWorkerOptIn, type AxClient, type AxTask, type AxTaskRef } from "@ci-agent/runner/src/ax/client.ts";
import type { AxGuestClient } from "@ci-agent/runner/src/ax/guest.ts";
import { uploadAxExecution } from "@ci-agent/runner/src/ax/execution.ts";
import { runAxExecution } from "../execution/checkpoint.ts";
import { initializeAxWorkspaceExecution, planAxSessionWorkspace, readAxPreparedWorkspace, type AxWorkspaceInput } from "../workspace/ax-workspace.ts";
import { axSandboxTaskGeneration, axSessionExecutionId, axSessionSandboxName, claimAxSessionRuntime, checkpointAxSessionRuntime,
  assertAxSessionSandbox, lockOwnedAxSessionRuntime, ownedAxSessionRuntime, readAxSessionCheckpoint,
  renewAxSessionRuntime, resolveAxSessionSandboxImage, setAxSessionWorkspace } from "./runtime.ts";
import type { TaskQueueStore } from "../../../store.ts";
import type { AxStagedSourceHistory } from "./types.ts";
import { verifyPairedAxSessionImage } from "./paired-image.ts";
import { AX_OWNED_GIT_URL } from "./owned-git.ts";

export type AxSessionWorkspacePhase = "native_ensure" | "native_ready" | "guest_init" |
  "workspace_upload" | "workspace_run" | "workspace_receipt" | "workspace_git";

/** Only the live Session execution owner can request its generated template. */
export async function observeOwnedAxSessionWorkspaceTemplate(input: {
  db: PrismaClient;
  owner: Parameters<typeof ownedAxSessionRuntime>[1];
  client: Pick<AxClient, "getTask" | "observeGeneratedWorkspaceTemplate">;
  signal?: AbortSignal;
}) {
  const { db, owner, client, signal } = input;
  signal?.throwIfAborted();
  const current = async () => readAxSessionCheckpoint((await ownedAxSessionRuntime(db, owner, true)).checkpointJson);
  const saved = await current();
  if (!saved.sandboxImage || !saved.sandboxTaskGeneration || saved.execution.task.name !== axSessionSandboxName(owner.sessionId, owner.gitlabUserId)) return;
  const task = await client.getTask(saved.execution.task, signal);
  if (!isDeepStrictEqual(axSandboxTaskGeneration(task), saved.sandboxTaskGeneration)) return;
  assertAxSessionSandbox(task, saved, { image: saved.sandboxImage });
  const template = await client.observeGeneratedWorkspaceTemplate(task!, signal);
  const latest = await current();
  if (!isDeepStrictEqual(latest.execution, saved.execution) ||
      !isDeepStrictEqual(latest.sandboxTaskGeneration, saved.sandboxTaskGeneration)) return;
  signal?.throwIfAborted();
  return template;
}

/** Prepare a private Session workspace without changing Task status/claim/execution.
 * The returned owner is handed directly to agent startup; it remains fenced
 * until that coordinator takes over its heartbeat or the lease expires. */
export async function prepareAxSessionWorkspace(input: {
  db: PrismaClient;
  store: Pick<TaskQueueStore, "getTask">;
  client: Pick<AxClient, "getTask" | "ensureTask" | "resumeTask" | "waitForReady">
    & Partial<Pick<AxClient, "resumeBorrowedSessionTask" | "verifyRunningPinnedActor">>;
  guest: AxGuestClient;
  taskId: string;
  sessionId: string;
  gitlabUserId: number;
  atespace: string;
  image: string;
  workerOptIn?: string;
  legacyImage?: string;
  resources?: import("@ci-agent/runner/src/ax/client.ts").AxTask["spec"]["resources"];
  config: AxWorkspaceInput["config"];
  identity?: AxWorkspaceInput["identity"];
  redactor: SecretRedactor;
  timeoutMs: number;
  signal?: AbortSignal;
  measure?: <T>(phase: AxSessionWorkspacePhase, operation: () => T | Promise<T>) => Promise<T>;
  beforeEnsure?: (runOwner: string, signal: AbortSignal, sourceCleanupHash?: string) => Promise<AxStagedSourceHistory | undefined>;
  selectBorrowedWorkspace?: () => (AxTaskRef & { uid: string }) | undefined;
  startBorrowedWorkspaceGit?: (owner: Parameters<typeof ownedAxSessionRuntime>[1], ready: AxTask, signal: AbortSignal) => Promise<void>;
}) {
  const measure: NonNullable<typeof input.measure> = input.measure ?? (async (_phase, operation) => operation());
  validateAxWorkerOptIn(input.workerOptIn);
  if (!Number.isSafeInteger(input.timeoutMs) || input.timeoutMs <= 0) throw new Error("AX Session preparation timeoutMs must be positive");
  input.signal?.throwIfAborted();
  const task = await input.store.getTask(input.taskId);
  if (!task) throw new Error("AX Session task is missing");
  const identity = { taskId: input.taskId, sessionId: input.sessionId, gitlabUserId: input.gitlabUserId };
  const source: AxWorkspaceInput["source"] = task.mergeRequest
    ? { kind: "mergeRequest", mergeRequest: task.mergeRequest, generation: task.generation }
    : task.issue ? { kind: "issue", issue: task.issue, ownerId: input.sessionId }
    : (() => { throw new Error("AX Session workspace requires an MR or issue"); })();
  const ref = { name: axSessionSandboxName(input.sessionId, input.gitlabUserId), atespace: input.atespace };
  const stageId = axSessionExecutionId(input.sessionId, input.gitlabUserId, "workspace");
  const previous = await input.db.axSessionRuntime.findUnique({ where: { sessionId: input.sessionId } });
  const pending = previous ? readAxSessionCheckpoint(previous.checkpointJson) : undefined;
  // A pending source read proves no native provisioning was attempted.
  const plan = (config: AxWorkspaceInput["config"], prepareCodeGraph = false) => planAxSessionWorkspace(ref, stageId, {
    config, project: task.project, source, expectedHeadSha: task.headSha, identity: input.identity,
  }, prepareCodeGraph);
  let upload = previous && !pending?.sourceReadPending ? undefined : plan(input.config);
  const row = await claimAxSessionRuntime(input.db, { ...identity,
    ...(upload ? { prepared: { backend: "ax" as const, revision: 0, phase: "prepared" as const,
      offsets: { stdout: 0, stderr: 0 }, execution: upload.execution, sandboxImage: input.image,
      ...(input.workerOptIn ? { sandboxWorkerOptIn: input.workerOptIn } : {}),
      ...(input.beforeEnsure ? { sourceReadPending: true as const } : {}) } } : {}) });
  if (!row) throw new Error("AX Session preparation is owned by another worker");
  const claim = { ...identity, runOwner: row.runOwner };
  let state = readAxSessionCheckpoint(row.checkpointJson);
  if (state.execution.executionId !== stageId || state.execution.task.atespace !== input.atespace) {
    throw new Error("AX Session preparation must recover its saved workspace stage and route");
  }
  const abort = new AbortController();
  const signal = AbortSignal.any([abort.signal, ...(input.signal ? [input.signal] : [])]);
  let renewal: Promise<boolean> | undefined;
  const heartbeat = setInterval(() => {
    if (renewal) return;
    // false means another replica closed or the Session expired: stop preparing.
    renewal = renewAxSessionRuntime(input.db, claim).then(open => {
      if (!open) abort.abort(new Error("AX Session is closed or expired"));
      return open;
    }, error => { abort.abort(error); return false; }).finally(() => { renewal = undefined; });
  }, 20_000);
  heartbeat.unref();
  const assertOwner = async () => { signal.throwIfAborted(); return ownedAxSessionRuntime(input.db, claim, true); };
  let preflightFailed = false;
  try {
    await assertOwner();
    if (state.sourceReadPending) {
      if (!upload || !input.beforeEnsure) throw new Error("AX Session source read configuration changed");
      const stagedSourceHistory = await input.beforeEnsure(claim.runOwner, signal, state.sourceCleanupHash).catch(error => {
        preflightFailed = true;
        throw error;
      });
      await assertOwner();
      const borrowed = input.selectBorrowedWorkspace?.();
      if (borrowed) {
        if (!input.startBorrowedWorkspaceGit || !input.client.resumeBorrowedSessionTask || !input.client.verifyRunningPinnedActor) {
          throw new Error("AX Session borrowed Workspace is unavailable");
        }
        upload = plan({ ...input.config, gitlabUrl: AX_OWNED_GIT_URL, gitlabToken: "", gitlabUsername: "oauth2" }, true);
      }
      // This is the last boundary where a configuration change cannot replace
      // an already dispatched Workspace. Seal the actual launch before CreateTask.
      const { sourceReadPending, sourceCleanupHash, ...checkpoint } = state;
      state = readAxSessionCheckpoint((await checkpointAxSessionRuntime(input.db, { ...claim, checkpoint: {
        ...checkpoint, revision: checkpoint.revision + 1, execution: upload.execution,
        ...(borrowed ? { borrowedWorkspace: { template: borrowed } } : {}),
        ...(stagedSourceHistory ? { stagedSourceHistory } : {}),
      } })).checkpointJson);
    }
    const image = resolveAxSessionSandboxImage(state, input);
    const borrowed = state.borrowedWorkspace;
    if (borrowed && !upload) throw new Error("AX Workspace has lost the original owned Git relay");
    const specification = { apiVersion: "ax.io/v1alpha1" as const, kind: "Task" as const, metadata: ref,
      spec: { image, command: ["sleep", "infinity"], debug: true,
        ...(borrowed ? { pinnedActorTemplateName: borrowed.template.name, pinnedActorTemplateUid: borrowed.template.uid } : {
          ...(state.sandboxWorkerOptIn ? { workerOptIn: state.sandboxWorkerOptIn } : {}),
          ...(input.resources ? { resources: input.resources } : {}),
        }) } };
    const native = await measure("native_ensure", async () => {
      if (borrowed) {
        state = readAxSessionCheckpoint((await checkpointAxSessionRuntime(input.db, { ...claim, checkpoint: {
          ...state, revision: state.revision + 1, borrowedWorkspace: { ...borrowed, createIntent: true },
        } })).checkpointJson);
      }
      const native = upload ? await input.client.ensureTask(specification) : await input.client.getTask(ref);
      // Missing old sandboxes must never become empty replacements for a saved
      // command whose side effects or launch response may already exist.
      assertAxSessionSandbox(native, state, input);
      return native!;
    });
    await assertOwner();
    if (borrowed) {
      const generation = axSandboxTaskGeneration(native), actorUid = native.status?.pinnedActorUid;
      if (!generation || !isNonZeroAxUuid(actorUid) || !input.startBorrowedWorkspaceGit ||
          !input.client.resumeBorrowedSessionTask || !input.client.verifyRunningPinnedActor) {
        throw new Error("AX borrowed Workspace launch has no exact Actor binding");
      }
      state = readAxSessionCheckpoint((await checkpointAxSessionRuntime(input.db, { ...claim, checkpoint: {
        ...state, revision: state.revision + 1, sandboxTaskGeneration: generation, borrowedWorkspace: { ...borrowed, createIntent: true, actorUid },
      } })).checkpointJson);
    }
    const ready = await measure("native_ready", async () => {
      const options = { timeoutMs: input.timeoutMs, signal };
      if (state.borrowedWorkspace?.actorUid) {
        if (native.status?.phase === "Suspended" || native.status?.requireStrictStopWorker !== true) {
          await input.client.resumeBorrowedSessionTask!(native, state.borrowedWorkspace.actorUid, options);
        }
      } else if (native.status?.phase === "Suspended") {
        await input.client.resumeTask(ref, options);
      }
      const ready = await input.client.waitForReady(ref, options);
      assertAxSessionSandbox(ready, state, input);
      if (borrowed && ready.status?.requireStrictStopWorker !== true) throw new Error("AX borrowed Workspace lacks strict Worker placement");
      return ready;
    });
    await assertOwner();
    if (borrowed) {
      await measure("workspace_git", async () => {
        if (!await input.client.verifyRunningPinnedActor!(ready, signal)) throw new Error("AX borrowed Workspace is not the current Actor");
        if (!await verifyPairedAxSessionImage({ guest: input.guest, task: ref, image, signal })) {
          throw new Error("AX borrowed Workspace has no pinned paired image");
        }
        await assertOwner();
        await input.startBorrowedWorkspaceGit!(claim, ready, signal);
      });
      await assertOwner();
    }
    const sealedUpload = upload;
    if (sealedUpload) {
      const generation = axSandboxTaskGeneration(ready);
      if (!state.sandboxTaskGeneration && generation && isDeepStrictEqual(generation, axSandboxTaskGeneration(native))) {
        state = readAxSessionCheckpoint((await checkpointAxSessionRuntime(input.db, { ...claim, checkpoint: {
          ...state, revision: state.revision + 1, sandboxTaskGeneration: generation,
        } })).checkpointJson);
      }
      // Guest WriteFile may create broad parent directories. Initialize and
      // check them before sending credentials, while the durable Session claim
      // already exists. Unknown initialization retains prepared, never replays.
      await measure("guest_init", async () => {
        signal.throwIfAborted();
        await input.db.$transaction(tx => lockOwnedAxSessionRuntime(tx, claim, true));
        await initializeAxWorkspaceExecution(input.guest, ref, stageId, signal);
        signal.throwIfAborted();
        await input.db.$transaction(tx => lockOwnedAxSessionRuntime(tx, claim, true));
      });
      await measure("workspace_upload", async () => {
        signal.throwIfAborted();
        await uploadAxExecution(input.guest, sealedUpload, signal);
      });
    } else if (state.phase === "prepared") {
      // Recovery may start only the already sealed request. Failure before
      // upload leaves a retained runtime for reconciliation, never a new plan.
      const hash = createHash("sha256");
      let bytes = 0;
      for await (const chunk of input.guest.readFile(ref, state.execution.requestPath, signal)) {
        bytes += chunk.length;
        if (bytes > 16 * 1024 * 1024) throw new Error("AX Session preparation request is too large");
        hash.update(chunk);
      }
      if (hash.digest("hex") !== state.execution.requestHash) throw new Error("AX Session preparation request differs from saved identity");
    }
    // This adapter grants the execution observer the Session claim, never a
    // database Task claim. All checkpoints/logs are written in one Session txn.
    const adaptedTask = async (): Promise<Task> => {
      const runtime = await assertOwner();
      const business = await input.store.getTask(input.taskId);
      if (!business) throw new Error("AX Session task disappeared");
      return { ...business, status: "RUNNING", runOwner: claim.runOwner,
        runClaimUntil: runtime.runClaimUntil.toISOString(), runnerExecution: readAxSessionCheckpoint(runtime.checkpointJson) };
    };
    await measure("workspace_run", async () => {
      const exitCode = await runAxExecution({ guest: input.guest, taskId: input.taskId, runOwner: claim.runOwner,
        timeoutMs: input.timeoutMs, redactor: input.redactor, signal,
        store: { getTask: async id => id === input.taskId ? adaptedTask() : undefined,
          checkpointRunnerExecution: async update => {
            if (update.taskId !== input.taskId || update.runOwner !== claim.runOwner || update.cleanupStatus || update.preparedWorkspace) {
              throw new Error("AX Session preparation cannot modify business Task metadata");
            }
            await checkpointAxSessionRuntime(input.db, { ...claim, checkpoint: update.checkpoint, logs: update.logs });
            return adaptedTask();
          } },
      });
      if (exitCode !== 0) throw new Error(`AX Session workspace preparation exited with code ${exitCode}`);
    });
    const workspace = await measure("workspace_receipt", async () => {
      const workspace = await readAxPreparedWorkspace(input.guest, state.execution, task.headSha, signal);
      await assertOwner();
      await setAxSessionWorkspace(input.db, { ...claim, workspacePath: workspace.workspacePath });
      return workspace;
    });
    return { ...workspace, runOwner: claim.runOwner, taskRef: ref, stagedSourceHistory: state.stagedSourceHistory,
      borrowedWorkspace: state.borrowedWorkspace };
  } finally {
    clearInterval(heartbeat);
    await renewal;
    // After an abort, hand a closed Session to reconciliation without waiting for the old lease.
    // A failed preflight can also release an open Session because no destination RPC ran.
    if (preflightFailed || signal.aborted) await input.db.axSessionRuntime.updateMany({
      where: { sessionId: claim.sessionId, runOwner: claim.runOwner,
        ...(preflightFailed ? {} : { session: { status: "CLOSED" } }) },
      data: { runClaimUntil: new Date(0) },
    }).catch(() => {});
  }
}
