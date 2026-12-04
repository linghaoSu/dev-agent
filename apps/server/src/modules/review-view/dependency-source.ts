import { open, realpath } from "node:fs/promises";
import path from "node:path";

import type { ReviewViewDependencyFallback } from "@ci-agent/shared";

/**
 * §18.8.14 whole-file peek of a dependency or standard library definition:
 * the file is read from the hover dependency cache
 * (`<REVIEW_VIEW_HOVER_ROOT>/cache`) at the `def.cachePath` the extractor
 * recorded. The path is never the reader's: the route takes it from the
 * view's stored index (so only files the index references can be read), and
 * it is checked again here — one of the cache's own units, no `..`, and,
 * symlinks resolved, still inside that unit.
 *
 * Units, as the cache lays them out:
 *   node/<entry>/…            a node_modules entry (pnpm's `.pnpm` store inside)
 *   go/mod/…                  GOMODCACHE (a downloaded toolchain's GOROOT too)
 *   go/goroot/<version>/src/… the standard library's copy (ci-agent-goindex)
 *
 * The cache's LRU may have removed the file since: the caller then answers
 * with the stored snippet and says why (`ReviewViewDependencyFallback`).
 */

/** Largest file read whole: past it the peek shows the stored snippet. */
export const DEPENDENCY_SOURCE_MAX_BYTES = 2 * 1024 * 1024;
/** Lines returned at once; a longer file answers this many around the declaration and loads more on scroll. */
export const DEPENDENCY_SOURCE_MAX_LINES = 10_000;
/** A longer line (a minified bundle) is cut here: the page shows 2000 characters of it and colours none. */
export const DEPENDENCY_SOURCE_MAX_LINE_CHARS = 10_000;

const SEGMENT = /^[^/\\\0]+$/;

export type DependencySourceRead =
  | { kind: "lines"; lines: string[] }
  | { kind: "fallback"; reason: Exclude<ReviewViewDependencyFallback, "not_recorded"> };

/** The unit dir (relative to the cache root) that holds `cachePath`, or undefined when it names none. */
export function dependencySourceUnit(cachePath: string): string | undefined {
  if (path.isAbsolute(cachePath) || cachePath.includes("\\")) return undefined;
  const parts = cachePath.split("/");
  if (parts.some((part) => !SEGMENT.test(part) || part === "." || part === "..")) return undefined;
  if (parts[0] === "node" && parts.length >= 3) return `node/${parts[1]}`;
  if (parts[0] === "go" && parts[1] === "mod" && parts.length >= 3) return "go/mod";
  if (parts[0] === "go" && parts[1] === "goroot" && parts[3] === "src" && parts.length >= 5) return `go/goroot/${parts[2]}`;
  return undefined;
}

/** Whether `file` is `dir` or inside it. */
function inside(dir: string, file: string): boolean {
  const rel = path.relative(dir, file);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * The file at `cachePath` under `cacheRoot`, as lines, or why it cannot be
 * shown. `rejected`: the path names no unit or leaves it (never read).
 */
export async function readDependencySource(cacheRoot: string, cachePath: string, maxBytes = DEPENDENCY_SOURCE_MAX_BYTES): Promise<DependencySourceRead> {
  const unit = dependencySourceUnit(cachePath);
  if (!unit) return { kind: "fallback", reason: "rejected" };
  let realUnit: string;
  let real: string;
  try {
    realUnit = await realpath(path.join(cacheRoot, unit));
    real = await realpath(path.join(cacheRoot, cachePath));
  } catch (error) {
    return { kind: "fallback", reason: (error as NodeJS.ErrnoException).code === "ENOENT" ? "evicted" : "unreadable" };
  }
  if (!inside(realUnit, real)) return { kind: "fallback", reason: "rejected" };
  let handle;
  try {
    handle = await open(real, "r");
  } catch (error) {
    return { kind: "fallback", reason: (error as NodeJS.ErrnoException).code === "ENOENT" ? "evicted" : "unreadable" };
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) return { kind: "fallback", reason: "unreadable" };
    if (info.size > maxBytes) return { kind: "fallback", reason: "too_large" };
    const buffer = await handle.readFile();
    if (buffer.length > maxBytes) return { kind: "fallback", reason: "too_large" };
    if (buffer.includes(0)) return { kind: "fallback", reason: "unreadable" };
    const text = buffer.toString("utf8");
    const lines = text === "" ? [] : text.split("\n");
    if (text.endsWith("\n")) lines.pop();
    return {
      kind: "lines",
      lines: lines.map((line) => {
        const bare = line.endsWith("\r") ? line.slice(0, -1) : line;
        return bare.length > DEPENDENCY_SOURCE_MAX_LINE_CHARS ? bare.slice(0, DEPENDENCY_SOURCE_MAX_LINE_CHARS) : bare;
      }),
    };
  } catch {
    return { kind: "fallback", reason: "unreadable" };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * The lines first returned of a dependency file: all of it up to
 * `DEPENDENCY_SOURCE_MAX_LINES`, else that many with the declaration a fifth
 * of the way down (the rest loads on scroll, like a repo file).
 */
export function dependencySourceWindow(totalLines: number, declStart: number, nameLine: number): { start: number; end: number } {
  if (totalLines <= DEPENDENCY_SOURCE_MAX_LINES) return { start: 1, end: totalLines };
  const anchor = Math.min(declStart, nameLine);
  const start = Math.max(1, Math.min(anchor - Math.floor(DEPENDENCY_SOURCE_MAX_LINES / 5), totalLines - DEPENDENCY_SOURCE_MAX_LINES + 1));
  return { start, end: start + DEPENDENCY_SOURCE_MAX_LINES - 1 };
}
