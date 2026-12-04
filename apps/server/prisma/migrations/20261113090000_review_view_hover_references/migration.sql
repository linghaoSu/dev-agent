-- Review view references (docs/design/review-view-design.md §18.8.18): the
-- extractors' references pass, stored with the hover index apart from the
-- per-file slices, and deleted with it.
-- AlterTable
ALTER TABLE "ReviewViewHoverIndex" ADD COLUMN "referencesJson" JSONB;
