-- review-view-design §20.4: when a view was created to be generated on its first open.
ALTER TABLE "ReviewView" ADD COLUMN "deferredAt" TIMESTAMP(3);
