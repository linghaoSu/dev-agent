import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile, access } from "node:fs/promises";
import path from "node:path";

import { prepareReviewViewSnapshot } from "../../apps/server/src/workspace-snapshot.ts";

const directory = process.argv[2]!;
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
await writeFile(path.join(seed, "tracked.txt"), "original\n");
git("add", "tracked.txt");
git("commit", "-qm", "pin");
const head = git("rev-parse", "HEAD");
await writeFile(path.join(seed, "tracked.txt"), "advanced\n");
git("commit", "-qam", "advance");
const tip = git("rev-parse", "HEAD");

const host = await prepareReviewViewSnapshot({ workspaceRoot: path.join(directory, "host"), task, headSha: head, sourceWorkspace: seed });
try {
  const proof = execFileSync("git", ["rev-parse", "HEAD"], { cwd: host.path, encoding: "utf8" }).trim();
  assert.equal(proof, head);
  assert.equal(await readFile(path.join(host.path, "tracked.txt"), "utf8"), "original\n");
  assert.equal(git("rev-parse", "HEAD"), tip);
} finally {
  await host.release();
  await host.release();
}
await assert.rejects(access(host.path), { code: "ENOENT" });
git("clone", "-q", "--bare", seed, bare);
await writeFile(path.join(directory, "image", "input.json"), JSON.stringify({
  config: { gitlabUrl: "/fixture/repo", gitlabToken: "", defaultBranch: "main" },
  project, expectedHeadSha: head,
  source: { kind: "commits", mergeRequest: task.mergeRequest, ownerId: task.id, shas: [head] },
}));
await writeFile(path.join(directory, "host.json"), JSON.stringify({ head, tip, released: true }) + "\n");
