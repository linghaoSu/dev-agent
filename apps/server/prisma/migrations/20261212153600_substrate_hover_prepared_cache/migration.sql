CREATE TYPE "SubstrateHoverCacheState" AS ENUM ('preparing', 'ready', 'retiring', 'retired');

CREATE TABLE "SubstrateHoverCache" (
  "key" TEXT NOT NULL,
  "atespace" TEXT NOT NULL,
  "tagName" TEXT NOT NULL,
  "sourceRunId" TEXT NOT NULL,
  "sourceActorUid" TEXT NOT NULL,
  "sourceActorName" TEXT NOT NULL,
  "templateUid" TEXT NOT NULL,
  "tagUid" TEXT,
  "tagVersion" TEXT,
  "state" "SubstrateHoverCacheState" NOT NULL DEFAULT 'preparing',
  "expiresAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "SubstrateHoverCache_pkey" PRIMARY KEY ("key")
);

CREATE UNIQUE INDEX "SubstrateHoverCache_atespace_tagName_key" ON "SubstrateHoverCache"("atespace", "tagName");
CREATE INDEX "SubstrateHoverCache_sourceRunId_idx" ON "SubstrateHoverCache"("sourceRunId");
CREATE INDEX "SubstrateHoverCache_state_expiresAt_idx" ON "SubstrateHoverCache"("state", "expiresAt");

ALTER TABLE "SubstrateActorRun" ADD COLUMN "sourceCacheKey" TEXT, ADD COLUMN "sourceTagUid" TEXT, ADD COLUMN "sourceTagName" TEXT;
ALTER TABLE "SubstrateActorRun" ADD CONSTRAINT "SubstrateActorRun_sourceCacheKey_fkey"
  FOREIGN KEY ("sourceCacheKey") REFERENCES "SubstrateHoverCache"("key") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "SubstrateActorRun_sourceCacheKey_idx" ON "SubstrateActorRun"("sourceCacheKey");
