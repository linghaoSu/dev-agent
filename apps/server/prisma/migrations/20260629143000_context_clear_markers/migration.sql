CREATE TABLE "ContextClearMarker" (
    "id" TEXT NOT NULL,
    "projectId" INTEGER NOT NULL,
    "mergeRequestIid" INTEGER,
    "issueIid" INTEGER,
    "scope" TEXT NOT NULL,
    "actorUsername" TEXT,
    "gitlabNoteId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ContextClearMarker_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "ContextClearMarker_projectId_mergeRequestIid_scope_createdA_idx" ON "ContextClearMarker"("projectId", "mergeRequestIid", "scope", "createdAt");
CREATE INDEX "ContextClearMarker_projectId_issueIid_scope_createdAt_idx" ON "ContextClearMarker"("projectId", "issueIid", "scope", "createdAt");
