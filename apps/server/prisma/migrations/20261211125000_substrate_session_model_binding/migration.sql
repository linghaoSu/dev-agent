CREATE TABLE "SubstrateSessionModel" (
    "sessionId" TEXT NOT NULL,
    "taskId" TEXT NOT NULL,
    "targetSha" TEXT NOT NULL,
    "gitlabUserId" INTEGER NOT NULL,
    "credentialId" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "effort" TEXT,
    "authorizedUntil" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "SubstrateSessionModel_pkey" PRIMARY KEY ("sessionId"),
    CONSTRAINT "SubstrateSessionModel_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "Task"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
