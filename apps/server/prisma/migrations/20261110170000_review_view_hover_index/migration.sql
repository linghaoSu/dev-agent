-- Review view hover types and new diagnostics (docs/design/review-view-design.md
-- §18.8.3): one index row per view, stored apart from viewJson and deleted
-- with the view, plus one row per diff file so the page can fetch a file's
-- slice without loading the whole index.
-- CreateTable
CREATE TABLE "ReviewViewHoverIndex" (
    "viewId" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "summaryJson" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ReviewViewHoverIndex_pkey" PRIMARY KEY ("viewId")
);

-- CreateTable
CREATE TABLE "ReviewViewHoverFile" (
    "viewId" TEXT NOT NULL,
    "fileId" TEXT NOT NULL,
    "dataJson" JSONB NOT NULL,

    CONSTRAINT "ReviewViewHoverFile_pkey" PRIMARY KEY ("viewId","fileId")
);

-- AddForeignKey
ALTER TABLE "ReviewViewHoverIndex" ADD CONSTRAINT "ReviewViewHoverIndex_viewId_fkey" FOREIGN KEY ("viewId") REFERENCES "ReviewView"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReviewViewHoverFile" ADD CONSTRAINT "ReviewViewHoverFile_viewId_fkey" FOREIGN KEY ("viewId") REFERENCES "ReviewViewHoverIndex"("viewId") ON DELETE CASCADE ON UPDATE CASCADE;
