// Run the existing proposal verifier against the same two Gemini replies on both runners.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { promisify } from "node:util";

process.chdir("/workspace");
const backend = process.argv[2];
const native = backend === "substrate";
const sha = execFileSync("git", ["-c", "safe.directory=/workspace", "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const candidate = JSON.parse(readFileSync("/fixtures/agy-addon/proposal.json", "utf8"));
assert.equal(readFileSync("sum.js", "utf8"), candidate.before);

async function propose() {
  const parts = [{ functionCall: { name: "read_file", args: { Path: "/workspace/sum.js" } } },
    { text: JSON.stringify(candidate) }];
  const model = createServer(async (req, res) => {
    assert.equal(req.method, "POST");
    let body = "";
    for await (const chunk of req) body += chunk;
    if (parts.length === 1) {
      const reply = JSON.parse(body).contents.flatMap(turn => turn.parts).findLast(part => part.functionResponse);
      assert.equal(reply.functionResponse.name, "read_file");
      assert.ok(JSON.stringify(reply.functionResponse.response).includes(candidate.before));
    }
    assert.ok(parts.length);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end("data: " + JSON.stringify({
      candidates: [{ content: { parts: [parts.shift()], role: "model" }, finishReason: "STOP", index: 0 }],
      usageMetadata: { promptTokenCount: 64, candidatesTokenCount: 14, totalTokenCount: 78 },
      modelVersion: "gemini-3.8-flash",
    }) + "\n\n");
  });
  await once(model.listen("/run/model.sock"), "listening");
  try {
    const { stdout } = await promisify(execFile)(process.execPath,
      ["/fixtures/agy-addon/verify.mjs", sha, backend + "-proposal"], { timeout: 90_000 });
    const frame = stdout.split("\n").find(line => line.startsWith("AGY proposal "));
    assert.ok(frame);
    const proposal = JSON.parse(frame.slice("AGY proposal ".length));
    assert.deepEqual(proposal, candidate);
    assert.equal(parts.length, 0);
    assert.equal(readFileSync("sum.js", "utf8"), candidate.before);
    return { backend, sha, proposal, readFile: 1, cleanCheckout: true, model: "controlled Gemini SSE" };
  } finally {
    model.close();
  }
}

if (!native) {
  mkdirSync("/run/credentials", { recursive: true });
  writeFileSync("/run/credentials/auth.json", JSON.stringify({ apiKey: "synthetic-agy" }), { mode: 0o600 });
  console.log(JSON.stringify(await propose()));
} else {
  const uid = readFileSync("/run/ci-agent-identity/actor-uid", "utf8").trim();
  appendFileSync("/etc/hosts", "\n127.0.0.1 gateway.example.test\n");
  mkdirSync("/fixture-tls", { recursive: true });
  mkdirSync("/run/ci-agent-trust", { recursive: true });
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-subj", "/CN=fixture", "-addext", "subjectAltName=DNS:gateway.example.test",
    "-keyout", "/fixture-tls/key.pem", "-out", "/fixture-tls/roots.pem"], { stdio: "ignore" });
  copyFileSync("/fixture-tls/roots.pem", "/run/ci-agent-trust/roots.pem");
  let state = "ready", answer, stage;
  createServer((req, res) => {
    if (req.method === "POST" && req.url === "/start" && state === "ready") {
      state = "running";
      void propose().then(result => {
        answer = JSON.stringify(result.proposal);
        state = "completed";
      }).catch(error => {
        stage = error.code || error.name;
        state = "failed";
      });
    } else if (req.method !== "GET" || req.url !== "/status") return res.writeHead(404).end();
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ state, uid, sha, answer, stage }));
  }).listen(80, "0.0.0.0");
}
