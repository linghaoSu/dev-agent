// Hosted fixture. The production Go and Manager processes share the actual
// output volume and Runner requests. Only Codex and the signed receipt sink
// are synthetic.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, createPublicKey, randomUUID, verify } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";

const mode = process.argv[2];
const issueRun = process.argv[3] === "issue-recovery" ? JSON.parse(readFileSync(0, "utf8")) : undefined;
const restart = mode === "restarted-mr";
const variants = {
  "view-denied": { stage: "model-access" },
  "view-denied-old-server": { stage: "model" },
  missing: { reason: "missing" },
  empty: { answer: " \n", reason: "missing" },
  unreadable: { answer: "a".repeat(128 * 1024 + 1), reason: "unreadable" },
  declined: { answer: "无法安全修复: SYNTHETIC_DETAILS", reason: "declined" },
  "declined-incomplete": { answer: "无法安全修复:\n实施诊断: implementation-incomplete\nSYNTHETIC_DETAILS", reason: "declined", diagnostic: "implementation-incomplete" },
  "declined-check-failed": { answer: "无法安全修复:\r\n实施诊断: verification-failed", reason: "declined", diagnostic: "verification-failed" },
  "declined-check-unavailable": { answer: "无法安全修复:\n实施诊断: verification-unavailable", reason: "declined", diagnostic: "verification-unavailable" },
  "declined-unsafe": { answer: "无法安全修复:\n实施诊断: unsafe-or-unclear", reason: "declined", diagnostic: "unsafe-or-unclear" },
  "declined-mr": { answer: "无法安全修复:\n实施诊断: verification-unavailable\nSYNTHETIC_DETAILS", reason: "declined", diagnostic: "verification-unavailable" },
  "declined-unknown": { answer: "无法安全修复:\n实施诊断: verification-failed SYNTHETIC_DETAILS", reason: "declined" },
  "declined-misplaced": { answer: "无法安全修复:\nSYNTHETIC_DETAILS\n实施诊断: verification-failed", reason: "declined" },
  "declined-old-server": { answer: "无法安全修复:\n实施诊断: verification-failed", reason: "declined" },
  "declined-fullwidth": { answer: "无法安全修复：SYNTHETIC_DETAILS", reason: "declined" },
  format: { answer: "实施候选已准备：SYNTHETIC_DETAILS", reason: "unexpected-format" },
  legacy: { answer: "SYNTHETIC_DETAILS" },
  accepted: { answer: "实施候选已准备: SYNTHETIC_DETAILS" },
  "restarted-mr": { answer: "实施候选已准备: SYNTHETIC_DETAILS" },
};
const fixture = variants[mode];
assert(fixture);
const agent = "/usr/local/bin/codex";
unlinkSync(agent);
writeFileSync(agent, `#!/usr/local/bin/node
const fs = require("node:fs");
const index = process.argv.indexOf("--output-last-message");
if (index < 0) process.exit(1);
const cfg = JSON.parse(fs.readFileSync("/tmp/final-answer-fixture.json", "utf8"));
if (cfg.denied) {
  console.log(JSON.stringify({ type: "turn.failed", error: { message: "You do not have access to the model [SYNTHETIC_DETAILS]." } }));
  process.exitCode = 1;
}
if (cfg.restart && fs.readFileSync("draft.txt", "utf8") !== "retained") throw Error("Missing original changes");
if (cfg.issue) {
  const { IMPLEMENTATION_FILE_NAME, IMPLEMENTATION_FILE_CONTENT } = require("/scenarios.mjs");
  fs.writeFileSync(IMPLEMENTATION_FILE_NAME, IMPLEMENTATION_FILE_CONTENT);
} else if (cfg.writeCandidate) fs.writeFileSync("candidate.txt", "Synthetic change");
if (cfg.answer !== null) fs.writeFileSync(process.argv[index + 1], cfg.answer);
`, { mode: 0o755, flag: "wx" });
writeFileSync("/tmp/final-answer-fixture.json", JSON.stringify({
  answer: fixture.answer ?? null,
  denied: !!fixture.stage,
  restart, writeCandidate: mode === "accepted" || restart, issue: !!issueRun,
}), { mode: 0o644 });
const git = (...args) => execFileSync("git", args, { cwd: "/workspace", uid: 1000, gid: 1000, encoding: "utf8" }).trim();
if (issueRun) {
  writeFileSync("/tmp/checkout.bundle", Buffer.from(issueRun.checkout, "base64"), { mode: 0o644 });
  git("clone", "-q", "-b", "main", "/tmp/checkout.bundle", ".");
} else {
  git("init", "-q");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--allow-empty", "-qm", "base");
}
const targetSha = git("rev-parse", "HEAD");
const origin = "https://review.example.test";
process.env.CI_AGENT_REVIEW_ORIGIN = origin;
const runId = issueRun?.runId ?? randomUUID(), actorUid = issueRun?.actorUid ?? randomUUID();
const input = {
  runId, actorUid, targetSha, baseSha: targetSha, targetBranch: "main", prompt: "Synthetic implementation",
  repositoryUrl: "https://git.example.test/team/repo.git",
  ...(mode === "declined-mr" || restart ? { outputKind: "approved-mr-implementation", sourceBranch: "topic", supportsMrRecovery: true }
    : { outputKind: "approved-issue-implementation", issueIid: 42 }),
  approvedPlan: { artifactId: randomUUID(), planHash: "a".repeat(64) },
  supportsFailureStage: true, ...(mode !== "legacy" && { supportsFinalAnswerFailure: true }),
  ...(!["legacy", "declined-old-server"].includes(mode) && { finalAnswerDeclineReasonVersion: 1 }),
};
if (issueRun) {
  assert.equal(issueRun.input.targetSha, targetSha);
  assert.equal(issueRun.input.outputKind, "approved-issue-implementation");
  Object.assign(input, issueRun.input);
}
const route = issueRun ? undefined : process.argv[3];
if (fixture.stage) {
  delete input.issueIid;
  delete input.approvedPlan;
  delete input.supportsFinalAnswerFailure;
  delete input.finalAnswerDeclineReasonVersion;
  input.outputKind = "view-round";
  input.viewRound = { viewId: randomUUID(), attempt: "initial", files: {} };
  if (mode === "view-denied") input.supportsReviewModelFailure = true;
}
if (route) {
  assert(["approved-mr", "direct-mr"].includes(route));
  delete input.issueIid;
  input.outputKind = route + "-implementation";
  input.sourceBranch = "topic";
  if (route === "direct-mr") {
    delete input.approvedPlan;
    delete input.finalAnswerDeclineReasonVersion;
  }
}
mkdirSync("/run/ci-agent-checkout", { recursive: true });
mkdirSync("/run/ci-agent-manager", { recursive: true });
writeFileSync("/run/ci-agent-checkout/checkout.json", JSON.stringify({ ...input, ...(issueRun && { prompt: undefined }), state: "ready" }));

