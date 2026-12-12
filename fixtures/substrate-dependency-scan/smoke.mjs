import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const root = await mkdtemp(join(tmpdir(), "go-scan-"));
const cert = join(root, "tls.crt");
const key = join(root, "tls.key");
const namespace = "internal.example.test/api";
const placeholder = "Bearer substrate-egress-placeholder";
const name = "substrate-go-scan-smoke";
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
      targetSha: scenario.targetSha, modules: [scenario.oversized ? "x".repeat(65 * 1024) : namespace],
    }));
  }
  assert.equal(request.method, "PUT");
  assert.equal(url.pathname, "/internal/substrate/scans/scan-proof/result");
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
  await git(["add", "client.go"]);
  await git(["commit", "-qm", "pinned"]);
  await git(["branch", "pinned-scan"]);
  const pinned = (await git(["rev-parse", "HEAD"])).stdout.trim();
  await writeFile(join(work, "client.go"), source("Newer"));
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
    { name: "foreign-origin", targetSha: pinned, invalidOrigin: true },
    { name: "oversized-input", targetSha: pinned, oversized: true },
  ]) {
    scenario = { ...test, gitReads: 0 };
    const outcome = await exec("docker", ["run", "--rm", "--name", name, "--network", "host",
      "--add-host", "scan.fixture:127.0.0.1", "--add-host", "git.fixture:127.0.0.1",
      "-v", cert + ":/fixture-ca.pem:ro", "-e", "NODE_EXTRA_CA_CERTS=/fixture-ca.pem", "-e", "GIT_SSL_CAINFO=/fixture-ca.pem",
      "-e", `CI_AGENT_SCAN_ORIGIN=${scan}`, "-e", `CI_AGENT_SCAN_REPOSITORY_ORIGIN=${gitOrigin}`,
      "substrate-go-scan"], { timeout: 40_000 }).then(result => ({ ok: true, result }), error => ({ ok: false, error }));
    if (scenario.error) throw scenario.error;
    if (test.invalidOrigin || test.oversized) {
      assert.equal(outcome.ok, false);
      assert.equal(scenario.gitReads, 0);
      assert.equal(scenario.result, undefined);
    } else {
      if (!outcome.ok) throw outcome.error;
      assert.ok(scenario.gitReads > 0);
      assert.deepEqual(scenario.result, test.name === "pinned-sha" ? {
        targetSha: pinned, status: "completed", files: { "client.go": [
          { spec: `${namespace}/v1`, name: "Pinned", line: 3 },
        ] },
      } : { targetSha: test.targetSha, status: "failed" });
    }
    console.log(JSON.stringify({ event: "go-symbol-scan-image-proof", scenario: test.name, gitReads: scenario.gitReads }));
  }
} finally {
  upstream?.close();
  upstream?.closeAllConnections();
  await exec("docker", ["rm", "--force", name]).catch(() => undefined);
  await rm(root, { recursive: true, force: true });
}
