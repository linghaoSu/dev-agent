ALTER TABLE "SubstrateReviewReceipt"
  ADD COLUMN "testRequestNonces" UUID[] NOT NULL DEFAULT ARRAY[]::UUID[];
