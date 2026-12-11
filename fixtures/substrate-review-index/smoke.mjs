import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";
import { parseSubstrateReviewIndexResult } from "../../packages/shared/src/substrate-review-index.ts";

const exec = promisify(execFile);
const root = await mkdtemp(join(tmpdir(), "review-index-"));
const cert = join(root, "tls.crt");
const key = join(root, "tls.key");
const runId = "review-index-" + "c".repeat(40);
const placeholder = "Bearer substrate-egress-placeholder";
const name = "substrate-review-index-smoke";
let scenario;
let upstream;

async function body(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function gitHttp(request, response, url) {
  assert.match(url.pathname, /^\/consumer\.git\/(?:info\/refs|git-upload-pack)$/);
  assert.match(request.method, /^(GET|POST)$/);
  assert.ok(!request.url.includes("git-receive-pack"));
  scenario.gitReads += 1;
  const data = await body(request);
  const result = await new Promise((resolve, reject) => {
    const child = execFile("git", ["http-backend"], { encoding: "buffer", env: {
      ...process.env, GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: "1", PATH_INFO: url.pathname,
      QUERY_STRING: url.search.slice(1), REQUEST_METHOD: request.method,
      CONTENT_TYPE: request.headers["content-type"] ?? "", CONTENT_LENGTH: String(data.length),
    } }, (error, stdout) => error ? reject(error) : resolve(stdout));
    child.stdin.end(data);
  });
  const separator = result.indexOf("\r\n\r\n");
  assert.ok(separator > 0);
  for (const field of result.subarray(0, separator).toString("utf8").split("\r\n")) {
    const colon = field.indexOf(":");
    const name = field.slice(0, colon);
    const value = field.slice(colon + 1).trim();
    if (name.toLowerCase() === "status") response.statusCode = Number(value.split(" ")[0]);
    else response.setHeader(name, value);
  }
  response.end(result.subarray(separator + 4));
}

function origins() {
  const { port } = upstream.address();
  return { scan: `https://scan.fixture:${port}`, git: `https://git.fixture:${port}` };
}

async function handle(request, response) {
  assert.equal(request.headers.authorization, placeholder);
  const { scan, git } = origins();
  const url = new URL(request.url, "https://" + request.headers.host);
  if (url.origin === git) return gitHttp(request, response, url);
  assert.equal(url.origin, scan);
  if (url.pathname === "/internal/substrate/review-index/input") {
    assert.equal(request.method, "GET");
    return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      runId, repositoryUrl: (scenario.invalidOrigin ? scan : git) + "/consumer.git",
      headSha: scenario.headSha, previousHeadSha: scenario.previousHeadSha,
      commits: [scenario.headSha, scenario.previousHeadSha], ...(scenario.oversized ? { extra: "x".repeat(10 * 1024) } : {}),
    }));
  }
  assert.equal(request.method, "PUT");
  assert.equal(url.pathname, "/internal/substrate/review-index/" + runId + "/result");
  scenario.result = JSON.parse((await body(request)).toString("utf8"));
  response.writeHead(204).end();
}

async function diagnosticOverlay() {
  const source = await readFile(new URL("../../docker/substrate-review-index/extract.mjs", import.meta.url), "utf8");
  let instrumented = source.replace("export async function extractIndex", "async function extractIndexOriginal");
  for (const [line, phase] of [
    ['  await git(["init"', "git-init"],
    ['  await git(["-c", "http.extraHeader', "git-fetch"],
    ['  for (const sha of [input.headSha', "git-exact-refs"],
    ['  await git(["merge-base"', "git-ancestry"],
    ['    const entries =', "archive-enumerate"],
    ['    await git(["archive"', "archive-create"],
    ['    await exec("tar"', "archive-extract"],
    ['    await exec("node"', "compiler"],
    ['    const info =', "artifact"],
  ]) {
    assert.ok(instrumented.includes(line));
    instrumented = instrumented.replace(line, "  phase = " + JSON.stringify(phase) + ";\n" + line);
  }
  instrumented += `
let phase = "before-git";
export async function extractIndex(input) {
  try { return await extractIndexOriginal(input); }
  catch (error) {
    const code = typeof error.code === "number" ? error.code : "none";
    console.error("index-proof-phase=" + phase + " exit=" + code);
    throw error;
  }
}
`;
  const output = join(root, "index-diagnostic.mjs");
  await writeFile(output, instrumented);
  return output;
}

