CREATE TABLE "SubstrateSessionIdle" (
    "sessionId" TEXT NOT NULL,
    "openedAt" TIMESTAMP(3) NOT NULL,
    "actorUid" TEXT NOT NULL,
    "runOwner" TEXT NOT NULL,
    "runClaimUntil" TIMESTAMP(3) NOT NULL,
    "checkpointJson" JSONB NOT NULL,
    CONSTRAINT "SubstrateSessionIdle_pkey" PRIMARY KEY ("sessionId")
);

ALTER TABLE "SubstrateSessionIdle" ADD CONSTRAINT "SubstrateSessionIdle_sessionId_fkey"
    FOREIGN KEY ("sessionId") REFERENCES "AgentSession"("id") ON DELETE CASCADE ON UPDATE CASCADE;
