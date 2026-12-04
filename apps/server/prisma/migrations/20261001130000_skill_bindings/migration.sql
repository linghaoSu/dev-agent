-- prompt-skill-separation stage 4: per-scope role-slot skill bindings.
-- CreateTable
CREATE TABLE "SkillBinding" (
    "id" TEXT NOT NULL,
    "scopeKind" TEXT NOT NULL,
    "scopeRef" TEXT,
    "roles" JSONB,
    "extraSkills" JSONB,
    "updatedByUserId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SkillBinding_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "SkillBinding_scopeKind_scopeRef_key" ON "SkillBinding"("scopeKind", "scopeRef");

-- Postgres does not dedupe NULLs, so the system row needs its own partial index.
CREATE UNIQUE INDEX "SkillBinding_scopeKind_system_key" ON "SkillBinding"("scopeKind") WHERE "scopeRef" IS NULL;

-- Package provenance on skill snapshots. Nullable: rows written before stage 4
-- came from the removed legacy skill directories.
ALTER TABLE "SkillSnapshot" ADD COLUMN "packageName" TEXT;
ALTER TABLE "SkillSnapshot" ADD COLUMN "packageSha" TEXT;
ALTER TABLE "SkillSnapshot" ADD COLUMN "role" TEXT;
