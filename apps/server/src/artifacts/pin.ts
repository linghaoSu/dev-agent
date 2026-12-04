import { mkdir } from "node:fs/promises";
import path from "node:path";

import type { ArtifactRegistry } from "./registry.ts";
import type { ArtifactBlobStore } from "./store.ts";
import {
  ARTIFACT_BLOBS_CONTAINER_ROOT,
  ArtifactError,
  blobContainerPathForDigest,
  stripSha256Prefix,
  type ArtifactPin,
  type ArtifactWorkspaceCapabilities,
} from "./types.ts";

/** Reserved for future per-task scoping; the manifest lists every enabled source. */
export type PinTaskInput = Record<string, never>;

export interface PinBuildResult {
  needsDesignSource: boolean;
  capabilities: ArtifactWorkspaceCapabilities;
  pins: ArtifactPin[];
}

/**
 * Enumerate every enabled, synced source into an immutable per-task snapshot.
 *
 * The blob store is bind-mounted read-only into the runner, so an agent reads
 * the pinned file straight off disk — there is no download step and no need to
 * guess in advance which design the task will turn out to need. Blob file names
 * are content hashes and carry no meaning, so this manifest is what maps a
 * human-facing `sourceId` to a path.
 *
 * A source that is registered but not yet usable (never synced, or its blob is
 * missing) is skipped rather than fatal: one broken source must not block every
 * task from seeing the others.
 */
export async function buildArtifactPins(
  registry: ArtifactRegistry,
  store: ArtifactBlobStore,
  _input: PinTaskInput = {},
): Promise<PinBuildResult> {
  const pins: ArtifactPin[] = [];
  for (const source of await registry.list()) {
    if (!source.enabled || !source.currentDigest) {
      continue;
    }
    if (!(await store.has(source.currentDigest))) {
      continue;
    }
    pins.push({
      kind: source.kind,
      format: source.format,
      sourceId: source.sourceId,
      pin: {
        hash: source.currentDigest,
        path: blobContainerPathForDigest(source.currentDigest),
      },
      stale: false,
    });
  }

  pins.sort((a, b) => a.sourceId.localeCompare(b.sourceId));
  if (pins.length === 0) {
    return { needsDesignSource: false, pins: [], capabilities: emptyCapabilities() };
  }
  return {
    needsDesignSource: true,
    pins,
    capabilities: {
      artifact_workspace: {
        version: "1",
        root: ARTIFACT_BLOBS_CONTAINER_ROOT,
        pins,
      },
    },
  };
}

/**
 * Snapshots written before the blob store was mounted carry an empty `root`
 * and empty `pin.path`: back then the agent was expected to download by hash.
 * Reusing such a snapshot as-is would hand the agent an unopenable path while
 * the prompt tells it not to download, so derive the mounted path from the
 * hash that is already pinned. The digests — the part that must stay immutable
 * for the task — are untouched.
 *
 * @returns the upgraded snapshot, or undefined when nothing needed upgrading
 */
export function upgradeLegacyCapabilityPaths(
  capabilities: ArtifactWorkspaceCapabilities,
): ArtifactWorkspaceCapabilities | undefined {
  const workspace = capabilities.artifact_workspace;
  const needsUpgrade = workspace.root !== ARTIFACT_BLOBS_CONTAINER_ROOT
    || workspace.pins.some((pin) => !pin.pin.path);
  if (!needsUpgrade) {
    return undefined;
  }
  return {
    artifact_workspace: {
      ...workspace,
      root: ARTIFACT_BLOBS_CONTAINER_ROOT,
      pins: workspace.pins.map((pin) => (
        pin.pin.path
          ? pin
          : { ...pin, pin: { ...pin.pin, path: blobContainerPathForDigest(pin.pin.hash) } }
      )),
    },
  };
}

/**
 * Write capabilities outside the Git workspace when possible so untrusted
 * checkout content cannot replace the pin file via symlink, and so `git add -A`
 * does not commit pins into Draft MRs.
 *
 * @returns host path of the written file
 */
export async function writeCapabilitiesFile(
  hostDir: string,
  capabilities: ArtifactWorkspaceCapabilities,
  fileName = "agent-capabilities.json",
): Promise<string> {
  const { lstat, realpath, rename, unlink, writeFile: write } = await import("node:fs/promises");
  const resolvedDir = path.resolve(hostDir);
  await mkdir(resolvedDir, { recursive: true });
  // Ensure the directory itself is not a symlink escaping the intended root.
  const realDir = await realpath(resolvedDir);
  if (realDir !== resolvedDir && !realDir.startsWith(`${resolvedDir}${path.sep}`)) {
    // realpath may canonicalize /var vs /private/var on macOS — require containment under hostDir parent.
    const intendedParent = path.dirname(resolvedDir);
    const realParent = await realpath(intendedParent).catch(() => intendedParent);
    if (!realDir.startsWith(`${realParent}${path.sep}`) && realDir !== realParent) {
      throw new ArtifactError("unavailable", "capabilities directory resolves outside intended root");
    }
  }
  const filePath = path.join(realDir, fileName);
  try {
    const info = await lstat(filePath);
    if (info.isSymbolicLink()) {
      await unlink(filePath);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error instanceof ArtifactError
        ? error
        : new ArtifactError("unavailable", "failed to prepare capabilities path");
    }
  }
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await write(tmpPath, `${JSON.stringify(capabilities, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
  await rename(tmpPath, filePath);
  return filePath;
}

export function emptyCapabilities(): ArtifactWorkspaceCapabilities {
  return {
    artifact_workspace: {
      version: "1",
      root: ARTIFACT_BLOBS_CONTAINER_ROOT,
      pins: [],
    },
  };
}

/** Strict shared validator for immutable on-disk task capabilities. */
export function parseArtifactWorkspaceCapabilities(
  value: unknown,
): ArtifactWorkspaceCapabilities | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const workspace = (value as Record<string, unknown>).artifact_workspace;
  if (!workspace || typeof workspace !== "object" || Array.isArray(workspace)) {
    return undefined;
  }
  const record = workspace as Record<string, unknown>;
  if (
    record.version !== "1" ||
    typeof record.root !== "string" ||
    !Array.isArray(record.pins)
  ) {
    return undefined;
  }
  for (const item of record.pins) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return undefined;
    }
    const artifact = item as Record<string, unknown>;
    const pin = artifact.pin;
    if (
      typeof artifact.kind !== "string" ||
      typeof artifact.format !== "string" ||
      typeof artifact.sourceId !== "string" ||
      typeof artifact.stale !== "boolean" ||
      !pin ||
      typeof pin !== "object" ||
      Array.isArray(pin)
    ) {
      return undefined;
    }
    const pinRecord = pin as Record<string, unknown>;
    // downloadPath is not required: it described the removed HTTP read route and
    // only survives in snapshots written before the blob mount.
    if (typeof pinRecord.hash !== "string" || typeof pinRecord.path !== "string") {
      return undefined;
    }
    try {
      stripSha256Prefix(pinRecord.hash);
    } catch {
      return undefined;
    }
  }
  return value as ArtifactWorkspaceCapabilities;
}
