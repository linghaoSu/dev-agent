import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { chmod, link, lstat, mkdir, open, unlink, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { dirname } from "node:path";
import { finalReviewJson, parseReviewPayload } from "./review-payload.ts";
import { isAgyPlanFailure, reviewModelFailure } from "./review-model-failure.ts";
import { deliverBrowserArtifacts, deliverManagerResult, signManagerBody } from "./manager-result.mjs";
import { prepareProjectNotice } from "./profile-input.mjs";
import { actorOrigin, checkoutReceipt, runnerFailureStage, validViewRound, discoverReview, poll, readSmall, request, startRunnerRun } from "./actor-io.mjs";

let runnerVerified = false;
let mrWorkspace;
let cancelledMr = false;
let activityReader;
let finalAnswerFailure;
let finalAnswerDeclineReason;
const implementationDeclineReasons = new Set(["implementation-incomplete", "verification-failed", "verification-unavailable", "unsafe-or-unclear"]);
const controller = new AbortController();
for (const name of ["SIGTERM", "SIGINT"]) process.once(name, () => controller.abort());
const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30 * 60_000)]);
const runnerUrl = "http://127.0.0.1:8091";
const tokenPath = "/run/ci-agent-control/token";
const output = "/run/ci-agent-output";
const browserPending = 425;
const browserStartupMs = 45_000;
const keyDirectory = "/run/ci-agent-manager";
const keyPath = `${keyDirectory}/manager.pem`;

async function readManagerKey() {
  const info = await lstat(keyPath);
  if (!info.isFile() || info.uid !== 0 || (info.mode & 0o777) !== 0o400) throw new Error("Invalid manager key file");
  return createPrivateKey(await readSmall(keyPath, 4096));
}

