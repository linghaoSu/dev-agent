-- Project profile phase 2 (docs/design/project-profile-design.md §3.2):
-- harvesting state, finding outcomes, rule outcome counters and the
-- negative-signal auto-disable settings. ProfileEmbedding is not here: the
-- server creates it with raw SQL at startup (§2.2.10).
-- AlterTable
ALTER TABLE "ProfileRule" ADD COLUMN "promotionDueAt" TIMESTAMP(3);
ALTER TABLE "ProfileRule" ADD COLUMN "staleSince" TIMESTAMP(3);
ALTER TABLE "ProfileRule" ADD COLUMN "acceptCount" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "ProfileRule" ADD COLUMN "rejectCount" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "ProfileSetting" ADD COLUMN "negativeAutoDisable" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "ProfileSetting" ADD COLUMN "negativeDisableThreshold" INTEGER NOT NULL DEFAULT 5;
ALTER TABLE "ProfileSetting" ADD COLUMN "negativeDisableRate" DOUBLE PRECISION NOT NULL DEFAULT 0.7;

-- CreateTable
CREATE TABLE "ProfileHarvestState" (
    "projectId" INTEGER NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "cursorAt" TIMESTAMP(3),
    "cursorIid" INTEGER,
    "lastTaskId" TEXT,
    "lastRunAt" TIMESTAMP(3),
    "nextRunAt" TIMESTAMP(3),
    "lastManualAt" TIMESTAMP(3),
    "monthTokens" INTEGER NOT NULL DEFAULT 0,
    "monthKey" TEXT,
    "monthlyTokenCap" INTEGER NOT NULL DEFAULT 1500000,
    "runInputTokenCap" INTEGER NOT NULL DEFAULT 60000,
    "modelOverride" JSONB,
    "consecutiveFailures" INTEGER NOT NULL DEFAULT 0,
    "pausedReason" TEXT,
    "lastError" TEXT,
    "updatedByUserId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProfileHarvestState_pkey" PRIMARY KEY ("projectId")
);

-- CreateTable
CREATE TABLE "FindingOutcome" (
    "id" TEXT NOT NULL,
    "projectId" INTEGER NOT NULL,
    "mergeRequestIid" INTEGER NOT NULL,
    "reviewTaskId" TEXT NOT NULL,
    "findingIndex" INTEGER NOT NULL,
    "discussionId" TEXT,
    "category" TEXT,
    "severity" TEXT,
    "path" TEXT,
    "line" INTEGER,
    "excerpt" TEXT,
    "ruleSeqs" JSONB,
    "outcome" TEXT NOT NULL,
    "signal" TEXT NOT NULL,
    "decidedAt" TIMESTAMP(3) NOT NULL,
    "harvestTaskId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FindingOutcome_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ProfileHarvestState_enabled_nextRunAt_idx" ON "ProfileHarvestState"("enabled", "nextRunAt");

-- CreateIndex
CREATE INDEX "FindingOutcome_projectId_decidedAt_idx" ON "FindingOutcome"("projectId", "decidedAt");

-- CreateIndex
CREATE INDEX "FindingOutcome_projectId_category_severity_decidedAt_idx" ON "FindingOutcome"("projectId", "category", "severity", "decidedAt");

-- CreateIndex
CREATE UNIQUE INDEX "FindingOutcome_reviewTaskId_findingIndex_key" ON "FindingOutcome"("reviewTaskId", "findingIndex");
