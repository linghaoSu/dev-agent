CREATE TABLE "AxSessionHistoryArchive" (
    "bindingKey" TEXT NOT NULL,
    "taskId" TEXT NOT NULL,
    "gitlabUserId" INTEGER NOT NULL,
    "credentialId" TEXT,
    "provider" TEXT NOT NULL,
    "sourceSessionId" TEXT NOT NULL,
    "executionId" TEXT NOT NULL,
    "requestHash" TEXT NOT NULL,
    "bindingJson" JSONB NOT NULL,
    "status" TEXT NOT NULL,
    "reason" TEXT,
    "contentHash" TEXT,
    "encryptedHistory" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AxSessionHistoryArchive_pkey" PRIMARY KEY ("bindingKey")
);

CREATE INDEX "AxSessionHistoryArchive_taskId_gitlabUserId_idx" ON "AxSessionHistoryArchive"("taskId", "gitlabUserId");

ALTER TABLE "AxSessionHistoryArchive" ADD CONSTRAINT "AxSessionHistoryArchive_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "Task"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "AxSessionHistoryArchive" ADD CONSTRAINT "AxSessionHistoryArchive_user_check" CHECK ("gitlabUserId" > 0);
ALTER TABLE "AxSessionHistoryArchive" ADD CONSTRAINT "AxSessionHistoryArchive_provider_check" CHECK ("provider" IN ('default', 'copilot', 'custom'));
ALTER TABLE "AxSessionHistoryArchive" ADD CONSTRAINT "AxSessionHistoryArchive_request_hash_check" CHECK ("requestHash" ~ '^[a-f0-9]{64}$');
ALTER TABLE "AxSessionHistoryArchive" ADD CONSTRAINT "AxSessionHistoryArchive_shape" CHECK (
  ("status" = 'resumed' AND "credentialId" IS NOT NULL AND "contentHash" ~ '^[a-f0-9]{64}$' AND "contentHash" IS NOT NULL AND "encryptedHistory" IS NOT NULL AND "reason" IS NULL)
  OR ("status" = 'fresh' AND "contentHash" IS NULL AND "encryptedHistory" IS NULL AND "reason" IS NOT NULL)
);
