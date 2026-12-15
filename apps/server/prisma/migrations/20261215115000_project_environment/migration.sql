CREATE TABLE "ProjectEnvironment" (
    "projectId" INTEGER NOT NULL,
    "revision" UUID NOT NULL,
    "ciphertexts" JSONB NOT NULL,

    CONSTRAINT "ProjectEnvironment_pkey" PRIMARY KEY ("projectId")
);
