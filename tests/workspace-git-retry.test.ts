import { describe, expect, it, vi } from "vitest";

import {
  WORKSPACE_GIT_ATTEMPTS,
  WORKSPACE_GIT_RETRY_DELAYS_MS,
  isTransientGitFailure,
  withWorkspaceGitLog,
  withWorkspaceGitRetry,
} from "../apps/server/src/workspace-git-retry.ts";

/** Shaped like workspace.ts's GitCommandError: the message repeats the command, stderr is git's own output. */
function gitError(stderr: string, args = "clone --no-checkout https://gitlab.example/group/project.git /work/project-mr-1") {
  return Object.assign(new Error(`git ${args} failed: ${stderr}`), { code: 128, stderr, stdout: "" });
}

const TRANSIENT = [
  "error: RPC failed; curl 56 OpenSSL SSL_read: OpenSSL/3.5.9: error:0A000126:SSL routines::unexpected eof while reading, errno 0\nerror: 1418 bytes of body are still expected\nfetch-pack: unexpected disconnect while reading sideband packet\nfatal: early EOF\nfatal: fetch-pack: invalid index-pack output",
  "fatal: unable to access 'https://gitlab.example/group/project.git/': Recv failure: Connection reset by peer",
  "fatal: unable to access 'https://gitlab.example/group/project.git/': Failed to connect to gitlab.example port 443 after 129000 ms: Connection timed out",
  "fatal: unable to access 'https://gitlab.example/group/project.git/': Could not resolve host: gitlab.example",
  "error: RPC failed; HTTP 502 curl 22 The requested URL returned error: 502\nfatal: the remote end hung up unexpectedly",
];

const PERMANENT = [
  "remote: HTTP Basic: Access denied\nfatal: Authentication failed for 'https://gitlab.example/group/project.git/'",
  // Authentication wins even when git also printed a transport line.
  "error: RPC failed; HTTP 401 curl 22 The requested URL returned error: 401\nfatal: Authentication failed for 'https://gitlab.example/group/project.git/'",
  "remote: The project you were looking for could not be found or you don't have permission to view it.\nfatal: repository 'https://gitlab.example/group/missing.git/' not found",
  "fatal: couldn't find remote ref refs/heads/deleted-branch",
];

describe("isTransientGitFailure", () => {
  it.each(TRANSIENT)("treats a transport failure as transient (%#)", (stderr) => {
    expect(isTransientGitFailure(gitError(stderr))).toBe(true);
  });

  it.each(PERMANENT)("never treats a permanent failure as transient (%#)", (stderr) => {
    expect(isTransientGitFailure(gitError(stderr))).toBe(false);
  });

  it("judges git's output rather than the command line it repeats", () => {
    const error = gitError("fatal: couldn't find remote ref refs/heads/release-503", "fetch origin refs/heads/release-503:refs/heads/fetched");
    expect(isTransientGitFailure(error)).toBe(false);
    expect(isTransientGitFailure(gitError("fatal: bad revision 'HEAD'", "fetch origin release-503"))).toBe(false);
  });

  it("does not read an HTTP status out of transfer progress", () => {
    // A local failure whose progress happens to count 503 objects is not a gateway error.
    expect(isTransientGitFailure(gitError([
      "Receiving objects: 100% (503/503), 1.20 MiB | 3.00 MiB/s, done.",
      "fatal: write error: No space left on device",
      "fatal: index-pack failed",
      "fatal: fetch-pack: invalid index-pack output",
    ].join("\n")))).toBe(false);
    // A broken transfer whose progress happens to count 404 objects is still transient.
    expect(isTransientGitFailure(gitError([
      "remote: Counting objects: 404, done.",
      "Receiving objects:  40% (162/404)",
      "error: RPC failed; curl 56 GnuTLS recv error (-9): A TLS packet with unexpected length was received.",
      "fatal: early EOF",
    ].join("\n")))).toBe(true);
    expect(isTransientGitFailure(gitError("fatal: unable to access 'https://gitlab.example/group/project.git/': The requested URL returned error: 503"))).toBe(true);
    expect(isTransientGitFailure(gitError("fatal: unable to access 'https://gitlab.example/group/project.git/': The requested URL returned error: 403"))).toBe(false);
  });

  it("can leave stall timeouts out for callers bound by a slot budget", async () => {
    const stalled = gitError("error: RPC failed; curl 28 Operation too slow. Less than 1000 bytes/sec transferred the last 60 seconds\nfatal: expected flush after ref listing");
    expect(isTransientGitFailure(stalled)).toBe(true);
    expect(isTransientGitFailure(stalled, { timeouts: false })).toBe(false);
    // A dropped connection is still retried when timeouts are left out.
    expect(isTransientGitFailure(gitError(TRANSIENT[0]!), { timeouts: false })).toBe(true);
    const sleep = vi.fn(async () => undefined);
    const run = vi.fn().mockRejectedValue(stalled);
    await expect(withWorkspaceGitRetry("fetch default branch snapshot", run, { retryTimeouts: false, sleep })).rejects.toBe(stalled);
    expect(run).toHaveBeenCalledOnce();
  });

  it("ignores errors that carry no git output", () => {
    expect(isTransientGitFailure(undefined)).toBe(false);
    expect(isTransientGitFailure(new Error("spawn git ENOENT"))).toBe(false);
  });
});

