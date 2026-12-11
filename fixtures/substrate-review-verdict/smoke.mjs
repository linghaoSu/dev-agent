import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, createPublicKey, verify } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createHttp } from "node:http";
import { createServer as createHttps } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const sha = "a".repeat(40), base = "b".repeat(40);
const actorUid = "049cf8ad-a19a-4a92-90d1-799affa6d161";
const prompt = "Synthetic inline review and discussion verdict";
const token = "1".repeat(64);
const comment = { category: "issue", severity: "high", title: "Keep the guard", body: "Validate inputs", path: "src/check.ts", line: 17 };
const verdict = { discussionId: "bot-thread-909", evidence: "The check in src/check.ts:11 now handles this case" };
const valid = { changeSummary: "Synthetic exact-head review", comments: [comment], resolvedDiscussions: [verdict] };
const root = await mkdtemp(join(tmpdir(), "native-verdict-"));
let scenario, stage, runner, failure;

function handle(fn) {
  return (request, response) => void fn(request, response).catch(error => {
    failure ??= error;
    if (!response.headersSent) response.writeHead(500);
    response.end();
  });
}

async function readBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function serve(server, port) {
  return new Promise((resolve, reject) => server.listen(port, "127.0.0.1", resolve).once("error", reject));
}

try {
  const cert = join(root, "tls.crt"), key = join(root, "tls.key");
  await exec("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=manager.fixture",
    "-addext", "subjectAltName=DNS:manager.fixture", "-keyout", key, "-out", cert]);
  stage = createHttps({ cert: await readFile(cert), key: await readFile(key) }, handle(async (request, response) => {
    assert.equal(request.headers.authorization, "Bearer substrate-egress-placeholder");
    if (request.url === "/internal/substrate/run/input") {
      return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(scenario.input));
    }
    const prefix = "/internal/substrate/runs/" + scenario.input.runId;
    assert.equal(request.method, "PUT");
    const body = await readBody(request);
    if (request.url === prefix + "/manager-key") {
      assert.equal(scenario.publicKey, undefined);
      const { publicKey } = JSON.parse(body);
      scenario.publicKey = createPublicKey({ format: "jwk", key: { kty: "OKP", crv: "Ed25519", x: publicKey } });
      return response.writeHead(204).end();
    }
    assert.ok(scenario.publicKey);
    assert.equal(request.url, prefix + "/result");
    const signature = Buffer.from(request.headers["x-dev-agent-manager-signature"], "base64url");
    const signed = (uid, bytes) => Buffer.concat([
      Buffer.from("ci-agent.substrate.review.result.v1\n" + scenario.input.runId + "\n" + uid + "\n"),
      createHash("sha256").update(bytes).digest(),
    ]);
    assert.ok(verify(null, signed(actorUid, body), scenario.publicKey, signature));
    assert.equal(verify(null, signed("foreign-actor", body), scenario.publicKey, signature), false);
    assert.equal(verify(null, signed(actorUid, Buffer.concat([body, Buffer.from(" ")])), scenario.publicKey, signature), false);
    scenario.result = JSON.parse(body);
    response.writeHead(204).end();
  }));
  await serve(stage, 0);
  runner = createHttp(handle(async (request, response) => {
    assert.equal(request.headers.authorization, "Bearer " + token);
    if (request.url === "/healthz" || request.method === "DELETE") return response.writeHead(204).end();
    assert.equal(request.url, "/runs/" + scenario.input.runId);
    if (request.method === "PUT") {
      scenario.starts += 1;
      assert.deepEqual(JSON.parse(await readBody(request)), { targetSha: sha, prompt });
      scenario.receipt = { runId: scenario.input.runId, targetSha: sha, state: "exited", exitCode: 0,
        promptDigest: createHash("sha256").update(prompt).digest("hex") };
      await writeFile(join(scenario.output, "result.json"), JSON.stringify(scenario.receipt));
      await writeFile(join(scenario.output, "answer", "final.txt"), JSON.stringify(scenario.answer));
      return response.writeHead(204).end();
    }
    assert.equal(request.method, "GET");
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(scenario.receipt));
  }));
  await serve(runner, 8091);
  const origin = "https://manager.fixture:" + stage.address().port;
  for (const test of [
    { name: "updated", mode: "updated", expected: { targetSha: sha, status: "completed", review: valid } },
    { name: "ordinary", expected: { targetSha: sha, status: "completed", review: { changeSummary: valid.changeSummary, comments: [comment] } } },
    { name: "invalid-verdict", mode: "updated", invalidVerdict: true, expected: { targetSha: sha, status: "failed" } },
    { name: "wrong-checkout-head", mode: "updated", wrongHead: true, expected: { targetSha: sha, status: "failed" } },
  ]) {
    const dir = join(root, test.name);
    const output = join(dir, "output"), checkout = join(dir, "checkout");
    await mkdir(join(output, "answer"), { recursive: true });
    await mkdir(checkout);
    const input = { runId: "review-" + test.name, actorUid, targetSha: sha, baseSha: base, targetBranch: "main",
      repositoryUrl: origin + "/synthetic.git", prompt, ...(test.mode ? { reviewMode: test.mode } : {}) };
    scenario = { input, output, starts: 0, answer: test.invalidVerdict
      ? { ...valid, resolvedDiscussions: [{ ...verdict, evidence: "x".repeat(2001) }] } : valid };
    await writeFile(join(checkout, "checkout.json"), JSON.stringify({
      runId: input.runId, targetSha: test.wrongHead ? "c".repeat(40) : sha, baseSha: base, state: "ready",
    }));
    const startManager = 'umask 077; printf "%s" "$FIXTURE_CONTROL" > /run/ci-agent-control/token; chmod 400 /run/ci-agent-control/token; exec node /opt/review/manager.mjs';
    await exec("docker", ["run", "--rm", "--network", "host", "--name", "substrate-review-verdict",
      "--add-host", "manager.fixture:127.0.0.1", "--tmpfs", "/run/ci-agent-manager:mode=0700", "--tmpfs", "/run/ci-agent-control:mode=0700",
      "-v", cert + ":/fixture-ca.pem:ro", "-v", output + ":/run/ci-agent-output:ro", "-v", checkout + ":/run/ci-agent-checkout:ro",
      "-e", "NODE_EXTRA_CA_CERTS=/fixture-ca.pem", "-e", "CI_AGENT_REVIEW_ORIGIN=" + origin, "-e", "FIXTURE_CONTROL=" + token,
      "--entrypoint", "/bin/sh", "substrate-review-verdict-manager", "-c", startManager], { timeout: 35_000 });
    if (failure) throw failure;
    assert.deepEqual(scenario.result, test.expected);
    assert.equal(scenario.starts, test.wrongHead ? 0 : 1);
    console.log(JSON.stringify({ event: "manager-signed-verdict-proof", scenario: test.name, signed: true, runnerStarts: scenario.starts }));
  }
} finally {
  for (const server of [stage, runner]) { server?.close(); server?.closeAllConnections(); }
  await exec("docker", ["rm", "--force", "substrate-review-verdict"]).catch(() => undefined);
  await rm(root, { recursive: true, force: true });
}
