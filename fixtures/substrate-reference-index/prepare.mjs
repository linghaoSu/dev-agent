import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import ts from "typescript";

assert.equal(process.env.GITHUB_ACTIONS, "true");
const destination = resolve(process.argv[2]);
const source = join(destination, "seed");
const trees = join(destination, "image", "trees");
const write = (name, value) => writeFileSync(join(source, name), value);
for (const directory of ["packages/api", "packages/config", "src"]) mkdirSync(join(source, directory), { recursive: true });
for (const side of ["previous", "current"]) mkdirSync(join(trees, side), { recursive: true });
const versions = { typescript: "5.9.3", vue: "3.5.42", "vue-tsc": "2.1.10" };
const packageManager = JSON.parse(readFileSync("package.json", "utf8")).packageManager;
write("package.json", JSON.stringify({
  name: "reference-index-fixture", private: true, type: "module", packageManager,
  dependencies: { "@fixture/api": "workspace:*", "@fixture/config": "workspace:*" },
  devDependencies: versions, imports: { "#api": "@fixture/api" },
}));
write("packages/api/package.json", '{"name":"@fixture/api","version":"1.0.0","type":"module","exports":"./index.ts"}\n');
write("packages/config/package.json", '{"name":"@fixture/config","version":"1.0.0"}\n');
write("packages/config/base.json", '{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler","target":"ES2022","strict":true,"types":[]}}\n');
write("tsconfig.json", '{"extends":"@fixture/config/base.json","include":["src/**/*","packages/api/index.ts"]}\n');
write("pnpm-workspace.yaml", "packages:\n  - packages/*\n");
write("src/Card.vue", `<script setup lang="ts">
import { label } from "#api";
function renderLabel() {
  return label();
}
</script>
<template>{{ renderLabel() }}</template>
`);
const lock = readFileSync("pnpm-lock.yaml", "utf8");
const lockedImporter = ["  .:", "    dependencies:",
  "      '@fixture/api':", "        specifier: workspace:*", "        version: link:packages/api",
  "      '@fixture/config':", "        specifier: workspace:*", "        version: link:packages/config",
  "    devDependencies:"];
for (const [name, version] of Object.entries(versions)) {
  const snapshot = name === "typescript" ? version : `${version}(typescript@${versions.typescript})`;
  assert(lock.includes(`  ${name}@${snapshot}:`), `missing pinned ${name} snapshot`);
  lockedImporter.push(`      ${name}:`, `        specifier: ${version}`, `        version: ${snapshot}`);
}
lockedImporter.push("", "  packages/api: {}", "", "  packages/config: {}");
const fixtureLock = lock.replace(/\nimporters:\n[\s\S]+?(?=\npackages:\n)/u, `\nimporters:\n\n${lockedImporter.join("\n")}\n`);
assert.notEqual(fixtureLock, lock);
write("pnpm-lock.yaml", fixtureLock);

const env = {
  ...process.env, GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.test",
  GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.test",
  GIT_AUTHOR_DATE: "2020-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2020-01-01T00:00:00Z",
};
const git = (...args) => execFileSync("git", args, { cwd: source, env });
git("init", "--quiet", "--initial-branch=main");
const commits = {};
for (const side of ["previous", "current"]) {
  write("packages/api/index.ts", `export function label() {\n  return "${side}";\n}\n`);
  git("add", "--all");
  git("commit", "--quiet", "-m", side);
  commits[side] = git("rev-parse", "HEAD").toString().trim();
  const tar = join(destination, `${side}.tar`);
  git("archive", "--format=tar", "--output", tar, commits[side]);
  const tree = join(trees, side);
  execFileSync("tar", ["-xf", tar, "-C", tree]);
  execFileSync("pnpm", ["install", "--ignore-scripts", "--ignore-pnpmfile", "--frozen-lockfile"], { cwd: tree, stdio: "inherit", timeout: 120_000 });
  assert.equal(readFileSync(join(tree, "pnpm-lock.yaml"), "utf8"), fixtureLock);
}
const project = "fixture/reference-index";
const bareRepository = join(destination, "image", "git", `${project}.git`);
mkdirSync(join(destination, "image", "git", "fixture"), { recursive: true });
git("clone", "--quiet", "--bare", "--no-hardlinks", source, bareRepository);
assert.equal(git("--git-dir", bareRepository, "rev-parse", "refs/heads/main").toString().trim(), commits.current);
const hashed = (contents) => createHash("sha256").update(contents).digest("hex");
writeFileSync(join(trees, "identity.json"), JSON.stringify({
  project, commits, lock: hashed(fixtureLock),
  source: Object.fromEntries(Object.keys(commits).map(side => [side, hashed(readFileSync(join(trees, side, "packages/api/index.ts")))])),
}));
for (const name of ["ci-agent-code-index.mjs", "ci-agent-hover-ts.mjs"]) copyFileSync(join("docker", name), join(destination, "image", name));
for (const name of ["index.mjs", "navigation.mts", "Dockerfile", "preparer-source-probe.mjs"]) {
  copyFileSync(join("fixtures/substrate-reference-index", name), join(destination, "image", name));
}

// Ship exactly the production decision and index readers. Both guests run
// without a package registry, checkout of this project or GitLab credentials.
const review = join(destination, "image", "review");
mkdirSync(review);
mkdirSync(join(review, "runtime/substrate"), { recursive: true });
mkdirSync(join(review, "services/code-index"), { recursive: true });
mkdirSync(join(review, "modules/review-view"), { recursive: true });
const shared = "node_modules/@ci-agent/shared";
mkdirSync(join(review, shared), { recursive: true });
writeFileSync(join(review, shared, "package.json"), '{"type":"module","exports":"./index.js"}');
writeFileSync(join(review, "package.json"), '{"type":"module"}');
for (const file of ["trigger-traits", "review-incremental", "runtime/substrate/review-incremental-git",
  "services/code-index/code-index", "services/code-index/code-impact", "modules/review-view/references", "review-view"]) {
  const fileName = file + ".ts";
  const isShared = file === "review-view";
  const result = ts.transpileModule(readFileSync(join(isShared ? "packages/shared/src" : "apps/server/src", fileName), "utf8"), {
    fileName, compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, rewriteRelativeImportExtensions: true },
  });
  writeFileSync(join(review, isShared ? shared + "/index.js" : file + ".js"), result.outputText);
}
copyFileSync("fixtures/substrate-reference-index/review.mjs", join(review, "run.mjs"));
