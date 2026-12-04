CREATE TABLE "ReviewViewQuestion" (
    "id" TEXT NOT NULL,
    "requestId" TEXT NOT NULL,
    "viewId" TEXT NOT NULL,
    "gitlabUserId" INTEGER NOT NULL,
    "viewTaskId" TEXT NOT NULL,
    "generation" INTEGER NOT NULL,
    "baseSha" TEXT NOT NULL,
    "startSha" TEXT NOT NULL,
    "headSha" TEXT NOT NULL,
    "selection" JSONB NOT NULL,
    "question" TEXT NOT NULL,
    "answer" TEXT,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "runOwner" TEXT,
    "claimUntil" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ReviewViewQuestion_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ReviewViewQuestion_viewId_fkey" FOREIGN KEY ("viewId") REFERENCES "ReviewView"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "ReviewViewQuestion_status_check" CHECK (
        ("status" = 'PENDING' AND "answer" IS NULL AND "runOwner" IS NULL AND "claimUntil" IS NULL) OR
        ("status" = 'RUNNING' AND "answer" IS NULL AND "runOwner" IS NOT NULL AND "claimUntil" IS NOT NULL) OR
        ("status" = 'COMPLETED' AND "answer" IS NOT NULL AND "runOwner" IS NULL AND "claimUntil" IS NULL) OR
        ("status" IN ('CANCELLED', 'FAILED') AND "answer" IS NULL AND "runOwner" IS NULL AND "claimUntil" IS NULL)
    )
);
CREATE INDEX "ReviewViewQuestion_viewId_gitlabUserId_createdAt_idx" ON "ReviewViewQuestion"("viewId", "gitlabUserId", "createdAt");
CREATE UNIQUE INDEX "ReviewViewQuestion_viewId_gitlabUserId_requestId_key" ON "ReviewViewQuestion"("viewId", "gitlabUserId", "requestId");
CREATE INDEX "ReviewViewQuestion_expiresAt_idx" ON "ReviewViewQuestion"("expiresAt");
