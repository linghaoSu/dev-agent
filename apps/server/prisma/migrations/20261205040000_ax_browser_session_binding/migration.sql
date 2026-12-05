CREATE TABLE "AxBrowserSessionBinding" (
    "taskId" TEXT NOT NULL,
    "generation" INTEGER NOT NULL,
    "runOwner" TEXT NOT NULL,
    "executionHash" TEXT NOT NULL,
    "requestId" TEXT NOT NULL,
    "gridSessionId" TEXT,
    "displayId" TEXT,
    "closedAt" TIMESTAMP(3),
    CONSTRAINT "AxBrowserSessionBinding_pkey" PRIMARY KEY ("taskId", "generation", "requestId")
);

CREATE UNIQUE INDEX "AxBrowserSessionBinding_gridSessionId_key"
    ON "AxBrowserSessionBinding"("gridSessionId");
CREATE UNIQUE INDEX "AxBrowserSessionBinding_displayId_key"
    ON "AxBrowserSessionBinding"("displayId");

-- A requested or live browser fences new dispatch until confirmed cleanup.
CREATE UNIQUE INDEX "AxBrowserSessionBinding_one_open_request"
    ON "AxBrowserSessionBinding"("taskId", "generation") WHERE "closedAt" IS NULL;
