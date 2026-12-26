// The container has no external network. Both hostnames resolve to this local TLS server.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";

const native = process.argv[3] === "substrate";
const model = "gemini-3.8-flash";
const answer = JSON.stringify({ comments: [{ path: "sum.js", line: 1, title: "Sum subtracts" }] });
const key = native ? "substrate-egress-placeholder" : "synthetic-agy";
const calls = [];
const server = createServer({
  key: readFileSync("/fixture-tls/key.pem"), cert: readFileSync("/fixture-tls/roots.pem"),
}, async (req, res) => {
  const host = native ? "gateway.example.test" : "generativelanguage.googleapis.com";
  assert.equal(req.headers.host, host);
  assert.equal(req.headers["x-goog-api-key"], key);
  calls.push(req.method);
  if (!native && req.method === "GET") {
    assert.equal(req.url, "/v1beta/models?pageSize=1");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ models: [{ name: "models/" + model }] }));
    return;
  }
  const base = native ? "/internal/substrate/claude" : "";
  assert.equal(req.url, base + "/v1beta/models/" + model + ":streamGenerateContent?alt=sse");
  let body = "";
  for await (const part of req) body += part;
  assert.ok(body.includes("Review sum.js"));
  assert.ok(!body.includes(key));
  const requestedModel = JSON.parse(body).model;
  assert.ok(requestedModel === undefined || requestedModel === model || requestedModel === "models/" + model);
  const result = {
    candidates: [{ content: { parts: [{ text: answer }], role: "model" }, finishReason: "STOP", index: 0 }],
    usageMetadata: { promptTokenCount: 64, candidatesTokenCount: 14, totalTokenCount: 78 },
    modelVersion: model,
  };
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end("data: " + JSON.stringify(result) + "\n\n");
});

async function addon(args) {
  const child = spawn("/usr/local/bin/dev-agent-addon", args, {
    env: { ...process.env, DEV_AGENT_AUTH_DIR: "/run/credentials" },
    stdio: ["pipe", "pipe", "inherit"], timeout: 45000,
  });
  let data = "";
  child.stdout.on("data", chunk => { data += chunk; });
  child.stdin.end(args[0] === "run" ? "Review sum.js" : "");
  const [exit] = await once(child, "close");
  assert.equal(exit, 0);
  return data;
}

server.listen(443, "127.0.0.1");
await once(server, "listening");
try {
  assert.match(readFileSync("sum.js", "utf8"), /a - b/);
  if (native) {
    await import("../docker-coding-agent-addon/verify-substrate.mjs");
  } else {
    writeFileSync("/run/credentials/auth.json", JSON.stringify({ apiKey: key }), { mode: 0o600 });
    assert.equal(await addon(["auth", "check"]), "");
    const { result, ...frame } = JSON.parse(await addon(["run", "--model", model, "--effort", "high"]));
    assert.deepEqual(frame, { type: "result", subtype: "success", is_error: false });
    assert.deepEqual(JSON.parse(result), JSON.parse(answer));
  }
  assert.deepEqual(calls, native ? ["POST"] : ["GET", "POST"]);
  console.log("AGY", process.argv[3], process.argv[2], model, "verified");
} finally {
  server.close();
}
