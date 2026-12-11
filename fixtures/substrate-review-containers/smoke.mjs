import assert from "node:assert/strict";
import { execFile as runFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const exec = promisify(runFile);
const root = await mkdtemp(path.join(os.tmpdir(), "substrate-review-containers-"));
const cert = path.join(root, "tls.crt");
const key = path.join(root, "tls.key");
const work = path.join(root, "repo");
const validReview = { changeSummary: "Synthetic checkout verified", comments: [] };
const prompt = "Return the fixture review result.";
const checkoutOnly = process.env.PROOF_CHECKOUT_ONLY === "1";
let test;

async function serve(server, port) {
  await new Promise((resolve, reject) => server.listen(port, "127.0.0.1", resolve).once("error", reject));
  return server;
}

async function requestBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function handler(serveRequest) {
  return (request, response) => void serveRequest(request, response).catch(error => {
    test.error ??= error;
    if (!response.headersSent) response.writeHead(500);
    response.end();
  });
}

async function gitBackend(request, response, url) {
  assert.match(request.method, /^(GET|POST)$/);
  assert.match(url.pathname, /^\/review\.git\/(?:info\/refs|git-upload-pack)$/);
  assert.ok(!request.url.includes("git-receive-pack"));
  const data = await requestBody(request);
  const result = await new Promise((resolve, reject) => {
    const child = runFile("git", ["http-backend"], { encoding: "buffer", env: {
      ...process.env, GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: "1", PATH_INFO: url.pathname, QUERY_STRING: url.search.slice(1),
      REQUEST_METHOD: request.method, CONTENT_TYPE: request.headers["content-type"] ?? "", CONTENT_LENGTH: String(data.length),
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
  console.log("Synthetic Git HTTP", request.method, url.pathname, response.statusCode);
  response.end(result.subarray(separator + 4));
}

await exec("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1",
  "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", key, "-out", cert]);
await mkdir(work);
const git = args => exec("git", ["-C", work, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", ...args]);
await git(["init", "-q"]);
await writeFile(path.join(work, "file.txt"), "base\n");
await git(["add", "file.txt"]);
await git(["commit", "-qm", "base"]);
const baseSha = (await git(["rev-parse", "HEAD"])).stdout.trim();
await writeFile(path.join(work, "file.txt"), "head\n");
await git(["commit", "-qam", "head"]);
const headSha = (await git(["rev-parse", "HEAD"])).stdout.trim();
await git(["clone", "--bare", work, path.join(root, "review.git")]);

const upstream = await serve(https.createServer({ key: await readFile(key), cert: await readFile(cert) }, handler(async (request, response) => {
  assert.equal(request.headers.authorization, "Bearer substrate-egress-placeholder");
  const url = new URL(request.url, "https://127.0.0.1");
  if (url.pathname === "/internal/substrate/run/input") {
    return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      runId: test.runId, actorUid: "f134d76d-e0c9-4fb2-b4f9-1f211ab66ad3",
      targetSha: test.targetSha, baseSha, targetBranch: "main", prompt,
      repositoryUrl: `https://127.0.0.1:${upstream.address().port}/review.git`,
    }));
  }
  if (url.pathname === `/internal/substrate/runs/${test.runId}/result`) {
    assert.equal(request.method, "PUT");
    test.result = JSON.parse(await requestBody(request));
    return response.writeHead(204).end();
  }
  await gitBackend(request, response, url);
})), 0);

async function diagnoseGitTransport(caPath, url, target, base) {
  const script = [
    'git -C /tmp init --quiet',
    'git -C /tmp -c protocol.allow=never -c protocol.https.allow=always -c http.followRedirects=false',
    '-c "http.extraHeader=Authorization: Bearer substrate-egress-placeholder" fetch --no-tags -- "$1" "$2" "$3"',
  ];
  try {
    const result = await exec("docker", ["run", "--rm", "--network", "host", "--entrypoint", "/bin/sh",
      "-e", "GIT_SSL_CAINFO=/test/ca.crt", "-v", caPath + ":/test/ca.crt:ro", "substrate-review-checkout",
      "-c", script[0] + " && " + script.slice(1).join(" "), "git-diagnostic", url, target, base], { timeout: 10_000 });
    console.log("Synthetic Git HTTPS exact fetch diagnostic succeeded", result.stderr.trim());
  } catch (error) {
    console.log("Synthetic Git HTTPS exact fetch diagnostic failed", error.stderr?.trim() || error.code);
  }
}

const runner = await serve(http.createServer(handler(async (request, response) => {
  assert.match(request.headers.authorization, /^Bearer [a-f0-9]{64}$/);
  if (request.url === "/healthz") return response.writeHead(204).end();
  assert.equal(request.url, `/runs/${test.runId}`);
  if (request.method === "DELETE") return response.writeHead(204).end();
  if (request.method === "PUT") {
    assert.deepEqual(JSON.parse(await requestBody(request)), { targetSha: test.targetSha, prompt });
    const actual = await exec("git", ["-c", `safe.directory=${test.workspace}`, "-C", test.workspace, "rev-parse", "HEAD", "refs/remotes/origin/main"]);
    assert.deepEqual(actual.stdout.trim().split("\n"), [test.targetSha, baseSha]);
    test.starts += 1;
    test.runnerReceipt = { runId: test.runId, targetSha: test.targetSha, promptDigest: createHash("sha256").update(prompt).digest("hex"), state: "exited", exitCode: 0 };
    await mkdir(path.join(test.output, "answer"), { recursive: true });
    await writeFile(path.join(test.output, "answer", "final.txt"), test.badAnswer ? '{"comments":[{}]}' : JSON.stringify(validReview));
    await writeFile(path.join(test.output, "result.json"), JSON.stringify(test.runnerReceipt));
    return response.writeHead(202).end();
  }
  return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(test.runnerReceipt));
})), 8091);

try {
  for (const scenario of checkoutOnly ? ["success", "missing-sha"] : ["success", "missing-sha", "invalid-review"]) {
    const workspace = path.join(root, scenario, "workspace");
    const output = path.join(root, scenario, "output");
    const checkout = path.join(root, scenario, "checkout");
    const control = path.join(root, scenario, "control");
    await Promise.all([workspace, output, checkout, control].map(dir => mkdir(dir, { recursive: true })));
    await exec("sudo", ["chown", "0:0", workspace, control]);
    const trace = path.join(root, scenario, "git-diagnostics");
    await mkdir(path.join(trace, "bin"), { recursive: true });
    await writeFile(path.join(trace, "bin", "git"), [
      "#!/bin/sh",
      'err=$(mktemp)',
      '/usr/bin/git "$@" 2>"$err"',
      'status=$?',
      'printf "exit=%s argument=%s\n" "$status" "$1" >> /git-diagnostics/commands',
      'cat "$err" >> /git-diagnostics/commands',
      'cat "$err" >&2',
      'rm "$err"',
      'exit "$status"',
      "",
    ].join("\n"), { mode: 0o755 });
    test = { runId: `fixture-${scenario}`, targetSha: scenario === "missing-sha" ? "f".repeat(40) : headSha,
      workspace, output, starts: 0, badAnswer: scenario === "invalid-review" };
    const common = ["run", "--rm", "--network", "host", "-e", `CI_AGENT_REVIEW_ORIGIN=https://127.0.0.1:${upstream.address().port}`,
      "-e", "NODE_EXTRA_CA_CERTS=/test/ca.crt", "-v", `${cert}:/test/ca.crt:ro`, "-v", `${checkout}:/run/ci-agent-checkout`];
    const outcomes = await Promise.allSettled([
      exec("docker", [...common, "-v", `${workspace}:/workspace`, "-e", "GIT_SSL_CAINFO=/test/ca.crt",
        "-v", `${trace}:/git-diagnostics`, "-e", "PATH=/git-diagnostics/bin:/usr/local/bin:/usr/bin:/bin",
        "substrate-review-checkout"], { timeout: 40_000 }),
      ...(checkoutOnly ? [] : [exec("docker", [...common, "-v", `${output}:/run/ci-agent-output`,
        "-v", `${control}:/run/ci-agent-control`, "substrate-review-manager"], { timeout: 40_000 })]),
    ]);
    if (test.error) throw test.error;
    if (outcomes[1]?.status === "rejected") throw outcomes[1].reason;
    if (scenario === "missing-sha") {
      assert.equal(outcomes[0].status, "rejected");
      assert.equal(test.starts, 0);
    } else {
      if (outcomes[0].status === "rejected") {
        const traceOutput = await readFile(path.join(trace, "commands"), "utf8").catch(() => "<no Git command reached>");
        console.log("Synthetic Git subprocess diagnostics\n" + traceOutput);
        await diagnoseGitTransport(cert, `https://127.0.0.1:${upstream.address().port}/review.git`, test.targetSha, baseSha);
        throw outcomes[0].reason;
      }
      if (checkoutOnly) {
        const actual = await exec("git", ["-c", `safe.directory=${workspace}`, "-C", workspace, "rev-parse", "HEAD", "refs/remotes/origin/main"]);
        assert.deepEqual(actual.stdout.trim().split("\n"), [headSha, baseSha]);
      } else {
        assert.equal(test.starts, 1);
      }
    }
    if (checkoutOnly) {
      const { stdout } = await exec("sudo", ["cat", path.join(checkout, "checkout.json")]);
      assert.deepEqual(JSON.parse(stdout), {
        runId: test.runId, targetSha: test.targetSha, baseSha, state: scenario === "success" ? "ready" : "failed",
      });
      console.log(`Exact checkout proof passed: ${scenario}`);
    } else {
      assert.deepEqual(test.result, scenario === "success" ? { targetSha: test.targetSha, status: "completed", review: validReview }
        : { targetSha: test.targetSha, status: "failed" });
      console.log(`Review proof passed: ${scenario}`);
    }
  }
} finally {
  upstream.close();
  runner.close();
}
