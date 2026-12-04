ALTER TABLE "AxCredentialReservation"
  ADD COLUMN "backend" TEXT NOT NULL DEFAULT 'ax',
  ADD CONSTRAINT "AxCredentialReservation_backend_check" CHECK ("backend" IN ('ax', 'docker'));
