import assert from "node:assert/strict";
import { gunzipSync } from "node:zlib";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile, access } from "node:fs/promises";
import path from "node:path";

import { verifyDockerLifecycle } from "./docker-lifecycle.mts";

import { AX_REVIEW_INDEX_COMMAND } from "../../apps/server/src/runtime/ax/review/ax-review-code-index.ts";
import { AX_INCREMENTAL_REVIEW_GIT } from "../../apps/server/src/runtime/ax/review/ax-review-incremental.ts";
import { axCommitsWorkspaceSource } from "../../apps/server/src/runtime/ax/workspace/ax-workspace-commits.ts";
import { gitArchive } from "../../apps/server/src/git-archive.ts";
import { SCAN_AX_GO_REFS, SCAN_AX_MIXED_SYMBOLS, SCAN_AX_TYPESCRIPT_INDEX } from "../../apps/server/src/modules/project-profile/symbol-scan.ts";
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
  mergeRequest: { iid: 7, title: "Fixture", sourceBranch: "main", targetBranch: "main", targetProject: project },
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
const goSource = (name: string) => `package synthetic
import "example.test/internal/sdk"
var _ = sdk.${name}
`;
await writeFile(path.join(seed, ".gitattributes"), "ignored.go export-ignore\nignored.ts export-ignore\n");
await writeFile(path.join(seed, "ignored.ts"), "export const Ignored = 1;\n");
await writeFile(path.join(seed, "widgets.ts"), "export function button() { return 1; }\n");
await writeFile(path.join(seed, "imports.ts"), 'import { button } from "./widgets";\nexport function useButton() { return button(); }\n');
await writeFile(path.join(seed, "current.go"), goSource("PinnedExport"));
await writeFile(path.join(seed, "ignored.go"), goSource("IgnoredExport"));
git("add", ".");
git("commit", "-qm", "pin");
const head = git("rev-parse", "HEAD");
await writeFile(path.join(seed, "tracked.txt"), "advanced\n");
await writeFile(path.join(seed, "current.ts"), "const liveTip = false;\nliveTip;\n");
await writeFile(path.join(seed, "current.go"), goSource("MovedExport"));
await mkdir(path.join(seed, "node_modules", "typescript"), { recursive: true });
await writeFile(path.join(seed, "node_modules", "typescript", "index.js"), "process.exit(97);\n");
git("add", "-f", "node_modules/typescript/index.js");
git("commit", "-qam", "advance");
const tip = git("rev-parse", "HEAD");

const snapshotInput = { workspaceRoot: path.join(directory, "host"), task, headSha: head,
  requiredShas: [base, head, base], sourceWorkspace: seed };
const mismatched = { ...task, project: { ...project, pathWithNamespace: "synthetic/other" } };
await assert.rejects(prepareReviewViewSnapshot({ ...snapshotInput, task: mismatched }), /merge request target project does not match task project/);
await assert.rejects(access(snapshotInput.workspaceRoot), { code: "ENOENT" });
assert.throws(() => axCommitsWorkspaceSource({ ...mismatched, headSha: head }, snapshotInput.requiredShas),
  /merge request target project does not match task project/);
const source = axCommitsWorkspaceSource({ ...task, headSha: head }, snapshotInput.requiredShas);
assert.deepEqual(source.shas, [head, base]);
const host = await prepareReviewViewSnapshot(snapshotInput);
let docker;
let dockerGoRefs;
let dockerTypeScriptIndex;
try {
  const proof = execFileSync("git", ["rev-parse", "HEAD"], { cwd: host.path, encoding: "utf8" }).trim();
  assert.equal(proof, head);
  assert.equal(await readFile(path.join(host.path, "tracked.txt"), "utf8"), "original\n");
  assert.equal(git("rev-parse", "HEAD"), tip);
  docker = await verifyDockerLifecycle(host.path, head, runnerImage);
  const goWork = path.join(directory, "go-docker");
  await gitArchive(host.path, head, path.join(goWork, "tree"));
  await writeFile(path.join(goWork, "refs.json"), JSON.stringify({ dir: "/scan/tree", modules: ["example.test/internal/sdk"] }));
  dockerGoRefs = JSON.parse(execFileSync("docker", ["run", "--rm", "--network=none",
    "-v", `${goWork}:/scan:ro`, "-v", `${path.join(directory, "image", "ci-agent-goindex")}:/usr/local/bin/ci-agent-goindex:ro`,
    "--entrypoint", "/usr/local/bin/ci-agent-goindex", runnerImage, "refs", "/scan/refs.json"], { encoding: "utf8" }));
  assert.deepEqual(dockerGoRefs.files, { "current.go": [{ spec: "example.test/internal/sdk", name: "PinnedExport", line: 3 }] });
  assert.equal(dockerGoRefs.truncated, false);

  const tsOutput = path.join(directory, "ts-docker-output");
  await mkdir(tsOutput);
  await writeFile(path.join(tsOutput, "request.json"), JSON.stringify({
    dir: "/scan/tree", out: "/output/index.json.gz", fallbackTypescript: "/fixture-tools",
  }));
  execFileSync("docker", ["run", "--rm", "--network=none",
    "-v", `${goWork}:/scan:ro`, "-v", `${tsOutput}:/output`, "-v", `${path.join(directory, "image")}:/fixture-tools:ro`,
    "--entrypoint", "node", runnerImage, "/fixture-tools/ci-agent-code-index.mjs", "/output/request.json"]);
  dockerTypeScriptIndex = JSON.parse(gunzipSync(await readFile(path.join(tsOutput, "index.json.gz"))).toString("utf8"));
  assert(dockerTypeScriptIndex.files["imports.ts"].edges.some(edge => edge.kind === "call" && edge.to === "widgets.ts#button"));
  assert.equal(dockerTypeScriptIndex.files["ignored.ts"], undefined);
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
  project, mismatchedProject: mismatched.project, expectedHeadSha: head, baseSha: base,
  reviewGitCommand: AX_INCREMENTAL_REVIEW_GIT, reviewIndexCommand: AX_REVIEW_INDEX_COMMAND, source, goCommand: SCAN_AX_GO_REFS, dockerGoRefs,
  expectedReviewDiffs: [head, base].map(from => git("-c", "core.quotePath=false", "diff", "-U0", "--no-color",
    "--no-ext-diff", "--no-textconv", "--find-renames", "--src-prefix=a/", "--dst-prefix=b/", from, tip, "--")),
  tsCommand: SCAN_AX_TYPESCRIPT_INDEX, mixedCommand: SCAN_AX_MIXED_SYMBOLS, dockerTypeScriptIndex,
}));
await writeFile(path.join(directory, "host.json"), JSON.stringify({ head, base, tip, released: true, wrongProjectRejected: true, docker }) + "\n");
const require = createRequire(import.meta.url);
const { build } = createRequire(require.resolve("tsx"))("esbuild");
await build({ entryPoints: ["fixtures/ax-workspace/hover.mts"], outfile: path.join(directory, "image", "hover.mjs"),
  bundle: true, platform: "node", target: "node26", format: "esm" });
await build({ entryPoints: ["fixtures/ax-workspace/ax-lifecycle.mts"], outfile: path.join(directory, "image", "ax-lifecycle.cjs"),
  bundle: true, platform: "node", target: "node26", format: "cjs", nodePaths: [path.join(process.cwd(), "packages/runner/node_modules")] });
