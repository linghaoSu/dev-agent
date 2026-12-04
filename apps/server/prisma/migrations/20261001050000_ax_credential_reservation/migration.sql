CREATE TABLE "AxCredentialReservation" (
    "key" TEXT NOT NULL,
    "token" TEXT NOT NULL,
    "taskId" TEXT NOT NULL,
    "attemptId" TEXT NOT NULL,
    "executionJson" JSONB,
    "syncOperationToken" TEXT,
    "syncComplete" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AxCredentialReservation_pkey" PRIMARY KEY ("key")
);
CREATE INDEX "AxCredentialReservation_taskId_idx" ON "AxCredentialReservation"("taskId");
