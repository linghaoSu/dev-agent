import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import { promisify } from "node:util";
import { startNativeWire } from "./native-wire.mjs";

assert(Object.values(networkInterfaces()).flat().every(address => address.internal));
const pinned = JSON.parse(await readFile("/opt/ci-agent/codex-controlled-image-pins.json", "utf8"));
const folder = await mkdtemp("/tmp/ax-native-wire-");
const codexHome = `${folder}/.codex`;
let closeWire;
const proxy = "http://127.0.0.1:8080";
const receipt = () => fetch(`${proxy}/receipt`).then(response => {
  assert(response.ok);
  return response.json();
});

try {
  await mkdir(codexHome, { mode: 0o700 });
  await writeFile(`${codexHome}/auth.json`, JSON.stringify({ OPENAI_API_KEY: "fixture-native-api-key" }), { mode: 0o600 });
  closeWire = await startNativeWire("127.0.0.1");
  assert.deepEqual(await receipt(), { responseCount: 0 });
  const { stdout } = await promisify(execFile)(pinned.executables.codex.path, [
    "-c", "cli_auth_credentials_store=file", "-c", "check_for_update_on_startup=false", "--disable", "plugins", "--disable", "apps", "--disable", "remote_plugin",
    "exec", "--skip-git-repo-check", "--sandbox", "read-only", "--json", "--model", "gpt-5.4", "Return a synthetic response",
  ], {
    cwd: folder, timeout: 45_000, env: { HOME: folder, CODEX_HOME: codexHome,
      PATH: "/usr/local/bin:/usr/bin:/bin", HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy,
      NO_PROXY: "localhost,127.0.0.1", CODEX_API_KEY: "fixture-native-api-key" },
  }).catch(async error => {
    const { responseCount } = await receipt();
    const termination = error.killed ? "timeout" : Number.isInteger(error.code) ? `exit-${error.code}` : "spawn-error";
    const stderr = typeof error.stderr === "string" ? error.stderr : "";
    const category = /unknown (?:feature|option)|unexpected argument/i.test(stderr) ? "cli-options"
      : /invalid peer certificate|certificate verify failed|unknown issuer/i.test(stderr) ? "tls-trust"
        : /proxy connect|connection refused|failed to connect/i.test(stderr) ? "connection"
          : /HTTP (?:status )?401|status code: 401/i.test(stderr) ? "authorization"
            : "unclassified";
    const diagnostics = await fetch(`${proxy}/diagnostics`).then(response => response.json());
    throw new Error(`Pinned native Codex failed (${termination}, ${category}, fixture responses=${responseCount}, wire=${JSON.stringify(diagnostics)})`);
  });
  assert(stdout.includes("SYNTHETIC_CONTROLLED_RESULT"));
  assert.deepEqual(await receipt(), { responseCount: 1 });
  console.log("Pinned native Codex accepted the fixture CA and completed one synthetic API-key request on a networkless container");
} finally {
  closeWire?.();
  await rm(folder, { recursive: true, force: true });
}
