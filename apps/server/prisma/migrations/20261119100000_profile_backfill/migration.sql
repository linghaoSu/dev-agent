-- Project profile history backfill (docs/design/project-profile-design.md §2.2.12).
-- A project that harvested before coveredFromAt existed keeps it null: the
-- server falls back to its first harvest's 30-day floor (profileBackfillRangeTo).
-- AlterTable
ALTER TABLE "ProfileRuleEvidence" ADD COLUMN "backfill" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "ProfileHarvestState" ADD COLUMN "coveredFromAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "ProfileBackfill" (
    "projectId" INTEGER NOT NULL,
    "status" TEXT NOT NULL,
    "pausedReason" TEXT,
    "rangeFrom" TIMESTAMP(3) NOT NULL,
    "rangeTo" TIMESTAMP(3) NOT NULL,
    "mergeRequests" JSONB NOT NULL,
    "total" INTEGER NOT NULL,
    "cursorIndex" INTEGER NOT NULL DEFAULT 0,
    "skippedIids" JSONB,
    "tokenBudget" INTEGER NOT NULL,
    "tokensUsed" INTEGER NOT NULL DEFAULT 0,
    "outcomesWritten" INTEGER NOT NULL DEFAULT 0,
    "candidatesCreated" INTEGER NOT NULL DEFAULT 0,
    "evidenceAdded" INTEGER NOT NULL DEFAULT 0,
    "batches" INTEGER NOT NULL DEFAULT 0,
    "currentTaskId" TEXT,
    "nextBatchAt" TIMESTAMP(3),
    "consecutiveFailures" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "stuckIid" INTEGER,
    "startedByUserId" INTEGER,
    "startedByUsername" TEXT,
    "pausedByUsername" TEXT,
    "pausedAt" TIMESTAMP(3),
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProfileBackfill_pkey" PRIMARY KEY ("projectId")
);

-- CreateIndex
CREATE INDEX "ProfileBackfill_status_nextBatchAt_idx" ON "ProfileBackfill"("status", "nextBatchAt");
