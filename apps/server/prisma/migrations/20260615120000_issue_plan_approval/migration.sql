ALTER TYPE "TriggerType" ADD VALUE 'ISSUE_PLAN_REVISED';
ALTER TYPE "TriggerType" ADD VALUE 'ISSUE_PLAN_APPROVED_IMPLEMENTATION';

CREATE TABLE "IssuePlanArtifact" (
    "id" TEXT NOT NULL,
    "taskId" TEXT NOT NULL,
    "projectId" INTEGER NOT NULL,
    "issueIid" INTEGER NOT NULL,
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
    "draftMergeRequestIid" INTEGER,
    "draftMergeRequestWebUrl" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "approvedAt" TIMESTAMP(3),
    "supersededAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "IssuePlanArtifact_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "IssuePlanArtifact_projectId_issueIid_approvalStatus_created_idx" ON "IssuePlanArtifact"("projectId", "issueIid", "approvalStatus", "createdAt");
CREATE INDEX "IssuePlanArtifact_approvalStatus_createdAt_idx" ON "IssuePlanArtifact"("approvalStatus", "createdAt");
CREATE INDEX "IssuePlanArtifact_taskId_idx" ON "IssuePlanArtifact"("taskId");
CREATE INDEX "IssuePlanArtifact_implementationTaskId_idx" ON "IssuePlanArtifact"("implementationTaskId");
CREATE UNIQUE INDEX "IssuePlanArtifact_sourceTokenHash_key" ON "IssuePlanArtifact"("sourceTokenHash");
ALTER TABLE "IssuePlanArtifact" ADD CONSTRAINT "IssuePlanArtifact_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "Task"("id") ON DELETE CASCADE ON UPDATE CASCADE;
