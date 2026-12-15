import assert from "node:assert/strict";
import { createHash, createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:https";
import { responseStream } from "../../tests/helpers/codex-responses-fixture.mjs";

const scenario = process.argv[2];
const method = scenario.startsWith("oauth") ? "oauth" : "apikey";
const model = method === "oauth" ? "gpt-6.2-sol" : "fixture-api-key";
const completes = method === scenario || scenario === "oauth-delayed-input" || scenario === "oauth-normalized";
const steer = scenario === "oauth-steer" || scenario === "oauth-revoked";
const ticket = "93fec589-7167-47e5-8277-0c8f29afb742";
let held;
const operations = [];
const prompt = "Standalone synthetic evidence. Characters remain literal: \`$HOME\` ; &&";
const answer = "Answer from the isolated fixture.";
const actorUid = "baf1e8f8-64c8-44d1-9f82-d4a3db0fa076";
const runId = "question-fixture";
const prefix = "/internal/substrate/private-question";
const hash = value => createHash("sha256").update(value).digest();
const inputSha256 = hash(prompt).toString("hex");
let publicKey;
let responses = 0;
let settled = false;

createServer({ key: readFileSync("/fixtures/key.pem"), cert: readFileSync("/fixtures/cert.pem") }, async (request, reply) => {
  if (request.method === "GET" && request.url === "/ready") return reply.writeHead(204).end();
  if (request.method === "GET" && request.url === "/verified") {
    return reply.writeHead(settled && responses === 1 ? 204 : 409).end();
  }
  try {
    assert.equal(request.headers.authorization, "Bearer substrate-egress-placeholder");
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    if (request.method === "POST" && request.url === prefix + "/input") {
      const input = JSON.parse(body);
      assert.deepEqual(Object.keys(input), ["publicKey"]);
      assert.equal(request.headers["x-ci-agent-private-control"], "steer-v1");
      assert.match(input.publicKey, /^[A-Za-z0-9_-]{43}$/);
      publicKey = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: input.publicKey }, format: "jwk" });
      return reply.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
        runId, actorUid, inputSha256, method, model, prompt, ...(steer ? { control: "steer-v1" } : {}),
        deadline: new Date(Date.now() + (scenario === "oauth-delayed-input" ? 180_000 : 60_000)).toISOString(),
      }));
    }
    const kind = request.url === prefix + "/" + runId + "/direction" ? "direction"
      : request.url === prefix + "/" + runId + "/responses" ? "responses" : "result";
    assert.equal(request.url, prefix + "/" + runId + "/" + kind);
    assert.equal(request.method, kind === "result" ? "PUT" : "POST");
    const signed = Buffer.concat([Buffer.from("ci-agent.substrate.private-question." + kind + ".v1\n" + runId + "\n" + actorUid + "\n"), hash(body)]);
    assert.match(request.headers["x-ci-agent-signature"], /^[A-Za-z0-9_-]{86}$/);
    assert(verify(null, signed, publicKey, Buffer.from(request.headers["x-ci-agent-signature"], "base64url")));
    if (kind === "direction") {
      assert(steer && !settled && responses === 1);
      const { op, sequence } = JSON.parse(body);
      assert.deepEqual(JSON.parse(body), { op, sequence, inputSha256, ...(op === "poll" ? {} : { ticket }) });
      if (op === "poll" && sequence === 2 && operations.at(-1) === "model") return reply.writeHead(204).end();
      assert.equal(sequence, 1);
      assert.equal(op, ["poll", "take", "confirm", "model"][operations.length]);
      operations.push(op);
      if (op === "poll") return reply.writeHead(200).end(JSON.stringify({ ticket }));
      if (op === "take") return reply.writeHead(200).end(JSON.stringify({
        runId, actorUid, inputSha256, sequence, kind: "steer", text: "Explain only the count",
      }));
      if (op === "confirm") {
        if (scenario === "oauth-revoked") return reply.writeHead(403).end();
        held.writeHead(200, { "Content-Type": "text/event-stream" }).end(responseStream("Unsteered", model));
        return reply.writeHead(204).end();
      }
      return reply.writeHead(200, { "Content-Type": "text/event-stream" }).end(responseStream(answer, model, "next"));
    }
    if (kind === "responses") {
      assert.equal(++responses, 1);
      assert.deepEqual(JSON.parse(body), { model, input: prompt, store: false });
      if (steer) { held = reply; return; }
      if (method === "oauth") {
        if (scenario === "oauth-normalized") {
          return reply.writeHead(200, { "Content-Type": "text/event-stream" }).end(readFileSync("/fixtures/normalized-sse"));
        }
        const raw = scenario === "oauth-tool-call" ? toolCallStream() : responseStream(answer, model);
        const points = scenario === "oauth-incomplete" ? raw.split("\n\n").slice(0, 3).join("\n\n") + "\n\n" : raw;
        return reply.writeHead(200, { "Content-Type": "text/event-stream" }).end(points);
      }
      if (scenario === "apikey-oversized") {
        return reply.writeHead(200, { "Content-Type": "application/json" }).end(" ".repeat(1024 * 1024 + 1));
      }
      return reply.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
        status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: answer }] }],
      }));
    }
    assert(!settled && responses === 1);
    if (steer) assert.deepEqual(operations, scenario === "oauth-steer"
      ? ["poll", "take", "confirm", "model"] : ["poll", "take", "confirm"]);
    assert.deepEqual(JSON.parse(body), completes || scenario === "oauth-steer"
      ? { inputSha256, status: "completed", answer, ...(steer ? { applied: 1 } : {}) }
      : { inputSha256, status: "failed" });
    settled = true;
    reply.writeHead(204).end();
  } catch {
    reply.writeHead(400).end();
  }
}).listen(8443, "0.0.0.0");

function toolCallStream() {
  const item = { type: "function_call", id: "fc_fixture", name: "exec_command", call_id: "call_fixture",
    arguments: JSON.stringify({ cmd: "printf 'unexpected tool execution'" }), status: "completed" };
  const response = { id: "resp_fixture", status: "completed", model, output: [item],
    usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } };
  return [
    { type: "response.created", response: { ...response, output: [] } },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response },
  ].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
}
