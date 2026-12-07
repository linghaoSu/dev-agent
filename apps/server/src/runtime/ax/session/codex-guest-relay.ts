import { Duplex, PassThrough, Readable, Writable } from "node:stream";
import type { PrismaClient } from "@prisma/client";
import type { AxGuestClient } from "@ci-agent/runner/src/ax/guest.ts";
import type { AxSubstrateReader } from "@ci-agent/runner/src/ax/substrate-read.ts";
import { assertAxCredentialGuestActor } from "./credential-guest.ts";
import { ownedAxSessionRuntime, readAxSessionCheckpoint } from "./runtime.ts";

const frameBytes = 24 * 1024;
const lineLimit = Math.ceil(frameBytes / 3) * 4 + 8;
const executable = "/opt/ci-agent/ax-codex-session-relay.mjs";

/** Open one byte stream via the fixed local relay for an owned Session Guest. */
export async function startAxCodexGuestRelay(input: {
  db: PrismaClient;
  claim: { taskId: string; sessionId: string; gitlabUserId: number; runOwner: string };
  guest: Pick<AxGuestClient, "startProcess" | "followProcess" | "writeProcessInput" | "stopProcess">;
  substrate: Pick<AxSubstrateReader, "getActor">;
  role: "workspace" | "app-server";
  timeoutMs: number;
  signal: AbortSignal;
}) {
  const { db, claim, guest, role } = input;
  const lifecycle = new AbortController();
  const signal = AbortSignal.any([input.signal, lifecycle.signal]);
  signal.throwIfAborted();
  const initial = readAxSessionCheckpoint((await ownedAxSessionRuntime(db, claim, true)).checkpointJson);
  const paired = initial.credentialGuest;
  if (paired?.phase !== "ready") throw new Error("AX Codex session Guest pair is unavailable");
  const appServer = paired.appServer;
  if (role === "app-server" && appServer?.phase !== "running") throw new Error("AX Codex session app-server is unavailable");
  await assertAxCredentialGuestActor(paired, input.substrate, signal);
  await ownedAxSessionRuntime(db, claim, true);
  const task = role === "workspace" ? initial.execution.task : paired.task;
  const argument = role === "workspace" ? "0" : appServer!.execution.executionId;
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
  let resolvePort!: (value: number | undefined) => void;
  let rejectPort!: (reason: unknown) => void;
  const port = new Promise<number | undefined>((resolve, reject) => { resolvePort = resolve; rejectPort = reject; });
  // A still-pending Guest start can outlive the browser's startup request.
  const abort = () => rejectPort(new Error("AX Codex session relay stopped during startup"));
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
          const match = /^ready ([1-9][0-9]{0,4})$/.exec(line);
          const workspacePort = match && Number(match[1]);
          if (role === "workspace" ? !workspacePort || workspacePort > 65_535 : line !== "ready connected") {
            throw new Error("AX Codex session relay readiness is invalid");
          }
          ready = true;
          resolvePort(workspacePort || undefined);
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
    if (!ready) rejectPort(new Error("AX Codex session relay exited before readiness"));
    else if (!ended || pending.length || process.exitCode !== 0) stream.destroy(new Error("AX Codex session relay ended unexpectedly"));
  }, () => {
    rejectPort(new Error("AX Codex session relay could not be observed"));
    if (!signal.aborted) stream.destroy(new Error("AX Codex session relay could not be observed"));
  });
  try {
    const relayPort = await port;
    signal.throwIfAborted();
    return { port: relayPort, stream, close };
  } catch (error) {
    await close().catch(() => {});
    throw error;
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
