/**
 * Phase 2 2.3-5b: the AX workspace operation "installInputs" — an agent's input files, first written through the Guest
 * into a private staging directory outside every repository, then installed into the task's workspace by the
 * in-sandbox command with the same code the Docker side uses (agent-input-writer.ts: no symlink followed, removals
 * first, the directory's top level kept out of git). Pure checks only, shared by the server (before it writes or
 * uploads anything) and the in-sandbox command (before it reads or writes anything), so neither trusts the other.
 */
import { createHash } from "node:crypto";
import type { Task } from "@ci-agent/shared";

import { CHANGE_NOTICE_INPUT_FILE, PROFILE_HARVEST_INPUT_FILE } from "../../../ports/project-platform-input.ts";

export const AX_PLATFORM_INPUT_DIRECTORY = "inputs";
export type AxPlatformInputTrigger = "PROFILE_HARVEST" | "PROFILE_CHANGE_NOTICE";

export function axPlatformInputFile(trigger: unknown): string | undefined {
  if (trigger === "PROFILE_HARVEST") return PROFILE_HARVEST_INPUT_FILE;
  if (trigger === "PROFILE_CHANGE_NOTICE") return CHANGE_NOTICE_INPUT_FILE;
}

export function axPlatformInputWorkspacePath(root: string, taskId: string): string {
  return `${root}/repositories/platform-input-${createHash("sha256").update(taskId).digest("hex")}`;
}

export function axPlatformInputExecutionPrefix(taskId: string, trigger: AxPlatformInputTrigger): string {
  const scope = createHash("sha256").update(JSON.stringify([taskId, trigger])).digest("hex").slice(0, 16);
  return `ws-platform-input-${scope}-`;
}

export function axPlatformInputExecutionId(taskId: string, trigger: AxPlatformInputTrigger, preparation: string, digest: string): string {
  const origin = createHash("sha256").update(preparation).digest("hex").slice(0, 24);
  return `${axPlatformInputExecutionPrefix(taskId, trigger)}${origin}-${digest}`;
}

export function axPlatformPreparationMatches(task: Task, root: string, trigger: AxPlatformInputTrigger, preparation: string): boolean {
  return task.trigger === trigger && !task.mergeRequest && !task.issue && task.workspacePath === axPlatformInputWorkspacePath(root, task.id) &&
    task.runnerExecution?.phase === "exited" && task.runnerExecution.exitCode === 0 && task.runnerExecution.execution.executionId === preparation;
}

export const AX_INPUT_STAGING_DIRECTORY = "state/.ci-agent/input-staging";
export const AX_INPUT_MAX_FILES = 32;
export const AX_INPUT_MAX_TOTAL_BYTES = 64 * 1024 * 1024;

export interface AxInstallInputsOperation {
  kind: "installInputs";
  /** The task's own repository, a direct child of `<root>/repositories`. */
  workspacePath: string;
  /** Where in the workspace the files go: relative, `/`-separated, plain segments only. */
  directory: string;
  /** `<root>/state/.ci-agent/input-staging/<id>`: where the server staged the files, removed once installed. */
  staging: string;
  /** The staged files, installed under the same names. */
  files: string[];
  /** Names removed from `directory` before the files are written. */
  remove: string[];
  /** Platform inputs use their own scratch workspace, separate from every checkout. */
  platform?: { taskId: string; trigger: AxPlatformInputTrigger; preparation: string; inputSha256: string };
}

const SEGMENT = /^[A-Za-z0-9_.-]{1,128}$/;
const plain = (value: unknown): value is string => typeof value === "string" && SEGMENT.test(value) && value !== "." && value !== "..";

/** Throws unless the operation names a safe directory, safe file names and a staging directory under `root`. */
export function assertAxInstallInputs(operation: AxInstallInputsOperation, root: string): void {
  const segments = typeof operation?.directory === "string" ? operation.directory.split("/") : [];
  const names = [...(Array.isArray(operation?.files) ? operation.files : []), ...(Array.isArray(operation?.remove) ? operation.remove : [])];
  const stagingPrefix = `${root}/${AX_INPUT_STAGING_DIRECTORY}/`;
  if (!operation || operation.kind !== "installInputs" ||
      segments.length < 1 || segments.length > 8 || !segments.every(plain) ||
      !Array.isArray(operation.files) || operation.files.length < 1 || operation.files.length > AX_INPUT_MAX_FILES ||
      !Array.isArray(operation.remove) || operation.remove.length > AX_INPUT_MAX_FILES ||
      !names.every(plain) || new Set(operation.files).size !== operation.files.length || new Set(operation.remove).size !== operation.remove.length ||
      typeof operation.staging !== "string" || !operation.staging.startsWith(stagingPrefix) ||
      !/^[a-f0-9]{32}$/.test(operation.staging.slice(stagingPrefix.length))) {
    throw new Error("Invalid AX agent input installation");
  }
  if (operation.platform !== undefined) {
    const platform = operation.platform;
    const file = axPlatformInputFile(platform?.trigger);
    if (!platform || !plain(platform.taskId) || !plain(platform.preparation) || !/^[a-f0-9]{64}$/.test(platform.inputSha256) ||
        !file || operation.workspacePath !== axPlatformInputWorkspacePath(root, platform.taskId) ||
        operation.directory !== AX_PLATFORM_INPUT_DIRECTORY || operation.files.length !== 1 || operation.files[0] !== file || operation.remove.length) {
      throw new Error("Invalid AX project platform input installation");
    }
  }
}

/** Throws unless the total size of the staged contents fits. */
export function assertAxInputSize(totalBytes: number): void {
  if (!Number.isSafeInteger(totalBytes) || totalBytes < 0 || totalBytes > AX_INPUT_MAX_TOTAL_BYTES) {
    throw new Error("AX agent inputs exceed the transfer budget");
  }
}
