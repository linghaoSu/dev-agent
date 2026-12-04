-- Per-project switches (docs/design/review-view-design.md §14). The review
-- view becomes opt-in: a project without a row, or with the column false, gets
-- no view after a bot review.
-- CreateTable
CREATE TABLE "ProjectSetting" (
    "projectId" INTEGER NOT NULL,
    "reviewViewEnabled" BOOLEAN NOT NULL DEFAULT false,
    "updatedByUserId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProjectSetting_pkey" PRIMARY KEY ("projectId")
);
