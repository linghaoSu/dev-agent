CREATE TABLE "ReviewViewHoverHandoff" (
    "viewId" TEXT NOT NULL,
    "viewTaskId" TEXT NOT NULL,
    "diffJson" JSONB NOT NULL,
    "byteSize" INTEGER NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ReviewViewHoverHandoff_byteSize_check" CHECK ("byteSize" BETWEEN 1 AND 4194304),
    CONSTRAINT "ReviewViewHoverHandoff_pkey" PRIMARY KEY ("viewId", "viewTaskId"),
    CONSTRAINT "ReviewViewHoverHandoff_viewId_fkey" FOREIGN KEY ("viewId")
        REFERENCES "ReviewView"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "ReviewViewHoverHandoff_expiresAt_idx" ON "ReviewViewHoverHandoff" ("expiresAt");
