CREATE INDEX "Task_projectId_mergeRequestIid_generation_status_createdAt_idx" ON "Task"("projectId", "mergeRequestIid", "generation", "status", "createdAt");

CREATE INDEX "Task_projectId_mergeRequestIid_headSha_status_generation_idx" ON "Task"("projectId", "mergeRequestIid", "headSha", "status", "generation");
