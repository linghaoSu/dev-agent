ALTER TABLE "TokenUsageEvent" ADD COLUMN "model" TEXT;
ALTER TABLE "TokenUsageEvent" ADD COLUMN "agent" TEXT;
ALTER TABLE "TokenUsageEvent" ADD COLUMN "triggerActorUsername" TEXT;
ALTER TABLE "TokenUsageEvent" ADD COLUMN "projectId" INTEGER;
