ALTER TABLE "Task" ADD COLUMN "substrateReviewRunId" TEXT;

CREATE TABLE "SubstrateReviewReceipt" (
    "runId" TEXT NOT NULL,
    "taskId" TEXT NOT NULL,
    "targetSha" TEXT NOT NULL,
    "input" JSONB NOT NULL,
    "result" JSONB,
    CONSTRAINT "SubstrateReviewReceipt_pkey" PRIMARY KEY ("runId")
);

CREATE INDEX "SubstrateReviewReceipt_taskId_idx" ON "SubstrateReviewReceipt"("taskId");
ALTER TABLE "SubstrateReviewReceipt" ADD CONSTRAINT "SubstrateReviewReceipt_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "Task"("id") ON DELETE CASCADE ON UPDATE CASCADE;
