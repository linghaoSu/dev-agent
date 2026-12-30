/**
 * §18.5 code index: where the runner's index files live, and the queries on
 * one index. Built by `docker/ci-agent-code-index.mjs` in the hover task's
 * container (`code-index-run.ts`), stored gzipped per project and head sha:
 *
 *   <REVIEW_VIEW_HOVER_ROOT>/code-index/<projectId>/<headSha>.json.gz
 *
 * The newest file of a project is the next build's cache (the extractor keeps
 * every unchanged file's entry), so a project pays the cold build once.
 *
 * Query entry points for other features (§18.5 dependencies, graph evidence,
 * route table; §18.6 trace verification): `CodeIndexStore.load` →
 * `CodeIndex.symbolAt` / `findCallPath` / `callersOf` / `outgoing` / `incoming`.
 */
import { link, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { gunzipSync } from "node:zlib";

/** Bumped by the extractor when the file format changes; older files are ignored (and rebuilt). */
export const CODE_INDEX_VERSION = 9;

export type CodeIndexEdgeKind = "call" | "render" | "lazy" | "ref" | "member" | "value" | "type" | "impl";

export type CodeIndexSymbolKind =
  | "module"
  | "component"
  | "function"
  | "method"
  | "class"
  | "accessor"
  | "handler"
  | "value"
  | "type";

export interface CodeIndexSymbol {
  /** `path#Container.name`; `path#default` is a `.vue` component or an anonymous default export, `path#<module>` a module's top level. */
  id: string;
  kind: CodeIndexSymbolKind;
  /** 1-based lines of the declaration, inclusive. */
  line: number;
  end: number;
  /** The line of the declaration's name (the line a reader would point at). */
  nameLine?: number;
  /** The function answers 401 / 403 itself (`reply.code(403)`): a guard even without a guard-like name. */
  denies?: boolean;
}

export interface CodeIndexEdge {
  from: string;
  to: string;
  kind: CodeIndexEdgeKind;
  /** Line of the reference in `from`'s file. */
  line: number;
}

export interface CodeIndexFile {
  hash: string;
  symbols: CodeIndexSymbol[];
  edges: CodeIndexEdge[];
  /** Route fragments (§18.5 route table), opaque here. */
  routes?: unknown[];
  http?: unknown[];
  metaReads?: unknown[];
  resolvedInto?: string[];
  /** Files a member access of this file resolved through: any change to them walks this file again. */
  memberInto?: string[];
  /** Hash of the file's import / export statements. */
  shape?: string;
  /**
   * v9 (project-profile §2.5.3): uses of what this file imports from packages —
   * `spec` the import specifier, `name` the export (`Button`, `default`,
   * `Users.ListUsers` for a static member, `ListUsersRequest.pageSize` for a field).
   */
  externalRefs?: Array<{ spec: string; name: string; line: number }>;
  note?: string;
}

export interface CodeIndexData {
  version: number;
  /** Hash of the files deciding module resolution (tsconfig, package.json, lockfiles, `.d.ts`). */
  config?: string;
  files: Record<string, CodeIndexFile>;
}

/** A place in the head checkout: a repo-relative path and a 1-based line. */
export interface CodeLocation {
  path: string;
  line: number;
}

export interface CallPath {
  /** Symbol ids from the start to the end, both included. */
  symbols: string[];
  /** The edge taken at each step (`symbols.length - 1` of them). */
  edges: CodeIndexEdge[];
}

/** Edges a call path may follow by default: the ones that run code. */
export const CALL_EDGE_KINDS: readonly CodeIndexEdgeKind[] = ["call", "render", "lazy", "ref", "impl"];

export class CodeIndex {
  readonly headSha: string;
  /** An unanalyzed file can contain callers of an otherwise indexed change. */
  readonly incomplete: boolean = false;
  private readonly symbols = new Map<string, CodeIndexSymbol & { path: string }>();
  private readonly out = new Map<string, CodeIndexEdge[]>();
  private readonly into = new Map<string, CodeIndexEdge[]>();
  private readonly byPath = new Map<string, Array<CodeIndexSymbol & { path: string }>>();

  constructor(readonly data: CodeIndexData, headSha: string) {
    this.headSha = headSha;
    for (const [file, entry] of Object.entries(data.files)) {
      // A file the extractor could not analyze (no tsconfig, no Volar mapping, not in the program)
      // is listed with a `note` and nothing else: it is not covered, and must not read as "no links".
      if (!entry || entry.note) {
        this.incomplete = true;
        continue;
      }
      const list: Array<CodeIndexSymbol & { path: string }> = [];
      for (const symbol of entry.symbols) {
        const withPath = { ...symbol, path: file };
        this.symbols.set(symbol.id, withPath);
        list.push(withPath);
      }
      this.byPath.set(file, list);
      for (const edge of entry.edges) {
        push(this.out, edge.from, edge);
        push(this.into, edge.to, edge);
      }
    }
  }

  symbol(id: string): (CodeIndexSymbol & { path: string }) | undefined {
    return this.symbols.get(id);
  }

  private named?: Map<string, string[]>;

  /**
   * Ids of the symbols a reader would call `name`: the last segment of the
   * id (`Store.addLog` → `addLog`), and for a default export or a `.vue`
   * component also the file's base name (`useModelAvatar`, `AppIndex`), the
   * name it is usually imported under.
   */
  symbolsNamed(name: string): string[] {
    if (!this.named) {
      this.named = new Map();
      for (const id of this.symbols.keys()) for (const short of codeIndexNamesOf(id)) push(this.named, short, id);
    }
    return this.named.get(name) ?? [];
  }

  /**
   * Whether the file was analyzed: a non-TS/Vue file never is, nor one the
   * extractor listed with a `note` (no tsconfig, no Volar mapping). Callers
   * treat such a file as outside the index, not as one without links.
   */
  hasFile(file: string): boolean {
    return this.byPath.has(file);
  }

  /**
   * The innermost symbol whose declaration covers `line` of `file` — a line
   * at the top level of a module gives its `#<module>` (or a `.vue` file's
   * component). Undefined for a file the index does not have.
   */
  symbolAt(file: string, line: number): (CodeIndexSymbol & { path: string }) | undefined {
    return this.innermost(this.byPath.get(file) ?? [], line);
  }

  *symbolIdsInRange(file: string, start: number, end: number): Generator<string> {
    const symbols = this.byPath.get(file);
    if (!symbols) return;
    // Skip unrelated declarations once per hunk, retaining declaration order for ties.
    const candidates = start === end ? symbols : symbols.filter(s => s.line <= end && s.end >= start);
    for (let line = start; line <= end; line += 1) {
      const symbol = this.innermost(candidates, line);
      if (symbol) yield symbol.id;
    }
  }

  private innermost(symbols: Array<CodeIndexSymbol & { path: string }>, line: number) {
    let best: (CodeIndexSymbol & { path: string }) | undefined;
    for (const symbol of symbols) {
      if (line < symbol.line || line > symbol.end) continue;
      // A one-line exported declaration and its enclosing module can span
      // exactly the same lines. References point at the declaration.
      if (!best || symbol.end - symbol.line < best.end - best.line ||
          (symbol.line === best.line && symbol.end === best.end && best.kind === "module" && symbol.kind !== "module")) best = symbol;
    }
    return best;
  }

  /** Edges written on `line` of `file` (their `from` is a symbol of that file). */
  edgesAt(file: string, line: number): CodeIndexEdge[] {
    const out: CodeIndexEdge[] = [];
    for (const symbol of this.byPath.get(file) ?? []) {
      for (const edge of this.out.get(symbol.id) ?? []) if (edge.line === line) out.push(edge);
    }
    return out;
  }

  outgoing(id: string, kinds?: readonly CodeIndexEdgeKind[]): CodeIndexEdge[] {
    const edges = this.out.get(id) ?? [];
    return kinds ? edges.filter((edge) => kinds.includes(edge.kind)) : [...edges];
  }

  incoming(id: string, kinds?: readonly CodeIndexEdgeKind[]): CodeIndexEdge[] {
    const edges = this.into.get(id) ?? [];
    return kinds ? edges.filter((edge) => kinds.includes(edge.kind)) : [...edges];
  }

  /**
   * The shortest path of edges from one symbol to another (breadth first, at
   * most `maxDepth` steps), or undefined when there is none. Either end may be
   * a symbol id or a place in the code (resolved by `symbolAt`). §18.6 uses
   * it to check that a trace's steps are really connected.
   */
  findCallPath(
    from: string | CodeLocation,
    to: string | CodeLocation,
    options: {
      kinds?: readonly CodeIndexEdgeKind[];
      maxDepth?: number;
      /**
       * False: never pass *through* a module's top level or a `.vue`
       * component (`#<module>`, `X.vue#default`) — they own every
       * top-level call of their file, so two unrelated calls in one
       * component would look connected. Either end may still be one.
       */
      throughFileNodes?: boolean;
    } = {},
  ): CallPath | undefined {
    const start = typeof from === "string" ? from : this.symbolAt(from.path, from.line)?.id;
    const goal = typeof to === "string" ? to : this.symbolAt(to.path, to.line)?.id;
    if (!start || !goal) return undefined;
    if (start === goal) return { symbols: [start], edges: [] };
    const kinds = new Set(options.kinds ?? CALL_EDGE_KINDS);
    const maxDepth = options.maxDepth ?? 8;
    const previous = new Map<string, CodeIndexEdge | null>([[start, null]]);
    let frontier = [start];
    const through = options.throughFileNodes ?? true;
    for (let depth = 0; depth < maxDepth && frontier.length > 0; depth++) {
      const next: string[] = [];
      for (const node of frontier) {
        for (const edge of this.out.get(node) ?? []) {
          if (!kinds.has(edge.kind) || previous.has(edge.to)) continue;
          previous.set(edge.to, edge);
          if (edge.to === goal) return unwind(previous, goal);
          if (!through && isFileNode(edge.to)) continue;
          next.push(edge.to);
        }
      }
      frontier = next;
    }
    return undefined;
  }

  /** Symbols that reach `id` within `depth` steps backwards, with the distance. */
  callersOf(id: string, options: { depth?: number; kinds?: readonly CodeIndexEdgeKind[] } = {}): Map<string, number> {
    const kinds = new Set(options.kinds ?? ["call", "render", "ref", "impl"]);
    const depth = options.depth ?? 3;
    const seen = new Map<string, number>([[id, 0]]);
    let frontier = [id];
    for (let distance = 1; distance <= depth && frontier.length > 0; distance++) {
      const next: string[] = [];
      for (const node of frontier) {
        for (const edge of this.into.get(node) ?? []) {
          if (!kinds.has(edge.kind) || seen.has(edge.from)) continue;
          seen.set(edge.from, distance);
          next.push(edge.from);
        }
      }
      frontier = next;
    }
    seen.delete(id);
    return seen;
  }
}

/** A module's top level or a `.vue` component: the node owning a whole file's top-level code. */
export function isFileNode(id: string): boolean {
  return id.endsWith("#<module>") || id.endsWith(".vue#default");
}

/** The names a symbol id answers to (see `CodeIndex.symbolsNamed`); none for a module's top level. */
export function codeIndexNamesOf(id: string): string[] {
  const hash = id.indexOf("#");
  const file = id.slice(0, hash);
  const name = id.slice(hash + 1);
  if (name === "<module>") return [];
  const base = file.split("/").pop()!.replace(/\.[^.]+$/, "");
  if (name === "default") return ["default", base];
  // A route handler (`registerRoutes/GET /x`) has no name to call it by.
  if (name.includes("/")) return [];
  return [name.split(".").pop()!];
}

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

function unwind(previous: Map<string, CodeIndexEdge | null>, goal: string): CallPath {
  const edges: CodeIndexEdge[] = [];
  for (let edge = previous.get(goal); edge; edge = previous.get(edge.from)) edges.unshift(edge);
  return { symbols: [edges[0]!.from, ...edges.map((edge) => edge.to)], edges };
}

export interface CodeIndexStoreOptions {
  /** `<REVIEW_VIEW_HOVER_ROOT>/code-index`. */
  root: string;
  /** Files kept per project, newest first (default 10). */
  keepPerProject?: number;
  /** Cap of all index files together (default 2 GB); the least recently used go first. */
  maxBytes?: number;
}

const SHA = /^[0-9a-f]{7,64}$/i;
/** Parsed indexes kept in memory: a view's queries come in bursts. */
const MEMORY_SLOTS = 4;

export class CodeIndexStore {
  private readonly memory = new Map<string, CodeIndex>();

  constructor(private readonly options: CodeIndexStoreOptions) {}

  get root(): string {
    return this.options.root;
  }

  projectDir(projectId: number): string {
    return path.join(this.options.root, String(projectId));
  }

  file(projectId: number, headSha: string): string {
    if (!SHA.test(headSha)) throw new Error(`not a commit sha: ${headSha}`);
    return path.join(this.projectDir(projectId), `${headSha}.json.gz`);
  }

  /**
   * Whether the head has a usable index: the file exists *and* is of this
   * format version. A file left by an older version reads as missing, so the
   * next build replaces it instead of keeping it forever (!236 review).
   */
  async has(projectId: number, headSha: string): Promise<boolean> {
    if (this.memory.has(`${projectId}:${headSha}`)) return true;
    return (await this.read(this.file(projectId, headSha))) !== undefined;
  }

  /** The parsed file when it is of this format version; no side effects. */
  private async read(file: string, maxOutputLength?: number): Promise<CodeIndexData | undefined> {
    let data: CodeIndexData;
    try {
      data = JSON.parse(gunzipSync(await readFile(file), { maxOutputLength }).toString("utf8")) as CodeIndexData;
    } catch {
      return undefined;
    }
    return data.version === CODE_INDEX_VERSION && typeof data.files === "object" && data.files !== null ? data : undefined;
  }

  /** The newest index file of the project (any head): the next build's cache. */
  async latest(projectId: number): Promise<string | undefined> {
    const files = await this.listProject(projectId);
    return files[0]?.file;
  }

  /** The index of one head, or undefined when it was not built (or is of an older format). */
  async load(projectId: number, headSha: string): Promise<CodeIndex | undefined> {
    const key = `${projectId}:${headSha}`;
    const cached = this.memory.get(key);
    if (cached) {
      this.memory.delete(key);
      this.memory.set(key, cached);
      return cached;
    }
    const file = this.file(projectId, headSha);
    const data = await this.read(file);
    if (!data) return undefined;
    const now = new Date();
    await utimes(file, now, now).catch(() => undefined);
    const index = new CodeIndex(data, headSha);
    this.memory.set(key, index);
    while (this.memory.size > MEMORY_SLOTS) this.memory.delete(this.memory.keys().next().value!);
    return index;
  }

  /** Accepts a transferred index only after its complete payload validates. */
  async saveTransferred(projectId: number, headSha: string, built: string, maxOutputLength: number): Promise<boolean> {
    if (!(await this.read(built, maxOutputLength))) return false;
    await this.save(projectId, headSha, built);
    return true;
  }

  /** Publishes a verified transferred index only if no concurrent builder has already published it. */
  async publishNewTransferred(projectId: number, headSha: string, bytes: Buffer, maxOutputLength: number): Promise<CodeIndex | undefined> {
    const destination = this.file(projectId, headSha);
    const project = this.projectDir(projectId);
    await mkdir(project, { recursive: true });
    const stage = await mkdtemp(path.join(project, ".transfer-"));
    try {
      const built = path.join(stage, "index.json.gz");
      await writeFile(built, bytes, { flag: "wx", mode: 0o600 });
      const data = await this.read(built, maxOutputLength);
      if (!data) return undefined;
      try {
        await link(built, destination);
        await this.prune(projectId);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      return new CodeIndex(data, headSha);
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  }

  /** Moves a freshly built file into place, then prunes. */
  async save(projectId: number, headSha: string, built: string): Promise<void> {
    await mkdir(this.projectDir(projectId), { recursive: true });
    await rename(built, this.file(projectId, headSha));
    this.memory.delete(`${projectId}:${headSha}`);
    await this.prune(projectId);
  }

  /** Keeps the newest `keepPerProject` files of the project and the whole store under `maxBytes`. */
  async prune(projectId?: number): Promise<void> {
    const keep = this.options.keepPerProject ?? 10;
    if (projectId !== undefined) {
      for (const stale of (await this.listProject(projectId)).slice(keep)) await rm(stale.file, { force: true });
    }
    const maxBytes = this.options.maxBytes ?? 2 * 1024 ** 3;
    const all = (await this.listAll()).sort((left, right) => right.mtimeMs - left.mtimeMs);
    let total = 0;
    for (const entry of all) {
      total += entry.size;
      if (total > maxBytes) await rm(entry.file, { force: true });
    }
  }

  private async listProject(projectId: number): Promise<Array<{ file: string; size: number; mtimeMs: number }>> {
    const dir = this.projectDir(projectId);
    const names = await readdir(dir).catch(() => [] as string[]);
    const out: Array<{ file: string; size: number; mtimeMs: number }> = [];
    for (const name of names) {
      if (!name.endsWith(".json.gz")) continue;
      const file = path.join(dir, name);
      const info = await stat(file).catch(() => undefined);
      if (info?.isFile()) out.push({ file, size: info.size, mtimeMs: info.mtimeMs });
    }
    return out.sort((left, right) => right.mtimeMs - left.mtimeMs);
  }

  private async listAll(): Promise<Array<{ file: string; size: number; mtimeMs: number }>> {
    const projects = await readdir(this.options.root).catch(() => [] as string[]);
    const out: Array<{ file: string; size: number; mtimeMs: number }> = [];
    for (const name of projects) {
      if (!/^\d+$/.test(name)) continue;
      out.push(...(await this.listProject(Number(name))));
    }
    return out;
  }
}

const stores = new Map<string, CodeIndexStore>();

/**
 * The deployment's index store (one per root, shared by the hover task that
 * builds and the features that query), or undefined when code indexing is
 * off — hover types off included, since the index is built in their task.
 */
export function codeIndexStoreFor(
  hover: { enabled: boolean; root: string; codeIndexEnabled: boolean; codeIndexMaxBytes: number } | undefined,
): CodeIndexStore | undefined {
  if (!hover?.enabled || !hover.codeIndexEnabled) return undefined;
  return sharedCodeIndexStore(path.join(hover.root, "code-index"), hover.codeIndexMaxBytes);
}

/** One store per root: the task that builds and the features that query share it (and its memory slots). */
export function sharedCodeIndexStore(root: string, maxBytes: number): CodeIndexStore {
  let store = stores.get(root);
  if (!store) {
    store = new CodeIndexStore({ root, maxBytes });
    stores.set(root, store);
  }
  return store;
}
