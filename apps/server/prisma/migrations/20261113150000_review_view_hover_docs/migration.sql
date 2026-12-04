-- Review view component documentation (docs/design/review-view-design.md
-- §18.8.21): the components' llms.txt pages, stored with the hover index apart
-- from the per-file slices, and deleted with it.
-- AlterTable
ALTER TABLE "ReviewViewHoverIndex" ADD COLUMN "docsJson" JSONB;
