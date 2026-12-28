import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { statfs, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { actorOrigin } from "./actor-io.mjs";

const limit = 64 * 1024 * 1024;

const standard = { bytes: limit, tree: 4 * limit };
const large = { bytes: 8 * limit, tree: 12 * limit };
const entries = 100_000;
const exec = promisify(execFile);

async function checkSpace(cwd, required) {
  const fs = await statfs(cwd);
  // Leave room for the Git index, concurrent writes and filesystem overhead.
  // This is a free-space observation on durableDir, not a volume quota.
  if (fs.bavail * fs.bsize < required + 256 * 1024 ** 2) throw new Error("Checkout space unavailable");
}

async function inspectPack(cwd, env, signal, targetSha, expected, treeLimit) {
  const git = async args => (await exec("git", args, {
    cwd, env, signal, maxBuffer: 5 * 1024 ** 2,
  })).stdout.trim();
  const count = (await git(["rev-list", "--objects", "--no-object-names", targetSha])).split("\n").length;
  if (count !== expected) throw new Error("Unexpected checkout object set");
  const sizes = await git(["cat-file", "--batch-all-objects", "--batch-check=%(objectsize)"]);
  let total = 0;
  const objects = sizes.split("\n");
  if (objects.length !== expected) throw new Error("Incomplete checkout inventory");
  for (const raw of objects) {
    const size = Number(raw);
    if (!Number.isSafeInteger(size) || size < 0 || size > limit || (total += size) > treeLimit) {
      throw new Error("Checkout inflated size exceeded");
    }
  }
  // Count duplicate paths, directories and submodules before git checkout.
  const tree = await git(["ls-tree", "-rt", "--format=%(objectmode) %(objectsize)", targetSha]);
  let expanded = 0;
  let paths = 0;
  for (const line of tree ? tree.split("\n") : []) {
    const [mode, raw] = line.split(" ");
    const n = mode === "040000" || mode === "160000" ? 0 : Number(raw);
    expanded += Math.max(1, Math.ceil(n / 4096)) * 4096;
    if (!Number.isSafeInteger(n) || n < 0 || ++paths > entries || expanded > treeLimit) {
      throw new Error("Checkout expanded size exceeded");
    }
  }
  await checkSpace(cwd, expanded);
}

// Wait for the Manager to bind its key. Never switch to a repository URL.
export async function importReviewPack(input, cwd, signal) {
  return receive(input, cwd, signal, standard);
}

// For a separately admitted review template only. Never derive the budget
// from the request, headers or a Session invocation.
export async function importLargeReviewPack(input, cwd, signal) {
  if (process.env.CI_AGENT_SESSION_ORIGIN !== undefined) throw new Error("Large checkout is review-only");
  return receive(input, cwd, signal, large);
}

async function receive(input, cwd, signal, budget) {
  const { baseSha, targetSha, runId } = input;
  const scopedMr = budget === standard && process.env.CI_AGENT_SESSION_ORIGIN === undefined && input.reviewMode === undefined
    && (input.outputKind === "mr-fix-plan" || (input.outputKind === "approved-mr-implementation" && baseSha === targetSha));
  if ((input.outputKind && !scopedMr) || input.workspaceKind || (input.reviewMode !== undefined && input.reviewMode !== "updated")
    || !/^[a-f0-9]{40}$/.test(baseSha)
    || !/^[a-f0-9]{40}$/.test(targetSha) || !/^[a-zA-Z0-9_-]{1,128}$/.test(runId)) {
    throw new Error("Invalid checkout binding");
  }
  const stop = new AbortController();
  signal = AbortSignal.any([signal, stop.signal]);
  const sessionOrigin = process.env.CI_AGENT_SESSION_ORIGIN;
  const url = sessionOrigin === undefined
    ? actorOrigin() + "/internal/substrate/runs/" + runId + "/checkout.pack"
    : actorOrigin(sessionOrigin) + "/internal/substrate/session/checkout.pack";
  let response, retriedBusy = false;
  for (let attempt = 0; attempt < 30; attempt++) {
    response = await fetch(url, { signal, redirect: "error",
      headers: { authorization: "Bearer substrate-egress-placeholder", ...(budget === large && { "x-checkout-budget": "large" }) } });
    if (response.status === 200) break;
    await response.body?.cancel();
    if (sessionOrigin !== undefined) {
      // Discovery already required a live opening. Never poll a denied Session.
      if (attempt !== 0 || response.status !== 429 || response.headers.get("retry-after") !== "10") {
        throw new Error("Session checkout unavailable");
      }
      await delay(10_000, undefined, { signal });
      continue;
    }
    if (budget === large && !retriedBusy && response.status === 429 && response.headers.get("retry-after") === "10") {
      retriedBusy = true;
      await delay(10_000, undefined, { signal });
      continue;
    }
    if (response.status !== 404) throw new Error("Checkout pack unavailable");
    await delay(500, undefined, { signal });
  }
  const size = Number(response.headers.get("content-length"));
  const digest = response.headers.get("x-checkout-sha256");
  const hash = budget === large ? createHash("sha256") : undefined;
  if ((hash && !/^[a-f0-9]{64}$/.test(digest ?? "")) || response.status !== 200 || !response.body || !Number.isSafeInteger(size) || size < 32 || size > budget.bytes
    || response.headers.get("content-type") !== "application/octet-stream") {
    await response.body?.cancel();
    throw new Error("Invalid checkout pack");
  }
  try {
    await checkSpace(cwd, size + (hash ? budget.tree : 0));
  } catch (error) {
    await response.body.cancel();
    throw error;
  }
  await writeFile(join(cwd, ".git/shallow"), baseSha + "\n", { flag: "wx", mode: 0o600 });
  const env = { PATH: process.env.PATH, HOME: "/root", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  const child = execFile("git", ["-c", "protocol.allow=never", "-c", "core.hooksPath=/dev/null",
    "-c", "core.packedGitWindowSize=8m", "-c", "core.packedGitLimit=64m", "-c", "core.deltaBaseCacheLimit=16m",
    "index-pack", "--threads=1", "--max-input-size=" + size, "--stdin"], { cwd, env, signal, maxBuffer: 65536 });
  const complete = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", code => code === 0 ? resolve() : reject(new Error("Invalid Git pack")));
  });
  let expected = 0;
  const chunks = async function* () {
    const header = Buffer.alloc(12);
    let count = 0;
    for await (const chunk of response.body) {
      if (count < header.length) {
        header.set(chunk.subarray(0, header.length - count), count);
        if (count + chunk.length >= header.length) {
          expected = header.readUInt32BE(8);
          if (expected < 1 || expected > entries) throw new Error("Checkout object count exceeded");
        }
      }
      count += chunk.length;
      if (count > size) throw new Error("Checkout pack too large");
      hash?.update(chunk);
      yield chunk;
    }
    if (count !== size) throw new Error("Incomplete checkout pack");
    if (hash && hash.digest("hex") !== digest) throw new Error("Checkout digest mismatch");
  };
  const transfer = pipeline(chunks(), child.stdin, { signal });
  try {
    await Promise.all([complete, transfer]);
    await inspectPack(cwd, env, signal, targetSha, expected, budget.tree);
  } catch (error) {
    stop.abort();
    await Promise.allSettled([complete, transfer]);
    throw error;
  }
}
