/**
 * Project profile phase 3 (docs/design/project-profile-design.md §2.5, §2.6,
 * §3.3): which internal packages a project publishes and depends on, scanned
 * from manifests read through the GitLab API. Shared by the server (scan,
 * store, API) and the console (dependency page).
 */
import type { TriggerType } from "./types.ts";

export const DEPENDENCY_ECOSYSTEMS = ["npm", "go"] as const;
export type DependencyEcosystem = (typeof DEPENDENCY_ECOSYSTEMS)[number];

export type ProjectVisibility = "public" | "internal" | "private";
/** GitLab `repository_access_level`: "private" means members only even on a public / internal project. */
export type RepositoryAccessLevel = "enabled" | "private" | "disabled";

export type ManifestScanStatus = "ok" | "no_access" | "empty" | "error";
export type SymbolScanStatus = "ok" | "queued" | "failed" | "unsupported";

/** One dependency as a manifest lists it, internal or not (§2.5.2 `rawDepsJson`). */
export interface RawManifestDependency {
  ecosystem: DependencyEcosystem;
  /** npm package name, or Go module path as `require`d (before `replace`). */
  name: string;
  /** Version range / version; for a Go `replace` to another module, the replacement's version. */
  spec: string;
  manifestPath: string;
  depKind: "dependencies" | "devDependencies" | "peerDependencies" | "optionalDependencies" | "require";
  /** Go `replace X => <module> <version>` target module path (not set for local `=> ./dir`). */
  replaceTarget?: string;
}

/** A package (npm) or module (Go) a project publishes. */
export interface PublishedPackage {
  ecosystem: DependencyEcosystem;
  packageName: string;
  manifestPath: string;
  version?: string;
  private: boolean;
}

export interface DependencyScanProjectRecord {
  projectId: number;
  pathWithNamespace: string;
  scopeGroup: string;
  visibility: ProjectVisibility;
  repositoryAccess: RepositoryAccessLevel;
  forkedFromId: number | null;
  defaultBranch: string | null;
  manifestStatus: ManifestScanStatus;
  manifestSha: string | null;
  manifestScannedAt: string | null;
  rawDeps: RawManifestDependency[] | null;
  resolvedCatalogVersion: string | null;
  symbolStatus: SymbolScanStatus | null;
  symbolSha: string | null;
  symbolScannedAt: string | null;
  lastError: string | null;
  updatedAt: string;
}

export type ProjectPackageRole = "source" | "mirror";

export interface ProjectPackageRecord {
  id: string;
  projectId: number;
  ecosystem: DependencyEcosystem;
  packageName: string;
  manifestPath: string;
  private: boolean;
  /** False when another project publishes the same name and wins (§2.5.1). */
  primary: boolean;
  role: ProjectPackageRole;
  /** For a mirror, the project the API really comes from (§2.6.2). */
  sourceProjectId: number | null;
  apiSchemaRootId: string | null;
  version: string | null;
  scannedSha: string;
  scannedAt: string;
}

export interface ProjectDependencyRecord {
  id: string;
  consumerProjectId: number;
  ecosystem: DependencyEcosystem;
  packageName: string;
  providerProjectId: number;
  versionSpec: string;
  manifestPath: string;
  depKind: RawManifestDependency["depKind"];
  scannedSha: string;
  scannedAt: string;
}

/** A proto source directory and what it generates (§2.6.2). */
export interface ApiSchemaRootRecord {
  id: string;
  projectId: number;
  rootPath: string;
  kind: "proto";
  goModule: string | null;
  npmPackages: string[];
  mirrorProjectIds: number[];
  scannedSha: string;
  scannedAt: string;
}

export type ExportChangeKind = "removed" | "signature" | "endpoint" | "constraint" | "props" | "default";
export type ExportChangeEffect = "deploy" | "upgrade";

