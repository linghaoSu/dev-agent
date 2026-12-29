CREATE TABLE "ProjectToolSettings" (
    "projectId" INTEGER NOT NULL,
    "revision" UUID,
    "settings" JSONB,
    "discovery" JSONB,

    CONSTRAINT "ProjectToolSettings_pkey" PRIMARY KEY ("projectId")
);
