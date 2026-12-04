-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "TaskStatus" AS ENUM ('PENDING', 'RUNNING', 'COMPLETED', 'FAILED', 'CANCELLED', 'BLOCKED_AUTH');

-- CreateEnum
CREATE TYPE "TriggerType" AS ENUM ('MR_ASSIGNED_REVIEW', 'MR_UPDATED_REVIEW', 'ISSUE_ASSIGNED_PLAN', 'SLASH_REVIEW', 'SLASH_FIX', 'SLASH_BATCH', 'SESSION_OPEN', 'SESSION_CLOSE', 'SESSION_ASK', 'SKILL_COMMAND');

-- CreateEnum
CREATE TYPE "AgentName" AS ENUM ('codex', 'claude', 'opencode');

-- CreateTable
CREATE TABLE "Task" (
    "id" TEXT NOT NULL,
    "trigger" "TriggerType" NOT NULL,
    "status" "TaskStatus" NOT NULL DEFAULT 'PENDING',
    "projectId" INTEGER NOT NULL,
    "projectPath" TEXT NOT NULL,
    "projectWebUrl" TEXT,
    "projectDefaultBranch" TEXT,
    "mergeRequestIid" INTEGER,
    "mergeRequestTitle" TEXT,
    "mergeRequestWebUrl" TEXT,
    "issueIid" INTEGER,
    "issueTitle" TEXT,
    "issueDescription" TEXT,
    "issueState" TEXT,
    "issueWebUrl" TEXT,
    "sourceBranch" TEXT,
    "targetBranch" TEXT,
    "agent" "AgentName" NOT NULL DEFAULT 'codex',
    "headSha" TEXT,
    "lastReviewedSha" TEXT,
    "rerunReason" TEXT,
    "containerId" TEXT,
    "workspacePath" TEXT,
    "commandJson" JSONB,
    "dedupeKey" TEXT NOT NULL,
    "payloadJson" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "errorMessage" TEXT,

    CONSTRAINT "Task_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MergeRequestLifecycle" (
    "key" TEXT NOT NULL,
    "projectId" INTEGER NOT NULL,
    "mergeRequestIid" INTEGER NOT NULL,
    "containerId" TEXT NOT NULL,
    "workspacePath" TEXT NOT NULL,
    "headSha" TEXT,
    "lastReviewedSha" TEXT,
    "status" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MergeRequestLifecycle_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "AgentLog" (
    "id" TEXT NOT NULL,
    "taskId" TEXT NOT NULL,
    "stream" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "timestamp" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AgentLog_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AgentSession" (
    "id" TEXT NOT NULL,
    "taskId" TEXT NOT NULL,
    "agent" "AgentName" NOT NULL,
    "status" TEXT NOT NULL,
    "containerId" TEXT,
    "workspacePath" TEXT,
    "attachTokenHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AgentSession_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SkillSnapshot" (
    "id" TEXT NOT NULL,
    "taskId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "contentHash" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SkillSnapshot_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Task_status_createdAt_idx" ON "Task"("status", "createdAt");

-- CreateIndex
CREATE INDEX "Task_dedupeKey_status_idx" ON "Task"("dedupeKey", "status");

-- CreateIndex
CREATE INDEX "MergeRequestLifecycle_status_updatedAt_idx" ON "MergeRequestLifecycle"("status", "updatedAt");

-- CreateIndex
CREATE UNIQUE INDEX "MergeRequestLifecycle_projectId_mergeRequestIid_key" ON "MergeRequestLifecycle"("projectId", "mergeRequestIid");

-- CreateIndex
CREATE INDEX "AgentLog_taskId_timestamp_idx" ON "AgentLog"("taskId", "timestamp");

-- CreateIndex
CREATE UNIQUE INDEX "AgentSession_taskId_key" ON "AgentSession"("taskId");

-- CreateIndex
CREATE INDEX "SkillSnapshot_taskId_idx" ON "SkillSnapshot"("taskId");

-- AddForeignKey
ALTER TABLE "AgentLog" ADD CONSTRAINT "AgentLog_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "Task"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AgentSession" ADD CONSTRAINT "AgentSession_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "Task"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SkillSnapshot" ADD CONSTRAINT "SkillSnapshot_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "Task"("id") ON DELETE CASCADE ON UPDATE CASCADE;
