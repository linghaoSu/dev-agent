CREATE TABLE "GitLabContextSnapshot" (
    "id" TEXT NOT NULL,
    "taskId" TEXT NOT NULL,
    "selector" TEXT NOT NULL,
    "trigger" "TriggerType" NOT NULL,
    "contextFetchedAt" TIMESTAMP(3) NOT NULL,
    "payloadJson" JSONB NOT NULL,
    "latestIncludedNoteId" TEXT,
    "latestQueriedNoteId" TEXT,
    "maxItems" INTEGER NOT NULL,
    "maxBytes" INTEGER NOT NULL,
    "includedBytes" INTEGER NOT NULL,
    "truncated" BOOLEAN NOT NULL,
    "omittedItemCount" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "GitLabContextSnapshot_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "GitLabContextSnapshot_taskId_contextFetchedAt_idx" ON "GitLabContextSnapshot"("taskId", "contextFetchedAt");

CREATE INDEX "GitLabContextSnapshot_selector_contextFetchedAt_idx" ON "GitLabContextSnapshot"("selector", "contextFetchedAt");

ALTER TABLE "GitLabContextSnapshot" ADD CONSTRAINT "GitLabContextSnapshot_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "Task"("id") ON DELETE CASCADE ON UPDATE CASCADE;
