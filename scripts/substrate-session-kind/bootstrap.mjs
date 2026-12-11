import { execFileSync } from "node:child_process";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

const origin = "https://receipt.sub-smoke.svc", workspace = "/workspace";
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
const control = "/run/ci-agent-session-control";
await mkdir(control, { recursive: true, mode: 0o700 });
await chmod(control, 0o700);
await writeFile(control + "/binding.json", JSON.stringify(binding), { flag: "wx", mode: 0o400 });
await import("/opt/ci-agent/session/actor-runner.mjs");
