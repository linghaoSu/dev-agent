import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { join } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);
const runtime = process.env.RUNNER_TEMP;
assert.ok(runtime && process.env.GITHUB_ACTIONS === "true", "Run this fixture on a GitHub runner");
const dir = await mkdtemp(join(runtime, "checkout-equivalence-"));
const token = "Bearer substrate-egress-placeholder";
const runId = "df8e1254-2585-4adb-b296-583fb5a0026c";
const actorUid = "b66a98a5-fae9-470b-8a85-a37dfa43af96";
const reviewPath = "/internal/substrate/run/input";
const sessionPath = "/internal/substrate/session/checkout";
const repository = "/synthetic/project.git";
const stats = { review: 0, session: 0, advertisements: 0, packs: 0 };
const cert = join(dir, "fixture.pem");
const key = join(dir, "fixture-key.pem");
const source = join(dir, "source");
let server;
let rejectBranch = false;

function git(args) {
  return execFileSync("git", args, {
    encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "Fixture", GIT_COMMITTER_NAME: "Fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_EMAIL: "fixture@example.invalid" },
  }).trim();
}

async function seed() {
  git(["init", "--quiet", "--object-format=sha1", "--initial-branch=main", source]);
  await writeFile(join(source, "README"), "synthetic original\n");
  git(["-C", source, "add", "README"]);
  git(["-C", source, "commit", "--quiet", "--no-gpg-sign", "-m", "Synthetic base"]);
  const baseSha = git(["-C", source, "rev-parse", "HEAD"]);
  await writeFile(join(source, "README"), "synthetic target\n");
  git(["-C", source, "commit", "--quiet", "--no-gpg-sign", "-am", "Synthetic target"]);
  const targetSha = git(["-C", source, "rev-parse", "HEAD"]);
  await mkdir(join(dir, "synthetic"));
  const bare = join(dir, "synthetic", "project.git");
  git(["clone", "--quiet", "--bare", source, bare]);
  await writeFile(join(bare, "git-daemon-export-ok"), "");
  return { baseSha, targetSha };
}

async function gitHttp(request, reply, url) {
  const advertise = request.method === "GET" && url.pathname === repository + "/info/refs" &&
    url.search === "?service=git-upload-pack";
  const upload = request.method === "POST" && url.pathname === repository + "/git-upload-pack" && !url.search;
  if (!advertise && !upload) return reply.writeHead(404).end();
  const blocks = [];
  let size = 0;
  for await (const block of request) {
    size += block.length;
    if (size > 64 * 1024) return reply.writeHead(413).end();
    blocks.push(block);
  }
  const backend = spawnSync("git", ["http-backend"], {
    input: Buffer.concat(blocks), timeout: 5000, maxBuffer: 2 * 1024 * 1024,
    env: { PATH: process.env.PATH, GIT_PROJECT_ROOT: dir, PATH_INFO: url.pathname,
      REQUEST_METHOD: request.method, QUERY_STRING: url.search.slice(1),
      CONTENT_TYPE: request.headers["content-type"] ?? "", CONTENT_LENGTH: request.headers["content-length"] ?? "",
      HTTP_GIT_PROTOCOL: request.headers["git-protocol"] ?? "" },
  });
  const boundary = backend.stdout?.indexOf("\r\n\r\n") ?? -1;
  if (backend.status !== 0 || boundary < 0) return reply.writeHead(502).end();
  const headers = backend.stdout.subarray(0, boundary).toString("ascii").split("\r\n");
  const contentType = headers.find(header => header.startsWith("Content-Type: "))?.slice("Content-Type: ".length);
  if (!contentType || headers.some(header => header.startsWith("Status:"))) return reply.writeHead(502).end();
  if (advertise) stats.advertisements++;
  else stats.packs++;
  return reply.writeHead(200, { "content-type": contentType }).end(backend.stdout.subarray(boundary + 4));
}

