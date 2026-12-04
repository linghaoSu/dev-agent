ALTER TABLE "AxBrowserSessionBinding"
  ADD COLUMN "slotId" TEXT,
  ADD COLUMN "slotEpoch" TEXT,
  ADD COLUMN "dispatchStartedAt" TIMESTAMP(3);

CREATE UNIQUE INDEX "AxBrowserSessionBinding_one_open_slot" ON "AxBrowserSessionBinding" ("slotId")
  WHERE "closedAt" IS NULL AND "slotId" IS NOT NULL;
