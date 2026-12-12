import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";

const exec = promisify(execFile);
const root = await mkdtemp(join(tmpdir(), "go-scan-"));
const cert = join(root, "tls.crt");
const key = join(root, "tls.key");
const namespace = "internal.example.test/api";
const placeholder = "Bearer substrate-egress-placeholder";
const analysis = process.env.SCAN_PROOF_ANALYSIS;
assert.ok(analysis === "typescript" || analysis === "mixed");
const name = "substrate-code-index-smoke";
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
  if (url.pathname === "/internal/substrate/scans/input") {
    assert.equal(request.method, "GET");
    return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      runId: "scan-proof", repositoryUrl: (scenario.invalidOrigin ? scan : git) + "/consumer.git",
      targetSha: scenario.targetSha, analysis,
      modules: scenario.oversized ? ["x".repeat(65 * 1024)] : analysis === "mixed" ? [namespace] : [],
    }));
  }
  assert.equal(request.method, "PUT");
  if (url.pathname === "/internal/substrate/scans/scan-proof/index") {
    assert.equal(request.headers["content-type"], "application/gzip");
    assert.equal(request.headers["x-dev-agent-target-sha"], scenario.targetSha);
    assert.equal(scenario.index, undefined);
    const payload = await body(request);
    assert.ok(payload.length <= 9 * 1024 * 1024);
    scenario.index = JSON.parse(gunzipSync(payload, { maxOutputLength: 128 * 1024 * 1024 }).toString("utf8"));
    if (scenario.rejectIndex) return response.writeHead(409).end();
    return response.writeHead(204).end();
  }
  assert.equal(url.pathname, "/internal/substrate/scans/scan-proof/result");
  assert.equal(scenario.result, undefined);
  scenario.result = JSON.parse((await body(request)).toString("utf8"));
  response.writeHead(204).end();
}

try {
  await exec("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=scan.fixture",
    "-addext", "subjectAltName=DNS:scan.fixture,DNS:git.fixture", "-keyout", key, "-out", cert]);
  const work = join(root, "work");
  await exec("git", ["init", "-q", work]);
  const git = args => exec("git", ["-C", work, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", ...args]);
  const source = symbol => `package consumer\nimport api "${namespace}/v1"\nfunc use() { _ = api.${symbol} }\n`;
  await writeFile(join(work, "client.go"), source("Pinned"));
  const ts = symbol => `import { ${symbol} } from "${namespace}/v1";\nexport const answer = ${symbol};\n`;
  await writeFile(join(work, "client.ts"), ts("Pinned"));
  await writeFile(join(work, "tsconfig.json"), '{"include":["client.ts"]}');
  await git(["add", "client.go", "client.ts", "tsconfig.json"]);
  await git(["commit", "-qm", "pinned"]);
  await git(["branch", "pinned-scan"]);
  const pinned = (await git(["rev-parse", "HEAD"])).stdout.trim();
  await writeFile(join(work, "client.go"), source("Newer"));
  await writeFile(join(work, "client.ts"), ts("Newer"));
  await git(["commit", "-qam", "newer default HEAD"]);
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
    { name: "pinned-sha", targetSha: pinned },
    { name: "missing-sha", targetSha: "f".repeat(40) },
    { name: "rejected-index", targetSha: pinned, rejectIndex: true },
    { name: "foreign-origin", targetSha: pinned, invalidOrigin: true },
    { name: "oversized-input", targetSha: pinned, oversized: true },
  ]) {
    scenario = { ...test, gitReads: 0 };
    const outcome = await exec("docker", ["run", "--rm", "--name", name, "--network", "host",
      "--add-host", "scan.fixture:127.0.0.1", "--add-host", "git.fixture:127.0.0.1",
      "-v", cert + ":/fixture-ca.pem:ro", "-e", "NODE_EXTRA_CA_CERTS=/fixture-ca.pem", "-e", "GIT_SSL_CAINFO=/fixture-ca.pem",
      "-e", `CI_AGENT_SCAN_ORIGIN=${scan}`, "-e", `CI_AGENT_SCAN_REPOSITORY_ORIGIN=${gitOrigin}`,
      "-e", `CI_AGENT_SCAN_ANALYSIS=${analysis}`, "substrate-code-index"], { timeout: 40_000 }).then(result => ({ ok: true, result }), error => ({ ok: false, error }));
    if (scenario.error) throw scenario.error;
    if (test.invalidOrigin || test.oversized) {
      assert.equal(outcome.ok, false);
      assert.equal(scenario.gitReads, 0);
      assert.equal(scenario.result, undefined);
    } else {
      if (!outcome.ok) throw outcome.error;
      assert.ok(scenario.gitReads > 0);
      const files = analysis === "mixed" ? { files: { "client.go": [
        { spec: `${namespace}/v1`, name: "Pinned", line: 3 },
      ] } } : {};
      const success = test.name === "pinned-sha";
      const partial = test.rejectIndex && analysis === "mixed";
      assert.deepEqual(scenario.result, success || partial ? {
        targetSha: pinned, status: "completed", analysis, index: success ? "ready" : "failed", ...files,
      } : { targetSha: test.targetSha, status: "failed", analysis });
      if (success || test.rejectIndex) {
        assert.equal(scenario.index?.version, 9);
        const refs = scenario.index.files["client.ts"]?.externalRefs ?? [];
        assert.ok(refs.some(ref => ref.spec === `${namespace}/v1` && ref.name === "Pinned"));
        assert.ok(!refs.some(ref => ref.name === "Newer"));
      }
    }
    console.log(JSON.stringify({ event: "symbol-index-image-proof", analysis, scenario: test.name, gitReads: scenario.gitReads }));
  }
} finally {
  upstream?.close();
  upstream?.closeAllConnections();
  await exec("docker", ["rm", "--force", name]).catch(() => undefined);
  await rm(root, { recursive: true, force: true });
}