const network = globalThis.fetch;
const runPath = `${origin}/internal/substrate/runs/${runId}`;
let key, callback, savedWorkspace;
let restartPolls = 0;
if (restart) {
  mkdirSync("/run/ci-agent-output", { recursive: true });
  writeFileSync("/workspace/draft.txt", "retained");
  const digest = value => createHash("sha256").update(value).digest("hex");
  const mrScope = digest(JSON.stringify([runId, actorUid, input.approvedPlan.artifactId, input.approvedPlan.planHash, targetSha]));
  writeFileSync("/run/ci-agent-output/result.json", JSON.stringify({
    runId, targetSha, mrScope, state: "running", implementation: true, promptDigest: digest(input.prompt), processGroup: 9999999,
  }));
}
globalThis.fetch = async (url, init) => {
  if (url.startsWith("http://127.0.0.1:8091/")) return network(url, init);
  if (url === origin + "/internal/substrate/run/input") return Response.json(input);
  if (url === runPath + "/manager-key") {
    key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: JSON.parse(init.body).publicKey }, format: "jwk" });
    return new Response(null, { status: 204 });
  }
  if (url === runPath + "/mr-workspace") {
    const proof = Buffer.from(`ci-agent.substrate.review.mr-workspace.v1\n${runId}\n${actorUid}\n`);
    assert(verify(null, Buffer.concat([proof, createHash("sha256").update(init.body).digest()]), key,
      Buffer.from(init.headers["x-dev-agent-manager-signature"], "base64url")));
    const body = JSON.parse(init.body);
    assert.equal(body.targetSha, targetSha);
    if (restart && body.op === "restart") return Response.json(++restartPolls === 1 ? { waiting: true } : { recover: true });
    if (body.op === "save") {
      assert.equal(createHash("sha256").update(body.changes).digest("hex"), body.digest);
      savedWorkspace = JSON.parse(body.changes);
      return Response.json({ saved: true });
    }
    assert(["status", "open"].includes(body.op));
    return Response.json({ cancelled: false });
  }
  assert.equal(callback, undefined);
  assert(url === runPath + "/result" || url === runPath + "/git-candidate");
  const kind = url.slice(runPath.length + 1);
  const domain = Buffer.from(`ci-agent.substrate.review.${kind}.v1\n${runId}\n${actorUid}\n`);
  const signed = Buffer.concat([domain, createHash("sha256").update(init.body).digest()]);
  assert.equal(init.method, "PUT");
  assert(verify(null, signed, key, Buffer.from(init.headers["x-dev-agent-manager-signature"], "base64url")));
  callback = { kind, body: JSON.parse(init.body) };
  if (issueRun) writeFileSync("/tmp/issue-receipt.json", JSON.stringify({
    publicKey: key.export({ format: "jwk" }).x, rawBody: init.body, signature: init.headers["x-dev-agent-manager-signature"],
  }));
  assert(!init.body.includes("SYNTHETIC_DETAILS"));
  return new Response(null, { status: 204 });
};

