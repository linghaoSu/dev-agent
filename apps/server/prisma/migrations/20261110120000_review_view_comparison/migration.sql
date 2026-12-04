-- Review view version comparison (docs/design/review-view-design.md §15.3,
-- §15.4): the MR_REVIEW_VIEW_COMPARE trigger, one row per comparison of two
-- views (deleted with either view), and the run phase a token event belongs
-- to, so the automatic comparison round is metered apart from the view.
-- AlterEnum
ALTER TYPE "TriggerType" ADD VALUE 'MR_REVIEW_VIEW_COMPARE';

-- AlterTable
ALTER TABLE "TokenUsageEvent" ADD COLUMN "phase" TEXT;

-- CreateTable
CREATE TABLE "ReviewViewComparison" (
    "id" TEXT NOT NULL,
    "projectId" INTEGER NOT NULL,
    "mergeRequestIid" INTEGER NOT NULL,
    "fromViewId" TEXT NOT NULL,
    "toViewId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "statusReason" TEXT,
    "taskId" TEXT,
    "triggeredByUserId" INTEGER,
    "tokens" INTEGER,
    "contentJson" JSONB,
    "validationJson" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "readyAt" TIMESTAMP(3),
    "closedAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ReviewViewComparison_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ReviewViewComparison_projectId_mergeRequestIid_idx" ON "ReviewViewComparison"("projectId", "mergeRequestIid");

-- CreateIndex
CREATE INDEX "ReviewViewComparison_toViewId_idx" ON "ReviewViewComparison"("toViewId");

-- CreateIndex
CREATE UNIQUE INDEX "ReviewViewComparison_fromViewId_toViewId_kind_key" ON "ReviewViewComparison"("fromViewId", "toViewId", "kind");

-- AddForeignKey
ALTER TABLE "ReviewViewComparison" ADD CONSTRAINT "ReviewViewComparison_fromViewId_fkey" FOREIGN KEY ("fromViewId") REFERENCES "ReviewView"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReviewViewComparison" ADD CONSTRAINT "ReviewViewComparison_toViewId_fkey" FOREIGN KEY ("toViewId") REFERENCES "ReviewView"("id") ON DELETE CASCADE ON UPDATE CASCADE;
