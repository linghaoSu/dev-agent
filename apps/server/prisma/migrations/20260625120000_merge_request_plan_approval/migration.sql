ALTER TYPE "TriggerType" ADD VALUE 'MR_FIX_PLAN';
ALTER TYPE "TriggerType" ADD VALUE 'MR_FIX_PLAN_REVISED';
ALTER TYPE "TriggerType" ADD VALUE 'MR_FIX_PLAN_APPROVED_IMPLEMENTATION';

CREATE TABLE "MergeRequestPlanArtifact" (
    "id" TEXT NOT NULL,
    "taskId" TEXT NOT NULL,
    "projectId" INTEGER NOT NULL,
    "mergeRequestIid" INTEGER NOT NULL,
    "headSha" TEXT NOT NULL,
    "generation" INTEGER NOT NULL,
    "sourceBranch" TEXT NOT NULL,
    "targetBranch" TEXT NOT NULL,
    "planHash" TEXT NOT NULL,
    "sourcePath" TEXT NOT NULL,
    "sourceTokenHash" TEXT NOT NULL,
    "publicSourceUrl" TEXT NOT NULL,
    "plannotatorUrl" TEXT NOT NULL,
    "plannotatorJson" JSONB,
    "approvalStatus" TEXT NOT NULL DEFAULT 'PENDING',
    "approvalNoteId" TEXT,
    "approvedByUsername" TEXT,
    "implementationTaskId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "approvedAt" TIMESTAMP(3),
    "supersededAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MergeRequestPlanArtifact_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "MergeRequestPlanAction" (
    "id" TEXT NOT NULL,
    "artifactId" TEXT,
    "projectId" INTEGER NOT NULL,
    "mergeRequestIid" INTEGER NOT NULL,
    "action" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "actorUsername" TEXT,
    "feedback" TEXT,
    "gitlabNoteId" TEXT,
    "resultStatus" TEXT NOT NULL,
    "resultTaskId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MergeRequestPlanAction_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "MergeRequestPlanArtifact_projectId_mergeRequestIid_headSha__idx" ON "MergeRequestPlanArtifact"("projectId", "mergeRequestIid", "headSha", "generation", "approvalStatus", "createdAt");
CREATE INDEX "MergeRequestPlanArtifact_approvalStatus_createdAt_idx" ON "MergeRequestPlanArtifact"("approvalStatus", "createdAt");
CREATE INDEX "MergeRequestPlanArtifact_taskId_idx" ON "MergeRequestPlanArtifact"("taskId");
CREATE INDEX "MergeRequestPlanArtifact_implementationTaskId_idx" ON "MergeRequestPlanArtifact"("implementationTaskId");
CREATE UNIQUE INDEX "MergeRequestPlanArtifact_sourceTokenHash_key" ON "MergeRequestPlanArtifact"("sourceTokenHash");
CREATE INDEX "MergeRequestPlanAction_projectId_mergeRequestIid_createdAt_idx" ON "MergeRequestPlanAction"("projectId", "mergeRequestIid", "createdAt");
CREATE INDEX "MergeRequestPlanAction_artifactId_createdAt_idx" ON "MergeRequestPlanAction"("artifactId", "createdAt");
ALTER TABLE "MergeRequestPlanArtifact" ADD CONSTRAINT "MergeRequestPlanArtifact_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "Task"("id") ON DELETE CASCADE ON UPDATE CASCADE;
