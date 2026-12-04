import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

import { canonicalizeAlias } from "./document-id.ts";
import {
  ARTIFACT_FORMAT_SKETCH,
  ARTIFACT_KIND_DESIGN,
  ArtifactError,
  type ArtifactRegistryFile,
  type ArtifactSourceRecord,
  type CheckMethod,
  type CreateSourceInput,
} from "./types.ts";

type RegistryReadFile = (
  filePath: string,
  encoding?: BufferEncoding,
) => Promise<Buffer | string>;

export class ArtifactRegistry {
  private readonly filePath: string;
  private lock: Promise<void> = Promise.resolve();

  constructor(
    root: string,
    private readonly readFileImpl: RegistryReadFile = readFile as RegistryReadFile,
  ) {
    this.filePath = path.join(root, "registry.json");
  }

  async ensure(): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    try {
      await this.readFileImpl(this.filePath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "ENOENT") {
        throw error;
      }
      await this.writeAtomic({ version: 1, sources: [] });
    }
  }

  async list(): Promise<ArtifactSourceRecord[]> {
    return (await this.read()).sources.slice();
  }

  async get(sourceId: string): Promise<ArtifactSourceRecord | undefined> {
    return (await this.read()).sources.find((source) => source.sourceId === sourceId);
  }

  async upsert(input: CreateSourceInput): Promise<ArtifactSourceRecord> {
    return this.withLock(async () => {
      const data = await this.read();
      const now = new Date().toISOString();
      validateCreateInput(input);
      const aliases = normalizeAliases(input.aliases);
      assertAliasOwnership(data.sources, input.sourceId, aliases);

      const existing = data.sources.find((source) => source.sourceId === input.sourceId);
      if (existing) {
        if (existing.kind !== input.kind || existing.format !== input.format) {
          throw new ArtifactError("conflict", "sourceId kind/format cannot change after create");
        }
        const urlChanged = existing.url !== input.url;
        const updated: ArtifactSourceRecord = {
          ...existing,
          url: input.url,
          aliases,
          checkMethod: input.checkMethod,
          intervalMs: input.intervalMs,
          enabled: input.enabled,
          updatedAt: now,
          generation: existing.generation ?? 0,
          // Changing raw URL invalidates prior pointer/ETag and schedule so the
          // next sweep immediately re-downloads from the new address.
          ...(urlChanged
            ? {
                generation: (existing.generation ?? 0) + 1,
                currentDigest: undefined,
                lastEtag: undefined,
                lastSyncedAt: undefined,
                lastCheckedAt: undefined,
                lastError: undefined,
              }
            : {}),
        };
        data.sources = data.sources.map((source) =>
          source.sourceId === input.sourceId ? updated : source,
        );
        await this.writeAtomic(data);
        return updated;
      }

      const created: ArtifactSourceRecord = {
        sourceId: input.sourceId,
        kind: input.kind,
        format: input.format,
        url: input.url,
        aliases,
        checkMethod: input.checkMethod,
        intervalMs: input.intervalMs,
        enabled: input.enabled,
        generation: 0,
        createdAt: now,
        updatedAt: now,
      };
      data.sources.push(created);
      await this.writeAtomic(data);
      return created;
    });
  }

  async delete(sourceId: string): Promise<ArtifactSourceRecord> {
    return this.withLock(async () => {
      const data = await this.read();
      const index = data.sources.findIndex((source) => source.sourceId === sourceId);
      if (index < 0) {
        throw new ArtifactError("missing", `source not found: ${sourceId}`);
      }
      const [deleted] = data.sources.splice(index, 1);
      await this.writeAtomic(data);
      return deleted!;
    });
  }

  async updateSource(
    sourceId: string,
    patch: Partial<Pick<
      ArtifactSourceRecord,
      | "currentDigest"
      | "lastEtag"
      | "lastCheckedAt"
      | "lastSyncedAt"
      | "lastError"
      | "enabled"
      | "url"
      | "aliases"
      | "checkMethod"
      | "intervalMs"
    >>,
    options?: {
      /** When set, patch applies only if registry URL still equals this value (atomic CAS). */
      requireUrl?: string;
      /** When set, patch applies only if generation still matches (ABA-safe). */
      requireGeneration?: number;
    },
  ): Promise<ArtifactSourceRecord> {
    return this.withLock(async () => {
      const data = await this.read();
      const index = data.sources.findIndex((source) => source.sourceId === sourceId);
      if (index < 0) {
        throw new ArtifactError("missing", `source not found: ${sourceId}`);
      }
      const current = data.sources[index]!;
      if (options?.requireUrl !== undefined && current.url !== options.requireUrl) {
        throw new ArtifactError(
          "conflict",
          `source ${sourceId} URL changed during sync; discarding stale fetch result`,
        );
      }
      if (
        options?.requireGeneration !== undefined &&
        (current.generation ?? 0) !== options.requireGeneration
      ) {
        throw new ArtifactError(
          "conflict",
          `source ${sourceId} generation changed during sync; discarding stale fetch result`,
        );
      }
      if (patch.aliases) {
        const aliases = normalizeAliases(patch.aliases);
        assertAliasOwnership(data.sources, sourceId, aliases);
        patch = { ...patch, aliases };
      }
      const updated: ArtifactSourceRecord = {
        ...current,
        ...patch,
        updatedAt: new Date().toISOString(),
      };
      data.sources[index] = updated;
      await this.writeAtomic(data);
      return updated;
    });
  }

  private async read(): Promise<ArtifactRegistryFile> {
    await this.ensure();
    let raw: string;
    try {
      raw = await this.readFileImpl(this.filePath, "utf8") as string;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT") {
        return { version: 1, sources: [] };
      }
      throw new ArtifactError("unavailable", "failed to read artifact registry");
    }
    try {
      const parsed = JSON.parse(raw) as ArtifactRegistryFile;
      if (parsed?.version !== 1 || !Array.isArray(parsed.sources)) {
        throw new ArtifactError("unavailable", "artifact registry is malformed");
      }
      return parsed;
    } catch (error) {
      if (error instanceof ArtifactError) {
        throw error;
      }
      throw new ArtifactError("unavailable", "artifact registry JSON is invalid");
    }
  }

  private async writeAtomic(data: ArtifactRegistryFile): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    await rename(tmp, this.filePath);
  }

  private async withLock<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.lock;
    let release!: () => void;
    this.lock = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

