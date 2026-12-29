import { execFile } from "node:child_process";
import { lstat, mkdir, realpath, unlink } from "node:fs/promises";
import { once } from "node:events";
import { createServer } from "node:http";
import path from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import { DockerAgentRunner, type BoundRetainedExecCapture, type ObserveBoundRetainedExec } from "@ci-agent/runner";
import { runnerTaskPidFile } from "@ci-agent/runner/src/launch-command.ts";
import { localPrivateDockerEngineId, permitsDefaultLocalDockerEndpoint } from "@ci-agent/runner/src/docker-private-evidence.ts";
import { inertSecretRedactor } from "@ci-agent/shared";
import type { ReviewExecutionReceiptResult } from "../../ports/task-execution-recovery.ts";
import { databaseClock, type PrismaTaskStoreClient } from "../../prisma-store.ts";
import type { DockerRetainedExecutionIntent } from "../../store.ts";
import { createLocalDockerControlledDriver } from "../../task-control-runtime.ts";
import { consumeRetainedExecReceipt, createRetainedExecTextDecoder } from "./retained-exec-consumption.ts";
import { captureRetainedExecThroughSocket, retainedExecCaptureHandler } from "./retained-exec-capture.ts";
import { createRetainedExecReceipts, observeRetainedExecReceipt, retainedExecCommandHash, type RetainedExecBinding } from "./retained-exec-receipt.ts";

const socket = "/var/run/docker.sock";
const spoolName = ".docker-retained-exec-v2";
const readDockerCli = promisify(execFile);
type RetainedIntent = DockerRetainedExecutionIntent & { execId: string; commandHash: string };

// Docker exposes the Exec's host PID, while the task PID file and /proc read
// here use the retained container's namespace. Bind the file's process to
// the exact parent command, which includes this task's private launch path.
const stopRetainedTask = String.raw`
const { readFileSync } = require("node:fs");
const { createHash } = require("node:crypto");
const [pidFile, parentHash] = process.argv.slice(1);
const disappears = error => error.code === "ENOENT" || error.code === "ESRCH";
function identity(pid) {
  const stat = readFileSync("/proc/" + pid + "/stat", "utf8");
  const fields = stat.slice(stat.lastIndexOf(") ") + 2).split(/\s+/);
  return { parent: Number(fields[1]), birth: fields[19] };
}
async function stop() {
  const pid = Number(readFileSync(pidFile, "utf8").trim());
  if (!Number.isSafeInteger(pid) || pid <= 1) return;
  const original = identity(pid);
  if (original.parent <= 1) return;
  const wrapper = identity(original.parent);
  const args = readFileSync("/proc/" + original.parent + "/cmdline", "utf8").split("\0");
  if (args.pop() !== "" || createHash("sha256").update(JSON.stringify(args)).digest("hex") !== parentHash) return;
  function matches() {
    const now = identity(pid);
    return now.parent === original.parent && now.birth === original.birth &&
      identity(original.parent).birth === wrapper.birth;
  }
  if (!matches()) return;
  process.kill(pid, "SIGTERM");
  await new Promise(resolve => setTimeout(resolve, 2000));
  if (matches()) process.kill(pid, "SIGKILL");
}
stop().catch(error => { if (!disappears(error)) process.exitCode = 1; });
`;

function receiptBinding({ taskId, runOwner: originalOwner, containerId, imageId, execId, commandHash, workspacePath, headSha }: RetainedIntent): RetainedExecBinding {
  return { taskId, originalOwner, containerId, imageId, execId, commandHash, workspacePath, headSha };
}

function full(value: unknown, pattern: RegExp): value is string {
  return typeof value === "string" && pattern.test(value);
}

