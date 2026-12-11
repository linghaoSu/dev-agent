import { execFileSync } from "node:child_process";
import { chmod, lstat, mkdir, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

const origin = "https://receipt.sub-smoke.svc", workspace = "/workspace";
const control = "/run/ci-agent-session-control";
const path = control + "/binding.json";
const saved = await lstat(path).catch(error => { if (error.code !== "ENOENT") throw error; });
if (saved) {
  const home = await lstat("/run/ci-agent-session-home");
  if (!home.isDirectory() || home.uid !== 1000 || home.gid !== 1000 || (home.mode & 0o777) !== 0o700) {
    throw new Error("Restored Session home differs from the original owner or mode");
  }
  await import("/opt/ci-agent/session/actor-runner.mjs");
} else await initialize();

async function initialize() {
  const signal = AbortSignal.timeout(30_000);
  let binding;
  while (!signal.aborted) {
    const response = await fetch(origin + "/internal/substrate/session/fixture-binding", {
      headers: { authorization: "Bearer substrate-egress-placeholder" }, redirect: "error", signal,
    }).catch(() => undefined);
    if (response?.ok) { binding = await response.json(); break; }
    await delay(500, undefined, { signal });
  }
  if (!binding || binding.origin !== origin) throw new Error("Synthetic Session binding unavailable");
  execFileSync("/usr/bin/git", ["clone", "--quiet", "/opt/fixture/repo", workspace]);
  execFileSync("/usr/bin/chown", ["-R", "1000:1000", workspace]);
  await mkdir(control, { recursive: true, mode: 0o700 });
  await chmod(control, 0o700);
  await writeFile(path, JSON.stringify(binding), { flag: "wx", mode: 0o400 });
  await import("/opt/ci-agent/session/actor-runner.mjs");
}
