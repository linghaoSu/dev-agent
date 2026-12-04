-- New table only: no backfill, no ALTER TYPE, no ALTER TABLE on an existing
-- relation. Nothing here takes a lock on a table the running server reads, so
-- this migration can share a transaction with any later one and the old server
-- keeps serving throughout `prisma migrate deploy`.
--
-- tokenHash is the primary key, so the lookup path needs no extra unique index.
-- The three secondary indexes serve the only three queries the store issues:
-- sweep by expiresAt, bulk revoke by taskId, bulk revoke by credentialId.
CREATE TABLE "ProxyTaskToken" (
    "tokenHash" TEXT NOT NULL,
    "taskId" TEXT NOT NULL,
    "credentialId" TEXT NOT NULL,
    "containerId" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ProxyTaskToken_pkey" PRIMARY KEY ("tokenHash")
);

CREATE INDEX "ProxyTaskToken_taskId_idx" ON "ProxyTaskToken"("taskId");

CREATE INDEX "ProxyTaskToken_credentialId_idx" ON "ProxyTaskToken"("credentialId");

CREATE INDEX "ProxyTaskToken_expiresAt_idx" ON "ProxyTaskToken"("expiresAt");
