import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { ReviewViewHoverRef, ReviewViewHoverSymbol, ReviewViewHoverToken } from "../packages/shared/src/index.ts";

import { symbolsReached } from "../apps/server/src/modules/review-view/hover-index.ts";
// @ts-expect-error the extractor is a plain Node .mjs script run in the runner image.
import * as extractor from "../docker/ci-agent-hover-ts.mjs";

/** §18.8.12 type drill-down: the extractor's referenced-symbol table and the per-file closure. */

interface Result {
  head: {
    files: Record<string, { tokens: ReviewViewHoverToken[] }>;
    symbols?: Record<string, ReviewViewHoverSymbol>;
    symbolsCapped?: number;
  };
}
const { extract, hoverParts } = extractor as {
  extract: (request: unknown) => Result;
  hoverParts: (parts: Array<{ text: string; kind: string }>, rewrite: (text: string) => string) => { text: string; names: Array<{ at: number; len: number; name: string }> };
};

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const files: Record<string, string> = {
  "tsconfig.json": JSON.stringify({
    compilerOptions: { strict: true, target: "ES2022", module: "ESNext", moduleResolution: "Bundler", noEmit: true, skipLibCheck: true },
    include: ["src"],
  }),
  "src/types.ts": [
    "/** Lifecycle of a task row. Terminal states never change. */",
    'export type TaskStatus = "PENDING" | "RUNNING" | "COMPLETED";',
    "export interface ProjectRef { id: number; owner: Owner }",
    "export interface Owner { name: Account }",
    "export interface Account { login: string }",
    "export interface Task {",
    "  id: string;",
    "  status: TaskStatus;",
    "  project: ProjectRef;",
    "  helper: Missing;",
    "}",
    'export type UpdateTaskPatch = Partial<Pick<Task, "status">>;',
    "export interface Box<T> { value: T; owner: Account }",
    "export namespace A { export interface Item { a: string } }",
    "export namespace B { export interface Item { b: number } }",
    "export function pair(a: A.Item, b: B.Item): void {}",
    // §18.8.16: a chain eight levels deep, and a type no chain reaches.
    "export interface Chain1 { next: Chain2 }",
    "export interface Chain2 { next: Chain3 }",
    "export interface Chain3 { next: Chain4 }",
    "export interface Chain4 { next: Chain5 }",
    "export interface Chain5 { next: Chain6 }",
    "export interface Chain6 { next: Chain7 }",
    "export interface Chain7 { next: Chain8 }",
    "export interface Chain8 { end: string }",
    "export interface Lone { lone: true }",
    "export class TaskStore {",
    "  private rows: Task[] = [];",
    '  updateTaskIfStatus(id: string, status: Task["status"], patch: UpdateTaskPatch): Promise<Task | undefined> {',
    "    return Promise.resolve(this.rows.find((row) => row.id === id && row.status === status));",
    "  }",
    "}",
    "",
  ].join("\n"),
  "src/use.ts": [
    'import { TaskStore, pair, type Box, type Chain1, type Lone, type Task } from "./types";',
    "const store = new TaskStore();",
    "export async function run(): Promise<Task | undefined> {",
    '  const updated = await store.updateTaskIfStatus("1", "RUNNING", { status: "COMPLETED" });',
    "  const again = await store.updateTaskIfStatus(\"2\", \"RUNNING\", {});",
    '  const box: Box<string> = { value: "", owner: { login: "a" } };',
    "  pair({ a: \"\" }, { b: 1 });",
    "  return box.value ? updated : again;",
    "}",
    "export const chain: Chain1 = undefined as unknown as Chain1;",
    "export const lone: Lone = { lone: true };",
    "",
  ].join("\n"),
};

function named(text: string, refs: ReviewViewHoverRef[] | undefined): Array<[string, string | undefined]> {
  return (refs ?? []).map((ref) => [text.slice(ref.at, ref.at + ref.len), ref.id]);
}

