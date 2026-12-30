import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:https";

// Exercise both credential transports with the packaged CLI. The Google
// endpoints and native credential intake are on loopback, with no network.
const dir = mkdtempSync("/tmp/agy-login-");
const adapter = "/usr/local/bin/dev-agent-addon";
const model = "gemini-3.8-flash-high";
const plan = "# Sum plan\n\nInspect sum.js and change the subtraction to addition.";
let rejectRefresh = false;
let refreshes = 0;
let claims = 0;
const server = createServer({
  cert: readFileSync("/fixture-tls/roots.pem"),
  key: readFileSync("/fixture-tls/key.pem"),
}, async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const path = req.url.split("?")[0];
  let reply = {};
  if (path === "/internal/substrate/claude/agy/auth") {
    assert.equal(req.headers.host, "gateway.example.test");
    assert.equal(req.headers.authorization, "Bearer substrate-egress-placeholder");
    claims++;
    reply = JSON.parse(readFileSync(dir + "/auth.json", "utf8"));
  } else if (path === "/token") {
    if (new URLSearchParams(body).get("refresh_token") === "fixture-refresh") refreshes++;
    res.statusCode = rejectRefresh ? 400 : 200;
    reply = rejectRefresh ? { error: "invalid_grant" } : {
      access_token: "fixture-access", refresh_token: "fixture-refresh", token_type: "Bearer", expires_in: 3600,
    };
  } else if (path.endsWith("/userinfo")) {
    reply = { id: "12345", sub: "12345", email: "agy@example.test", verified_email: true };
  } else if (path.endsWith(":loadCodeAssist")) {
    reply = { cloudaicompanionProject: "example-project", currentTier: { id: "free-tier", name: "Free" },
      paidTier: { id: "premium", name: "Standard" }, isGcpTos: true };
  } else if (path.endsWith(":fetchAvailableModels")) {
    reply = { models: { [model]: { displayName: "Gemini 3.8 Flash", model: 1 } }, defaultAgentModelId: model,
      agentModelSorts: [{ displayName: "Models", groups: [{ displayName: "Default", modelIds: [model] }] }] };
  } else if (path.endsWith(":streamGenerateContent")) {
    assert.equal(req.headers.host, "daily-cloudcode-pa.googleapis.com");
    assert.equal(req.headers.authorization, "Bearer fixture-access");
    const payload = JSON.parse(body);
    assert.equal(payload.model, model);
    const read = payload.request.contents.flatMap(turn => turn.parts).findLast(part => part.functionResponse)?.functionResponse;
    if (read) {
      assert.equal(read.name, "read_file");
      assert.ifError(read.response.error);
      assert.match(JSON.stringify(read.response), /a - b/);
    }
    const part = read ? { text: plan } : { functionCall: { name: "read_file", args: { Path: "/workspace/sum.js" } } };
    const response = { candidates: [{ content: { role: "model", parts: [part] }, finishReason: "STOP", index: 0 }] };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end("data: " + JSON.stringify({ response }) + "\n\n");
    return;
  }
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(reply));
});

async function run(action) {
  const login = action === "login";
  const child = spawn(login ? "script" : adapter, login ? ["-qe", "/dev/null", "-c", adapter + " auth login"] : ["auth", action], {
    env: { ...process.env, DEV_AGENT_AUTH_DIR: dir }, timeout: 40_000,
  });
  let output = "";
  let submitted = false;
  for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => {
    output += chunk;
    if (login && !submitted && output.includes("https://accounts.google.com/")) {
      submitted = true;
      child.stdin.write("fixture-code\n");
    }
    if (!child.stdin.writableEnded && output.includes("Enter plan number")) child.stdin.end("1\n");
  });
  if (!login) child.stdin.end();
  const [code] = await once(child, "close");
  assert.equal(submitted, login, "the authorization link reached the terminal");
  assert.ok(!/fixture-(access|refresh|code)/.test(output), "terminal must not echo the authorization code or tokens");
  return code;
}

server.listen(443, "127.0.0.1");
await once(server, "listening");
try {
  assert.equal(await run("login"), 0, "interactive sign-in");
  assert.equal(statSync(dir + "/auth.json").mode & 0o777, 0o600);
  const before = refreshes;
  assert.equal(await run("check"), 0, "restore the profile in a fresh home");
  assert.ok(refreshes > before, "the CLI used the saved refresh token");
  for (const native of [false, true]) {
    const credentials = native ? {
      CI_AGENT_AGY_OAUTH: "1", ANTHROPIC_AUTH_TOKEN: "substrate-egress-placeholder",
      ANTHROPIC_BASE_URL: "https://gateway.example.test/internal/substrate/claude",
    } : { DEV_AGENT_AUTH_DIR: dir };
    const child = spawn(adapter, native ? ["run", "--model", "agy-default"] : ["run"], {
      env: { ...process.env, ...credentials, DEV_AGENT_AGY_ISSUE_PLAN: "1" }, timeout: 45_000,
      stdio: ["pipe", "pipe", "inherit"],
    });
    let output = "";
    child.stdout.on("data", data => { output += data; });
    child.stdin.end("Inspect sum.js and plan an Issue fix without modifying files.");
    const [code] = await once(child, "close");
    assert.equal(code, 0);
    assert.equal(JSON.parse(output).result.trim(), plan);
    assert.equal(claims, native ? 1 : 0);
    console.log("AGY OAuth Issue plan after read_file via", native ? "native intake" : "Docker mount");
  }
  rejectRefresh = true;
  assert.equal(await run("check"), 1, "a revoked refresh token must fail verification");
} finally {
  server.close();
  server.closeAllConnections();
}
