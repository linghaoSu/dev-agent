ALTER TABLE "Task" ADD COLUMN "privateReviewQuestion" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "ReviewViewQuestion" ADD COLUMN "taskId" TEXT, ADD COLUMN "stagedAnswer" TEXT, ADD COLUMN "stagedExecution" JSONB;
CREATE UNIQUE INDEX "ReviewViewQuestion_taskId_key" ON "ReviewViewQuestion"("taskId");
ALTER TABLE "ReviewViewQuestion" ADD CONSTRAINT "ReviewViewQuestion_taskId_fkey"
  FOREIGN KEY ("taskId") REFERENCES "Task"("id") ON DELETE SET NULL ON UPDATE CASCADE;