describe("§18.8.12 extractor: type names in a hover", () => {
  let dir: string;
  let result: Result;
  const tokens = () => result.head.files["src/use.ts"]!.tokens;
  const symbols = () => result.head.symbols ?? {};
  const symbolNamed = (name: string) => Object.entries(symbols()).find(([, symbol]) => symbol.name === name);

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "hover-drill-"));
    for (const [file, content] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
      await writeFile(path.join(dir, file), content);
    }
    result = extract({ head: { dir, files: [{ path: "src/use.ts", lines: [3, 4, 5, 6, 7] }] }, fallbackTypescript: repoRoot });
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("links the owner, parameters, indexed access (its object only), the alias and generic arguments; lib types stay plain", () => {
    const call = tokens().find((token) => token.line === 4 && token.hover.startsWith("(method)"))!;
    expect(call.hover).toBe('(method) TaskStore.updateTaskIfStatus(id: string, status: Task["status"], patch: UpdateTaskPatch): Promise<Task | undefined>');
    const refs = named(call.hover, call.refs);
    expect(refs.map(([name]) => name)).toEqual(["TaskStore", "Task", "UpdateTaskPatch", "Task"]);
    expect(refs.every(([, id]) => id !== undefined)).toBe(true);
    expect(refs.map(([name]) => name)).not.toContain("Promise");
  });

  it("links an inferred type through the checker", () => {
    const updated = tokens().find((token) => token.line === 4 && token.hover.startsWith("const updated"))!;
    expect(named(updated.hover, updated.refs)).toEqual([["Task", symbolNamed("Task")![0]]]);
  });

  it("registers one symbol per declaration however often it is named, and reuses refs for the same call", () => {
    expect(Object.values(symbols()).filter((symbol) => symbol.name === "Task")).toHaveLength(1);
    const calls = tokens().filter((token) => token.hover.startsWith("(method)"));
    expect(calls).toHaveLength(2);
    expect(calls[1]!.refs).toEqual(calls[0]!.refs);
  });

  it("describes a symbol by its declaration text, doc and definition, with its own refs", () => {
    const [, task] = symbolNamed("Task")!;
    expect(task.kind).toBe("interface");
    expect(task.text.startsWith("interface Task {\n  id: string;")).toBe(true);
    // §18.8.14 the symbol's def carries the declaration's range (lines 6–11).
    expect(task.def).toEqual({ path: "src/types.ts", line: 6, col: 18, startLine: 6, endLine: 11 });
    expect(named(task.text, task.refs)).toEqual([
      ["TaskStatus", symbolNamed("TaskStatus")![0]],
      ["ProjectRef", symbolNamed("ProjectRef")![0]],
      ["Missing", undefined],
    ]);
    const [, status] = symbolNamed("TaskStatus")!;
    expect(status).toMatchObject({ kind: "type", doc: "Lifecycle of a task row.", def: { path: "src/types.ts", line: 2, startLine: 1, endLine: 2 } });
  });

  it("elides method bodies in a class's text", () => {
    const [, store] = symbolNamed("TaskStore")!;
    expect(store.text).toContain('updateTaskIfStatus(id: string, status: Task["status"], patch: UpdateTaskPatch): Promise<Task | undefined> { … }');
    expect(store.text).not.toContain("Promise.resolve");
  });

  it("leaves a declaration's type parameters plain, never 「未解析」", () => {
    const box = tokens().find((token) => token.line === 6 && token.hover.startsWith("const box"))!;
    expect(named(box.hover, box.refs).map(([name]) => name)).toEqual(["Box"]);
    const [, declaration] = symbolNamed("Box")!;
    expect(declaration.text).toBe("interface Box<T> { value: T; owner: Account }");
    expect(named(declaration.text, declaration.refs)).toEqual([["Account", symbolNamed("Account")![0]]]);
  });

  it("tells same-named types of two namespaces apart by their qualifier", () => {
    const call = tokens().find((token) => token.line === 7 && token.hover.startsWith("(alias) pair("))!;
    expect(call.hover).toBe("(alias) pair(a: A.Item, b: B.Item): void\nimport pair");
    const refs = named(call.hover, call.refs);
    expect(refs.map(([name]) => name)).toEqual(["Item", "Item"]);
    const [first, second] = refs.map(([, id]) => symbols()[id!]!);
    expect(first!.text).toBe("interface Item { a: string }");
    expect(second!.text).toBe("interface Item { b: number }");
  });

  it("follows names six levels deep (§18.8.16): Task → ProjectRef → Owner → Account", () => {
    const [ownerId] = symbolNamed("Owner")!;
    const [, project] = symbolNamed("ProjectRef")!;
    expect(named(project.text, project.refs)).toEqual([["Owner", ownerId]]);
    const [, owner] = symbolNamed("Owner")!;
    expect(named(owner.text, owner.refs)).toEqual([["Account", symbolNamed("Account")![0]]]);
  });

  describe("§18.8.16 depth", () => {
    const chainOf = (out: Result) => {
      const table = out.head.symbols ?? {};
      const byName = (name: string) => Object.entries(table).find(([, symbol]) => symbol.name === name);
      return { table, byName };
    };

    it("registers six levels: five clicks from the token's name each land on a symbol with its refs", () => {
      const out = extract({ head: { dir, files: [{ path: "src/use.ts", lines: [10] }] }, fallbackTypescript: repoRoot });
      const { byName } = chainOf(out);
      for (let level = 1; level <= 5; level += 1) {
        const [, symbol] = byName(`Chain${level}`)!;
        const [nextId] = byName(`Chain${level + 1}`)!;
        expect(named(symbol.text, symbol.refs)).toEqual([[`Chain${level + 1}`, nextId]]);
      }
      // Chain6 is the sixth level: its own names only link to symbols already in the table.
      expect(byName("Chain6")![1].refs).toBeUndefined();
      expect(byName("Chain7")).toBeUndefined();
    });

    it("can be lowered per request (refDepth)", () => {
      const out = extract({ head: { dir, files: [{ path: "src/use.ts", lines: [10] }] }, fallbackTypescript: repoRoot, refDepth: 2 });
      const { byName } = chainOf(out);
      expect(byName("Chain2")![1].refs).toBeUndefined();
      expect(byName("Chain3")).toBeUndefined();
    });

    it("fills breadth first: at the cap, a later token's first-level name wins over an earlier token's deep chain", () => {
      const out = extract({ head: { dir, files: [{ path: "src/use.ts", lines: [10, 11] }] }, fallbackTypescript: repoRoot, maxSymbols: 2 });
      const { table, byName } = chainOf(out);
      expect(Object.values(table).map((symbol) => symbol.name).sort()).toEqual(["Chain1", "Lone"]);
      expect(byName("Chain1")![1].refs).toBeUndefined();
      const lone = out.head.files["src/use.ts"]!.tokens.find((token) => token.line === 11 && token.hover.startsWith("const lone"))!;
      expect(named(lone.hover, lone.refs)).toEqual([["Lone", byName("Lone")![0]]]);
    });

    it("fills level by level across passes: a context line's second level beats an added line's third", () => {
      // Added line 10 (the chain) is hovered first; its progress line leaves Chain2 waiting at depth 2.
      // Context line 4 then meets Task, UpdateTaskPatch … at depth 1, whose names are depth 2 as well.
      const request = (over: Record<string, unknown>) => ({
        head: { dir, files: [{ path: "src/use.ts", lines: [4, 10], added: [10] }] },
        fallbackTypescript: repoRoot,
        onProgress: () => undefined,
        ...over,
      });
      const shallow = extract(request({ refDepth: 2 }));
      const names = (out: Result) => Object.values(out.head.symbols ?? {}).map((symbol) => symbol.name).sort();
      const cap = Object.keys(shallow.head.symbols ?? {}).length;
      expect(names(shallow)).toContain("ProjectRef");
      const capped = extract(request({ maxSymbols: cap }));
      expect(names(capped)).toEqual(names(shallow));
      expect(capped.head.symbolsCapped).toBeGreaterThan(0);
    });

    it("writes progress lines two levels deep and the result six deep", () => {
      const lines: Result[] = [];
      const out = extract({
        head: { dir, files: [{ path: "src/use.ts", lines: [10] }] },
        fallbackTypescript: repoRoot,
        onProgress: (partial: Result) => lines.push(JSON.parse(JSON.stringify(partial)) as Result),
      });
      expect(lines.length).toBeGreaterThan(0);
      const first = chainOf(lines[0]!);
      expect(first.byName("Chain1")![1].refs).toHaveLength(1);
      expect(first.byName("Chain2")![1].refs).toBeUndefined();
      expect(chainOf(out).byName("Chain5")![1].refs).toHaveLength(1);
    });
  });

  it("stops registering at the symbol cap and caps refs per text", async () => {
    const capped = extract({ head: { dir, files: [{ path: "src/use.ts", lines: [4] }] }, fallbackTypescript: repoRoot, maxSymbols: 2, maxRefs: 2 });
    expect(Object.keys(capped.head.symbols ?? {})).toHaveLength(2);
    expect(capped.head.symbolsCapped).toBeGreaterThan(0);
    for (const token of capped.head.files["src/use.ts"]!.tokens) expect((token.refs ?? []).length).toBeLessThanOrEqual(2);
  });
});

