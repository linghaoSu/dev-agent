-- Project profile phase 3 (docs/design/project-profile-design.md §3.3):
-- dependency scan state, published packages, internal dependencies, symbol
-- usage, proto API roots, export change sets and change notices. New tables only.
-- CreateTable
CREATE TABLE "DependencyScanProject" (
    "projectId" INTEGER NOT NULL,
    "pathWithNamespace" TEXT NOT NULL,
    "scopeGroup" TEXT NOT NULL,
    "visibility" TEXT NOT NULL,
    "repositoryAccess" TEXT NOT NULL,
    "forkedFromId" INTEGER,
    "defaultBranch" TEXT,
    "manifestStatus" TEXT NOT NULL,
    "manifestSha" TEXT,
    "manifestScannedAt" TIMESTAMP(3),
    "rawDepsJson" JSONB,
    "resolvedCatalogVersion" TEXT,
    "symbolStatus" TEXT,
    "symbolSha" TEXT,
    "symbolScannedAt" TIMESTAMP(3),
    "lastError" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DependencyScanProject_pkey" PRIMARY KEY ("projectId")
);

-- CreateTable
CREATE TABLE "ProjectPackage" (
    "id" TEXT NOT NULL,
    "projectId" INTEGER NOT NULL,
    "ecosystem" TEXT NOT NULL,
    "packageName" TEXT NOT NULL,
    "manifestPath" TEXT NOT NULL,
    "private" BOOLEAN NOT NULL DEFAULT false,
    "primary" BOOLEAN NOT NULL DEFAULT true,
    "role" TEXT NOT NULL DEFAULT 'source',
    "sourceProjectId" INTEGER,
    "apiSchemaRootId" TEXT,
    "version" TEXT,
    "scannedSha" TEXT NOT NULL,
    "scannedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProjectPackage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProjectDependency" (
    "id" TEXT NOT NULL,
    "consumerProjectId" INTEGER NOT NULL,
    "ecosystem" TEXT NOT NULL,
    "packageName" TEXT NOT NULL,
    "providerProjectId" INTEGER NOT NULL,
    "versionSpec" TEXT NOT NULL,
    "manifestPath" TEXT NOT NULL,
    "depKind" TEXT NOT NULL,
    "scannedSha" TEXT NOT NULL,
    "scannedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProjectDependency_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DependencySymbolUsage" (
    "id" TEXT NOT NULL,
    "consumerProjectId" INTEGER NOT NULL,
    "language" TEXT NOT NULL,
    "packageName" TEXT NOT NULL,
    "entry" TEXT NOT NULL DEFAULT '.',
    "exportName" TEXT NOT NULL,
    "schemaRef" TEXT,
    "precision" TEXT NOT NULL DEFAULT 'symbol',
    "count" INTEGER NOT NULL,
    "samplesJson" JSONB NOT NULL,
    "scannedSha" TEXT NOT NULL,
    "scannedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DependencySymbolUsage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ApiSchemaRoot" (
    "id" TEXT NOT NULL,
    "projectId" INTEGER NOT NULL,
    "rootPath" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "goModule" TEXT,
    "npmPackages" TEXT[],
    "mirrorProjectIds" INTEGER[],
    "scannedSha" TEXT NOT NULL,
    "scannedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ApiSchemaRoot_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ExportChangeSet" (
    "id" TEXT NOT NULL,
    "projectId" INTEGER NOT NULL,
    "mergeRequestIid" INTEGER,
    "baseSha" TEXT NOT NULL,
    "headSha" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "itemsJson" JSONB NOT NULL,
    "impactJson" JSONB NOT NULL,
    "computedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ExportChangeSet_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ChangeNotice" (
    "id" TEXT NOT NULL,
    "providerProjectId" INTEGER NOT NULL,
    "mergeRequestIid" INTEGER NOT NULL,
    "packageName" TEXT NOT NULL,
    "goModule" TEXT,
    "exportChangeSetId" TEXT,
    "taskId" TEXT,
    "version" TEXT,
    "status" TEXT NOT NULL,
    "summary" TEXT NOT NULL,
    "itemsJson" JSONB NOT NULL,
    "impactJson" JSONB NOT NULL,
    "editedByUserId" INTEGER,
    "confirmedByUserId" INTEGER,
    "publishedAt" TIMESTAMP(3),
    "withdrawnAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ChangeNotice_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "DependencyScanProject_scopeGroup_idx" ON "DependencyScanProject"("scopeGroup");

-- CreateIndex
CREATE INDEX "DependencyScanProject_manifestStatus_idx" ON "DependencyScanProject"("manifestStatus");

-- CreateIndex
CREATE INDEX "ProjectPackage_ecosystem_packageName_idx" ON "ProjectPackage"("ecosystem", "packageName");

-- CreateIndex
CREATE UNIQUE INDEX "ProjectPackage_projectId_ecosystem_packageName_key" ON "ProjectPackage"("projectId", "ecosystem", "packageName");

-- CreateIndex
CREATE INDEX "ProjectDependency_providerProjectId_idx" ON "ProjectDependency"("providerProjectId");

-- CreateIndex
CREATE INDEX "ProjectDependency_ecosystem_packageName_idx" ON "ProjectDependency"("ecosystem", "packageName");

-- CreateIndex
CREATE UNIQUE INDEX "ProjectDependency_consumerProjectId_ecosystem_packageName_m_key" ON "ProjectDependency"("consumerProjectId", "ecosystem", "packageName", "manifestPath");

-- CreateIndex
CREATE INDEX "DependencySymbolUsage_packageName_entry_exportName_idx" ON "DependencySymbolUsage"("packageName", "entry", "exportName");

-- CreateIndex
CREATE INDEX "DependencySymbolUsage_schemaRef_idx" ON "DependencySymbolUsage"("schemaRef");

-- CreateIndex
CREATE UNIQUE INDEX "DependencySymbolUsage_consumerProjectId_packageName_entry_e_key" ON "DependencySymbolUsage"("consumerProjectId", "packageName", "entry", "exportName");

-- CreateIndex
CREATE INDEX "ApiSchemaRoot_goModule_idx" ON "ApiSchemaRoot"("goModule");

-- CreateIndex
CREATE UNIQUE INDEX "ApiSchemaRoot_projectId_rootPath_key" ON "ApiSchemaRoot"("projectId", "rootPath");

-- CreateIndex
CREATE INDEX "ExportChangeSet_projectId_mergeRequestIid_idx" ON "ExportChangeSet"("projectId", "mergeRequestIid");

-- CreateIndex
CREATE UNIQUE INDEX "ExportChangeSet_projectId_baseSha_headSha_key" ON "ExportChangeSet"("projectId", "baseSha", "headSha");

-- CreateIndex
CREATE INDEX "ChangeNotice_packageName_status_publishedAt_idx" ON "ChangeNotice"("packageName", "status", "publishedAt");

-- CreateIndex
CREATE INDEX "ChangeNotice_providerProjectId_mergeRequestIid_idx" ON "ChangeNotice"("providerProjectId", "mergeRequestIid");

