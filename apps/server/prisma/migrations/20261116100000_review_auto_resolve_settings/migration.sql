-- Auto-resolve of the bot's review threads that a re-review on a new commit
-- verified fixed, switched like the review view: system → group → project.
-- AlterTable
ALTER TABLE "ProjectSetting" ADD COLUMN "reviewAutoResolveMode" TEXT NOT NULL DEFAULT 'inherit';

-- AlterTable
ALTER TABLE "GroupSetting" ADD COLUMN "reviewAutoResolveMode" TEXT NOT NULL DEFAULT 'inherit';

-- AlterTable
ALTER TABLE "SystemSetting" ADD COLUMN "reviewAutoResolveMode" TEXT NOT NULL DEFAULT 'default_off';
