import { execFile } from "node:child_process";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const archiveLimit = 128 * 1024 * 1024;
const sourceFile = /\.(?:ts|tsx|mts|cts|vue|js|jsx|mjs|cjs)$/;

export async function extractIndex({ input, work, signal, extractor, compiler, maxBytes, onStage = () => {} }) {
  const repo = join(work, "pinned.git");
  await mkdir(repo, { mode: 0o700 });
  const env = {
    PATH: process.env.PATH, HOME: work, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: "/dev/null", GIT_NO_LAZY_FETCH: "1",
    GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "/bin/false",
    ...(process.env.GIT_SSL_CAINFO ? { GIT_SSL_CAINFO: process.env.GIT_SSL_CAINFO } : {}),
  };
  const git = args => exec("git", ["--no-replace-objects", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
    "-c", "protocol.allow=never", "-c", "protocol.https.allow=always", "-c", "http.followRedirects=false",
    "-c", "credential.helper=", ...args], { cwd: repo, signal, env, maxBuffer: 4 * 1024 * 1024 });
  await git(["init", "--bare", "--quiet", "--template=", "--object-format=" + (input.headSha.length === 64 ? "sha256" : "sha1")]);
  await git(["-c", "http.extraHeader=Authorization: Bearer substrate-egress-placeholder",
    "fetch", "--no-tags", "--recurse-submodules=no", "--", input.repositoryUrl, input.headSha]);
  for (const sha of [input.headSha, input.previousHeadSha]) {
    if ((await git(["rev-parse", "--verify", sha + "^{commit}"])).stdout.trim() !== sha) throw new Error("Index commit differs");
  }
  await git(["merge-base", "--is-ancestor", input.previousHeadSha, input.headSha]);
  await mkdir(join(repo, "info"), { recursive: true, mode: 0o700 });
  await writeFile(join(repo, "info", "attributes"), "* -export-ignore -export-subst\n", { mode: 0o600 });
  let remaining = maxBytes;
  const indexes = [];

  for (const sha of input.commits) {
    const scratch = join(work, sha);
    const tree = join(scratch, "tree"), archive = join(scratch, "tree.tar"), out = join(scratch, "index.json.gz");
    await mkdir(tree, { recursive: true, mode: 0o700 });
    onStage("tree");
    const entries = (await git(["ls-tree", "-r", "-z", "--format=%(objectmode)%x09%(objectsize)%x09%(path)", sha])).stdout;
    const expectedSources = [];
    let archiveSize = 0;
    for (const entry of entries.split("\0")) {
      if (!entry) continue;
      const match = /^(100644|100755)\t([0-9]+)\t([^\x00-\x1f\x7f]+)$/.exec(entry);
      if (!match) throw new Error("Unsupported tracked entry in archived index input");
      archiveSize += 512 + Math.ceil(Number(match[2]) / 512) * 512 + Buffer.byteLength(match[3]);
      if (archiveSize > archiveLimit) throw new Error("Review index archive exceeds limit");
      if (sourceFile.test(match[3]) && !match[3].endsWith(".d.ts") && !match[3].split("/").includes("node_modules")) {
        expectedSources.push(match[3]);
      }
    }
    onStage("archive");
    await git(["archive", "--format=tar", "--output=" + archive, sha]);
    await exec("tar", ["-xf", archive, "-C", tree], { signal, env, maxBuffer: 64 * 1024 });
    const expression = "import { buildBundledCodeIndex } from " + JSON.stringify(extractor)
      + "; import { readFileSync } from 'node:fs'; try { buildBundledCodeIndex(JSON.parse(readFileSync(process.argv[1], 'utf8'))); }"
      + " catch (error) { process.exitCode = error.message === 'Vue caller analysis unavailable' ? 72 : 1; }";
    const request = join(scratch, "request.json");
    await writeFile(request, JSON.stringify({ dir: tree, out, fallbackTypescript: compiler, expectedSources }), { mode: 0o600 });
    onStage("coverage");
    try {
      await exec("node", ["--max-old-space-size=3072", "--input-type=module", "-e", expression, request],
        { signal, env, maxBuffer: 64 * 1024 });
    } catch (error) {
      if (error.code === 72) onStage("vue");
      throw error;
    }
    onStage("artifact");
    const info = await stat(out);
    if (!info.isFile() || info.size < 1 || info.size > remaining) throw new Error("Review index artifact exceeds limit");
    const gzip = await readFile(out);
    remaining -= gzip.length;
    indexes.push({ sha, gzip: gzip.toString("base64") });
    await rm(scratch, { recursive: true, force: true });
  }
  return indexes;
}
