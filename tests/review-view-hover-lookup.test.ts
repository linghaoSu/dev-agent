import { spawn } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

// @ts-expect-error the extractor is a plain Node .mjs script run in the runner image.
import * as extractor from "../docker/ci-agent-hover-ts.mjs";

/**
 * §18.8.19 the TS extractor's serve mode: quick info (with the drill-down
 * table) and references at any position of a checkout file or a dependency
 * file, and the NDJSON loop the server's sessions talk to.
 */

interface Answer {
  status: string;
  reason?: string;
  token?: { line: number; col: number; len: number; hover: string; doc?: string; def?: { path: string; line: number; col?: number; external?: string; cachePath?: string } };
  symbols?: Record<string, { name: string; text: string }>;
  set?: { total: number; refs: Array<{ path: string; line: number }> };
}
const { createLookup } = extractor as { createLookup: (init: unknown) => { handle: (request: unknown) => Answer } };

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const options = { strict: true, target: "ES2022", module: "ESNext", moduleResolution: "Bundler", noEmit: true, skipLibCheck: true };

const files: Record<string, string> = {
  "tsconfig.json": JSON.stringify({ compilerOptions: options, include: ["src"] }),
  "src/use.ts": [
    'import { highlight, type Theme } from "kit";', // 1
    'export const theme: Theme = { name: "x", settings: [] };', // 2
    'export const html = highlight("code", theme);', // 3
    "",
  ].join("\n"),
  "src/other.ts": ['import { highlight } from "kit";', 'export const again = highlight("y", { name: "z", settings: [] });', ""].join("\n"),
  "node_modules/kit/package.json": JSON.stringify({ name: "kit", version: "1.0.0", types: "index.d.ts" }),
  "node_modules/kit/index.d.ts": [
    "/** A colour theme. */", // 1
    "export interface Theme {", // 2
    "  name: string;", // 3
    "  settings: Setting[];", // 4
    "}", // 5
    "/** One rule. */", // 6
    "export interface Setting {", // 7
    "  scope?: string;", // 8
    "  style: Style;", // 9
    "}", // 10
    "export interface Style { font: Font }", // 11
    "export interface Font { weight: Weight }", // 12
    "export interface Weight { value: Level }", // 13
    "export interface Level { n: number }", // 14
    "/** Highlights code. */", // 15
    "export declare function highlight(code: string, theme: Theme): string;", // 16
    "",
  ].join("\n"),
};

describe("§18.8.19 extractor serve mode", () => {
  let dir: string;
  let lookup: { handle: (request: unknown) => Answer };

  beforeAll(async () => {
    dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "hover-lookup-")));
    for (const [file, content] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
      await writeFile(path.join(dir, file), content);
    }
    lookup = createLookup({ dir, fallbackTypescript: repoRoot, cacheRoot: dir });
  }, 60_000);

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("answers quick info at any position of a checkout file, with its def and drill-down table", () => {
    const answer = lookup.handle({ kind: "quickinfo", file: path.join(dir, "src/use.ts"), line: 3, col: 21 });
    expect(answer.status).toBe("ready");
    expect(answer.token).toMatchObject({ line: 3, col: 21, len: 9, doc: "Highlights code." });
    expect(answer.token!.hover).toContain("highlight(code: string, theme: Theme): string");
    expect(answer.token!.def).toMatchObject({ path: "index.d.ts", line: 16, external: "kit@1.0.0", cachePath: "node_modules/kit/index.d.ts" });
    const theme = Object.values(answer.symbols ?? {}).find((symbol) => symbol.name === "Theme");
    expect(theme?.text).toContain("settings: Setting[]");
  });

  it("answers inside a dependency file (asked in the project of `from`), and drills past six levels by asking again", () => {
    const file = path.join(dir, "node_modules/kit/index.d.ts");
    const type = lookup.handle({ kind: "quickinfo", file, from: "src/use.ts", line: 4, col: 13 });
    expect(type.token!.hover).toContain("interface Setting");
    expect(type.token!.def).toMatchObject({ path: "index.d.ts", line: 7, external: "kit@1.0.0" });
    // A property's card names its type: that name drills, level after level.
    const setting = lookup.handle({ kind: "quickinfo", file, from: "src/use.ts", line: 4, col: 3 });
    expect(setting.status).toBe("ready");
    expect(setting.token!.hover).toContain("settings: Setting[]");
    const names = Object.values(setting.symbols ?? {}).map((symbol) => symbol.name);
    expect(names).toEqual(expect.arrayContaining(["Style", "Font", "Weight", "Level"]));
    const level = lookup.handle({ kind: "quickinfo", file, from: "src/use.ts", line: 14, col: 18 });
    expect(level.token!.hover).toContain("interface Level");
  });

  it("answers none off an identifier, and references of the definition at a position", () => {
    expect(lookup.handle({ kind: "quickinfo", file: path.join(dir, "src/use.ts"), line: 3, col: 1 }).status).toBe("none");
    const refs = lookup.handle({ kind: "references", file: path.join(dir, "node_modules/kit/index.d.ts"), from: "src/use.ts", line: 16, col: 25 });
    expect(refs.status).toBe("ready");
    expect(refs.set!.refs.map((ref) => `${ref.path}:${ref.line}`).sort()).toEqual(["src/other.ts:1", "src/other.ts:2", "src/use.ts:1", "src/use.ts:3"]);
  });

  it("serves NDJSON: a ready line, then one answer per request, matched by id", async () => {
    const init = path.join(dir, "init.json");
    await writeFile(init, JSON.stringify({ dir, fallbackTypescript: repoRoot, cacheRoot: dir }));
    const child = spawn(process.execPath, [path.join(repoRoot, "docker/ci-agent-hover-ts.mjs"), "--serve", init], { stdio: ["pipe", "pipe", "inherit"] });
    const iterator = createInterface({ input: child.stdout! })[Symbol.asyncIterator]();
    const next = async () => JSON.parse((await iterator.next()).value as string) as Record<string, unknown>;
    try {
      expect(await next()).toMatchObject({ ready: true });
      child.stdin!.write(`${JSON.stringify({ id: 7, kind: "quickinfo", file: path.join(dir, "src/use.ts"), line: 2, col: 21 })}\n`);
      expect(await next()).toMatchObject({ id: 7, status: "ready", token: { hover: expect.stringContaining("interface Theme") } });
      child.stdin!.write("not json\n");
      child.stdin!.write(`${JSON.stringify({ id: 8, kind: "bogus" })}\n`);
      expect(await next()).toMatchObject({ id: 8, status: "unavailable" });
    } finally {
      child.kill();
    }
  }, 60_000);
});
