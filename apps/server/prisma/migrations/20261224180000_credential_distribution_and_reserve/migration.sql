ALTER TABLE "AgentCredential" ADD COLUMN "reserveQuotaPercent" INTEGER;
ALTER TABLE "ProjectSetting" ADD COLUMN "credentialDistribution" JSONB;
ALTER TABLE "GroupSetting" ADD COLUMN "credentialDistribution" JSONB;
