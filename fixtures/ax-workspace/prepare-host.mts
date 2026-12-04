import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile, access } from "node:fs/promises";
import path from "node:path";

import { verifyDockerLifecycle } from "./docker-lifecycle.mts";

import { prepareReviewViewSnapshot } from "../../apps/server/src/workspace-snapshot.ts";

const directory = process.argv[2]!;
const runnerImage = process.argv[3]!;
assert(runnerImage, "A Docker runner image is required");
const seed = path.join(directory, "seed");
const bare = path.join(directory, "image", "repo", "synthetic", "project.git");
const git = (...args: string[]) => execFileSync("git", args, { cwd: seed, encoding: "utf8" }).trim();
const project = { id: 101, pathWithNamespace: "synthetic/project" };
const task = {
  id: "fixture-owner", project,
  mergeRequest: { iid: 7, title: "Fixture", sourceBranch: "main", targetBranch: "main" },
};

await mkdir(seed, { recursive: true });
await mkdir(path.dirname(bare), { recursive: true });
git("init", "-q", "-b", "main");
git("config", "user.name", "Fixture");
git("config", "user.email", "fixture@example.test");
await writeFile(path.join(seed, "previous.ts"), 'const baseDefinition = "base";\nbaseDefinition;\n');
await writeFile(path.join(seed, "tsconfig.json"), '{"compilerOptions":{"types":[],"strict":true},"include":["*.ts"]}\n');
git("add", ".");
git("commit", "-qm", "base");
const base = git("rev-parse", "HEAD");
git("mv", "previous.ts", "current.ts");
await writeFile(path.join(seed, "current.ts"), "const headDefinition = 42;\nheadDefinition;\n");
await writeFile(path.join(seed, "tracked.txt"), "original\n");
git("add", ".");
git("commit", "-qm", "pin");
const head = git("rev-parse", "HEAD");
await writeFile(path.join(seed, "tracked.txt"), "advanced\n");
await writeFile(path.join(seed, "current.ts"), "const liveTip = false;\nliveTip;\n");
git("commit", "-qam", "advance");
const tip = git("rev-parse", "HEAD");

const host = await prepareReviewViewSnapshot({ workspaceRoot: path.join(directory, "host"), task, headSha: head, sourceWorkspace: seed });
let docker;
try {
  const proof = execFileSync("git", ["rev-parse", "HEAD"], { cwd: host.path, encoding: "utf8" }).trim();
  assert.equal(proof, head);
  assert.equal(await readFile(path.join(host.path, "tracked.txt"), "utf8"), "original\n");
  assert.equal(git("rev-parse", "HEAD"), tip);
  docker = await verifyDockerLifecycle(host.path, head, runnerImage);
} finally {
  await host.release();
  await host.release();
}
await assert.rejects(access(host.path), { code: "ENOENT" });
git("clone", "-q", "--bare", seed, bare);
const other = path.join(directory, "image", "repo", "synthetic", "other.git");
git("init", "--bare", "-q", "-b", "main", other);
git("--git-dir", other, "fetch", "--quiet", "--depth=1", seed, `${base}:refs/heads/main`);
await writeFile(path.join(directory, "image", "input.json"), JSON.stringify({
  config: { gitlabUrl: "/fixture/repo", gitlabToken: "", defaultBranch: "main" },
  project, expectedHeadSha: head, baseSha: base,
  source: { kind: "commits", mergeRequest: task.mergeRequest, ownerId: task.id, shas: [head, base] },
}));
await writeFile(path.join(directory, "host.json"), JSON.stringify({ head, base, tip, released: true, docker }) + "\n");
const require = createRequire(import.meta.url);
const { build } = createRequire(require.resolve("tsx"))("esbuild");
await build({ entryPoints: ["fixtures/ax-workspace/hover.mts"], outfile: path.join(directory, "image", "hover.mjs"),
  bundle: true, platform: "node", target: "node26", format: "esm" });
await build({ entryPoints: ["fixtures/ax-workspace/ax-lifecycle.mts"], outfile: path.join(directory, "image", "ax-lifecycle.cjs"),
  bundle: true, platform: "node", target: "node26", format: "cjs", nodePaths: [path.join(process.cwd(), "packages/runner/node_modules")] });
