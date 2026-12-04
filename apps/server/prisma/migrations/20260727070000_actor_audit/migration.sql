ALTER TABLE "Task" ADD COLUMN "triggerActorJson" JSONB;
ALTER TABLE "Task" ADD COLUMN "approvalActorJson" JSONB;

ALTER TABLE "IssuePlanArtifact" ADD COLUMN "approvalActorJson" JSONB;

ALTER TABLE "MergeRequestPlanArtifact" ADD COLUMN "approvalActorJson" JSONB;

ALTER TABLE "IssuePlanAction" ADD COLUMN "actorGitLabUserId" INTEGER;

ALTER TABLE "MergeRequestPlanAction" ADD COLUMN "actorGitLabUserId" INTEGER;

CREATE TABLE "AuditEvent" (
    "id" TEXT NOT NULL,
    "actorJson" JSONB,
    "action" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "result" TEXT NOT NULL,
    "taskId" TEXT,
    "projectId" INTEGER NOT NULL,
    "mergeRequestIid" INTEGER,
    "issueIid" INTEGER,
    "artifactId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AuditEvent_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "AuditEvent_taskId_createdAt_idx" ON "AuditEvent"("taskId", "createdAt");
CREATE INDEX "AuditEvent_projectId_createdAt_idx" ON "AuditEvent"("projectId", "createdAt");
CREATE INDEX "AuditEvent_action_createdAt_idx" ON "AuditEvent"("action", "createdAt");
CREATE INDEX "AuditEvent_createdAt_idx" ON "AuditEvent"("createdAt");
