CREATE INDEX "Task_status_completedAt_idx" ON "Task"("status", "completedAt");

CREATE INDEX "MergeRequestLifecycle_status_closedAt_idx" ON "MergeRequestLifecycle"("status", "closedAt");

CREATE INDEX "AgentSession_status_expiresAt_idx" ON "AgentSession"("status", "expiresAt");
