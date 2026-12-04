ALTER TABLE "Task" ADD COLUMN "generation" INTEGER;
ALTER TABLE "Task" ADD COLUMN "runOwner" TEXT;
ALTER TABLE "Task" ADD COLUMN "runClaimUntil" TIMESTAMP(3);
ALTER TABLE "Task" ADD COLUMN "workerPhase" TEXT;
ALTER TABLE "Task" ADD COLUMN "reportableGeneration" INTEGER;
ALTER TABLE "Task" ADD COLUMN "reportableHeadSha" TEXT;
ALTER TABLE "Task" ADD COLUMN "reportDecisionAt" TIMESTAMP(3);
ALTER TABLE "MergeRequestLifecycle" ADD COLUMN "generation" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "MergeRequestLifecycle" ADD COLUMN "generationStartedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE "MergeRequestLifecycle" ADD COLUMN "closedAt" TIMESTAMP(3);
UPDATE "MergeRequestLifecycle" SET "closedAt" = "updatedAt" WHERE "status" = 'CLOSED' AND "closedAt" IS NULL;
UPDATE "Task" SET "runClaimUntil" = COALESCE("runClaimUntil", "startedAt", "createdAt") WHERE "status" = 'RUNNING' AND "runClaimUntil" IS NULL;
UPDATE "Task" AS t
SET "generation" = COALESCE(t."generation", l."generation", 1)
FROM "MergeRequestLifecycle" AS l
WHERE t."mergeRequestIid" IS NOT NULL
  AND t."projectId" = l."projectId"
  AND t."mergeRequestIid" = l."mergeRequestIid"
  AND t."generation" IS NULL;
UPDATE "Task" AS t
SET
  "generation" = COALESCE(t."generation", l."generation", 1),
  "reportableGeneration" = COALESCE(t."reportableGeneration", t."generation", l."generation", 1),
  "reportableHeadSha" = COALESCE(t."reportableHeadSha", t."headSha", l."headSha"),
  "reportDecisionAt" = COALESCE(t."reportDecisionAt", t."completedAt")
FROM "MergeRequestLifecycle" AS l
WHERE t."mergeRequestIid" IS NOT NULL
  AND t."projectId" = l."projectId"
  AND t."mergeRequestIid" = l."mergeRequestIid"
  AND t."status" IN ('COMPLETED', 'COMPLETED_WITH_POLICY_VIOLATION', 'FAILED', 'FAILED_POLICY', 'BLOCKED_AUTH')
  AND t."reportStatus" IN ('PENDING', 'SENDING', 'RETRY_SCHEDULED')
  AND (t."generation" IS NULL OR t."reportableGeneration" IS NULL OR t."reportableHeadSha" IS NULL OR t."reportDecisionAt" IS NULL);
CREATE INDEX "Task_status_runClaimUntil_idx" ON "Task"("status", "runClaimUntil");
