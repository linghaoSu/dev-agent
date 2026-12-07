import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { loadAxBackend } from "../../apps/server/src/startup-steps.ts";

type WorkerRuntime = NonNullable<Awaited<ReturnType<typeof loadAxBackend>>>["worker"];

// This Guest receives no repository, provider, or session inputs. The probe
// prints only whether the sandbox supports these two isolation primitives.
const probe = String.raw`
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const privateHome = mkdtempSync("/tmp/ax-credential-boundary-");
try {
  const sample = join(privateHome, "synthetic");
  writeFileSync(sample, "fixture", { mode: 0o600 });
  const lowerIdentity = spawnSync(process.execPath, ["--input-type=module", "-e", [
    'import { readFileSync } from "node:fs";',
    'if (process.getuid() !== 65534 || process.getgid() !== 65534) process.exit(2);',
    'try { readFileSync(process.argv[1]); process.exit(3); }',
    'catch (error) { process.exit(error.code === "EACCES" ? 0 : 4); }',
  ].join("\n"), sample], { uid: 65534, gid: 65534, timeout: 3000, stdio: "ignore" });
  const namespace = spawnSync("/usr/bin/unshare", ["--user", "--map-root-user", "--mount", "--", "/bin/true"],
    { timeout: 3000, stdio: "ignore" });
  console.log(JSON.stringify({
    separateIdentityDeniesSyntheticRead: lowerIdentity.status === 0,
    nestedUserAndMountNamespace: namespace.status === 0,
  }));
} finally {
  rmSync(privateHome, { recursive: true, force: true });
}
`;

export async function verifyCredentialBoundaryCapabilities(runtime: WorkerRuntime) {
  const task = { atespace: runtime.atespace, name: `webtty-boundary-${randomUUID().replaceAll("-", "")}` };
  assert.match(runtime.image, /^localhost:5001\/ax-controlled-rollout-native@sha256:[a-f0-9]{64}$/);
  assert.equal(task.atespace, "ax-controlled-rollout");
  try {
    const created = await runtime.client.ensureTask({
      apiVersion: "ax.io/v1alpha1", kind: "Task", metadata: task,
      spec: { image: runtime.image, command: ["sleep", "infinity"], debug: true,
        ...(runtime.workerOptIn ? { workerOptIn: runtime.workerOptIn } : {}),
        ...(runtime.resources ? { resources: runtime.resources } : {}) },
    });
    if (created.status?.phase === "Suspended") await runtime.client.resumeTask(task, { timeoutMs: 60_000 });
    await runtime.client.waitForReady(task, { timeoutMs: 60_000 });
    const execution = await runtime.guest.startProcess(task, {
      command: ["/usr/local/bin/node", "--input-type=module", "-e", probe],
      cwd: "/workspace", timeoutMs: 10_000,
    });
    const chunks: Buffer[] = [];
    const result = await runtime.guest.followProcess(task, execution.processId, {
      timeoutMs: 15_000, onOutput: (source, chunk) => { if (source === "stdout") chunks.push(chunk); },
    });
    assert(result.process.state === "PROCESS_STATE_EXITED" && result.process.exitCode === 0);
    const receipt = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>;
    const { separateIdentityDeniesSyntheticRead, nestedUserAndMountNamespace } = receipt;
    assert(typeof separateIdentityDeniesSyntheticRead === "boolean" && typeof nestedUserAndMountNamespace === "boolean");
    console.log("WebTTY credential boundary capabilities", JSON.stringify({
      separateIdentityDeniesSyntheticRead, nestedUserAndMountNamespace,
    }));
  } finally {
    await runtime.client.deleteTask(task);
  }
}
