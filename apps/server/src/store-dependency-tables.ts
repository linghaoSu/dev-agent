/**
 * Project profile phase 3 (design §3.3): the store contract for the dependency
 * scan tables, and the in-memory implementation `InMemoryStore` delegates to.
 * `PrismaTaskStore` implements the same methods against the tables.
 */
import { randomUUID } from "node:crypto";
import type {
  ApiSchemaRootRecord,
  DependencyScanProjectRecord,
  ChangeNoticeRecord,
  DependencySymbolUsageRecord,
  ExportChangeSetRecord,
  ProjectDependencyRecord,
  ProjectPackageRecord,
} from "@ci-agent/shared";

export type DependencyScanProjectInput = Omit<DependencyScanProjectRecord, "updatedAt">;
export type DependencyScanProjectPatch = Partial<Omit<DependencyScanProjectRecord, "projectId" | "updatedAt">>;
export type ProjectPackageInput = Omit<ProjectPackageRecord, "id" | "apiSchemaRootId"> & {
  /** Root path of the API root (in the same replace call) this package belongs to. */
  apiRootPath?: string | null;
};
export type ProjectDependencyInput = Omit<ProjectDependencyRecord, "id">;
export type ApiSchemaRootInput = Omit<ApiSchemaRootRecord, "id">;

export interface ProjectManifestReplacement {
  scan: DependencyScanProjectInput;
  packages: readonly ProjectPackageInput[];
  dependencies: readonly ProjectDependencyInput[];
  apiRoots: readonly ApiSchemaRootInput[];
  /**
   * The row's `manifestScannedAt` when the scan read it (null: no row yet).
   * Set, the replacement is dropped when another scan wrote the project
   * meanwhile, so a slow sweep never overwrites a newer manual scan.
   */
  expectedScannedAt?: string | null;
}

export interface ProjectPackageFlags {
  projectId: number;
  ecosystem: ProjectPackageRecord["ecosystem"];
  packageName: string;
  primary: boolean;
  role: ProjectPackageRecord["role"];
  sourceProjectId: number | null;
}

export interface DependencySymbolTaskClaim { taskId: string; runOwner: string; }
export interface DependencySymbolUsageGuard {
  expectedManifestSha: string | null;
  claim?: DependencySymbolTaskClaim;
}

