import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, mkdtempSync } from "node:fs";
import { createServer } from "node:http";

const input = JSON.parse(readFileSync("/fixture/input.json", "utf8"));
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function check() {
  const root = mkdtempSync("/tmp/fixed-revision-");
  const run = (name, request) => {
    const receipt = `${root}/state/.ci-agent/executions/${name}/workspace.json`;
    const operation = spawnSync(process.execPath, ["/fixture/workspace.mjs", "prepare", root, receipt], {
      input: JSON.stringify(request), encoding: "utf8", timeout: 10_000,
    });
    return { operation, receipt };
  };
  const bad = run("wrong-owner", { ...input, source: { ...input.source, ownerId: "../outside" } });
  assert.equal(bad.operation.status, 1);
  assert.match(bad.operation.stderr, /Invalid AX commits workspace source/);
  const { operation, receipt } = run("valid", input);
  assert.equal(operation.status, 0, operation.stderr);
  const result = JSON.parse(readFileSync(receipt, "utf8"));
  const head = git(result.workspacePath, "rev-parse", "HEAD");
  const tip = git("/fixture/repo/synthetic/project.git", "rev-parse", "main");
  assert.equal(head, input.expectedHeadSha);
  assert.notEqual(head, tip);
  assert.equal(git(result.workspacePath, "remote"), "");
  assert.equal(readFileSync(`${result.workspacePath}/tracked.txt`, "utf8"), "original\n");
  return { head, tip, invalidOwnerRejected: true };
}

createServer((request, response) => {
  if (request.method !== "GET" || !["/readyz", "/fixed-revision"].includes(request.url)) {
    response.writeHead(404).end();
    return;
  }
  if (request.url === "/readyz") {
    response.writeHead(200).end("ok");
    return;
  }
  try {
    const result = check();
    response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(result));
  } catch (error) {
    response.writeHead(500).end(String(error));
  }
}).listen(8080, "0.0.0.0");
