ALTER TYPE "SubstrateActorRunState" ADD VALUE 'parking';
ALTER TYPE "SubstrateActorRunState" ADD VALUE 'parked';
ALTER TYPE "SubstrateActorRunState" ADD VALUE 'rotating';

-- Only a retired epoch gets a nonempty key. Its immutable actor reference
-- remains available for history without allowing two current owners.
ALTER TABLE "SubstrateActorRun" ADD COLUMN "reviewScope" TEXT,
  ADD COLUMN "historyKey" TEXT NOT NULL DEFAULT '';
CREATE UNIQUE INDEX "SubstrateActorRun_actorUid_historyKey_key" ON "SubstrateActorRun"("actorUid", "historyKey");
CREATE UNIQUE INDEX "SubstrateActorRun_atespace_actorName_historyKey_key" ON "SubstrateActorRun"("atespace", "actorName", "historyKey");
DROP INDEX "SubstrateActorRun_actorUid_key";
DROP INDEX "SubstrateActorRun_atespace_actorName_key";
