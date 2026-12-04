import { createHash } from "node:crypto";
import { lstat, readFile, readdir, rm } from "node:fs/promises";
import path from "node:path";

import type { ArtifactRegistry } from "./registry.ts";
import type { ArtifactBlobStore, TemporaryBlobFile } from "./store.ts";
import { parseArtifactWorkspaceCapabilities } from "./pin.ts";
import {
  ArtifactError,
  formatSha256Digest,
  stripSha256Prefix,
  type ArtifactGcBucket,
  type ArtifactGcResult,
} from "./types.ts";

const CAPABILITIES_DIRECTORY = "private-task-caps";
const CAPABILITIES_FILE = "agent-capabilities.json";

export async function garbageCollectArtifactBlobs(input: {
  root: string;
  registry: ArtifactRegistry;
  store: ArtifactBlobStore;
  dryRun: boolean;
  expectedSnapshot?: string;
  taskExists?: (taskId: string) => Promise<boolean>;
}): Promise<ArtifactGcResult> {
  const references = await collectReferences(input.root, input.registry, input.taskExists);
  const blobs = await input.store.list();
  const temporary = await input.store.listTemporary();
  const retained = blobs.filter((blob) => references.digests.has(blob.digest));
  const orphaned = blobs.filter((blob) => !references.digests.has(blob.digest));
  const snapshotHash = gcSnapshotHash(
    orphaned.map((blob) => blob.digest),
    references.orphanedCapabilityDirectories.map((directory) => directory.taskId),
    temporary.map((file) => file.name),
  );
  if (!input.dryRun) {
    if (!input.expectedSnapshot) {
      throw new ArtifactError(
        "conflict",
        "expectedSnapshot is required; run artifact GC dry-run first",
      );
    }
    if (input.expectedSnapshot !== snapshotHash) {
      throw new ArtifactError(
        "conflict",
        "artifact GC candidates changed; run dry-run again before executing",
      );
    }
  }
  const deleted: typeof orphaned = [];
  const failed: typeof orphaned = [];
  const deletedCapabilityDirectories: CapabilityDirectory[] = [];
  const failedCapabilityDirectories: CapabilityDirectory[] = [];
  const deletedTemporary: TemporaryBlobFile[] = [];
  const failedTemporary: TemporaryBlobFile[] = [];
  const failures: ArtifactGcResult["failures"] = [];

  if (!input.dryRun) {
    for (const file of temporary) {
      try {
        if (await input.store.deleteTemporary(file.name)) {
          deletedTemporary.push(file);
        }
      } catch (error) {
        failedTemporary.push(file);
        failures.push({
          kind: "temporary",
          id: file.name,
          message: safeFailureMessage(error),
        });
      }
    }
    for (const directory of references.orphanedCapabilityDirectories) {
      try {
        if (await deleteCapabilityDirectory(directory.path)) {
          deletedCapabilityDirectories.push(directory);
        }
      } catch (error) {
        failedCapabilityDirectories.push(directory);
        failures.push({
          kind: "capabilities",
          id: directory.taskId,
          message: safeFailureMessage(error),
        });
      }
    }
    for (const blob of orphaned) {
      try {
        if (await input.store.delete(blob.digest)) {
          deleted.push(blob);
        }
      } catch (error) {
        failed.push(blob);
        failures.push({
          kind: "blob",
          id: blob.digest,
          message: safeFailureMessage(error),
        });
      }
    }
  }

  return {
    dryRun: input.dryRun,
    snapshotHash,
    scanned: bucket(blobs),
    retained: bucket(retained),
    orphaned: bucket(orphaned),
    deleted: bucket(deleted),
    failed: bucket(failed),
    capabilities: {
      scanned: bucket(references.capabilityDirectories),
      retained: bucket(references.retainedCapabilityDirectories),
      orphaned: bucket(references.orphanedCapabilityDirectories),
      deleted: bucket(deletedCapabilityDirectories),
      failed: bucket(failedCapabilityDirectories),
    },
    temporary: {
      scanned: bucket(temporary),
      orphaned: bucket(temporary),
      deleted: bucket(deletedTemporary),
      failed: bucket(failedTemporary),
    },
    failures,
  };
}

interface CapabilityDirectory {
  taskId: string;
  path: string;
  size: number;
}

