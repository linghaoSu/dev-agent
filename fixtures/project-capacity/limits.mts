import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createNativePlaywrightPreview, type NativePreviewBinding } from "../../apps/server/src/runtime/substrate/browser-preview.ts";
import { InMemoryStore } from "../../apps/server/src/store.ts";
import { enforceLaunchGate, seedSystemCredentials } from "../../tests/helpers/enforce-fixture.ts";

assert.equal(process.env.GITHUB_ACTIONS, "true");
assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted");
assert(process.env.RUNNER_TEMP);

// Exercise the production preview slot limit with separate signed synthetic
// runs. A rejected frame must not evict another active task's last frame.
const actor = { name: "fixture", atespace: "fixture", uid: randomUUID() };
const key = generateKeyPairSync("ed25519");
const managerKey = key.publicKey.export({ format: "jwk" }).x!;
const bindings = new Map<string, NativePreviewBinding>();
const preview = createNativePlaywrightPreview(async id => bindings.get(id));
const targetSha = "a".repeat(40);
const jpeg = Buffer.from("ffd8ffe000040000ffc0000b080002000201011100ffda000201ffd9", "hex");
async function publish(id: string) {
  bindings.set(id, { taskId: id, generation: 1, runOwner: id, running: true, targetSha, managerKey });
  const rawBody = Buffer.from(JSON.stringify({
    kind: "frame", policy: "preview-masked-v1", sequence: 1, targetSha,
    nonce: await preview.nonceFor(id, actor), jpegBase64: jpeg.toString("base64"),
  }));
  const domain = Buffer.from(`ci-agent.substrate.review.browser-preview.v1\n${id}\n${actor.uid}\n`);
  const signature = sign(null, Buffer.concat([domain, createHash("sha256").update(rawBody).digest()]), key.privateKey).toString("base64url");
  return preview.receive(id, actor, { rawBody, signature }, async () => true);
}
for (let i = 1; i <= 32; i++) assert.equal(await publish(String(i)), 204);
const atLimit = await publish("33");
assert.equal(atLimit, 503);
const frame = await preview.source.latestFrame(bindings.get("1")!, new AbortController().signal);
assert.deepEqual(frame?.jpeg, jpeg);
bindings.delete("2");
const afterRelease = await publish("33");
assert.equal(afterRelease, 204);
assert(preview.source.stillCurrent?.(frame!));

// No model traffic. Only synthetic quota windows and the real resolver.
const store = new InMemoryStore();
const { codex } = await seedSystemCredentials(store);
assert(codex);
const gate = enforceLaunchGate(store);
const now = Date.now();
const attempts = [];
const running = await store.createTask({ trigger: "SESSION_ASK", agent: "codex",
  project: { id: 7, pathWithNamespace: "fixture/quota" }, payload: {} });
for (const remaining of [21, 20, 0, 100]) {
  await store.updateCredential(codex.id, { reserveQuotaPercent: 20,
    quota: { source: "codex", observedAt: now, windows: [
      { unit: "percent", minutes: 300, remaining, resetsAt: now + 300_000 },
    ] } });
  const result = await gate.resolveSystemCredential!("codex");
  assert.equal(result.ok, remaining > 20);
  if (!result.ok) {
    assert.equal(result.reason, "quota_exhausted");
    assert.equal(result.retryable, false);
    assert.equal(result.quotaRetryAt, new Date(now + 300_000).toISOString());
  }
  attempts.push({ remaining, admitted: result.ok,
    ...(!result.ok && { quotaRetryAt: result.quotaRetryAt, automaticRetry: result.retryable }) });
  if (remaining === 21) {
    assert(await store.claimProcessTask({ taskId: running.id, workerPhase: "EXECUTING", runOwner: "fixture",
      now: new Date(now).toISOString(), claimUntil: new Date(now + 60_000).toISOString() }));
  }
  if (remaining === 0) {
    assert(await store.updateTaskIfStatusAndRunOwner(running.id, "RUNNING", "fixture", { status: "COMPLETED" }));
  }
}
assert.equal((await store.getTask(running.id))?.status, "COMPLETED");
await writeFile(join(process.env.RUNNER_TEMP, "capacity", "limits.json"), JSON.stringify({
  synthetic: true, preview: { acceptedSlots: 32, atLimit, afterRelease, activeFramePreserved: true },
  subscription: { reservePercent: 20, attempts, inFlightResultPreserved: true, externalCalls: 0 },
}, null, 2));