async function serve(target) {
  await execute("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1",
    "-addext", "basicConstraints=critical,CA:TRUE", "-keyout", key, "-out", cert]);
  let origin;
  server = createServer({ key: await readFile(key), cert: await readFile(cert) }, (request, reply) => {
    if (request.headers.authorization !== token) return reply.writeHead(401).end();
    const url = new URL(request.url, "https://127.0.0.1");
    if (request.method === "GET" && !url.search && (url.pathname === reviewPath || url.pathname === sessionPath)) {
      const review = url.pathname === reviewPath;
      stats[review ? "review" : "session"]++;
      const input = { ...target, runId: review ? "synthetic-review" : runId, actorUid,
        targetBranch: rejectBranch ? "invalid.." : "main", repositoryUrl: origin + repository,
        ...(review ? { prompt: "Synthetic existing review prompt" } : {}) };
      return reply.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(input));
    }
    void gitHttp(request, reply, url).catch(() => reply.writeHead(502).end());
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  origin = "https://127.0.0.1:" + server.address().port;
  return origin;
}

async function checkout(image, origin, mode, target) {
  const workspace = join(dir, mode + "-workspace");
  const receiptDir = join(dir, mode + "-receipt");
  await Promise.all([mkdir(workspace), mkdir(receiptDir)]);
  await execute("sudo", ["chown", "0:0", workspace, receiptDir]);
  const args = ["run", "--rm", "--network", "host", "--cap-drop", "ALL", "--cap-add", "CHOWN",
    "--mount", `type=bind,source=${workspace},target=/workspace`,
    "--mount", `type=bind,source=${receiptDir},target=/run/ci-agent-checkout`,
    "--mount", `type=bind,source=${cert},target=/tmp/proof.pem,readonly`,
    "-e", "NODE_EXTRA_CA_CERTS=/tmp/proof.pem", "-e", "GIT_SSL_CAINFO=/tmp/proof.pem"];
  args.push("-e", (mode === "review" ? "CI_AGENT_REVIEW_ORIGIN=" : "CI_AGENT_SESSION_ORIGIN=") + origin, image);
  if (mode === "invalid") {
    await assert.rejects(execute("docker", args, { timeout: 60_000 }), error => error.code === 1);
  } else {
    await execute("docker", args, { timeout: 60_000 });
    assert.equal(git(["-c", `safe.directory=${workspace}`, "-C", workspace, "rev-parse", "HEAD"]), target.targetSha);
    assert.equal(git(["-c", `safe.directory=${workspace}`, "-C", workspace, "rev-parse", "refs/remotes/origin/main"]), target.baseSha);
    assert.equal(await readFile(join(workspace, "README"), "utf8"), "synthetic target\n");
  }
  const { stdout } = await execute("sudo", ["cat", join(receiptDir, "checkout.json")]);
  const record = JSON.parse(stdout);
  assert.deepEqual(record, { runId: mode === "review" ? "synthetic-review" : runId, ...target,
    state: mode === "invalid" ? "failed" : "ready" });
  return record;
}

try {
  const target = await seed();
  const origin = await serve(target);
  await execute("docker", ["build", "-f", "docker/substrate-review-checkout.Dockerfile", "-t", "checkout-equivalence:proof", "."],
    { timeout: 300_000 });
  const { stdout } = await execute("docker", ["image", "inspect", "--format", "{{.Id}}", "checkout-equivalence:proof"]);
  const image = stdout.trim();
  assert.match(image, /^sha256:[0-9a-f]{64}$/);
  const review = await checkout(image, origin, "review", target);
  assert.equal(stats.review, 1);
  assert.equal(stats.session, 0);
  assert.ok(stats.advertisements > 0 && stats.packs > 0);
  const afterReview = { ...stats };
  const session = await checkout(image, origin, "session", target);
  assert.equal(stats.review, 1);
  assert.equal(stats.session, 1);
  assert.ok(stats.advertisements > afterReview.advertisements && stats.packs > afterReview.packs);
  const afterSession = { ...stats };
  rejectBranch = true;
  await checkout(image, origin, "invalid", target);
  assert.deepEqual(stats, { ...afterSession, session: 2 });
  await writeFile(join(runtime, "substrate-checkout-equivalence.json"), JSON.stringify({ image, review, session,
    invalidRefRejectedBeforeFetch: true, routes: stats }, null, 2));
} finally {
  server?.closeAllConnections();
  await new Promise(resolve => server ? server.close(resolve) : resolve());
  await execute("sudo", ["chown", "-R", `${process.getuid()}:${process.getgid()}`, dir]);
  await rm(dir, { recursive: true, force: true });
}
