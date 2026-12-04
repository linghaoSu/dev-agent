import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  DEPENDENCY_SOURCE_MAX_LINE_CHARS,
  DEPENDENCY_SOURCE_MAX_LINES,
  dependencySourceUnit,
  dependencySourceWindow,
  readDependencySource,
} from "../apps/server/src/modules/review-view/dependency-source.ts";

/** §18.8.14 whole-file peek: what may be read from the hover cache, and how much. */
describe("dependencySourceUnit", () => {
  it("names the cache unit holding a path", () => {
    expect(dependencySourceUnit("node/7-pnpm-ab-cd/node_modules/kit/index.d.ts")).toBe("node/7-pnpm-ab-cd");
    expect(dependencySourceUnit("go/mod/example.com/dep@v1.0.0/dep.go")).toBe("go/mod");
    expect(dependencySourceUnit("go/goroot/go1.27.4/src/context/context.go")).toBe("go/goroot/go1.27.4");
  });

  it("refuses anything else: other units, climbing, absolute, empty or odd segments", () => {
    for (const bad of [
      "go/build/x.go",
      "go/state/meta.json",
      "go/goroot/go1.27.4/pkg/x.go",
      "work/view/src/a.ts",
      "node/entry",
      "node/../go/mod/x.go",
      "node/entry/../../secret",
      "go/mod/./x.go",
      "/etc/passwd",
      "node//x",
      "node\\entry\\x",
      "node/entry/a\0b",
      "",
    ]) {
      expect(dependencySourceUnit(bad), bad).toBeUndefined();
    }
  });
});

describe("readDependencySource", () => {
  let dir: string;
  let root: string;
  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "dep-source-"));
    root = path.join(dir, "cache");
    await mkdir(path.join(root, "node/e/node_modules/kit"), { recursive: true });
    await mkdir(path.join(root, "node/other/node_modules/kit"), { recursive: true });
    await writeFile(path.join(root, "node/e/node_modules/kit/a.d.ts"), `one\r\ntwo\n${"y".repeat(DEPENDENCY_SOURCE_MAX_LINE_CHARS + 5)}\n`);
    await writeFile(path.join(root, "node/e/node_modules/kit/bin.d.ts"), Buffer.from([0x61, 0x00, 0x62]));
    await writeFile(path.join(root, "node/other/node_modules/kit/b.d.ts"), "other\n");
    // A symlink to another entry: inside the cache, but out of its own unit.
    await symlink(path.join(root, "node/other/node_modules/kit/b.d.ts"), path.join(root, "node/e/node_modules/kit/cross.d.ts"));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("reads lines, CR stripped, a long line cut", async () => {
    const read = await readDependencySource(root, "node/e/node_modules/kit/a.d.ts");
    expect(read.kind).toBe("lines");
    if (read.kind !== "lines") return;
    expect(read.lines.slice(0, 2)).toEqual(["one", "two"]);
    expect(read.lines[2]).toHaveLength(DEPENDENCY_SOURCE_MAX_LINE_CHARS);
    expect(read.lines).toHaveLength(3);
  });

  it("says why it cannot: evicted, too large, binary, a directory, rejected", async () => {
    expect(await readDependencySource(root, "node/gone/node_modules/kit/a.d.ts")).toEqual({ kind: "fallback", reason: "evicted" });
    expect(await readDependencySource(root, "node/e/node_modules/kit/missing.d.ts")).toEqual({ kind: "fallback", reason: "evicted" });
    expect(await readDependencySource(root, "node/e/node_modules/kit/a.d.ts", 4)).toEqual({ kind: "fallback", reason: "too_large" });
    expect(await readDependencySource(root, "node/e/node_modules/kit/bin.d.ts")).toEqual({ kind: "fallback", reason: "unreadable" });
    expect(await readDependencySource(root, "node/e/node_modules/kit")).toEqual({ kind: "fallback", reason: "unreadable" });
    expect(await readDependencySource(root, "node/e/node_modules/kit/cross.d.ts")).toEqual({ kind: "fallback", reason: "rejected" });
    expect(await readDependencySource(root, "node/e/../other/node_modules/kit/b.d.ts")).toEqual({ kind: "fallback", reason: "rejected" });
  });
});

describe("dependencySourceWindow", () => {
  it("the whole file up to the line cap", () => {
    expect(dependencySourceWindow(30, 16, 17)).toEqual({ start: 1, end: 30 });
    expect(dependencySourceWindow(DEPENDENCY_SOURCE_MAX_LINES, 9000, 9001)).toEqual({ start: 1, end: DEPENDENCY_SOURCE_MAX_LINES });
  });

  it("past it, the cap's worth of lines with the declaration a fifth of the way down, clipped to the file", () => {
    const total = DEPENDENCY_SOURCE_MAX_LINES * 3;
    const middle = dependencySourceWindow(total, 15_000, 15_002);
    expect(middle.end - middle.start + 1).toBe(DEPENDENCY_SOURCE_MAX_LINES);
    expect(15_000 - middle.start).toBe(DEPENDENCY_SOURCE_MAX_LINES / 5);
    expect(dependencySourceWindow(total, 10, 12)).toEqual({ start: 1, end: DEPENDENCY_SOURCE_MAX_LINES });
    expect(dependencySourceWindow(total, total - 3, total)).toEqual({ start: total - DEPENDENCY_SOURCE_MAX_LINES + 1, end: total });
  });
});
