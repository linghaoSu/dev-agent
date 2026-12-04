-- Review views (docs/design/review-view-design.md §5.1): one row per reviewed
-- MR head, plus per-user viewing progress. `reviewTaskId` deliberately has no
-- foreign key: task retention and the view's lifecycle are independent.
-- AlterEnum
ALTER TYPE "TriggerType" ADD VALUE 'MR_REVIEW_VIEW';

-- CreateTable
CREATE TABLE "ReviewView" (
    "id" TEXT NOT NULL,
    "projectId" INTEGER NOT NULL,
    "mergeRequestIid" INTEGER NOT NULL,
    "generation" INTEGER NOT NULL,
    "headSha" TEXT NOT NULL,
    "baseSha" TEXT NOT NULL,
    "startSha" TEXT NOT NULL,
    "reviewTaskId" TEXT NOT NULL,
    "viewTaskId" TEXT,
    "status" TEXT NOT NULL,
    "statusReason" TEXT,
    "schemaVersion" INTEGER NOT NULL DEFAULT 1,
    "diffJson" JSONB,
    "viewJson" JSONB,
    "validationJson" JSONB,
    "findingDiscussionsJson" JSONB,
    "stats" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "readyAt" TIMESTAMP(3),
    "supersededAt" TIMESTAMP(3),
    "closedAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ReviewView_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ReviewViewViewerState" (
    "viewId" TEXT NOT NULL,
    "gitlabUserId" INTEGER NOT NULL,
    "viewedHunkIds" JSONB NOT NULL DEFAULT '[]',
    "decidedUnitIds" JSONB NOT NULL DEFAULT '[]',
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ReviewViewViewerState_pkey" PRIMARY KEY ("viewId","gitlabUserId")
);

-- CreateIndex
CREATE INDEX "ReviewView_projectId_mergeRequestIid_status_idx" ON "ReviewView"("projectId", "mergeRequestIid", "status");

-- CreateIndex
CREATE INDEX "ReviewView_status_closedAt_idx" ON "ReviewView"("status", "closedAt");

-- CreateIndex
CREATE UNIQUE INDEX "ReviewView_projectId_mergeRequestIid_generation_headSha_key" ON "ReviewView"("projectId", "mergeRequestIid", "generation", "headSha");

-- AddForeignKey
ALTER TABLE "ReviewViewViewerState" ADD CONSTRAINT "ReviewViewViewerState_viewId_fkey" FOREIGN KEY ("viewId") REFERENCES "ReviewView"("id") ON DELETE CASCADE ON UPDATE CASCADE;