export interface DependencyStore {
  getDependencyScanProject(projectId: number): Promise<DependencyScanProjectRecord | undefined>;
  /** All scanned projects, or only `projectIds`; ordered by projectId. */
  listDependencyScanProjects(filter?: { projectIds?: readonly number[] }): Promise<DependencyScanProjectRecord[]>;
  /** Creates or updates the scan row only (e.g. `no_access`, symbol status). */
  upsertDependencyScanProject(input: DependencyScanProjectInput): Promise<DependencyScanProjectRecord>;
  /**
   * With `expectedScannedAt`, written only while the row's `manifestScannedAt`
   * is still that value: a scan never overwrites what a newer one recorded.
   */
  updateDependencyScanProject(
    projectId: number,
    patch: DependencyScanProjectPatch,
    guard?: { expectedScannedAt: string | null },
  ): Promise<DependencyScanProjectRecord | undefined>;
  /**
   * One transaction: the scan row, and every ProjectPackage / ProjectDependency /
   * ApiSchemaRoot of the project replaced by the given ones (§2.5.2 step 4).
   */
  replaceProjectManifest(projectId: number, replacement: ProjectManifestReplacement): Promise<boolean>;
  /**
   * Re-resolution from raw deps (§2.5.2): only the consumer's dependency rows
   * and catalog version change — and only while its stored manifest is still
   * `expectedManifestSha` (a concurrent rescan wins). False when skipped.
   */
  replaceProjectDependencies(
    consumerProjectId: number,
    dependencies: readonly ProjectDependencyInput[],
    resolvedCatalogVersion: string,
    expectedManifestSha: string | null,
  ): Promise<boolean>;
  /** Same-name / mirror decisions made once the whole catalog is known. */
  updateProjectPackageFlags(flags: readonly ProjectPackageFlags[]): Promise<number>;
  listProjectPackages(filter?: { projectId?: number }): Promise<ProjectPackageRecord[]>;
  listProjectDependencies(filter: { consumerProjectId?: number; providerProjectId?: number }): Promise<ProjectDependencyRecord[]>;
  listApiSchemaRoots(filter?: { projectId?: number }): Promise<ApiSchemaRootRecord[]>;
  /** Replace the consumer's usage and scan state together while the expected manifest revision still matches. */
  replaceDependencySymbolUsage(
    consumerProjectId: number,
    rows: readonly DependencySymbolUsageRecord[],
    scan: { symbolStatus: "ok"; symbolSha: string; symbolScannedAt: string },
    guard?: DependencySymbolUsageGuard,
  ): Promise<boolean>;
  listDependencySymbolUsage(filter: { consumerProjectId?: number; packageName?: string }): Promise<DependencySymbolUsageRecord[]>;
  /** §2.5.4: one result per (project, base, head); a later call for the same pair replaces it. */
  saveExportChangeSet(input: Omit<ExportChangeSetRecord, "id" | "computedAt">): Promise<ExportChangeSetRecord>;
  getExportChangeSet(filter: { id: string } | { projectId: number; baseSha: string; headSha: string }): Promise<ExportChangeSetRecord | undefined>;
  /** Newest first. */
  listExportChangeSets(filter: { projectId: number; mergeRequestIid?: number }): Promise<ExportChangeSetRecord[]>;
  /** §2.5.8: a regenerated draft of the same MR replaces the earlier draft (published ones stay). */
  saveChangeNoticeDraft(input: ChangeNoticeDraftInput): Promise<ChangeNoticeRecord>;
  getChangeNotice(id: string): Promise<ChangeNoticeRecord | undefined>;
  /** Only while the notice is still in `expectedStatus` (an edit raced with a publish loses). */
  updateChangeNotice(id: string, expectedStatus: ChangeNoticeRecord["status"], patch: ChangeNoticePatch, expectedUpdatedAt?: string): Promise<ChangeNoticeRecord | undefined>;
  /** Newest first (`publishedAt`, else `createdAt`). */
  listChangeNotices(filter: { providerProjectIds?: readonly number[]; mergeRequestIid?: number; statuses?: readonly ChangeNoticeRecord["status"][]; createdSince?: string }): Promise<ChangeNoticeRecord[]>;
  /**
   * §2.7.3, one transaction: scan rows, packages and API roots of projects
   * outside `projectIds`; dependency edges whose consumer is outside
   * `consumerProjectIds` or whose provider is outside `projectIds`; symbol
   * usage of consumers outside `consumerProjectIds`. Change sets and notices
   * stay. Returns the number of scan rows deleted.
   */
  pruneDependencyScope(keep: { projectIds: readonly number[]; consumerProjectIds: readonly number[] }): Promise<number>;
}

export type ChangeNoticeDraftInput = Pick<
  ChangeNoticeRecord,
  "providerProjectId" | "mergeRequestIid" | "packageName" | "goModule" | "exportChangeSetId" | "taskId" | "version" | "summary" | "items" | "impact"
>;
export type ChangeNoticePatch = Partial<Pick<
  ChangeNoticeRecord,
  "summary" | "items" | "version" | "status" | "editedByUserId" | "confirmedByUserId" | "publishedAt" | "withdrawnAt"
>>;

const byPackage = (a: ProjectPackageRecord, b: ProjectPackageRecord) =>
  a.projectId - b.projectId || a.ecosystem.localeCompare(b.ecosystem) || a.packageName.localeCompare(b.packageName);
const byDependency = (a: ProjectDependencyRecord, b: ProjectDependencyRecord) =>
  a.consumerProjectId - b.consumerProjectId ||
  a.ecosystem.localeCompare(b.ecosystem) ||
  a.packageName.localeCompare(b.packageName) ||
  a.manifestPath.localeCompare(b.manifestPath);

