import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);

// One process and one remaining Actor budget, including retries and backoff.
export async function installReviewStore(cwd: string, args: string[], env: NodeJS.ProcessEnv,
  timeoutMs: number, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const child = exec("timeout", ["--kill-after=2s", `${timeoutMs / 1000}s`,
    process.execPath, "--require=/opt/vue-hover/review-transfer.cjs", "/opt/ci-agent-hover/node_modules/pnpm/bin/pnpm.cjs",
    ...args, "--config.network-concurrency=8", "--config.fetch-retries=1",
    "--config.fetch-retry-mintimeout=1000", "--config.fetch-retry-maxtimeout=2000"],
    { cwd, env, maxBuffer: 512 * 1024 });
  // GNU timeout forwards TERM to its group. Wait for exit before workspace deletion.
  const stop = () => child.child.kill("SIGTERM");
  signal?.addEventListener("abort", stop, { once: true });
  try {
    await child;
    signal?.throwIfAborted();
  } finally {
    signal?.removeEventListener("abort", stop);
  }
}
