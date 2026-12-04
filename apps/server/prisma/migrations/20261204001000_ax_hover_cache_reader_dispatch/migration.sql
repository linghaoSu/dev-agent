-- Existing leases may already have started a clone. Only an acquisition
-- that supports the dispatch fence records false explicitly.
ALTER TABLE "AxHoverCacheReader"
ADD COLUMN "cloneDispatchClaimed" BOOLEAN NOT NULL DEFAULT true;
