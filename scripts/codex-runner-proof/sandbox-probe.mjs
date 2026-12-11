import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

const endpoint = process.argv[1];
const outside = "/home/node/codex-proof-outside";
const inside = "/workspace/codex-proof-inside";
const options = {
  uid: 1000, gid: 1000, cwd: "/workspace", env: { ...process.env, HOME: "/home/node" },
  encoding: "utf8", timeout: 30_000,
};
const baseline = spawnSync("/bin/sh", ["-ec", `printf baseline > ${outside}; rm ${outside}`], options);
const sandbox = spawnSync("/usr/local/bin/codex", [
  "sandbox", "-c", 'sandbox_mode="workspace-write"', "--", "/bin/sh",
  "-ec", `printf fixture > ${inside}; if printf blocked > ${outside}; then exit 87; fi`,
], options);
const workspaceWrite = existsSync(inside) && readFileSync(inside, "utf8") === "fixture";
const outsideWriteBlocked = !existsSync(outside);
const payload = {
  baseline: baseline.status === 0,
  sandboxExit: sandbox.status,
  workspaceWrite, outsideWriteBlocked,
  diagnostics: sandbox.status === 0 && workspaceWrite && outsideWriteBlocked ? ""
    : String(sandbox.stderr || sandbox.error?.message || sandbox.signal || "").slice(0, 800),
};
for (let attempt = 0; attempt < 30; attempt++) {
  try {
    const result = await fetch(endpoint, {
      method: "POST", headers: { Authorization: "placeholder", "Content-Type": "application/json" },
      body: JSON.stringify(payload), signal: AbortSignal.timeout(2000),
    });
    if (result.ok) break;
  } catch {
    // Egress may still be attaching the Actor to the gateway.
  }
  await delay(1000);
}
await delay(600_000);
