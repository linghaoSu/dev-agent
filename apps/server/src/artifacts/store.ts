import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, open, readdir, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import type { Readable } from "node:stream";

import {
  ArtifactError,
  formatSha256Digest,
  stripSha256Prefix,
} from "./types.ts";

const TEMPORARY_BLOB_PREFIX = ".tmp-";

export interface TemporaryBlobFile {
  name: string;
  path: string;
  size: number;
}

export class ArtifactBlobStore {
  readonly blobsDir: string;

  constructor(root: string) {
    this.blobsDir = path.join(root, "blobs");
  }

  async ensure(): Promise<void> {
    await mkdir(this.blobsDir, { recursive: true });
  }

  /**
   * Partial downloads named `.tmp-*` are only unlinked by publishFromStream's
   * catch handler, so SIGKILL / OOM / host reboot leaves them behind. They never
   * match the content-addressed blob name, so without an explicit sweep they are
   * invisible to `list()` and to GC and accumulate without bound.
   */
  async listTemporary(): Promise<TemporaryBlobFile[]> {
    await this.ensure();
    const entries = await readdir(this.blobsDir, { withFileTypes: true });
    const temporaries: TemporaryBlobFile[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.startsWith(TEMPORARY_BLOB_PREFIX)) {
        continue;
      }
      const filePath = path.join(this.blobsDir, entry.name);
      let size = 0;
      try {
        size = (await stat(filePath)).size;
      } catch (error) {
        if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
          continue;
        }
        throw error;
      }
      temporaries.push({ name: entry.name, path: filePath, size });
    }
    temporaries.sort((a, b) => a.name.localeCompare(b.name));
    return temporaries;
  }

  async deleteTemporary(name: string): Promise<boolean> {
    if (!name.startsWith(TEMPORARY_BLOB_PREFIX) || name.includes("/") || name.includes("\\")) {
      throw new ArtifactError("invalid-request", "not a temporary artifact blob name");
    }
    try {
      await unlink(path.join(this.blobsDir, name));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
        return false;
      }
      throw error;
    }
  }

  /**
   * Drop every leftover partial download. Safe at service init: the single
   * Server writer has no publish in flight before startup completes.
   */
  async sweepTemporary(): Promise<{ count: number; bytes: number }> {
    const temporaries = await this.listTemporary();
    let count = 0;
    let bytes = 0;
    for (const temporary of temporaries) {
      if (await this.deleteTemporary(temporary.name)) {
        count += 1;
        bytes += temporary.size;
      }
    }
    return { count, bytes };
  }

  blobPath(digest: string): string {
    const hex = stripSha256Prefix(digest);
    return path.join(this.blobsDir, `sha256-${hex}.sketch`);
  }

  async has(digest: string): Promise<boolean> {
    try {
      const info = await stat(this.blobPath(digest));
      return info.isFile();
    } catch {
      return false;
    }
  }

  async size(digest: string): Promise<number> {
    const info = await stat(this.blobPath(digest));
    return info.size;
  }

  async list(): Promise<Array<{ digest: string; size: number }>> {
    await this.ensure();
    const entries = await readdir(this.blobsDir, { withFileTypes: true });
    const blobs: Array<{ digest: string; size: number }> = [];
    for (const entry of entries) {
      if (!entry.isFile()) {
        continue;
      }
      const match = /^sha256-([0-9a-f]{64})\.sketch$/i.exec(entry.name);
      if (!match) {
        continue;
      }
      const digest = formatSha256Digest(match[1]!.toLowerCase());
      blobs.push({ digest, size: await this.size(digest) });
    }
    blobs.sort((a, b) => a.digest.localeCompare(b.digest));
    return blobs;
  }

  async delete(digest: string): Promise<boolean> {
    try {
      await unlink(this.blobPath(digest));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
        return false;
      }
      throw error;
    }
  }

  /**
   * Stream body to a temp file, compute SHA256, optionally verify zip magic,
   * then atomically publish as a content-addressed blob.
   * Returns digest `sha256:<hex>` and size.
   */
  async publishFromStream(
    body: Readable,
    options: { expectedDigest?: string } = {},
  ): Promise<{ digest: string; size: number }> {
    await this.ensure();
    const tmp = path.join(
      this.blobsDir,
      `.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    );
    const hash = createHash("sha256");
    let size = 0;
    let magic: Buffer | undefined;

    try {
      const handle = await open(tmp, "w");
      try {
        for await (const chunk of body) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          size += buf.length;
          if (!magic) {
            magic = buf.subarray(0, Math.min(4, buf.length));
          } else if (magic.length < 4) {
            magic = Buffer.concat([magic, buf.subarray(0, 4 - magic.length)]);
          }
          hash.update(buf);
          let offset = 0;
          while (offset < buf.length) {
            const { bytesWritten } = await handle.write(buf, offset, buf.length - offset);
            if (!bytesWritten) {
              throw new ArtifactError("unavailable", "short write while publishing artifact blob");
            }
            offset += bytesWritten;
          }
        }
      } finally {
        await handle.close();
      }

      // Format check: optional zip/PK magic (Sketch packages are zip). Empty file rejected.
      if (size === 0) {
        throw new ArtifactError("invalid-request", "artifact body is empty");
      }
      if (magic && magic.length >= 2) {
        const isZip = magic[0] === 0x50 && magic[1] === 0x4b;
        if (!isZip) {
          throw new ArtifactError("invalid-request", "artifact does not look like a zip/sketch package");
        }
      }

      const digest = formatSha256Digest(hash.digest("hex"));
      if (options.expectedDigest && options.expectedDigest !== digest) {
        throw new ArtifactError(
          "invalid-request",
          "downloaded content digest does not match expected",
        );
      }

      const destination = this.blobPath(digest);
      if (await this.has(digest)) {
        await unlink(tmp).catch(() => undefined);
        return { digest, size: await this.size(digest) };
      }
      await rename(tmp, destination);
      return { digest, size };
    } catch (error) {
      await unlink(tmp).catch(() => undefined);
      throw error;
    }
  }

  async publishFromBuffer(
    buffer: Buffer,
    options: { expectedDigest?: string } = {},
  ): Promise<{ digest: string; size: number }> {
    const { Readable } = await import("node:stream");
    return this.publishFromStream(Readable.from(buffer), options);
  }

  /** Copy an existing file into the store (used by tests). */
  async publishFile(
    filePath: string,
    options: { expectedDigest?: string } = {},
  ): Promise<{ digest: string; size: number }> {
    const { createReadStream: rs } = await import("node:fs");
    return this.publishFromStream(rs(filePath), options);
  }
}

export async function streamToFileWithHash(
  source: Readable,
  destination: string,
): Promise<{ digest: string; size: number }> {
  const hash = createHash("sha256");
  let size = 0;
  const out = createWriteStream(destination);
  try {
    await pipeline(
      source,
      async function* (iterable) {
        for await (const chunk of iterable) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          size += buf.length;
          hash.update(buf);
          yield buf;
        }
      },
      out,
    );
  } catch (error) {
    await unlink(destination).catch(() => undefined);
    throw error;
  }
  return { digest: formatSha256Digest(hash.digest("hex")), size };
}
