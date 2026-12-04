-- Review view hover types as a queued task (docs/design/review-view-design.md
-- §18.8.5): the MR_REVIEW_VIEW_HOVER trigger. No new table or column: the
-- task binds to its view through its payload.
-- AlterEnum
ALTER TYPE "TriggerType" ADD VALUE 'MR_REVIEW_VIEW_HOVER';
