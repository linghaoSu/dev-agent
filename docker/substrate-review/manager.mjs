import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { chmod, link, lstat, mkdir, open, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { parseReviewPayload } from "./review-payload.ts";
import { actorOrigin, checkoutReceipt, discoverReview, poll, readSmall, readSmallBytes, request } from "./actor-io.mjs";

const controller = new AbortController();
for (const name of ["SIGTERM", "SIGINT"]) process.once(name, () => controller.abort());
const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30 * 60_000)]);
const runnerUrl = "http://127.0.0.1:8091";
const tokenPath = "/run/ci-agent-control/token";
const output = "/run/ci-agent-output";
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

function resultSignature(key, input, body, kind) {
  const context = Buffer.from(`ci-agent.substrate.review.${kind}.v1\n${input.runId}\n${input.actorUid}\n`);
  return sign(null, Buffer.concat([context, createHash("sha256").update(body).digest()]), key).toString("base64url");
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

async function waitForCheckout(input) {
  await poll(async () => {
    const receipt = await readSmall(checkoutReceipt, 8192).then(JSON.parse).catch(error => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (!receipt) return undefined;
    if (receipt.runId !== input.runId || receipt.targetSha !== input.targetSha || receipt.baseSha !== input.baseSha
      || receipt.sourceBranch !== input.sourceBranch || receipt.state !== "ready") throw new Error("Workspace checkout failed or did not match the run");
    return receipt;
  }, signal);
}

function validateReceipt(receipt, input, digest) {
  if (receipt.runId !== input.runId || receipt.targetSha !== input.targetSha || receipt.promptDigest !== digest) {
    throw new Error("Runner receipt does not match review input");
  }
}

async function runReview(input, token) {
  await waitForCheckout(input);
  await poll(() => request(`${runnerUrl}/healthz`, { signal, token, codeOnly: true }), signal);
  const { runId, targetSha, prompt } = input;
  const runUrl = `${runnerUrl}/runs/${runId}`;
  const digest = createHash("sha256").update(prompt).digest("hex");
  const rebase = input.outputKind === "rebase" ? { baseSha: input.baseSha, sourceRef: `refs/heads/${input.sourceBranch}` } : undefined;
  const implementation = input.outputKind === "approved-mr-implementation";
  const body = { targetSha, prompt, ...(rebase ? { rebase } : {}), ...(implementation ? { implementation: true } : {}) };
  if (Buffer.byteLength(JSON.stringify(body)) > 1024 * 1024) throw new Error("Review input exceeds Runner request limit");
  await poll(() => request(runUrl, { method: "PUT", body, signal, token, codeOnly: true }), signal);
  const terminal = await poll(async () => {
    const status = await request(runUrl, { signal, token });
    if (!status) return undefined;
    validateReceipt(status, input, digest);
    return status.state === "running" ? undefined : status;
  }, signal);
  const saved = JSON.parse(await readSmall(`${output}/result.json`, 16 * 1024));
  validateReceipt(saved, input, digest);
  if (saved.state !== terminal.state || saved.exitCode !== terminal.exitCode || saved.signal !== terminal.signal
    || !["exited", "failed", "cancelled"].includes(saved.state)) throw new Error("Runner result was not durable");
  if (saved.state !== "exited" || saved.exitCode !== 0) return { targetSha, status: "failed",
    ...(Number.isInteger(saved.exitCode) && saved.exitCode > 0 && saved.exitCode <= 255 ? { exitCode: saved.exitCode } : {}) };

  if (rebase || implementation) {
    if (implementation) {
      const answer = (await readSmall(`${output}/answer/final.txt`, 128 * 1024)).trim();
      if (saved.implementation !== true || terminal.implementation !== true || !answer.startsWith("实施候选已准备:")) {
        return { targetSha, status: "failed" };
      }
    }
    const candidate = saved.candidate;
    const hex40 = /^[a-f0-9]{40}$/;
    if ((rebase && (saved.rebase?.baseSha !== rebase.baseSha || saved.rebase?.sourceRef !== rebase.sourceRef))
      || !candidate || !hex40.test(candidate.candidateSha) || !hex40.test(candidate.candidateTree)
      || !/^[a-f0-9]{64}$/.test(candidate.bundleSha256)
      || candidate.candidateSha !== terminal.candidate?.candidateSha || candidate.candidateTree !== terminal.candidate?.candidateTree
      || candidate.bundleSha256 !== terminal.candidate?.bundleSha256) throw new Error("Invalid Runner candidate receipt");
    const bundlePath = `${output}/git-candidate.bundle`;
    const bundleInfo = await lstat(bundlePath);
    if (!bundleInfo.isFile() || bundleInfo.uid !== 0) throw new Error("Invalid Runner candidate ownership");
    const bytes = await readSmallBytes(bundlePath, 8 * 1024 * 1024);
    if ((implementation && !bytes.length) || createHash("sha256").update(bytes).digest("hex") !== candidate.bundleSha256) {
      throw new Error("Invalid Runner candidate digest");
    }
    return { status: "git-candidate", targetSha, baseSha: input.baseSha, candidateSha: candidate.candidateSha,
      candidateTree: candidate.candidateTree, bundleSha256: candidate.bundleSha256, bundle: bytes.toString("base64url") };
  }

  const answer = (await readSmall(`${output}/answer/final.txt`, 512 * 1024)).trim();
  if (input.outputKind === "mr-fix-plan" || input.outputKind === "issue-plan") {
    const plan = { targetSha, status: "planned", markdown: answer };
    if (!answer || answer.length > 256 * 1024 || Buffer.byteLength(JSON.stringify(plan)) > 512 * 1024) {
      throw new Error("Invalid plan result");
    }
    return plan;
  }
  const json = answer.replace(/^```(?:json)?\s*\n([\s\S]+)\n```$/i, "$1");
  const review = parseReviewPayload(json);
  const raw = JSON.parse(json);
  const findings = raw?.comments ?? raw?.findings ?? raw?.reviewComments ?? raw?.review_comments;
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
  const token = await provisionToken();
  const input = await discoverReview(origin, signal);
  const key = await managerPrivateKey();
  const { x: publicKey } = createPublicKey(key).export({ format: "jwk" });
  const runPath = `${origin}/internal/substrate/runs/${input.runId}`;
  await poll(() => request(`${runPath}/manager-key`, { method: "PUT", body: { publicKey }, signal,
    codeOnly: true, pending: [404] }), signal);
  let result;
  try { result = await runReview(input, token); }
  catch {
    const cancelSignal = AbortSignal.timeout(5000);
    await request(`${runnerUrl}/runs/${input.runId}`, { method: "DELETE", signal: cancelSignal, token, codeOnly: true })
      .catch(() => undefined);
    if (controller.signal.aborted) throw new Error("Review manager cancelled");
    result = { targetSha: input.targetSha, status: "failed" };
  }
  const resultSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)]);
  const { status, ...candidate } = result;
  const kind = status === "git-candidate" ? "git-candidate" : "result";
  const body = JSON.stringify(kind === "git-candidate" ? candidate : result);
  const signature = resultSignature(key, input, body, kind);
  await poll(() => request(`${runPath}/${kind}`, {
    method: "PUT", body, signature, signal: resultSignal, codeOnly: true,
  }), resultSignal);
} catch { console.error("Review manager failed"); process.exitCode = 1; }
