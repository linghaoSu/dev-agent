// Run only in the hosted rehearsal, with PostgreSQL up and the application stopped.
import assert from "node:assert/strict";
import { PrismaClient } from "@prisma/client";
import { PrismaTaskStore } from "./src/prisma-store.ts";
import { createProxyTaskTokenService, PROXY_TASK_TOKEN_PREFIX } from "./src/proxy-task-token.ts";
import { hashToken } from "./src/session.ts";

const mode = process.argv[2];
assert.equal(new URL(process.env.DATABASE_URL).hostname, "postgres");
assert(["seed", "revoke", "baseline", "candidate"].includes(mode));
const db = new PrismaClient();
const taskId = "restore-plan";
const credentialId = "restore-disabled";
// Fixed synthetic input so neither a real key nor an issued token crosses between projects.
const candidate = PROXY_TASK_TOKEN_PREFIX + Buffer.alloc(32).toString("base64url");
const tokenHash = hashToken(candidate);
try {
  const store = new PrismaTaskStore(db);
  const tokens = createProxyTaskTokenService(store);
  assert.equal(await db.agentCredential.count(), 1);
  assert.equal(await db.agentCredential.count({ where: {
    id: credentialId, disabledReason: "manual", encryptedMaterial: null, storageDir: null,
  } }), 1);
  assert.equal(await db.gitLabUserCredential.count(), 0);
  if (mode === "seed") {
    await store.createProxyTaskToken({ taskId, credentialId, tokenHash, expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
  }
  assert.equal(await db.proxyTaskToken.count(), 1);
  const row = await store.getProxyTaskToken(tokenHash);
  assert(row && row.taskId === taskId && row.credentialId === credentialId && Date.parse(row.expiresAt) > Date.now());
  // Snapshot A predates revocation, snapshot B contains the revocation.
  const revoked = mode === "candidate";
  assert.equal(Boolean(row.revokedAt), revoked);
  // Only the source fixture may positively resolve this input. On a restored
  // copy revoke before any authentication attempt or service startup.
  if (mode === "seed" || mode === "revoke") assert.equal((await tokens.resolve(candidate))?.taskId, taskId);
  if (mode !== "seed") {
    assert.equal(await tokens.revoke({ credentialId }), revoked ? 0 : 1);
    assert.equal(await tokens.revoke({ credentialId }), 0);
    assert.equal(await tokens.resolve(candidate), undefined);
    assert((await store.getProxyTaskToken(tokenHash))?.revokedAt);
  }
} finally {
  await db.$disconnect();
}
