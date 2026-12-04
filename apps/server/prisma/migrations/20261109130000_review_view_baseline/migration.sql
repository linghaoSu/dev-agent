-- Review view incremental recompute (docs/design/review-view-design.md §16):
-- the READY view a view was recomputed from. No foreign key, like reviewTaskId.
-- AlterTable
ALTER TABLE "ReviewView" ADD COLUMN "baselineViewId" TEXT;