/** Summary the console's dependency page shows (§2.5.11), filtered by what the viewer may see (§2.5.9 rule A). */
export interface ProjectDependencyOverview {
  projectId: number;
  scan: {
    /** Whether the project is integrated (§2.7.1): only then may it be scanned on demand. */
    integrated: boolean;
    /** Projects in the scan scope (integrated plus their upstream). */
    projects: number;
    noAccess: number;
    lastScannedAt: string | null;
    status: ManifestScanStatus | null;
  };
  apiRoots: ApiSchemaRootRecord[];
  /** `sourceProjectId` null when the viewer may not see the source project. */
  published: Array<ProjectPackageRecord & { consumers: number }>;
  upstream: Array<{
    /** `providerProjectId` null when the viewer may not see the provider (no private project ids leak). */
    dependency: Omit<ProjectDependencyRecord, "providerProjectId"> & { providerProjectId: number | null };
    /** Null when the viewer may not see the provider. */
    providerPath: string | null;
    providerVisibility: ProjectVisibility | null;
  }>;
  downstream: Array<{
    projectId: number;
    path: string;
    visibility: ProjectVisibility;
    packages: string[];
    versionSpecs: string[];
    scannedAt: string | null;
  }>;
  hiddenDownstream: number;
}

/** Where a consumer uses one export of a provider package (§2.5.3, §2.6.5). */
export interface DependencySymbolUsageRecord {
  consumerProjectId: number;
  language: "ts" | "go";
  packageName: string;
  /** Entry subpath: "." / "./form" (§2.5.3). */
  entry: string;
  /** `Button`, `Users.ListUsers`, `ListUsersRequest.pageSize`. */
  exportName: string;
  schemaRef: string | null;
  precision: "symbol" | "field" | "text";
  count: number;
  /** At most 20. */
  samples: Array<{ path: string; line: number }>;
  scannedSha: string;
  scannedAt: string;
}

/** One detected export / API change (§2.5.4, §2.6.4) with its downstream impact. */
export interface ExportChangeItem {
  changeId: string;
  surface: "ts" | "go" | "proto";
  /** The npm package / Go module / proto package the change belongs to. */
  packageName: string;
  entry?: string;
  /** Readable: `Users.ListUsers`, `User.email`, `Button`. */
  exportName: string;
  schemaRef?: string;
  change: ExportChangeKind;
  effect: ExportChangeEffect;
  before?: string;
  after?: string;
  declPath: string;
  declLine: number;
  compatHint?: "likely-compatible";
  /** The generated names matched against consumers' uses (base's included, e.g. before a `json_name` change). */
  generatedNames?: { ts: string[]; go: string[] };
}

export interface ExportChangeImpact {
  projects: number;
  references: number;
  byLanguage: { ts: { projects: number; references: number }; go: { projects: number; references: number } };
  /** Consumer project ids (filtered by the viewer when shown, §2.5.9). */
  consumers: number[];
  /** The consumers counted through Go references (the rest through TS). */
  goConsumers: number[];
  /** The usage rows counted (`consumer, language, package, entry, export, count`): totals over several changes count a row once. */
  rowKeys?: string[];
}

export interface ExportChangeSetRecord {
  id: string;
  projectId: number;
  mergeRequestIid: number | null;
  baseSha: string;
  headSha: string;
  status: "ready" | "partial" | "failed";
  items: ExportChangeItem[];
  impact: Record<string, ExportChangeImpact>;
  computedAt: string;
}

export type ChangeNoticeStatus = "draft" | "published" | "withdrawn";

/** One migration item of a change notice (§2.5.8, §2.6.7). */
export interface ChangeNoticeItem {
  /** The change it describes (`ExportChangeItem.changeId`): edits match items by it. */
  changeId?: string;
  exportName: string;
  /** The names generated clients use (an explicit `json_name` included); notices match code by them. */
  generatedNames?: { ts: string[]; go: string[] };
  schemaRef?: string;
  change: ExportChangeKind;
  effect: ExportChangeEffect;
  before?: string;
  after?: string;
  /** What deployed callers must do once the provider deploys (≤ 400 chars). */
  wire?: string;
  /** What changes when a consumer upgrades the client / module (≤ 400 chars). */
  upgrade?: string;
  examples?: { ts?: string; go?: string };
}

