import { createHash } from "node:crypto";
import type { AxGuestClient } from "@ci-agent/runner/src/ax/guest.ts";
import type { AxTaskRef } from "@ci-agent/runner/src/ax/client.ts";
import { AX_WORKSPACE_ROOT } from "./ax-workspace.ts";
import { CODE_INDEX_EXTRACTOR_PATH, HOVER_FALLBACK_TYPESCRIPT_DIR } from "./runner-image-paths.ts";

// Base64 and receipt metadata must fit within the Guest's 10 MiB stdout spool.
const INDEX_BYTES = 7 * 1024 * 1024;
const RECEIPT_BYTES = 9.5 * 1024 * 1024;
const TIMEOUT_MS = 120_000;
const SHA = /^[a-f0-9]{40}$/u;

export const AX_REVIEW_INDEX_COMMAND = String.raw`
const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, unlinkSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { tmpdir } = require("node:os");
const { pathToFileURL } = require("node:url");
const [workspace, head, rawHashes, extractor, compiler] = process.argv.slice(2);
const shas = JSON.parse(rawHashes);
const prefix = "${AX_WORKSPACE_ROOT}/repositories/";
const leaf = workspace.startsWith(prefix) ? workspace.slice(prefix.length) : "";
if (!/^[A-Za-z0-9_.-]+$/.test(leaf) || [".", ".."].includes(leaf) ||
    shas.length < 1 || shas.length > 2 || new Set(shas).size !== shas.length ||
    ![head, ...shas].every(sha => /^[a-f0-9]{40}$/.test(sha)) ||
    realpathSync(workspace) !== workspace || !lstatSync(join(workspace, ".git")).isDirectory()) process.exit(2);
const gitEnv = { PATH: "/usr/bin:/bin", HOME: "/nonexistent", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: "/dev/null", GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1" };
const git = (args, cwd = workspace, env = gitEnv) => execFileSync("/usr/bin/git",
  ["--no-replace-objects", "-c", "core.fsmonitor=false", "-c", "credential.helper=", ...args],
  { cwd, encoding: "utf8", timeout: 15_000, env, stdio: ["ignore", "pipe", "pipe"] });
function assertNoSymlinks(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const leaf = join(directory, entry.name);
    if (entry.isSymbolicLink()) throw new Error("index checkout has a tracked symlink");
    if (entry.isDirectory()) assertNoSymlinks(leaf);
  }
}
(async () => {
  if (git(["rev-parse", "--verify", "HEAD^{commit}"]).trim() !== head) throw new Error("stale head");
  const { buildBundledCodeIndex } = await import(pathToFileURL(extractor).href);
  if (typeof buildBundledCodeIndex !== "function") throw new Error("no restricted indexer");
  let remaining = ${INDEX_BYTES};
  const indexes = [];
  for (const sha of shas) {
    const scratch = mkdtempSync(join(tmpdir(), "ax-review-index-"));
    try {
      const tree = join(scratch, "tree"), archive = join(scratch, "tree.tar"), out = join(scratch, "index.json.gz");
      mkdirSync(tree, { mode: 0o700 });
      // A release export may omit or substitute tracked sources. Only read objects from the
      // prepared repository, and override export attributes in private Git metadata.
      const gitDir = join(scratch, "git");
      git(["init", "--quiet", "--bare", "--template=", gitDir], scratch);
      mkdirSync(join(gitDir, "info"), { recursive: true, mode: 0o700 });
      writeFileSync(join(gitDir, "info", "attributes"), "* -export-ignore -export-subst\n");
      const objectEnv = { ...gitEnv, GIT_OBJECT_DIRECTORY: join(workspace, ".git", "objects") };
      const entries = git(["ls-tree", "-r", "-z", "--format=%(objectmode)%x09%(path)", sha], gitDir, objectEnv).split("\0");
      if (entries.some(entry => entry.startsWith("160000\t"))) throw new Error("index checkout has a submodule");
      const expectedSources = entries.map(entry => entry.slice(entry.indexOf("\t") + 1)).filter(file =>
        /\.(?:ts|tsx|mts|cts|vue|js|jsx|mjs|cjs)$/.test(file) && !file.endsWith(".d.ts") &&
        !file.split("/").includes("node_modules"));
      git(["archive", "--format=tar", "--output=" + archive, sha], gitDir, objectEnv);
      execFileSync("/usr/bin/tar", ["-xf", archive, "-C", tree], { timeout: 15_000, stdio: "ignore" });
      unlinkSync(archive);
      assertNoSymlinks(tree);
      const built = buildBundledCodeIndex({ dir: tree, out, fallbackTypescript: compiler, requireLocalPackages: true, expectedSources });
      if (!built.ok || built.localPackagesVerified !== true) throw new Error("index build failed");
      const index = lstatSync(out);
      if (!index.isFile() || index.size <= 0 || index.size > remaining) throw new Error("index size exceeds output limit");
      const bytes = readFileSync(out);
      remaining -= bytes.length;
      indexes.push({ sha, digest: createHash("sha256").update(bytes).digest("hex"), gzip: bytes.toString("base64") });
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }
  if (git(["rev-parse", "--verify", "HEAD^{commit}"]).trim() !== head) throw new Error("stale head");
  process.stdout.write(JSON.stringify({ head, indexes }));
})().catch(() => { process.exitCode = 1; });
`;

