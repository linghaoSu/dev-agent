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
const testNetwork = `
  const allowed = await fetch("http://receipt.sub-smoke.svc.cluster.local:7070/health", {signal:AbortSignal.timeout(5000)});
  let denied = true;
  try {
    const response = await fetch("http://receipt-denied.sub-smoke.svc.cluster.local:7070/health", {signal:AbortSignal.timeout(5000)});
    denied = response.status !== 204;
  } catch {}
  console.log(JSON.stringify({uid:process.getuid(), gid:process.getgid(), egressAllowed:allowed.status === 204, egressDenied:denied}));
`;
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const sandbox = spawnSync("/usr/local/bin/codex", [
  "sandbox", "-c", 'sandbox_mode="workspace-write"', "-c", "sandbox_workspace_write.network_access=true",
  "--", "/bin/sh", "-ec",
  `printf fixture > ${inside}; if printf blocked > ${outside}; then exit 87; fi
    exec /usr/local/bin/node --input-type=module -e ${quote(testNetwork)}`,
], options);
const workspaceWrite = existsSync(inside) && readFileSync(inside, "utf8") === "fixture";
const outsideWriteBlocked = !existsSync(outside);
let network = null;
if (sandbox.status === 0) {
  try { network = JSON.parse(sandbox.stdout.trim()); } catch {}
}
const payload = {
  baseline: baseline.status === 0,
  sandboxExit: sandbox.status,
  workspaceWrite, outsideWriteBlocked, network,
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
