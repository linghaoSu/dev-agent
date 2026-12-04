CREATE TABLE "AxSessionRuntime" (
    "sessionId" TEXT NOT NULL,
    "gitlabUserId" INTEGER NOT NULL,
    "runOwner" TEXT NOT NULL,
    "runClaimUntil" TIMESTAMP(3) NOT NULL,
    "checkpointJson" JSONB NOT NULL,

    CONSTRAINT "AxSessionRuntime_pkey" PRIMARY KEY ("sessionId")
);

ALTER TABLE "AxSessionRuntime" ADD CONSTRAINT "AxSessionRuntime_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "AgentSession"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
