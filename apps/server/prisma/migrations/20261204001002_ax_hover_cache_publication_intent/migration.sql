ALTER TABLE "AxHoverCacheGeneration"
  ALTER COLUMN "sourceUid" DROP NOT NULL,
  ADD COLUMN "publicationOwner" TEXT,
  ADD COLUMN "publicationJson" JSONB,
  ADD COLUMN "publicationDispatched" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "abandonmentEvidence" TEXT;

DROP INDEX "AxHoverCacheGeneration_active_key";
CREATE UNIQUE INDEX "AxHoverCacheGeneration_ready_key"
  ON "AxHoverCacheGeneration"("projectId", "fingerprint") WHERE "phase" = 'READY';
CREATE UNIQUE INDEX "AxHoverCacheGeneration_reserved_name_key"
  ON "AxHoverCacheGeneration"("projectId", "atespace", "name") WHERE "publicationOwner" IS NOT NULL;
CREATE UNIQUE INDEX "AxHoverCacheGeneration_projectId_publicationOwner_key"
  ON "AxHoverCacheGeneration"("projectId", "publicationOwner");
CREATE UNIQUE INDEX "AxHoverCacheGeneration_publishing_key"
  ON "AxHoverCacheGeneration"("projectId", "fingerprint") WHERE "phase" = 'PUBLISHING';
