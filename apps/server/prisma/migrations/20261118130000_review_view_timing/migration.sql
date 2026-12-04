-- review-view-design §20.2: when a review view is generated, layered like reviewViewMode.
ALTER TABLE "ProjectSetting" ADD COLUMN "reviewViewTiming" TEXT NOT NULL DEFAULT 'inherit';
ALTER TABLE "GroupSetting" ADD COLUMN "reviewViewTiming" TEXT NOT NULL DEFAULT 'inherit';
ALTER TABLE "SystemSetting" ADD COLUMN "reviewViewTiming" TEXT NOT NULL DEFAULT 'on_open';
