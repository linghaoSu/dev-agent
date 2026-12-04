-- Project profile candidate promotion policy (docs/design/project-profile-design.md
-- §2.2.7). Read by phase 2's harvesting; phase 1 only stores it.
-- AlterTable
ALTER TABLE "ProfileSetting" ADD COLUMN "promotionPolicy" TEXT NOT NULL DEFAULT 'manual';
ALTER TABLE "ProfileSetting" ADD COLUMN "promotionThreshold" INTEGER NOT NULL DEFAULT 3;
ALTER TABLE "ProfileSetting" ADD COLUMN "promotionDelayDays" INTEGER NOT NULL DEFAULT 0;
