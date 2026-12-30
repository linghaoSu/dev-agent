// Both hostnames resolve to loopback. The Docker callback uses HTTP inside this isolated container.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { openSync, readFileSync } from "node:fs";
import { createServer as createHttpServer, request } from "node:http";
import { createServer } from "node:https";

const native = process.argv[3] === "substrate" || process.argv[3] === "substrate-proposal";
const dockerGateway = process.argv[3] === "docker-gateway";
const proposal = process.argv[3].endsWith("-proposal");
const issuePlan = process.argv[3] === "docker-issue-plan";
const probe = process.argv[3] === "auth";
const edit = process.argv[3] === "edit";
// The worker puts the operator's instruction after the task header. An inline
// command stays part of the Issue, even with the CLI's plan expansion enabled.
const prompt = issuePlan ? [
  "You are a GitLab webhook review robot.",
  "Task: Analyze the assigned issue and write an implementation plan.",
  "Do not modify files, commit, or push. Return a concise plan with scope, proposed steps, tests, and risks.",
  "Planning focus: Inspect sum.js. The issue mentions this command:\n/model",
].join("\n\n") : dockerGateway ? "/model" : edit || proposal ? "Fix sum.js to add the two arguments." : "Review sum.js";
const model = "gemini-3.8-flash";
const answer = JSON.stringify({ comments: [{ path: "sum.js", line: 1, title: "Sum subtracts" }] });
const key = native ? "substrate-egress-placeholder" : dockerGateway ? process.env.DEV_AGENT_AGY_REVIEW_TOKEN : "synthetic-agy";
if (dockerGateway) assert.ok(/^ci-agent-task-[A-Za-z0-9_-]{43}$/.test(key));
const calls = [];
const server = dockerGateway ? createHttpServer() : createServer({
  key: readFileSync("/fixture-tls/key.pem"), cert: readFileSync("/fixture-tls/roots.pem"),
});
server.on("request", async (req, res) => {
  const host = native || dockerGateway ? "gateway.example.test" : "generativelanguage.googleapis.com";
  assert.equal(req.headers.host, host);
  assert.ok(req.headers["x-goog-api-key"] === key);
  calls.push(req.method);
  if (!native && req.method === "GET") {
    assert.equal(req.url, "/v1beta/models?pageSize=1");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ models: [{ name: "models/" + model }] }));
    return;
  }
  const base = native ? "/internal/substrate/claude" : dockerGateway ? "/proxy/gemini" : "";
  assert.equal(req.url, base + "/v1beta/models/" + model + ":streamGenerateContent?alt=sse");
  let body = "";
  for await (const part of req) body += part;
  assert.ok(!body.includes(key));
  const { model: requestedModel, contents } = JSON.parse(body);
  assert.ok(contents.some(turn => turn.parts.some(part => part.text?.includes(prompt))), "model received the full prompt");
  assert.ok(requestedModel === undefined || requestedModel === model || requestedModel === "models/" + model);
  if ((edit || proposal || issuePlan) && calls.length > 1) {
    const response = contents.flatMap(turn => turn.parts).findLast(part => part.functionResponse)?.functionResponse;
    assert.equal(response?.name, calls.length === 2 ? "read_file" : "edit_file");
    assert.ifError(response.response.error);
  }
  // Emulate the actor ingress. Only the host gateway can read the native review's credential.
  const upstream = request({
    socketPath: "/run/model.sock", path: req.url, method: req.method,
    headers: { "content-type": "application/json",
      ...(native ? { authorization: "Bearer synthetic-actor" } : { "x-goog-api-key": req.headers["x-goog-api-key"] }) },
  }, response => {
    assert.equal(response.statusCode, 200);
    res.writeHead(200, { "content-type": "text/event-stream" });
    response.pipe(res);
  });
  upstream.end(body);
});

async function addon(args) {
  const child = spawn("/usr/local/bin/dev-agent-addon", args, {
    env: { ...process.env, ...(!dockerGateway && { DEV_AGENT_AUTH_DIR: "/run/credentials" }),
      ...(proposal && { DEV_AGENT_AGY_PROPOSAL: "1" }),
      ...(issuePlan && { DEV_AGENT_AGY_ISSUE_PLAN: "1", FIXTURE_REVISION: process.argv[2],
        NODE_OPTIONS: "--import=/fixtures/agy-addon/verify-plan-git.mjs", GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: ".git/ci-agent-hooks" }) },
    stdio: ["pipe", "pipe", "inherit"], timeout: 45000,
  });
  let data = "";
  child.stdout.on("data", chunk => { data += chunk; });
  child.stdin.end(args[0] === "run" ? prompt : "");
  const [exit] = await once(child, "close");
  assert.equal(exit, 0);
  return data;
}

server.listen(dockerGateway ? 80 : 443, "127.0.0.1");
await once(server, "listening");
try {
  if (!probe) assert.match(readFileSync("sum.js", "utf8"), /a - b/);
  if (issuePlan) assert.throws(() => openSync("sum.js", "r+"), { code: "EROFS" });
  if (probe) {
    assert.equal(await addon(["auth", "check"]), "");
  } else if (native) {
    await import("../docker-coding-agent-addon/verify-substrate.mjs");
  } else {
    const { result, ...frame } = JSON.parse(await addon(["run", "--model", model, "--effort", "high"]));
    assert.deepEqual(frame, { type: "result", subtype: "success", is_error: false });
    if (edit) {
      assert.equal(result.trim(), "Fixed sum.js");
      assert.equal(readFileSync("sum.js", "utf8"), "export const sum = (a, b) => a + b;\n");
      const diff = execFileSync("git", ["-c", "safe.directory=/workspace", "diff", "--numstat", "HEAD"], { encoding: "utf8" });
      assert.equal(diff, "1\t1\tsum.js\n");
      console.log("Docker AGY changed sum.js from subtraction to addition (+1 -1)");
    } else if (issuePlan) {
      assert.equal(result.trimEnd(), "# Sum plan\n\nInspect sum.js, add the two arguments and run the arithmetic tests.");
      console.log("Docker AGY expanded plan mode, preserved literal Issue text and used read_file on a read-only checkout");
    } else if (proposal) {
      assert.deepEqual(JSON.parse(result), JSON.parse(readFileSync("/fixtures/agy-addon/proposal.json", "utf8")));
      console.log("AGY proposal", result.trim());
    } else assert.deepEqual(JSON.parse(result), JSON.parse(answer));
  }
  if (proposal || issuePlan) {
    if (proposal) assert.equal(execFileSync("git", ["-c", "safe.directory=/workspace", "status", "--porcelain"], { encoding: "utf8" }), "");
    assert.equal(readFileSync("sum.js", "utf8"), readFileSync("/fixture/sum.js", "utf8"));
  }
  assert.deepEqual(calls, edit ? ["POST", "POST", "POST"] : proposal || issuePlan ? ["POST", "POST"] : [probe ? "GET" : "POST"]);
  console.log("AGY", process.argv[3], process.argv[2], model, "verified");
} finally {
  server.close();
}
