import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import {
  GO_SCAN_INPUT_MAX_BYTES, GO_SCAN_RESULT_MAX_BYTES, parseGoDependencyScanInput, parseGoReferenceFiles,
} from "./dependency-go-refs.ts";

const exec = promisify(execFile);
const signal = AbortSignal.timeout(10 * 60_000);
const placeholder = "Bearer substrate-egress-placeholder";
const inputOrigin = validOrigin(process.env.CI_AGENT_SCAN_ORIGIN);
const repositoryOrigin = validOrigin(process.env.CI_AGENT_SCAN_REPOSITORY_ORIGIN);

function validOrigin(value) {
  const url = URL.parse(value ?? "");
  if (!url || url.protocol !== "https:" || url.origin !== value) throw new Error("Invalid dependency scan origin");
  return value;
}

async function readInput(parseInput) {
  const response = await fetch(`${inputOrigin}/internal/substrate/scans/input`, {
    redirect: "error", headers: { authorization: placeholder },
    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
  });
  if (!response.ok || !response.body) throw new Error("Dependency scan input unavailable");
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > GO_SCAN_INPUT_MAX_BYTES) throw new Error("Dependency scan input exceeds limit");
    chunks.push(chunk);
  }
  const input = parseInput(JSON.parse(Buffer.concat(chunks, bytes).toString("utf8")), repositoryOrigin);
  if (!input) throw new Error("Invalid dependency scan input");
  return input;
}

async function prepareCheckout(input, work) {
  const checkout = join(work, "repo");
  await mkdir(checkout);
  const git = args => exec("git", [
    "-c", "core.hooksPath=/dev/null", "-c", "protocol.allow=never", "-c", "protocol.https.allow=always",
    "-c", "http.followRedirects=false", "-c", "credential.helper=", ...args,
  ], {
    cwd: checkout, signal, maxBuffer: 256 * 1024,
    env: { PATH: process.env.PATH, HOME: work, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "/bin/false",
      ...(process.env.GIT_SSL_CAINFO ? { GIT_SSL_CAINFO: process.env.GIT_SSL_CAINFO } : {}) },
  });
  await git(["init", "--quiet", "--template=", ...(input.targetSha.length === 64 ? ["--object-format=sha256"] : [])]);
  await git(["-c", `http.extraHeader=Authorization: ${placeholder}`,
    "fetch", "--no-tags", "--depth=1", "--", input.repositoryUrl, input.targetSha]);
  await git(["checkout", "--quiet", "--detach", input.targetSha]);
  if ((await git(["rev-parse", "--verify", "HEAD"])).stdout.trim() !== input.targetSha) {
    throw new Error("Dependency scan checkout SHA differs");
  }
  return checkout;
}

export async function analyzeGo(input, work, checkout) {
  const request = join(work, "refs.json");
  await writeFile(request, JSON.stringify({ dir: checkout, modules: input.modules }), { flag: "wx" });
  const { stdout } = await exec("/usr/local/bin/ci-agent-goindex", ["refs", request], {
    signal, maxBuffer: GO_SCAN_RESULT_MAX_BYTES - 1024,
  });
  const result = JSON.parse(stdout);
  const files = result?.truncated === false && parseGoReferenceFiles(result.files);
  if (!files) throw new Error("Incomplete Go reference scan");
  return files;
}

export async function sendReceipt(runId, resource, body, options) {
  const response = await fetch(`${inputOrigin}/internal/substrate/scans/${runId}/${resource}`, {
    method: "PUT", redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]), body,
    headers: { authorization: placeholder, ...options },
  });
  await response.body?.cancel();
  if (!response.ok) throw new Error("Dependency scan receipt rejected");
}

export async function runScanner(parseInput, analyze, reportFailure) {
  const input = await readInput(parseInput);
  const work = await mkdtemp(join(tmpdir(), "ci-symbol-scan-"));
  try {
    let result;
    try { result = await analyze(input, work, await prepareCheckout(input, work), signal); }
    catch { console.error("Dependency scan did not complete"); }
    const body = JSON.stringify(result ?? reportFailure(input));
    if (Buffer.byteLength(body) > GO_SCAN_RESULT_MAX_BYTES) throw new Error("Dependency scan result exceeds limit");
    await sendReceipt(input.runId, "result", body, { "content-type": "application/json" });
  } finally { await rm(work, { recursive: true, force: true }); }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  await runScanner(parseGoDependencyScanInput,
    async (input, work, checkout) => ({ targetSha: input.targetSha, status: "completed", files: await analyzeGo(input, work, checkout) }),
    input => ({ targetSha: input.targetSha, status: "failed" }))
    .catch(() => { console.error("Dependency scan could not report a result"); process.exitCode = 1; });
}
