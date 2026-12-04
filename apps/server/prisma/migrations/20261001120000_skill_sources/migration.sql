-- prompt-skill-separation stage 3: registered skill packages and per-scope
-- imports. Package names are globally unique (the primary key) because a
-- skill's full identity is `<package>:<skill>`.
-- CreateTable
CREATE TABLE "SkillSource" (
    "name" TEXT NOT NULL,
    "incarnation" TEXT NOT NULL,
    "generation" INTEGER NOT NULL DEFAULT 0,
    "owner" TEXT NOT NULL,
    "ownerUserId" INTEGER,
    "kind" TEXT NOT NULL,
    "location" TEXT NOT NULL,
    "ref" TEXT,
    "subdir" TEXT,
    "description" TEXT,
    "visibility" TEXT NOT NULL DEFAULT 'public',
    "status" TEXT NOT NULL DEFAULT 'active',
    "currentSha" TEXT,
    "manifestJson" JSONB,
    "lastSyncedAt" TIMESTAMP(3),
    "lastError" TEXT,
    "deletedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SkillSource_pkey" PRIMARY KEY ("name")
);

-- CreateTable
CREATE TABLE "SkillImport" (
    "id" TEXT NOT NULL,
    "sourceName" TEXT NOT NULL,
    "scopeKind" TEXT NOT NULL,
    "scopeRef" TEXT NOT NULL,
    "importedByUserId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SkillImport_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SkillSource_owner_idx" ON "SkillSource"("owner");

-- CreateIndex
CREATE INDEX "SkillSource_status_deletedAt_idx" ON "SkillSource"("status", "deletedAt");

-- CreateIndex
CREATE INDEX "SkillImport_sourceName_idx" ON "SkillImport"("sourceName");

-- CreateIndex
CREATE UNIQUE INDEX "SkillImport_scopeKind_scopeRef_sourceName_key" ON "SkillImport"("scopeKind", "scopeRef", "sourceName");

-- AddForeignKey
ALTER TABLE "SkillImport" ADD CONSTRAINT "SkillImport_sourceName_fkey" FOREIGN KEY ("sourceName") REFERENCES "SkillSource"("name") ON DELETE CASCADE ON UPDATE CASCADE;

