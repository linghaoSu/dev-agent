import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:https";

// Run the packaged CLI in an offline container. Only Google's endpoints are synthetic.
const dir = mkdtempSync("/tmp/agy-login-");
let rejectRefresh = false;
let refreshes = 0;
const server = createServer({
  cert: readFileSync("/fixture-tls/roots.pem"),
  key: readFileSync("/fixture-tls/key.pem"),
}, async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const path = req.url.split("?")[0];
  let reply = {};
  if (path === "/token") {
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
    reply = { models: { "gemini-3.1-pro-high": { displayName: "Gemini 3.1 Pro" } }, defaultAgentModelId: "gemini-3.1-pro-high" };
  }
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(reply));
});

async function run(action) {
  const login = action === "login";
  const adapter = "/usr/local/bin/dev-agent-addon";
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
  rejectRefresh = true;
  assert.equal(await run("check"), 1, "a revoked refresh token must fail verification");
} finally {
  server.close();
  server.closeAllConnections();
}
