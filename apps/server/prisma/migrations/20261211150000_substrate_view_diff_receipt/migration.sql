CREATE TABLE "SubstrateViewDiffReceipt" (
    "runId" TEXT NOT NULL,
    "taskId" TEXT NOT NULL,
    "viewId" TEXT NOT NULL,
    "runOwner" TEXT NOT NULL,
    "input" JSONB NOT NULL,
    "outcomeHash" TEXT,
    "fileCount" INTEGER,
    CONSTRAINT "SubstrateViewDiffReceipt_pkey" PRIMARY KEY ("runId")
);
CREATE INDEX "SubstrateViewDiffReceipt_taskId_idx" ON "SubstrateViewDiffReceipt"("taskId");
CREATE INDEX "SubstrateViewDiffReceipt_viewId_idx" ON "SubstrateViewDiffReceipt"("viewId");
ALTER TABLE "SubstrateViewDiffReceipt" ADD CONSTRAINT "SubstrateViewDiffReceipt_taskId_fkey"
    FOREIGN KEY ("taskId") REFERENCES "Task"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SubstrateViewDiffReceipt" ADD CONSTRAINT "SubstrateViewDiffReceipt_viewId_fkey"
    FOREIGN KEY ("viewId") REFERENCES "ReviewView"("id") ON DELETE CASCADE ON UPDATE CASCADE;
