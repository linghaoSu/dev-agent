// Mounted into the Go role build, alongside the real Actor sources and Go indexer.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { prewarmGoSnapshots } from "./prewarm.ts";
import { extractPreparedGoHover } from "./extract.ts";

const root = await mkdtemp("/tmp/native-go-smoke-");
try {
  const modules = [];
  for (const side of ["head", "base"]) {
    const dir = join(root, side);
    await mkdir(dir);
    await writeFile(join(dir, "go.mod"), "module example.test/labels\n\ngo 1.27.0\n");
    const method = side === "head" ? "TrimSpace" : "ToLower";
    await writeFile(join(dir, "title.go"), `package labels
import "strings"
func Label(value string) string {
    return strings.${method}(value)
}
`);
    modules.push({ side, path: "." });
  }
  const config = { snapshotRoot: root, cache: join(root, "cache"), tools: "/opt/ci-agent-goindex",
    proxy: "https://proxy.golang.org", offline: true };
  const pins = { headSha: "a".repeat(40), baseSha: "b".repeat(40), timeoutMs: 300_000 };
  const prepared = await prewarmGoSnapshots({ ...pins, modules }, config);
  assert.equal(prepared.state, "ready");
  const result = await extractPreparedGoHover({ ...pins, maxTokensPerFile: 50_000, fullFileMaxLines: 5000,
    targets: [{ path: "title.go", oldPath: "title.go", lines: [4], addedLines: [4], deletedLines: [4] }] }, prepared, config);
  assert.ok(result.head.files["title.go"].tokens.length > 0);
  assert.deepEqual(result.head.unindexed, []);
  assert.ok(result.base.files["title.go"].tokens.length > 0);
  assert.deepEqual(result.base.failed, []);
} finally {
  await rm(root, { recursive: true, force: true });
}
