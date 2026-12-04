import { createHash } from "node:crypto";

import { validateAxTaskRef, type AxTaskRef } from "@ci-agent/runner/src/ax/client.ts";

interface AxHoverCacheInputs {
  gitlabUrl: string;
  projectId: number;
  /** Repository-relative package partition; empty means the repository root. */
  installRoot: string;
  /** From the pinned Git tree; absence means bundled-only extraction. */
  lockfile?: Buffer;
  pnpmVersion: string;
  runnerImageDigest: string;
  runnerPlatform: string;
  /** Hash of the trusted registry policy, with no secret or repo config. */
  registryPolicySha256: string;
}

export interface AxHoverCacheKey {
  readonly projectId: number;
  readonly fingerprint: string;
}

export type AxHoverCacheSource = AxTaskRef & { uid: string };

export interface AxHoverCacheLease {
  key: AxHoverCacheKey;
  /** Identity for matching and reconciliation. It does not grant dispatch. */
  source: AxTaskRef & { tagUid: string };
  /** Commit once before passing this source to CreateActor. No winner means no send. */
  claimCloneDispatch(): Promise<AxHoverCacheSource | undefined>;
}

export interface AxHoverCacheCatalog {
  /**
   * Register a reader for a durable task or operation ID. The caller holds
   * execution ownership of that task before acquiring or using a recovered lease.
   */
  acquireReady(key: AxHoverCacheKey, owner: string, signal?: AbortSignal): Promise<AxHoverCacheLease | undefined>;
  findByOwner(key: AxHoverCacheKey, owner: string): Promise<AxHoverCacheLease | undefined>;
}

export function validAxHoverCacheSource(source: AxHoverCacheSource | undefined, cacheAtespace: string): boolean {
  if (!source || source.atespace !== cacheAtespace || typeof source.uid !== "string" || !/^[A-Za-z0-9_-]+$/.test(source.uid)) return false;
  try {
    validateAxTaskRef(source);
    return true;
  } catch {
    return false;
  }
}

export class AxHoverCacheOwnerLeasedError extends Error {
  constructor() {
    super("AX hover cache read lease already exists for this owner");
    this.name = "AxHoverCacheOwnerLeasedError";
  }
}

export function identifyAxHoverCache(input: AxHoverCacheInputs): AxHoverCacheKey | undefined {
  if (!input.lockfile?.byteLength) return;
  let endpoint: URL;
  try {
    endpoint = new URL(input.gitlabUrl);
  } catch {
    throw new Error("Invalid AX hover cache GitLab endpoint");
  }
  if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
      !Number.isSafeInteger(input.projectId) || input.projectId <= 0 ||
      /[\\\x00-\x1f\x7f]/.test(input.installRoot) ||
      (input.installRoot && input.installRoot.split("/").some(part => !part || part === "." || part === "..")) ||
      !/^\d+\.\d+\.\d+$/.test(input.pnpmVersion) || !/^sha256:[a-f0-9]{64}$/.test(input.runnerImageDigest) ||
      !/^linux\/(?:amd64|arm64)$/.test(input.runnerPlatform) || !/^[a-f0-9]{64}$/.test(input.registryPolicySha256)) {
    throw new Error("Invalid AX hover cache fingerprint inputs");
  }
  const lockfileSha256 = createHash("sha256").update(input.lockfile).digest("hex");
  const fingerprint = createHash("sha256").update(JSON.stringify([
    "ax-hover-pnpm-store/v1", endpoint.origin, endpoint.pathname.replace(/\/+$/, ""), input.projectId, input.installRoot,
    lockfileSha256, input.pnpmVersion, input.runnerImageDigest, input.runnerPlatform, input.registryPolicySha256,
  ])).digest("hex");
  return { projectId: input.projectId, fingerprint };
}

/** Select an exact ready source; a miss leaves the caller on the cold path. */
export async function leaseAxHoverCache(
  catalog: AxHoverCacheCatalog,
  input: AxHoverCacheInputs,
  cacheAtespace: string,
  owner: string,
  signal?: AbortSignal,
): Promise<AxHoverCacheLease | undefined> {
  signal?.throwIfAborted();
  const key = identifyAxHoverCache(input);
  if (!key) return;
  const matches = (lease: AxHoverCacheLease) =>
    lease.key?.projectId === key.projectId && lease.key.fingerprint === key.fingerprint &&
    lease.source && validAxHoverCacheSource({ ...lease.source, uid: lease.source.tagUid }, cacheAtespace);

  const recover = async () => {
    const lease = await catalog.findByOwner(key, owner);
    signal?.throwIfAborted();
    if (lease && !matches(lease)) throw new Error("Stored AX hover cache lease does not match the requested cache");
    return lease;
  };

  const existing = await recover();
  if (existing) return existing;
  let lease: AxHoverCacheLease | undefined;
  try {
    lease = await catalog.acquireReady(key, owner, signal);
  } catch (error) {
    if (error instanceof AxHoverCacheOwnerLeasedError) {
      const raced = await recover();
      if (raced) return raced;
    }
    throw error;
  }
  // Once a reader is visible, cancellation alone cannot prove nobody uses it.
  signal?.throwIfAborted();
  if (lease && !matches(lease)) throw new Error("Registered AX hover cache lease does not match the requested cache");
  return lease;
}
