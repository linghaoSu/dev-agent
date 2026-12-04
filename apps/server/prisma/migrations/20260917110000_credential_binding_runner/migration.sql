ALTER TABLE "CredentialBinding" ADD COLUMN "runnerAgent" TEXT;

-- The old key permits only one row per credential and target, so it must be
-- replaced before a Copilot row can be expanded into independent runner rows.
DROP INDEX "CredentialBinding_credentialId_targetKind_targetRef_key";
DROP INDEX "CredentialBinding_credentialId_targetKind_system_key";

-- Native credentials already name their runner. A Copilot credential can
-- serve Codex and Claude independently, so retain the old row for Codex and
-- clone it for Claude.
UPDATE "CredentialBinding" AS binding
SET "runnerAgent" = credential."agent"
FROM "AgentCredential" AS credential
WHERE binding."credentialId" = credential."id"
  AND credential."method" <> 'copilot';

INSERT INTO "CredentialBinding" (
  "id", "credentialId", "runnerAgent", "targetKind", "targetRef",
  "targetLabel", "boundByUserId", "boundAt"
)
SELECT
  md5(binding."id" || ':claude'), binding."credentialId", 'claude',
  binding."targetKind", binding."targetRef", binding."targetLabel",
  binding."boundByUserId", binding."boundAt"
FROM "CredentialBinding" AS binding
JOIN "AgentCredential" AS credential ON credential."id" = binding."credentialId"
WHERE credential."method" = 'copilot';

UPDATE "CredentialBinding" AS binding
SET "runnerAgent" = 'codex'
FROM "AgentCredential" AS credential
WHERE binding."credentialId" = credential."id"
  AND credential."method" = 'copilot'
  AND binding."runnerAgent" IS NULL;

CREATE UNIQUE INDEX "CredentialBinding_credentialId_targetKind_targetRef_runnerA_key" ON "CredentialBinding"("credentialId", "targetKind", "targetRef", "runnerAgent");

CREATE UNIQUE INDEX "CredentialBinding_credentialId_targetKind_runnerAgent_system_key"
ON "CredentialBinding"("credentialId", "targetKind", "runnerAgent")
WHERE "targetRef" IS NULL;

-- Old application instances may keep writing runner-less rows during a rolling
-- deployment. Keep those writes compatible, but never allow duplicate legacy
-- wildcards for the same target while both versions are alive.
CREATE UNIQUE INDEX "CredentialBinding_credentialId_targetKind_targetRef_legacy_key"
ON "CredentialBinding"("credentialId", "targetKind", "targetRef")
WHERE "runnerAgent" IS NULL AND "targetRef" IS NOT NULL;

CREATE UNIQUE INDEX "CredentialBinding_credentialId_targetKind_legacy_system_key"
ON "CredentialBinding"("credentialId", "targetKind")
WHERE "runnerAgent" IS NULL AND "targetRef" IS NULL;
