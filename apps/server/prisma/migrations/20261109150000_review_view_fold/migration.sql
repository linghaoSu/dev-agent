-- Review view fold overrides (docs/design/review-view-design.md §15.1.7):
-- per viewer, only the folds the user set by hand.
-- AlterTable
ALTER TABLE "ReviewViewViewerState" ADD COLUMN "foldJson" JSONB NOT NULL DEFAULT '{}';