const runner = spawn("/usr/local/bin/ci-agent-runner", [], { stdio: ["ignore", "ignore", "inherit"] });
const exited = once(runner, "exit");
try {
  await import("/opt/review/manager.mjs");
  assert.equal(process.exitCode ?? 0, 0);
  const runnerResult = JSON.parse(readFileSync("/run/ci-agent-output/result.json", "utf8"));
  assert.equal(runnerResult.exitCode, fixture.stage ? 1 : 0);
  if (restart) {
    assert.equal(restartPolls, 2);
    assert.equal(runnerResult.interrupted.error, "runner_restarted");
    assert.equal(runnerResult.interrupted.processGroup, 9999999);
  } else if (input.supportsMrRecovery) assert.equal(savedWorkspace.baseSha, targetSha);
  if (fixture.stage) {
    assert.deepEqual(callback, { kind: "result", body: { targetSha, status: "failed", stage: fixture.stage, exitCode: 1 } });
  } else if (mode === "accepted" || restart) {
    assert.equal(runnerResult.state, "exited");
    assert(runnerResult.candidate?.candidateSha);
    assert.equal(callback.kind, "git-candidate");
    assert.equal(callback.body.candidateSha, runnerResult.candidate.candidateSha);
    assert.equal(callback.body.candidateTree, runnerResult.candidate.candidateTree);
    assert.equal(callback.body.baseSha, targetSha);
    assert.equal(createHash("sha256").update(Buffer.from(callback.body.bundle, "base64url")).digest("hex"),
      runnerResult.candidate.bundleSha256);
  } else {
    assert.deepEqual(callback, {
      kind: "result",
      body: { targetSha, status: "failed", stage: "final-answer",
        ...(fixture.reason && { finalAnswerFailure: fixture.reason }),
        ...(fixture.diagnostic && { declineReason: fixture.diagnostic }) },
    });
  }
  console.log("Verified Manager final-answer result:", mode, input.outputKind);
} finally {
  runner.kill("SIGTERM");
  await exited;
}
