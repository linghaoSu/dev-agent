ALTER TABLE "AxCredentialReservation"
  ADD COLUMN "dockerSessionOwnerLeaseUntil" TIMESTAMP(3),
  ADD COLUMN "dockerWorkspaceProjectId" INTEGER,
  ADD COLUMN "dockerWorkspaceMergeRequestIid" INTEGER;
