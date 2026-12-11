CREATE TABLE "SubstrateDependencyScanReceipt" (
    "runId" TEXT NOT NULL,
    "taskId" TEXT NOT NULL,
    "generation" INTEGER NOT NULL,
    "runOwner" TEXT NOT NULL,
    "targetSha" TEXT NOT NULL,
    "input" JSONB NOT NULL,
    "result" JSONB,

    CONSTRAINT "SubstrateDependencyScanReceipt_pkey" PRIMARY KEY ("runId")
);

CREATE UNIQUE INDEX "SubstrateDependencyScanReceipt_taskId_generation_key"
    ON "SubstrateDependencyScanReceipt"("taskId", "generation");

ALTER TABLE "SubstrateDependencyScanReceipt"
    ADD CONSTRAINT "SubstrateDependencyScanReceipt_taskId_fkey"
    FOREIGN KEY ("taskId") REFERENCES "Task"("id") ON DELETE CASCADE ON UPDATE CASCADE;
