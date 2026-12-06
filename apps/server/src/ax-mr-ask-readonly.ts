import { createHash } from "node:crypto";
import type { AxTaskRef } from "@ci-agent/runner/src/ax/client.ts";
import type { AxGuestClient } from "@ci-agent/runner/src/ax/guest.ts";
import { AX_WORKSPACE_ROOT } from "./runtime/ax/workspace/ax-workspace.ts";

const INITIALIZE = `
const { mkdirSync, realpathSync, readdirSync } = require("node:fs");
const directory = process.argv[1];
mkdirSync(directory, { mode: 0o700, recursive: true });
if (realpathSync(directory) !== directory || readdirSync(directory).length) {
  throw new Error("AX question needs its own empty workspace");
}
`;

/** Only the bound fresh Actor is passed here; setup uses neither git nor credentials. */
export async function createAxMrAskWorkspace(input: {
  taskId: string; taskRef: AxTaskRef;
  guest: Pick<AxGuestClient, "startProcess" | "followProcess">;
  signal?: AbortSignal;
}): Promise<string> {
  const { guest, taskRef, signal } = input;
  signal?.throwIfAborted();
  const workspace = `${AX_WORKSPACE_ROOT}/repositories/ask-${createHash("sha256").update(input.taskId).digest("hex")}`;
  const setup = await guest.startProcess(taskRef, {
    command: ["node", "-e", INITIALIZE, workspace], cwd: "/workspace", timeoutMs: 10_000,
  }, signal);
  const exit = await guest.followProcess(taskRef, setup.processId, { timeoutMs: 10_000, signal });
  signal?.throwIfAborted();
  if (exit.process.exitCode !== 0) {
    throw new Error("AX question workspace was not initialized");
  }
  return workspace;
}
