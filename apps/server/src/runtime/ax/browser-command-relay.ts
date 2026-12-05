import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { AxTaskRef } from "@ci-agent/runner/src/ax/client.ts";
import type { AxGuestClient } from "@ci-agent/runner/src/ax/guest.ts";
import { taskAxSandboxRef } from "../../ax-task-sandbox.ts";
import { activePlaywrightPreviewLease, type PlaywrightPreviewLease } from "../../ports/playwright-preview.ts";
import type { TaskStore } from "../../store.ts";
import { axBrowserPublisherRefForRun } from "./browser-publisher.ts";

const commandProgram = ["/usr/local/bin/node", "/opt/ci-agent/playwright-ax-command-bridge.mjs"];
const maxCommandBytes = 40_960;
const maxReplyBytes = 256 * 1024;
const commandTimeoutMs = 80_000;

type RelayGuest = Pick<AxGuestClient, "startProcess" | "followProcess" | "writeProcessInput" | "stopProcess">;

export async function startAxBrowserCommandRelay(input: {
  store: Pick<TaskStore, "getTask">;
  guest: RelayGuest;
  lease: PlaywrightPreviewLease;
  agent: AxTaskRef;
  publisher: AxTaskRef;
  publisherEnv: Record<string, string>;
  timeoutMs: number;
  signal?: AbortSignal;
  recovery?: { processId: string; runOwner: string };
}): Promise<{ processId: string; env: Record<string, string>; detach(): void; close(): Promise<void> }> {
  const { store, guest, lease, agent, publisher, publisherEnv, timeoutMs, signal, recovery } = input;
  await requireCurrentRun();
  const agentEnv = { CI_AGENT_PLAYWRIGHT_TASK: lease.taskId, CI_AGENT_PLAYWRIGHT_TOKEN: randomBytes(32).toString("hex") };
  const processId = recovery?.processId ?? (await guest.startProcess(agent, {
    command: [...commandProgram, "agent"], cwd: "/workspace", env: agentEnv, stdin: true, timeoutMs,
  }, signal)).processId;
  const follow = new AbortController();
  const activeSignal = signal ? AbortSignal.any([signal, follow.signal]) : follow.signal;
  const resume = recovery && randomBytes(16).toString("hex");
  let resolveSocket!: (path: string) => void;
  let rejectSocket!: (error: unknown) => void;
  const readySocket = new Promise<string>((resolve, reject) => {
    resolveSocket = resolve;
    rejectSocket = reject;
  });
  let pending = Buffer.alloc(0);
  let started = false;
  const following = guest.followProcess(agent, processId, {
    timeoutMs, signal: follow.signal,
    async onOutput(source, bytes) {
      if (source !== "stdout") return;
      pending = Buffer.concat([pending, bytes]);
      let newline: number;
      while ((newline = pending.indexOf(10)) !== -1) {
        const line = pending.subarray(0, newline);
        pending = pending.subarray(newline + 1);
        if (line.length > maxCommandBytes) throw new Error("AX browser command exceeded its size limit");
        const message = JSON.parse(line.toString("utf8"));
        if (!started) {
          if (resume) {
            if (message.resume !== resume) continue;
            started = true;
            resolveSocket("");
            if (message.command) await dispatch(message.command);
            continue;
          }
          const { socketPath } = message;
          if (typeof socketPath !== "string" || !/^\/tmp\/ax-browser-[A-Za-z0-9]+\/browser\.sock$/.test(socketPath)) {
            throw new Error("AX browser relay returned an invalid socket");
          }
          started = true;
          resolveSocket(socketPath);
          continue;
        }
        if (message.sequence !== undefined) await dispatch(message);
      }
      if (pending.length > maxCommandBytes) throw new Error("AX browser command exceeded its size limit");
    },
  });
  void following.then(() => rejectSocket(new Error("AX browser relay exited before readiness")), rejectSocket);
  try {
    if (resume) await guest.writeProcessInput(agent, processId, JSON.stringify({ resume }) + "\n", { signal });
    const socketPath = await Promise.race([
      readySocket,
      delay(30_000, undefined, { ref: false, signal }).then(() => {
        throw new Error("AX browser command relay did not become ready");
      }),
    ]);
    return {
      processId,
      env: recovery ? {} : { ...agentEnv, CI_AGENT_PLAYWRIGHT_SOCKET: socketPath },
      detach: () => follow.abort(),
      async close() {
        await guest.writeProcessInput(agent, processId, "", { close: true });
        const { process } = await following;
        if (process.exitCode !== 0) throw new Error("AX browser relay did not confirm shutdown");
      },
    };
  } catch (error) {
    follow.abort();
    if (!recovery) await guest.stopProcess(agent, processId).catch(() => undefined);
    throw error;
  }

  async function dispatch(command: { sequence: number }) {
    await requireCurrentRun();
    const reply = await forwardBrowserCommand(guest, publisher, publisherEnv, Buffer.from(JSON.stringify(command)), activeSignal);
    await requireCurrentRun();
    await guest.writeProcessInput(agent, processId, JSON.stringify({ sequence: command.sequence, reply }) + "\n", { signal: activeSignal });
  }

  async function requireCurrentRun() {
    signal?.throwIfAborted();
    const task = await store.getTask(lease.taskId);
    const current = task && activePlaywrightPreviewLease(task);
    const bound = task && axBrowserPublisherRefForRun(task, lease);
    if (!task || !current || current.generation !== lease.generation || current.runOwner !== (recovery?.runOwner ?? lease.runOwner) ||
        !bound || bound.name !== publisher.name || bound.atespace !== publisher.atespace) {
      throw new Error("AX browser command lost its owning run");
    }
    const sandbox = taskAxSandboxRef(task);
    if (sandbox.name !== agent.name || sandbox.atespace !== agent.atespace) {
      throw new Error("AX browser relay does not match its agent sandbox");
    }
  }
}

async function forwardBrowserCommand(
  guest: RelayGuest, publisher: AxTaskRef, env: Record<string, string>, line: Buffer, signal?: AbortSignal,
): Promise<unknown> {
  const { processId } = await guest.startProcess(publisher, {
    command: [...commandProgram, "publisher"], cwd: "/workspace", env, stdin: true, timeoutMs: commandTimeoutMs,
  }, signal);
  await guest.writeProcessInput(publisher, processId, line, { close: true, signal });
  const output: Buffer[] = [];
  let size = 0;
  const { process } = await guest.followProcess(publisher, processId, { timeoutMs: commandTimeoutMs, signal,
    onOutput(stream, bytes) {
      if (stream !== "stdout") return;
      size += bytes.length;
      if (size > maxReplyBytes) throw new Error("AX browser reply exceeded its size limit");
      output.push(bytes);
    },
  });
  if (process.exitCode !== 0) throw new Error("AX browser command transport failed");
  return JSON.parse(Buffer.concat(output, size).toString("utf8"));
}
