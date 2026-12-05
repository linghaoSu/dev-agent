import { createHash } from "node:crypto";

import { type AxClient, type AxTask, type AxTaskRef } from "@ci-agent/runner/src/ax/client.ts";
import { uploadAxExecution, type AxExecutionUpload } from "@ci-agent/runner/src/ax/execution.ts";
import type { AxGuestClient, AxProcess } from "@ci-agent/runner/src/ax/guest.ts";

import { axSandboxFailedToAllocateWorker, confirmAxResumeCapacityRejection } from "../ax-task-sandbox.ts";
import { AX_WORKSPACE_ROOT, initializeAxWorkspaceExecution } from "../ax-workspace.ts";
import { assertAxCommitsSource, assertAxProjectSource, type AxCommitsSource, type AxProjectSource } from "../runtime/ax/workspace/ax-workspace-commits.ts";
import type { AppConfig } from "../config.ts";
import { scopedAxProjectAllowed } from "../launch-runner-support.ts";
import { ScopedAxToolBusyError, type ScopedAxToolRun, type ScopedAxToolResult } from "../ports/container-exec.ts";
import type { PreparedWorkspace } from "../workspace.ts";
import { planAxToolExecution, type AxToolSandboxInvocation } from "./ax-tool-sandbox-invocation.ts";
import type { AxToolSandboxStore, AxToolSandboxUse } from "./ax-tool-sandbox-store.ts";

import { AX_TOOL_MAX_FILES, AX_TOOL_OUTPUT_MAX_BYTES, AX_TOOL_OUTPUT_READ_TIMEOUT_MS, AX_TOOL_STREAM_MAX_BYTES, retryableGuestRead } from "./ax-tool-bridge.ts";

const IO_LIMIT = AX_TOOL_OUTPUT_MAX_BYTES;
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

class ToolSandboxRetiringError extends Error {}

interface ToolSandboxLifecycle {
  phase: string;
  disposition: "release" | "retained" | "retiring";
}

// Open the exact leaf while anchored to the guest process's cwd. Refuse
// symlinks, hard links, non-regular files and replacement cwd paths.
const FILE_FRAME_HEADER = 4 + 32; // byte length, then SHA-256

export const READ_TOOL_OUTPUT = `
  const fs = require("node:fs");
  const { createHash } = require("node:crypto");
  const [directory, file, budget] = process.argv.slice(1);
  const max = Number(budget);
  if (process.cwd() !== directory || !Number.isSafeInteger(max) || max < 0) process.exit(2);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  const before = fs.fstatSync(fd, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n || before.size > BigInt(max)) process.exit(2);
  const bytes = Buffer.alloc(Number(before.size));
  let read = 0;
  while (read < bytes.length) {
    const count = fs.readSync(fd, bytes, read, bytes.length - read, null);
    if (count === 0) process.exit(2);
    read += count;
  }
  const after = fs.fstatSync(fd, { bigint: true });
  fs.closeSync(fd);
  if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) process.exit(2);
  const header = Buffer.alloc(${FILE_FRAME_HEADER});
  header.writeUInt32BE(bytes.length);
  createHash("sha256").update(bytes).digest().copy(header, 4);
  process.stdout.write(header);
  process.stdout.write(bytes);
`;

type ScopedCheckout = AxCommitsSource | (AxProjectSource & { headSha: string });

export interface ScopedAxToolRuntime {
  client: Pick<AxClient, "ensureTask" | "resumeTask" | "waitForReady" | "getTask">;
  guest: Pick<AxGuestClient, "startProcess" | "followProcess" | "stopProcess" | "getProcess" | "writeFile" | "readFile">;
  occupancy: Pick<AxToolSandboxStore, "tryAcquire" | "release">;
  invocation: Pick<AxToolSandboxInvocation, "beginCheckout" | "start" | "recover" | "retireUnconfirmed" | "retireBeforeStart" | "retireAfterExit">;
  prepareCheckout?: (task: AxTaskRef, project: ScopedAxToolRun["project"], source: ScopedCheckout,
    signal: AbortSignal) => Promise<PreparedWorkspace>;
  atespace: string;
  image: string;
  resources?: AxTask["spec"]["resources"];
  workerOptIn?: string;
  timeoutMs: number;
}

