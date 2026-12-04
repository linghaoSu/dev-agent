import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

assert(Object.values(networkInterfaces()).flat().every(address => address.internal));
const pinned = JSON.parse(await readFile("/opt/ci-agent/codex-controlled-image-pins.json", "utf8"));
const folder = await mkdtemp("/tmp/ax-native-wire-");
const codexHome = `${folder}/.codex`;
const source = spawn(process.execPath, ["/opt/fixture/native-wire.mjs"], { stdio: "ignore" });
const proxy = "http://127.0.0.1:8080";
const receipt = () => fetch(`${proxy}/receipt`).then(response => {
  assert(response.ok);
  return response.json();
});

try {
  await mkdir(codexHome, { mode: 0o700 });
  await writeFile(`${codexHome}/auth.json`, JSON.stringify({ OPENAI_API_KEY: "fixture-native-api-key" }), { mode: 0o600 });
  let available;
  for (let attempt = 0; attempt < 40; attempt++) {
    available = await receipt().catch(() => undefined);
    if (available) break;
    await delay(100);
  }
  assert.deepEqual(available, { responseCount: 0 });
  const { stdout } = await promisify(execFile)(pinned.executables.codex.path, [
    "-c", "cli_auth_credentials_store=file", "--disable", "plugins", "--disable", "apps", "--disable", "remote_plugin",
    "exec", "--skip-git-repo-check", "--sandbox", "read-only", "--json", "--model", "gpt-5.4", "Return a synthetic response",
  ], {
    cwd: folder, timeout: 45_000, env: { HOME: folder, CODEX_HOME: codexHome,
      PATH: "/usr/local/bin:/usr/bin:/bin", HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy,
      NO_PROXY: "localhost,127.0.0.1" },
  }).catch(() => { throw new Error("Pinned native Codex did not complete over the isolated TLS fixture"); });
  assert(stdout.includes("SYNTHETIC_CONTROLLED_RESULT"));
  assert.deepEqual(await receipt(), { responseCount: 1 });
  console.log("Pinned native Codex accepted the fixture CA and completed one synthetic API-key request on a networkless container");
} finally {
  source.kill();
  await rm(folder, { recursive: true, force: true });
}
