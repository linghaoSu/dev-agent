ALTER TABLE "SubstrateActorRun"
    ADD COLUMN "sessionBootPublicKey" TEXT,
    ADD COLUMN "sessionBootId" TEXT,
    ADD COLUMN "sessionBootIssuedAt" TIMESTAMP(3);