describe("hoverParts", () => {
  it("offsets each type-name part in the text built from rewritten parts", () => {
    const { text, names } = hoverParts(
      [
        { text: "const", kind: "keyword" },
        { text: " ", kind: "space" },
        { text: "x", kind: "localName" },
        { text: ": ", kind: "punctuation" },
        { text: "Task", kind: "interfaceName" },
        { text: " | ", kind: "punctuation" },
        { text: "Kind", kind: "aliasName" },
      ],
      (value) => value,
    );
    expect(text).toBe("const x: Task | Kind");
    expect(names).toEqual([
      { at: 9, len: 4, name: "Task" },
      { at: 16, len: 4, name: "Kind" },
    ]);
  });
});

describe("symbolsReached (per-file closure)", () => {
  const table: Record<string, ReviewViewHoverSymbol> = {
    "0": { name: "Task", kind: "interface", text: "interface Task { status: Status }", refs: [{ at: 25, len: 6, id: "1" }], def: { path: "src/types.ts", line: 6 } },
    "1": { name: "Status", kind: "type", text: "type Status = Gone", refs: [{ at: 14, len: 4, id: "9" }] },
    "2": { name: "Other", kind: "type", text: "type Other = 1" },
  };

  it("carries the symbols tokens reach, transitively, with diff fileIds on their defs", () => {
    const tokens: ReviewViewHoverToken[] = [{ line: 1, col: 1, len: 1, hover: "const x: Task", refs: [{ at: 9, len: 4, id: "0" }, { at: 0, len: 1 }] }];
    const reached = symbolsReached(tokens, table, new Map([["src/types.ts", "f-types"]]))!;
    expect(Object.keys(reached).sort()).toEqual(["0", "1"]);
    expect(reached["0"]!.def).toEqual({ path: "src/types.ts", line: 6, fileId: "f-types" });
    // A ref to an id the table lacks goes; the table itself is untouched.
    expect(reached["1"]!.refs).toEqual([]);
    expect(table["1"]!.refs).toHaveLength(1);
    // Unresolved refs (no id) stay.
    expect(tokens[0]!.refs).toEqual([{ at: 9, len: 4, id: "0" }, { at: 0, len: 1 }]);
  });

  it("is undefined for tokens without refs", () => {
    expect(symbolsReached([{ line: 1, col: 1, len: 1, hover: "x" }], table, new Map())).toBeUndefined();
  });
});
