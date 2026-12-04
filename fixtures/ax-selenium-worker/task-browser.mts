import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import type { Task } from "../../packages/shared/src/index.ts";
import type { AxGuestClient } from "../../packages/runner/src/ax/guest.ts";
import type { ControlledRuntimeRecord } from "../../apps/server/src/task-control-types.ts";

export async function runTaskBrowser(input: {
  guest: Pick<AxGuestClient, "startProcess" | "getProcess" | "followProcess">;
  readTask: () => Promise<Task | undefined | null>;
  task: Task;
  broker: string;
  page: string;
  mode: "open" | "close";
}): Promise<{ session?: string; screenshot?: true; closed?: true }> {
  const { guest, task, readTask } = input;
  const checkpoint = task.runnerExecution as (Task["runnerExecution"] & { controlledRuntime?: ControlledRuntimeRecord }) | undefined;
  assert(task.status === "RUNNING" && task.runOwner && checkpoint?.backend === "ax");
  assert(checkpoint.phase === "running" && checkpoint.processId, "Synthetic helper requires a real running process");
  const runtime = checkpoint.controlledRuntime;
  const workspace = runtime?.plan.launch.cwd ?? task.workspacePath;
  const reference = checkpoint.execution.task;
  assert(workspace?.startsWith("/workspace/"));
  const process = await guest.getProcess(reference, checkpoint.processId, AbortSignal.timeout(2_000));
  assert(process.processId === checkpoint.processId && process.state === "PROCESS_STATE_RUNNING");
  const birth = runtime?.frozen?.nativeBirth;
  const role = runtime?.isolationRoles?.native;
  // Controlled AX has the durable native process birth. The ordinary launch
  // needs its own equivalent receipt before it can use this fixture helper.
  assert(runtime?.phase === "running" && birth?.platform === "linux" && role &&
    role.pid === birth.pid && isDeepStrictEqual(role.birth, birth), "Native process birth is unconfirmed");
  const current = await readTask();
  assert(current?.runOwner === task.runOwner && current.runnerExecution?.phase === "running" &&
    current.runnerExecution.processId === checkpoint.processId &&
    isDeepStrictEqual(current.runnerExecution.execution, checkpoint.execution));
  const helper = await readFile(new URL("./browser-agent.mjs", import.meta.url), "utf8");
  const launched = await guest.startProcess(reference, {
    command: ["/usr/local/bin/node", "--input-type=module", "-e", helper, String(birth.pid), birth.startTicks!,
      birth.bootId!, workspace, checkpoint.execution.directory, input.broker, input.page, input.mode],
    cwd: workspace, timeoutMs: 25_000,
  }, AbortSignal.timeout(5_000));
  let stdout = "";
  const done = await guest.followProcess(reference, launched.processId, {
    timeoutMs: 26_000,
    signal: AbortSignal.timeout(26_000),
    onOutput(source, data) {
      if (source !== "stdout" || stdout.length + data.length > 4096) throw new Error("Unexpected synthetic browser output");
      stdout += data.toString("utf8");
    },
  });
  assert.equal(done.process.processId, launched.processId);
  assert.equal(done.process.state, "PROCESS_STATE_EXITED");
  assert.equal(done.process.exitCode, 0);
  return JSON.parse(stdout);
}
