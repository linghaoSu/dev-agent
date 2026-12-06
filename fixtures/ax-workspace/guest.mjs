import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { gunzipSync } from "node:zlib";
import { existsSync, mkdirSync, readFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { setImmediate } from "node:timers/promises";
import lifecycle from "./ax-lifecycle.cjs";
import { checkPinnedHover } from "./hover.mjs";

const input = JSON.parse(readFileSync("/fixture/input.json", "utf8"));
let running;
let stopped;
let checkpoint = "idle";

async function recordCheckpoint(stage) {
  checkpoint = stage;
  await setImmediate();
}
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function checkRebaseLease(root, { head, base }) {
  mkdirSync(`${root}/repositories`, { recursive: true, mode: 0o700 });
  const repository = `${root}/repositories/rebase-writer`;
  const recipient = `${root}/rebase-recipient.git`;
  const sourceRef = "refs/heads/topic";
  const targetRef = "refs/heads/main";
  const updates = `${recipient}/fixture-updates`;
  const readUpdates = () => existsSync(updates) ? readFileSync(updates, "utf8").trim().split("\n") : [];
  const readSource = () => git(recipient, "rev-parse", sourceRef);
  const readTarget = () => git(recipient, "rev-parse", targetRef);
  // The pinned review checkout is shallow. Use the same fixture's full Git
  // history in a separate writer so rebasing cannot modify the review snapshot.
  git(root, "clone", "--quiet", "--no-local", "/fixture/repo/synthetic/project.git", repository);
  git(root, "init", "--quiet", "--bare", "--initial-branch=main", recipient);
  git(repository, "config", "user.name", "Fixture");
  git(repository, "config", "user.email", "fixture@example.test");
  git(repository, "switch", "--quiet", "--create", "rebase-target", base);
  writeFileSync(`${repository}/target-only.txt`, "target-only\n");
  git(repository, "add", "target-only.txt");
  git(repository, "commit", "--quiet", "-m", "Advance target with an unrelated change");
  const target = git(repository, "rev-parse", "HEAD");
  git(repository, "remote", "add", "recipient", recipient);
  git(repository, "remote", "set-url", "origin", recipient);
  git(repository, "push", "--quiet", "recipient", `${base}:${sourceRef}`, `${target}:${targetRef}`);
  const stale = readSource();
  assert.equal(stale, base);
  assert.equal(readTarget(), target);

  // A concurrent writer advances the source before we start recording the
  // attempted rebase updates. The old lease must fail even with a valid candidate.
  git(repository, "push", "--quiet", "recipient", `${head}:${sourceRef}`);
  const source = readSource();
  assert.equal(source, head);
  writeFileSync(`${recipient}/hooks/post-receive`, "#!/bin/sh\ncat >> fixture-updates\n", { mode: 0o755 });

  git(repository, "fetch", "--quiet", "--no-tags", "recipient");
  assert.equal(git(repository, "rev-parse", "refs/remotes/recipient/main"), target);
  git(repository, "switch", "--quiet", "--create", "topic", "refs/remotes/recipient/topic");
  assert.equal(git(repository, "rev-parse", "HEAD"), source);
  git(repository, "rebase", "--quiet", "--onto", target, base);
  const candidate = git(repository, "rev-parse", "HEAD");
  assert.notEqual(candidate, source);
  assert.equal(git(repository, "rev-parse", "HEAD^"), target);
  assert.equal(git(repository, "diff", "--binary", target, candidate), git(repository, "diff", "--binary", base, source));
  const proveCandidate = (name, facts) => {
    const receipt = `${root}/state/.ci-agent/executions/${name}/workspace.json`;
    const proof = spawnSync(process.execPath, ["/fixture/workspace.mjs", "operate", root, receipt], {
      input: JSON.stringify({ config: input.config, operation: { kind: "rebaseCandidateProof", workspacePath: repository,
        sourceBranch: "topic", sourceSha: source, targetSha: target, ...facts } }),
      encoding: "utf8", timeout: 10_000,
    });
    return { proof, receipt };
  };
  const wrongTarget = proveCandidate("rebase-wrong-target", { targetSha: source });
  assert.equal(wrongTarget.proof.status, 1);
  assert.match(wrongTarget.proof.stderr, /does not contain the frozen target/);
  const verified = proveCandidate("rebase-candidate", {});
  assert.equal(verified.proof.status, 0, verified.proof.stderr);
  const candidateTree = git(repository, "rev-parse", `${candidate}^{tree}`);
  assert.deepEqual(JSON.parse(readFileSync(verified.receipt, "utf8")), { version: 1, kind: "rebaseCandidateProof",
    value: { sourceBranch: "topic", sourceSha: source, targetSha: target, candidateSha: candidate, candidateTree } });
  const publishCandidate = (name, facts = {}) => {
    const receipt = `${root}/state/.ci-agent/executions/${name}/workspace.json`;
    const project = { id: 101, pathWithNamespace: "rebase-recipient" };
    const publication = spawnSync(process.execPath, ["/fixture/workspace.mjs", "operate", root, receipt], {
      input: JSON.stringify({ config: { ...input.config, gitlabUrl: root }, operation: { kind: "publishVerifiedRebase", input: {
        sourceProject: project, targetProject: project, workspacePath: repository, sourceBranch: "topic", targetBranch: "main",
        sourceSha: source, targetSha: target, candidateSha: candidate, candidateTree,
        auth: { token: "synthetic-fixture-token", username: "oauth2" }, ...facts,
      } } }), encoding: "utf8", timeout: 10_000,
    });
    return { publication, receipt };
  };
  const stalePublication = publishCandidate("rebase-publish-stale", { sourceSha: stale });
  assert.equal(stalePublication.publication.status, 1);
  assert.match(stalePublication.publication.stderr, /remote source or target changed/);
  assert.deepEqual(readUpdates(), []);
  const push = expected => spawnSync("git", ["push", "--porcelain", `--force-with-lease=${sourceRef}:${expected}`,
    "recipient", `HEAD:${sourceRef}`], { cwd: repository, encoding: "utf8", timeout: 10_000, env: { ...process.env, LC_ALL: "C" } });

  const rejected = push(stale);
  assert.equal(rejected.status, 1);
  assert.match(rejected.stdout, /stale info/);
  assert.equal(readSource(), source);
  assert.equal(readTarget(), target);
  assert.deepEqual(readUpdates(), []);

  // Persist the exact intent before publishing. Drop the publisher after the
  // remote accepted the update and before the fixture records an outcome.
  const intentFile = `${root}/rebase-intent.json`;
  const resultFile = `${root}/rebase-result.json`;
  const intent = { sourceRef, targetRef, source, target, candidate, candidateTree };
  writeFileSync(intentFile, JSON.stringify(intent), { mode: 0o600, flag: "wx", flush: true });
  const interrupt = spawnSync(process.execPath, ["-e", `
    const { execFileSync } = require("node:child_process");
    const { readFileSync } = require("node:fs");
    const [file] = process.argv.slice(1);
    const { sourceRef, source, candidate } = JSON.parse(readFileSync(file, "utf8"));
    execFileSync("git", ["push", "--quiet", "--force-with-lease=" + sourceRef + ":" + source,
      "recipient", candidate + ":" + sourceRef], { timeout: 5_000 });
    process.kill(process.pid, "SIGKILL");
  `, intentFile], { cwd: repository, encoding: "utf8", timeout: 10_000 });
  assert.equal(interrupt.signal, "SIGKILL", interrupt.stderr);
  assert.equal(existsSync(resultFile), false);

  // A fresh reader can settle an accepted intent from the remote identities,
  // without needing the original publisher or issuing another push.
  const recover = () => {
    const planned = JSON.parse(readFileSync(intentFile, "utf8"));
    const refs = new Map(git(root, "ls-remote", "--refs", recipient, planned.sourceRef, planned.targetRef)
      .split("\n").map(row => {
        const [sha, ref] = row.split("\t");
        return [ref, sha];
      }));
    assert.equal(refs.get(planned.sourceRef), planned.candidate);
    assert.equal(refs.get(planned.targetRef), planned.target);
    assert.equal(git(recipient, "rev-parse", `${planned.candidate}^{tree}`), planned.candidateTree);
    if (!existsSync(resultFile)) {
      writeFileSync(resultFile, JSON.stringify(planned), { mode: 0o600, flag: "wx", flush: true });
    }
    return JSON.parse(readFileSync(resultFile, "utf8"));
  };
  assert.deepEqual(recover(), intent);
  assert.deepEqual(recover(), intent);
  const updatesAfterRecovery = readUpdates();
  assert.deepEqual(updatesAfterRecovery, [`${source} ${candidate} ${sourceRef}`]);
  const recovered = publishCandidate("rebase-publish-recovered");
  assert.equal(recovered.publication.status, 0, recovered.publication.stderr);
  assert.deepEqual(JSON.parse(readFileSync(recovered.receipt, "utf8")).value, { headSha: candidate, alreadyPublished: true });
  assert.deepEqual(readUpdates(), updatesAfterRecovery);

  // Restore the isolated bare repo locally to exercise the production write path separately.
  git(recipient, "update-ref", sourceRef, source, candidate);
  git(repository, "config", "push.followTags", "true");
  git(repository, "tag", "-a", "fixture-do-not-publish", "-m", "Remain local", candidate);
  const published = publishCandidate("rebase-publish-first");
  assert.equal(published.publication.status, 0, published.publication.stderr);
  assert.deepEqual(JSON.parse(readFileSync(published.receipt, "utf8")).value, { headSha: candidate, alreadyPublished: false });
  assert.equal(readSource(), candidate);
  assert.equal(readTarget(), target);
  assert.deepEqual(readUpdates(), [...updatesAfterRecovery, ...updatesAfterRecovery]);
  assert.equal(git(recipient, "tag", "--list"), "");

  return { source, target, candidate, candidateTree, stale, updateCount: updatesAfterRecovery.length,
    staleRejected: true, retryNoop: true, interruptedAfterPush: true, recoveredFromReadback: true };
}

async function check() {
  await recordCheckpoint("request-received");
  const root = mkdtempSync("/tmp/fixed-revision-");
  const run = (name, request, command = "prepare", workspaceRoot = root) => {
    const receipt = `${workspaceRoot}/state/.ci-agent/executions/${name}/workspace.json`;
    const operation = spawnSync(process.execPath, ["/fixture/workspace.mjs", command, workspaceRoot, receipt], {
      input: JSON.stringify(request), encoding: "utf8", timeout: 10_000,
    });
    return { operation, receipt };
  };
  const bad = run("wrong-owner", { ...input, source: { ...input.source, ownerId: "../outside" } });
  assert.equal(bad.operation.status, 1);
  assert.match(bad.operation.stderr, /Invalid AX commits workspace source/);
  const mismatched = run("mismatched-target", { ...input, project: input.mismatchedProject });
  assert.equal(mismatched.operation.status, 1);
  assert.match(mismatched.operation.stderr, /merge request target project does not match task project/);
  assert.equal(existsSync(mismatched.receipt), false);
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
  await recordCheckpoint("pinned-workspace-and-hover");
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
  const goScratch = mkdtempSync(`${root}/go-symbols-`);
  writeFileSync(`${goScratch}/modules.json`, JSON.stringify({ modules: ["example.test/internal/sdk"] }));
  const goRefs = JSON.parse(execFileSync(process.execPath, [
    "--input-type=commonjs", "-e", input.goCommand, "ax-project-go", "/fixture/ci-agent-goindex", head, project.workspacePath,
  ], { cwd: goScratch, encoding: "utf8" }));
  assert.deepEqual(goRefs, input.dockerGoRefs);
  assert.equal(existsSync(`${goScratch}/tree/ignored.go`), false);
  const goSymbols = { pinnedHead: head, matchedDocker: true, exportIgnored: true };
  const buildTypeScriptIndex = (commit, workspace) => {
    const scratch = mkdtempSync(`${root}/ts-index-`);
    writeFileSync(`${scratch}/compiler-dir`, "/fixture");
    execFileSync(process.execPath, ["--input-type=commonjs", "-e", input.tsCommand, "ax-project-typescript",
      "/fixture/ci-agent-code-index.mjs", commit, workspace], { cwd: scratch, timeout: 30_000 });
    return JSON.parse(gunzipSync(readFileSync(`${scratch}/index.json.gz`)).toString("utf8"));
  };
  const pinnedIndex = buildTypeScriptIndex(head, project.workspacePath);
  assert.deepEqual(pinnedIndex, input.dockerTypeScriptIndex);
  const preparedTip = run("project-tip", { ...projectRequest, expectedHeadSha: tip,
    source: { kind: "project", ownerId: "project-tip" } });
  assert.equal(preparedTip.operation.status, 0, preparedTip.operation.stderr);
  const tipWorkspace = JSON.parse(readFileSync(preparedTip.receipt, "utf8")).workspacePath;
  assert.equal(readFileSync(`${tipWorkspace}/node_modules/typescript/index.js`, "utf8"), "process.exit(97);\n");
  const tipIndex = buildTypeScriptIndex(tip, tipWorkspace);
  assert(tipIndex.files["imports.ts"].edges.some(edge => edge.kind === "call" && edge.to === "widgets.ts#button"));
  const tsIndex = { pinnedHead: head, matchedDocker: true, repoCompilerIgnored: true };
  const mixed = ({ goindex = "/fixture/ci-agent-goindex", extractor = "/fixture/ci-agent-code-index.mjs" } = {}) => {
    const scratch = mkdtempSync(`${root}/mixed-symbols-`);
    writeFileSync(`${scratch}/compiler-dir`, "/fixture");
    writeFileSync(`${scratch}/mixed-request.json`, JSON.stringify({ goindex, timeoutMs: 15_000,
      modules: ["example.test/internal/sdk"] }));
    execFileSync(process.execPath, ["--input-type=commonjs", "-e", input.mixedCommand, "ax-project-mixed",
      extractor, head, project.workspacePath], { cwd: scratch, timeout: 35_000 });
    const status = JSON.parse(readFileSync(`${scratch}/mixed-result.json`, "utf8"));
    const go = readFileSync(`${scratch}/go-refs.json`);
    const ts = readFileSync(`${scratch}/index.json.gz`);
    return { status, go, ts };
  };
  const both = mixed();
  assert.deepEqual(both.status, { go: "ready", typescript: "ready" });
  assert.deepEqual(JSON.parse(both.go.toString("utf8")), input.dockerGoRefs);
  assert.deepEqual(JSON.parse(gunzipSync(both.ts).toString("utf8")), input.dockerTypeScriptIndex);
  const noGo = mixed({ goindex: "/fixture/absent-goindex" });
  assert.deepEqual(noGo.status, { go: "failed", typescript: "ready" });
  assert.equal(noGo.go.length, 0);
  assert.deepEqual(JSON.parse(gunzipSync(noGo.ts).toString("utf8")), input.dockerTypeScriptIndex);
  const noTs = mixed({ extractor: "/fixture/absent-index.mjs" });
  assert.deepEqual(noTs.status, { go: "ready", typescript: "failed" });
  assert.deepEqual(JSON.parse(noTs.go.toString("utf8")), input.dockerGoRefs);
  assert.equal(noTs.ts.length, 0);
  const mixedSymbols = { pinnedHead: head, matchedDocker: true, independentFailure: true };
  await recordCheckpoint("project-symbols");
  const runtimeRoot = "/workspace/.ci-agent-runtime";
  const prepareReviewHead = (to, ownerId) => {
    const { operation, receipt } = run(ownerId, {
      ...input, expectedHeadSha: to, source: { ...input.source, ownerId, shas: [...new Set([to, tip, head, input.baseSha])] },
    }, "prepare", runtimeRoot);
    assert.equal(operation.status, 0, operation.stderr);
    return JSON.parse(readFileSync(receipt, "utf8")).workspacePath;
  };
  const probe = (workspace, from, to) => spawnSync(process.execPath, [
    "--input-type=commonjs", "-e", input.reviewGitCommand, "ax-review-git", workspace, from, to, input.baseSha,
  ], { encoding: "utf8", timeout: 30_000 });
  const latestReview = prepareReviewHead(tip, "latest-review");
  const range = probe(latestReview, head, tip);
  assert.equal(range.status, 0, range.stderr);
  const evidence = JSON.parse(range.stdout);
  assert.equal(evidence.ancestor, true);
  assert.equal(evidence.fromHeadSha, head);
  assert.equal(evidence.toHeadSha, tip);
  assert.equal(evidence.baseSha, input.baseSha);
  assert.deepEqual([evidence.incremental.trim(), evidence.full.trim()], input.expectedReviewDiffs);
  assert.equal(probe(latestReview, input.baseSha, head).status, 2);
  const oldReview = prepareReviewHead(head, "old-review");
  const forcePush = probe(oldReview, tip, head);
  assert.equal(forcePush.status, 0, forcePush.stderr);
  assert.deepEqual(JSON.parse(forcePush.stdout), { fromHeadSha: tip, toHeadSha: head, baseSha: input.baseSha, ancestor: false });
  const reviewGit = { from: head, to: tip, base: input.baseSha, matchesHost: true, wrongHeadRejected: true, nonAncestor: true };
  const generated = JSON.parse(execFileSync(process.execPath, [
    "--input-type=commonjs", "-e", input.reviewIndexCommand, "ax-review-index", latestReview,
    tip, JSON.stringify([tip, head]), "/fixture/ci-agent-code-index.mjs", "/fixture",
  ], { encoding: "utf8", timeout: 60_000 }));
  assert.equal(generated.head, tip);
  assert.deepEqual(generated.indexes.map(index => index.sha), [tip, head]);
  const [currentIndex, previousIndex] = generated.indexes.map(index => {
    const bytes = Buffer.from(index.gzip, "base64");
    return JSON.parse(gunzipSync(bytes).toString("utf8"));
  });
  assert(previousIndex.files["ignored.ts"]);
  assert(currentIndex.files["ignored.ts"]);
  assert(!input.dockerTypeScriptIndex.files["ignored.ts"]);
  const { "ignored.ts": _exportIgnored, ...previousExportedFiles } = previousIndex.files;
  assert.deepEqual({ ...previousIndex, files: previousExportedFiles }, input.dockerTypeScriptIndex);
  assert.notEqual(currentIndex.files["current.ts"].hash, previousIndex.files["current.ts"].hash);
  assert(currentIndex.files["imports.ts"].edges.some(edge => edge.kind === "call" && edge.to === "widgets.ts#button"));
  const reviewIndexes = { current: tip, previous: head, previousMatchesDocker: true, currentIndexesMovedTree: true };
  const rebase = checkRebaseLease(root, { head, base: input.baseSha });
  await recordCheckpoint("review-and-rebase");
  const { proof, stop } = await lifecycle.launchAxLifecycle(root, result.workspacePath, head);
  checkpoint = "complete";
  return { stop, proof: { ...proof, base: input.baseSha, tip, invalidOwnerRejected: true, wrongProjectRejected: true, ...hover, projectInput, goSymbols, tsIndex, mixedSymbols, reviewGit, reviewIndexes, rebase } };
}

createServer(async (request, response) => {
  if (request.method === "GET" && request.url === "/readyz") {
    response.writeHead(200).end("ok");
    return;
  }
  if (request.method === "GET" && request.url === "/fixed-revision-progress") {
    response.writeHead(200, { "Content-Type": "text/plain" }).end(checkpoint);
    return;
  }
  if (request.method === "POST" && request.url === "/fixed-revision") {
    response.writeHead(200).end("started");
    if (!running) {
      running = check();
      void running.catch(() => { checkpoint = "failed"; });
    }
    return;
  }
  try {
    let proof;
    if (request.method === "GET" && request.url === "/fixed-revision" && running) {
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
