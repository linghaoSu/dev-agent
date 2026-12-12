CREATE TYPE "SubstrateActorRunState" AS ENUM ('planned', 'creating', 'policy', 'starting', 'running', 'cleanup', 'released');

CREATE TABLE "SubstrateActorRun" (
    "runId" TEXT NOT NULL,
    "taskId" TEXT NOT NULL,
    "atespace" TEXT NOT NULL,
    "actorName" TEXT NOT NULL,
    "actorUid" TEXT,
    "templateSpace" TEXT NOT NULL,
    "templateName" TEXT NOT NULL,
    "templateVersion" TEXT NOT NULL,
    "targetSha" TEXT NOT NULL,
    "planHash" TEXT NOT NULL,
    "policyUid" TEXT,
    "state" "SubstrateActorRunState" NOT NULL DEFAULT 'planned',
    "revision" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SubstrateActorRun_pkey" PRIMARY KEY ("runId")
);

CREATE UNIQUE INDEX "SubstrateActorRun_actorUid_key" ON "SubstrateActorRun"("actorUid");
CREATE UNIQUE INDEX "SubstrateActorRun_atespace_actorName_key" ON "SubstrateActorRun"("atespace", "actorName");
CREATE INDEX "SubstrateActorRun_taskId_idx" ON "SubstrateActorRun"("taskId");
