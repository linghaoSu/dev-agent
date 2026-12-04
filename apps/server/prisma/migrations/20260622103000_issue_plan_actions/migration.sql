CREATE TABLE "IssuePlanAction" (
    "id" TEXT NOT NULL,
    "artifactId" TEXT,
    "projectId" INTEGER NOT NULL,
    "issueIid" INTEGER NOT NULL,
    "action" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "actorUsername" TEXT,
    "feedback" TEXT,
    "gitlabNoteId" TEXT,
    "resultStatus" TEXT NOT NULL,
    "resultTaskId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "IssuePlanAction_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "IssuePlanAction_projectId_issueIid_createdAt_idx" ON "IssuePlanAction"("projectId", "issueIid", "createdAt");
CREATE INDEX "IssuePlanAction_artifactId_createdAt_idx" ON "IssuePlanAction"("artifactId", "createdAt");