describe("withWorkspaceGitRetry", () => {
  it("retries a transient failure, cleans up before each retry, backs off, and logs each retry", async () => {
    const sleep = vi.fn(async () => undefined);
    const cleanup = vi.fn(async () => undefined);
    const log = vi.fn(async (_message: string) => undefined);
    const run = vi.fn()
      .mockRejectedValueOnce(gitError(TRANSIENT[0]!))
      .mockRejectedValueOnce(gitError(TRANSIENT[1]!))
      .mockResolvedValueOnce("cloned");

    await expect(withWorkspaceGitLog(log, () => withWorkspaceGitRetry("clone", run, { cleanup, sleep }))).resolves.toBe("cloned");

    expect(run).toHaveBeenCalledTimes(3);
    expect(cleanup).toHaveBeenCalledTimes(2);
    expect(sleep.mock.calls).toEqual([[WORKSPACE_GIT_RETRY_DELAYS_MS[0]], [WORKSPACE_GIT_RETRY_DELAYS_MS[1]]]);
    expect(log).toHaveBeenCalledTimes(2);
    expect(log.mock.calls[0]![0]).toContain(`attempt 1/${WORKSPACE_GIT_ATTEMPTS}`);
    expect(log.mock.calls[1]![0]).toContain(`attempt 2/${WORKSPACE_GIT_ATTEMPTS}`);
    // The log names the operation, never the URL (which may carry credentials).
    expect(log.mock.calls.join("\n")).not.toContain("https://");
  });

  it("gives up after the last attempt and rethrows the final error", async () => {
    const sleep = vi.fn(async () => undefined);
    const final = gitError(TRANSIENT[2]!);
    const run = vi.fn()
      .mockRejectedValueOnce(gitError(TRANSIENT[0]!))
      .mockRejectedValueOnce(gitError(TRANSIENT[1]!))
      .mockRejectedValueOnce(final);

    await expect(withWorkspaceGitRetry("fetch origin", run, { sleep })).rejects.toBe(final);

    expect(run).toHaveBeenCalledTimes(WORKSPACE_GIT_ATTEMPTS);
    expect(sleep).toHaveBeenCalledTimes(WORKSPACE_GIT_ATTEMPTS - 1);
  });

  it.each(PERMANENT)("does not retry a permanent failure (%#)", async (stderr) => {
    const sleep = vi.fn(async () => undefined);
    const cleanup = vi.fn(async () => undefined);
    const log = vi.fn(async (_message: string) => undefined);
    const error = gitError(stderr);
    const run = vi.fn().mockRejectedValue(error);

    await expect(withWorkspaceGitLog(log, () => withWorkspaceGitRetry("clone", run, { cleanup, sleep }))).rejects.toBe(error);

    expect(run).toHaveBeenCalledOnce();
    expect(cleanup).not.toHaveBeenCalled();
    expect(sleep).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it("retries without a task log outside withWorkspaceGitLog, and a failing log does not fail the retry", async () => {
    const sleep = vi.fn(async () => undefined);
    const run = vi.fn().mockRejectedValueOnce(gitError(TRANSIENT[0]!)).mockResolvedValueOnce("ok");
    await expect(withWorkspaceGitRetry("fetch review commits", run, { sleep })).resolves.toBe("ok");

    const failingLog = vi.fn(async () => { throw new Error("log store down"); });
    const again = vi.fn().mockRejectedValueOnce(gitError(TRANSIENT[0]!)).mockResolvedValueOnce("ok");
    await expect(withWorkspaceGitLog(failingLog, () => withWorkspaceGitRetry("clone", again, { sleep }))).resolves.toBe("ok");
    expect(failingLog).toHaveBeenCalledOnce();
  });
});