/** Builds the stored rows of a replacement, resolving `apiRootPath` to the new roots' ids. */
export function manifestRows(
  projectId: number,
  replacement: ProjectManifestReplacement,
  newId: () => string = randomUUID,
): { packages: ProjectPackageRecord[]; dependencies: ProjectDependencyRecord[]; apiRoots: ApiSchemaRootRecord[] } {
  const apiRoots = replacement.apiRoots.map((root) => ({ ...root, projectId, id: newId() }));
  const rootIds = new Map(apiRoots.map((root) => [root.rootPath, root.id]));
  const packages = replacement.packages.map(({ apiRootPath, ...pkg }) => ({
    ...pkg,
    projectId,
    id: newId(),
    apiSchemaRootId: apiRootPath ? rootIds.get(apiRootPath) ?? null : null,
  }));
  const dependencies = replacement.dependencies.map((dep) => ({ ...dep, consumerProjectId: projectId, id: newId() }));
  return { packages, dependencies, apiRoots };
}

export class InMemoryDependencyTables implements DependencyStore {
  private readonly scans = new Map<number, DependencyScanProjectRecord>();
  private packages: ProjectPackageRecord[] = [];
  private dependencies: ProjectDependencyRecord[] = [];
  private apiRoots: ApiSchemaRootRecord[] = [];
  private symbolUsage: DependencySymbolUsageRecord[] = [];
  private changeSets: ExportChangeSetRecord[] = [];
  private notices: ChangeNoticeRecord[] = [];

  async getDependencyScanProject(projectId: number): Promise<DependencyScanProjectRecord | undefined> {
    const row = this.scans.get(projectId);
    return row ? structuredClone(row) : undefined;
  }

  async listDependencyScanProjects(filter: { projectIds?: readonly number[] } = {}): Promise<DependencyScanProjectRecord[]> {
    const ids = filter.projectIds ? new Set(filter.projectIds) : undefined;
    return [...this.scans.values()]
      .filter((row) => !ids || ids.has(row.projectId))
      .sort((a, b) => a.projectId - b.projectId)
      .map((row) => structuredClone(row));
  }

  async upsertDependencyScanProject(input: DependencyScanProjectInput): Promise<DependencyScanProjectRecord> {
    const existing = this.scans.get(input.projectId);
    // An existing row keeps its symbol-scan state: only symbol scans write it.
    const symbols = existing ? { symbolStatus: existing.symbolStatus, symbolSha: existing.symbolSha, symbolScannedAt: existing.symbolScannedAt } : {};
    const row = { ...structuredClone(input), ...symbols, updatedAt: new Date().toISOString() };
    this.scans.set(input.projectId, row);
    return structuredClone(row);
  }

  async updateDependencyScanProject(
    projectId: number,
    patch: DependencyScanProjectPatch,
    guard?: { expectedScannedAt: string | null },
  ): Promise<DependencyScanProjectRecord | undefined> {
    const row = this.scans.get(projectId);
    if (!row) return undefined;
    if (guard && (row.manifestScannedAt ?? null) !== guard.expectedScannedAt) return undefined;
    Object.assign(row, structuredClone(patch), { updatedAt: new Date().toISOString() });
    return structuredClone(row);
  }

  async replaceProjectManifest(projectId: number, replacement: ProjectManifestReplacement): Promise<boolean> {
    if (replacement.expectedScannedAt !== undefined && (this.scans.get(projectId)?.manifestScannedAt ?? null) !== replacement.expectedScannedAt) return false;
    const rows = manifestRows(projectId, replacement);
    this.packages = this.packages.filter((row) => row.projectId !== projectId).concat(rows.packages);
    this.dependencies = this.dependencies.filter((row) => row.consumerProjectId !== projectId).concat(rows.dependencies);
    this.apiRoots = this.apiRoots.filter((row) => row.projectId !== projectId).concat(rows.apiRoots);
    await this.upsertDependencyScanProject({ ...replacement.scan, projectId });
    return true;
  }

  async replaceProjectDependencies(
    consumerProjectId: number,
    dependencies: readonly ProjectDependencyInput[],
    resolvedCatalogVersion: string,
    expectedManifestSha: string | null,
  ): Promise<boolean> {
    if ((this.scans.get(consumerProjectId)?.manifestSha ?? null) !== expectedManifestSha) return false;
    this.dependencies = this.dependencies
      .filter((row) => row.consumerProjectId !== consumerProjectId)
      .concat(dependencies.map((dep) => ({ ...dep, consumerProjectId, id: randomUUID() })));
    await this.updateDependencyScanProject(consumerProjectId, { resolvedCatalogVersion });
    return true;
  }

