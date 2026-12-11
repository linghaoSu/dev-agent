import { constants, open, rename, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

export const checkoutReceipt = "/run/ci-agent-checkout/checkout.json";
const actorToken = "substrate-egress-placeholder";
const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

export function actorOrigin() {
  const configured = process.env.CI_AGENT_REVIEW_ORIGIN;
  const url = URL.parse(configured ?? "");
  if (!url || url.protocol !== "https:" || configured !== url.origin) throw new Error("Invalid review origin");
  return url.origin;
}

export async function request(url, { signal, token = actorToken, method = "GET", body, signature, codeOnly = false, pending = [] }) {
  let response;
  try {
    response = await fetch(url, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]), redirect: "error", method,
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(signature ? { "x-dev-agent-manager-signature": signature } : {}) },
      ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
    });
  } catch {
    signal.throwIfAborted();
    return undefined;
  }
  if (!response.ok || codeOnly) await response.body?.cancel().catch(() => undefined);
  if ([429, 502, 503, 504, ...pending].includes(response.status)) return undefined;
  if (!response.ok) throw new Error(`Request failed with HTTP ${response.status}`);
  return codeOnly ? response.status : response.json();
}

export async function poll(check, signal) {
  while (true) {
    signal.throwIfAborted();
    const value = await check();
    if (value !== undefined) return value;
    await delay(500, undefined, { signal });
  }
}

export async function discoverReview(origin, signal) {
  const input = await poll(() => request(`${origin}/internal/substrate/run/input`, { signal, pending: [404] }), signal);
  const repo = typeof input?.repositoryUrl === "string" ? URL.parse(input.repositoryUrl) : null;
  if (typeof input?.runId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(input.runId)
    || typeof input.actorUid !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(input.actorUid)
    || typeof input.targetSha !== "string" || !sha.test(input.targetSha)
    || typeof input.baseSha !== "string" || !sha.test(input.baseSha)
    || typeof input.targetBranch !== "string" || !input.targetBranch || input.targetBranch.length > 255
    || (input.outputKind !== undefined && !["mr-fix-plan", "issue-plan", "rebase", "approved-mr-implementation"].includes(input.outputKind))
    || (input.outputKind === "rebase"
      ? typeof input.sourceBranch !== "string" || !input.sourceBranch || input.sourceBranch.length > 255
        || !/^[a-f0-9]{40}$/.test(input.targetSha) || !/^[a-f0-9]{40}$/.test(input.baseSha)
        || !validGitIdentity(input.gitIdentity) || input.approvedPlan !== undefined
      : input.outputKind === "approved-mr-implementation"
        ? typeof input.sourceBranch !== "string" || !input.sourceBranch || input.sourceBranch.length > 255
          || input.baseSha !== input.targetSha || !/^[a-f0-9]{40}$/.test(input.targetSha)
          || typeof input.approvedPlan?.artifactId !== "string" || !/^[a-f0-9]{64}$/.test(input.approvedPlan?.planHash ?? "")
          || input.gitIdentity !== undefined
        : input.sourceBranch !== undefined || input.gitIdentity !== undefined || input.approvedPlan !== undefined)
    || (input.outputKind === "issue-plan"
      ? !Number.isSafeInteger(input.issueIid) || input.issueIid <= 0 || input.baseSha !== input.targetSha
      : input.issueIid !== undefined)
    || typeof input.prompt !== "string" || !input.prompt || Buffer.byteLength(input.prompt) > 2 * 1024 * 1024
    || !repo || repo.protocol !== "https:" || repo.username || repo.password || repo.search || repo.hash) {
    throw new Error("Invalid review input");
  }
  return input;
}

function validGitIdentity(value) {
  return value && [value.name, value.email].every(part => typeof part === "string" && /^[^\x00-\x1f\x7f]{1,256}$/.test(part));
}

export async function readSmall(file, limit) {
  return (await readSmallBytes(file, limit)).toString("utf8");
}

export async function readSmallBytes(file, limit) {
  const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await fd.stat();
    if (!info.isFile() || info.size > limit) throw new Error("Invalid actor handoff file");
    const bytes = Buffer.alloc(info.size + 1);
    let bytesRead = 0;
    while (bytesRead < bytes.length) {
      const read = await fd.read(bytes, bytesRead, bytes.length - bytesRead, bytesRead);
      if (!read.bytesRead) break;
      bytesRead += read.bytesRead;
    }
    if (bytesRead !== info.size) throw new Error("Actor handoff file changed during read");
    return bytes.subarray(0, bytesRead);
  } finally { await fd.close(); }
}

export async function atomicReceipt(path, value) {
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(value), { mode: 0o400 });
  await rename(tmp, path);
}
