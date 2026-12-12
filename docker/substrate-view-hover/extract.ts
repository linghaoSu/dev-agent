import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import {
  bundledHoverSnapshotRequest, EXTRACT_SNAPSHOTS, MAX_RESULT_BYTES, parseBundledHoverSnapshotResult,
  REQUEST, RESULT, WORKSPACE_DEPENDENCIES_REQUIRED,
} from "../../apps/server/src/modules/review-view/hover-bundled.ts";
import { parseSubstrateViewHoverInput } from "../../apps/server/src/modules/review-view/hover-workload-contract.ts";
import {
  VIEW_HOVER_INPUT_MAX_BYTES, VIEW_HOVER_RESULT_MAX_BYTES, type SubstrateViewHoverInput,
} from "../../apps/server/src/ports/review-view-hover.ts";
import { HOVER_EXTRACTOR_PATH, HOVER_FALLBACK_TYPESCRIPT_DIR } from "../../apps/server/src/runner-image-paths.ts";
import { actorOrigin, poll, readSmallBytes, request } from "../substrate-review/actor-io.mjs";

const exec = promisify(execFile);
const signal = AbortSignal.timeout(10 * 60_000);

async function extract(input: SubstrateViewHoverInput, cwd: string) {
  const scope = AbortSignal.any([signal, AbortSignal.timeout(input.budgetMs)]);
  const expires = performance.now() + input.budgetMs;
  const repo = join(cwd, "pinned.git");
  await mkdir(repo, { mode: 0o700 });
  const git = (args: string[]) => exec("git", [
    "--no-replace-objects", "-c", "core.hooksPath=/dev/null", "-c", "protocol.allow=never",
    "-c", "protocol.https.allow=always", "-c", "http.followRedirects=false", "-c", "credential.helper=", ...args,
  ], { cwd: repo, signal: scope, maxBuffer: 256 * 1024 });
  const snapshots = bundledHoverSnapshotRequest(input);
  await git(["init", "--bare", "--quiet", "--template=", "--object-format=sha1"]);
  const fetch = (sha: string) => git(["-c", "http.extraHeader=Authorization: Bearer substrate-egress-placeholder",
    "fetch", "--no-tags", "--recurse-submodules=no", "--", input.repositoryUrl, sha]);
  await fetch(input.headSha);
  for (const sha of [input.headSha, ...(snapshots.base ? [input.baseSha] : [])]) {
    const read = () => git(["rev-parse", "--verify", `${sha}^{commit}`]);
    if (!await read().catch(() => undefined)) await fetch(sha);
    if ((await read()).stdout.trim() !== sha) throw new Error("Hover commit does not match its pinned object");
  }
  await git(["update-ref", "--no-deref", "HEAD", input.headSha]);
  await writeFile(join(cwd, REQUEST), JSON.stringify(snapshots), { flag: "wx", mode: 0o600 });
  try {
    await exec("node", ["--max-old-space-size=3072", "--input-type=commonjs", "-e", EXTRACT_SNAPSHOTS,
      "substrate-hover", HOVER_EXTRACTOR_PATH, HOVER_FALLBACK_TYPESCRIPT_DIR, repo, String(Math.floor(expires - performance.now()))],
    { cwd, signal: scope, maxBuffer: 64 * 1024 });
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === WORKSPACE_DEPENDENCIES_REQUIRED) {
      return { status: "workspace-dependencies-required" } as const;
    }
    throw error;
  }
  const result = parseBundledHoverSnapshotResult(await readSmallBytes(join(cwd, RESULT), MAX_RESULT_BYTES), !!snapshots.base);
  return { status: "ready", result } as const;
}

try {
  const origin = actorOrigin(process.env.CI_AGENT_VIEW_HOVER_ORIGIN ?? "");
  const gitlab = actorOrigin(process.env.CI_AGENT_VIEW_HOVER_REPOSITORY_ORIGIN ?? "");
  const value = await poll(() => request(`${origin}/internal/substrate/view-hover/input`, { signal,
    pending: [404], maxJsonBytes: VIEW_HOVER_INPUT_MAX_BYTES }), signal);
  const input = parseSubstrateViewHoverInput(value, gitlab);
  if (!input) throw new Error("Invalid bundled hover input");
  const cwd = await mkdtemp(join(tmpdir(), "ci-view-hover-"));
  try {
    const identity = { headSha: input.headSha, baseSha: input.baseSha };
    const failed = { ...identity, status: "failed" };
    const result = await extract(input, cwd).catch(() => ({ status: "failed" }));
    const output = JSON.stringify({ ...identity, ...result });
    const body = Buffer.byteLength(output) <= VIEW_HOVER_RESULT_MAX_BYTES ? output : JSON.stringify(failed);
    await poll(() => request(`${origin}/internal/substrate/view-hover/${input.runId}/result`, {
      method: "PUT", signal, body, codeOnly: true,
    }), signal);
  } finally { await rm(cwd, { recursive: true, force: true }); }
} catch { console.error("Bundled hover could not return a verified result"); process.exitCode = 1; }
