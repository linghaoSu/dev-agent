import { constants, open, rename, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

export const checkoutReceipt = "/run/ci-agent-checkout/checkout.json";
const actorToken = "substrate-egress-placeholder";
const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

// Runner can fail to export a candidate after a successful agent exit.
// Forward only a fixed stage verified against both versions of the receipt.
export function runnerFailureStage(saved, terminal) {
  return saved.implementation === true && saved.state === "failed" && saved.exitCode === 0
    && saved.error === "candidate_unavailable" && terminal.error === saved.error ? "candidate" : "process";
}

export function actorOrigin(configured = process.env.CI_AGENT_REVIEW_ORIGIN) {
  const url = URL.parse(configured ?? "");
  if (!url || url.protocol !== "https:" || configured !== url.origin) throw new Error("Invalid review origin");
  return url.origin;
}

export async function request(url, { signal, token = actorToken, method = "GET", body, signature, codeOnly = false,
  pending = [], allowedStatus, maxJsonBytes, contentType = "application/json", timeoutMs = 5000, responseHeader }) {
  let response;
  try {
    response = await fetch(url, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]), redirect: "error", method,
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": contentType }),
        ...(signature ? { "x-dev-agent-manager-signature": signature } : {}) },
      ...(body === undefined ? {} : { body: typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body) }),
    });
  } catch {
    signal.throwIfAborted();
    return undefined;
  }
  if (!response.ok || codeOnly) await response.body?.cancel().catch(() => undefined);
  if ([429, 502, 503, 504, ...pending].includes(response.status)) return undefined;
  if (codeOnly && response.status === allowedStatus) return response.status;
  if (!response.ok) throw new Error(`Request failed with HTTP ${response.status}`);
  if (codeOnly) return responseHeader ? { status: response.status, value: response.headers.get(responseHeader) } : response.status;
  if (maxJsonBytes === undefined) return response.json();
  if (!response.body) throw new Error("Missing JSON response");
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.length;
    if (length > maxJsonBytes) throw new Error("JSON response exceeds size limit");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks, length).toString("utf8"));
}

export async function poll(check, signal) {
  while (true) {
    signal.throwIfAborted();
    const value = await check();
    if (value !== undefined) return value;
    await delay(500, undefined, { signal });
  }
}

// Older Runner images decode StartRequest with DisallowUnknownFields() and
// reject the optional `glab` field with HTTP 400. Retry once without `glab`
// so newer Manager images stay compatible during rolling or pinned deployments.
export async function startRunnerRun(runUrl, { body, token, signal, browserPending, requester = request }) {
  let start = { method: "PUT", body, token, codeOnly: true };
  try {
    const status = await poll(() => requester(runUrl, { ...start, signal, allowedStatus: browserPending }), signal);
    return { status, start };
  } catch (error) {
    if (!body?.glab || error?.message !== "Request failed with HTTP 400") throw error;
    const { glab: _omitted, ...fallbackBody } = body;
    start = { method: "PUT", body: fallbackBody, token, codeOnly: true };
    const status = await poll(() => requester(runUrl, { ...start, signal, allowedStatus: browserPending }), signal);
    return { status, start };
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
    || typeof input.prompt !== "string" || !input.prompt || Buffer.byteLength(input.prompt) > 2 * 1024 * 1024
    || !repo || repo.protocol !== "https:" || repo.username || repo.password || repo.search || repo.hash) {
    throw new Error("Invalid review input");
  }
  return input;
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
    const { bytesRead } = await fd.read(bytes);
    if (bytesRead !== info.size) throw new Error("Actor handoff file changed during read");
    return bytes.subarray(0, bytesRead);
  } finally { await fd.close(); }
}

export async function atomicReceipt(path, value) {
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(value), { mode: 0o400 });
  await rename(tmp, path);
}

export function validViewRound(round) {
  if (typeof round?.viewId !== "string" || !round.viewId || round.viewId.length > 128
    || typeof round.attempt !== "string" || !/^[A-Za-z0-9_-]{1,50}$/.test(round.attempt)
    || !round.files || typeof round.files !== "object" || Array.isArray(round.files)) return false;
  const paths = /^(?:(?:diff-manifest|context|previous|plan-manifest)\.json|groups\/[A-Za-z0-9_-]{1,128}\/(?:diff-manifest|context)\.json)$/;
  const files = Object.entries(round.files);
  return files.length <= 8 && Buffer.byteLength(JSON.stringify(round.files)) <= 768 * 1024
    && files.every(([name, content]) => paths.test(name) && typeof content === "string" && content.length <= 512 * 1024);
}
