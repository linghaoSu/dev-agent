import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { computeComparisonDiff } from "../../apps/server/src/modules/review-view/commits.ts";
import {
  parseSubstrateViewDiffInput, VIEW_DIFF_BODY_MAX_BYTES, type SubstrateViewDiffInput,
} from "../../apps/server/src/runtime/substrate/view-diff-contract.ts";
import { poll, request } from "../substrate-review/actor-io.mjs";

const exec = promisify(execFile);
const signal = AbortSignal.timeout(10 * 60_000);

async function checkout(input: SubstrateViewDiffInput, cwd: string) {
  const git = (args: string[]) => exec("git", [
    "-c", "core.hooksPath=/dev/null", "-c", "protocol.allow=never", "-c", "protocol.https.allow=always",
    "-c", "http.followRedirects=false", "-c", "credential.helper=", ...args,
  ], { cwd, signal, maxBuffer: 256 * 1024 });
  await git(["init", "--quiet", "--template=", ...(input.full.headSha.length === 64 ? ["--object-format=sha256"] : [])]);
  const fetch = (sha: string) => git(["-c", "http.extraHeader=Authorization: Bearer substrate-egress-placeholder",
    "fetch", "--no-tags", "--", input.repositoryUrl, sha]);
  await fetch(input.full.headSha);
  const commits = new Set([input.full.headSha, input.full.baseSha, input.full.startSha, input.fromSha, input.toSha]);
  for (const commit of commits) {
    const ref = `${commit}^{commit}`;
    const read = () => git(["rev-parse", "--verify", ref]);
    const existing = await read().catch(() => undefined);
    if (!existing) await fetch(commit);
    if ((await read()).stdout.trim() !== commit) throw new Error("Comparison commit was not fetched exactly");
  }
}

function exactOrigin(configured: string | undefined) {
  const origin = URL.parse(configured ?? "");
  if (!origin || origin.protocol !== "https:" || origin.origin !== configured) throw new Error("Invalid comparison origin");
  return origin.origin;
}

async function fetchInput(origin: string) {
  const response = await fetch(`${origin}/internal/substrate/view-diff/input`, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]), redirect: "error",
    headers: { authorization: "Bearer substrate-egress-placeholder" },
  }).catch(() => undefined);
  if (!response) return;
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => undefined);
    if ([404, 429, 502, 503, 504].includes(response.status)) return;
    throw new Error("Comparison input request failed");
  }
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.length;
    if (length > VIEW_DIFF_BODY_MAX_BYTES) throw new Error("Comparison input exceeds size limit");
    chunks.push(Buffer.from(chunk));
  }
  return JSON.parse(Buffer.concat(chunks, length).toString("utf8"));
}

try {
  const origin = exactOrigin(process.env.CI_AGENT_VIEW_DIFF_ORIGIN);
  const repositoryOrigin = exactOrigin(process.env.CI_AGENT_VIEW_DIFF_REPOSITORY_ORIGIN);
  const value = await poll(() => fetchInput(origin), signal);
  const input = parseSubstrateViewDiffInput(value, repositoryOrigin);
  if (!input) throw new Error("Invalid comparison diff input");
  const identity = { headSha: input.full.headSha, fromSha: input.fromSha, toSha: input.toSha };
  const cwd = await mkdtemp(join(tmpdir(), "ci-view-diff-"));
  try {
    // The comparison reads git objects and never checks out repository-controlled files.
    let result: Awaited<ReturnType<typeof computeComparisonDiff>> | undefined;
    try { await checkout(input, cwd); result = await computeComparisonDiff({ ...input, cwd }); }
    catch { console.error("Comparison diff computation did not complete"); }
    const resultBody = JSON.stringify(result ? { ...identity, status: "ready", ...result } : { ...identity, status: "failed" });
    const body = Buffer.byteLength(resultBody) <= VIEW_DIFF_BODY_MAX_BYTES
      ? resultBody : JSON.stringify({ ...identity, status: "failed" });
    await poll(() => request(`${origin}/internal/substrate/view-diff/${input.runId}/result`, {
      method: "PUT", signal, body, codeOnly: true,
    }), signal);
  } finally { await rm(cwd, { recursive: true, force: true }); }
} catch { console.error("Comparison diff could not report a result"); process.exitCode = 1; }
