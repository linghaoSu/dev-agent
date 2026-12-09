import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import type { Task } from "../packages/shared/src/types.ts";
import { startAxBrowserCommandRelay } from "../apps/server/src/runtime/ax/browser-command-relay.ts";

type RelayInput = Parameters<typeof startAxBrowserCommandRelay>[0];

async function startRelay(process: Awaited<ReturnType<RelayInput["guest"]["startProcess"]>>) {
  const lease = { taskId: "browser-task", generation: 1, runOwner: "worker" };
  const image = `example.test/runner@sha256:${"a".repeat(64)}`;
  const atespace = "test-space";
  const digest = (text: string) => createHash("sha256").update(text).digest("hex");
  const agent = { atespace, name: `ci-agent-${digest(lease.taskId).slice(0, 40)}` };
  const publisher = { atespace, name: `ci-agent-browser-${digest(JSON.stringify([lease.taskId, lease.generation, lease.runOwner])).slice(0, 32)}` };
  const task: Task = {
    id: lease.taskId, generation: lease.generation, runOwner: lease.runOwner,
    runClaimUntil: new Date(Date.now() + 60_000).toISOString(),
    status: "RUNNING", agent: "codex", trigger: "ISSUE_PLAN_APPROVED_IMPLEMENTATION",
    project: { id: 1, pathWithNamespace: "test/project" }, dedupeKey: lease.taskId,
    createdAt: new Date().toISOString(),
    payload: {
      runnerSandbox: { ...agent, version: 1, backend: "ax", image },
      axBrowserPublisher: { ...lease, ref: publisher, image, ready: true },
    },
  };
  const relayId = "original-relay";
  let closeInput!: () => void;
  const eof = new Promise<void>(resolve => { closeInput = resolve; });
  const writeProcessInput = vi.fn<RelayInput["guest"]["writeProcessInput"]>(async () => { closeInput(); });
  const relay = await startAxBrowserCommandRelay({
    store: { getTask: async () => task },
    lease, agent, publisher, publisherEnv: {}, timeoutMs: 60_000,
    guest: {
      startProcess: async () => ({ processId: relayId, state: "PROCESS_STATE_RUNNING", exitCode: 0 }),
      async followProcess(_ref, _processId, options) {
        const bytes = Buffer.from('{"socketPath":"/tmp/ax-browser-fixture/browser.sock"}\n');
        const offsets = { stdout: bytes.length, stderr: 0 };
        await options.onOutput?.("stdout", bytes, offsets);
        await eof;
        return { process, offsets };
      },
      writeProcessInput,
      stopProcess: vi.fn(),
    },
  });
  return { relay, agent, relayId, writeProcessInput };
}

it("confirms ordinary browser relay shutdown when the original process exited nonzero", async () => {
  const { relay, agent, relayId, writeProcessInput } = await startRelay({
    processId: "original-relay", state: "PROCESS_STATE_EXITED", exitCode: 137,
  });

  await expect(relay.close()).resolves.toBeUndefined();
  expect(writeProcessInput).toHaveBeenCalledWith(agent, relayId, "", { close: true });
});

it.each([
  { processId: "other-relay", state: "PROCESS_STATE_EXITED" as const, exitCode: 0 },
  { processId: "original-relay", state: "PROCESS_STATE_RUNNING" as const, exitCode: 0 },
])("rejects a stop receipt for $processId in $state", async process => {
  const { relay } = await startRelay(process);

  await expect(relay.close()).rejects.toThrow("AX browser relay did not confirm shutdown");
});
