import assert from "node:assert/strict";
import { execFileSync, fork, spawnSync } from "node:child_process";
import { readFileSync, mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { checkPinnedHover } from "./hover.mjs";

const input = JSON.parse(readFileSync("/fixture/input.json", "utf8"));
let running;
let stopped;
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

async function check() {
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
  const hover = await checkPinnedHover(result.workspacePath, {
    project: input.project, mergeRequest: input.source.mergeRequest,
    headSha: input.expectedHeadSha, baseSha: input.baseSha,
  }, root);
  const child = fork("/fixture/lifecycle-process.mjs", [], { cwd: result.workspacePath });
  const exited = once(child, "exit");
  // Observe a failure even if the caller does not reach the stop request.
  void exited.catch(() => {});
  try {
    const [proof] = await Promise.race([
      once(child, "message", { signal: AbortSignal.timeout(10_000) }),
      exited.then(() => { throw new Error("AX child exited before its running receipt"); }),
    ]);
    assert.equal(proof.head, head);
    assert.equal(proof.content, "original\n");
    assert.equal(proof.pid, child.pid);
    assert(child.kill(0), "The AX child must still be running");
    return { child, exited, proof: { ...proof, base: input.baseSha, tip, invalidOwnerRejected: true, ...hover } };
  } catch (error) {
    child.kill("SIGKILL");
    throw error;
  }
}

async function stop() {
  const { child, exited } = await running;
  assert(child.kill("SIGTERM"), "The AX child must accept cancellation");
  const [code, signal] = await exited;
  assert.equal(code, null);
  assert.equal(signal, "SIGTERM");
  assert.equal(child.kill(0), false);
  return { pid: child.pid, signal, removed: true };
}

createServer(async (request, response) => {
  if (request.method === "GET" && request.url === "/readyz") {
    response.writeHead(200).end("ok");
    return;
  }
  try {
    let proof;
    if (request.method === "GET" && request.url === "/fixed-revision") {
      running ??= check();
      proof = (await running).proof;
    } else if (request.method === "POST" && request.url === "/stop-fixed-revision" && running) {
      stopped ??= stop();
      proof = await stopped;
    } else {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(proof));
  } catch (error) {
    response.writeHead(500).end(String(error));
  }
}).listen(80, "0.0.0.0");
