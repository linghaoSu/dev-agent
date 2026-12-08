import { Duplex, PassThrough, Readable, Writable } from "node:stream";
import type { PrismaClient } from "@prisma/client";
import type { AxClient } from "@ci-agent/runner/src/ax/client.ts";
import { AX_CODEX_CREDENTIAL_EXECUTOR_RELAY_PORT, AX_CODEX_WORKSPACE_RELAY_PORT } from "@ci-agent/runner/src/ax/execution.ts";
import type { AxGuestClient } from "@ci-agent/runner/src/ax/guest.ts";
import { verifyAxRunningCredentialGuest } from "./credential-guest.ts";
import { assertAxSessionSandbox, lockOwnedAxSessionRuntime, readAxSessionCheckpoint } from "./runtime.ts";

const frameBytes = 24 * 1024;
const lineLimit = Math.ceil(frameBytes / 3) * 4 + 8;
const executable = "/opt/ci-agent/ax-codex-session-relay.mjs";

type GuestRelayInputs = {
  db: PrismaClient;
  claim: { taskId: string; sessionId: string; gitlabUserId: number; runOwner: string };
  guest: Pick<AxGuestClient, "startProcess" | "followProcess" | "writeProcessInput" | "stopProcess">;
  client: Pick<AxClient, "getTask" | "verifyRunningPinnedActor">;
  timeoutMs: number;
  signal: AbortSignal;
};
type GuestRelayEndpoint = { role: "workspace" | "app-server" | "executor-listener" } |
  { role: "workspace-executor"; workspace: string };

