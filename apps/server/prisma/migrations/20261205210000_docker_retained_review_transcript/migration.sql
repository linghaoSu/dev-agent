CREATE TABLE "DockerRetainedReviewTranscript" (
    "taskId" TEXT NOT NULL,
    "generation" INTEGER NOT NULL,
    "headSha" TEXT NOT NULL,
    "receiptDigest" TEXT NOT NULL,
    "stdout" BYTEA NOT NULL,
    "stderr" BYTEA NOT NULL,

    CONSTRAINT "DockerRetainedReviewTranscript_pkey" PRIMARY KEY ("taskId")
);

ALTER TABLE "DockerRetainedReviewTranscript" ADD CONSTRAINT "DockerRetainedReviewTranscript_taskId_fkey"
    FOREIGN KEY ("taskId") REFERENCES "Task"("id") ON DELETE CASCADE ON UPDATE CASCADE;