export function createScopedAxToolRunner(
  config: Pick<AppConfig, "runnerBackend" | "axProjects" | "gitlabUrl">,
  runtime: ScopedAxToolRuntime,
): (request: ScopedAxToolRun) => Promise<ScopedAxToolResult> {
  return async request => {
    const { project, commit } = request;
    const inputs = Object.entries(request.inputFiles ?? {});
    const outputs = [...(request.outputFiles ?? [])];
    if (!Number.isSafeInteger(project.id) || project.id <= 0 || !/^[a-f0-9]{40}$/.test(commit) ||
        !request.command[0] || request.command.some(arg => arg.includes("\0")) ||
        !Number.isSafeInteger(request.timeoutMs) || request.timeoutMs <= 0 || request.timeoutMs > 2_147_483_647 ||
        (request.deadlineAt !== undefined && (!Number.isSafeInteger(request.deadlineAt) || request.deadlineAt <= Date.now()))) {
      throw new Error("AX tool execution requires a project, full commit, command and bounded timeout");
    }
    const files = [...inputs.map(([name]) => name), ...outputs];
    if (files.length > AX_TOOL_MAX_FILES || files.some(name => !FILE_NAME.test(name)) || new Set(files).size !== files.length ||
        inputs.reduce((bytes, [, content]) => bytes + content.byteLength, 0) > IO_LIMIT) {
      throw new Error("Invalid AX tool input or output files");
    }
    if (!scopedAxProjectAllowed(config, project)) {
      throw new Error("AX tool execution is unavailable for this project");
    }
    let checkout: ScopedCheckout | undefined;
    if (request.checkout) {
      if (!runtime.prepareCheckout) throw new Error("AX tool checkout is unavailable");
      if ("kind" in request.checkout) {
        checkout = { kind: "project", ownerId: "tool", headSha: commit };
        assertAxProjectSource(checkout, project, commit);
      } else {
        const { mergeRequest, additionalCommits = [] } = request.checkout;
        checkout = { kind: "commits", mergeRequest, ownerId: "tool", shas: [...new Set([commit, ...additionalCommits])] };
        assertAxCommitsSource(checkout, commit);
        const target = mergeRequest.targetProject;
        if (mergeRequest.iid <= 0 || (target && (target.id !== project.id || target.pathWithNamespace !== project.pathWithNamespace))) {
          throw new Error("AX tool checkout differs from the project or merge request");
        }
      }
    }
    const spec: AxTask["spec"] = {
      image: runtime.image, command: ["sleep", "infinity"], debug: true,
      ...(runtime.resources ? { resources: runtime.resources } : {}),
      ...(runtime.workerOptIn ? { workerOptIn: runtime.workerOptIn } : {}),
    };
    // A rollout must not attach to the previous image/resource generation.
    // Fixed positional values make missing and empty resource fields equal.
    const identity = [config.gitlabUrl, project.id, commit, spec.image, spec.command, spec.debug, spec.workerOptIn ?? "",
      spec.resources?.requests?.cpu ?? "", spec.resources?.requests?.memory ?? "",
      spec.resources?.limits?.cpu ?? "", spec.resources?.limits?.memory ?? ""];
    const scope = { atespace: runtime.atespace, scopeKey: createHash("sha256").update(JSON.stringify(identity)).digest("hex") };
    request.signal?.throwIfAborted();
    const use = await runtime.occupancy.tryAcquire(scope);
    if (!use) throw new ScopedAxToolBusyError("AX tool scope already has an active or retiring sandbox");
    const lifecycle: ToolSandboxLifecycle = { phase: "provisioning", disposition: "release" };
    try {
      const planned = planAxToolExecution(use, request.command);
      request.signal?.throwIfAborted();
      lifecycle.disposition = "retained";
      return await runInOwnedSandbox(runtime, use, spec, planned, request, inputs, outputs, lifecycle, checkout);
    } catch (error) {
      if (lifecycle.disposition === "retained" && !(error instanceof ToolSandboxRetiringError)) {
        throw new Error(`AX tool sandbox ${use.name} retained: ${lifecycle.phase} is unconfirmed`, { cause: error });
      }
      throw error;
    } finally {
      if (lifecycle.disposition === "release" && !await runtime.occupancy.release(use)) throw new Error("AX tool occupancy release was not confirmed");
    }
  };
}

