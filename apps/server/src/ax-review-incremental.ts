import type { AxTaskRef } from "@ci-agent/runner/src/ax/client.ts";
import type { AxGuestClient } from "@ci-agent/runner/src/ax/guest.ts";
import { AX_WORKSPACE_ROOT } from "./ax-workspace.ts";
import type { IncrementalReviewGitEvidence } from "./review-incremental.ts";

const MAX_RECEIPT_BYTES = 2 * 1024 * 1024;
const MAX_DIFF_BYTES = 768 * 1024;
const TIMEOUT_MS = 30_000;
const SHA = /^[a-f0-9]{40}$/u;

/** A read-only command in the already prepared Actor. It never fetches or writes the repository or execution journal. */
export const AX_INCREMENTAL_REVIEW_GIT = String.raw`
const { spawnSync } = require("node:child_process");
const { realpathSync, lstatSync } = require("node:fs");
const [workspace, fromHeadSha, toHeadSha, baseSha] = process.argv.slice(2);
const prefix = "${AX_WORKSPACE_ROOT}/repositories/";
const leaf = workspace.startsWith(prefix) ? workspace.slice(prefix.length) : "";
if (!/^[A-Za-z0-9_.-]+$/.test(leaf) || [".", ".."].includes(leaf) ||
    ![fromHeadSha, toHeadSha, baseSha].every(sha => /^[a-f0-9]{40}$/.test(sha)) ||
    realpathSync(workspace) !== workspace || !lstatSync(workspace + "/.git").isDirectory()) process.exit(2);
const git = (args) => spawnSync("/usr/bin/git", [
  "--no-replace-objects", "-c", "core.quotePath=false", "-c", "core.fsmonitor=false", "-c", "credential.helper=", ...args,
], { cwd: workspace, encoding: "utf8", maxBuffer: ${MAX_DIFF_BYTES}, timeout: 8_000, killSignal: "SIGKILL",
  env: { PATH: "/usr/bin:/bin", HOME: "/nonexistent", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: "/dev/null", GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1" } });
const head = git(["rev-parse", "--verify", "HEAD^{commit}"]);
if (head.status !== 0 || head.stdout.trim() !== toHeadSha) process.exit(2);
const ancestry = git(["merge-base", "--is-ancestor", fromHeadSha, toHeadSha]);
if (![0, 1].includes(ancestry.status)) process.exit(2);
const receipt = { fromHeadSha, toHeadSha, baseSha, ancestor: ancestry.status === 0 };
if (receipt.ancestor) {
  const diff = (from) => git(["diff", "-U0", "--no-color", "--no-ext-diff", "--no-textconv", "--find-renames",
    "--src-prefix=a/", "--dst-prefix=b/", from, toHeadSha, "--"]);
  const incremental = diff(fromHeadSha);
  const full = diff(baseSha);
  if (incremental.status !== 0 || full.status !== 0) process.exit(2);
  if (git(["rev-parse", "--verify", "HEAD^{commit}"]).stdout?.trim() !== toHeadSha) process.exit(2);
  receipt.incremental = incremental.stdout;
  receipt.full = full.stdout;
}
const output = JSON.stringify(receipt);
if (Buffer.byteLength(output) > ${MAX_RECEIPT_BYTES}) process.exit(2);
process.stdout.write(output);
`;

export async function readAxIncrementalReviewGit(input: {
  guest: Pick<AxGuestClient, "startProcess" | "followProcess">;
  task: AxTaskRef;
  workspace: string;
  fromHeadSha: string;
  toHeadSha: string;
  baseSha: string;
  signal: AbortSignal;
}): Promise<IncrementalReviewGitEvidence> {
  const { guest, task, workspace, fromHeadSha, toHeadSha, baseSha, signal } = input;
  if (![fromHeadSha, toHeadSha, baseSha].every(sha => SHA.test(sha))) throw new Error("AX review Git requires fixed commit SHAs");
  const command = ["/usr/local/bin/node", "--input-type=commonjs", "-e", AX_INCREMENTAL_REVIEW_GIT,
    "ax-review-git", workspace, fromHeadSha, toHeadSha, baseSha];
  const started = await guest.startProcess(task, { command, cwd: "/workspace", timeoutMs: TIMEOUT_MS }, signal);
  let bytes = 0;
  const stdout: Buffer[] = [];
  const completed = await guest.followProcess(task, started.processId, {
    timeoutMs: TIMEOUT_MS, signal,
    onOutput(source, chunk) {
      bytes += chunk.length;
      if (bytes > MAX_RECEIPT_BYTES || source !== "stdout") throw new Error("AX review Git output is unavailable");
      stdout.push(chunk);
    },
  });
  if (completed.process.processId !== started.processId || completed.process.state !== "PROCESS_STATE_EXITED" ||
      completed.process.exitCode !== 0 || completed.offsets.stdout !== bytes) throw new Error("AX review Git exit is unconfirmed");
  const result = JSON.parse(Buffer.concat(stdout, bytes).toString("utf8"));
  if (result?.fromHeadSha !== fromHeadSha || result.toHeadSha !== toHeadSha || result.baseSha !== baseSha ||
      typeof result.ancestor !== "boolean") throw new Error("AX review Git receipt differs from the pinned range");
  if (!result.ancestor) return { ancestor: false };
  if (typeof result.incremental !== "string" || typeof result.full !== "string") {
    throw new Error("AX review Git receipt lacks a complete diff");
  }
  return { ancestor: true, incremental: result.incremental, full: result.full };
}
