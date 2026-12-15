ALTER TABLE "SystemSetting" ADD COLUMN "reviewVisualVerification" BOOLEAN NOT NULL DEFAULT FALSE, ADD COLUMN "reviewVisualRules" JSONB;
ALTER TABLE "GroupSetting" ADD COLUMN "reviewVisualVerification" BOOLEAN, ADD COLUMN "reviewVisualRules" JSONB;
ALTER TABLE "ProjectSetting" ADD COLUMN "reviewVisualVerification" BOOLEAN, ADD COLUMN "reviewVisualRules" JSONB;