function validateCreateInput(input: CreateSourceInput): void {
  if (!input.sourceId?.trim()) {
    throw new ArtifactError("invalid-request", "sourceId is required");
  }
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(input.sourceId)) {
    throw new ArtifactError("invalid-request", "sourceId must be 1-64 safe identifier chars");
  }
  if (input.kind !== ARTIFACT_KIND_DESIGN || input.format !== ARTIFACT_FORMAT_SKETCH) {
    throw new ArtifactError(
      "invalid-request",
      "MVP only accepts kind=design-source and format=sketch",
    );
  }
  if (!input.url?.trim()) {
    throw new ArtifactError("invalid-request", "url is required");
  }
  if (!Array.isArray(input.aliases) || input.aliases.length === 0) {
    throw new ArtifactError("invalid-request", "aliases must be a non-empty string array");
  }
  if (input.checkMethod !== "etag" && input.checkMethod !== "hash") {
    throw new ArtifactError("invalid-request", "checkMethod must be etag or hash");
  }
  if (
    !Number.isInteger(input.intervalMs) ||
    input.intervalMs < 0 ||
    (input.intervalMs > 0 && input.intervalMs < 60_000)
  ) {
    throw new ArtifactError("invalid-request", "intervalMs must be 0 or >= 60000");
  }
  if (typeof input.enabled !== "boolean") {
    throw new ArtifactError("invalid-request", "enabled must be boolean");
  }
}

function normalizeAliases(aliases: string[]): string[] {
  const normalized = [...new Set(aliases.map((alias) => canonicalizeAlias(alias)))];
  if (normalized.length === 0) {
    throw new ArtifactError("invalid-request", "aliases must resolve to at least one documentId");
  }
  return normalized;
}

function assertAliasOwnership(
  sources: ArtifactSourceRecord[],
  sourceId: string,
  aliases: string[],
): void {
  for (const alias of aliases) {
    const owner = sources.find(
      (source) => source.sourceId !== sourceId && source.aliases.includes(alias),
    );
    if (owner) {
      throw new ArtifactError(
        "conflict",
        `alias ${alias} is already owned by sourceId ${owner.sourceId}`,
      );
    }
  }
}

export function isCheckMethod(value: unknown): value is CheckMethod {
  return value === "etag" || value === "hash";
}
