// Offline only. Both Session images restore the same profile minted by verify-login.mjs.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { googleFixture } from "./google.mjs";

export function checkProfile(home) {
  const file = home + "/.gemini/antigravity-cli/antigravity-oauth-token-unified";
  assert.ok(existsSync(file + "-session"), "AGY must use the unified OAuth profile");
  const profile = JSON.parse(readFileSync(file, "utf8"));
  assert.ok(profile.token?.refresh_token === "fixture-refresh", "unexpected session account");
}

export async function startGoogle(claim) {
  const fixture = googleFixture({
    cert: readFileSync("/fixture-tls/roots.pem"), key: readFileSync("/fixture-tls/key.pem"),
  }, claim);
  fixture.server.listen(443, "127.0.0.1");
  await once(fixture.server, "listening");
  return fixture;
}

// The Docker PTY and the real CLI share one isolated loopback network with the simulator.
if (import.meta.main) {
  const [command, ...args] = process.argv.slice(2);
  if (command === "check") checkProfile(args[0]);
  else {
    const { server } = await startGoogle(() => assert.fail("Docker must use its mounted credential"));
    try {
      const child = spawn(command, args, {
        stdio: "inherit", env: { ...process.env, SSL_CERT_FILE: "/fixture-tls/roots.pem" },
      });
      const [code] = await once(child, "close");
      process.exitCode = code ?? 1;
    } finally {
      server.close();
      server.closeAllConnections();
    }
  }
}
