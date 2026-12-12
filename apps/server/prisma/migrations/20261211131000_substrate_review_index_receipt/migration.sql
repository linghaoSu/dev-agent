CREATE TABLE "SubstrateReviewIndexReceipt" (
    "runId" TEXT NOT NULL PRIMARY KEY,
    "taskId" TEXT NOT NULL,
    "generation" INTEGER NOT NULL,
    "runOwner" TEXT NOT NULL,
    "headSha" TEXT NOT NULL,
    "input" JSONB NOT NULL,
    "result" JSONB,
    CONSTRAINT "SubstrateReviewIndexReceipt_taskId_fkey"
      FOREIGN KEY ("taskId") REFERENCES "Task"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "SubstrateReviewIndexReceipt_taskId_idx" ON "SubstrateReviewIndexReceipt"("taskId");
