-- review-view-design §20.8: when a view was first opened, and what started its latest generation.
ALTER TABLE "ReviewView" ADD COLUMN "firstOpenedAt" TIMESTAMP(3);
ALTER TABLE "ReviewView" ADD COLUMN "firstOpenedByUserId" INTEGER;
ALTER TABLE "ReviewView" ADD COLUMN "generationTrigger" TEXT;
