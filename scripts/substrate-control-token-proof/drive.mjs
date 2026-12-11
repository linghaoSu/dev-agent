import assert from "node:assert/strict";
import { readFile, rename, writeFile } from "node:fs/promises";
import { SubstrateControlClient } from "../../packages/runner/src/substrate/control.ts";

const { PROOF_CA: caFile, PROOF_TOKEN: tokenFile, PROOF_BAD_TOKEN: wrongAudience } = process.env;
const options = { address: "127.0.0.1:18443", authority: "api.ate-system.svc", caFile, rpcTimeoutMs: 8_000 };
const control = new SubstrateControlClient({ ...options, tokenFile });
const anonymous = new SubstrateControlClient(options);
const metadata = { atespace: "control-proof-owned", name: "editor-proof" };
const denied = { ...metadata, atespace: "control-proof-unrelated" };
const replaceCredential = async (contents) => {
  await writeFile(`${tokenFile}.next`, contents, { mode: 0o600 });
  await rename(`${tokenFile}.next`, tokenFile);
};
const authenticated = await readFile(tokenFile);
let template, actor;
try {
  await assert.rejects(anonymous.getActor(metadata), { code: 16 });
  await assert.rejects(control.getActor(denied), { code: 7 });
  await assert.rejects(control.createActor({ metadata: denied, actorTemplate: metadata }), { code: 7 });
  template = await control.createActorTemplate({
    metadata,
    resources: { limits: { cpuMillicores: "200", memoryBytes: "134217728" } },
    containers: [{ name: "probe", image: "docker.io/library/alpine@sha256:4b7ce07002c69e8f3d704a9c5d6fd3053be500b7f1c69fc0d80990c2ad8dd412" }],
  });
  actor = await control.createActor({ metadata, actorTemplate: metadata });
  assert.equal((await control.getActor(metadata))?.metadata.uid, actor.metadata.uid);
  const policy = await control.createActorEgressPolicy(metadata, []);
  assert.equal(policy.metadata.name, "default");
  await replaceCredential(await readFile(wrongAudience));
  await assert.rejects(control.getActor(metadata), { code: 16 });
  await replaceCredential(authenticated);
  assert.equal((await control.getActor(metadata))?.metadata.uid, actor.metadata.uid);
  console.log("Scoped TokenRequest, signed audience, per-RPC token reload, editor writes and foreign atespace refusal verified.");
} finally {
  try {
    await replaceCredential(authenticated);
    if (actor) {
      const current = await control.getActor(metadata);
      assert.equal(current?.metadata.uid, actor.metadata.uid);
      await control.deleteActor(current.metadata);
      assert.equal(await control.getActor(metadata), undefined);
    }
    if (template) await control.deleteActorTemplate(template.metadata);
  } finally {
    anonymous.close();
    control.close();
  }
}
