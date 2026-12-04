CREATE TABLE "AxMrSessionNoteReceipt" (
    "projectId" INTEGER NOT NULL,
    "mergeRequestIid" INTEGER NOT NULL,
    "noteId" BIGINT NOT NULL,

    CONSTRAINT "AxMrSessionNoteReceipt_pkey" PRIMARY KEY ("projectId", "mergeRequestIid", "noteId")
);
