import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

const root = "/workspace/fixed-guest-router";
mkdirSync(root, { recursive: true });
const input = readFileSync("/fixture/input.json", "utf8");
const workspaceReceipt = `${root}/workspace.json`;
const operation = spawnSync(process.execPath, ["/fixture/workspace.mjs", "prepare", root, workspaceReceipt], {
  input, encoding: "utf8", timeout: 10_000,
});
assert.equal(operation.status, 0, operation.stderr);
const { workspacePath } = JSON.parse(readFileSync(workspaceReceipt, "utf8"));
assert.equal(typeof workspacePath, "string");
writeFileSync(`${root}/task.json`, JSON.stringify({
  metadata: { name: "router-fixture", atespace: "router-fixture" },
  spec: { image: "synthetic-fixture", debug: true }, status: { phase: "Running" },
}));
