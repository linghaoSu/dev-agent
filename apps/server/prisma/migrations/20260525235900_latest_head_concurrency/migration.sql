ALTER TYPE "TaskStatus" ADD VALUE 'SUPERSEDED';

ALTER TABLE "MergeRequestLifecycle" ADD COLUMN "activeTaskId" TEXT;
ALTER TABLE "MergeRequestLifecycle" ADD COLUMN "activeHeadSha" TEXT;
ALTER TABLE "MergeRequestLifecycle" ADD COLUMN "pendingTaskId" TEXT;
ALTER TABLE "MergeRequestLifecycle" ADD COLUMN "pendingHeadSha" TEXT;
