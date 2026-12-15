import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomUUID, verify } from "node:crypto";
import { chmod, chown, mkdir, mkdtemp, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { request } from "/opt/review/actor-io.mjs";
import { acceptsBrowserPreview, browserPreviewNonceHeader, startBrowserPreviewHandoff } from "/opt/review/manager-preview.mjs";

const root = await mkdtemp(join(tmpdir(), "manager-preview-"));
const dirs = { artifacts: join(root, "artifacts"), finalize: join(root, "finalize") };
const marker = join(dirs.finalize, "preview-request");
const frame = join(dirs.artifacts, ".live-preview.json");
const policy = "preview-masked-v1";
const jpegBase64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xd9]).toString("base64");
const input = { outputKind: "approved-issue-implementation", browserArtifactsVersion: 1, supportsBrowserRecording: true,
  runId: randomUUID(), actorUid: randomUUID(), targetSha: "a".repeat(40) };
const runPath = "https://review.example.test/internal/substrate/runs/" + input.runId;
const nonce = "a".repeat(43);
const key = generateKeyPairSync("ed25519");
const controller = new AbortController();
const traffic = [];
let header;

globalThis.fetch = async (url, init) => {
  if (url === runPath + "/manager-key") return new Response(null, { status: 204, headers: header ? { [browserPreviewNonceHeader]: header } : {} });
  assert.equal(url, runPath + "/browser-preview");
  assert.equal(init.method, "PUT");
  assert.equal(init.headers["content-type"], "application/json");
  const domain = Buffer.from(`ci-agent.substrate.review.browser-preview.v1\n${input.runId}\n${input.actorUid}\n`);
  const context = Buffer.concat([domain, createHash("sha256").update(init.body).digest()]);
  assert(verify(null, context, key.publicKey, Buffer.from(init.headers["x-dev-agent-manager-signature"], "base64url")));
  const update = JSON.parse(init.body);
  assert.equal(update.policy, policy);
  assert.equal(update.nonce, nonce);
  assert.equal(update.targetSha, input.targetSha);
  assert.equal(update.sequence, traffic.length + 1);
  assert.equal(update.jpegBase64, update.kind === "frame" ? jpegBase64 : undefined);
  traffic.push(update);
  return new Response(null, { status: 204 });
};

async function publish(sequence) {
  const staging = frame + ".next";
  await writeFile(staging, JSON.stringify({ kind: "frame", policy, sequence, jpegBase64 }), { flag: "wx", mode: 0o640 });
  await chown(staging, 1000, 1000);
  await chmod(staging, 0o640);
  await rename(staging, frame);
}

async function until(check) {
  const signal = AbortSignal.timeout(8_000);
  for (;;) {
    const value = await check();
    if (value) return value;
    await delay(25, undefined, { signal });
  }
}

let stop;
try {
  for (const directory of Object.values(dirs)) {
    await mkdir(directory, { mode: 0o750 });
    await chown(directory, directory === dirs.artifacts ? 1000 : 0, 1000);
    await chmod(directory, 0o750);
  }
  const ready = join(dirs.artifacts, ".recording-ready");
  await writeFile(ready, "", { mode: 0o640 });
  await chown(ready, 1000, 1000);
  await chmod(ready, 0o640);
  assert(acceptsBrowserPreview(input));
  const review = { ...input, outputKind: undefined, supportsLiveReviewActivity: true };
  assert(acceptsBrowserPreview(review));
  assert(!acceptsBrowserPreview({ ...review, workspaceKind: "project-reference" }));
  assert(!acceptsBrowserPreview({ ...review, browserArtifactsVersion: undefined }));
  assert(!acceptsBrowserPreview({ ...review, outputKind: "public-answer" }));
  assert.equal(startBrowserPreviewHandoff(runPath, key.privateKey, review, null, controller.signal, dirs), undefined);
  for (const outputKind of [undefined, "issue-plan", "direct-issue-implementation", "approved-mr-implementation"]) {
    assert.equal(startBrowserPreviewHandoff(runPath, key.privateKey, { ...input, outputKind }, nonce, controller.signal, dirs), undefined);
  }
  assert.equal(startBrowserPreviewHandoff(runPath, key.privateKey, input, "invalid", controller.signal, dirs), undefined);
  const bindingOptions = { method: "PUT", codeOnly: true, signal: controller.signal, responseHeader: browserPreviewNonceHeader };
  assert.deepEqual(await request(runPath + "/manager-key", bindingOptions), { status: 204, value: null });
  await assert.rejects(stat(marker), { code: "ENOENT" });
  header = nonce;
  const binding = await request(runPath + "/manager-key", bindingOptions);
  stop = startBrowserPreviewHandoff(runPath, key.privateKey, input, binding.value, controller.signal, dirs);
  const requestFile = await until(() => stat(marker).catch(() => undefined));
  assert.equal(requestFile.uid, 0);
  assert.equal(requestFile.mode & 0o022, 0);

  await publish(1);
  await until(() => traffic.length === 1);
  // Leave the same file on disk to simulate an exited producer. A clear must
  // replace it, and the Manager must not send the old image on every poll.
  await until(() => traffic.length === 2);
  assert.deepEqual(traffic.map(update => update.kind), ["frame", "clear"]);

  await publish(2);
  await until(() => traffic.length === 3);
  const invalid = frame + ".link";
  await symlink(ready, invalid);
  await rename(invalid, frame);
  await until(() => traffic.length === 4);
  assert.deepEqual(traffic.map(update => update.kind), ["frame", "clear", "frame", "clear"]);

  await publish(3);
  await until(() => traffic.length === 5);
  await stop();
  stop = undefined;
  assert.deepEqual(traffic.map(update => update.kind), ["frame", "clear", "frame", "clear", "frame", "clear"]);
  await assert.rejects(stat(marker), { code: "ENOENT" });
  console.log("Protected preview samples verified with the signed Manager transport");
} finally {
  controller.abort();
  await stop?.();
  await rm(root, { recursive: true, force: true });
}
