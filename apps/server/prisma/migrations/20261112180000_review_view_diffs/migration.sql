-- Review view comparison diffs (docs/design/review-view-design.md §19.3):
-- one row per (view, from..to); the viewer's partly seen hunks.
-- AlterTable
ALTER TABLE "ReviewViewViewerState" ADD COLUMN "seenLinesJson" JSONB NOT NULL DEFAULT '{}';

-- CreateTable
CREATE TABLE "ReviewViewDiff" (
    "viewId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "fromSha" TEXT NOT NULL,
    "toSha" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "error" TEXT,
    "diffJson" JSONB,
    "mapJson" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ReviewViewDiff_pkey" PRIMARY KEY ("viewId","key")
);

-- AddForeignKey
ALTER TABLE "ReviewViewDiff" ADD CONSTRAINT "ReviewViewDiff_viewId_fkey" FOREIGN KEY ("viewId") REFERENCES "ReviewView"("id") ON DELETE CASCADE ON UPDATE CASCADE;
