import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Bounded retry for the network half of workspace preparation (clone / fetch).
 *
 * Several MRs cloning at once occasionally lose the connection mid-transfer
 * (`RPC failed; curl 56 … unexpected eof`, `early EOF`, `Connection reset by
 * peer`). Those say nothing about the repository, so the same command is tried
 * again a couple of times. Anything that does — authentication, a missing
 * repository or ref — fails at once, even when git also printed a transport
 * line, because no retry can change that answer.
 */
export const WORKSPACE_GIT_ATTEMPTS = 3;
/**
 * Pause before attempt 2 and attempt 3. Worst case adds 7s of waiting plus the
 * time of up to two more attempts; a stalled remote that times out each attempt
 * therefore takes about three times as long to fail.
 */
export const WORKSPACE_GIT_RETRY_DELAYS_MS: readonly number[] = [2_000, 5_000];

// HTTP statuses only in the forms git and curl print them ("The requested URL
// returned error: 503", "RPC failed; HTTP 503", "HTTP/2 503"). A bare number
// would also match transfer progress ("Receiving objects: 100% (503/503)").
const httpStatus = (codes: string) => new RegExp(`(?:returned error|\\bHTTP(?:/[\\d.]+)?):?\\s*(?:${codes})\\b`, "i");

const PERMANENT_GIT_FAILURE = [
  /authentication failed/i,
  /could not read (?:username|password)/i,
  httpStatus("401|403|404"),
  /access denied|permission denied|not authorized|unauthorized|forbidden/i,
  /repository '[^'\n]*' not found|repository not found|project not found|could not be found|does not appear to be a git repository/i,
  /remote error:[^\n]*not found/i,
  /couldn't find remote ref|no such remote ref|invalid refspec|bad object|not our ref/i,
  /unadvertised object|did not send all necessary objects/i,
  // A local write failure ends in the same "invalid index-pack output" line as a broken transfer.
  /no space left on device|disk quota exceeded|read-only file system/i,
];

const TRANSIENT_GIT_FAILURE = [
  /RPC failed/i,
  /curl (?:7|18|52|55|56)\b/i,
  /early EOF/i,
  /unexpected disconnect while reading sideband packet/i,
  /fetch-pack: invalid index-pack output/i,
  /the remote end hung up unexpectedly/i,
  /unexpected eof while reading/i,
  /connection reset by peer/i,
  /could not resolve host/i,
  /failed to connect to/i,
  /gnutls_handshake\(\) failed|TLS connection was non-properly terminated/i,
  httpStatus("502|503|504"),
];

// A remote that stalls rather than drops: retrying costs a full timeout each
// time, so callers bound by a slot budget can leave these out.
const TIMEOUT_GIT_FAILURE = [
  /curl 28\b/i,
  /connection timed out|operation timed out|timed out after|operation too slow/i,
];

/** Judge git's own output, not the message: the message repeats the command line, and a branch named `release-503` must not look like a gateway error. */
function gitFailureOutput(error: unknown): string {
  const record = error as { message?: unknown; stderr?: unknown; stdout?: unknown } | null | undefined;
  const gitOutput = [record?.stderr, record?.stdout].filter((part): part is string => typeof part === "string" && part.length > 0);
  return (gitOutput.length ? gitOutput : [record?.message].filter((part): part is string => typeof part === "string")).join("\n");
}

/**
 * The remote answered but does not have (or will not give) a requested object: a fetch by sha of a commit GitLab no
 * longer has, e.g. an old head after a force push. Not a remote-level failure (503, refused connection, auth).
 */
export function isMissingGitObjectFailure(error: unknown): boolean {
  return /couldn't find remote ref|no such remote ref|not our ref|unadvertised object|did not send all necessary objects|bad object/i.test(gitFailureOutput(error));
}

/** Only a recognisable transport failure, and nothing that names a permanent cause. */
export function isTransientGitFailure(error: unknown, options: { timeouts?: boolean } = {}): boolean {
  const output = gitFailureOutput(error);
  if (!output || PERMANENT_GIT_FAILURE.some((pattern) => pattern.test(output))) return false;
  const timedOut = TIMEOUT_GIT_FAILURE.some((pattern) => pattern.test(output));
  // A stall also prints "RPC failed", so leaving timeouts out must win over it.
  if (timedOut) return options.timeouts !== false;
  return TRANSIENT_GIT_FAILURE.some((pattern) => pattern.test(output));
}

type WorkspaceGitLog = (message: string) => unknown;
const gitLogContext = new AsyncLocalStorage<WorkspaceGitLog>();

/**
 * Runs `operation` with `log` as the task log for any retry it triggers. The
 * provider is shared across tasks, so the task's log travels with the call
 * instead of through the provider's constructor.
 */
export function withWorkspaceGitLog<T>(log: WorkspaceGitLog, operation: () => Promise<T>): Promise<T> {
  return gitLogContext.run(log, operation);
}

/** Writes to the task log set by withWorkspaceGitLog, if any; a failing log is ignored. */
export async function logWorkspaceGit(message: string): Promise<void> {
  const log = gitLogContext.getStore();
  if (!log) return;
  try {
    await log(message);
  } catch {
    // The log is informational; preparation goes on without it.
  }
}

export interface WorkspaceGitRetryOptions {
  /** Removes what a failed attempt left behind (e.g. a half-cloned directory). */
  cleanup?: () => Promise<void>;
  /** `false` fails at once on a stall timeout (curl 28, "Operation too slow"). */
  retryTimeouts?: boolean;
  /** Test seam. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * `label` names the operation in the task log (`clone`, `fetch origin main`);
 * it must not carry a URL, which may hold credentials.
 */
export async function withWorkspaceGitRetry<T>(
  label: string,
  operation: () => Promise<T>,
  options: WorkspaceGitRetryOptions = {},
): Promise<T> {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (attempt >= WORKSPACE_GIT_ATTEMPTS || !isTransientGitFailure(error, { timeouts: options.retryTimeouts !== false })) throw error;
      const delayMs = WORKSPACE_GIT_RETRY_DELAYS_MS[attempt - 1] ?? WORKSPACE_GIT_RETRY_DELAYS_MS.at(-1) ?? 0;
      await logWorkspaceGit(
        `Workspace git ${label} hit a transient network error (attempt ${attempt}/${WORKSPACE_GIT_ATTEMPTS}); retrying in ${Math.round(delayMs / 1000)}s`,
      );
      if (options.cleanup) await options.cleanup();
      await sleep(delayMs);
    }
  }
}
