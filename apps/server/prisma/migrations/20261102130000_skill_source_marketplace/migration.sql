-- Marketplace sources (prompt-skill-separation-plan D18): one registration of
-- a repository with `.claude-plugin/marketplace.json` yields one package per
-- plugin. Both null for packages registered on their own.
-- AlterTable
ALTER TABLE "SkillSource" ADD COLUMN "marketplaceName" TEXT;
ALTER TABLE "SkillSource" ADD COLUMN "pluginName" TEXT;
