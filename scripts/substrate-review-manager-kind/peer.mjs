import assert from "node:assert/strict";
import { constants } from "node:fs";
import { access, readdir } from "node:fs/promises";
import { generateKeyPairSync } from "node:crypto";

const [origin, runId, targetSha] = process.argv.slice(1);
assert.equal(process.getuid(), 1000);
assert.equal(process.getgid(), 1000);

async function readable(path) {
  return access(path, constants.R_OK).then(() => true, error => {
    assert.ok(["EACCES", "ENOENT", "EPERM", "ESRCH"].includes(error.code));
    return false;
  });
}

const keyFile = "/root/.ci-agent-review-manager.pem";
assert.equal(await readable(keyFile), false);
assert.equal(await readable("/run/ci-agent-control/token"), false);
assert.equal(await readable("/proc/self/root/etc/passwd"), true);
const pids = (await readdir("/proc")).filter(entry => /^\d+$/.test(entry));
assert.ok(pids.length > 0);
for (const pid of pids) assert.equal(await readable(`/proc/${pid}/root${keyFile}`), false);

const headers = { authorization: "Bearer substrate-egress-placeholder", "content-type": "application/json" };
const call = (path, options = {}) => fetch(origin + "/internal/substrate/" + path, {
  ...options, headers: { ...headers, ...options.headers }, signal: AbortSignal.timeout(10_000),
});
const discovery = await call("run/input");
assert.equal(discovery.status, 200);
const input = await discovery.json();
assert.equal(input.runId, runId);
assert.equal(input.targetSha, targetSha);
assert.deepEqual(Object.keys(input).sort(), [
  "actorUid", "baseSha", "prompt", "repositoryUrl", "runId", "targetBranch", "targetSha",
]);
const { x: publicKey } = generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" });
const replacement = await call(`runs/${runId}/manager-key`, { method: "PUT", body: JSON.stringify({ publicKey }) });
assert.equal(replacement.status, 409);
const body = JSON.stringify({ targetSha, status: "completed", review: { comments: [] } });
const unsigned = await call(`runs/${runId}/result`, { method: "PUT", body });
assert.equal(unsigned.status, 403);
const invalid = await call(`runs/${runId}/result`, {
  method: "PUT", body, headers: { "x-dev-agent-manager-signature": Buffer.alloc(64).toString("base64url") },
});
assert.equal(invalid.status, 403);
console.log("uid1000-discovery200-key409-unsigned403-invalid403-private-paths-denied");
