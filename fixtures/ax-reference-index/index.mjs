import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { buildCodeIndex } from "./ci-agent-code-index.mjs";

const bundledTrees = "/opt/reference-index/trees";
const reference = "/mnt/ate-reference";
const output = "/mnt/ate-reference-output";
const mode = process.argv[2];
const identity = JSON.parse(readFileSync(join(bundledTrees, "identity.json"), "utf8"));
const lockPath = "pnpm-lock.yaml";
const pinnedProject = {
  config: { gitlabUrl: "file:///opt/reference-index/git", gitlabToken: "", defaultBranch: "main" },
  project: { id: 1, pathWithNamespace: identity.project },
  expectedHeadSha: identity.commits.previous,
  source: { kind: "project", ownerId: "reference-fixture" },
};

function runWorkspace(input, ...args) {
  return execFileSync(process.execPath, ["/opt/reference-index/ax-workspace.mjs", ...args], {
    input: JSON.stringify(input), encoding: "utf8", timeout: 20_000,
  });
}
if (mode === "prepare") {
  const { taskId, projectId, projectPath, headSha, lockSha256 } =
    JSON.parse(runWorkspace(pinnedProject, "seed-project-reference", reference, lockPath));
  assert.deepEqual({ taskId, projectId, projectPath, headSha, lockSha256 }, {
    taskId: pinnedProject.source.ownerId, projectId: pinnedProject.project.id, projectPath: identity.project,
    headSha: identity.commits.previous, lockSha256: identity.lock,
  });
  cpSync(bundledTrees, join(reference, "trees"), { recursive: true, verbatimSymlinks: true });
} else {
  assert(["docker", "gvisor"].includes(mode));
  const trees = join(reference, "trees");
  if (mode === "gvisor") {
    const mount = (path) => readFileSync("/proc/self/mountinfo", "utf8").split("\n")
      .map(line => line.split(" ")).find(fields => fields[4] === path)?.[5].split(",");
    assert(mount(reference)?.includes("ro"));
    assert(mount(output)?.includes("rw"));
    assert.throws(() => writeFileSync(join(reference, "unauthorized"), "write"), { code: "EROFS" });
    const runtime = join(output, "project-runtime");
    const execution = join(runtime, "state", ".ci-agent", "executions", "read-reference");
    const receiptPath = join(execution, "workspace.json");
    runWorkspace({
      ...pinnedProject,
      source: { ...pinnedProject.source, reference: { mountPath: reference, lockPath, lockSha256: identity.lock } },
    }, "prepare", runtime, receiptPath);
    const prepared = JSON.parse(readFileSync(receiptPath, "utf8"));
    assert.equal(prepared.headSha, identity.commits.previous);
    assert(prepared.workspacePath.startsWith(runtime + "/"));
  }
  mkdirSync(output, { recursive: true });
  const scratch = mkdtempSync(join(output, "index-"));
  try {
    assert.deepEqual(JSON.parse(readFileSync(join(trees, "identity.json"), "utf8")), identity, "fixed reference identity differs");
    const results = [];
    const hashed = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
    for (const side of ["previous", "current"]) {
      const dir = join(trees, side);
      assert.equal(hashed(join(dir, "pnpm-lock.yaml")), identity.lock);
      assert.equal(hashed(join(dir, "packages/api/index.ts")), identity.source[side]);
      const out = join(scratch, `${side}.gz`);
      const result = buildCodeIndex({ dir, out });
      assert(result.ok && result.vue?.version === "2.1.10" && result.typescript?.from === "repo");
      const data = JSON.parse(gunzipSync(readFileSync(out)));
      assert(!data.files["src/Card.vue"].note);
      const calls = data.files["src/Card.vue"].edges.filter(edge => edge.kind === "call" && edge.to === "packages/api/index.ts#label");
      assert(calls.some(edge => edge.line === 4), "missing Vue caller at line 4");
      results.push({ sha: identity.commits[side], compiler: result.typescript.version, volar: result.vue.version, calls });
    }
    process.stdout.write(JSON.stringify({ project: identity.project, lock: identity.lock, results }));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
