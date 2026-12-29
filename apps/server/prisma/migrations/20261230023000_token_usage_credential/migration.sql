ALTER TABLE "TokenUsageEvent"
    ADD COLUMN "credentialId" TEXT,
    ADD COLUMN "usageActorGitlabUserId" INTEGER;

CREATE INDEX "TokenUsageEvent_credentialId_timestamp_idx" ON "TokenUsageEvent"("credentialId", "timestamp");
