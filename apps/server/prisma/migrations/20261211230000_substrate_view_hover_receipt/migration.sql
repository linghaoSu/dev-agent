CREATE TABLE "SubstrateViewHoverReceipt" (
    "runId" TEXT NOT NULL,
    "taskId" TEXT NOT NULL,
    "viewId" TEXT NOT NULL,
    "runOwner" TEXT NOT NULL,
    "diffDigest" TEXT NOT NULL,
    "input" JSONB NOT NULL,
    "result" JSONB,
    CONSTRAINT "SubstrateViewHoverReceipt_pkey" PRIMARY KEY ("runId")
);
CREATE INDEX "SubstrateViewHoverReceipt_taskId_idx" ON "SubstrateViewHoverReceipt"("taskId");
CREATE INDEX "SubstrateViewHoverReceipt_viewId_idx" ON "SubstrateViewHoverReceipt"("viewId");
ALTER TABLE "SubstrateViewHoverReceipt" ADD CONSTRAINT "SubstrateViewHoverReceipt_taskId_fkey"
    FOREIGN KEY ("taskId") REFERENCES "Task"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SubstrateViewHoverReceipt" ADD CONSTRAINT "SubstrateViewHoverReceipt_viewId_fkey"
    FOREIGN KEY ("viewId") REFERENCES "ReviewView"("id") ON DELETE CASCADE ON UPDATE CASCADE;
