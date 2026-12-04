-- Never append UPDATE/INSERT to this file: Postgres refuses to use an enum
-- value added by ALTER TYPE inside the same transaction, and this migration
-- adds 'BLOCKED_CREDENTIAL_SCOPE'. Backfills belong in their own migration.
--
-- The two partial unique indexes at the end exist only in the database, not in
-- schema.prisma (Prisma cannot express a WHERE clause on an index). Do not run
-- `prisma migrate dev` in this repo: its shadow-database comparison reports
-- them as drift and offers to DROP them, which silently removes the
-- system-scope uniqueness the store layer relies on. Use
-- `prisma migrate deploy` plus `sh scripts/check-prisma-migration.sh`.
--
-- The AuditEvent index uses a regular CREATE INDEX. It holds a SHARE lock
-- while building, so check table size and write traffic before upgrading.
ALTER TYPE "TaskStatus" ADD VALUE 'BLOCKED_CREDENTIAL_SCOPE';

ALTER TABLE "AuditEvent" ADD COLUMN "credentialId" TEXT;

ALTER TABLE "MergeRequestLifecycle" ADD COLUMN "credentialId" TEXT;

CREATE TABLE "AgentCredential" (
    "id" TEXT NOT NULL,
    "agent" TEXT,
    "method" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "ownerGitlabUserId" INTEGER NOT NULL,
    "ownerUsername" TEXT NOT NULL,
    "storageDir" TEXT,
    "encryptedMaterial" BYTEA,
    "fingerprint" TEXT,
    "verifiedOk" BOOLEAN,
    "verifiedAt" TIMESTAMP(3),
    "verificationCode" TEXT,
    "disabledReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AgentCredential_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "CredentialBinding" (
    "id" TEXT NOT NULL,
    "credentialId" TEXT NOT NULL,
    "targetKind" TEXT NOT NULL,
    "targetRef" TEXT,
    "targetLabel" TEXT,
    "boundByUserId" INTEGER NOT NULL,
    "boundAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CredentialBinding_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "RunPreference" (
    "id" TEXT NOT NULL,
    "scopeKind" TEXT NOT NULL,
    "scopeRef" TEXT,
    "defaultAgent" TEXT,
    "perAgent" JSONB,
    "updatedByUserId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RunPreference_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "AuditEvent_credentialId_idx" ON "AuditEvent"("credentialId");

CREATE INDEX "MergeRequestLifecycle_credentialId_idx" ON "MergeRequestLifecycle"("credentialId");

CREATE INDEX "AgentCredential_ownerGitlabUserId_idx" ON "AgentCredential"("ownerGitlabUserId");

CREATE INDEX "AgentCredential_agent_idx" ON "AgentCredential"("agent");

CREATE INDEX "CredentialBinding_targetKind_targetRef_idx" ON "CredentialBinding"("targetKind", "targetRef");

CREATE UNIQUE INDEX "CredentialBinding_credentialId_targetKind_targetRef_key" ON "CredentialBinding"("credentialId", "targetKind", "targetRef");

CREATE UNIQUE INDEX "RunPreference_scopeKind_scopeRef_key" ON "RunPreference"("scopeKind", "scopeRef");

ALTER TABLE "CredentialBinding" ADD CONSTRAINT "CredentialBinding_credentialId_fkey" FOREIGN KEY ("credentialId") REFERENCES "AgentCredential"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Postgres does not treat NULLs as equal, so the unique indexes above do not
-- stop a second system-scope row. These two do.
CREATE UNIQUE INDEX "CredentialBinding_credentialId_targetKind_system_key" ON "CredentialBinding"("credentialId", "targetKind") WHERE "targetRef" IS NULL;

CREATE UNIQUE INDEX "RunPreference_scopeKind_system_key" ON "RunPreference"("scopeKind") WHERE "scopeRef" IS NULL;