try {
  await exec("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=scan.fixture",
    "-addext", "subjectAltName=DNS:scan.fixture,DNS:git.fixture", "-keyout", key, "-out", cert]);
  const work = join(root, "work");
  await exec("git", ["init", "-q", work]);
  const git = args => exec("git", ["-C", work, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", ...args]);
  const source = symbol => `export function ${symbol}() { return 1; }\nexport function caller() { return ${symbol}(); }\n`;
  await writeFile(join(work, "src.ts"), source("priorSymbol"));
  await writeFile(join(work, "tsconfig.json"), JSON.stringify({
    compilerOptions: { strict: true, target: "ES2020" }, include: ["src.ts"],
  }));
  await git(["add", "src.ts", "tsconfig.json"]);
  await git(["commit", "-qm", "previous review"]);
  const previousHeadSha = (await git(["rev-parse", "HEAD"])).stdout.trim();
  await writeFile(join(work, "src.ts"), source("currentSymbol"));
  await git(["commit", "-qam", "pinned new head"]);
  const headSha = (await git(["rev-parse", "HEAD"])).stdout.trim();
  await git(["branch", "actually-reviewed"]);
  await writeFile(join(work, "src.ts"), source("futureSymbol"));
  await git(["commit", "-qam", "future default HEAD"]);
  const futureHeadSha = (await git(["rev-parse", "HEAD"])).stdout.trim();
  await git(["switch", "-qc", "unsupported-tree", headSha]);
  await symlink("/outside/source.ts", join(work, "linked.ts"));
  await git(["add", "linked.ts"]);
  await git(["commit", "-qm", "tracked external source link"]);
  const linkHeadSha = (await git(["rev-parse", "HEAD"])).stdout.trim();
  await git(["switch", "-qc", "no-typescript-config", headSha]);
  await git(["rm", "tsconfig.json"]);
  await git(["commit", "-qm", "remove TypeScript configuration"]);
  const noConfigHeadSha = (await git(["rev-parse", "HEAD"])).stdout.trim();
  await git(["switch", "-qc", "workspace-vue-required", headSha]);
  await writeFile(join(work, "Widget.vue"), `<script setup lang="ts">const state = 1;</script>
<template>{{ state }}</template>`);
  await git(["add", "Widget.vue"]);
  await git(["commit", "-qm", "add Vue workspace source"]);
  const vueHeadSha = (await git(["rev-parse", "HEAD"])).stdout.trim();
  await git(["switch", "--detach", futureHeadSha]);
  await git(["clone", "--bare", work, join(root, "consumer.git")]);

  upstream = createServer({ key: await readFile(key), cert: await readFile(cert) }, (request, response) => {
    void handle(request, response).catch(error => {
      scenario.error ??= error;
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });
  await new Promise((resolve, reject) => upstream.listen(0, "127.0.0.1", resolve).once("error", reject));
  const { scan, git: gitOrigin } = origins();
  for (const test of [
    { name: "pinned-two-heads", headSha, previousHeadSha },
    { name: "missing-prior", headSha, previousHeadSha: "f".repeat(40) },
    { name: "future-prior", headSha, previousHeadSha: futureHeadSha },
    { name: "tracked-symlink", headSha: linkHeadSha, previousHeadSha },
    { name: "missing-typescript-config", headSha: noConfigHeadSha, previousHeadSha },
    { name: "vue-toolchain-required", headSha: vueHeadSha, previousHeadSha },
    { name: "foreign-origin", headSha, previousHeadSha, invalidOrigin: true },
    { name: "oversized-input", headSha, previousHeadSha, oversized: true },
  ]) {
    scenario = { ...test, gitReads: 0 };
    const dockerArgs = ["run", "--rm", "--name", name, "--network", "host",
      "--add-host", "scan.fixture:127.0.0.1", "--add-host", "git.fixture:127.0.0.1",
      "-v", cert + ":/fixture-ca.pem:ro", "-e", "NODE_EXTRA_CA_CERTS=/fixture-ca.pem", "-e", "GIT_SSL_CAINFO=/fixture-ca.pem",
      "-e", `CI_AGENT_REVIEW_INDEX_ORIGIN=${scan}`, "-e", `CI_AGENT_REVIEW_INDEX_REPOSITORY_ORIGIN=${gitOrigin}`];
    const outcome = await exec("docker", [...dockerArgs, "substrate-review-index"], { timeout: 40_000 })
      .then(result => ({ ok: true, result }), error => ({ ok: false, error }));
    if (scenario.error) throw scenario.error;
    if (test.invalidOrigin || test.oversized) {
      assert.equal(outcome.ok, false);
      assert.equal(scenario.gitReads, 0);
      assert.equal(scenario.result, undefined);
    } else {
      if (!outcome.ok) throw outcome.error;
      assert.ok(scenario.gitReads > 0);
      const result = parseSubstrateReviewIndexResult(scenario.result, {
        runId, repositoryUrl: gitOrigin + "/consumer.git", headSha: test.headSha,
        previousHeadSha: test.previousHeadSha, commits: [test.headSha, test.previousHeadSha],
      });
      if (test.name === "pinned-two-heads") {
        if (result?.status !== "completed") {
          const overlay = (await diagnosticOverlay()) + ":/opt/review-index/extract.mjs:ro";
          const diagnostic = await exec("docker", [...dockerArgs, "-v", overlay, "substrate-review-index"], { timeout: 40_000 })
            .then(value => value.stderr, error => error.stderr ?? "");
          const phase = diagnostic.match(/index-proof-phase=[a-z-]+ exit=(?:\d+|none)/)?.[0];
          console.error(JSON.stringify({ event: "review-index-phase-diagnostic", gitReads: scenario.gitReads, phase }));
        }
        assert.equal(result?.status, "completed");
        const [current, previous] = result.indexes.map(index => JSON.parse(gunzipSync(Buffer.from(index.gzip, "base64"))));
        const symbols = index => index.files["src.ts"].symbols.map(symbol => symbol.id);
        assert.ok(symbols(current).includes("src.ts#currentSymbol"));
        assert.ok(symbols(previous).includes("src.ts#priorSymbol"));
        assert.ok(!symbols(current).includes("src.ts#futureSymbol"));
      } else assert.deepEqual(result, { headSha: test.headSha, status: "failed" });
    }
    console.log(JSON.stringify({ event: "review-index-image-proof", scenario: test.name, gitReads: scenario.gitReads }));
  }
} finally {
  upstream?.close();
  upstream?.closeAllConnections();
  await exec("docker", ["rm", "--force", name]).catch(() => undefined);
  await rm(root, { recursive: true, force: true });
}
