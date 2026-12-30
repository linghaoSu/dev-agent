CREATE TABLE "TestEgressRequest" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "taskId" TEXT NOT NULL,
  "execution" TEXT NOT NULL,
  "projectId" INTEGER NOT NULL,
  "requesterId" INTEGER NOT NULL,
  "origin" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "decision" TEXT CHECK ("decision" IN ('task', 'personal', 'project', 'deny')),
  "decidedBy" INTEGER,
  "decidedAt" TIMESTAMP(3),
  CHECK (num_nonnulls("decision", "decidedBy", "decidedAt") IN (0, 3))
);
CREATE UNIQUE INDEX "TestEgressRequest_taskId_execution_origin_key"
  ON "TestEgressRequest" ("taskId", "execution", "origin");
