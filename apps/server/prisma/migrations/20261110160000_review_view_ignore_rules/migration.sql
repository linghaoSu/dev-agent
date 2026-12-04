-- Ignore rules (docs/design/review-view-design.md §18.2): a glob or file type
-- whose files the review view treats as generated, kept at each settings
-- layer. Nullable and not backfilled: a row without rules has none.
-- AlterTable
ALTER TABLE "ProjectSetting" ADD COLUMN "reviewViewIgnoreRules" JSONB;

-- AlterTable
ALTER TABLE "GroupSetting" ADD COLUMN "reviewViewIgnoreRules" JSONB;

-- AlterTable
ALTER TABLE "SystemSetting" ADD COLUMN "reviewViewIgnoreRules" JSONB;
