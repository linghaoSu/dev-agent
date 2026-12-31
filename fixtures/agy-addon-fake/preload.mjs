import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";

// Substitute only the external CLI and network in this test process.
const { spawnSync } = childProcess;
childProcess.spawnSync = (file, args, options) => {
  assert.equal(file, "/usr/local/bin/agy");
  if (process.env.FAKE_SPAWN_ERROR) return { error: { code: process.env.FAKE_SPAWN_ERROR }, status: null };
  return spawnSync(process.execPath, [fileURLToPath(new URL("agy.mjs", import.meta.url)), ...args], options);
};
process.execve = (file, [program, ...args], env) => {
  assert.equal(program, file);
  assert.equal(childProcess.spawnSync(file, args, { env, stdio: "inherit" }).status, 0);
};
syncBuiltinESMExports();

globalThis.fetch = async (url, { headers, redirect }) => {
  if (process.env.FAKE_NETWORK_ERROR) throw new TypeError("synthetic-refresh", { cause: { code: "ECONNRESET" } });
  writeFileSync("probe.json", JSON.stringify({ url, headers, redirect }));
  const status = Number(process.env.FAKE_STATUS ?? 200);
  if (url.endsWith("/agy/auth")) return Response.json({ agyOAuth: process.env.FAKE_AGY_OAUTH }, { status });
  return Response.json(status === 200 ? { models: [{ name: "models/gemini-test" }] } : { error: headers["x-goog-api-key"] }, { status });
};
