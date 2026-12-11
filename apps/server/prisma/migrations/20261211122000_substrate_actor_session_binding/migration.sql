ALTER TABLE "SubstrateActorRun" ADD COLUMN "sessionId" TEXT;
CREATE UNIQUE INDEX "SubstrateActorRun_sessionId_key" ON "SubstrateActorRun"("sessionId");
