CREATE TABLE "CodexGatewayHistoryGeneration" (
    "id" TEXT NOT NULL,
    "credentialId" TEXT NOT NULL,
    "scope" TEXT NOT NULL,
    "lastUsedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "discardWhenIdle" BOOLEAN NOT NULL DEFAULT false,
    "retiredAt" TIMESTAMP(3),

    CONSTRAINT "CodexGatewayHistoryGeneration_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "CodexGatewayHistoryGeneration_scope_idx" ON "CodexGatewayHistoryGeneration"("credentialId", "scope", "retiredAt");
CREATE INDEX "CodexGatewayHistoryGeneration_retention_idx" ON "CodexGatewayHistoryGeneration"("lastUsedAt", "retiredAt");

CREATE TABLE "CodexGatewayHistoryPin" (
    "id" TEXT NOT NULL,
    "generationId" TEXT NOT NULL,
    "taskId" TEXT NOT NULL,
    "sessionId" TEXT,

    CONSTRAINT "CodexGatewayHistoryPin_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "CodexGatewayHistoryPin_generationId_idx" ON "CodexGatewayHistoryPin"("generationId");
ALTER TABLE "CodexGatewayHistoryPin" ADD CONSTRAINT "CodexGatewayHistoryPin_generationId_fkey"
    FOREIGN KEY ("generationId") REFERENCES "CodexGatewayHistoryGeneration"("id") ON DELETE CASCADE ON UPDATE CASCADE;