export interface ChangeNoticeRecord {
  id: string;
  providerProjectId: number;
  mergeRequestIid: number;
  /** npm package of the API root (or the Go module when there is no npm client). */
  packageName: string;
  goModule: string | null;
  exportChangeSetId: string | null;
  taskId: string | null;
  version: string | null;
  status: ChangeNoticeStatus;
  summary: string;
  items: ChangeNoticeItem[];
  impact: { projects: number; references: number };
  editedByUserId: number | null;
  confirmedByUserId: number | null;
  publishedAt: string | null;
  withdrawnAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Project profile §2.7.1: tasks of these triggers do not make a project
 * "integrated" — they are the profile's own system work.
 */
export const PROFILE_SYSTEM_TRIGGERS = ["PROFILE_HARVEST", "PROFILE_DEPENDENCY_SCAN", "PROFILE_CHANGE_NOTICE"] as const satisfies readonly TriggerType[];

/** §2.7.5 one row of the 依赖画像 list: an integrated project the viewer may list. */
export interface IntegratedProjectRow {
  projectId: number;
  path: string;
  visibility: ProjectVisibility;
  /** "Go" / "TS" from what the project publishes and depends on. */
  languages: Array<"Go" | "TS">;
  upstream: number;
  /** Of `upstream`, providers the viewer may not read (shown only as a count). */
  upstreamHidden: number;
  downstream: number;
  downstreamHidden: number;
  published: number;
  apiRoots: number;
  manifestStatus: ManifestScanStatus | null;
  manifestScannedAt: string | null;
}

/** §2.7.5 an upstream-only project, listed for system managers. */
export interface ScopeUpstreamRow {
  projectId: number;
  path: string;
  visibility: ProjectVisibility;
  /** Set for a mirror: the source project's path. */
  mirrorOf: string | null;
  /** Integrated projects that depend on it (directly, or through it as a mirror). */
  dependents: string[];
}

export interface IntegratedProjectsView {
  /** True for a system manager or a deployment without GitLab login: no filtering. */
  all: boolean;
  scope: { integrated: number; upstream: number; mirrors: number; lastScannedAt: string | null };
  projects: IntegratedProjectRow[];
  /** System managers only; empty for everyone else. */
  upstream: ScopeUpstreamRow[];
}

/** The other end of an edge on the 依赖画像 detail; `null` = 无权限项目 (no path, name, id or visibility). */
export interface IntegratedEdgeProject {
  projectId: number;
  path: string;
  visibility: ProjectVisibility;
  integrated: boolean;
  /** Whether the viewer has it in their own list (a link to its detail). */
  listed: boolean;
  /** The mirror the dependency resolved through: its path, or `hidden` when the viewer may not read it. */
  via: { path: string } | { hidden: true } | null;
}

export interface IntegratedEdge {
  project: IntegratedEdgeProject | null;
  packages: Array<{
    ecosystem: DependencyEcosystem;
    packageName: string;
    /** Absent on a hidden downstream: it comes from the other project's manifest. */
    versionSpec?: string;
    manifestPath?: string;
    /** Symbol references counted on the consumer's default branch; null when not scanned. */
    references: number | null;
  }>;
}

export interface IntegratedProjectDetail {
  all: boolean;
  project: {
    projectId: number;
    path: string;
    visibility: ProjectVisibility;
    languages: Array<"Go" | "TS">;
    manifestStatus: ManifestScanStatus | null;
    manifestScannedAt: string | null;
    published: Array<{ ecosystem: DependencyEcosystem; packageName: string; consumers: number }>;
    apiRoots: Array<{ rootPath: string; goModule: string | null; npmPackages: string[] }>;
  };
  upstream: IntegratedEdge[];
  downstream: IntegratedEdge[];
}
