ALTER TABLE "ReviewViewQuestion" ADD COLUMN "conversationId" TEXT, ADD COLUMN "activitySnapshot" TEXT;

-- Existing conversations stay private. Bind retained replies to their oldest available parent.
WITH RECURSIVE thread AS (
  SELECT q.id, q.id AS root, q."viewId", q."gitlabUserId"
  FROM "ReviewViewQuestion" q
  WHERE NOT EXISTS (
    SELECT 1 FROM "ReviewViewQuestion" p WHERE p.id = q.selection->>'replyToQuestionId'
      AND p."viewId" = q."viewId" AND p."gitlabUserId" = q."gitlabUserId"
  )
  UNION ALL
  SELECT q.id, t.root, t."viewId", t."gitlabUserId"
  FROM thread t JOIN "ReviewViewQuestion" q ON q.selection->>'replyToQuestionId' = t.id
    AND q."viewId" = t."viewId" AND q."gitlabUserId" = t."gitlabUserId"
)
UPDATE "ReviewViewQuestion" q SET "conversationId" = t.root FROM thread t WHERE q.id = t.id;

CREATE TABLE "ReviewViewQuestionShare" (
  "viewId" TEXT NOT NULL,
  "gitlabUserId" INTEGER NOT NULL,
  "conversationId" TEXT NOT NULL,
  CONSTRAINT "ReviewViewQuestionShare_pkey" PRIMARY KEY ("viewId", "gitlabUserId", "conversationId"),
  CONSTRAINT "ReviewViewQuestionShare_viewId_fkey" FOREIGN KEY ("viewId") REFERENCES "ReviewView"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
