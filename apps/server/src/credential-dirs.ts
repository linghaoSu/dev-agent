import path from "node:path";

import type { AppConfig } from "./config.ts";

/**
 * Per-credential storage directories: every credential owns one directory on
 * the host, mounted into a runner only for the tasks allowed to use it. This
 * module resolves paths only — nothing here reads or writes the filesystem.
 */

/** Fallback for `CREDENTIALS_ROOT`, shared with `loadConfig`. */
export const DEFAULT_CREDENTIALS_ROOT = "/run/secrets/credentials";

/** cuid satisfies this; anything that could escape the root does not. */
const STORAGE_DIR_PATTERN = /^[A-Za-z0-9_-]+$/;

export class InvalidCredentialStorageDirError extends Error {}

/**
 * Validates a credential directory name (= `AgentCredential.storageDir`) with a
 * whitelist rather than a blacklist, so `.`, `..`, `a/b`, `a\b` and the empty
 * string all fall outside it. Returns the input unchanged — callers must not
 * rely on any trimming or normalisation.
 */
export function assertCredentialStorageDir(storageDir: string): string {
  if (!STORAGE_DIR_PATTERN.test(storageDir)) {
    throw new InvalidCredentialStorageDirError(`invalid credential storage dir: ${JSON.stringify(storageDir)}`);
  }
  return storageDir;
}

/** Path the server process reads and writes. */
export function credentialServerDir(
  config: Pick<AppConfig, "credentialsRoot">,
  storageDir: string,
): string {
  assertCredentialStorageDir(storageDir);
  return path.join(config.credentialsRoot ?? DEFAULT_CREDENTIALS_ROOT, storageDir);
}

/**
 * Path on the deployment host, destined for `docker run -v`, so it is joined
 * with POSIX separators regardless of where the server itself runs.
 *
 * `undefined` means this deployment has no `CREDENTIALS_ROOT_HOST` — same
 * shape as an unset `codexHomeHost`; whether that skips the mount or fails the
 * task is the caller's decision. The name is still validated first, so a bad
 * id cannot go unnoticed on deployments that leave the host root unset.
 */
export function credentialHostDir(
  config: Pick<AppConfig, "credentialsRootHost">,
  storageDir: string,
): string | undefined {
  assertCredentialStorageDir(storageDir);
  if (!config.credentialsRootHost) {
    return undefined;
  }
  return path.posix.join(config.credentialsRootHost, storageDir);
}
