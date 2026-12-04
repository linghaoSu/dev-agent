ALTER TABLE "ProxyTaskToken" ADD COLUMN "sessionId" TEXT;
ALTER TABLE "ProxyTaskToken" ADD COLUMN "gitlabUserId" INTEGER;
ALTER TABLE "ProxyTaskToken" ADD CONSTRAINT "ProxyTaskToken_session_identity_check"
  CHECK (("sessionId" IS NULL AND "gitlabUserId" IS NULL) OR
    ("sessionId" IS NOT NULL AND "gitlabUserId" IS NOT NULL AND "gitlabUserId" > 0));
CREATE INDEX "ProxyTaskToken_taskId_sessionId_idx" ON "ProxyTaskToken"("taskId", "sessionId");