async function runInOwnedSandbox(
  runtime: ScopedAxToolRuntime, use: AxToolSandboxUse, spec: AxTask["spec"], planned: AxExecutionUpload,
  request: ScopedAxToolRun, inputs: [string, Buffer][], outputs: string[],
  lifecycle: ToolSandboxLifecycle, checkout?: ScopedCheckout,
): Promise<ScopedAxToolResult> {
  const { client, guest } = runtime;
  const setPhase = (phase: string) => { lifecycle.phase = phase; };
  const allowRelease = () => { lifecycle.disposition = "release"; };
  const task = { name: use.name, atespace: use.atespace };
  const provision = { timeoutMs: runtime.timeoutMs, ...(request.signal ? { signal: request.signal } : {}) };
  const sandbox = await client.ensureTask({ apiVersion: "ax.io/v1alpha1", kind: "Task", metadata: task, spec },
    { onInitialLookupError: allowRelease });
  if (sandbox.metadata.name !== task.name || sandbox.metadata.atespace !== task.atespace) {
    throw new Error("AX tool provisioning returned a different sandbox");
  }
  if (request.signal?.aborted) {
    allowRelease();
    request.signal.throwIfAborted();
  }
  // Allocation failed before a worker was assigned. Reuse the same scope;
  // every invocation still reserves a fresh directory and never replays a tool.
  const needsResume = sandbox.status?.phase === "Suspended" || axSandboxFailedToAllocateWorker(sandbox);
  if (needsResume) {
    const resumed = await client.resumeTask(task, provision).catch(async error => {
      // The current owner has not started a Guest command. Only an exact
      // platform capacity failure attests that there is no active actor. The
      // read uses the RPC deadline so request cancellation cannot skip cleanup.
      if (await confirmAxResumeCapacityRejection(client, task, error)) {
        allowRelease();
        throw new ScopedAxToolBusyError("AX tool has no free workers", { cause: error });
      }
      throw error;
    });
    if (resumed.metadata.name !== task.name || resumed.metadata.atespace !== task.atespace) {
      throw new Error("AX tool resume returned a different sandbox");
    }
  }
  const ready = await client.waitForReady(task, provision).catch(error => {
    // Ensure and any Resume were acknowledged for this exact sandbox. Only a
    // read failed since then, and no Guest command has been dispatched.
    allowRelease();
    throw error;
  });
  if (ready.metadata.name !== task.name || ready.metadata.atespace !== task.atespace ||
      (runtime.workerOptIn && ready.status?.workerOptIn !== runtime.workerOptIn)) {
    throw new Error("AX tool readiness returned a different sandbox");
  }

  const { executionId, directory } = planned.execution;
  const cwd = `${directory}/inputs`;
  if (request.signal?.aborted) {
    allowRelease();
    request.signal.throwIfAborted();
  }
  // Unknown Start is never retried. Scratch stays until retention can prove
  // that removing it will not disrupt an execution with a lost reply.
  let processMayBeRunning = false;
  let toolExitConfirmed = false;
  let command = request.command;
  const remainingTimeout = () => request.deadlineAt === undefined
    ? request.timeoutMs : Math.min(request.timeoutMs, request.deadlineAt - Date.now());

  async function retireScratchFailure(reason: string, cause: unknown): Promise<never> {
    const retired = await runtime.invocation.retireBeforeStart(use);
    if (retired) throw new ToolSandboxRetiringError(`AX tool sandbox ${use.name} is retiring after unconfirmed ${reason}`, { cause });
    throw cause;
  }

  try {
    processMayBeRunning = true;
    try {
      let preparationSignal = request.signal;
      if (checkout) {
        setPhase("workspace checkout");
        const deadline = AbortSignal.timeout(runtime.timeoutMs);
        preparationSignal = request.signal ? AbortSignal.any([request.signal, deadline]) : deadline;
        await runtime.invocation.beginCheckout(use, runtime.timeoutMs);
        preparationSignal.throwIfAborted();
        const ownerId = executionId;
        const prepared = await runtime.prepareCheckout!(task, request.project, { ...checkout, ownerId }, preparationSignal);
        const suffix = checkout.kind === "project" ? `project-${ownerId}-${request.commit}` : `commits-${ownerId}`;
        if (prepared.headSha !== request.commit ||
            prepared.workspacePath !== `${AX_WORKSPACE_ROOT}/repositories/${request.project.id}-${suffix}`) {
          throw new Error("AX tool checkout receipt differs from the owned repository");
        }
        command = [...command, prepared.workspacePath];
      }
      setPhase("scratch initialization");
      await initializeAxWorkspaceExecution(guest, task, executionId, preparationSignal);
      setPhase("input upload");
      for (const [file, content] of inputs) await guest.writeFile(task, `${cwd}/${file}`, content, preparationSignal);
      if (request.deadlineAt !== undefined) {
        const remaining = remainingTimeout();
        if (remaining <= 0) throw new Error("AX tool deadline elapsed before launch");
        command = [...command, String(remaining)];
      }
      if (command !== request.command) planned = planAxToolExecution(use, command);
      await uploadAxExecution(guest, planned, preparationSignal);
      if (checkout) preparationSignal?.throwIfAborted();
    } catch (error) {
      await retireScratchFailure(checkout ? lifecycle.phase : "tool preparation", error);
    }
    processMayBeRunning = false;
    const timeoutMs = remainingTimeout();
    if (timeoutMs <= 0) throw new Error("AX tool deadline elapsed before launch");
    const deadline = AbortSignal.timeout(timeoutMs);
    const signal = request.signal ? AbortSignal.any([request.signal, deadline]) : deadline;
    signal.throwIfAborted();
    processMayBeRunning = true;
    setPhase("tool start");
    const processId = await runtime.invocation.start(use, planned, guest, timeoutMs, signal).catch(async error => {
      if (signal.aborted && (await runtime.invocation.recover(use, guest)).status === "preparing") processMayBeRunning = false;
      throw error;
    });
    setPhase("tool exit");
    let remainingBytes = IO_LIMIT;
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    function storeChunk(chunks: Buffer[], chunk: Buffer) {
      remainingBytes -= chunk.length;
      if (remainingBytes < 0) throw new Error("AX tool output exceeds its limit");
      chunks.push(chunk);
    }
    async function requireToolExit(terminal: AxProcess, cause?: unknown) {
      if (terminal.processId !== processId || terminal.state !== "PROCESS_STATE_EXITED") {
        throw new Error("AX tool terminal metadata does not match the launched process", { cause });
      }
      const read = () => runtime.invocation.recover(use, guest);
      const receipt = await read().catch(error => {
        if (!retryableGuestRead(error)) throw error;
        return read().catch(retryError => {
          if (!retryableGuestRead(retryError)) throw retryError;
          cause = retryError;
          return { status: "unconfirmed" } as const;
        });
      });
      if (receipt.status === "exited" && receipt.exitCode === terminal.exitCode) {
        toolExitConfirmed = true;
        return receipt;
      }
      if (receipt.status === "exited" && await runtime.invocation.retireAfterExit(use, planned.execution, terminal)) {
        throw new ToolSandboxRetiringError(`AX tool sandbox ${use.name} is retiring after conflicting exit receipts`, { cause });
      }
      if (receipt.status === "unconfirmed" && await runtime.invocation.retireUnconfirmed(use, guest, terminal)) {
        throw new ToolSandboxRetiringError(`AX tool sandbox ${use.name} is retiring after exit without a durable result`, { cause });
      }
      throw new Error("AX tool exit has no matching durable receipt", { cause });
    }
    const exit = await guest.followProcess(task, processId, {
      timeoutMs, signal,
      onOutput: (source, chunk) => storeChunk(source === "stdout" ? stdout : stderr, chunk),
    }).catch(async error => {
      const timedOut = deadline.aborted && !request.signal?.aborted && error === deadline.reason;
      const stopped = await guest.stopProcess(task, processId);
      if (stopped.processId !== processId || stopped.state !== "PROCESS_STATE_EXITED") {
        throw new Error("AX tool stop did not confirm process exit", { cause: error });
      }
      const receipt = await requireToolExit(stopped, error);
      processMayBeRunning = false;
      if (receipt.outputLimitExceeded) throw new Error("AX tool output exceeds its limit", { cause: error });
      if (timedOut) return undefined;
      throw error;
    });
    const toolReceipt = exit ? await requireToolExit(exit.process) : undefined;
    processMayBeRunning = false;
    if (toolReceipt?.outputLimitExceeded) throw new Error("AX tool output exceeds its limit");
    const result = { exitCode: exit?.process.exitCode ?? null, stdout: Buffer.concat(stdout).toString(),
      stderr: Buffer.concat(stderr).toString(), timedOut: !exit, files: new Map<string, Buffer>() };
    if (result.exitCode === 0) {
      setPhase("output collection");
      const outputPhaseSignal = () => {
        const deadline = AbortSignal.timeout(AX_TOOL_OUTPUT_READ_TIMEOUT_MS);
        return request.signal ? AbortSignal.any([request.signal, deadline]) : deadline;
      };
      for (const file of outputs) {
        request.signal?.throwIfAborted();
        const maxFileBytes = Math.min(remainingBytes, AX_TOOL_STREAM_MAX_BYTES - FILE_FRAME_HEADER);
        const reader = await guest.startProcess(task, {
          command: ["node", "-e", READ_TOOL_OUTPUT, cwd, file, String(maxFileBytes)], cwd, timeoutMs: AX_TOOL_OUTPUT_READ_TIMEOUT_MS,
        }, outputPhaseSignal());
        const chunks: Buffer[] = [];
        let frameBytes = 0;
        const receipt = await guest.followProcess(task, reader.processId, {
          timeoutMs: AX_TOOL_OUTPUT_READ_TIMEOUT_MS,
          signal: outputPhaseSignal(),
          onOutput: (source, chunk) => {
            if (source !== "stdout") return;
            frameBytes += chunk.length;
            if (frameBytes > maxFileBytes + FILE_FRAME_HEADER) throw new Error("AX tool output exceeds its limit");
            chunks.push(chunk);
          },
        }).catch(async error => {
          await guest.stopProcess(task, reader.processId);
          throw error;
        });
        if (receipt.process.exitCode !== 0) throw new Error("AX tool output is unavailable");
        const frame = Buffer.concat(chunks, frameBytes);
        const content = frame.subarray(FILE_FRAME_HEADER);
        if (frame.length < FILE_FRAME_HEADER || frame.readUInt32BE() !== content.length ||
            !createHash("sha256").update(content).digest().equals(frame.subarray(4, FILE_FRAME_HEADER))) {
          throw new Error("AX tool output file is truncated or invalid");
        }
        remainingBytes -= content.length;
        result.files.set(file, content);
      }
    }
    return result;
  } finally {
    if (toolExitConfirmed) {
      // The direct tool can exit while detached descendants remain alive.
      // Only physical retirement makes this scope safe for a later caller.
      setPhase("physical retirement");
      if (!await runtime.invocation.retireAfterExit(use, planned.execution)) {
        throw new Error("AX tool physical retirement was not recorded");
      }
      lifecycle.disposition = "retiring";
    } else if (!processMayBeRunning && checkout) {
      setPhase("physical retirement");
      if (!await runtime.invocation.retireBeforeStart(use)) throw new Error("AX tool checkout retirement was not recorded");
      lifecycle.disposition = "retiring";
    } else if (!processMayBeRunning) {
      setPhase("scratch cleanup");
      try {
        const cleanup = await guest.startProcess(task, {
          command: ["node", "-e", "if (process.cwd() !== process.argv[1]) process.exit(2); require('node:fs').rmSync(process.argv[1], { recursive: true, force: true })", directory],
          cwd: directory, timeoutMs: 10_000,
        });
        const receipt = await guest.followProcess(task, cleanup.processId, { timeoutMs: 10_000 });
        if (receipt.process.exitCode !== 0) throw new Error("AX tool scratch cleanup failed");
      } catch (error) {
        await retireScratchFailure("scratch cleanup", error);
      }
      allowRelease();
    }
  }
}
