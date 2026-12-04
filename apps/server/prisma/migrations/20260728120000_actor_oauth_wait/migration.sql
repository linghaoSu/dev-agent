ALTER TABLE "Task" ADD COLUMN "awaitingActorOauthSince" TIMESTAMP(3);
ALTER TABLE "Task" ADD COLUMN "awaitingActorOauthUserId" INTEGER;

CREATE INDEX "Task_status_awaitingActorOauthUserId_idx" ON "Task"("status", "awaitingActorOauthUserId");