export async function buildAxReviewCodeIndexes(input: {
  guest: Pick<AxGuestClient, "startProcess" | "followProcess" | "stopProcess">;
  task: AxTaskRef;
  workspace: string;
  head: string;
  shas: readonly string[];
  signal: AbortSignal;
}): Promise<ReadonlyMap<string, Buffer>> {
  const { guest, task, workspace, head, shas, signal } = input;
  if (shas.length === 0 || shas.length > 2 || new Set(shas).size !== shas.length || ![head, ...shas].every(sha => SHA.test(sha))) {
    throw new Error("AX code index requires fixed commit SHAs");
  }
  const command = ["/usr/local/bin/node", "--max-old-space-size=3072", "--input-type=commonjs", "-e", AX_REVIEW_INDEX_COMMAND,
    "ax-review-index", workspace, head, JSON.stringify(shas), CODE_INDEX_EXTRACTOR_PATH, HOVER_FALLBACK_TYPESCRIPT_DIR];
  const started = await guest.startProcess(task, { command, cwd: "/workspace", timeoutMs: TIMEOUT_MS }, signal);
  const chunks: Buffer[] = [];
  let size = 0;
  const finished = await guest.followProcess(task, started.processId, {
    timeoutMs: TIMEOUT_MS, signal,
    onOutput(stream, chunk) {
      size += chunk.length;
      if (stream !== "stdout" || size > RECEIPT_BYTES) throw new Error("AX code index receipt exceeded its output limit");
      chunks.push(chunk);
    },
  }).catch(async error => {
    await guest.stopProcess(task, started.processId).catch(() => undefined);
    throw error;
  });
  if (finished.process.processId !== started.processId || finished.process.state !== "PROCESS_STATE_EXITED" ||
      finished.process.exitCode !== 0 || finished.offsets.stdout !== size) throw new Error("AX code index exit is unconfirmed");
  const receipt = JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
  if (receipt?.head !== head || !Array.isArray(receipt.indexes) || receipt.indexes.length !== shas.length) {
    throw new Error("AX code index receipt differs from the pinned head");
  }
  let remaining = INDEX_BYTES;
  const indexes = new Map<string, Buffer>();
  for (const [position, sha] of shas.entries()) {
    const item = receipt.indexes[position];
    if (item?.sha !== sha || typeof item.gzip !== "string" || typeof item.digest !== "string") {
      throw new Error("AX code index receipt differs from the requested commit");
    }
    const bytes = Buffer.from(item.gzip, "base64");
    if (!bytes.length || bytes.length > remaining || bytes.toString("base64") !== item.gzip ||
        createHash("sha256").update(bytes).digest("hex") !== item.digest) throw new Error("AX code index transfer is invalid");
    remaining -= bytes.length;
    indexes.set(sha, bytes);
  }
  return indexes;
}
