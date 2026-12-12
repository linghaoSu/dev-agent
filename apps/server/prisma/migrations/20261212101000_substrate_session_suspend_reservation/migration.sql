ALTER TABLE "SubstrateSessionIdle"
  ADD COLUMN "suspendReservation" TEXT,
  ADD COLUMN "suspendCloseAt" TIMESTAMP(3),
  ADD COLUMN "suspendSnapshotUid" TEXT;
