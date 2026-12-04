/**
 * Unpacks an npm tarball for a skill package sync (D16).
 *
 * The tarball comes from a registry, so every entry is checked before
 * anything is written, the same idea as the `tar -tzf | grep` guard in
 * `docker/runner.Dockerfile`, but done by reading the archive here instead of
 * trusting a system `tar`:
 *
 * - only regular files and directories; symlinks, hard links and device
 *   entries reject the whole package;
 * - no absolute path, no backslash, no `..` segment;
 * - the first path component (`package/` by npm convention) is stripped, as
 *   npm itself does on install;
 * - decompressed size, file size and file count are capped, so a gzip bomb
 *   fails before it fills the disk.
 *
 * The whole archive is validated before the first write, so a rejected
 * package leaves nothing behind; after that only `mkdir` and plain file
 * writes under `destination` happen, so no entry can redirect a later write
 * outside it.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { gunzipSync } from "node:zlib";

import { SkillPackageError } from "./package.ts";

const BLOCK = 512;

export interface NpmTarballLimits {
  maxBytes: number;
  maxFiles: number;
}

export async function extractNpmTarball(tarballPath: string, destination: string, limits: NpmTarballLimits): Promise<void> {
  let archive: Buffer;
  try {
    // Headers and padding cost at most one block per file plus one per entry
    // rounding; the bound below leaves room for both.
    archive = gunzipSync(await readFile(tarballPath), { maxOutputLength: limits.maxBytes + (limits.maxFiles * 2 + 16) * BLOCK });
  } catch (error) {
    if (error instanceof RangeError || (error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") {
      throw new SkillPackageError(`npm 包解压后超过大小上限 ${limits.maxBytes} 字节`);
    }
    throw new SkillPackageError(`npm 包不是有效的 gzip 压缩包：${error instanceof Error ? error.message : String(error)}`);
  }

  const entries: Array<{ relative: string[]; directory: boolean; data?: Buffer; executable?: boolean }> = [];
  let bytes = 0;
  let files = 0;
  let pendingPath: string | undefined;
  let offset = 0;
  while (offset + BLOCK <= archive.length) {
    const header = archive.subarray(offset, offset + BLOCK);
    if (header.every((byte) => byte === 0)) break;
    verifyChecksum(header);
    const size = parseOctal(header, 124, 12);
    const type = String.fromCharCode(header[156] || 0x30);
    const dataStart = offset + BLOCK;
    const dataEnd = dataStart + size;
    if (dataEnd > archive.length) throw new SkillPackageError("npm 包已截断");
    offset = dataStart + Math.ceil(size / BLOCK) * BLOCK;
    const data = archive.subarray(dataStart, dataEnd);

    if (type === "x") {
      // PAX extended header: its `path` applies to the next entry.
      pendingPath = paxPath(data) ?? pendingPath;
      continue;
    }
    if (type === "g") continue;
    if (type === "L") {
      // GNU long name.
      pendingPath = cString(data, 0, data.length);
      continue;
    }

    const prefix = header.subarray(257, 262).toString("latin1") === "ustar" ? cString(header, 345, 155) : "";
    const name = cString(header, 0, 100);
    const entryPath = pendingPath ?? (prefix ? `${prefix}/${name}` : name);
    pendingPath = undefined;

    if (type !== "0" && type !== "7" && type !== "5") {
      const kind = type === "2" ? "符号链接" : type === "1" ? "硬链接" : "特殊文件";
      throw new SkillPackageError(`npm 包中不允许${kind}：${entryPath.slice(0, 200)}`);
    }
    const segments = safeSegments(entryPath);
    // Strip the top directory (`package/`); the top directory itself is skipped.
    const relative = segments.slice(1);
    if (relative.length === 0) continue;
    if (type === "5") {
      entries.push({ relative, directory: true });
      continue;
    }
    files += 1;
    bytes += size;
    if (files > limits.maxFiles) throw new SkillPackageError(`npm 包文件数超过上限 ${limits.maxFiles}`);
    if (bytes > limits.maxBytes) throw new SkillPackageError(`npm 包大小超过上限 ${limits.maxBytes} 字节`);
    entries.push({ relative, directory: false, data, executable: (parseOctal(header, 100, 8) & 0o111) !== 0 });
  }

  await mkdir(destination, { recursive: true });
  for (const entry of entries) {
    const target = path.join(destination, ...entry.relative);
    if (entry.directory) {
      await mkdir(target, { recursive: true });
      continue;
    }
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, entry.data!, { mode: entry.executable ? 0o755 : 0o644 });
  }
}

/** Path segments of an archive entry, rejecting anything that could leave the destination. */
function safeSegments(entryPath: string): string[] {
  if (entryPath.startsWith("/") || /^[A-Za-z]:/.test(entryPath) || entryPath.includes("\\") || entryPath.includes("\0")) {
    throw new SkillPackageError(`npm 包中有不安全的路径：${entryPath.slice(0, 200)}`);
  }
  const segments = entryPath.split("/").filter((segment) => segment !== "" && segment !== ".");
  if (segments.includes("..")) {
    throw new SkillPackageError(`npm 包中有不安全的路径：${entryPath.slice(0, 200)}`);
  }
  return segments;
}

function verifyChecksum(header: Buffer): void {
  const expected = parseOctal(header, 148, 8);
  let sum = 0;
  for (let index = 0; index < BLOCK; index += 1) {
    sum += index >= 148 && index < 156 ? 0x20 : header[index]!;
  }
  if (sum !== expected) throw new SkillPackageError("npm 包的 tar 头校验失败");
}

function parseOctal(buffer: Buffer, start: number, length: number): number {
  const text = cString(buffer, start, length).trim();
  if (text === "") return 0;
  if (!/^[0-7]+$/.test(text)) throw new SkillPackageError("npm 包的 tar 头格式不支持");
  return Number.parseInt(text, 8);
}

function cString(buffer: Buffer, start: number, length: number): string {
  const slice = buffer.subarray(start, start + length);
  const end = slice.indexOf(0);
  return slice.subarray(0, end === -1 ? slice.length : end).toString("utf8");
}

/** `<len> path=<value>\n` records; returns the last `path`. */
function paxPath(data: Buffer): string | undefined {
  let found: string | undefined;
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space === -1) break;
    const length = Number.parseInt(data.subarray(offset, space).toString("latin1"), 10);
    if (!Number.isFinite(length) || length <= 0) break;
    const record = data.subarray(space + 1, offset + length - 1).toString("utf8");
    const equals = record.indexOf("=");
    if (equals !== -1 && record.slice(0, equals) === "path") found = record.slice(equals + 1);
    offset += length;
  }
  return found;
}
