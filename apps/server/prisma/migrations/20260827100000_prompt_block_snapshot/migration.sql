CREATE TABLE "PromptBlockSnapshot" (
    "id" TEXT NOT NULL,
    "taskId" TEXT NOT NULL,
    "ordinal" INTEGER NOT NULL,
    "blockId" TEXT NOT NULL,
    "contentHash" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PromptBlockSnapshot_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "PromptBlockSnapshot_createdAt_idx" ON "PromptBlockSnapshot"("createdAt");

CREATE UNIQUE INDEX "PromptBlockSnapshot_taskId_ordinal_key" ON "PromptBlockSnapshot"("taskId", "ordinal");

ALTER TABLE "PromptBlockSnapshot" ADD CONSTRAINT "PromptBlockSnapshot_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "Task"("id") ON DELETE CASCADE ON UPDATE CASCADE;
