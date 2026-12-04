-- Review view 已看 carried across versions (docs/design/review-view-design.md §19.5.1).
-- AlterTable
ALTER TABLE "ReviewViewViewerState" ADD COLUMN "carryJson" JSONB;