  async updateProjectPackageFlags(flags: readonly ProjectPackageFlags[]): Promise<number> {
    let changed = 0;
    for (const flag of flags) {
      const row = this.packages.find(
        (candidate) => candidate.projectId === flag.projectId && candidate.ecosystem === flag.ecosystem && candidate.packageName === flag.packageName,
      );
      if (!row) continue;
      if (row.primary !== flag.primary || row.role !== flag.role || row.sourceProjectId !== flag.sourceProjectId) {
        row.primary = flag.primary;
        row.role = flag.role;
        row.sourceProjectId = flag.sourceProjectId;
        changed += 1;
      }
    }
    return changed;
  }

  async listProjectPackages(filter: { projectId?: number } = {}): Promise<ProjectPackageRecord[]> {
    return this.packages
      .filter((row) => filter.projectId === undefined || row.projectId === filter.projectId)
      .sort(byPackage)
      .map((row) => structuredClone(row));
  }

  async listProjectDependencies(filter: { consumerProjectId?: number; providerProjectId?: number }): Promise<ProjectDependencyRecord[]> {
    return this.dependencies
      .filter(
        (row) =>
          (filter.consumerProjectId === undefined || row.consumerProjectId === filter.consumerProjectId) &&
          (filter.providerProjectId === undefined || row.providerProjectId === filter.providerProjectId),
      )
      .sort(byDependency)
      .map((row) => structuredClone(row));
  }

  async listApiSchemaRoots(filter: { projectId?: number } = {}): Promise<ApiSchemaRootRecord[]> {
    return this.apiRoots
      .filter((row) => filter.projectId === undefined || row.projectId === filter.projectId)
      .sort((a, b) => a.projectId - b.projectId || a.rootPath.localeCompare(b.rootPath))
      .map((row) => structuredClone(row));
  }

  async replaceDependencySymbolUsage(
    consumerProjectId: number,
    rows: readonly DependencySymbolUsageRecord[],
    scan: { symbolStatus: "ok"; symbolSha: string; symbolScannedAt: string },
    guard?: DependencySymbolUsageGuard,
  ): Promise<boolean> {
    const project = this.scans.get(consumerProjectId);
    if (guard && (!project || project.manifestSha !== guard.expectedManifestSha)) return false;
    this.symbolUsage = this.symbolUsage
      .filter((row) => row.consumerProjectId !== consumerProjectId)
      .concat(rows.map((row) => structuredClone({ ...row, consumerProjectId })));
    await this.updateDependencyScanProject(consumerProjectId, scan);
    return true;
  }

  async pruneDependencyScope(keep: { projectIds: readonly number[]; consumerProjectIds: readonly number[] }): Promise<number> {
    const projects = new Set(keep.projectIds);
    const consumers = new Set(keep.consumerProjectIds);
    let removed = 0;
    for (const id of [...this.scans.keys()]) {
      if (projects.has(id)) continue;
      this.scans.delete(id);
      removed += 1;
    }
    this.packages = this.packages.filter((row) => projects.has(row.projectId));
    this.apiRoots = this.apiRoots.filter((row) => projects.has(row.projectId));
    this.dependencies = this.dependencies.filter((row) => consumers.has(row.consumerProjectId) && projects.has(row.providerProjectId));
    this.symbolUsage = this.symbolUsage.filter((row) => consumers.has(row.consumerProjectId));
    return removed;
  }

  async listDependencySymbolUsage(filter: { consumerProjectId?: number; packageName?: string }): Promise<DependencySymbolUsageRecord[]> {
    return this.symbolUsage
      .filter(
        (row) =>
          (filter.consumerProjectId === undefined || row.consumerProjectId === filter.consumerProjectId) &&
          (filter.packageName === undefined || row.packageName === filter.packageName),
      )
      .sort(bySymbolUsage)
      .map((row) => structuredClone(row));
  }

