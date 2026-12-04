CREATE TABLE "TokenUsageIngestState" (
    "taskId" TEXT NOT NULL,
    "stateJson" JSONB NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TokenUsageIngestState_pkey" PRIMARY KEY ("taskId")
);

CREATE TABLE "TokenUsageEvent" (
    "id" TEXT NOT NULL,
    "logId" TEXT NOT NULL,
    "frameIndex" INTEGER NOT NULL,
    "taskId" TEXT NOT NULL,
    "projectPath" TEXT NOT NULL,
    "source" TEXT,
    "timestamp" TIMESTAMP(3) NOT NULL,
    "inputTokens" BIGINT NOT NULL,
    "outputTokens" BIGINT NOT NULL,
    "cachedInputTokens" BIGINT NOT NULL,
    "totalTokens" BIGINT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TokenUsageEvent_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "TokenUsageEvent_timestamp_idx" ON "TokenUsageEvent"("timestamp");

CREATE INDEX "TokenUsageEvent_projectPath_timestamp_idx" ON "TokenUsageEvent"("projectPath", "timestamp");

CREATE UNIQUE INDEX "TokenUsageEvent_logId_frameIndex_key" ON "TokenUsageEvent"("logId", "frameIndex");

ALTER TABLE "TokenUsageIngestState" ADD CONSTRAINT "TokenUsageIngestState_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "Task"("id") ON DELETE CASCADE ON UPDATE CASCADE;
