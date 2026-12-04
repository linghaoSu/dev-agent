import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import lifecycle from "./ax-lifecycle.cjs";
import { checkPinnedHover } from "./hover.mjs";

const input = JSON.parse(readFileSync("/fixture/input.json", "utf8"));
let running;
let stopped;
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

async function check() {
  const root = mkdtempSync("/tmp/fixed-revision-");
  const run = (name, request, command = "prepare") => {
    const receipt = `${root}/state/.ci-agent/executions/${name}/workspace.json`;
    const operation = spawnSync(process.execPath, ["/fixture/workspace.mjs", command, root, receipt], {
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
  const projectRequest = { config: input.config, project: input.project, expectedHeadSha: head,
    source: { kind: "project", ownerId: "project-input" } };
  const rejectedProject = run("other-project", {
    ...projectRequest, project: { id: 102, pathWithNamespace: "synthetic/other" },
  });
  assert.equal(rejectedProject.operation.status, 1);
  assert.equal(existsSync(rejectedProject.receipt), false);
  const preparedProject = run("project-input", projectRequest);
  assert.equal(preparedProject.operation.status, 0, preparedProject.operation.stderr);
  const project = JSON.parse(readFileSync(preparedProject.receipt, "utf8"));
  assert.equal(project.headSha, head);
  assert.equal(git(project.workspacePath, "rev-parse", "HEAD"), head);
  const projectInput = await lifecycle.checkProjectInputs(root, project, git, run);
  const { proof, stop } = await lifecycle.launchAxLifecycle(root, result.workspacePath, head);
  return { stop, proof: { ...proof, base: input.baseSha, tip, invalidOwnerRejected: true, ...hover, projectInput } };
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
      stopped ??= running.then(instance => instance.stop());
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
