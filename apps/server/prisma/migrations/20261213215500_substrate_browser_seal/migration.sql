ALTER TABLE "SubstrateActorRun" ADD COLUMN "browserSeal" JSONB, ADD COLUMN "browserSealUntil" TIMESTAMP(3);

CREATE INDEX "SubstrateActorRun_browserSealUntil_idx"
  ON "SubstrateActorRun" ("browserSealUntil") WHERE "browserSealUntil" IS NOT NULL;
