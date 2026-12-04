-- Review view settings in three layers (docs/design/review-view-design.md
-- §14.8): system → group → project. A project that had switched views on keeps
-- them on; every other project inherits, and the system starts at default_off,
-- so no project changes behaviour.
-- AlterTable
ALTER TABLE "ProjectSetting" ADD COLUMN "reviewViewMode" TEXT NOT NULL DEFAULT 'inherit';
UPDATE "ProjectSetting" SET "reviewViewMode" = 'on' WHERE "reviewViewEnabled" = true;
ALTER TABLE "ProjectSetting" DROP COLUMN "reviewViewEnabled";

-- CreateTable
CREATE TABLE "GroupSetting" (
    "groupPath" TEXT NOT NULL,
    "reviewViewMode" TEXT NOT NULL DEFAULT 'inherit',
    "updatedByUserId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "GroupSetting_pkey" PRIMARY KEY ("groupPath")
);

-- CreateTable
CREATE TABLE "SystemSetting" (
    "id" TEXT NOT NULL,
    "reviewViewMode" TEXT NOT NULL DEFAULT 'default_off',
    "updatedByUserId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SystemSetting_pkey" PRIMARY KEY ("id")
);
