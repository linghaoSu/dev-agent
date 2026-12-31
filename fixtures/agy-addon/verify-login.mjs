import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { googleFixture, plan } from "./google.mjs";

// The cluster uses the same Docker login and plan, but supplies its own native intake.
const cluster = process.argv[2] === "cluster";
const dir = cluster ? "/credential" : mkdtempSync("/tmp/agy-login-");
const adapter = "/usr/local/bin/dev-agent-addon";
const { server, state } = googleFixture({
  cert: readFileSync("/fixture-tls/roots.pem"),
  key: readFileSync("/fixture-tls/key.pem"),
}, () => JSON.parse(readFileSync(dir + "/auth.json", "utf8")));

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
  const before = state.refreshes;
  assert.equal(await run("check"), 0, "restore the profile in a fresh home");
  assert.ok(state.refreshes > before, "the CLI used the saved refresh token");
  for (const native of cluster ? [false] : [false, true]) {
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
    child.stdin.end("Plan how to fix sum.js without making changes.");
    const [code] = await once(child, "close");
    assert.equal(code, 0);
    const result = JSON.parse(output);
    assert.equal(result.result.trim(), plan);
    assert.deepEqual(result.usage, { input_tokens: 252, cached_input_tokens: 24, output_tokens: 58 });
    assert.equal(state.claims, native ? 1 : 0);
    assert.equal(state.reads, native ? 2 : 1);
    if (cluster) {
      state.rejectRefresh = true;
      const failed = spawn(adapter, ["run", "--model", "agy-default"], {
        env: { ...process.env, ...credentials, DEV_AGENT_AGY_ISSUE_PLAN: "1" }, timeout: 45_000,
      });
      let frame = "", stderr = "";
      failed.stdout.on("data", data => { frame += data; });
      failed.stderr.on("data", data => { stderr += data; });
      failed.stdin.end("Plan how to fix sum.js without making changes.");
      const [exitCode] = await once(failed, "close");
      assert.ok(state.denied > 0 && exitCode === 1 && !stderr);
      assert.ok(frame === JSON.stringify({ type: "turn.failed", error: { code: "agy-cli-exit" } }) + "\n");
      console.log(JSON.stringify({ ...result, failed: JSON.parse(frame), exitCode }));
    } else console.log("AGY OAuth Issue plan after read_file via", native ? "native intake" : "Docker mount");
  }
  if (!cluster) {
    state.rejectRefresh = true;
    assert.equal(await run("check"), 1, "a revoked refresh token must fail verification");
  }
} finally {
  server.close();
  server.closeAllConnections();
}