async function prepareSpool(workspaceRoot: string) {
  const uid = process.getuid?.();
  if (uid === undefined || !path.isAbsolute(workspaceRoot) || path.resolve(workspaceRoot) !== workspaceRoot) {
    throw new Error("Retained Docker receipt root is unavailable");
  }
  await mkdir(workspaceRoot, { recursive: true, mode: 0o700 });
  const parent = await lstat(workspaceRoot);
  if (!parent.isDirectory() || parent.uid !== uid || (parent.mode & 0o022) !== 0 || await realpath(workspaceRoot) !== workspaceRoot) {
    throw new Error("Retained Docker receipt parent is unsafe");
  }
  // Production Compose already persists the workspace root. Runner mounts
  // are per checkout. This reserved sibling is never passed to the container.
  const spool = path.join(workspaceRoot, spoolName);
  await mkdir(spool, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
  const entry = await lstat(spool);
  if (!entry.isDirectory() || entry.uid !== uid || (entry.mode & 0o777) !== 0o700 || await realpath(spool) !== spool) {
    throw new Error("Retained Docker receipt spool is unsafe");
  }
  return spool;
}

async function localEngineMatchesCli(): Promise<boolean> {
  const endpoint = `unix://${socket}`;
  try {
    if (!permitsDefaultLocalDockerEndpoint() || !(await lstat(socket)).isSocket()) return false;
    const read = async (args: string[]) => {
      const invoke = async () => (await readDockerCli("docker", args, { timeout: 3_000, maxBuffer: 64 * 1024 })).stdout.trim();
      return invoke().catch(() => invoke());
    };
    const context = await read(["context", "show"]);
    if (context !== "default" || await read(["context", "inspect", "--format", "{{.Endpoints.docker.Host}}", context]) !== endpoint) return false;
    // Do not load the hosted Engine with two simultaneous info requests.
    const cliId = await read(["info", "--format", "{{.ID}}"]);
    const socketId = await localPrivateDockerEngineId();
    return full(cliId, /^[a-zA-Z0-9:_-]{16,128}$/) && cliId === socketId;
  } catch {
    return false;
  }
}

/** Paired observer and reader for startup assembly with transactional
 * consumption. The caller must enable both paths together. */
export async function prepareDockerRetainedExecAssembly(input: {
  workspaceRoot: string;
  db: Pick<PrismaTaskStoreClient, "$queryRaw" | "$executeRaw" | "$transaction">;
}) {
  const { workspaceRoot, db } = input;
  if (!await localEngineMatchesCli()) return undefined;
  const spool = await prepareSpool(workspaceRoot).catch(() => undefined);
  if (!spool) return undefined;
  const engine = createLocalDockerControlledDriver(socket);
  const receipts = createRetainedExecReceipts(spool, engine, undefined, 2);

  // The original owner is stored inside the intent. A different current
  // owner may inspect it only after reclaiming the exact execution phase.
  async function readIntent(taskId: string, owner: string | undefined) {
    const [row] = await db.$queryRaw<Array<{
      intent: unknown; containerName: string; workspacePath: string; headSha: string; generation: number;
    }>>`
      SELECT "dockerRetainedExecutionJson" AS intent, "containerId" AS "containerName",
        "workspacePath", "headSha", COALESCE(generation, 1) AS generation
      FROM "Task" WHERE id = ${taskId} AND status = 'RUNNING' AND "workerPhase" = 'EXECUTING'
        AND trigger = 'SLASH_REVIEW' AND agent = 'codex' AND "mergeRequestIid" IS NOT NULL AND NOT "privateReviewQuestion"
        AND "payloadJson"#>>'{providerResolved,actual}' = 'copilot'
        AND ("payloadJson"->>'runnerRoute' = 'docker' OR NOT ("payloadJson" ? 'runnerRoute'))
        AND ("payloadJson"#>>'{runnerSandbox,backend}') IS DISTINCT FROM 'ax'
        AND NOT ("payloadJson" ? 'runnerControlledBackend' OR "payloadJson" ? 'runnerControlledStop')
        AND "runOwner" IS NOT NULL AND "runClaimUntil" > (clock_timestamp() AT TIME ZONE 'UTC')
        AND "runnerExecutionJson" IS NULL AND jsonb_typeof("dockerRetainedExecutionJson") = 'object'
        AND NOT ("dockerRetainedExecutionJson" ? 'consumed')
        AND "runOwner" = COALESCE(${owner ?? null}::text, "dockerRetainedExecutionJson"->>'runOwner')`;
    if (!row?.intent || typeof row.intent !== "object") return;
    const intent = row.intent as Partial<RetainedIntent>;
    if (intent.taskId !== taskId || typeof intent.runOwner !== "string" || !intent.runOwner ||
        !intent.containerName || intent.containerName !== row.containerName ||
        !full(intent.containerId, /^[a-f0-9]{64}$/) || !full(intent.imageId, /^sha256:[a-f0-9]{64}$/) ||
        !full(intent.execId, /^[a-f0-9]{64}$/) || !full(intent.commandHash, /^[a-f0-9]{64}$/) ||
        !full(intent.headSha, /^[a-f0-9]{40}$/) || intent.headSha !== row.headSha ||
        typeof intent.workspacePath !== "string" || intent.workspacePath !== row.workspacePath ||
        path.resolve(intent.workspacePath) !== intent.workspacePath || path.dirname(intent.workspacePath) !== workspaceRoot ||
        intent.workspacePath === spool) return;
    return { intent: intent as RetainedIntent, generation: row.generation };
  }

  const observe: ObserveBoundRetainedExec = observeRetainedExecReceipt(receipts, async identity => {
    const bound = await readIntent(identity.taskId, undefined);
    return bound && receiptBinding(bound.intent);
  });

  const captureSocket = path.join(spool, "capture.sock");
  const capture: BoundRetainedExecCapture = {
    async available() {
      return (await lstat(captureSocket).catch(() => undefined))?.isSocket() === true;
    },
    async run({ identity, prompt, redaction, signal, events }) {
      const bound = await readIntent(identity.taskId, undefined);
      if (!bound) throw new Error("Retained Docker capture has no live owner");
      const binding = receiptBinding(bound.intent);
      if (binding.execId !== identity.execId || binding.commandHash !== identity.commandHash ||
          binding.containerId !== identity.containerId || binding.imageId !== identity.imageId) {
        throw new Error("Retained Docker capture binding changed");
      }
      const decoder = createRetainedExecTextDecoder((source, text) => {
        if (source === "stdout") events.onStdout(text);
        else events.onStderr(text);
      });
      const exit = await captureRetainedExecThroughSocket(captureSocket, { binding, prompt, redaction }, signal,
        (source, bytes) => decoder.write(source, bytes));
      decoder.end();
      return exit;
    },
  };

  async function claimCapture(binding: RetainedExecBinding): Promise<boolean> {
    const bound = await readIntent(binding.taskId, undefined);
    if (!db.$executeRaw || !bound || !isDeepStrictEqual(binding, receiptBinding(bound.intent))) return false;
    const updated = await db.$executeRaw`UPDATE "Task"
      SET "dockerRetainedExecutionJson" = "dockerRetainedExecutionJson" || '{"captureDispatched":true}'::jsonb
      WHERE id = ${binding.taskId} AND status = 'RUNNING' AND "workerPhase" = 'EXECUTING'
        AND "runOwner" = ${binding.originalOwner} AND "runClaimUntil" > (clock_timestamp() AT TIME ZONE 'UTC')
        AND "dockerRetainedExecutionJson" = ${JSON.stringify(bound.intent)}::jsonb
        AND NOT ("dockerRetainedExecutionJson" ? 'captureDispatched')`;
    return updated === 1;
  }

  async function readTerminalBinding(taskId: string, originalOwner?: string, cancelledOnly = false): Promise<RetainedExecBinding | undefined> {
    const [row] = await db.$queryRaw<Array<{ intent: RetainedIntent }>>`
      SELECT "dockerRetainedExecutionJson" AS intent FROM "Task" WHERE id = ${taskId}
        AND status IN ('COMPLETED', 'COMPLETED_WITH_POLICY_VIOLATION', 'FAILED', 'FAILED_POLICY',
          'CANCELLED', 'SUPERSEDED', 'BLOCKED_AUTH', 'BLOCKED_CREDENTIAL_SCOPE')
        AND trigger = 'SLASH_REVIEW' AND agent = 'codex'
        AND (NOT ${cancelledOnly} OR status = 'CANCELLED')
        AND "dockerRetainedExecutionJson"->>'taskId' = ${taskId}
        AND (${originalOwner ?? null}::text IS NULL OR "dockerRetainedExecutionJson"->>'runOwner' = ${originalOwner ?? null}::text)
        AND "dockerRetainedExecutionJson" ? 'execId'`;
    if (row?.intent.taskId === taskId) return receiptBinding(row.intent);
  }

  async function cancelSavedRetainedExec(taskId: string) {
    const binding = await readTerminalBinding(taskId, undefined, true);
    if (!binding) return;
    const execution = await engine.inspectExec(binding.execId);
    if (!execution.Running) return;
    const container = await engine.inspectContainer(binding.containerId);
    if (execution.ID !== binding.execId || execution.ContainerID !== container.Id || container.Id !== binding.containerId ||
        container.Image !== binding.imageId ||
        retainedExecCommandHash([execution.ProcessConfig.entrypoint, ...execution.ProcessConfig.arguments]) !== binding.commandHash) {
      throw new Error("Cancelled Docker execution identity is unconfirmed");
    }
    const stop = await engine.createExec(binding.containerId,
      ["node", "-e", stopRetainedTask, runnerTaskPidFile(taskId), binding.commandHash], "/", false, true);
    await engine.runAttached(stop);
    if ((await engine.inspectExec(binding.execId)).Running) throw new Error("Cancelled Docker execution is still running");
  }

  const runner = new DockerAgentRunner(undefined, engine, observe, capture, cancelSavedRetainedExec);
  return {
    runner,
    async workspaceWriterStopped(intent: DockerRetainedExecutionIntent): Promise<boolean> {
      const { containerId, imageId, engineId, execId, commandHash } = intent;
      if (!full(containerId, /^[a-f0-9]{64}$/) || path.dirname(intent.workspacePath) !== workspaceRoot) return false;
      if (engineId !== undefined && engineId !== await localPrivateDockerEngineId()) return false;
      // A successful full-ID lookup distinguishes removal from an unavailable Docker socket.
      const { stdout } = await readDockerCli("docker", ["--host", `unix://${socket}`, "ps", "-aq", "--no-trunc",
        "--filter", `id=${containerId}`], { timeout: 3_000 });
      if (!stdout.trim()) {
        if (engineId) return true;
        // Older shared checkouts had no Engine ID. Require a local replacement on the same mount.
        if (intent.serverPublishedMr || execId || commandHash) return false;
        const replacement = await runner.containerLaunch(intent.containerName);
        return !!replacement?.containerId && replacement.containerId !== containerId &&
          replacement.mountSources?.includes(intent.workspacePath) === true;
      }
      if (stdout.trim() !== containerId) return false;
      const original = await engine.inspectContainer(containerId);
      if (original.Id !== containerId || original.Image !== imageId) return false;
      if (original.State.Running === false) return true;
      if (!engineId || !full(execId, /^[a-f0-9]{64}$/) || !full(commandHash, /^[a-f0-9]{64}$/)) return false;
      return await receipts.inspectExit(receiptBinding({ ...intent, execId, commandHash })) !== undefined;
    },
    async listenForCapture(signal: AbortSignal) {
      // Compose runs one capture process for this private spool. Unlink the
      // socket left behind if that service was stopped ungracefully.
      await unlink(captureSocket).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      const handler = retainedExecCaptureHandler({ engine, receipts, claim: claimCapture, signal });
      const server = createServer((request, response) => { void handler(request, response); });
      server.listen(captureSocket);
      await once(server, "listening");
      return server;
    },
    async containersPendingRecovery(): Promise<ReadonlySet<string>> {
      const rows = await db.$queryRaw<Array<{ containerName: string }>>`
        SELECT DISTINCT "containerId" AS "containerName" FROM "Task"
        WHERE status = 'RUNNING' AND "workerPhase" = 'EXECUTING'
          AND ((trigger = 'SLASH_REVIEW' AND agent = 'codex' AND NOT "privateReviewQuestion"
            AND "payloadJson"#>>'{providerResolved,actual}' = 'copilot')
            OR (trigger = 'MR_FIX_PLAN_APPROVED_IMPLEMENTATION' AND "dockerRetainedExecutionJson"->>'serverPublishedMr' = 'true'))
          AND "dockerRetainedExecutionJson"->>'taskId' = id
          AND "dockerRetainedExecutionJson"->>'containerName' = "containerId"
          AND "dockerRetainedExecutionJson"->>'headSha' = "headSha"
          AND "dockerRetainedExecutionJson"->>'execId' ~ '^[a-f0-9]{64}$'
          AND NOT ("dockerRetainedExecutionJson" ? 'consumed')`;
      return new Set(rows.map(({ containerName }) => containerName));
    },
    async releaseTerminal(taskId: string, originalOwner?: string): Promise<void> {
      const binding = await readTerminalBinding(taskId, originalOwner);
      if (binding) await receipts.remove(binding);
    },
    async reapTerminalReceipts(): Promise<void> {
      for await (const sealed of receipts.sealedBindings()) {
        const binding = await readTerminalBinding(sealed.taskId, sealed.originalOwner);
        if (binding && isDeepStrictEqual(sealed, binding)) await receipts.remove(binding);
      }
    },
    async recover(taskId: string, runOwner: string, signal: AbortSignal): Promise<ReviewExecutionReceiptResult> {
      signal.throwIfAborted();
      const bound = await readIntent(taskId, runOwner);
      if (!bound) return "fenced";
      const { intent, generation } = bound;
      const completedAt = (await databaseClock(db)).toISOString();
      let receiptDigest: string | undefined;
      const result = await consumeRetainedExecReceipt({
        db, receipts, intent, runOwner, apply: async (_tx, output) => { receiptDigest = output.receiptDigest; },
        // This reader accepts only a version-two receipt sealed by the original owner.
        redactor: inertSecretRedactor,
        finalizeReview: { status: "FROM_EXIT", generation, completedAt },
        assertHeld: async () => {
          signal.throwIfAborted();
          if (!isDeepStrictEqual(await readIntent(taskId, runOwner), bound)) {
            throw new Error("Retained Docker execution claim or binding changed");
          }
        },
      });
      if (typeof result === "object") {
        await receipts.remove(receiptBinding(intent)).catch(() => undefined);
        return { ...result, receiptDigest };
      }
      return result;
    },
  };
}
