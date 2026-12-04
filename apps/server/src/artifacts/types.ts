export const ARTIFACT_KIND_DESIGN = "design-source" as const;
export const ARTIFACT_FORMAT_SKETCH = "sketch" as const;

export type ArtifactKind = typeof ARTIFACT_KIND_DESIGN | string;
export type ArtifactFormat = typeof ARTIFACT_FORMAT_SKETCH | string;
export type CheckMethod = "etag" | "hash";

export type ArtifactErrorCode =
  | "invalid-request"
  | "unauthorized"
  | "forbidden"
  | "unregistered"
  | "missing"
  | "not-synced"
  | "ambiguous"
  | "conflict"
  | "too-large"
  | "unavailable";

export class ArtifactError extends Error {
  readonly code: ArtifactErrorCode;
  readonly httpStatus: number;

  constructor(code: ArtifactErrorCode, message: string, httpStatus?: number) {
    super(message);
    this.name = "ArtifactError";
    this.code = code;
    this.httpStatus = httpStatus ?? defaultHttpStatus(code);
  }
}

function defaultHttpStatus(code: ArtifactErrorCode): number {
  switch (code) {
    case "invalid-request":
      return 400;
    case "unauthorized":
      return 401;
    case "forbidden":
      return 403;
    case "unregistered":
    case "missing":
      return 404;
    case "not-synced":
    case "ambiguous":
    case "conflict":
      return 409;
    // Retained for wire compatibility with older servers/clients. Current
    // Artifact downloads no longer emit this code.
    case "too-large":
      return 413;
    case "unavailable":
      return 503;
    default:
      return 500;
  }
}

export interface ArtifactSourceRecord {
  sourceId: string;
  kind: ArtifactKind;
  format: ArtifactFormat;
  url: string;
  /**
   * Canonical documentIds (lowercase UUID). No longer used to look a source up
   * — the manifest lists every enabled source by sourceId — but still owned
   * exclusively by one source, so registering the same documentId twice is
   * rejected as a configuration conflict.
   */
  aliases: string[];
  checkMethod: CheckMethod;
  intervalMs: number;
  enabled: boolean;
  /** Monotonic config generation; bumps when raw URL changes (ABA-safe CAS). */
  generation: number;
  currentDigest?: string;
  lastEtag?: string;
  lastCheckedAt?: string;
  lastSyncedAt?: string;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ArtifactRegistryFile {
  version: 1;
  sources: ArtifactSourceRecord[];
}

export interface CreateSourceInput {
  sourceId: string;
  kind: ArtifactKind;
  format: ArtifactFormat;
  url: string;
  aliases: string[];
  checkMethod: CheckMethod;
  intervalMs: number;
  enabled: boolean;
}

export interface ArtifactGcBucket {
  count: number;
  bytes: number;
}

export interface ArtifactGcResult {
  dryRun: boolean;
  snapshotHash: string;
  scanned: ArtifactGcBucket;
  retained: ArtifactGcBucket;
  orphaned: ArtifactGcBucket;
  deleted: ArtifactGcBucket;
  failed: ArtifactGcBucket;
  capabilities: {
    scanned: ArtifactGcBucket;
    retained: ArtifactGcBucket;
    orphaned: ArtifactGcBucket;
    deleted: ArtifactGcBucket;
    failed: ArtifactGcBucket;
  };
  /**
   * Leftover `.tmp-*` partial downloads. GC holds the exclusive write lease, so
   * no publish can be in flight and every temporary file is collectable.
   */
  temporary: {
    scanned: ArtifactGcBucket;
    orphaned: ArtifactGcBucket;
    deleted: ArtifactGcBucket;
    failed: ArtifactGcBucket;
  };
  failures: Array<{
    kind: "blob" | "capabilities" | "temporary";
    id: string;
    message: string;
  }>;
}

export interface ArtifactPin {
  kind: string;
  format: string;
  sourceId: string;
  pin: {
    hash: string;
    /** Absolute path inside the read-only blob mount. */
    path: string;
  };
  stale: boolean;
}

export interface ArtifactWorkspaceCapabilities {
  artifact_workspace: {
    version: "1";
    root: string;
    pins: ArtifactPin[];
  };
}

export interface ArtifactsConfig {
  /** Absolute path to ARTIFACT_ROOT (registry.json + blobs/). Empty/disabled when undefined. */
  root?: string;
  connectTimeoutMs: number;
  syncTimeoutMs: number;
  /** Allow http:// raw URLs when true (default false → HTTPS only). */
  allowHttp: boolean;
  /** Fetcher sweep interval; 0 disables background timer (manual sync only). */
  sweepIntervalMs: number;
}

export const DEFAULT_ARTIFACT_CONNECT_TIMEOUT_MS = 10_000;
export const DEFAULT_ARTIFACT_SYNC_TIMEOUT_MS = 5 * 60 * 1000;
export const DEFAULT_ARTIFACT_SWEEP_INTERVAL_MS = 60_000;

/**
 * Container-side mount point for the read-only blob store. The destination is
 * deliberately constant — it carries neither taskId nor sourceId — so a
 * retained MR container never needs to be recreated when a task pins a
 * different set of sources, and newly synced blobs appear inside running
 * containers without a remount.
 */
export const ARTIFACT_BLOBS_CONTAINER_ROOT = "/run/ci-agent/artifact-blobs";

export function blobFileNameForDigest(digest: string): string {
  return `sha256-${stripSha256Prefix(digest)}.sketch`;
}

export function blobContainerPathForDigest(digest: string): string {
  return `${ARTIFACT_BLOBS_CONTAINER_ROOT}/${blobFileNameForDigest(digest)}`;
}

export function stripSha256Prefix(digest: string): string {
  const match = /^sha256:([0-9a-f]{64})$/i.exec(digest.trim());
  if (!match) {
    throw new ArtifactError("invalid-request", "digest must be sha256:<64hex>");
  }
  return match[1]!.toLowerCase();
}

export function formatSha256Digest(hex: string): string {
  const normalized = hex.toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(normalized)) {
    throw new ArtifactError("invalid-request", "digest hex must be 64 lowercase hex chars");
  }
  return `sha256:${normalized}`;
}
