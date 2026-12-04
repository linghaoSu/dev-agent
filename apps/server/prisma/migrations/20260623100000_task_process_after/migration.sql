ALTER TABLE "Task" ADD COLUMN "processAfter" TIMESTAMP(3);

CREATE INDEX "Task_status_processAfter_idx" ON "Task"("status", "processAfter");
