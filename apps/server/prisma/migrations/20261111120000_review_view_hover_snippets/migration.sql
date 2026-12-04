-- Review view peek definition (docs/design/review-view-design.md §18.8.14):
-- dependency declaration snippets stored with the hover index, apart from the
-- per-file slices, and deleted with it.
-- AlterTable
ALTER TABLE "ReviewViewHoverIndex" ADD COLUMN "snippetsJson" JSONB;
