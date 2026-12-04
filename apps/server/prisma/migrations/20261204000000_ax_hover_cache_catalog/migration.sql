CREATE TYPE "AxHoverCacheGenerationPhase" AS ENUM ('READY', 'RETIRING', 'RETIRED');

CREATE TABLE "AxHoverCacheGeneration" (
  "id" TEXT NOT NULL,
  "projectId" INTEGER NOT NULL,
  "fingerprint" TEXT NOT NULL,
  "atespace" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "sourceUid" TEXT NOT NULL,
  "phase" "AxHoverCacheGenerationPhase" NOT NULL DEFAULT 'READY',
  CONSTRAINT "AxHoverCacheGeneration_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "AxHoverCacheGeneration_projectId_id_key" ON "AxHoverCacheGeneration"("projectId", "id");
CREATE UNIQUE INDEX "AxHoverCacheGeneration_projectId_atespace_sourceUid_key"
  ON "AxHoverCacheGeneration"("projectId", "atespace", "sourceUid");
CREATE INDEX "AxHoverCacheGeneration_projectId_fingerprint_idx"
  ON "AxHoverCacheGeneration"("projectId", "fingerprint");
CREATE UNIQUE INDEX "AxHoverCacheGeneration_active_key"
  ON "AxHoverCacheGeneration"("projectId", "fingerprint") WHERE "phase" IN ('READY', 'RETIRING');

CREATE TABLE "AxHoverCacheReader" (
  "id" TEXT NOT NULL,
  "projectId" INTEGER NOT NULL,
  "owner" TEXT NOT NULL,
  "generationId" TEXT NOT NULL,
  CONSTRAINT "AxHoverCacheReader_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "AxHoverCacheReader_projectId_generationId_fkey"
    FOREIGN KEY ("projectId", "generationId") REFERENCES "AxHoverCacheGeneration"("projectId", "id")
    ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "AxHoverCacheReader_projectId_owner_key" ON "AxHoverCacheReader"("projectId", "owner");
CREATE INDEX "AxHoverCacheReader_generationId_idx" ON "AxHoverCacheReader"("generationId");
