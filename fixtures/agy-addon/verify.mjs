import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";

const model = "gemini-3.8-flash";
const prompt = "Review sum.js";
const answer = JSON.stringify({ comments: [{ path: "sum.js", line: 1, title: "Sum subtracts" }] });
let requested = false;
const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  console.log(req.method, url.pathname, Array.from(url.searchParams.keys()), req.headers["x-goog-api-key"] === "synthetic");
  let body = "";
  for await (const part of req) body += part;
  if (body.includes(prompt)) requested = true;
  const result = {
    candidates: [{ content: { parts: [{ text: answer }], role: "model" }, finishReason: "STOP", index: 0 }],
    usageMetadata: { promptTokenCount: 64, candidatesTokenCount: 14, totalTokenCount: 78 },
    modelVersion: model,
  };
  if (url.pathname.endsWith("streamGenerateContent")) {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end("data: " + JSON.stringify(result) + "\n\n");
  } else {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(result));
  }
});
server.listen(9463, "127.0.0.1");
await once(server, "listening");
try {
  const cli = spawn("agy", ["--no-server", "--model", model, "--effort", "high", "--settings", '{"modelProvider":"gemini"}',
    "--disable-slash-commands", "--input-format", "stream-json", "--output-format", "stream-json"], {
    env: { HOME: "/tmp", PATH: process.env.PATH, GEMINI_API_KEY: "synthetic", GOOGLE_GEMINI_BASE_URL: "http://127.0.0.1:9463/internal/substrate/claude" },
    stdio: ["pipe", "pipe", "inherit"], timeout: 45000,
  });
  let data = "";
  cli.stdout.on("data", chunk => { data += chunk });
  cli.stdin.end(JSON.stringify({ event: "user", message: { content: prompt } }) + "\n");
  const [exit] = await once(cli, "close");
  const results = data.trim().split("\n").filter(Boolean).map(line => JSON.parse(line)).filter(e => e.event === "result");
  console.log("Results", results.map(e => [e.result.status, e.result.error]));
  assert.equal(exit, 0);
  assert.equal(requested, true);
  assert.equal(results.length, 1);
  assert.equal(results[0].result.response.trim(), answer);
} finally {
  server.close();
}
