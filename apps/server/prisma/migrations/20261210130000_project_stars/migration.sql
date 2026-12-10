CREATE TABLE "ProjectStar" (
    "gitlabUserId" INTEGER NOT NULL,
    "projectId" INTEGER NOT NULL,
    CONSTRAINT "ProjectStar_pkey" PRIMARY KEY ("gitlabUserId", "projectId")
);
