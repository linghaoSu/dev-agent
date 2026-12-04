-- Review view v4 (docs/design/review-view-design.md §13.2): progress of a
-- batched view while it is generating, { phase, groupsDone, groupsTotal }.
-- AlterTable
ALTER TABLE "ReviewView" ADD COLUMN "progressJson" JSONB;
