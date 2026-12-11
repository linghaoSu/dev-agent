ALTER TABLE "SubstrateReviewReceipt"
  ADD COLUMN "gitCandidate" JSONB,
  ADD COLUMN "gitCandidateBundle" BYTEA;
