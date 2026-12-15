ALTER TABLE "SystemSetting" ADD COLUMN "reviewVisualVerification" BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE "GroupSetting" ADD COLUMN "reviewVisualVerification" BOOLEAN;
ALTER TABLE "ProjectSetting" ADD COLUMN "reviewVisualVerification" BOOLEAN;
