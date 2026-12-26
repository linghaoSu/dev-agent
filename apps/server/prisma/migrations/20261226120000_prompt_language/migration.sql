ALTER TABLE "SystemSetting" ADD COLUMN "promptLanguage" TEXT;
ALTER TABLE "GroupSetting" ADD COLUMN "promptLanguage" TEXT;
ALTER TABLE "ProjectSetting" ADD COLUMN "promptLanguage" TEXT;
ALTER TABLE "ReviewViewQuestion" ADD COLUMN "promptLanguageSnapshot" TEXT;
