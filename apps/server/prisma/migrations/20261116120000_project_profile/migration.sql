-- Project profile phase 1 (docs/design/project-profile-design.md §3.1): review
-- preference rules, their evidence, and per-scope profile settings.
-- CreateTable
CREATE TABLE "ProfileRule" (
    "id" TEXT NOT NULL,
    "scopeKind" TEXT NOT NULL,
    "scopeRef" TEXT NOT NULL,
    "seq" INTEGER NOT NULL,
    "status" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "why" TEXT,
    "category" TEXT NOT NULL,
    "strength" TEXT NOT NULL DEFAULT 'should',
    "pathGlobs" JSONB NOT NULL,
    "languages" JSONB NOT NULL,
    "triggers" JSONB NOT NULL,
    "examplesJson" JSONB,
    "pinned" BOOLEAN NOT NULL DEFAULT false,
    "origin" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "mergedIntoSeq" INTEGER,
    "confidence" DOUBLE PRECISION,
    "version" INTEGER NOT NULL DEFAULT 1,
    "injectCount" INTEGER NOT NULL DEFAULT 0,
    "lastInjectedAt" TIMESTAMP(3),
    "citeCount" INTEGER NOT NULL DEFAULT 0,
    "lastCitedAt" TIMESTAMP(3),
    "createdByUserId" INTEGER,
    "createdByUsername" TEXT,
    "confirmedByUserId" INTEGER,
    "confirmedByUsername" TEXT,
    "confirmedAt" TIMESTAMP(3),
    "statusNote" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProfileRule_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProfileRuleEvidence" (
    "id" TEXT NOT NULL,
    "ruleId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "sourceKey" TEXT NOT NULL,
    "mergeRequestIid" INTEGER,
    "url" TEXT,
    "quote" TEXT,
    "authorUsername" TEXT,
    "observedAt" TIMESTAMP(3) NOT NULL,
    "harvestTaskId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ProfileRuleEvidence_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProfileSetting" (
    "id" TEXT NOT NULL,
    "scopeKind" TEXT NOT NULL,
    "scopeRef" TEXT NOT NULL,
    "injectTokenBudget" INTEGER NOT NULL DEFAULT 1500,
    "injectMaxRules" INTEGER NOT NULL DEFAULT 20,
    "citeFooter" BOOLEAN NOT NULL DEFAULT true,
    "updatedByUserId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProfileSetting_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ProfileRule_scopeKind_scopeRef_status_idx" ON "ProfileRule"("scopeKind", "scopeRef", "status");

-- CreateIndex
CREATE INDEX "ProfileRule_scopeKind_scopeRef_fingerprint_idx" ON "ProfileRule"("scopeKind", "scopeRef", "fingerprint");

-- CreateIndex
CREATE UNIQUE INDEX "ProfileRule_scopeKind_scopeRef_seq_key" ON "ProfileRule"("scopeKind", "scopeRef", "seq");

-- CreateIndex
CREATE UNIQUE INDEX "ProfileRuleEvidence_ruleId_kind_sourceKey_key" ON "ProfileRuleEvidence"("ruleId", "kind", "sourceKey");

-- CreateIndex
CREATE UNIQUE INDEX "ProfileSetting_scopeKind_scopeRef_key" ON "ProfileSetting"("scopeKind", "scopeRef");

-- AddForeignKey
ALTER TABLE "ProfileRuleEvidence" ADD CONSTRAINT "ProfileRuleEvidence_ruleId_fkey" FOREIGN KEY ("ruleId") REFERENCES "ProfileRule"("id") ON DELETE CASCADE ON UPDATE CASCADE;

