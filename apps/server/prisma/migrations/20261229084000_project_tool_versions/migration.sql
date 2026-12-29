CREATE TABLE "ProjectToolVersion" (
    "id" TEXT NOT NULL,
    "projectId" INTEGER NOT NULL,
    "backend" TEXT NOT NULL,
    "family" TEXT NOT NULL,
    "environment" TEXT NOT NULL,
    "image" TEXT NOT NULL,
    "baseDigest" TEXT NOT NULL,
    "artifact" TEXT NOT NULL,
    "bytes" BIGINT NOT NULL,
    "inventory" TEXT,
    "retired" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastUsedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ProjectToolVersion_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "ProjectToolVersion_projectId_backend_lastUsedAt_idx"
    ON "ProjectToolVersion"("projectId", "backend", "lastUsedAt");
CREATE INDEX "ProjectToolVersion_family_retired_createdAt_idx"
    ON "ProjectToolVersion"("family", "retired", "createdAt");

CREATE TABLE "ProjectToolLease" (
    "id" TEXT NOT NULL,
    "versionId" TEXT NOT NULL,
    "taskId" TEXT NOT NULL,
    "runOwner" TEXT NOT NULL,
    CONSTRAINT "ProjectToolLease_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ProjectToolLease_versionId_fkey" FOREIGN KEY ("versionId")
        REFERENCES "ProjectToolVersion"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "ProjectToolLease_versionId_idx" ON "ProjectToolLease"("versionId");

CREATE TABLE "ProjectToolResource" (
    "uid" TEXT NOT NULL,
    "backend" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "projectId" INTEGER NOT NULL,
    "versionId" TEXT NOT NULL,
    "taskId" TEXT NOT NULL,
    "runOwner" TEXT NOT NULL,
    CONSTRAINT "ProjectToolResource_pkey" PRIMARY KEY ("backend", "uid")
);
CREATE INDEX "ProjectToolResource_projectId_backend_idx" ON "ProjectToolResource"("projectId", "backend");