async function collectReferences(
  root: string,
  registry: ArtifactRegistry,
  taskExists: ((taskId: string) => Promise<boolean>) | undefined,
): Promise<{
  digests: Set<string>;
  capabilityDirectories: CapabilityDirectory[];
  retainedCapabilityDirectories: CapabilityDirectory[];
  orphanedCapabilityDirectories: CapabilityDirectory[];
}> {
  const digests = new Set<string>();
  for (const source of await registry.list()) {
    if (source.currentDigest) {
      digests.add(normalizeReferencedDigest(source.currentDigest, "artifact registry"));
    }
  }

  const capabilityDirectories: CapabilityDirectory[] = [];
  const retainedCapabilityDirectories: CapabilityDirectory[] = [];
  const orphanedCapabilityDirectories: CapabilityDirectory[] = [];

  const capabilitiesRoot = path.join(root, CAPABILITIES_DIRECTORY);
  let taskEntries;
  try {
    taskEntries = await readdir(capabilitiesRoot, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      return {
        digests,
        capabilityDirectories,
        retainedCapabilityDirectories,
        orphanedCapabilityDirectories,
      };
    }
    throw new ArtifactError("unavailable", "failed to scan task capabilities for artifact GC");
  }

  taskEntries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of taskEntries) {
    if (entry.isSymbolicLink()) {
      throw new ArtifactError(
        "unavailable",
        "refusing artifact GC because the task capabilities tree contains a symlink",
      );
    }
    if (!entry.isDirectory()) {
      continue;
    }
    const directoryPath = path.join(capabilitiesRoot, entry.name);
    let exists = true;
    try {
      exists = taskExists ? await taskExists(entry.name) : true;
    } catch {
      throw new ArtifactError("unavailable", "failed to verify task retention for artifact GC");
    }
    const directory = {
      taskId: entry.name,
      path: directoryPath,
      size: await directorySize(directoryPath, exists),
    };
    capabilityDirectories.push(directory);
    if (!exists) {
      orphanedCapabilityDirectories.push(directory);
      continue;
    }
    retainedCapabilityDirectories.push(directory);

    const filePath = path.join(directoryPath, CAPABILITIES_FILE);
    let info;
    try {
      info = await lstat(filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
        // An empty directory is normal for a non-artifact task: runner mount
        // preparation creates the task directory before pin discovery.
        continue;
      }
      throw new ArtifactError("unavailable", "failed to inspect task capabilities for artifact GC");
    }
    if (!info.isFile() || info.isSymbolicLink()) {
      throw new ArtifactError(
        "unavailable",
        "refusing artifact GC because a task capabilities file is not a regular file",
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(filePath, "utf8"));
    } catch {
      throw new ArtifactError(
        "unavailable",
        `refusing artifact GC because task capabilities are unreadable: ${entry.name}`,
      );
    }
    const capabilities = parseArtifactWorkspaceCapabilities(parsed);
    if (!capabilities) {
      throw new ArtifactError(
        "unavailable",
        `refusing artifact GC because task capabilities are malformed: ${entry.name}`,
      );
    }
    for (const pin of capabilities.artifact_workspace.pins) {
      digests.add(normalizeReferencedDigest(pin.pin.hash, `task capabilities ${entry.name}`));
    }
  }
  return {
    digests,
    capabilityDirectories,
    retainedCapabilityDirectories,
    orphanedCapabilityDirectories,
  };
}

async function directorySize(directoryPath: string, failOnSymlink: boolean): Promise<number> {
  let total = 0;
  let entries;
  try {
    entries = await readdir(directoryPath, { withFileTypes: true });
  } catch {
    throw new ArtifactError("unavailable", "failed to inspect task capabilities for artifact GC");
  }
  for (const entry of entries) {
    const entryPath = path.join(directoryPath, entry.name);
    if (entry.isSymbolicLink()) {
      if (failOnSymlink) {
        throw new ArtifactError(
          "unavailable",
          "refusing artifact GC because the task capabilities tree contains a symlink",
        );
      }
      total += (await lstat(entryPath)).size;
      continue;
    }
    if (entry.isDirectory()) {
      total += await directorySize(entryPath, failOnSymlink);
    } else if (entry.isFile()) {
      try {
        total += (await lstat(entryPath)).size;
      } catch {
        throw new ArtifactError("unavailable", "failed to inspect task capabilities for artifact GC");
      }
    }
  }
  return total;
}

async function deleteCapabilityDirectory(directoryPath: string): Promise<boolean> {
  try {
    await rm(directoryPath, { recursive: true, force: false });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

function normalizeReferencedDigest(value: string, origin: string): string {
  try {
    return formatSha256Digest(stripSha256Prefix(value));
  } catch {
    throw new ArtifactError(
      "unavailable",
      `refusing artifact GC because ${origin} contains an invalid digest`,
    );
  }
}

function bucket(items: Array<{ size: number }>): ArtifactGcBucket {
  return {
    count: items.length,
    bytes: items.reduce((sum, item) => sum + item.size, 0),
  };
}

function safeFailureMessage(error: unknown): string {
  return (error instanceof Error ? error.message : "delete failed").slice(0, 300);
}

function gcSnapshotHash(
  blobDigests: string[],
  capabilityTaskIds: string[],
  temporaryNames: string[],
): string {
  const canonical = JSON.stringify({
    blobs: blobDigests.slice().sort(),
    capabilities: capabilityTaskIds.slice().sort(),
    temporary: temporaryNames.slice().sort(),
  });
  return `sha256:${createHash("sha256").update(canonical).digest("hex")}`;
}
