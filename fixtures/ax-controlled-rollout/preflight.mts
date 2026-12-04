import assert from "node:assert/strict";

import { PrismaClient } from "../../apps/server/node_modules/@prisma/client/index.js";
import { loadConfig } from "../../apps/server/src/config.ts";
import { createCopilotCredentialDelivery } from "../../apps/server/src/credential-delivery.ts";
import { PrismaTaskStore, type PrismaTaskStoreClient } from "../../apps/server/src/prisma-store.ts";
import { createProxyTaskTokenService } from "../../apps/server/src/proxy-task-token.ts";
import { loadAxBackend } from "../../apps/server/src/startup-steps.ts";
import { AxSubstrateReadClient } from "../../packages/runner/src/ax/substrate-read.ts";

assert.equal(process.env.GITHUB_ACTIONS, "true");
const config = loadConfig();
assert.equal(config.runnerBackend, "docker");
assert.deepEqual(config.axProjects, ["123"]);
assert(config.taskControl && config.ax?.substrateAddress && config.databaseUrl);
assert.match(config.ax.address, /^127[.]0[.]0[.]1:[0-9]+$/);
assert.match(config.ax.substrateAddress, /^127[.]0[.]0[.]1:[0-9]+$/);
assert.equal(new URL(config.databaseUrl).hostname, "127.0.0.1");
const prisma = new PrismaClient({ datasources: { db: { url: config.databaseUrl } } });
const store = new PrismaTaskStore(prisma as unknown as PrismaTaskStoreClient);
const substrate = new AxSubstrateReadClient({
  address: config.ax.substrateAddress,
  caFile: config.ax.substrateCaFile, tokenFile: config.ax.substrateTokenFile,
  authority: config.ax.substrateAuthority,
});
let backend: Awaited<ReturnType<typeof loadAxBackend>>;
try {
  const credentialDelivery = createCopilotCredentialDelivery({ config, tokens: createProxyTaskTokenService(store) });
  backend = await loadAxBackend(config, store, { credentialDelivery });
  assert(backend?.worker.controlled);
  assert.equal(backend.worker.image, config.ax.image);
  const unused = { atespace: config.ax.atespace, name: "unused-fixture-control-preflight" };
  assert.equal(await backend.worker.client.getTask(unused), undefined);
  assert.equal(await substrate.getActor(unused), undefined);

  const receiptAddress = process.env.FIXTURE_NATIVE_RECEIPT_ADDRESS;
  assert(receiptAddress && /^127[.]0[.]0[.]1:[0-9]+$/.test(receiptAddress));
  const wire = await fetch(`http://${receiptAddress}/receipt`);
  assert(wire.ok);
  assert.deepEqual(await wire.json(), { responseCount: 0 });
  console.log("Controlled rollout preflight: production configuration, PostgreSQL, Redis AX Control and authenticated read-only Substrate are connected");
} finally {
  await backend?.close();
  substrate.close();
  await prisma.$disconnect();
}