  async saveExportChangeSet(input: Omit<ExportChangeSetRecord, "id" | "computedAt">): Promise<ExportChangeSetRecord> {
    const existing = this.changeSets.find((row) => row.projectId === input.projectId && row.baseSha === input.baseSha && row.headSha === input.headSha);
    const row: ExportChangeSetRecord = { ...structuredClone(input), id: existing?.id ?? randomUUID(), computedAt: new Date().toISOString() };
    this.changeSets = this.changeSets.filter((candidate) => candidate !== existing).concat(row);
    return structuredClone(row);
  }

  async getExportChangeSet(filter: { id: string } | { projectId: number; baseSha: string; headSha: string }): Promise<ExportChangeSetRecord | undefined> {
    const row = this.changeSets.find((candidate) =>
      "id" in filter ? candidate.id === filter.id : candidate.projectId === filter.projectId && candidate.baseSha === filter.baseSha && candidate.headSha === filter.headSha);
    return row ? structuredClone(row) : undefined;
  }

  async listExportChangeSets(filter: { projectId: number; mergeRequestIid?: number }): Promise<ExportChangeSetRecord[]> {
    return this.changeSets
      .filter((row) => row.projectId === filter.projectId && (filter.mergeRequestIid === undefined || row.mergeRequestIid === filter.mergeRequestIid))
      .sort((a, b) => b.computedAt.localeCompare(a.computedAt))
      .map((row) => structuredClone(row));
  }

  async saveChangeNoticeDraft(input: ChangeNoticeDraftInput): Promise<ChangeNoticeRecord> {
    const now = new Date().toISOString();
    const draft = this.notices.find((row) => row.providerProjectId === input.providerProjectId && row.mergeRequestIid === input.mergeRequestIid && row.status === "draft");
    const row: ChangeNoticeRecord = {
      ...structuredClone(input),
      id: draft?.id ?? randomUUID(),
      status: "draft",
      editedByUserId: null,
      confirmedByUserId: null,
      publishedAt: null,
      withdrawnAt: null,
      createdAt: draft?.createdAt ?? now,
      updatedAt: now,
    };
    this.notices = this.notices.filter((candidate) => candidate !== draft).concat(row);
    return structuredClone(row);
  }

  async getChangeNotice(id: string): Promise<ChangeNoticeRecord | undefined> {
    const row = this.notices.find((candidate) => candidate.id === id);
    return row ? structuredClone(row) : undefined;
  }

  async updateChangeNotice(id: string, expectedStatus: ChangeNoticeRecord["status"], patch: ChangeNoticePatch, expectedUpdatedAt?: string): Promise<ChangeNoticeRecord | undefined> {
    const row = this.notices.find((candidate) => candidate.id === id && candidate.status === expectedStatus && (expectedUpdatedAt === undefined || candidate.updatedAt === expectedUpdatedAt));
    if (!row) return undefined;
    Object.assign(row, structuredClone(patch), { updatedAt: new Date().toISOString() });
    return structuredClone(row);
  }

  async listChangeNotices(filter: { providerProjectIds?: readonly number[]; mergeRequestIid?: number; statuses?: readonly ChangeNoticeRecord["status"][]; createdSince?: string }): Promise<ChangeNoticeRecord[]> {
    const providers = filter.providerProjectIds ? new Set(filter.providerProjectIds) : undefined;
    return this.notices
      .filter((row) =>
        (!providers || providers.has(row.providerProjectId)) &&
        (filter.mergeRequestIid === undefined || row.mergeRequestIid === filter.mergeRequestIid) &&
        (!filter.statuses || filter.statuses.includes(row.status)) &&
        (!filter.createdSince || row.createdAt >= filter.createdSince))
      .sort((a, b) => (b.publishedAt ?? b.createdAt).localeCompare(a.publishedAt ?? a.createdAt))
      .map((row) => structuredClone(row));
  }
}

export const bySymbolUsage = (a: DependencySymbolUsageRecord, b: DependencySymbolUsageRecord) =>
  a.consumerProjectId - b.consumerProjectId ||
  a.packageName.localeCompare(b.packageName) ||
  a.entry.localeCompare(b.entry) ||
  a.exportName.localeCompare(b.exportName);
