/**
 * Phase 2 2.3-5b: the AX workspace operation "installInputs" — an agent's input files, first written through the Guest
 * into a private staging directory outside every repository, then installed into the task's workspace by the
 * in-sandbox command with the same code the Docker side uses (agent-input-writer.ts: no symlink followed, removals
 * first, the directory's top level kept out of git). Pure checks only, shared by the server (before it writes or
 * uploads anything) and the in-sandbox command (before it reads or writes anything), so neither trusts the other.
 */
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
}

/** Throws unless the total size of the staged contents fits. */
export function assertAxInputSize(totalBytes: number): void {
  if (!Number.isSafeInteger(totalBytes) || totalBytes < 0 || totalBytes > AX_INPUT_MAX_TOTAL_BYTES) {
    throw new Error("AX agent inputs exceed the transfer budget");
  }
}