async function managerPrivateKey() {
  const directoryInfo = await lstat(keyDirectory);
  if (!directoryInfo.isDirectory() || directoryInfo.uid !== 0) throw new Error("Invalid manager key directory");
  await chmod(keyDirectory, 0o700);
  try { return await readManagerKey(); }
  catch (error) { if (error.code !== "ENOENT") throw error; }

  // Publish a full key atomically without replacing a key bound by an earlier boot.
  const temporaryPath = `${keyPath}.${randomBytes(16).toString("hex")}`;
  const file = await open(temporaryPath, "wx", 0o400);
  try {
    try {
      const { privateKey } = generateKeyPairSync("ed25519");
      await file.writeFile(privateKey.export({ type: "pkcs8", format: "pem" }));
      await file.sync();
    } finally { await file.close(); }
    try { await link(temporaryPath, keyPath); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
    const directory = await open(keyDirectory, "r");
    try { await directory.sync(); } finally { await directory.close(); }
    return await readManagerKey();
  } finally { await unlink(temporaryPath); }
}

async function provisionToken() {
  const directory = dirname(tokenPath);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const parent = await lstat(directory);
  if (!parent.isDirectory() || parent.uid !== 0) throw new Error("Invalid Runner control directory");
  await chmod(directory, 0o700);
  try { await writeFile(tokenPath, randomBytes(32).toString("hex"), { flag: "wx", mode: 0o400 }); }
  catch (error) { if (error.code !== "EEXIST") throw error; }
  const info = await lstat(tokenPath);
  const token = (await readSmall(tokenPath, 128)).trim();
  if (!info.isFile() || info.uid !== 0 || (info.mode & 0o777) !== 0o400 || !/^[a-f0-9]{64}$/.test(token)) {
    throw new Error("Invalid Runner control token file");
  }
  return token;
}

async function waitForCheckout(input, cancellation) {
  await poll(async () => {
    const receipt = await readSmall(checkoutReceipt, 8192).then(JSON.parse).catch(error => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (!receipt) return undefined;
    if (receipt.runId !== input.runId || receipt.targetSha !== input.targetSha || receipt.baseSha !== input.baseSha
      || receipt.state !== "ready" || (input.workspaceKind === "project-reference" && (receipt.actorUid !== input.actorUid
        || receipt.repositoryUrl !== input.repositoryUrl || receipt.targetBranch !== input.targetBranch))) {
      throw new Error("Workspace checkout failed or did not match the run");
    }
    return receipt;
  }, cancellation);
}

function directImplementation(input) {
  return input.outputKind === "direct-mr-implementation" || input.outputKind === "direct-issue-implementation";
}

function implementationInput(input) {
  return directImplementation(input) || input.outputKind === "approved-mr-implementation" || input.outputKind === "approved-issue-implementation";
}

function commitsInput(input) {
  return input.outputKind === "commits";
}

function validateReceipt(receipt, input, digest) {
  const isCommits = commitsInput(input);
  if (receipt.runId !== input.runId || receipt.targetSha !== input.targetSha || receipt.promptDigest !== digest
    || receipt.projectEnvironmentRevision !== input.projectEnvironmentRevision
    || (receipt.implementation === true) !== implementationInput(input)
    || (receipt.commits === true) !== isCommits
    || (receipt.commitsRebase === true) !== (isCommits && input.commitsRebase === true)
    || (isCommits && receipt.baseSha !== input.baseSha)) {
    throw new Error("Runner receipt does not match review input");
  }
}

async function commitsCandidate(input, saved, terminal) {
  const candidate = saved.candidate;
  if (!candidate || !/^[a-f0-9]{40}$/.test(candidate.candidateSha) || !/^[a-f0-9]{40}$/.test(candidate.candidateTree)
    || !/^[a-f0-9]{64}$/.test(candidate.bundleSha256)
    || candidate.candidateSha !== terminal.candidate?.candidateSha || candidate.candidateTree !== terminal.candidate?.candidateTree
    || candidate.bundleSha256 !== terminal.candidate?.bundleSha256) throw new Error("Invalid commits candidate receipt");
  const allowsEmpty = candidate.candidateSha === input.targetSha
    || (input.commitsRebase === true && candidate.candidateSha === input.baseSha);
  const bundle = await open(`${output}/git-candidate.bundle`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await bundle.stat();
    if (!info.isFile() || info.uid !== 0 || (info.mode & 0o777) !== 0o640
      || (!info.size && !allowsEmpty) || info.size > 8 * 1024 * 1024) {
      throw new Error("Invalid commits candidate file");
    }
    const bytes = info.size ? Buffer.alloc(info.size + 1) : Buffer.alloc(0);
    const { bytesRead } = info.size ? await bundle.read(bytes) : { bytesRead: 0 };
    const content = bytes.subarray(0, bytesRead);
    if (bytesRead !== info.size || createHash("sha256").update(content).digest("hex") !== candidate.bundleSha256) {
      throw new Error("Invalid commits candidate digest");
    }
    return { status: "git-candidate", targetSha: input.targetSha, baseSha: input.baseSha,
      candidateSha: candidate.candidateSha, candidateTree: candidate.candidateTree,
      bundleSha256: candidate.bundleSha256, bundle: content.toString("base64url") };
  } finally {
    await bundle.close();
  }
}

async function implementationCandidate(input, saved, terminal) {
  const candidate = saved.candidate;
  if (!candidate || !/^[a-f0-9]{40}$/.test(candidate.candidateSha) || !/^[a-f0-9]{40}$/.test(candidate.candidateTree)
    || !/^[a-f0-9]{64}$/.test(candidate.bundleSha256) || candidate.candidateSha === input.targetSha
    || candidate.candidateSha !== terminal.candidate?.candidateSha || candidate.candidateTree !== terminal.candidate?.candidateTree
    || candidate.bundleSha256 !== terminal.candidate?.bundleSha256) throw new Error("Invalid implementation candidate receipt");
  const bundle = await open(`${output}/git-candidate.bundle`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await bundle.stat();
    if (!info.isFile() || info.uid !== 0 || (info.mode & 0o777) !== 0o640 || !info.size || info.size > 8 * 1024 * 1024) {
      throw new Error("Invalid implementation candidate file");
    }
    const bytes = Buffer.alloc(info.size + 1);
    const { bytesRead } = await bundle.read(bytes);
    const content = bytes.subarray(0, bytesRead);
    if (bytesRead !== info.size || createHash("sha256").update(content).digest("hex") !== candidate.bundleSha256) {
      throw new Error("Invalid implementation candidate digest");
    }
    return { status: "git-candidate", targetSha: input.targetSha, baseSha: input.baseSha,
      candidateSha: candidate.candidateSha, candidateTree: candidate.candidateTree,
      bundleSha256: candidate.bundleSha256, bundle: content.toString("base64url") };
  } finally {
    await bundle.close();
  }
}

async function failedModelTurn(input, exitCode) {
  const file = await open(`${output}/stdout.jsonl`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => undefined);
  if (!file) return false;
  try {
    const info = await file.stat();
    if (!info.isFile() || info.uid !== 0 || info.mode & 0o022) return false;
    const bytes = Buffer.alloc(Math.min(info.size, 64 * 1024));
    const offset = info.size - bytes.length;
    await file.read(bytes, 0, bytes.length, offset);
    const lines = bytes.toString("utf8").split("\n");
    if (offset) lines.shift();
    for (const line of lines.reverse()) {
      if (!line.includes("turn.")) continue;
      const event = JSON.parse(line);
      if (event?.type === "turn.failed") {
        if (input.supportsAgyPlanFailure === true && exitCode && isAgyPlanFailure(event.error?.code)) return event.error.code;
        return (input.supportsReviewModelFailure === true && reviewModelFailure(event.error?.message)) || "model";
      }
      if (event?.type === "turn.completed") return false;
    }
  } catch { return false; }
  finally { await file.close(); }
  return false;
}

async function reviewExplanationUsage() {
  const file = await open(`${output}/stdout.jsonl`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => undefined);
  if (!file) return undefined;
  try {
    const info = await file.stat();
    if (!info.isFile() || info.uid !== 0 || info.mode & 0o022) return undefined;
    const bytes = Buffer.alloc(Math.min(info.size, 256 * 1024));
    const offset = info.size - bytes.length;
    const { bytesRead } = await file.read(bytes, 0, bytes.length, offset);
    const lines = bytes.subarray(0, bytesRead).toString("utf8").split("\n");
    if (offset > 0) lines.shift();
    for (const line of lines.reverse()) {
      if (!line.includes('"turn.completed"')) continue;
      const event = JSON.parse(line);
      if (event?.type !== "turn.completed") continue;
      const { input_tokens, cached_input_tokens = 0, output_tokens } = event.usage ?? {};
      if (![input_tokens, cached_input_tokens, output_tokens].every(value => Number.isSafeInteger(value) && value >= 0)) return undefined;
      return { input_tokens, cached_input_tokens, output_tokens };
    }
  } catch { return undefined; }
  finally { await file.close(); }
}

async function publishReadOnlyInput(path, text, byteLimit) {
  const temporary = `${path}.${randomBytes(16).toString("hex")}`;
  try {
    const file = await open(temporary, "wx", 0o440);
    try { await file.writeFile(text); await file.sync(); }
    finally { await file.close(); }
    try { await link(temporary, path); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
    const info = await lstat(path);
    if (!info.isFile() || info.uid !== 0 || (info.mode & 0o777) !== 0o440 || await readSmall(path, byteLimit) !== text) {
      throw new Error("Native view input was not stored unchanged");
    }
  } finally { await unlink(temporary).catch(() => undefined); }
}

async function requireReadonlyInputDirectory(path, create = false) {
  if (create) {
    try { await mkdir(path, { mode: 0o2750 }); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
  }
  const info = await lstat(path);
  if (!info.isDirectory() || info.uid !== 0 || (info.mode & 0o022) !== 0) throw new Error("Invalid native view input directory");
}

async function provideViewExplanation(input) {
  const { fromId, toId, text } = input.viewExplanation;
  const compare = JSON.parse(text);
  if (compare?.from?.viewId !== fromId || compare?.to?.viewId !== toId || compare?.to?.headSha !== input.targetSha) {
    throw new Error("Invalid native comparison input");
  }
  await requireReadonlyInputDirectory(output);
  await publishReadOnlyInput(`${output}/compare.json`, text, 512 * 1024);
}

async function provideViewRound(input) {
  const root = `${output}/view`;
  await requireReadonlyInputDirectory(output);
  await requireReadonlyInputDirectory(root, true);
  for (const [name, text] of Object.entries(input.viewRound.files)) {
    const parts = name.split("/");
    let directory = root;
    for (const part of parts.slice(0, -1)) {
      directory += `/${part}`;
      await requireReadonlyInputDirectory(directory, true);
    }
    await publishReadOnlyInput(`${root}/${name}`, text, 768 * 1024);
  }
}

// Each Manager handles exactly one run. Only fixed labels may leave the Actor.
let stage = "checkout";
async function runReview(input, token, browserHandoff, execution = signal, resolveEnvironment, startActivity) {
  await waitForCheckout(input, execution);
  stage = "runner-start";
  if (input.workspaceKind === "project-reference") await prepareProjectNotice(input);
  await poll(() => request(`${runnerUrl}/healthz`, { signal: execution, token, codeOnly: true }), execution);
  if (input.outputKind === "view-explanation") await provideViewExplanation(input);
  if (input.outputKind === "view-round") await provideViewRound(input);
  const { runId, targetSha } = input;
  let prompt = !input.outputKind && !input.workspaceKind
    ? input.prompt + "\nNative review handoff: no direct GitLab comment helper is available. Return only the final JSON object matching the review contract, including changeSummary and comments (an empty array for no findings)."
    : input.prompt;
  if (browserHandoff && input.supportsBrowserTestResources === true) {
    prompt += "\nIf the task creates synthetic test data and ci-agent-playwright status reports testResources=true, register it with ci-agent-playwright resource create <name>. After you actually remove it, run ci-agent-playwright resource cleanup <same name>. Use a short descriptive name without URLs, paths or secrets. The commands record your report only and do not create or remove anything.";
  }
  const runUrl = `${runnerUrl}/runs/${runId}`;
  const digest = createHash("sha256").update(prompt).digest("hex");
  let taskEnvironment;
  if (input.projectEnvironmentRevision !== undefined) {
    if (input.workspaceKind || input.outputKind || !resolveEnvironment) throw new Error("Unsupported task environment");
    taskEnvironment = await resolveEnvironment();
  }
  const body = {
    targetSha, prompt,
    ...(input.glab && { glab: input.glab }),
    ...(taskEnvironment && { taskEnvironment }),
    ...(implementationInput(input) ? { implementation: true } : {}),
    ...(commitsInput(input) ? {
      commits: true,
      baseSha: input.baseSha,
      ...(input.commitsRebase ? { commitsRebase: true } : {}),
      gitIdentity: input.gitIdentity,
    } : {}),
  };
  if (Buffer.byteLength(JSON.stringify(body)) > 1024 * 1024) throw new Error("Review input exceeds Runner request limit");
  if (mrWorkspace) {
    body.mrScope = createHash("sha256").update(JSON.stringify([runId, input.actorUid, input.approvedPlan.artifactId,
      input.approvedPlan.planHash, targetSha])).digest("hex");
    const { workspace, cancelled } = await mrWorkspace("open");
    if (cancelled) throw new Error("MR implementation cancelled");
    if (workspace) {
      if (createHash("sha256").update(workspace.changes).digest("hex") !== workspace.digest) throw new Error("Invalid workspace proof");
      body.mrWorkspace = JSON.parse(workspace.changes);
      if (body.mrWorkspace.baseSha !== targetSha) throw new Error("Invalid workspace baseline");
    }
  }
  const { status, start } = await startRunnerRun(runUrl, { body, token, signal: execution, browserPending });
  if (status === browserPending) {
    if (browserHandoff) stage = "browser-start";
    const deadline = AbortSignal.timeout(browserStartupMs);
    const startupSignal = AbortSignal.any([execution, deadline]);
    try {
      await poll(() => request(runUrl, { ...start, signal: startupSignal, pending: [browserPending] }), startupSignal);
    } catch (error) {
      if (deadline.aborted && !execution.aborted) console.error("Playwright was not ready before the Runner startup deadline");
      throw error;
    }
  }
  stage = "runner-receipt";
  if (startActivity) {
    activityReader = await startActivity(taskEnvironment).catch(() => {
      console.error("Optional live review activity failed to start");
      return undefined;
    });
  }
  let lastStatus = 0;
  const terminal = await poll(async () => {
    const status = await request(runUrl, { signal: execution, token });
    if (!status) return undefined;
    validateReceipt(status, input, digest);
    if (mrWorkspace) {
      if (status.mrScope !== body.mrScope) throw new Error("MR execution identity changed");
      if (status.state === "running" && Date.now() - lastStatus >= 3000) {
        lastStatus = Date.now();
        if ((await mrWorkspace("status")).cancelled) {
          cancelledMr = true;
          await request(runUrl, { method: "DELETE", token, signal: execution, codeOnly: true });
        }
      }
      if (status.state === "failed" && status.error === "runner_restarted" && !status.interrupted && !status.candidate) {
        const prior = JSON.parse(await readSmall(`${output}/result.json`, 16 * 1024));
        validateReceipt(prior, input, digest);
        if (prior.mrScope !== body.mrScope || prior.interrupted || prior.error !== status.error || prior.state !== status.state ||
          prior.processGroup !== status.processGroup || !prior.processGroup) throw new Error("Unconfirmed MR runner exit");
        const grant = await mrWorkspace("restart");
        if (grant.waiting) return;
        if (!grant.recover) throw new Error("MR recovery refused");
        await waitForCheckout(input, execution);
        await startRunnerRun(runUrl, { body: { ...body, retryMr: true }, token, signal: execution, browserPending });
        return;
      }
    }
    await activityReader?.prepare?.().catch(() => undefined);
    if (status.state === "running") activityReader?.tick();
    return status.state === "running" ? undefined : status;
  }, execution);
  activityReader?.stop();
  const saved = JSON.parse(await readSmall(`${output}/result.json`, 16 * 1024));
  validateReceipt(saved, input, digest);
  if (saved.state !== terminal.state || saved.exitCode !== terminal.exitCode || saved.signal !== terminal.signal
    || !["exited", "failed", "cancelled"].includes(saved.state)) throw new Error("Runner result was not durable");
  if (mrWorkspace) {
    if (saved.mrScope !== body.mrScope || saved.workspaceDigest !== terminal.workspaceDigest ||
        Boolean(saved.interrupted) !== Boolean(terminal.interrupted)) throw new Error("MR workspace identity changed");
    if (saved.workspaceDigest && !saved.candidate) {
      const changes = await readSmall(output + "/mr-workspace.json", 12 * 1024 * 1024);
      if (createHash("sha256").update(changes).digest("hex") !== saved.workspaceDigest) throw new Error("Invalid MR changes");
      if (!(await mrWorkspace("save", { digest: saved.workspaceDigest, changes })).saved) throw new Error("MR changes not saved");
    }
  }
  runnerVerified = true;
  if (browserHandoff) {
    stage = "browser-artifacts";
    await browserHandoff();
  }
  const noCandidateAfterExit = implementationInput(input) && saved.state === "failed"
    && saved.error === "candidate_unavailable" && saved.exitCode === 0;
  if (!noCandidateAfterExit && (saved.state !== "exited" || saved.exitCode !== 0)) {
    stage = runnerFailureStage(saved, terminal);
    return { targetSha, status: "failed",
      ...(Number.isInteger(saved.exitCode) && saved.exitCode > 0 && saved.exitCode <= 255 ? { exitCode: saved.exitCode } : {}) };
  }

  stage = "final-answer";
  if (implementationInput(input)) {
    let answer = "";
    let answerError;
    try {
      answer = await readSmall(`${output}/answer/final.txt`, 128 * 1024);
    } catch (error) {
      answerError = error;
    }
    const hasCandidate = Boolean(saved.candidate?.candidateSha && saved.candidate.candidateSha !== input.targetSha);
    if (hasCandidate) {
      stage = "candidate";
      return implementationCandidate(input, saved, terminal);
    }
    if (answerError) {
      finalAnswerFailure = answerError.code === "ENOENT" ? "missing" : "unreadable";
      throw answerError;
    }
    const text = answer.trim();
    if (!text.startsWith("实施候选已准备:")) {
      finalAnswerFailure = !text ? "missing" : /^无法安全修复[:：]/.test(text) ? "declined" : "unexpected-format";
      if (finalAnswerFailure === "declined" && input.finalAnswerDeclineReasonVersion === 1) {
        const [first, second] = answer.split(/\r?\n/, 2);
        const prefix = "实施诊断: ";
        if (first === "无法安全修复:" && second?.startsWith(prefix)) {
          const reason = second.slice(prefix.length);
          if (implementationDeclineReasons.has(reason)) finalAnswerDeclineReason = reason;
        }
      }
      return { targetSha, status: "failed" };
    }
    stage = "candidate";
    return implementationCandidate(input, saved, terminal);
  }

  if (commitsInput(input)) {
    const hasCandidate = Boolean(saved.candidate?.candidateSha);
    if (!hasCandidate) {
      const answer = await readSmall(`${output}/answer/final.txt`, 128 * 1024).catch(() => "");
      if (/^无法安全整理提交[:：]/.test(answer.trim())) {
        finalAnswerFailure = "declined";
        return { targetSha, status: "failed" };
      }
    }
    stage = "candidate";
    return commitsCandidate(input, saved, terminal);
  }

  const answer = (await readSmall(`${output}/answer/final.txt`, 512 * 1024)).trim();
  if (input.outputKind === "rebase") return { status: "resolved", proposal: JSON.parse(answer) };
  if (input.outputKind === "view-round") {
    const usage = await reviewExplanationUsage();
    const result = { targetSha, status: "view-round-completed", answer, ...(usage ? { usage } : {}) };
    if (!answer || answer.length > 256 * 1024 || Buffer.byteLength(JSON.stringify(result)) > 512 * 1024) {
      throw new Error("Invalid view round result");
    }
    return result;
  }
  if (input.outputKind === "public-answer" || input.outputKind === "mr-fix-plan" || input.outputKind === "issue-plan") {
    const plan = { targetSha, status: input.outputKind === "public-answer" ? "answered" : "planned", markdown: answer };
    if (!answer || answer.length > 256 * 1024 || Buffer.byteLength(JSON.stringify(plan)) > 512 * 1024) {
      throw new Error("Invalid plan result");
    }
    return plan;
  }
  const json = answer.replace(/^```(?:json)?\s*\n([\s\S]+)\n```$/i, "$1");
  if (input.outputKind === "view-explanation") {
    const response = JSON.parse(json);
    if (!response?.explanation || typeof response.explanation !== "object" || Array.isArray(response.explanation)
      || Buffer.byteLength(json) > 256 * 1024) throw new Error("Invalid comparison explanation");
    const usage = await reviewExplanationUsage();
    return { targetSha, status: "explained", explanation: json, ...(usage ? { usage } : {}) };
  }
  if (input.workspaceKind === "project-reference") {
    const draft = JSON.parse(json);
    if (input.profileHarvest) {
      if ((!Array.isArray(draft?.candidates) && !Array.isArray(draft?.replies))
        || !Array.isArray(draft.candidates ?? []) || !Array.isArray(draft.replies ?? [])) throw new Error("Invalid harvest JSON");
      const usage = await reviewExplanationUsage();
      const result = { targetSha, status: "profile-harvest", draft: json, ...(usage ? { usage } : {}) };
      if (Buffer.byteLength(JSON.stringify(result)) > 512 * 1024) throw new Error("Harvest result exceeds limit");
      return result;
    }
    if (!draft || !Array.isArray(draft.items)) throw new Error("Invalid project notice JSON");
    const result = { targetSha, status: "profile-draft", draft: json };
    if (Buffer.byteLength(JSON.stringify(result)) > 512 * 1024) throw new Error("Project notice result exceeds limit");
    return result;
  }
  stage = "review-json";
  const payload = finalReviewJson(answer);
  if (!payload) throw new Error("Missing final review JSON");
  stage = "review-schema";
  const review = parseReviewPayload(payload);
  const raw = JSON.parse(payload);
  const findings = raw?.comments ?? raw?.findings ?? raw?.reviewComments ?? raw?.review_comments;
  const verdicts = input.reviewMode === "updated" ? raw?.resolvedDiscussions ?? raw?.resolved_discussions : undefined;
  if (verdicts !== undefined && (!Array.isArray(verdicts) || verdicts.length > 30 || verdicts.some(verdict =>
    typeof verdict?.discussionId !== "string" || !verdict.discussionId.trim() || verdict.discussionId.trim().length > 128
    || typeof verdict.evidence !== "string" || !verdict.evidence.trim() || verdict.evidence.trim().length > 2000))) {
    throw new Error("Invalid structured discussion verdicts");
  }
  if (review && verdicts) review.resolvedDiscussions = verdicts.map(verdict => ({
    discussionId: verdict.discussionId.trim(), evidence: verdict.evidence.trim(),
  }));
  const result = { targetSha, status: "completed", review };
  if (!review || (Array.isArray(findings) && findings.length !== review.comments.length)
    || review.comments.length > 200 || review.comments.some(comment =>
    (comment.line !== undefined && (!Number.isSafeInteger(comment.line) || comment.line < 1))
      || Object.values(comment).some(value => typeof value === "string" && value.length > 64 * 1024))
    || (review.changeSummary?.length ?? 0) > 64 * 1024
    || Buffer.byteLength(JSON.stringify(result)) > 512 * 1024) throw new Error("Invalid structured review result");
  return result;
}

try {
  const origin = actorOrigin();
  const rebaseRole = process.env.CI_AGENT_TRUSTED_REBASE_ROLE === "1";
  const input = await discoverReview(origin, signal);
  const rebase = input.outputKind === "rebase";
  const commits = input.outputKind === "commits";
  const trustedGitRewrite = rebase || commits;
  const implementation = implementationInput(input);
  const issue = input.outputKind === "direct-issue-implementation" || input.outputKind === "issue-plan" || input.outputKind === "approved-issue-implementation";
  if (rebaseRole !== trustedGitRewrite || (trustedGitRewrite && (input.workspaceKind !== undefined || input.approvedPlan !== undefined))
    || (input.commitsRebase !== undefined && (!commits || input.commitsRebase !== true))
    || (input.reviewMode !== undefined && input.reviewMode !== "updated")
    || (input.outputKind !== undefined && input.outputKind !== "public-answer" && input.outputKind !== "mr-fix-plan" && !issue && !implementation && !trustedGitRewrite
      && input.outputKind !== "view-explanation" && input.outputKind !== "view-round")
    || ((input.outputKind === "view-explanation" || input.outputKind === "view-round") && input.workspaceKind !== undefined)
    || (input.outputKind === "view-explanation"
      ? input.baseSha !== input.targetSha || typeof input.viewExplanation?.text !== "string"
        || Buffer.byteLength(input.viewExplanation.text) > 512 * 1024
        || typeof input.viewExplanation.fromId !== "string" || typeof input.viewExplanation.toId !== "string"
        || input.viewExplanation.fromId === input.viewExplanation.toId
      : input.viewExplanation !== undefined)
    || (input.outputKind === "view-round" ? !validViewRound(input.viewRound) : input.viewRound !== undefined)
    || (input.outputKind !== undefined && input.reviewMode !== undefined)
    || (issue ? !Number.isSafeInteger(input.issueIid) || input.issueIid <= 0 || input.baseSha !== input.targetSha : input.issueIid !== undefined)
    || (implementation && (input.workspaceKind !== undefined || input.baseSha !== input.targetSha
      || !/^[a-f0-9]{40}$/.test(input.targetSha) || (directImplementation(input) ? input.approvedPlan !== undefined
        : typeof input.approvedPlan?.artifactId !== "string"
      || !input.approvedPlan.artifactId || input.approvedPlan.artifactId.length > 128
      || !/^[a-f0-9]{64}$/.test(input.approvedPlan?.planHash ?? ""))
      || (issue ? input.sourceBranch !== undefined : typeof input.sourceBranch !== "string" || !input.sourceBranch)))
    || (!implementation && !trustedGitRewrite && (input.approvedPlan !== undefined || input.sourceBranch !== undefined))) throw new Error("Invalid manager input");
  // No control credential belongs on an idle Actor that has never received a review.
  const token = await provisionToken();
  const key = await managerPrivateKey();
  const { x: publicKey } = createPublicKey(key).export({ format: "jwk" });
  const runPath = `${origin}/internal/substrate/runs/${input.runId}`;
  const preview = input.browserArtifactsVersion === 1 ? await import("./manager-preview.mjs") : undefined;
  const wantsPreview = preview?.acceptsBrowserPreview(input);
  const bound = await poll(() => request(`${runPath}/manager-key`, { method: "PUT", body: { publicKey, projectEnvironmentRevision: input.projectEnvironmentRevision }, signal,
    codeOnly: true, pending: [404], ...(wantsPreview && { responseHeader: preview.browserPreviewNonceHeader }) }), signal);
  if (input.outputKind === "approved-mr-implementation" && input.supportsMrRecovery === true) {
    mrWorkspace = (op, extra = {}) => {
      const body = JSON.stringify({ op, targetSha: input.targetSha, ...extra });
      return poll(() => request(runPath + "/mr-workspace", {
        method: "POST", body, signature: signManagerBody(key, input, "mr-workspace", body), signal,
        maxJsonBytes: 13 * 1024 * 1024, pending: [404],
      }), signal);
    };
  }
  const issueRecording = (input.outputKind === "approved-issue-implementation" || input.outputKind === "direct-issue-implementation")
    && input.supportsBrowserRecording === true;
  const seal = issueRecording && input.outputKind === "approved-issue-implementation" && input.browserArtifactsVersion === 1 && input.supportsBrowserSeal === true
    ? (await import("./manager-browser-seal.mjs")).startBrowserSealWatch(runPath, key, input, signal) : undefined;
  const execution = seal ? AbortSignal.any([signal, seal.requested]) : signal;
  const stopPreview = wantsPreview && bound.status === 204
    ? preview.startBrowserPreviewHandoff(runPath, key, input, bound.value, execution) : undefined;
  let environment;
  async function resolveEnvironment() {
    const revision = input.projectEnvironmentRevision;
    const body = JSON.stringify({ targetSha: input.targetSha, revision });
    const response = await request(runPath + "/task-env", {
      method: "POST", body, signature: signManagerBody(key, input, "task-env", body), signal: execution, maxJsonBytes: 128 * 1024,
    });
    if (!response || response.revision !== revision || !response.values || typeof response.values !== "object" ||
      Array.isArray(response.values) || !Object.keys(response.values).length) throw new Error("Project environment unavailable");
    environment = { revision, values: response.values };
    return environment;
  }
  let result, testApis, closeProjectTools;
  try {
    if (input.supportsProjectTools === true) {
      const { serveProjectTools, projectToolLimit } = await import("./project-tool-socket.ts");
      closeProjectTools = await serveProjectTools(output + "/project-tools.sock", (command, client) => {
        // The Worker never receives this Actor's environment. Reject its values
        // here before signing arguments that can become shared install recipes.
        if (echoesEnvironment(command, environment, token, input.glab?.token)) {
          return { stdout: "", stderr: "[project-run] 未验证，命令中包含受保护的值。\n", exitCode: 125 };
        }
        const body = JSON.stringify({ targetSha: input.targetSha, nonce: randomUUID(), command });
        return request(runPath + "/project-tools", {
          method: "POST", body, signature: signManagerBody(key, input, "project-tools", body),
          signal: AbortSignal.any([execution, client]), timeoutMs: 285_000, maxJsonBytes: projectToolLimit,
        });
      });
    }
    const marker = process.argv[2] === "manager" ? 3 : 2;
    if (process.argv[marker] === "--review-test-apis") {
      const { startTestApis } = await import("./manager-test-api.mjs");
      testApis = await startTestApis(JSON.parse(process.argv[marker + 1]), runPath, input, key, execution);
      input.prompt += testApis.prompt;
    }
    const createActivityStarter = (browser) =>
      input.supportsLiveReviewActivity === true && input.supportsReviewActivity === true
        ? async environment => {
          const { liveReviewActivity, readReviewStore } = await import("./review-activity.mjs");
          const post = async (data, stopped) => {
            const body = JSON.stringify({ targetSha: input.targetSha, ...data });
            return await request(runPath + "/activity", {
              method: "POST", body, signature: signManagerBody(key, input, "activity", body),
              signal: AbortSignal.any([execution, stopped]), codeOnly: true, timeoutMs: 1500,
            }) === 204;
          };
          const reader = liveReviewActivity(output, (activity, stopped) =>
            !echoesEnvironment(activity, environment) && post({ activity }, stopped),
          [token, ...(input.glab?.token ? [input.glab.token] : []), ...Object.values(environment?.values ?? {})]);
          if (browser && input.supportsReviewPreparation === true) {
            let attempts = 0;
            reader.prepare = async () => {
              if (attempts >= 2) return;
              const reviewStore = await readReviewStore(output);
              if (!reviewStore) return;
              attempts++;
              if (await post({ reviewStore }, execution)) attempts = 2;
            };
          }
          return reader;
        } : undefined;
    if (rebase) {
      const { buildCleanRebaseCandidate } = await import("./trusted-rebase.mjs");
      result = { status: "git-candidate", ...await buildCleanRebaseCandidate(input, keyDirectory, signal, async prompt => {
        const answer = await runReview({ ...input, prompt }, token, undefined, execution, undefined, createActivityStarter(false));
        if (answer.status !== "resolved") throw new Error("No verified conflict proposal");
        return answer.proposal;
      }) };
    } else if (commits) {
      result = await runReview(input, token, undefined, execution, undefined, createActivityStarter(false));
    } else {
      const browser = input.browserArtifactsVersion === 1 && input.workspaceKind === undefined
        && (input.outputKind === undefined || issueRecording);
      result = await runReview(input, token, browser
        ? async () => {
          try { await deliverBrowserArtifacts(runPath, key, input, execution); }
          catch (error) {
            if (!issueRecording || execution.aborted) throw error;
            console.error("Issue browser artifacts could not be saved");
          }
        } : undefined, execution, resolveEnvironment, createActivityStarter(browser));
    }
  }
  catch (error) {
    if (!seal?.requested.aborted) {
      const cancelSignal = AbortSignal.timeout(5000);
      await request(`${runnerUrl}/runs/${input.runId}`, { method: "DELETE", signal: cancelSignal, token, codeOnly: true })
        .catch(() => undefined);
      if (controller.signal.aborted) throw new Error("Review manager cancelled");
      result = { targetSha: input.targetSha, status: "failed",
        ...(trustedGitRewrite && [70, 71, 72, 73].includes(error?.refusal) ? { exitCode: error.refusal } : {}) };
    }
  } finally {
    testApis?.close();
    await closeProjectTools?.();
    activityReader?.stop();
    const previewDone = stopPreview?.().catch(() => undefined);
    await seal?.close();
    if (seal?.requested.aborted) await seal.finish(`${runnerUrl}/runs/${input.runId}`, token);
    await previewDone;
  }
  if (!seal?.requested.aborted && !cancelledMr) {
    await publishResult(runPath, key, input, result, controller.signal, trustedGitRewrite, rebaseRole, environment);
  }
} catch { console.error("Review manager failed"); process.exitCode = 1; }

async function publishResult(runPath, key, input, result, cancellation, rebase, rebaseRole, environment) {
  if (result.status === "failed") {
    if (rebase) stage = "candidate";
    if (stage === "process" || stage === "final-answer") stage = await failedModelTurn(input, result.exitCode) || stage;
    console.error("Native task failed at " + stage);
    if (input.supportsFailureStage === true) {
      result.stage = stage;
      if (input.supportsFinalAnswerFailure === true && stage === "final-answer" && finalAnswerFailure) {
        result.finalAnswerFailure = finalAnswerFailure;
        if (finalAnswerDeclineReason) result.declineReason = finalAnswerDeclineReason;
      }
    }
  }
  if (runnerVerified && input.supportsReviewActivity === true) {
    try {
      if (result.status === "git-candidate") {
        await activityReader?.flush?.();
      } else {
        const { withReviewActivity } = await import("./review-activity.mjs");
        result = activityReader ? await activityReader.finish(result) : await withReviewActivity(result, output);
      }
    } catch { console.error("Optional review activity unavailable"); }
  }
  if (echoesEnvironment(result.review, environment) || echoesEnvironment(result.activity, environment)) {
    result = { targetSha: input.targetSha, status: "failed", ...(input.supportsFailureStage === true && { stage: "review-schema" }) };
  }
  await deliverManagerResult(runPath, key, input, result, cancellation);
}

function echoesEnvironment(value, environment, ...tokens) {
  // Match the shared redactor's 12-character boundary even after rotation.
  const values = [...tokens, ...Object.values(environment?.values ?? {})].filter(item => typeof item === "string" && item.length >= 12);
  if (!values.length) return false;
  const echoed = part => typeof part === "string" ? values.some(secret => part.includes(secret))
    : part && typeof part === "object" && Object.values(part).some(echoed);
  return echoed(value);
}
