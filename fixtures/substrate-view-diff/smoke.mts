import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { computeComparisonDiff, listReviewViewCommits } from "../../apps/server/src/modules/review-view/commits.ts";
import { computeDiffSnapshot } from "../../apps/server/src/modules/review-view/diff.ts";

const exec = promisify(execFile);
const root = await mkdtemp(join(tmpdir(), "view-diff-"));
const cert = join(root, "tls.crt");
const key = join(root, "tls.key");
const placeholder = "Bearer substrate-egress-placeholder";
const name = "substrate-view-diff-smoke";
let scenario;
let upstream;

async function body(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function gitHttp(request, response, url) {
  assert.match(url.pathname, /^\/project\.git\/(?:info\/refs|git-upload-pack)$/);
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
  return { view: `https://view.fixture:${port}`, git: `https://git.fixture:${port}` };
}

async function handle(request, response) {
  assert.equal(request.headers.authorization, placeholder);
  const { view, git } = origins();
  const url = new URL(request.url, "https://" + request.headers.host);
  if (url.origin === git) return gitHttp(request, response, url);
  assert.equal(url.origin, view);
  if (url.pathname === "/internal/substrate/view-diff/input") {
    assert.equal(request.method, "GET");
    return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(scenario.input));
  }
  assert.equal(request.method, "PUT");
  assert.equal(url.pathname, "/internal/substrate/view-diff/example-range/result");
  scenario.result = JSON.parse((await body(request)).toString("utf8"));
  response.writeHead(204).end();
}

try {
  await exec("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=view.fixture",
    "-addext", "subjectAltName=DNS:view.fixture,DNS:git.fixture", "-keyout", key, "-out", cert]);
  const work = join(root, "work");
  await exec("git", ["init", "-q", work]);
  const git = args => exec("git", ["-C", work, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", ...args]);
  async function commit(content, message) {
    await writeFile(join(work, "a.txt"), content);
    await git(["add", "a.txt"]);
    await git(["commit", "-qm", message]);
    return (await git(["rev-parse", "HEAD"])).stdout.trim();
  }
  const baseSha = await commit("base\nold\n", "base");
  const toSha = await commit("base\nnew\n", "comparison endpoint");
  const headSha = await commit("base\nnew\nhead-only\n", "saved head");
  await git(["clone", "--bare", work, join(root, "project.git")]);
  const full = await computeDiffSnapshot({ cwd: work, baseSha, startSha: baseSha, headSha });
  full.commits = (await listReviewViewCommits(work, baseSha, headSha)).commits;
  const expected = await computeComparisonDiff({ cwd: work, fromSha: baseSha, toSha, full });
  assert.ok(Object.values(expected.map).some(entries => entries.some(entry => entry && entry !== "undone")));

  upstream = createServer({ key: await readFile(key), cert: await readFile(cert) }, (request, response) => {
    void handle(request, response).catch(error => {
      scenario.error ??= error;
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });
  await new Promise((resolve, reject) => upstream.listen(0, "127.0.0.1", resolve).once("error", reject));
  const { view, git: gitOrigin } = origins();
  const input = { runId: "example-range", repositoryUrl: gitOrigin + "/project.git", fromSha: baseSha, toSha, full };
  const missing = "f".repeat(40);
  for (const test of [
    { name: "exact-saved-range", input },
    { name: "foreign-origin", input: { ...input, repositoryUrl: view + "/project.git" } },
    { name: "oversized-input", input: { ...input, padding: "x".repeat(16 * 1024 * 1024) } },
    { name: "unfetched-commit", input: { ...input, toSha: missing, full: {
      ...full, commits: [...full.commits, { ...full.commits[0], sha: missing }],
    } } },
  ]) {
    scenario = { ...test, gitReads: 0 };
    const outcome = await exec("docker", ["run", "--rm", "--name", name, "--network", "host",
      "--add-host", "view.fixture:127.0.0.1", "--add-host", "git.fixture:127.0.0.1",
      "-v", cert + ":/fixture-ca.pem:ro", "-e", "NODE_EXTRA_CA_CERTS=/fixture-ca.pem", "-e", "GIT_SSL_CAINFO=/fixture-ca.pem",
      "-e", `CI_AGENT_VIEW_DIFF_ORIGIN=${view}`, "-e", `CI_AGENT_VIEW_DIFF_REPOSITORY_ORIGIN=${gitOrigin}`,
      "substrate-view-diff"], { timeout: 40_000 }).then(result => ({ ok: true, result }), error => ({ ok: false, error }));
    if (scenario.error) throw scenario.error;
    if (test.name === "foreign-origin" || test.name === "oversized-input") {
      assert.equal(outcome.ok, false);
      assert.equal(scenario.gitReads, 0);
      assert.equal(scenario.result, undefined);
    } else {
      if (!outcome.ok) throw outcome.error;
      assert.ok(scenario.gitReads > 0);
      assert.deepEqual(scenario.result, test.name === "exact-saved-range" ? {
        headSha, fromSha: baseSha, toSha, status: "ready", ...expected,
      } : { headSha, fromSha: baseSha, toSha: missing, status: "failed" });
    }
    console.log(JSON.stringify({ event: "view-diff-image-proof", scenario: test.name, gitReads: scenario.gitReads }));
  }
} finally {
  upstream?.close();
  upstream?.closeAllConnections();
  await exec("docker", ["rm", "--force", name]).catch(() => undefined);
  await rm(root, { recursive: true, force: true });
}