/** Open one byte stream via a loopback-only endpoint for an owned Session Guest. */
export async function startAxCodexGuestRelay(input: GuestRelayInputs & GuestRelayEndpoint) {
  const { db, claim, guest, role } = input;
  const lifecycle = new AbortController();
  const signal = AbortSignal.any([input.signal, lifecycle.signal]);
  signal.throwIfAborted();
  const readOwned = () => db.$transaction(async tx => {
    const { runtime, session } = await lockOwnedAxSessionRuntime(tx, claim, true);
    if (input.role === "workspace-executor" && input.workspace !== session.workspacePath) {
      throw new Error("AX Codex executor workspace does not belong to the Session");
    }
    return readAxSessionCheckpoint(runtime.checkpointJson);
  });
  const initial = await readOwned();
  const paired = initial.credentialGuest;
  if (paired?.phase !== "ready") throw new Error("AX Codex session Guest pair is unavailable");
  const appServer = paired.appServer;
  if (role === "app-server" && appServer?.phase !== "running") throw new Error("AX Codex session app-server is unavailable");
  const workspaceRole = role === "workspace" || role === "workspace-executor";
  if (workspaceRole) {
    if (!initial.borrowedWorkspace?.actorUid || initial.borrowedWorkspace.retirement || !initial.sandboxImage) {
      throw new Error("AX Codex Workspace relay requires its saved Actor");
    }
    const native = await input.client.getTask(initial.execution.task, signal);
    assertAxSessionSandbox(native, initial, { image: initial.sandboxImage });
    if (!await input.client.verifyRunningPinnedActor(native!, signal)) throw new Error("AX Codex Workspace relay Actor changed");
  } else {
    await verifyAxRunningCredentialGuest(input.client, paired, signal);
  }
  await readOwned();
  const task = workspaceRole ? initial.execution.task : paired.task;
  const port = role === "workspace" ? AX_CODEX_WORKSPACE_RELAY_PORT
    : role === "executor-listener" ? AX_CODEX_CREDENTIAL_EXECUTOR_RELAY_PORT : undefined;
  const argument = input.role === "workspace-executor" ? input.workspace
    : port === undefined ? appServer!.execution.executionId : String(port);
  const readyLine = port === undefined ? "ready connected" : `ready ${port}`;
  const child = await guest.startProcess(task, {
    command: ["node", executable, role, argument], cwd: "/workspace", stdin: true, timeoutMs: input.timeoutMs,
  }, signal);
  const output = new PassThrough();
  let closePromise: Promise<void> | undefined;
  const close = () => closePromise ??= (async () => {
    input.signal.removeEventListener("abort", cleanup);
    lifecycle.abort();
    output.destroy();
    await guest.stopProcess(task, child.processId);
  })();
  const cleanup = () => { void close().catch(() => {}); };
  input.signal.addEventListener("abort", cleanup, { once: true });
  if (input.signal.aborted) cleanup();
  let ready = false;
  let ended = false;
  let pending = "";
  let resolveReady!: () => void;
  let rejectReady!: (reason: unknown) => void;
  const readiness = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
  // A still-pending Guest start can outlive the browser's startup request.
  const abort = () => rejectReady(new Error("AX Codex session relay stopped during startup"));
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  const following = guest.followProcess(task, child.processId, { timeoutMs: input.timeoutMs, signal,
    async onOutput(source, data) {
      if (source !== "stdout") return;
      pending += data.toString("latin1");
      let newline;
      while ((newline = pending.indexOf("\n")) >= 0) {
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        if (!ready) {
          if (line !== readyLine) {
            throw new Error("AX Codex session relay readiness is invalid");
          }
          ready = true;
          resolveReady();
          continue;
        }
        if (ended || line.length > lineLimit) throw new Error("AX Codex session relay sent an invalid frame");
        if (line === "end") {
          ended = true;
          output.end();
          continue;
        }
        if (!line.startsWith("data ")) throw new Error("AX Codex session relay sent an invalid frame");
        const base64 = line.slice(5);
        const bytes = Buffer.from(base64, "base64");
        if (!bytes.length || bytes.length > frameBytes || bytes.toString("base64") !== base64) {
          throw new Error("AX Codex session relay sent an invalid frame");
        }
        await new Promise<void>((resolve, reject) => output.write(bytes, error => error ? reject(error) : resolve()));
      }
      if (pending.length > lineLimit) throw new Error("AX Codex session relay frame exceeded its limit");
    },
  });
  const sink = new Writable({
    write(chunk: Buffer, _encoding, done) {
      void (async () => {
        for (let offset = 0; offset < chunk.length; offset += frameBytes) {
          const base64 = chunk.subarray(offset, offset + frameBytes).toString("base64");
          await guest.writeProcessInput(task, child.processId, `data ${base64}\n`, { signal });
        }
      })().then(() => done(), done);
    },
    final(done) {
      void guest.writeProcessInput(task, child.processId, "end\n", { close: true, signal }).then(() => done(), done);
    },
  });
  const stream = Duplex.fromWeb({ readable: Readable.toWeb(output), writable: Writable.toWeb(sink) }, { allowHalfOpen: true });
  // Dependents can subscribe to errors after the readiness promise resolves.
  stream.on("error", () => {});
  stream.once("close", cleanup);
  void following.then(({ process }) => {
    if (!ready) rejectReady(new Error("AX Codex session relay exited before readiness"));
    else if (!ended || pending.length || process.exitCode !== 0) stream.destroy(new Error("AX Codex session relay ended unexpectedly"));
  }, () => {
    rejectReady(new Error("AX Codex session relay could not be observed"));
    if (!signal.aborted) stream.destroy(new Error("AX Codex session relay could not be observed"));
  });
  try {
    await readiness;
    signal.throwIfAborted();
    return { port, stream, close };
  } catch (error) {
    await close().catch(() => {});
    throw error;
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

/** The credential Guest owns the listener. Native commands run in the workspace Guest. */
export async function startAxCodexWorkspaceExecutorRelay(input: GuestRelayInputs & { workspace: string }) {
  const credential = await startAxCodexGuestRelay({ ...input, role: "executor-listener" });
  try {
    const workspace = await startAxCodexGuestRelay({ ...input, role: "workspace-executor" });
    let closing: Promise<unknown> | undefined;
    const close = () => closing ??= Promise.all([credential.close(), workspace.close()]);
    const closeBoth = () => { void close().catch(() => {}); };
    credential.stream.once("close", closeBoth).once("error", closeBoth);
    workspace.stream.once("close", closeBoth).once("error", closeBoth);
    if (credential.stream.destroyed || workspace.stream.destroyed || input.signal.aborted) {
      await close();
      throw new Error("AX Codex workspace executor relay closed during startup");
    }
    credential.stream.pipe(workspace.stream).pipe(credential.stream);
    return { close };
  } catch (error) {
    await credential.close().catch(() => {});
    throw error;
  }
}
