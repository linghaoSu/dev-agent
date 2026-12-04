ALTER TABLE "AgentLog" ADD COLUMN "sequence" BIGSERIAL NOT NULL;

CREATE INDEX "AgentLog_taskId_sequence_idx" ON "AgentLog"("taskId", "sequence");
