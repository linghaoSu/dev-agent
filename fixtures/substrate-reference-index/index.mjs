import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { buildCodeIndex } from "./ci-agent-code-index.mjs";
import { extract } from "./ci-agent-hover-ts.mjs";
import { navigationFiles, targetToken } from "./navigation.mts";
import { reviewCases } from "./review/run.mjs";

const bundledTrees = "/opt/reference-index/trees";
const reference = "/mnt/ate-reference";
const output = "/mnt/ate-reference-output";
const mode = process.argv[2];
const identity = JSON.parse(readFileSync(join(bundledTrees, "identity.json"), "utf8"));
if (mode === "prepare") {
  const bare = join("/opt/reference-index/git", identity.project + ".git");
  const lock = execFileSync("git", ["--git-dir", bare, "show", identity.commits.previous + ":pnpm-lock.yaml"]);
  assert.equal(createHash("sha256").update(lock).digest("hex"), identity.lock);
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
    const review = await reviewCases(mode, scratch, join(trees, "previous"));
    const dir = join(scratch, "navigation");
    mkdirSync(dir);
    writeFileSync(join(dir, "tsconfig.json"), '{"compilerOptions":{"types":[],"noLib":true}}');
    for (const file of navigationFiles) writeFileSync(join(dir, file.newPath), file.lines.join("\n"));
    const hover = extract({ head: { dir, files: [{ path: "a.ts", lines: [1] }] },
      fallbackTypescript: join(trees, "previous"), bundledOnly: mode === "gvisor", diagnostics: false });
    const token = hover.head.files["a.ts"].tokens[0];
    assert.partialDeepStrictEqual(token, targetToken);
    review.navigation = { path: "a.ts", token };
    // Retain the byte-for-byte Vue check. Timing observations travel separately.
    process.stdout.write(JSON.stringify({ project: identity.project, lock: identity.lock, results }) + "\n" +
      gzipSync(JSON.stringify(review)).toString("base64"));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
