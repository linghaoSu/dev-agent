-- Group-owned skill packages (prompt-skill-separation-plan D14): the owning
-- GitLab group's full_path. Null for global and personal packages.
-- AlterTable
ALTER TABLE "SkillSource" ADD COLUMN "ownerGroupPath" TEXT;
