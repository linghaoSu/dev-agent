-- Task queue grouping (docs/design/task-list-grouping.md): the console pages
-- the queue by MR / issue. The key format must match `taskGroupKey` in
-- packages/shared/src/task-groups.ts exactly; the MR wins over the issue.
-- AlterTable
ALTER TABLE "Task" ADD COLUMN "groupKey" TEXT;

UPDATE "Task" SET "groupKey" = CASE
  WHEN "mergeRequestIid" IS NOT NULL THEN 'mr:' || "projectId" || ':' || "mergeRequestIid"
  WHEN "issueIid" IS NOT NULL THEN 'issue:' || "projectId" || ':' || "issueIid"
  ELSE 'task:' || "id"
END
WHERE "groupKey" IS NULL;

-- CreateIndex
CREATE INDEX "Task_groupKey_createdAt_idx" ON "Task"("groupKey", "createdAt");
