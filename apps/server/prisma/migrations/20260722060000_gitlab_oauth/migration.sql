CREATE TABLE "GitLabUserCredential" (
    "gitlabUserId" INTEGER NOT NULL,
    "username" TEXT NOT NULL,
    "name" TEXT,
    "email" TEXT,
    "avatarUrl" TEXT,
    "profileUrl" TEXT,
    "encryptedAccessToken" TEXT NOT NULL,
    "encryptedRefreshToken" TEXT NOT NULL,
    "accessTokenExpiresAt" TIMESTAMP(3) NOT NULL,
    "scopes" TEXT[],
    "selectorHash" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "GitLabUserCredential_pkey" PRIMARY KEY ("gitlabUserId")
);

CREATE UNIQUE INDEX "GitLabUserCredential_selectorHash_key" ON "GitLabUserCredential"("selectorHash");

ALTER TABLE "AgentSession" ALTER COLUMN "attachTokenHash" DROP NOT NULL;
ALTER TABLE "AgentSession" ADD COLUMN "attachTokenUserId" INTEGER;
ALTER TABLE "AgentSession" ADD COLUMN "attachTokenExpiresAt" TIMESTAMP(3);
ALTER TABLE "AgentSession" ADD COLUMN "gitlabUserId" INTEGER;
ALTER TABLE "AgentSession" ADD COLUMN "gitlabUsername" TEXT;

ALTER TABLE "IssuePlanAction" ADD COLUMN "actorAvatarUrl" TEXT;
ALTER TABLE "IssuePlanAction" ADD COLUMN "actorProfileUrl" TEXT;
ALTER TABLE "MergeRequestPlanAction" ADD COLUMN "actorAvatarUrl" TEXT;
ALTER TABLE "MergeRequestPlanAction" ADD COLUMN "actorProfileUrl" TEXT;
