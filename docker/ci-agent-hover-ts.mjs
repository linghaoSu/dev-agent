#!/usr/bin/env node
/**
 * §18.8 TypeScript hover / diagnostics extractor, run by the server in a
 * throwaway runner container at the MR_REVIEW_VIEW prepare stage
 * (apps/server/src/review-view-hover.ts). Not an agent tool.
 *
 *   node ci-agent-hover-ts.mjs <request.json>   → result JSON on stdout
 *
 *   node ci-agent-hover-ts.mjs --serve <init.json> → §18.8.19 lookups, NDJSON in / out (see `createLookup`)
 *
 * Request:
 *   {
 *     head: { dir, files: [{ path, lines: number[], added?: number[], full?: true }] },  // lines: new-side lines the diff shows
 *                                                        // full: the file's other lines too, last (§18.8.17)
 *     base?: { dir, files: [{ path, as, lines? }] },        // base path → head path (renames); lines: deleted lines (§18.8.15)
 *     maxTokensPerFile?: number,
 *     fullMaxLines?: number,                                // §18.8.17 a `full` file longer than this gets its diff lines only (5000)
 *     rewrite?: [{ from, to }],                             // extra absolute prefixes to strip (cache dirs)
 *     fallbackTypescript?: string,                          // dir whose node_modules holds the bundled TS
 *     budgetMs?: number,                                    // hover deadline, from the extractor's start
 *     diagnostics?: boolean,                                // false: hovers only (§18.8.5 follow-up pass)
 *     symbolIdPrefix?: string,                              // keeps a follow-up pass's symbol ids apart from the first's
 *     progress?: boolean,                                   // CLI: NDJSON `{"progress":pass,"result":…}` lines before the result (§18.8.5)
 *     maxSymbols?, maxRefs?,                                // §18.8.12 caps
 *     maxSnippets?, maxSnippetBytes?,                       // §18.8.14 caps per run (400, 512 KB)
 *     maxLinesPerSnippet?, maxBytesPerSnippet?              // §18.8.14 caps per snippet (40, 4 KB)
 *     cacheRoot?: string,                                   // §18.8.14 the hover cache root (`<REVIEW_VIEW_HOVER_ROOT>/cache`)
 *     references?: { budgetMs?, maxSymbols?, perSymbolMs?, maxPerSymbol?, skip?: string[] },  // §18.8.18 the references pass
 *   }
 *
 * §18.8.18: with `references`, a fourth pass after the hovers looks up who
 * uses each definition the head's tokens reach (`findReferences`, on every
 * project of the checkout that holds the definition's file, at most four),
 * into `head.references` keyed by `referenceKeyOf(def)`; what it left out
 * goes to `head.referencesSkipped` (`budget` / `too_many` / `lib_global` /
 * `error`), and the projects searched to `head.referencesScope`.
 *
 * §18.8.14: every `def` carries `startLine` / `endLine`, the declaration's
 * whole range (doc comment and decorators included); a dependency's or TS
 * lib's `def` also carries `snippet`, the key of its declaration text in
 * `head.snippets`. When the file lies inside `cacheRoot` (a cached
 * node_modules entry, symlinks resolved), the def also carries `cachePath`,
 * its path relative to `cacheRoot`, from which the server reads the whole
 * file for the peek while the entry lasts.
 *
 * Uses the repo's own `typescript` (the "workspace version" an IDE uses) and
 * its tsconfig; falls back to the bundled one. The repo's code is never run:
 * only `typescript` (and for Vue, `@vue/language-core` with Volar) is loaded,
 * and the container has no network.
 *
 * Vue (§18.8 Vue phase): when the request has a `.vue` file, each side wraps
 * its services with Volar the way `@vue/typescript-plugin` does (the IDE's
 * hybrid mode), using the repo's own `@vue/language-core` (directly, or the
 * one its `vue-tsc` brings). Positions are mapped back to the SFC by Volar.
 *
 * Budget (§18.8.8 risk 6): hovers on added lines first, then the context
 * lines while `budgetMs` lasts; what is left is reported in `head.skipped`.
 * §18.8.15: the deleted lines come third, on the base side's own services
 * (its diagnostics already taken), into `base.files` keyed by the head path;
 * what the budget leaves is `base.skipped`. Both list, per file, the lines
 * that still have unasked identifiers (`lines`), so the server can ask a
 * follow-up run for exactly those (§18.8.5) with `diagnostics: false`.
 * §18.8.17: a `full` file's other lines (the unchanged ones outside every
 * hunk) come fourth, after a `{"progress":"diff"}` line, until the same
 * deadline; what is left is counted in `head.skipped.unchanged` and never
 * listed in `lines` (the follow-up run is for diff lines only). `head.full`
 * says this extractor knew `full`; `head.unchangedOmitted` lists the files
 * whose other lines were not asked (too long), and a file cut at
 * `maxTokensPerFile` in that pass is `unchangedTruncated` (its diff lines,
 * asked first, are whole).
 *
 * Order matters (§18.8.8 risk 4): a quick-info call on a JSX tag name before
 * getSemanticDiagnostics leaves the checker reporting a spurious
 * "Cannot find name 'button'". Each side's diagnostics are taken before any
 * hover on that service.
 */
import { existsSync, readdirSync, readFileSync, realpathSync, writeSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

export const MAX_HOVER_CHARS = 1000;
const MAX_DOC_CHARS = 300;
const DEFAULT_MAX_TOKENS_PER_FILE = 5000;
/** §18.8.17 `fullMaxLines` default: past it a file gets its diff lines only. */
const DEFAULT_FULL_MAX_LINES = 5000;
/** Every line (§18.8.17 a `full` file). */
const ALL_LINES = { has: () => true };

/** Loads `typescript` from the repo, else from the bundled fallback. */
export function loadTypescript(dir, fallbackDir) {
  const candidates = dir ? [{ from: "repo", base: dir }] : [];
  if (fallbackDir) candidates.push({ from: "bundled", base: fallbackDir });
  for (const candidate of candidates) {
    try {
      const require = createRequire(join(candidate.base, "package.json"));
      const ts = require("typescript");
      if (typeof ts.createLanguageService === "function") return { ts, from: candidate.from };
    } catch {
      // next candidate
    }
  }
  return undefined;
}

/**
 * The repo's `@vue/language-core` and the `@volar/*` it was built against:
 * a direct dependency, else the one `vue-tsc` (or `@vue/typescript-plugin`)
 * brings — pnpm does not hoist it. Only the 2.1+ / 3.x API shape is driven.
 */
export function loadVue(dir) {
  const root = createRequire(join(dir, "package.json"));
  let unsupported;
  for (const via of [undefined, "vue-tsc", "@vue/typescript-plugin"]) {
    try {
      const require = via ? createRequire(root.resolve(`${via}/package.json`)) : root;
      const corePackage = require.resolve("@vue/language-core/package.json");
      const fromCore = createRequire(corePackage);
      const core = fromCore(dirname(corePackage));
      const version = JSON.parse(readFileSync(corePackage, "utf8")).version;
      if (typeof core.createParsedCommandLine !== "function" || core.createVueLanguagePlugin?.length !== 4) {
        unsupported = version;
        continue;
      }
      // @volar/typescript is a dependency of vue-tsc (and the plugin), not of @vue/language-core.
      const volarTs = [require, fromCore].map((from) => {
        try {
          return from("@volar/typescript");
        } catch {
          return undefined;
        }
      }).find(Boolean);
      if (!volarTs) continue;
      return { core, volarTs, volarCore: fromCore("@volar/language-core"), version };
    } catch {
      // next candidate
    }
  }
  return unsupported ? { unsupported } : undefined;
}

/** The doc comment's first sentence, whitespace collapsed. */
export function firstSentence(text) {
  const flat = String(text).replace(/\s+/g, " ").trim();
  // A CJK full stop ends a sentence by itself; a Latin one needs a space or the end after it ("e.g.", "v1.2").
  const end = flat.search(/[。！？]|[.!?](\s|$)/);
  return (end >= 0 ? flat.slice(0, end + 1) : flat).slice(0, MAX_DOC_CHARS);
}

/**
 * Turns absolute runner paths into what the page may show (§18.8.8 risk 8):
 * the checkout prefix goes, a dependency path keeps only `node_modules/…`.
 */
export function makePathRewriter(prefixes) {
  const ordered = [...new Set(prefixes.filter(Boolean).map((prefix) => prefix.replace(/\/+$/, "")))]
    .sort((a, b) => b.length - a.length);
  return (text) => {
    let out = String(text);
    for (const prefix of ordered) out = out.split(prefix + "/").join("").split(prefix).join(".");
    // pnpm's virtual store: node_modules/.pnpm/pkg@1.0.0/node_modules/pkg/x.d.ts → node_modules/pkg/x.d.ts
    return out.replace(/(?:[^\s"'`()]*\/)?node_modules\/\.pnpm\/[^/\s"'`]+\/node_modules\//g, "node_modules/");
  };
}

/** `…/node_modules/@scope/name/dist/x.d.ts` → `{ name: "@scope/name", root, inner: "dist/x.d.ts" }`. */
export function packageOfPath(file) {
  const marker = `${sep}node_modules${sep}`;
  const at = file.lastIndexOf(marker);
  if (at < 0) return undefined;
  const rest = file.slice(at + marker.length).split(sep);
  const nameParts = rest[0]?.startsWith("@") ? rest.slice(0, 2) : rest.slice(0, 1);
  if (nameParts.length === 0 || !nameParts.at(-1)) return undefined;
  const name = nameParts.join("/");
  const root = file.slice(0, at + marker.length) + nameParts.join(sep);
  return { name, root, inner: rest.slice(nameParts.length).join("/") };
}

function packageVersion(root) {
  try {
    return JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
  } catch {
    return undefined;
  }
}

function lineIndex(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1);
  return starts;
}

function positionOf(starts, pos) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= pos) lo = mid;
    else hi = mid - 1;
  }
  return { line: lo + 1, col: pos - starts[lo] + 1 };
}

/** TypeScript may enumerate parent directories through include or extends. Each
 * AX snapshot exposes only its own tree and the bundled compiler's libraries. */
function snapshotSystem(ts, root, followWorkspaceDependencyLinks = false) {
  const { sys } = ts;
  const lib = dirname(ts.getDefaultLibFilePath({}));
  const absolute = (path) => resolve(root, path);
  const inside = (path) => path === root || path.startsWith(root + sep);
  const allowed = (path) => inside(path) || (dirname(path) === lib && /^lib(?:\.[\w-]+)*\.d\.ts$/.test(path.slice(lib.length + 1)));
  const allowedFile = (path) => allowed(path) && (!followWorkspaceDependencyLinks || allowed(sys.realpath(path)));
  const entries = (path) => {
    const dir = absolute(path);
    if (!inside(dir)) {
      // TypeScript starts some include globs above the current snapshot.
      // Offer only the path back to this side, without enumerating the parent.
      const prefix = dir.endsWith(sep) ? dir : dir + sep;
      return { files: [], directories: root.startsWith(prefix) ? [root.slice(prefix.length).split(sep)[0]] : [] };
    }
    try {
      if (followWorkspaceDependencyLinks && !inside(sys.realpath(dir))) return { files: [], directories: [] };
      const files = [], directories = [];
      for (const item of readdirSync(dir, { withFileTypes: true })) {
        if (item.isFile()) files.push(item.name);
        else if (item.isDirectory()) directories.push(item.name);
      }
      return { files, directories };
    } catch {
      return { files: [], directories: [] };
    }
  };
  return {
    ...sys,
    fileExists: (path) => allowedFile(absolute(path)) && sys.fileExists(absolute(path)),
    readFile: (path) => allowedFile(absolute(path)) ? sys.readFile(absolute(path)) : undefined,
    directoryExists: (path) => (inside(absolute(path)) || absolute(path) === lib) && sys.directoryExists(absolute(path))
      && (!followWorkspaceDependencyLinks || inside(sys.realpath(absolute(path))) || sys.realpath(absolute(path)) === lib),
    getDirectories: (path) => entries(path).directories,
    realpath: (path) => allowedFile(absolute(path)) ? sys.realpath(absolute(path)) : absolute(path),
    readDirectory: (path, extensions, excludes, includes, depth) => inside(absolute(path))
      ? ts.matchFiles(absolute(path), extensions, excludes, includes, sys.useCaseSensitiveFileNames, root, depth, entries, absolute)
      : [],
  };
}

/**
 * A native workspace uses the compiler image's Volar. Read project tsconfig
 * data, including extends, without loading plugins or package entry points.
 */
export function parseNativeVueConfig(ts, core, sys, configPath, vueTarget) {
  let requiresPlugin = false;
  let invalid = false;
  const host = {
    ...sys, writeFile: undefined,
    readFile(path) {
      const content = sys.readFile(path);
      if (content === undefined || path.endsWith("/package.json")) return content;
      const read = ts.parseConfigFileTextToJson(path, content);
      if (read.error || !read.config || typeof read.config !== "object" || Array.isArray(read.config)) {
        invalid = true;
        return undefined;
      }
      const options = read.config.vueCompilerOptions ?? {};
      if (options.plugins !== undefined && (!Array.isArray(options.plugins) || options.plugins.length !== 0)) requiresPlugin = true;
      // Explicit target also keeps Volar from resolving runtime package entries.
      const target = typeof options.target === "number" && Number.isFinite(options.target) ? options.target : vueTarget;
      return JSON.stringify({ ...read.config, vueCompilerOptions: { ...options, target, plugins: [] } });
    },
  };
  const parsed = core.createParsedCommandLine(ts, host, configPath);
  if (requiresPlugin) throw new Error("原生 Vue 类型信息不支持项目加载自定义语言服务插件");
  if (invalid) throw new Error("原生 Vue 类型信息无法解析项目的 TypeScript 配置");
  return parsed;
}

/**
 * One side of the MR (head or base): its own TypeScript, project discovery
 * by nearest tsconfig.json (following solution-style references), and one
 * LanguageService per project.
 */
export class Side {
  constructor(dir, fallbackDir, wantVue = false, bundledOnly = false, nativeVueWorkspace = false, nativeVueProbe, optionalVueTarget = false) {
    this.dir = realpathSync(dir);
    const loaded = loadTypescript(bundledOnly || nativeVueWorkspace ? undefined : this.dir, fallbackDir);
    if (!loaded) throw new Error("找不到 typescript");
    this.ts = loaded.ts;
    this.tsFrom = loaded.from;
    this.sys = bundledOnly || nativeVueWorkspace ? snapshotSystem(this.ts, this.dir, nativeVueWorkspace) : this.ts.sys;
    this.nativeVueWorkspace = nativeVueWorkspace;
    this.bundledOnly = bundledOnly;
    this.parsed = new Map();
    this.services = new Map();
    this.languages = new Map();
    this.lineStarts = new Map();
    this.texts = new Map();
    this.parsedFiles = new Map();
    /** §18.8.14 dependency snippets, set on the head side only (see `extract`). */
    this.snippets = undefined;
    /** §18.8.18 when set, the services' host cancels any request running past it (`findReferences` per definition). */
    this.cancelAt = Infinity;
    this.cancellation = { isCancellationRequested: () => Date.now() > this.cancelAt };
    /** Volar, when the request has `.vue` files and the repo brings it; `vueProblem` says why not otherwise. */
    this.vue = undefined;
    if (wantVue && !bundledOnly) {
      const vue = loadVue(nativeVueWorkspace ? fallbackDir : this.dir);
      if (nativeVueWorkspace) {
        this.vueTarget = this.nativeVueTarget(nativeVueProbe ? dirname(this.abs(nativeVueProbe)) : this.dir);
        if (optionalVueTarget && this.vueTarget === undefined && vue?.core) {
          this.vueProblem = "旧版本未安装可用的 Vue 依赖";
          return;
        }
        if (this.vueTarget === undefined || !vue?.core) throw new Error("原生 Vue 类型信息需要已准备的 Vue 工作区和固定工具链");
      }
      if (vue?.core) this.vue = vue;
      else this.vueProblem = vue?.unsupported
        ? `不支持的 @vue/language-core 版本 ${vue.unsupported}（需要 2.1 及以上）`
        : "仓库没有 vue-tsc 或 @vue/language-core";
    }
  }

  abs(path) {
    return join(this.dir, path);
  }

  nativeVueTarget(directory) {
    for (let dir = directory; dir === this.dir || dir.startsWith(this.dir + sep); dir = dirname(dir)) {
      const content = this.sys.readFile(join(dir, "node_modules", "vue", "package.json"));
      const version = content && JSON.parse(content).version;
      const match = typeof version === "string" && /^(2|3)\.(\d+)\./.exec(version);
      if (match) return Number(`${match[1]}.${match[2]}`);
      if (dir === this.dir) return undefined;
    }
  }

  parse(configPath) {
    const cached = this.parsed.get(configPath);
    if (cached) return cached;
    const { ts } = this;
    let parsed;
    if (this.vue) {
      // Same as vue-tsc: `.vue` (and vueCompilerOptions.extensions) become root files, `vueOptions` is attached.
      parsed = this.nativeVueWorkspace
        ? parseNativeVueConfig(ts, this.vue.core, this.sys, configPath, this.nativeVueTarget(dirname(configPath)) ?? this.vueTarget)
        : this.vue.core.createParsedCommandLine(ts, ts.sys, configPath);
    } else {
      const read = ts.readConfigFile(configPath, this.sys.readFile);
      parsed = ts.parseJsonConfigFileContent(read.config ?? {}, this.sys, dirname(configPath), undefined, configPath);
      if (read.error) parsed.errors.unshift(read.error);
    }
    parsed.configPath = configPath;
    parsed.extraRoots = new Set();
    this.parsed.set(configPath, parsed);
    return parsed;
  }

  /** The project an IDE would open `abs` in, or undefined when no tsconfig.json is above it. */
  projectFor(abs) {
    for (let dir = dirname(abs); dir === this.dir || dir.startsWith(this.dir + sep); dir = dirname(dir)) {
      const config = join(dir, "tsconfig.json");
      if (this.sys.fileExists(config)) {
        const queue = [config];
        const seen = new Set();
        while (queue.length) {
          const current = queue.shift();
          if (seen.has(current)) continue;
          seen.add(current);
          const parsed = this.parse(current);
          if (parsed.fileNames.includes(abs)) return parsed;
          for (const reference of parsed.projectReferences ?? []) {
            const next = reference.path.endsWith(".json") ? reference.path : join(reference.path, "tsconfig.json");
            if (this.sys.fileExists(next)) queue.push(next);
          }
        }
        // Not listed by any config (an excluded or new file): open it in the nearest one.
        const nearest = this.parse(config);
        nearest.extraRoots.add(abs);
        return nearest;
      }
      if (dir === this.dir) break;
    }
    return undefined;
  }

  service(project) {
    const cached = this.services.get(project);
    if (cached) return cached;
    const { ts, sys } = this;
    const roots = () => [...project.fileNames, ...project.extraRoots];
    const host = {
      getCompilationSettings: () => project.options,
      getScriptFileNames: roots,
      getScriptVersion: () => "0",
      getScriptSnapshot: (file) => (sys.fileExists(file) ? ts.ScriptSnapshot.fromString(sys.readFile(file) ?? "") : undefined),
      getCurrentDirectory: () => dirname(project.configPath),
      getDefaultLibFileName: (options) => ts.getDefaultLibFilePath(options),
      fileExists: sys.fileExists,
      readFile: sys.readFile,
      readDirectory: sys.readDirectory,
      directoryExists: sys.directoryExists,
      getDirectories: sys.getDirectories,
      realpath: sys.realpath,
      getProjectReferences: () => project.projectReferences,
      useCaseSensitiveFileNames: () => sys.useCaseSensitiveFileNames,
      getCancellationToken: () => this.cancellation,
    };
    let service;
    if (this.vue) {
      // Volar only decorates hooks that exist: without getScriptKind the .vue
      // roots are dropped, without resolveModuleNameLiterals `import X from "./X.vue"`
      // does not resolve (spike gotcha, §18.8.8).
      host.getScriptKind = (file) => ts.getScriptKindFromFileName?.(file) ?? ts.ScriptKind.Unknown;
      // A `.vue` root is otherwise dropped as an unsupported extension unless
      // something imports it (Volar's own createProject sets this too).
      const options = { ...project.options, allowNonTsExtensions: true };
      host.getCompilationSettings = () => options;
      const resolutionCache = ts.createModuleResolutionCache(host.getCurrentDirectory(), (name) => name, project.options);
      host.resolveModuleNameLiterals = (literals, containingFile, redirected, options) =>
        literals.map((literal) => ts.resolveModuleName(literal.text, containingFile, options, this.nativeVueWorkspace ? sys : ts.sys, resolutionCache, redirected));
      // Same wiring as @vue/typescript-plugin. The sync callback must read the
      // real file: host.getScriptSnapshot is about to be decorated to return
      // the generated TS of a .vue file.
      const readSnapshot = host.getScriptSnapshot;
      const { core, volarTs, volarCore } = this.vue;
      const plugin = core.createVueLanguagePlugin(ts, project.options, project.vueOptions, (id) => id);
      const language = volarCore.createLanguage(
        [plugin, { getLanguageId: volarTs.resolveFileLanguageId }],
        new volarCore.FileMap(ts.sys.useCaseSensitiveFileNames),
        (fileName) => {
          const snapshot = readSnapshot(fileName);
          if (snapshot) language.scripts.set(fileName, snapshot);
          else language.scripts.delete(fileName);
        },
      );
      volarTs.decorateLanguageServiceHost(ts, language, host);
      const { proxy, initialize } = volarTs.createProxyLanguageService(ts.createLanguageService(host, ts.createDocumentRegistry()));
      initialize(language);
      service = proxy;
      this.languages.set(service, language);
    } else {
      service = ts.createLanguageService(host, ts.createDocumentRegistry());
    }
    this.services.set(project, service);
    return service;
  }

  /** A file's text as the services read it, read once. */
  text(file) {
    let text = this.texts.get(file);
    if (text === undefined) {
      text = this.sys.readFile(file) ?? "";
      this.texts.set(file, text);
    }
    return text;
  }

  /** The program's AST of `file`, else a parse of its own (once per file); never for a `.vue` file. */
  sourceFile(file, program) {
    if (isVuePath(file)) return undefined;
    const fromProgram = program?.getSourceFile(file);
    if (fromProgram) return fromProgram;
    let parsed = this.parsedFiles.get(file);
    if (!parsed) {
      parsed = this.ts.createSourceFile(file, this.text(file), this.ts.ScriptTarget.Latest, true);
      this.parsedFiles.set(file, parsed);
    }
    return parsed;
  }

  position(file, pos) {
    let starts = this.lineStarts.get(file);
    if (!starts) {
      starts = lineIndex(this.text(file));
      this.lineStarts.set(file, starts);
    }
    return positionOf(starts, pos);
  }

  workspacePackageNames() {
    if (this.workspaceNames) return this.workspaceNames;
    const names = new Set();
    const manifest = (path) => {
      try {
        const value = JSON.parse(this.sys.readFile(path) ?? "{}");
        return value && typeof value === "object" && !Array.isArray(value) ? value : {};
      } catch {
        return {};
      }
    };
    const root = manifest(join(this.dir, "package.json"));
    if (typeof root.name === "string") names.add(root.name);
    const workspaces = Array.isArray(root.workspaces) ? root.workspaces : root.workspaces?.packages;
    const candidates = Array.isArray(workspaces)
      ? this.sys.readDirectory(this.dir, [".json"], ["**/node_modules/**", "**/.git/**"],
        workspaces.filter(pattern => typeof pattern === "string" && !pattern.startsWith("!"))
          .map(pattern => `${pattern.replace(/\/$/, "")}/package.json`))
      : [];
    for (const file of candidates) {
      const name = manifest(file).name;
      if (typeof name === "string") names.add(name);
    }
    this.workspaceNames = names;
    return names;
  }

  isWorkspaceImport(abs, specifier) {
    const parts = specifier.split("/");
    const inside = file => file === this.dir || file.startsWith(this.dir + sep);
    const packageName = parts.slice(0, specifier.startsWith("@") ? 2 : 1).join("/");
    if (this.workspacePackageNames().has(packageName)) return true;
    for (let dir = dirname(abs); inside(dir); dir = dirname(dir)) {
      const json = this.sys.readFile(join(dir, "package.json"));
      if (json === undefined) continue;
      try {
        const pkg = JSON.parse(json);
        if (["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]
          .some(field => typeof pkg?.[field]?.[packageName] === "string" && pkg[field][packageName].startsWith("workspace:"))) return true;
      } catch { /* TypeScript also tolerates malformed package metadata. */ }
      break;
    }
    return false;
  }

  isRepositoryImport(project, abs, specifier) {
    const { baseUrl, paths, pathsBasePath } = project.options;
    const base = baseUrl ?? pathsBasePath ?? dirname(project.configPath);
    const inside = file => file === this.dir || file.startsWith(this.dir + sep);
    for (const [pattern, targets] of Object.entries(paths ?? {})) {
      const star = pattern.indexOf("*");
      const prefix = star < 0 ? pattern : pattern.slice(0, star);
      const suffix = star < 0 ? "" : pattern.slice(star + 1);
      if (star < 0 ? specifier !== pattern : !specifier.startsWith(prefix) || !specifier.endsWith(suffix) ||
          specifier.length < prefix.length + suffix.length) continue;
      const matched = specifier.slice(prefix.length, specifier.length - suffix.length);
      if (Array.isArray(targets) && targets.some(target => {
        if (typeof target !== "string") return false;
        const file = resolve(base, target.replace("*", matched));
        if (!inside(file) || file.split(sep).includes("node_modules")) return false;
        // A catch-all also sees external packages. Require an existing local
        // first component under the mapped base before inferring intent.
        if (pattern !== "*") return true;
        const local = resolve(base, target.replace("*", matched.split("/")[0]));
        return inside(local) && (this.sys.directoryExists(local) || this.sys.fileExists(local));
      })) return true;
    }
    const parts = specifier.split("/");
    // A baseUrl can also precede node_modules lookup. Treat a bare name as
    // repository-local only when its leading component is in that base.
    const first = resolve(baseUrl ?? this.dir, parts[0]);
    return Boolean(baseUrl && inside(first) && this.sys.directoryExists(first));
  }

  /** Only explicit, unresolved Node types make their known globals inconclusive. */
  missingNodeTypes(project, abs) {
    return this.bundledOnly && project.options.types?.includes("node") === true &&
      !this.ts.resolveTypeReferenceDirective("node", abs, project.options, this.sys).resolvedTypeReferenceDirective;
  }

  /** Syntactic + semantic diagnostics of one file, positions on its own side. */
  diagnostics(abs, rewrite) {
    const project = this.projectFor(abs);
    if (!project) return undefined;
    const service = this.service(project);
    const { ts } = this;
    const out = [];
    let missingNodeTypes;
    for (const diagnostic of [...service.getSyntacticDiagnostics(abs), ...service.getSemanticDiagnostics(abs)]) {
      const at = diagnostic.start != null ? this.position(abs, diagnostic.start) : undefined;
      const message = rewrite(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
      const specifier = diagnostic.code === 2307 && /^Cannot find module '([^']+)'/.exec(message)?.[1];
      const nodeGlobal = /^Cannot find (?:name '(?:process|Buffer|__dirname|__filename|require|module|exports|global|setImmediate|clearImmediate)'|namespace 'NodeJS')\./.test(message);
      if (nodeGlobal) missingNodeTypes ??= this.missingNodeTypes(project, abs);
      const bundledImport = this.bundledOnly && specifier && !specifier.startsWith(".") && !specifier.startsWith("/");
      out.push({
        ...(nodeGlobal && missingNodeTypes ? { missingTypePackage: "@types/node" } : {}),
        ...(bundledImport ? {
          repositoryImport: this.isRepositoryImport(project, abs, specifier),
          ...(this.isWorkspaceImport(abs, specifier) ? { workspaceImport: true } : {}),
        } : {}),
        ...(at ? { line: at.line, col: at.col } : { line: 0 }),
        ...(diagnostic.length ? { len: diagnostic.length } : {}),
        severity: diagnostic.category === ts.DiagnosticCategory.Error ? "error" : "warning",
        code: `TS${diagnostic.code}`,
        message,
      });
    }
    return out;
  }
}

const isVuePath = (path) => /\.vue$/i.test(path);
/** Quick-info kinds naming a module-scoped symbol: one definition per name in a file. */
const REUSABLE_DEF = /^(?:\(alias\) |import |function |class |type |interface |enum |module |namespace )/;

/** Declarations whose name is its own definition: no getDefinitionAtPosition needed (§18.8.8 risk 6). */
function declaresItself(ts, node) {
  const parent = node.parent;
  if (!parent || parent.name !== node) return false;
  return [
    ts.isFunctionDeclaration, ts.isClassDeclaration, ts.isInterfaceDeclaration, ts.isTypeAliasDeclaration,
    ts.isEnumDeclaration, ts.isEnumMember, ts.isVariableDeclaration, ts.isParameter, ts.isMethodDeclaration,
    ts.isPropertyDeclaration, ts.isPropertySignature, ts.isMethodSignature, ts.isTypeParameterDeclaration,
  ].some((is) => typeof is === "function" && is(parent));
}

// ---------------------------------------------------------------------------
// §18.8.14 declaration ranges
// ---------------------------------------------------------------------------

/**
 * Where a declaration starts once its doc comment counts: a `/** … *\/` right
 * above `start` (only whitespace between) moves it up. Decorators need nothing:
 * TypeScript's node start (and `contextSpan`) already includes them.
 */
export function docStart(text, start) {
  let at = start;
  while (at > 0 && /\s/.test(text[at - 1])) at -= 1;
  if (at < 4 || text[at - 1] !== "/" || text[at - 2] !== "*") return start;
  const open = text.lastIndexOf("/**", at - 3);
  // The `/**` found must open this very comment: no `*/` between it and the end.
  if (open < 0 || text.indexOf("*/", open + 2) !== at - 2) return start;
  return open;
}

/** `{ startLine, endLine }` of `[start, end)` in `file`, the doc comment above counted; undefined when it does not hold `line`. */
function rangeLines(side, file, start, end, line) {
  if (!(end > start)) return undefined;
  const from = docStart(side.text(file), start);
  const startLine = side.position(file, from).line;
  const endLine = side.position(file, end - 1).line;
  if (line !== undefined && (line < startLine || line > endLine)) return undefined;
  return { startLine, endLine, from };
}

/** A variable's declaration as a reader sees it: the whole `const x = …;` statement when it declares only `x`. */
function contextNode(ts, node) {
  const list = node.parent;
  if (ts.isVariableDeclaration(node) && list && ts.isVariableDeclarationList(list) && list.declarations.length === 1 && list.parent && ts.isVariableStatement(list.parent)) {
    return list.parent;
  }
  return node;
}

const RANGE_DECLARATIONS = [
  "isFunctionDeclaration", "isClassDeclaration", "isClassExpression", "isInterfaceDeclaration", "isTypeAliasDeclaration",
  "isEnumDeclaration", "isEnumMember", "isModuleDeclaration", "isVariableDeclaration", "isParameter",
  "isMethodDeclaration", "isMethodSignature", "isPropertyDeclaration", "isPropertySignature", "isConstructorDeclaration",
  "isGetAccessorDeclaration", "isSetAccessorDeclaration", "isTypeParameterDeclaration", "isPropertyAssignment",
  "isShorthandPropertyAssignment", "isImportDeclaration", "isImportEqualsDeclaration", "isExportAssignment",
  "isExportSpecifier", "isCallSignatureDeclaration", "isConstructSignatureDeclaration", "isIndexSignatureDeclaration",
  "isFunctionExpression",
];

/**
 * The declaration a name sits in, for a definition without `contextSpan`:
 * the nearest declaration node above it (a destructured name: its variable
 * or parameter), as `contextNode` presents it.
 */
function declarationAbove(ts, node) {
  for (let current = node; current && !ts.isSourceFile(current); current = current.parent) {
    if (ts.isBindingElement(current)) continue;
    if (RANGE_DECLARATIONS.some((is) => ts[is]?.(current))) return contextNode(ts, current);
  }
  return undefined;
}

/**
 * Identifiers and module specifiers of a TS source file on `wanted` lines.
 * `offset` places a `<script>` block's own AST in its SFC; `lineOf` maps a
 * file offset to its 1-based line.
 */
function identifierSpans(ts, sourceFile, wanted, lineOf, offset = 0, keepNode = false) {
  const out = [];
  const visit = (node) => {
    if (ts.isStringLiteralLike(node) && node.text && isModulePath(ts, node)) {
      const pos = node.getStart(sourceFile) + offset + 1;
      const line = lineOf(pos);
      const width = node.getWidth(sourceFile) - 2;
      if (wanted.has(line) && width > 0 && lineOf(pos + width - 1) === line) out.push({ pos, width, line, specifier: node });
    } else if (node.kind === ts.SyntaxKind.Identifier || node.kind === ts.SyntaxKind.PrivateIdentifier) {
      const pos = node.getStart(sourceFile) + offset;
      const line = lineOf(pos);
      // `node` (TS files only: a <script> block's AST is not the program's) lets §18.8.12 ask the checker.
      if (wanted.has(line)) {
        const self = declaresItself(ts, node);
        // §18.8.14 a declaration's own name: its range is the declaration's, read off this AST.
        const declared = self ? contextNode(ts, node.parent) : undefined;
        const range = declared ? { start: declared.getStart(sourceFile) + offset, end: declared.end + offset } : undefined;
        out.push({ pos, width: node.getWidth(sourceFile), line, self, ...(range ? { range } : {}), ...(keepNode ? { node } : {}) });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return out;
}

function isModulePath(ts, node) {
  const parent = node.parent;
  return (ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) && parent.moduleSpecifier === node
    || ts.isExternalModuleReference(parent)
    || (ts.isLiteralTypeNode(parent) && ts.isImportTypeNode(parent.parent))
    || (ts.isCallExpression(parent) && parent.arguments[0] === node &&
      (parent.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(parent.expression) && parent.expression.text === "require")));
}

/**
 * Source ranges of a `.vue` file that Volar maps into its generated TS with
 * semantic or navigation support — the only places quick info can answer.
 * Sorted, as `[start, end)`.
 */
function mappedRanges(side, language, abs) {
  const root = language?.scripts.get(abs)?.generated?.root;
  if (!root) return undefined;
  const ranges = [];
  for (const code of side.vue.volarCore.forEachEmbeddedCode(root)) {
    if (!/^typescript/.test(code.languageId ?? "")) continue;
    for (const mapping of code.mappings ?? []) {
      if (!mapping.data?.semantic && !mapping.data?.navigation) continue;
      mapping.sourceOffsets.forEach((start, i) => {
        const length = mapping.lengths[i] ?? 0;
        if (length > 0) ranges.push([start, start + length]);
      });
    }
  }
  ranges.sort((x, y) => x[0] - y[0]);
  // reach[i]: the furthest end among ranges[0..i], so overlapping ranges need no scan back.
  const reach = [];
  ranges.forEach(([, end], i) => reach.push(Math.max(end, i > 0 ? reach[i - 1] : 0)));
  return { root, ranges, reach };
}

function insideRanges({ ranges, reach }, pos) {
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (ranges[mid][0] <= pos) lo = mid + 1;
    else hi = mid - 1;
  }
  // ranges[0..hi] start at or before pos; one of them covers it iff the furthest end is past it.
  return hi >= 0 && reach[hi] > pos;
}

/**
 * Top-level declarations of `<script setup>` / `<script>` (not imports) by
 * name, with their line: what a template identifier of that name resolves
 * to, unless a v-for or slot scope shadows it.
 */
function scriptBindings(ts, block, lineOf) {
  const bindings = new Map();
  const offset = block.startTagEnd;
  // §18.8.14 with the SFC offsets of the declaration (`contextNode`), for the binding's range.
  const add = (name, declared) => {
    if (name && ts.isIdentifier(name)) {
      bindings.set(name.text, {
        line: lineOf(name.getStart(block.ast) + offset),
        namePos: name.getStart(block.ast) + offset,
        start: declared.getStart(block.ast) + offset,
        end: declared.end + offset,
      });
    } else if (name && (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name))) {
      for (const element of name.elements) if (!ts.isOmittedExpression(element)) add(element.name, declared);
    }
  };
  for (const statement of block.ast.statements) {
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) add(declaration.name, contextNode(ts, declaration));
    } else if (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement) || ts.isEnumDeclaration(statement)) add(statement.name, statement);
  }
  return bindings;
}

const NATIVE_TAGS = new Set(
  ("a abbr address area article aside audio b base bdi bdo blockquote body br button canvas caption cite code col colgroup data datalist dd del details dfn dialog div dl dt em embed fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 head header hgroup hr html i iframe img input ins kbd label legend li link main map mark menu meta meter nav noscript object ol optgroup option output p param picture pre progress q rp rt ruby s samp script search section select slot small source span strong style sub summary sup table tbody td template textarea tfoot th thead time title tr track u ul var video wbr svg path g circle rect line polyline polygon ellipse text defs use symbol " +
    "component transition transition-group keep-alive teleport suspense router-view router-link").split(" "),
);

/** `demo-dialog` / `DemoDialog` → `DemoDialog`. */
export function pascalTag(tag) {
  return tag.includes("-") ? tag.split("-").filter(Boolean).map((part) => part[0].toUpperCase() + part.slice(1)).join("") : tag[0].toUpperCase() + tag.slice(1);
}

const isComponentTag = (tag) => !NATIVE_TAGS.has(tag) && !NATIVE_TAGS.has(tag.toLowerCase()) && (tag.includes("-") || /^[A-Z]/.test(tag));
const camelize = (name) => name.replace(/-+([a-zA-Z0-9])/g, (_, char) => char.toUpperCase());

/**
 * §18.8.21 the component attribute at `at` of a template (`masked`: quoted
 * values blanked out, same length): `{ kind, member, component }` for a prop
 * (`size`, `:size`, `v-bind:size`, `v-model` → `modelValue`, `v-model:title`),
 * an event (`@confirm`, `v-on:confirm`) or a slot (`#footer`, `v-slot:footer`,
 * on a `<template>` inside the component, or on the component itself). Tag
 * names, plain HTML elements and other directives give undefined.
 */
export function templateMember(masked, at) {
  const lt = masked.lastIndexOf("<", at);
  if (lt < 0 || masked.lastIndexOf(">", at - 1) > lt) return undefined;
  const tag = /^<([A-Za-z][\w.-]*)/.exec(masked.slice(lt))?.[1];
  if (!tag || at <= lt + tag.length) return undefined;
  let from = at;
  while (from > lt && /[\w$:@#.\-]/.test(masked[from - 1])) from -= 1;
  let to = at;
  while (to < masked.length && /[\w$:@#.\-]/.test(masked[to])) to += 1;
  // Inside a dynamic argument (`@[name]`, `:[key]`): an expression, not a member.
  if (masked[from - 1] === "[") return undefined;
  const raw = masked.slice(from, to).replace(/\.[\w-]+/g, (modifier, offset, whole) => (offset > 0 && whole[offset - 1] !== ":" ? "" : modifier));
  let kind;
  let name;
  if (raw.startsWith("@")) [kind, name] = ["event", raw.slice(1)];
  else if (raw.startsWith("v-on:")) [kind, name] = ["event", raw.slice(5)];
  else if (raw.startsWith("#")) [kind, name] = ["slot", raw.slice(1)];
  else if (raw.startsWith("v-slot:")) [kind, name] = ["slot", raw.slice(7)];
  else if (raw === "v-model") [kind, name] = ["prop", "modelValue"];
  else if (raw.startsWith("v-model:")) [kind, name] = ["prop", raw.slice(8)];
  else if (raw.startsWith("v-bind:")) [kind, name] = ["prop", raw.slice(7)];
  else if (raw.startsWith(":")) [kind, name] = ["prop", raw.slice(1)];
  else if (raw.startsWith("v-")) return undefined;
  else [kind, name] = ["prop", raw];
  // An event's static name may hold colons (`@update:modelValue`); a dynamic argument (`@[name]`) is not a member.
  if (!name || /[@#\[\]]/.test(name) || (kind !== "event" && name.includes(":"))) return undefined;
  let owner = tag;
  if (kind === "slot" && tag === "template") {
    // The slot belongs to the element the <template> sits in: the innermost open one before it.
    const stack = [];
    for (const found of masked.slice(0, lt).matchAll(/<(\/?)([A-Za-z][\w.-]*)[^>]*?(\/?)>/g)) {
      if (found[1]) {
        const at = stack.lastIndexOf(found[2]);
        if (at >= 0) stack.length = at;
      } else if (!found[3]) stack.push(found[2]);
    }
    owner = stack.at(-1);
    if (!owner) return undefined;
  }
  if (!isComponentTag(owner)) return undefined;
  return { kind, member: kind === "event" ? name : camelize(name), component: pascalTag(owner) };
}

/**
 * Identifier spans of an SFC on `wanted` lines: `<script>` / `<script setup>`
 * through their own TS AST, the template through a lexical scan kept to what
 * Volar maps (attribute names, expressions, component tags) — not text, not
 * comments, not `<style>`.
 */
function vueSpans(side, language, abs, wanted) {
  const text = side.ts.sys.readFile(abs) ?? "";
  const lineOf = (pos) => side.position(abs, pos).line;
  const mapped = mappedRanges(side, language, abs);
  const sfc = mapped?.root.sfc ?? mapped?.root._sfc;
  const out = [];
  const scanned = [];
  const bindings = new Map();
  for (const block of [sfc?.script, sfc?.scriptSetup]) {
    if (!block?.ast || block.src) continue;
    // Volar parses script blocks without the parent links TS needs to resolve a module specifier.
    side.ts.setParentRecursive(block.ast, true);
    out.push(...identifierSpans(side.ts, block.ast, wanted, lineOf, block.startTagEnd));
    scanned.push([block.startTagEnd, block.endTagStart]);
    for (const [name, line] of scriptBindings(side.ts, block, lineOf)) bindings.set(name, line);
  }
  const lexicalFrom = sfc?.template ? sfc.template.startTagEnd : sfc ? -1 : 0;
  const lexicalTo = sfc?.template ? sfc.template.endTagStart : sfc ? -1 : text.length;
  if (lexicalFrom >= 0) {
    const body = text.slice(lexicalFrom, lexicalTo).replace(/<!--[\s\S]*?-->/g, (comment) => " ".repeat(comment.length));
    // Expressions (`{{ … }}`, attribute values) are JS: `count-amount` is a
    // subtraction. Tag and attribute names may be kebab-case (`demo-button`).
    const expressions = [];
    for (const found of body.matchAll(/\{\{[\s\S]*?\}\}|=\s*"[^"]*"|=\s*'[^']*'/g)) expressions.push([found.index, found.index + found[0].length]);
    const inExpression = (at) => expressions.some(([from, to]) => at >= from && at < to);
    // §18.8.21 quoted values blanked out: their `<` / `>` are not tags.
    let masked = body;
    for (const [from, to] of expressions) masked = masked.slice(0, from) + masked.slice(from, to).replace(/[^=]/g, " ") + masked.slice(to);
    const candidates = [];
    for (const found of body.matchAll(/[A-Za-z_$][\w$-]*/g)) {
      if (!inExpression(found.index)) candidates.push({ at: found.index, word: found[0].replace(/-+$/, ""), expression: false });
    }
    for (const [from, to] of expressions) {
      for (const found of body.slice(from, to).matchAll(/[A-Za-z_$][\w$]*/g)) candidates.push({ at: from + found.index, word: found[0], expression: true });
    }
    for (const { at, word, expression } of candidates) {
      const pos = lexicalFrom + at;
      if (scanned.some(([from, to]) => pos >= from && pos < to)) continue;
      if (mapped && !insideRanges(mapped, pos)) continue;
      const line = lineOf(pos);
      if (!wanted.has(line)) continue;
      // Only a bare reference inside an expression is the binding of that name:
      // not an attribute name (`:owners="owners"`, the child's prop), not a
      // member (`user.label`), not an object key (`{ label: x }`).
      const before = body.slice(Math.max(0, at - 8), at).replace(/\s+$/, "");
      const after = body.slice(at + word.length, at + word.length + 8).replace(/^\s+/, "");
      const bare = expression && !before.endsWith(".") && !/^:(?!:)/.test(after);
      const binding = bare ? bindings.get(word) : undefined;
      const member = expression ? undefined : templateMember(masked, at);
      out.push({ pos, width: word.length, line, self: false, ...(binding ? { binding } : {}), ...(member ? { member } : {}) });
    }
  }
  return out.sort((x, y) => x.pos - y.pos);
}

/** The definition `getDefinitionAtPosition` gives, as `{ def, at }`: `at` is the raw location §18.8.12 reads the declaration at. */
function definitionOf(side, service, abs, pos, rewrite) {
  let definitions;
  try {
    definitions = service.getDefinitionAtPosition(abs, pos);
  } catch {
    return undefined;
  }
  const first = definitions?.[0];
  if (!first) return undefined;
  // §18.8.14 the declaration's range: `contextSpan` is the whole declaration node; without it
  // (a few synthesized definitions), the nearest declaration above the name.
  let range;
  if (first.contextSpan) range = { start: first.contextSpan.start, end: first.contextSpan.start + first.contextSpan.length };
  else range = rangeAbove(side, first.fileName, first.textSpan.start, service);
  if (range) range.program = () => service.getProgram();
  const def = defAt(side, first.fileName, first.textSpan.start, rewrite, range);
  return def ? { def, at: { fileName: first.fileName, start: first.textSpan.start } } : undefined;
}

/** The range of the declaration above the name at `pos`, through the file's AST; undefined in a `.vue` file. */
function rangeAbove(side, fileName, pos, service) {
  let sourceFile;
  try {
    sourceFile = side.sourceFile(fileName, service.getProgram());
  } catch {
    return undefined;
  }
  if (!sourceFile) return undefined;
  const declared = declarationAbove(side.ts, nodeAt(side.ts, sourceFile, pos));
  return declared ? { start: declared.getStart(sourceFile), end: declared.end, node: declared, sourceFile } : undefined;
}

/**
 * `ReviewViewHoverDef` of a position: repo path, or package and version, or
 * TypeScript's lib. With `range` (`{ start, end, node?, sourceFile?, program? }`,
 * the declaration's offsets in `fileName`) it carries `startLine` / `endLine`,
 * and a dependency's its snippet key (§18.8.14).
 */
function defAt(side, fileName, start, rewrite, range) {
  const def = defLocation(side, fileName, start, rewrite);
  if (!range) return def;
  const lines = rangeLines(side, fileName, range.start, range.end, def.line);
  if (!lines) return def;
  def.startLine = lines.startLine;
  def.endLine = lines.endLine;
  if (def.external && side.snippets) side.snippets.attach(def, fileName, { ...range, from: lines.from });
  return def;
}

/** §18.8.14 `file` (symlinks resolved) relative to the hover cache root, `/`-separated; undefined outside it. */
const realCacheRoots = new Map();
export function cachePathOf(cacheRoot, file) {
  if (!cacheRoot) return undefined;
  let root = realCacheRoots.get(cacheRoot);
  if (root === undefined) {
    try {
      root = realpathSync(cacheRoot);
    } catch {
      root = cacheRoot;
    }
    realCacheRoots.set(cacheRoot, root);
  }
  const inCache = relative(root, file);
  if (inCache === "" || inCache.startsWith("..") || isAbsolute(inCache)) return undefined;
  return inCache.split(sep).join("/");
}

function defLocation(side, fileName, start, rewrite) {
  const { line, col } = side.position(fileName, start);
  let file = fileName;
  try {
    file = realpathSync(file);
  } catch {
    // keep as given
  }
  const pkg = packageOfPath(file);
  if (pkg) {
    const version = packageVersion(pkg.root);
    const cachePath = cachePathOf(side.cacheRoot, file);
    return { path: pkg.inner, line, col, external: version ? `${pkg.name}@${version}` : pkg.name, ...(cachePath ? { cachePath } : {}) };
  }
  const inRepo = relative(side.dir, file);
  if (!inRepo.startsWith("..") && !inRepo.startsWith(sep)) return { path: inRepo.split(sep).join("/"), line, col };
  // TypeScript's own lib.*.d.ts (bundled fallback lives outside node_modules lookups too).
  return { path: rewrite(file).split("/").at(-1) ?? file, line, col, external: `typescript@${side.ts.version}` };
}

/**
 * A Vue component's instance type runs to several KB (§18.8.8 risk 6): the
 * card shows 「组件 DemoButton（@example-ui/core）」 instead. Recognised by the
 * declared type's head — a component constructor as vue's typings print it —
 * so a ref holding `InstanceType<typeof X>` or `ref()` itself is left alone.
 */
const COMPONENT_HEAD = /^(?:DefineComponent<|DefineSetupFnComponent<|__VLS_WithTemplateSlots<|_?ComponentPublicInstanceConstructor<|\{\s*new \(\.\.\.args: any\[\]\): (?:import\("[^"]+"\)\.)?(?:CreateComponentPublicInstance|ComponentPublicInstance)\b|\{\s*new \(\.\.\.args: any\[\]\): \{\s*\$: (?:import\("[^"]+"\)\.)?ComponentInternalInstance;)/;
const DECLARATION_HEAD = /^(?:\(alias\) )?(?:\(property\) |const |let |var |import )?([\w$.-]+)(?:\?)?: /;
export function componentSummary(hover, name, def) {
  if (hover.length <= 200) return undefined;
  const head = DECLARATION_HEAD.exec(hover);
  if (!head || !COMPONENT_HEAD.test(hover.slice(head[0].length))) return undefined;
  const where = def?.external ? def.external.replace(/@[^@/]+$/, "") : def?.path;
  const named = head[1].split(".").at(-1) || name;
  const label = /^[a-z][\w]*(?:-[\w]+)+$/.test(named) ? named.split("-").map((part) => part[0].toUpperCase() + part.slice(1)).join("") : named;
  return where ? `组件 ${label}（${where}）` : `组件 ${label}`;
}

/**
 * Per-file hover jobs: the spans on the wanted lines, or the reason a file
 * has none. Spans are not queried yet — see `answerSpans`.
 */
function planFile(side, abs, path, lines, full = false) {
  if (isVuePath(path) && !side.vue) return { reason: side.vueProblem ?? "Vue 单文件组件需要 @vue/language-core" };
  const project = side.projectFor(abs);
  if (!project) return { reason: "没有 tsconfig.json" };
  const service = side.service(project);
  const wanted = full ? ALL_LINES : new Set(lines);
  if (isVuePath(path)) {
    service.getProgram(); // loads the SFC into Volar's registry
    return { service, project, spans: vueSpans(side, side.languages.get(service), abs, wanted) };
  }
  const sourceFile = service.getProgram()?.getSourceFile(abs);
  if (!sourceFile) return { reason: "不在 TS 工程中" };
  return { service, project, spans: identifierSpans(side.ts, sourceFile, wanted, (pos) => sourceFile.getLineAndCharacterOfPosition(pos).line + 1, 0, true) };
}

/** `def` (in the repo, so never a snippet) with the range `[range.start, range.end)` of `file` in lines, when it holds. */
function withRange(side, file, def, range) {
  const lines = range ? rangeLines(side, file, range.start, range.end, def.line) : undefined;
  if (lines) {
    def.startLine = lines.startLine;
    def.endLine = lines.endLine;
  }
  return def;
}

/** Use the program's own resolution (including Volar and tsconfig paths), never a filename match. */
function moduleDefinition(side, service, abs, specifier) {
  const program = service.getProgram();
  const source = program?.getSourceFile(abs);
  if (!source) return undefined;
  const resolved = program.getResolvedModuleFromModuleSpecifier
    ? program.getResolvedModuleFromModuleSpecifier(specifier, source)?.resolvedModule
    : side.ts.resolveModuleName(specifier.text, abs, program.getCompilerOptions(), side.sys).resolvedModule;
  if (!resolved || !program.getSourceFile(resolved.resolvedFileName)) return undefined;
  const file = realOf(resolved.resolvedFileName);
  const path = relative(side.dir, file);
  if (path.startsWith("..") || isAbsolute(path) || packageOfPath(file)) return undefined;
  return { path: path.split(sep).join("/"), line: 1, module: true };
}

/** One identifier's token, or undefined when quick info has nothing (or answers for another span). */
function answerSpan(side, job, span, rewrite) {
  const { ts } = side;
  const { service, abs, path, seen, defs, defRefs } = job;
  let info;
  try {
    if (span.specifier) {
      const def = moduleDefinition(side, service, abs, span.specifier);
      if (!def) return undefined;
      return { ...side.position(abs, span.pos), len: span.width, hover: `module "${def.path}"`, def };
    }
    info = service.getQuickInfoAtPosition(abs, span.pos);
  } catch {
    return undefined;
  }
  if (!info?.displayParts?.length) return undefined;
  const raw = ts.displayPartsToString(info.displayParts);
  if (!raw) return undefined;
  // Rewritten part by part so §18.8.12 knows where each type name sits; the same text as rewriting it whole.
  const parts = hoverParts(info.displayParts, rewrite);
  const partsHold = parts.text === rewrite(raw);
  let text = raw;
  let len = span.width;
  if (job.vue && info.textSpan) {
    // Volar may answer for a neighbouring generated span; keep exact hits, one token per span.
    if (info.textSpan.start > span.pos || info.textSpan.start + info.textSpan.length < span.pos + 1) return undefined;
    const key = `${info.textSpan.start}:${info.textSpan.length}`;
    if (seen.has(key)) return undefined;
    seen.add(key);
    len = Math.min(len, info.textSpan.length);
  }
  const at = side.position(abs, span.pos);
  text = rewrite(text);
  const name = job.text.slice(span.pos, span.pos + len);
  // §18.8.8 risk 6: same-file symbols without getDefinitionAtPosition —
  // a declaration's name is its own definition, and a template reference to
  // a `<script setup>` binding (Volar's `__VLS_ctx.x`, a property) is that
  // binding. A module-scoped symbol (import, type, function…) or a global
  // component met again in this file reuses its first answer; properties,
  // parameters and locals do not, as equal names there are different symbols.
  let def;
  /** Where the declaration is, for §18.8.12; unknown for a template binding and a reused answer. */
  let declaredAt;
  const key = `${name}\u0000${text}`;
  const reused = !span.self && defs.has(key);
  if (span.self) {
    def = withRange(side, abs, { path, line: at.line, col: at.col }, span.range);
    if (!job.vue) declaredAt = { fileName: abs, start: span.pos };
  } else if (span.binding && text.startsWith("(property) ")) {
    const named = span.binding.namePos !== undefined ? side.position(abs, span.binding.namePos) : undefined;
    def = withRange(side, abs, { path, line: span.binding.line, ...(named ? { col: named.col } : {}) }, span.binding);
  }
  else if (reused) def = defs.get(key);
  else {
    const found = definitionOf(side, service, abs, span.pos, rewrite);
    def = found?.def;
    declaredAt = found?.at;
  }
  const summary = side.vue ? componentSummary(text, name, def) : undefined;
  let refs;
  /** §18.8.20 why a component could not be opened up (shown as the token's doc). */
  let componentNote;
  if (reused) refs = defRefs.get(key);
  else if (summary && declaredAt && job.symbols) {
    // §18.8.20 a component tag: the component itself (props / emits / slots) as a symbol, and its def
    // moved from a global registration (`volar.d.ts`'s GlobalComponents) to the component's declaration.
    const component = job.symbols.componentRefs(service, declaredAt, summary);
    if (component.refs) refs = component.refs;
    if (component.def) def = component.def;
    componentNote = component.note;
  } else if (!summary && partsHold && declaredAt && job.symbols) {
    refs = job.symbols.tokenRefs(service, declaredAt, span.node, parts.names.filter((part) => part.name !== name), MAX_HOVER_CHARS);
  }
  // A component summary is a global component tag in a template; in a .ts file it may be a `component:` key.
  if (!span.self && !reused && ((summary && job.vue) || REUSABLE_DEF.test(text))) {
    defs.set(key, def);
    defRefs.set(key, refs);
  }
  const token = { line: at.line, col: at.col, len, hover: (summary ?? text).slice(0, MAX_HOVER_CHARS) };
  if (refs?.length) token.refs = refs;
  if (info.documentation?.length) {
    const doc = firstSentence(rewrite(ts.displayPartsToString(info.documentation)));
    if (doc) token.doc = doc;
  }
  if (componentNote && !token.doc) token.doc = componentNote;
  // §18.8.21 a component's attribute: which member of which component, and its JSDoc (default, description).
  if (span.member && !summary) {
    token.member = { name: span.member.component, kind: span.member.kind, member: span.member.member };
    const jsdoc = {};
    const tag = info.tags?.find((entry) => entry.name === "default" || entry.name === "defaultValue");
    const fallback = tag?.text ? rewrite(ts.displayPartsToString(tag.text)).trim() : "";
    if (fallback) jsdoc.default = fallback.slice(0, 200);
    const description = info.documentation?.length ? rewrite(ts.displayPartsToString(info.documentation)).trim() : "";
    if (description) jsdoc.description = description.slice(0, 500);
    if (jsdoc.default || jsdoc.description) token.member.jsdoc = jsdoc;
  }
  if (def) token.def = def;
  return token;
}

// ---------------------------------------------------------------------------
// §18.8.12 type drill-down: the names in a hover, resolved to a shared table
// ---------------------------------------------------------------------------

const DEFAULT_MAX_SYMBOLS = 2000;
const DEFAULT_MAX_REFS = 16;
/**
 * Token names are depth 1, the names in their declarations depth 2, and so on
 * down to `REF_DEPTH` (§18.8.16: at least five levels to click through);
 * names past it link only to symbols already in the table. The table fills
 * breadth first, so the per-view cap is spent on shallow names first.
 */
export const REF_DEPTH = 6;
/**
 * `aliasName` is also what an import binding prints as (`(alias) function f…`,
 * `import f`): the caller drops the hovered name itself before matching.
 */
const TYPE_NAME_PARTS = new Set(["className", "interfaceName", "aliasName", "enumName"]);

/** A hover's text built part by part (each part rewritten), with where each type-name part sits in it. */
export function hoverParts(displayParts, rewrite) {
  let text = "";
  const names = [];
  const pieces = [];
  for (const part of displayParts) {
    const piece = rewrite(part.text);
    if (TYPE_NAME_PARTS.has(part.kind) && piece) {
      // `A.Item`: the namespace written before the name tells two `Item`s apart.
      const dot = pieces.at(-1);
      const before = pieces.at(-2);
      const qualifier = dot === "." && before && /^[A-Za-z_$][\w$]*$/.test(before) ? before : undefined;
      names.push({ at: text.length, len: piece.length, name: piece, ...(qualifier ? { qualifier } : {}) });
    }
    pieces.push(piece);
    text += piece;
  }
  return { text, names };
}

/** The namespace a declaration sits directly in (`namespace A { interface Item }` → `A`). */
function containerName(ts, declaration) {
  const block = declaration.parent;
  return block && ts.isModuleBlock(block) && block.parent?.name ? block.parent.name.text : undefined;
}

/** The rightmost identifier of `a.b.C`. */
function rightmost(ts, name) {
  if (!name) return undefined;
  if (ts.isIdentifier(name)) return name;
  if (ts.isQualifiedName(name)) return name.right;
  if (ts.isPropertyAccessExpression(name)) return name.name;
  return undefined;
}

/**
 * The identifiers naming a type inside `node`: type references, heritage
 * clauses, `import("x").Y`. Bodies, initializers and computed names are
 * skipped; `T["k"]`, conditional and mapped types are not evaluated — only
 * the names written in them count (§18.8.12「只跟一层」).
 */
function typeNameIdentifiers(ts, node, limit) {
  const out = [];
  const visit = (n) => {
    if (!n || out.length >= limit) return;
    if (ts.isTypeReferenceNode(n)) {
      const id = rightmost(ts, n.typeName);
      if (id) out.push(id);
      n.typeArguments?.forEach(visit);
      return;
    }
    if (ts.isExpressionWithTypeArguments(n)) {
      const id = rightmost(ts, n.expression);
      if (id) out.push(id);
      n.typeArguments?.forEach(visit);
      return;
    }
    if (ts.isImportTypeNode(n)) {
      const id = rightmost(ts, n.qualifier);
      if (id) out.push(id);
      n.typeArguments?.forEach(visit);
      return;
    }
    if (ts.isTypeQueryNode(n) || ts.isBlock(n) || ts.isComputedPropertyName(n) || (ts.isDecorator && ts.isDecorator(n))) return;
    const skip = n.initializer;
    ts.forEachChild(n, (child) => {
      if (child !== skip) visit(child);
    });
  };
  visit(node);
  return out;
}

const DECLARATION_KINDS = [
  ["isInterfaceDeclaration", "interface"],
  ["isTypeAliasDeclaration", "type"],
  ["isClassDeclaration", "class"],
  ["isEnumDeclaration", "enum"],
  ["isFunctionDeclaration", "function"],
  ["isModuleDeclaration", "namespace"],
  ["isVariableDeclaration", "variable"],
];

function declarationKind(ts, node) {
  for (const [is, kind] of DECLARATION_KINDS) if (ts[is]?.(node)) return kind;
  return undefined;
}

/** The declaration a symbol names that the table can show, aliases followed. */
function declarationOf(ts, checker, symbol) {
  let target = symbol;
  try {
    if (target && target.flags & ts.SymbolFlags.Alias) target = checker.getAliasedSymbol(target);
  } catch {
    return undefined;
  }
  return target?.declarations?.find((declaration) => declarationKind(ts, declaration));
}

/** The innermost node at `pos` (an identifier, for a definition's name span). */
function nodeAt(ts, sourceFile, pos) {
  let found;
  const visit = (node) => {
    if (pos < node.getStart(sourceFile) || pos >= node.end) return;
    found = node;
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

/** §18.8.20 files of Vue itself: what it declares on every component (`class`, `key`, `onVnode…`) is not the component's. */
const VUE_PACKAGE = /[\\/]node_modules[\\/](?:vue|@vue[\\/][^\\/]+)[\\/]/;
/** §18.8.20 a component's props / emits / slots can be longer than a type's declaration. */
const MAX_COMPONENT_CHARS = 2000;

/**
 * §18.8.20 the property of a global component registration at `node`:
 * `GlobalComponents` (in `declare module 'vue'` or `'@vue/runtime-core'`).
 */
function globalRegistration(ts, node) {
  for (let at = node; at; at = at.parent) {
    if (ts.isPropertySignature(at)) {
      const owner = at.parent;
      return owner && ts.isInterfaceDeclaration(owner) && owner.name.text === "GlobalComponents" ? at : undefined;
    }
    if (ts.isSourceFile(at)) return undefined;
  }
  return undefined;
}

/**
 * §18.8.20 the component a tag names: through a global registration's
 * `typeof import('lib')['Name']`, else the symbol at `node`; aliases
 * (re-exports, `export default`, `import X from './x.vue'`) followed to the
 * declaration. Undefined when there is no constructable component type.
 */
function componentTarget(ts, checker, node, registration) {
  let symbol;
  const type = registration?.type;
  if (type && ts.isIndexedAccessTypeNode(type) && ts.isImportTypeNode(type.objectType) && type.objectType.isTypeOf && ts.isLiteralTypeNode(type.indexType) && ts.isStringLiteral(type.indexType.literal)) {
    const argument = type.objectType.argument;
    const moduleSymbol = ts.isLiteralTypeNode(argument) ? checker.getSymbolAtLocation(argument.literal) : undefined;
    const name = type.indexType.literal.text;
    symbol = moduleSymbol ? checker.getExportsOfModule(moduleSymbol).find((exported) => exported.name === name) : undefined;
  } else if (type && ts.isTypeQueryNode(type)) {
    symbol = checker.getSymbolAtLocation(rightmost(ts, type.exprName) ?? type.exprName);
  } else {
    // A registration typed in place (`DemoRaw: DefineComponent<…>`) is itself the component's declaration.
    symbol = checker.getSymbolAtLocation(registration ? registration.name : node);
  }
  if (!symbol) return undefined;
  if (symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
  const declaration = symbol.valueDeclaration ?? symbol.declarations?.[0];
  if (!declaration || !declaration.name) return undefined;
  const componentType = checker.getTypeOfSymbolAtLocation(symbol, declaration);
  const constructable = componentType.getConstructSignatures().length > 0 || (componentType.isIntersection?.() && componentType.types.some((member) => member.getConstructSignatures().length > 0));
  return constructable ? { declaration, type: componentType } : undefined;
}

/**
 * The view's referenced-symbol table (§18.8.12): one entry per declaration,
 * numbered in the order met, with its declaration text and the type names in
 * that text. Bounded by `maxSymbols` per view and `maxRefs` per text.
 */
export class SymbolTable {
  constructor(side, rewrite, { maxSymbols = DEFAULT_MAX_SYMBOLS, maxRefs = DEFAULT_MAX_REFS, idPrefix = "", refDepth = REF_DEPTH } = {}) {
    this.side = side;
    /** §18.8.15: the base side's table numbers `b0`, `b1` …, apart from the head's. */
    this.idPrefix = idPrefix;
    this.ts = side.ts;
    this.rewrite = rewrite;
    this.maxSymbols = maxSymbols;
    this.maxRefs = maxRefs;
    this.refDepth = refDepth;
    /** Records whose own refs are still to fill, in the order met (breadth first, §18.8.16). */
    this.pending = [];
    /** `fileName:pos` of a declaration → its record. */
    this.byKey = new Map();
    /** What goes out: id → `ReviewViewHoverSymbol`. */
    this.out = {};
    this.capped = 0;
    this.libNames = new WeakMap();
  }

  /** Type names declared by TypeScript's default lib (`Promise`, `Record` …): plain text, never 「未解析」. */
  libraryNames(program) {
    let names = this.libNames.get(program);
    if (names) return names;
    names = new Set();
    for (const file of program.getSourceFiles()) {
      if (!program.isSourceFileDefaultLibrary(file)) continue;
      for (const statement of file.statements) {
        if (statement.name?.text) names.add(statement.name.text);
        if (this.ts.isVariableStatement(statement)) {
          for (const declaration of statement.declarationList.declarations) if (declaration.name?.text) names.add(declaration.name.text);
        }
      }
    }
    this.libNames.set(program, names);
    return names;
  }

  isLibrary(program, declaration) {
    return program.isSourceFileDefaultLibrary(declaration.getSourceFile());
  }

  /**
   * A token's refs: the type names of its hover (`names`, from `hoverParts`)
   * matched to the declarations its definition's type nodes — and, for an
   * inferred type, its checker type — name. Unmatched names are 「未解析」.
   */
  tokenRefs(service, declaredAt, tokenNode, names, textLimit) {
    if (names.length === 0 || /\.vue$/i.test(declaredAt.fileName)) return undefined;
    const { ts } = this;
    const program = service.getProgram();
    const sourceFile = program?.getSourceFile(declaredAt.fileName);
    if (!sourceFile) return undefined;
    const at = nodeAt(ts, sourceFile, declaredAt.start);
    const declaration = at && at.parent && at.parent.name === at ? at.parent : undefined;
    if (!declaration) return undefined;
    const checker = program.getTypeChecker();
    /** Short name → every declaration met under it, in order: `A.Item` and `B.Item` are both kept. */
    const candidates = new Map();
    const add = (declarationNode) => {
      const name = declarationNode?.name?.text;
      if (!name) return;
      const list = candidates.get(name) ?? [];
      if (!list.includes(declarationNode)) list.push(declarationNode);
      candidates.set(name, list);
    };
    const pick = (name, qualifier) => {
      const list = candidates.get(name);
      if (!list) return undefined;
      if (qualifier) return list.find((candidate) => containerName(ts, candidate) === qualifier) ?? (list.length === 1 ? list[0] : undefined);
      return list.find((candidate) => !containerName(ts, candidate)) ?? list[0];
    };
    for (const id of typeNameIdentifiers(ts, this.typeBearing(declaration), 256)) add(this.resolve(checker, id));
    // A member's hover names its owner (`(method) TaskStore.update(…)`, `(property) LaunchIntent.project`).
    const owner = declaration.parent;
    if (owner && (ts.isClassDeclaration(owner) || ts.isInterfaceDeclaration(owner))) add(owner);
    else if (owner && ts.isTypeLiteralNode(owner) && owner.parent && ts.isTypeAliasDeclaration(owner.parent)) add(owner.parent);
    const sameProgram = tokenNode && tokenNode.getSourceFile() === program.getSourceFile(tokenNode.getSourceFile().fileName);
    const walked = new Set();
    const types = [];
    try {
      types.push(checker.getTypeAtLocation(declaration.name));
      if (sameProgram) {
        types.push(checker.getTypeAtLocation(tokenNode));
        // `{ project }` / `{ project: x }` hovers as the contextual type's property (`LaunchIntent.project`).
        const property = tokenNode.parent;
        if (property && (ts.isShorthandPropertyAssignment(property) || ts.isPropertyAssignment(property)) && property.name === tokenNode && ts.isObjectLiteralExpression(property.parent)) {
          const contextual = checker.getContextualType(property.parent);
          if (contextual) types.push(contextual);
        }
      }
    } catch {
      // a checker failure leaves the names it would have found unresolved
    }
    for (const type of types) {
      try {
        this.walkType(checker, type, add, walked);
      } catch {
        // as above
      }
    }
    const library = this.libraryNames(program);
    // Last resort: a name the types above do not reach (kept from source inside an instantiated
    // signature, `AgentLog["stream"]`) is looked up in the module scope of the token's file, then the declaration's.
    const scopes = [...new Set([sameProgram ? tokenNode.getSourceFile() : undefined, sourceFile, ...walked].filter(Boolean))].slice(0, 8);
    const refs = [];
    for (const { at: offset, len, name, qualifier } of names) {
      if (refs.length >= this.maxRefs || offset + len > textLimit) break;
      const target = pick(name, qualifier) ?? (qualifier ? undefined : this.inScope(checker, scopes, name));
      if (!target) {
        if (!library.has(name)) refs.push({ at: offset, len });
        continue;
      }
      if (this.isLibrary(program, target)) continue;
      const id = this.register(program, target, 1);
      if (id !== undefined) refs.push({ at: offset, len, id });
    }
    return refs.length > 0 ? refs : undefined;
  }

  /**
   * §18.8.20 a component tag's refs: the component's name in the card's
   * summary (「组件 DemoSwitch（@example-ui/core）」) linked to a symbol listing
   * its props, emits and slots. `at` is where its definition went: often a
   * global registration (`declare module 'vue' { interface GlobalComponents
   * { DemoSwitch: typeof import('@example-ui/core')['DemoSwitch'] } }`, the
   * `volar.d.ts` component libraries ship), which is followed through the
   * import and the re-exports to the declaration Volar / vue-tsc emitted
   * (`declare const _default: DefineComponent<…>` or
   * `__VLS_WithTemplateSlots<…>`). Returns the refs, the declaration's def
   * when the definition moved, and a note when it could not be followed.
   */
  componentRefs(service, at, summary) {
    const { ts } = this;
    const program = service.getProgram();
    const sourceFile = program?.getSourceFile(at.fileName);
    if (!program || !sourceFile || /\.vue$/i.test(at.fileName)) return {};
    const checker = program.getTypeChecker();
    const node = nodeAt(ts, sourceFile, at.start);
    const registration = globalRegistration(ts, node);
    let target;
    try {
      target = componentTarget(ts, checker, node, registration);
    } catch {
      target = undefined;
    }
    const note = registration ? "组件在全局组件登记表（GlobalComponents）里登记，未能找到组件本身的声明" : undefined;
    if (!target) return note ? { note } : {};
    const label = /组件 ([^（\s]+)/.exec(summary)?.[1];
    const offset = label ? summary.indexOf(label) : -1;
    let id;
    try {
      id = this.registerComponent(program, target, label ?? target.declaration.name?.getText(target.declaration.getSourceFile()) ?? "component", 1);
    } catch {
      id = undefined;
    }
    const entry = id !== undefined ? this.out[id] : undefined;
    const out = {};
    if (id !== undefined && label && offset >= 0) out.refs = [{ at: offset, len: label.length, id }];
    if (registration && entry?.def) out.def = entry.def;
    if (entry && this.byKey.get(`${target.declaration.getSourceFile().fileName}:${target.declaration.pos}:component`)?.empty) {
      out.note = "未能从 Volar / vue-tsc 生成的类型里读出这个组件的 props / emits / slots";
    }
    return out;
  }

  /** §18.8.20 the component's symbol, keyed by its declaration (one per component). */
  registerComponent(program, target, label, depth) {
    const { declaration } = target;
    const sourceFile = declaration.getSourceFile();
    const key = `${sourceFile.fileName}:${declaration.pos}:component`;
    const existing = this.byKey.get(key);
    if (existing) {
      if (existing.depth > depth) {
        existing.depth = depth;
        if (existing.filled) {
          existing.filled = false;
          this.pending.push(existing);
        }
      }
      return existing.id;
    }
    if (this.byKey.size >= this.maxSymbols) {
      this.capped += 1;
      return undefined;
    }
    const record = { id: `${this.idPrefix}${this.byKey.size}`, depth, declaration, sourceFile, program, component: true };
    this.byKey.set(key, record);
    this.describeComponent(record, target, label);
    this.out[record.id] = record.entry;
    this.pending.push(record);
    return record.id;
  }

  /**
   * The component's card text, as three TypeScript interfaces — props, emits,
   * slots — read off the instance type (`$props`, `$slots`); `on…` props are
   * the emits. What Vue itself declares (`class`, `style`, `key`, `ref`,
   * `onVnode…`) is left out, and so is every `__VLS_` helper: the card names
   * the component, never the wrapper Volar generated.
   */
  describeComponent(record, target, label) {
    const { ts } = this;
    const { declaration, sourceFile, program } = record;
    const checker = program.getTypeChecker();
    const type = target.type;
    const instances = [...type.getConstructSignatures(), ...(type.isIntersection?.() ? type.types.flatMap((member) => member.getConstructSignatures()) : [])].map((signature) => signature.getReturnType());
    const member = (name) => {
      for (const instance of instances) {
        const symbol = checker.getPropertyOfType(instance, name);
        if (symbol) return checker.getTypeOfSymbolAtLocation(symbol, declaration);
      }
      return undefined;
    };
    const fromVue = (symbol) => {
      const declarations = symbol.declarations ?? [];
      return declarations.length > 0 && declarations.every((node) => VUE_PACKAGE.test(node.getSourceFile().fileName));
    };
    const show = (t) => checker.typeToString(t, declaration, ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.UseAliasDefinedOutsideCurrentScope);
    const props = [];
    const emits = [];
    const slots = [];
    const propsType = member("$props");
    for (const symbol of propsType ? checker.getPropertiesOfType(propsType) : []) {
      if (fromVue(symbol) || symbol.name.startsWith("__VLS")) continue;
      const optional = Boolean(symbol.flags & ts.SymbolFlags.Optional);
      const symbolType = checker.getTypeOfSymbolAtLocation(symbol, declaration);
      const shown = optional ? show(symbolType).replace(/ \| undefined$/, "") : show(symbolType);
      // `onChange`, `onUpdate:modelValue`, `onFoo-bar` (a `foo-bar` event).
      const emit = /^on([A-Z][\w$:-]*)$/.exec(symbol.name);
      if (emit) emits.push({ name: emit[1][0].toLowerCase() + emit[1].slice(1), type: symbolType, shown: shown.replace(/^\((.*)\)$/s, "$1") });
      // Linked through the type without `| undefined`: the union an optional prop gets drops its alias (`SwitchSize`).
      else props.push({ name: symbol.name, optional, type: optional ? checker.getNonNullableType(symbolType) : symbolType, shown });
    }
    const slotsType = member("$slots");
    for (const symbol of slotsType ? checker.getPropertiesOfType(slotsType) : []) {
      if (fromVue(symbol) || symbol.name.startsWith("__VLS")) continue;
      const symbolType = checker.getNonNullableType(checker.getTypeOfSymbolAtLocation(symbol, declaration));
      const parameter = symbolType.getCallSignatures()[0]?.getParameters()[0];
      const parameterType = parameter?.valueDeclaration ? checker.getTypeOfSymbolAtLocation(parameter, parameter.valueDeclaration) : undefined;
      const hasProps = parameterType && checker.getPropertiesOfType(parameterType).length > 0;
      slots.push({ name: symbol.name, type: hasProps ? parameterType : undefined, shown: hasProps ? show(parameterType) : "" });
    }
    const key = (name) => (/^[A-Za-z_$][\w$]*$/.test(name) ? name : JSON.stringify(name));
    let text = "";
    const links = [];
    const line = (head, item, tail) => {
      text += head;
      if (item.type) this.linkNames(program, sourceFile, item.type, item.shown, text.length, links);
      text += `${item.shown}${tail}\n`;
    };
    const base = label.replace(/[^\w$]/g, "") || "Component";
    text += `interface ${base}Props {\n`;
    for (const prop of props) line(`  ${key(prop.name)}${prop.optional ? "?" : ""}: `, prop, ";");
    text += "}\n";
    text += `interface ${base}Emits {\n`;
    for (const emit of emits) line(`  ${key(emit.name)}: `, emit, ";");
    text += "}\n";
    text += `interface ${base}Slots {\n`;
    for (const slot of slots) line(`  ${key(slot.name)}(`, { ...slot, shown: slot.shown ? `props: ${slot.shown}` : "" }, "): any;");
    text += "}";
    let truncated = false;
    if (text.length > MAX_COMPONENT_CHARS) {
      const cut = text.lastIndexOf("\n", MAX_COMPONENT_CHARS);
      text = `${text.slice(0, cut > 0 ? cut : MAX_COMPONENT_CHARS)}\n  // …`;
      truncated = true;
    }
    record.links = links.filter((link) => link.at + link.len <= text.length);
    const entry = { name: label, kind: "component", text };
    record.empty = props.length + emits.length + slots.length === 0;
    if (truncated) entry.truncated = true;
    const symbol = declaration.name ? checker.getSymbolAtLocation(declaration.name) : undefined;
    const doc = symbol ? firstSentence(this.rewrite(ts.displayPartsToString(symbol.getDocumentationComment(checker)))) : "";
    if (doc) entry.doc = doc;
    const declared = contextNode(ts, declaration);
    const range = { start: declared.getStart(sourceFile), end: declared.end, node: declared, sourceFile };
    const def = defAt(this.side, sourceFile.fileName, (declaration.name ?? declaration).getStart(sourceFile), this.rewrite, range);
    if (def) entry.def = def;
    record.entry = entry;
  }

  /**
   * Where `shown` (the text of `type`, starting at `offset` of the card text)
   * names a declaration the table can show. The checker prints a type by the
   * name it has in the component's file (`sourceFile`), which may be an import
   * alias (`import { SwitchOption as Option }`): a name the
   * type's own declarations do not carry is looked up in that file's scope.
   */
  linkNames(program, sourceFile, type, shown, offset, links) {
    const checker = program.getTypeChecker();
    const showable = (declaration) => declaration && !declaration.name?.text?.startsWith("__VLS") && !VUE_PACKAGE.test(declaration.getSourceFile().fileName) && !this.isLibrary(program, declaration);
    const found = new Map();
    this.walkType(checker, type, (declaration) => {
      const name = declaration?.name?.text;
      if (name && showable(declaration) && !found.has(name)) found.set(name, declaration);
    });
    for (const match of shown.matchAll(/[A-Za-z_$][\w$]*/g)) {
      let declaration = found.get(match[0]);
      if (!declaration && found.size > 0 && /^[A-Z]/.test(match[0])) {
        const scoped = this.inScope(checker, [sourceFile], match[0]);
        if (scoped && showable(scoped)) declaration = scoped;
      }
      if (declaration) links.push({ at: offset + match.index, len: match[0].length, target: declaration });
    }
  }

  /** A type name visible at the top of one of `files` (imports followed), or undefined. */
  inScope(checker, files, name) {
    const { ts } = this;
    this.scopeCache ??= new WeakMap();
    for (const file of files) {
      let names = this.scopeCache.get(file);
      if (!names) {
        names = new Map();
        try {
          for (const symbol of checker.getSymbolsInScope(file, ts.SymbolFlags.Type | ts.SymbolFlags.Alias)) names.set(symbol.name, symbol);
        } catch {
          // no scope: nothing found here
        }
        this.scopeCache.set(file, names);
      }
      const symbol = names.get(name);
      const declaration = symbol ? declarationOf(ts, checker, symbol) : undefined;
      if (declaration && declarationKind(ts, declaration) !== "variable" && declarationKind(ts, declaration) !== "function") return declaration;
    }
    return undefined;
  }

  /** Where a declaration's type is written: parameters, return type and constraints of a function, a variable's annotation … */
  typeBearing(declaration) {
    const { ts } = this;
    const initializer = declaration.initializer;
    if (!declaration.type && initializer && (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer))) return initializer;
    if (ts.isVariableDeclaration(declaration) || ts.isParameter(declaration) || ts.isPropertyDeclaration(declaration) || ts.isPropertySignature(declaration)) {
      return declaration.type;
    }
    return declaration;
  }

  /** The checker has a symbol for `identifier` (one the table may not show: a type parameter, a namespace …). */
  knows(checker, identifier) {
    try {
      const symbol = checker.getSymbolAtLocation(identifier);
      return Boolean(symbol && symbol.flags !== this.ts.SymbolFlags.None && (symbol.declarations?.length ?? 0) > 0);
    } catch {
      return false;
    }
  }

  resolve(checker, identifier) {
    try {
      return declarationOf(this.ts, checker, checker.getSymbolAtLocation(identifier));
    } catch {
      return undefined;
    }
  }

  /**
   * Named types in a checker type, a few steps deep: alias, the type itself,
   * its type arguments, union members, a signature's parameters and return,
   * and the properties of an anonymous or mapped object type — what quick
   * info prints expanded (`Partial<Pick<Task, …>>` as `{ status?: TaskStatus … }`).
   */
  walkType(checker, root, add, files = new Set()) {
    const { ts } = this;
    const seen = new Set();
    let budget = 128;
    const visit = (type, depth) => {
      if (!type || seen.has(type) || budget-- <= 0 || depth > 4) return;
      seen.add(type);
      // Where an expanded type is written: its names are in scope there (see `inScope`).
      const written = (type.aliasSymbol ?? type.getSymbol?.())?.declarations?.[0]?.getSourceFile();
      if (written && !written.isDeclarationFile) files.add(written);
      if (type.aliasSymbol) {
        add(declarationOf(ts, checker, type.aliasSymbol));
        for (const argument of type.aliasTypeArguments ?? []) visit(argument, depth + 1);
      }
      if (type.isUnionOrIntersection?.()) for (const member of type.types) visit(member, depth + 1);
      const symbol = type.getSymbol?.();
      if (symbol && symbol.flags & (ts.SymbolFlags.Interface | ts.SymbolFlags.Class | ts.SymbolFlags.Enum | ts.SymbolFlags.TypeAlias)) add(declarationOf(ts, checker, symbol));
      if (type.flags & ts.TypeFlags.Object && type.objectFlags & ts.ObjectFlags.Reference) {
        for (const argument of checker.getTypeArguments(type) ?? []) visit(argument, depth + 1);
      }
      if (type.flags & ts.TypeFlags.Object && type.objectFlags & (ts.ObjectFlags.Anonymous | ts.ObjectFlags.Mapped)) {
        for (const property of checker.getPropertiesOfType(type).slice(0, 48)) {
          const declaration = property.valueDeclaration ?? property.declarations?.[0];
          visit(declaration ? checker.getTypeOfSymbolAtLocation(property, declaration) : undefined, depth + 1);
        }
      }
      for (const signature of type.getCallSignatures?.() ?? []) {
        for (const parameter of signature.getParameters()) {
          const declaration = parameter.valueDeclaration;
          if (declaration) visit(checker.getTypeOfSymbolAtLocation(parameter, declaration), depth + 1);
        }
        visit(signature.getReturnType(), depth + 1);
      }
    };
    visit(root, 0);
  }

  /**
   * The id of `declaration` in the table, adding it if new; undefined past
   * `maxSymbols`. Its own refs are filled later, by `settle`, so the table
   * grows level by level.
   */
  register(program, declaration, depth) {
    const sourceFile = declaration.getSourceFile();
    const key = `${sourceFile.fileName}:${declaration.pos}`;
    const existing = this.byKey.get(key);
    if (existing) {
      if (existing.depth > depth) {
        existing.depth = depth;
        // Met nearer the tokens: its names may now register new symbols.
        if (existing.filled) {
          existing.filled = false;
          this.pending.push(existing);
        }
      }
      return existing.id;
    }
    if (this.byKey.size >= this.maxSymbols) {
      this.capped += 1;
      return undefined;
    }
    const record = { id: `${this.idPrefix}${this.byKey.size}`, depth, declaration, sourceFile, program };
    this.byKey.set(key, record);
    try {
      this.describe(record);
    } catch {
      record.entry = { name: declaration.name?.getText(sourceFile) ?? "?", kind: declarationKind(this.ts, declaration) ?? "type", text: declaration.name?.getText(sourceFile) ?? "?" };
    }
    this.out[record.id] = record.entry;
    this.pending.push(record);
    return record.id;
  }

  /**
   * Fill the refs of the records met so far, level by level: every record of
   * the shallowest pending depth before any deeper one, so the per-view cap
   * goes to shallow names even when an earlier progress line left deeper
   * records waiting. Records at depth `below` or deeper wait
   * (a progress line drills two levels, as before §18.8.16); past `deadline`
   * only the first level is filled — what the token pass always paid for —
   * and the rest stays plain text.
   */
  settle({ below = Infinity, deadline = Infinity } = {}) {
    for (;;) {
      const waiting = this.pending.filter((record) => !record.filled);
      if (waiting.length === 0) {
        this.pending = [];
        return;
      }
      const depth = Math.min(...waiting.map((record) => record.depth));
      if (depth >= below) {
        this.pending = waiting;
        return;
      }
      const level = waiting.filter((record) => record.depth === depth);
      this.pending = waiting.filter((record) => record.depth !== depth);
      for (const [index, record] of level.entries()) {
        if (record.filled) continue;
        if (depth > 1 && Date.now() >= deadline) {
          this.pending.push(...level.slice(index));
          return;
        }
        record.filled = true;
        // New records (one level deeper) join `this.pending`.
        this.fillRefs(record);
      }
    }
  }

  /**
   * The declaration's text as the card shows it, as `pieces` of source
   * (`[from, to)`) and literal text, so a source position maps to a text offset.
   */
  describe(record) {
    const { ts } = this;
    const { declaration, sourceFile, program } = record;
    const source = sourceFile.text;
    const kind = declarationKind(ts, declaration) ?? "type";
    const startOf = (node) => {
      let start = node.getStart(sourceFile);
      if (node.modifiers?.length) {
        start = node.modifiers.end;
        while (/\s/.test(source[start] ?? "")) start += 1;
      }
      return start;
    };
    const pieces = [];
    if (kind === "class") {
      const start = startOf(declaration);
      pieces.push([start, declaration.members.pos]);
      for (const member of declaration.members) {
        pieces.push("\n  ");
        const from = member.getStart(sourceFile);
        if (member.body) pieces.push([from, member.body.getStart(sourceFile)], "{ … }");
        else pieces.push([from, member.end]);
      }
      pieces.push("\n}");
    } else if (kind === "function") {
      const start = startOf(declaration);
      pieces.push([start, declaration.body ? declaration.body.getStart(sourceFile) : declaration.end]);
    } else if (kind === "namespace") {
      const start = startOf(declaration);
      pieces.push([start, declaration.name.end], " { … }");
    } else if (kind === "variable") {
      const list = declaration.parent;
      const keyword = list && ts.isVariableDeclarationList(list) ? (list.flags & ts.NodeFlags.Const ? "const" : list.flags & ts.NodeFlags.Let ? "let" : "var") : "const";
      pieces.push(`${keyword} `);
      if (declaration.type) pieces.push([declaration.name.getStart(sourceFile), declaration.type.end]);
      else {
        const checker = program.getTypeChecker();
        pieces.push(`${declaration.name.getText(sourceFile)}: ${checker.typeToString(checker.getTypeAtLocation(declaration.name))}`);
      }
    } else {
      pieces.push([startOf(declaration), declaration.end]);
    }
    let text = "";
    const map = [];
    for (const piece of pieces) {
      if (typeof piece === "string") text += piece;
      else {
        map.push({ from: piece[0], to: piece[1], at: text.length });
        text += source.slice(piece[0], piece[1]);
      }
    }
    text = text.replace(/\s+$/, "");
    let truncated = false;
    if (text.length > MAX_HOVER_CHARS) {
      const cut = text.lastIndexOf("\n", MAX_HOVER_CHARS);
      text = text.slice(0, cut > MAX_HOVER_CHARS / 2 ? cut : MAX_HOVER_CHARS);
      truncated = true;
    }
    record.map = map;
    record.textLength = text.length;
    const entry = { name: declaration.name?.getText(sourceFile) ?? "default", kind, text };
    if (truncated) entry.truncated = true;
    const checker = program.getTypeChecker();
    const symbol = declaration.name ? checker.getSymbolAtLocation(declaration.name) : undefined;
    const doc = symbol ? firstSentence(this.rewrite(ts.displayPartsToString(symbol.getDocumentationComment(checker)))) : "";
    if (doc) entry.doc = doc;
    // §18.8.14 the range is the declaration node found here (a variable: its whole statement).
    const declared = contextNode(ts, declaration);
    const range = { start: declared.getStart(sourceFile), end: declared.end, node: declared, sourceFile };
    const def = defAt(this.side, sourceFile.fileName, (declaration.name ?? declaration).getStart(sourceFile), this.rewrite, range);
    if (def) entry.def = def;
    record.entry = entry;
  }

  /** The refs of a symbol's own text: new symbols below `refDepth`, only existing ones at it. */
  fillRefs(record) {
    if (record.component) {
      const refs = [];
      for (const link of record.links ?? []) {
        if (refs.length >= this.maxRefs) break;
        let targetId;
        if (record.depth < this.refDepth) targetId = this.register(record.program, link.target, record.depth + 1);
        else targetId = this.byKey.get(`${link.target.getSourceFile().fileName}:${link.target.pos}`)?.id;
        if (targetId !== undefined) refs.push({ at: link.at, len: link.len, id: targetId });
      }
      if (refs.length > 0) record.entry.refs = refs;
      return;
    }
    if (!record.map) return;
    const { ts } = this;
    const { declaration, program, entry } = record;
    const checker = program.getTypeChecker();
    const library = this.libraryNames(program);
    const refs = [];
    const offsetOf = (pos) => {
      for (const piece of record.map) if (pos >= piece.from && pos < piece.to) return piece.at + pos - piece.from;
      return undefined;
    };
    for (const id of typeNameIdentifiers(ts, declaration, 64)) {
      if (refs.length >= this.maxRefs) break;
      const at = offsetOf(id.getStart(record.sourceFile));
      const len = id.text.length;
      if (at === undefined || at + len > record.textLength) continue;
      const target = this.resolve(checker, id);
      if (!target) {
        // 「未解析」 only for a name the checker knows nothing of: a type parameter (`T` in
        // `interface Box<T> { value: T }`), a lib type or a namespace stays plain.
        if (!library.has(id.text) && !this.knows(checker, id)) refs.push({ at, len });
        continue;
      }
      if (this.isLibrary(program, target)) continue;
      let targetId;
      if (record.depth < this.refDepth) targetId = this.register(program, target, record.depth + 1);
      else targetId = this.byKey.get(`${target.getSourceFile().fileName}:${target.pos}`)?.id;
      if (targetId !== undefined) refs.push({ at, len, id: targetId });
    }
    if (refs.length > 0) entry.refs = refs;
    else delete entry.refs;
  }
}

// ---------------------------------------------------------------------------
// §18.8.14 dependency declaration snippets
// ---------------------------------------------------------------------------

const DEFAULT_MAX_SNIPPETS = 400;
const DEFAULT_MAX_SNIPPET_BYTES = 512 * 1024;
const DEFAULT_MAX_LINES_PER_SNIPPET = 40;
const DEFAULT_MAX_BYTES_PER_SNIPPET = 4 * 1024;

const utf8Bytes = (text) => Buffer.byteLength(text, "utf8");
const snippetBytes = (snippet) => snippet.lines.reduce((sum, line) => sum + utf8Bytes(line) + 1, 0);

/** The longest prefix of `line` within `bytes` UTF-8 bytes, never splitting a surrogate pair. */
function cutToBytes(line, bytes) {
  let out = "";
  let used = 0;
  for (const char of line) {
    const size = utf8Bytes(char);
    if (used + size > bytes) break;
    out += char;
    used += size;
  }
  return out;
}

/**
 * Body elisions of a snippet's declaration, as `{ from, to, with }`: the text
 * strictly between a body's braces and what replaces it.
 *
 * Format (§18.8.14「函数体换成一行 `…`」): the declaration's own body — a
 * function, method, constructor, accessor, or a `const f = (…) => { … }`
 * statement — keeps every line up to its `{`, then one line `  …` (indented
 * one step past the declaration), then the `}` line:
 *
 *     export function debounce<T>(fn: T, wait?: number): T {
 *       …
 *     }
 *
 * so every kept line has its original number and the two synthetic lines
 * come last (`elidedAt` points at the `…`). A class keeps its header and member signatures with each method
 * body inline as `{ … }` (as §18.8.12's class text does), so the lines after
 * the first elided multi-line body no longer carry their original numbers;
 * dependencies are almost always `.d.ts`, which have no bodies at all. A body
 * on one line becomes ` … ` in place either way. The snippet's `elidedAt` is
 * the index of the first line holding an elision: the web shows no line
 * numbers from there on.
 */
function bodyElisions(ts, node, sourceFile, text) {
  const cuts = [];
  const indentOf = (pos) => /^[ \t]*/.exec(text.slice(text.lastIndexOf("\n", pos - 1) + 1, pos))[0];
  const elide = (body, own) => {
    if (!body || !ts.isBlock(body)) return;
    const from = body.getStart(sourceFile) + 1;
    const to = body.end - 1;
    if (to <= from) return;
    if (own && text.slice(from, to).includes("\n")) {
      const indent = indentOf(node.getStart(sourceFile));
      cuts.push({ from, to, with: `\n${indent}  …\n${indent}` });
    } else cuts.push({ from, to, with: " … " });
  };
  if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
    for (const member of node.members) elide(member.body, false);
  } else if (ts.isVariableStatement(node)) {
    const [only, ...rest] = node.declarationList.declarations;
    const initializer = rest.length === 0 ? only?.initializer : undefined;
    if (initializer && (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer))) elide(initializer.body, true);
  } else elide(node.body, true);
  return cuts;
}

/**
 * `lines` (the doc comment, then from `declIndex` the declaration) cut to
 * `maxLines` / `maxBytes`, anchored on the declaration: its lines first, from
 * its first line down (`truncated` when its end does not fit; a first line
 * past the byte cap keeps what fits), then whatever budget is left goes to the
 * doc comment, nearest line first, so a long comment loses its top
 * (`commentOmitted` lines). Same rule as the Go extractor's `fitSnippet`.
 */
export function fitSnippet(lines, declIndex, maxLines, maxBytes) {
  const at = Math.max(0, Math.min(declIndex, lines.length));
  const body = [];
  let budget = maxBytes;
  let truncated = false;
  for (const line of lines.slice(at)) {
    const size = utf8Bytes(line) + 1;
    if (body.length >= maxLines || size > budget) {
      if (body.length === 0) {
        const cut = cutToBytes(line, budget - 1);
        body.push(cut);
        budget -= utf8Bytes(cut) + 1;
      }
      truncated = true;
      break;
    }
    body.push(line);
    budget -= size;
  }
  let kept = at;
  while (kept > 0 && body.length + (at - kept) < maxLines && utf8Bytes(lines[kept - 1]) + 1 <= budget) {
    kept -= 1;
    budget -= utf8Bytes(lines[kept]) + 1;
  }
  return { lines: [...lines.slice(kept, at), ...body], truncated, commentOmitted: kept };
}

/**
 * §18.8.14 the view's dependency (and TS lib) declaration snippets, keyed
 * `${external}/${path}:${startLine}`, one per declaration. Bounded per
 * snippet (`maxLinesPerSnippet`, `maxBytesPerSnippet`: cut, `truncated`) and
 * per run (`maxSnippets`, `maxSnippetBytes`: later defs get no `snippet`).
 * Built from text the services already read and an AST they already hold;
 * no language-service call of its own.
 */
export class SnippetTable {
  constructor(side, {
    maxSnippets = DEFAULT_MAX_SNIPPETS,
    maxSnippetBytes = DEFAULT_MAX_SNIPPET_BYTES,
    maxLinesPerSnippet = DEFAULT_MAX_LINES_PER_SNIPPET,
    maxBytesPerSnippet = DEFAULT_MAX_BYTES_PER_SNIPPET,
  } = {}) {
    this.side = side;
    this.maxSnippets = maxSnippets;
    this.maxSnippetBytes = maxSnippetBytes;
    this.maxLines = maxLinesPerSnippet;
    this.maxBytes = maxBytesPerSnippet;
    /** What goes out: key → `ReviewViewHoverSnippet`. */
    this.out = {};
    this.count = 0;
    this.bytes = 0;
    /** Keys left out at the per-run caps. */
    this.capped = new Set();
    this.failed = new Set();
  }

  /** Points `def` (with `external`) at its snippet, storing it first if new and within the caps. */
  attach(def, fileName, range) {
    const key = `${def.external}/${def.path}:${def.startLine ?? def.line}`;
    if (this.out[key]) {
      def.snippet = key;
      return;
    }
    if (this.failed.has(key) || this.capped.has(key)) return;
    if (this.count >= this.maxSnippets || this.bytes >= this.maxSnippetBytes) {
      this.capped.add(key);
      return;
    }
    let snippet;
    try {
      snippet = this.build(fileName, range);
    } catch {
      snippet = undefined;
    }
    if (!snippet || snippet.lines.length === 0) {
      this.failed.add(key);
      return;
    }
    const size = snippetBytes(snippet);
    if (this.bytes + size > this.maxSnippetBytes) {
      this.capped.add(key);
      return;
    }
    this.out[key] = snippet;
    this.count += 1;
    this.bytes += size;
    def.snippet = key;
  }

  /** The declaration's AST node: given, else the node spanning exactly `[range.start, range.end)`. */
  nodeOf(fileName, range) {
    if (range.node) return { node: range.node, sourceFile: range.sourceFile };
    const { ts } = this.side;
    const sourceFile = this.side.sourceFile(fileName, range.program?.());
    if (!sourceFile) return undefined;
    let node = nodeAt(ts, sourceFile, range.start);
    while (node && !ts.isSourceFile(node) && !(node.getStart(sourceFile) === range.start && node.end === range.end)) node = node.parent;
    return node && !ts.isSourceFile(node) ? { node, sourceFile } : undefined;
  }

  /** Whole lines from the doc comment's to the declaration's last, bodies elided (see `bodyElisions`), cut at the per-snippet caps anchored on the declaration (see `fitSnippet`). */
  build(fileName, range) {
    const text = this.side.text(fileName);
    const from = range.from ?? docStart(text, range.start);
    const lineFrom = text.lastIndexOf("\n", from - 1) + 1;
    let lineTo = text.indexOf("\n", Math.max(range.end - 1, from));
    if (lineTo < 0) lineTo = text.length;
    const found = this.nodeOf(fileName, range);
    const cuts = found ? bodyElisions(this.side.ts, found.node, found.sourceFile, text).sort((x, y) => x.from - y.from) : [];
    let body = "";
    let at = lineFrom;
    /** Index in `lines` of the first elided body's `…`: from there on, lines have no reliable original number. */
    let elidedAt;
    for (const cut of cuts) {
      if (cut.from < at || cut.to > lineTo) continue;
      body += text.slice(at, cut.from);
      elidedAt ??= (body.match(/\n/g)?.length ?? 0) + (cut.with.startsWith("\n") ? 1 : 0);
      body += cut.with;
      at = cut.to;
    }
    body += text.slice(at, lineTo);
    // The declaration's own first line, below its doc comment (the cuts all lie past it).
    const declIndex = range.start > lineFrom ? (text.slice(lineFrom, range.start).match(/\n/g)?.length ?? 0) : 0;
    const fitted = fitSnippet(body.split("\n").map((line) => line.replace(/\r$/, "")), declIndex, this.maxLines, this.maxBytes);
    const { lines, truncated, commentOmitted } = fitted;
    const shiftedElision = elidedAt === undefined ? undefined : elidedAt - commentOmitted;
    return {
      start: this.side.position(fileName, lineFrom).line + commentOmitted,
      lines,
      ...(truncated ? { truncated: true } : {}),
      ...(commentOmitted > 0 ? { commentOmitted } : {}),
      ...(shiftedElision !== undefined && shiftedElision >= 0 && shiftedElision < lines.length ? { elidedAt: shiftedElision } : {}),
    };
  }
}

// ---------------------------------------------------------------------------
// §18.8.18 references: who uses each definition the hovers found
// ---------------------------------------------------------------------------

const DEFAULT_MAX_REFERENCE_SYMBOLS = 400;
const DEFAULT_REFERENCES_BUDGET_MS = 30_000;
const DEFAULT_REFERENCES_PER_SYMBOL_MS = 3_000;
const DEFAULT_MAX_REFERENCES_PER_SYMBOL = 100;
const MAX_REFERENCE_TEXT = 160;
/** Projects one definition is searched in: the token's own, then the nearest others whose program has the definition's file. */
const MAX_REFERENCE_PROJECTS = 4;
const MAX_TSCONFIGS = 40;

/**
 * §18.8.18 the key a definition's references are stored under (the server
 * derives the same from a `def`): `[external|]path:line[:col]` — the column
 * keeps two names declared on one line apart (`const { store, view } = …`).
 */
export function referenceKeyOf(def) {
  if (def.module) return `${def.path}:file`;
  const at = `${def.path}:${def.line}${def.col ? `:${def.col}` : ""}`;
  return def.external ? `${def.external}|${at}` : at;
}

/**
 * The definitions to look up, each with one place to ask from (a token on
 * it) and its priority: 1 a declaration whose name is on an added line,
 * 2 a token on an added line, 3 on a context line. Lower wins; ties keep the
 * first offer. TS lib globals are left out (`lib_global`).
 */
export class ReferenceQueue {
  constructor() {
    this.byKey = new Map();
    this.order = 0;
  }

  offer(def, query, priority) {
    if (!def?.path || !def.line) return;
    const key = referenceKeyOf(def);
    const known = this.byKey.get(key);
    if (known && known.priority <= priority) return;
    this.byKey.set(key, { key, def, query, priority, order: known?.order ?? this.order++ });
  }

  sorted() {
    // In-repo definitions before dependencies within one priority.
    return [...this.byKey.values()].sort(
      (x, y) => x.priority - y.priority || Number(Boolean(x.def.external)) - Number(Boolean(y.def.external)) || x.order - y.order,
    );
  }
}

class ReferencesCancelled extends Error {}

/** Every `tsconfig.json` of the checkout (no node_modules, no dot directories), at most `MAX_TSCONFIGS`. */
function tsconfigsOf(side) {
  if (side.tsconfigs) return side.tsconfigs;
  const found = [];
  const walk = (dir, depth) => {
    if (found.length >= MAX_TSCONFIGS || depth > 6) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    if (entries.some((entry) => entry.isFile() && entry.name === "tsconfig.json")) found.push(join(dir, "tsconfig.json"));
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      walk(join(dir, entry.name), depth + 1);
    }
  };
  walk(side.dir, 0);
  side.tsconfigs = found;
  return found;
}

/** Line `line` (1-based) of `file` as the services read it. */
function lineTextOf(side, file, line) {
  const text = side.text(file);
  side.position(file, 0);
  const starts = side.lineStarts.get(file);
  const from = starts[line - 1] ?? 0;
  const to = starts[line] ?? text.length + 1;
  return text.slice(from, to - 1).replace(/\r$/, "");
}

const sharedPrefix = (x, y) => {
  let i = 0;
  while (i < x.length && i < y.length && x[i] === y[i]) i++;
  return i;
};

/** The innermost named function, method, class or variable-held function around `pos` of a TS file. */
function enclosingName(ts, sourceFile, pos) {
  let node = nodeAt(ts, sourceFile, pos);
  for (; node && !ts.isSourceFile(node); node = node.parent) {
    if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isMethodDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) && node.name) {
      const owner = (ts.isMethodDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) && node.parent && (ts.isClassDeclaration(node.parent) || ts.isClassExpression(node.parent)) && node.parent.name
        ? `${node.parent.name.text}.` : "";
      return `${owner}${node.name.getText(sourceFile)}`;
    }
    if (ts.isConstructorDeclaration(node) && node.parent?.name) return `${node.parent.name.text}.constructor`;
    if ((ts.isArrowFunction(node) || ts.isFunctionExpression(node)) && node.parent) {
      const holder = node.parent;
      if ((ts.isVariableDeclaration(holder) || ts.isPropertyAssignment(holder) || ts.isPropertyDeclaration(holder)) && holder.name && ts.isIdentifier(holder.name)) return holder.name.text;
    }
  }
  return undefined;
}

/**
 * §18.8.18 the fourth pass: `findReferences` for each queued definition, on
 * the token's own service and on up to three more projects whose program
 * holds the definition's file (a monorepo's packages). Each definition gets
 * at most `perSymbolMs` (cancelled through the host's cancellation token:
 * `too_many`); the pass stops at `deadline` (`budget`). Repo files only; the
 * definition itself is not a reference.
 */
export function referencesPass(side, queue, options, rewrite) {
  const {
    deadline,
    maxSymbols = DEFAULT_MAX_REFERENCE_SYMBOLS,
    perSymbolMs = DEFAULT_REFERENCES_PER_SYMBOL_MS,
    maxPerSymbol = DEFAULT_MAX_REFERENCES_PER_SYMBOL,
    skip = new Set(),
    changedLines = new Map(),
  } = options;
  const { ts } = side;
  const references = {};
  const skipped = {};
  const searched = new Set();
  const passStart = Date.now();
  let computed = 0;
  for (const entry of queue.sorted()) {
    if (skip.has(entry.key)) continue;
    if (entry.def.external?.startsWith("typescript@")) {
      skipped[entry.key] = "lib_global";
      continue;
    }
    if (computed >= maxSymbols || Date.now() >= deadline) {
      skipped[entry.key] = "budget";
      continue;
    }
    computed += 1;
    let until = Math.min(Date.now() + perSymbolMs, deadline);
    const found = new Map();
    let partial;
    let declared;
    try {
      const moduleFile = entry.def.module ? side.abs(entry.def.path) : undefined;
      const askAt = [{ service: entry.query.service, abs: moduleFile ?? entry.query.abs, pos: entry.query.pos }];
      declared = moduleFile ? { fileName: moduleFile, start: 0 } : entry.def.external ? undefined : definitionPosition(side, entry);
      const local = !moduleFile && declared && !isVuePath(entry.def.path) && localDeclaration(side, entry.query.service, declared);
      // A definition in a repo `.ts` file may be used from other projects of the checkout.
      if (declared && (moduleFile || !isVuePath(entry.def.path)) && !local) {
        {
          // Projects the hovers built already, then ones listing the file as a root; building a new program
          // is paid from the pass's budget, never from one definition's, and only while half of it is left.
          const others = tsconfigsOf(side)
            .filter((config) => config !== entry.query.project?.configPath)
            .sort((x, y) => sharedPrefix(y, declared.fileName) - sharedPrefix(x, declared.fileName) || x.localeCompare(y));
          let used = 1;
          let notSearched = 0;
          for (const config of others) {
            let project;
            try {
              project = side.parse(config);
            } catch {
              continue;
            }
            const built = side.services.has(project);
            if (!built && !project.fileNames.includes(declared.fileName)) {
              notSearched += 1;
              continue;
            }
            if (used >= MAX_REFERENCE_PROJECTS || (!built && Date.now() > passStart + (deadline - passStart) / 2)) {
              notSearched += 1;
              continue;
            }
            const service = side.service(project);
            if (!service.getProgram()?.getSourceFile(declared.fileName)) continue;
            used += 1;
            askAt.push({ service, abs: declared.fileName, pos: declared.start, config });
          }
          if (notSearched > 0) partial = `另有 ${notSearched} 个 TypeScript 工程未搜索`;
        }
      }
      // The per-definition clock starts once the programs are there; the first one warms the checker up.
      until = Math.min(Date.now() + perSymbolMs * (computed === 1 ? 3 : 1), deadline);
      side.cancelAt = until;
      if (local) {
        // A function's own variable or parameter can only be used in its file: highlights, not a program-wide search
        // (which, for a destructured name, also walks every property of that name).
        askAt.length = 1;
        partial = undefined;
        const highlights = entry.query.service.getDocumentHighlights(declared.fileName, declared.start, [declared.fileName]) ?? [];
        searched.add(entry.query.project?.configPath);
        for (const group of highlights) {
          for (const span of group.highlightSpans) {
            if (span.kind === "definition" || (span.fileName ?? group.fileName) !== declared.fileName) continue;
            // Only inside its scope: a destructured name's highlights also list that property elsewhere in the file.
            if (span.textSpan.start === declared.start || span.textSpan.start < local.start || span.textSpan.start >= local.end) continue;
            const ref = { fileName: declared.fileName, textSpan: span.textSpan, isWriteAccess: span.kind === "writtenReference" };
            found.set(`${ref.fileName}:${ref.textSpan.start}`, { ref, service: entry.query.service });
          }
        }
      }
      for (const ask of local ? [] : askAt) {
        if (Date.now() > until) throw new ReferencesCancelled();
        const groups = moduleFile
          ? [{ references: ask.service.getFileReferences(ask.abs) }]
          : ask.service.findReferences(ask.abs, ask.pos) ?? [];
        searched.add(ask.config ?? entry.query.project?.configPath);
        for (const group of groups) {
          for (const ref of group.references) {
            if (ref.isDefinition || ref.fileName === moduleFile) continue;
            const key = `${ref.fileName}:${ref.textSpan.start}`;
            if (found.has(key)) continue;
            found.set(key, { ref, service: ask.service });
          }
        }
      }
    } catch (error) {
      side.cancelAt = Infinity;
      if (error instanceof ReferencesCancelled || error?.name === "OperationCanceledException" || /OperationCanceled/.test(String(error?.constructor?.name))) {
        skipped[entry.key] = Date.now() >= deadline ? "budget" : "too_many";
      } else {
        skipped[entry.key] = "error";
      }
      continue;
    }
    side.cancelAt = Infinity;
    const out = [];
    for (const { ref, service } of found.values()) {
      const file = ref.fileName;
      if (/[\\/]node_modules[\\/]/.test(file)) continue;
      const inRepo = relative(side.dir, file);
      if (inRepo.startsWith("..") || isAbsolute(inRepo)) continue;
      const path = inRepo.split(sep).join("/");
      const at = side.position(file, ref.textSpan.start);
      // The definition's own name, when a service lists it without isDefinition.
      if (declared && declared.fileName === file && declared.start === ref.textSpan.start) continue;
      const raw = lineTextOf(side, file, at.line);
      const trimmed = raw.replace(/^\s+/, "");
      const cut = raw.length - trimmed.length;
      const item = { path, line: at.line, col: at.col, len: ref.textSpan.length };
      if (trimmed) {
        item.text = trimmed.slice(0, MAX_REFERENCE_TEXT);
        if (at.col - 1 - cut < MAX_REFERENCE_TEXT) item.textCol = Math.max(0, at.col - 1 - cut);
      }
      if (!isVuePath(file)) {
        try {
          const sourceFile = side.sourceFile(file, service.getProgram());
          if (sourceFile) {
            const name = enclosingName(ts, sourceFile, ref.textSpan.start);
            if (name) item.in = name;
            if (ref.isWriteAccess && writes(ts, nodeAt(ts, sourceFile, ref.textSpan.start))) item.write = true;
          }
        } catch {
          // no enclosing name
        }
      }
      out.push(item);
    }
    // Places in the diff's changed lines first, then by path and line; the count is kept whole.
    const changed = (item) => (changedLines.get(item.path)?.has(item.line) ? 0 : 1);
    out.sort((x, y) => changed(x) - changed(y) || x.path.localeCompare(y.path) || x.line - y.line || x.col - y.col);
    references[entry.key] = { total: out.length, refs: out.slice(0, maxPerSymbol), ...(partial ? { partial } : {}) };
  }
  side.cancelAt = Infinity;
  const scope = [...searched].filter(Boolean).map((config) => relative(side.dir, dirname(config)).split(sep).join("/") || ".");
  return { references, skipped, computed, scope };
}

/**
 * The scope (`{ start, end }` offsets) of a name declared inside a function
 * or block, or false for one at a module's top level or a class member.
 */
function localDeclaration(side, service, declared) {
  const { ts } = side;
  let sourceFile;
  try {
    sourceFile = side.sourceFile(declared.fileName, service.getProgram());
  } catch {
    return false;
  }
  if (!sourceFile) return false;
  const name = nodeAt(ts, sourceFile, declared.start);
  let declaration = name?.parent;
  while (declaration && ts.isBindingElement(declaration)) declaration = declaration.parent?.parent;
  if (!declaration || !(ts.isVariableDeclaration(declaration) || ts.isParameter(declaration) || ts.isFunctionDeclaration(declaration) || ts.isClassDeclaration(declaration))) return false;
  // A `var` is scoped to its function, not its block: the whole function, or not local at all.
  const list = ts.isVariableDeclaration(declaration) ? declaration.parent : undefined;
  if (list && ts.isVariableDeclarationList(list) && !(list.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const | ts.NodeFlags.Using))) {
    for (let current = list.parent; current && !ts.isSourceFile(current); current = current.parent) {
      if (ts.isFunctionLike(current)) return { start: current.getStart(sourceFile), end: current.end };
      if (ts.isModuleBlock(current) || ts.isClassStaticBlockDeclaration?.(current)) return false;
    }
    return false;
  }
  for (let current = declaration.parent; current && !ts.isSourceFile(current); current = current.parent) {
    if (ts.isFunctionLike(current) || ts.isBlock(current) || ts.isCaseClause(current) || ts.isForStatement(current) || ts.isForOfStatement(current) || ts.isForInStatement(current)) {
      // The scope: a parameter's function, else the innermost function or block holding the declaration.
      let scope = current;
      while (scope.parent && !ts.isFunctionLike(scope) && !ts.isBlock(scope)) scope = scope.parent;
      return { start: scope.getStart(sourceFile), end: scope.end };
    }
    if (ts.isModuleBlock(current) || ts.isClassLike(current)) return false;
  }
  return false;
}

/**
 * An assignment's target or a `++` / `--` operand. TS's `isWriteAccess` also
 * counts an import binding and a shorthand property (`{ payload }`), which a
 * reader would not call writing.
 */
function writes(ts, node) {
  let target = node;
  while (target.parent && (ts.isPropertyAccessExpression(target.parent) || ts.isElementAccessExpression(target.parent)) && target.parent.expression !== target) target = target.parent;
  while (target.parent && ts.isParenthesizedExpression(target.parent)) target = target.parent;
  const parent = target.parent;
  if (!parent) return false;
  if (ts.isBinaryExpression(parent) && parent.left === target) {
    const kind = parent.operatorToken.kind;
    return kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment;
  }
  if ((ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent))) {
    return parent.operator === ts.SyntaxKind.PlusPlusToken || parent.operator === ts.SyntaxKind.MinusMinusToken;
  }
  return false;
}

/** Where the definition's name is, to ask other projects from: the token itself for a declaration, else its definition. */
function definitionPosition(side, entry) {
  if (entry.query.selfPos !== undefined) return { fileName: entry.query.abs, start: entry.query.selfPos };
  try {
    const first = entry.query.service.getDefinitionAtPosition(entry.query.abs, entry.query.pos)?.[0];
    return first ? { fileName: first.fileName, start: first.textSpan.start } : undefined;
  } catch {
    return undefined;
  }
}

// The AX wrapper verifies this capability before passing a repository tree.
export const AX_BUNDLED_EXTRACTOR_VERSION = 1;
export const AX_HOVER_DIAGNOSTIC_METADATA_VERSION = 2;

export function extract(request) {
  const started = Date.now();
  const deadline = request.budgetMs ? started + request.budgetMs : Infinity;
  const timing = {};
  const maxTokens = request.maxTokensPerFile ?? DEFAULT_MAX_TOKENS_PER_FILE;
  const extraPrefixes = (request.rewrite ?? []).map((entry) => entry.from);
  const result = { head: { files: {}, diagnostics: [], unindexed: [] }, timing };
  const wantVue = request.head.files.some((file) => isVuePath(file.path)) || (request.base?.files ?? []).some((file) => file.lines?.length && isVuePath(file.path));

  let t = Date.now();
  const bundledOnly = request.bundledOnly === true;
  const nativeVueWorkspace = request.nativeVueWorkspace === true;
  if (nativeVueWorkspace && bundledOnly) throw new Error("Vue workspace and bundled-only extraction cannot be combined");
  const nativeSide = (side) => {
    const probe = nativeVueWorkspace ? side.files.find(file => isVuePath(file.path))?.path : undefined;
    return new Side(side.dir, request.fallbackTypescript, nativeVueWorkspace ? Boolean(probe) : wantVue,
      bundledOnly, nativeVueWorkspace, probe, side === request.base && request.optionalVueBase === true);
  };
  const head = nativeSide(request.head);
  const base = request.base ? nativeSide(request.base) : undefined;
  head.cacheRoot = request.cacheRoot;
  if (base) base.cacheRoot = request.cacheRoot;
  timing.loadMs = Date.now() - t;
  result.typescript = { version: head.ts.version, from: head.tsFrom };
  const vue = head.vue ?? (nativeVueWorkspace ? base?.vue : undefined);
  if (vue) result.vue = { version: vue.version };
  const prefixes = [head.dir, request.head.dir, ...extraPrefixes];
  if (base) prefixes.push(base.dir, request.base.dir);
  const rewrite = makePathRewriter(prefixes);

  // Base first, on its own services: nothing has asked it for hovers.
  const withDiagnostics = request.diagnostics !== false;
  const idPrefix = request.symbolIdPrefix ?? "";
  if (base) {
    t = Date.now();
    result.base = { typescript: { version: base.ts.version, from: base.tsFrom }, diagnostics: [], failed: [] };
    for (const file of withDiagnostics ? request.base.files : []) {
      const abs = base.abs(file.path);
      if (!base.sys.fileExists(abs)) continue;
      if (isVuePath(file.path) && !base.vue) {
        // No Volar on the base side: nothing to compare the head's errors with.
        result.base.failed.push({ path: file.as ?? file.path, reason: base.vueProblem ?? "没有 Vue 语言服务" });
        continue;
      }
      try {
        for (const diagnostic of base.diagnostics(abs, rewrite) ?? []) {
          result.base.diagnostics.push({ path: file.as ?? file.path, ...diagnostic });
        }
      } catch (error) {
        result.base.failed.push({ path: file.as ?? file.path, reason: String(error?.message ?? error) });
      }
    }
    timing.baseDiagnosticsMs = Date.now() - t;
  }

  t = Date.now();
  const failedHead = new Set();
  for (const file of withDiagnostics ? request.head.files : []) {
    const abs = head.abs(file.path);
    if (!head.sys.fileExists(abs) || (isVuePath(file.path) && !head.vue)) continue;
    try {
      const diagnostics = head.diagnostics(abs, rewrite);
      if (!diagnostics) continue;
      for (const diagnostic of diagnostics) result.head.diagnostics.push({ path: file.path, ...diagnostic });
    } catch (error) {
      failedHead.add(file.path);
      result.head.unindexed.push({ path: file.path, reason: `诊断失败：${String(error?.message ?? error).slice(0, 200)}` });
    }
  }
  timing.headDiagnosticsMs = Date.now() - t;

  // Hovers: added lines of every file first, then context lines while the budget lasts (§18.8.8 risk 6).
  t = Date.now();
  const symbols = new SymbolTable(head, rewrite, { maxSymbols: request.maxSymbols, maxRefs: request.maxRefs, refDepth: request.refDepth, idPrefix });
  head.snippets = new SnippetTable(head, {
    maxSnippets: request.maxSnippets,
    maxSnippetBytes: request.maxSnippetBytes,
    maxLinesPerSnippet: request.maxLinesPerSnippet,
    maxBytesPerSnippet: request.maxBytesPerSnippet,
  });
  const jobs = [];
  const fullMaxLines = request.fullMaxLines ?? DEFAULT_FULL_MAX_LINES;
  const unchangedOmitted = [];
  if (request.head.files.some((file) => file.full)) result.head.full = true;
  // §18.8.18 the definitions the hovers reach, for the references pass.
  const referenceQueue = request.references ? new ReferenceQueue() : undefined;
  for (const file of request.head.files) {
    if (failedHead.has(file.path)) continue;
    const abs = head.abs(file.path);
    if (!head.sys.fileExists(abs)) {
      result.head.unindexed.push({ path: file.path, reason: "文件不存在" });
      continue;
    }
    try {
      // §18.8.17 a long file keeps to its diff lines.
      let full = Boolean(file.full);
      if (full && fullMaxLines > 0) {
        const text = head.sys.readFile(abs) ?? "";
        const lineCount = text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
        if (lineCount > fullMaxLines) {
          full = false;
          unchangedOmitted.push({ path: file.path, reason: `超过 ${fullMaxLines} 行`, lines: lineCount });
        }
      }
      const planned = planFile(head, abs, file.path, file.lines, full);
      if (planned.reason) {
        result.head.unindexed.push({ path: file.path, reason: planned.reason });
        continue;
      }
      referenceQueue?.offer({ path: file.path, line: 1, module: true }, { service: planned.service, project: planned.project, abs }, 2);
      jobs.push({
        path: file.path,
        abs,
        vue: isVuePath(file.path),
        text: head.sys.readFile(abs) ?? "",
        service: planned.service,
        project: planned.project,
        spans: planned.spans,
        added: file.added ? new Set(file.added) : undefined,
        // §18.8.17 the diff lines of a `full` file: the rest are asked last.
        diff: full ? new Set(file.lines) : undefined,
        tokens: [],
        seen: new Set(),
        defs: new Map(),
        defRefs: new Map(),
        symbols,
        truncated: false,
        skipped: 0,
        skippedLines: new Set(),
      });
    } catch (error) {
      result.head.unindexed.push({ path: file.path, reason: `悬停失败：${String(error?.message ?? error).slice(0, 200)}` });
    }
  }
  if (unchangedOmitted.length > 0) result.head.unchangedOmitted = unchangedOmitted;
  timing.planMs = Date.now() - t;

  // §18.8.5 incremental: what the new side has so far, after each hover pass (tokens copied, sorted).
  const progress = (pass) => {
    if (!request.onProgress) return;
    // A progress line drills two levels; the deeper ones are filled once, at the end.
    symbols.settle({ below: 2 });
    const files = {};
    for (const job of jobs) {
      if (job.failed && job.tokens.length === 0) continue;
      files[job.path] = { tokens: [...job.tokens].sort((x, y) => x.line - y.line || x.col - y.col), ...truncationOf(job) };
    }
    request.onProgress({
      ...result,
      head: {
        ...result.head,
        files,
        ...(symbols.byKey.size > 0 ? { symbols: symbols.out } : {}),
        ...(head.snippets.count > 0 ? { snippets: head.snippets.out } : {}),
      },
      progress: { pass },
    });
  };

  t = Date.now();
  const skipped = { added: 0, context: 0 };
  for (const pass of ["added", "context"]) {
    for (const job of jobs) {
      for (const span of job.spans) {
        if (job.diff && !job.diff.has(span.line)) continue;
        const isAdded = !job.added || job.added.has(span.line);
        if ((pass === "added") !== isAdded) continue;
        if (job.failed) break;
        if (job.tokens.length >= maxTokens) {
          job.truncated = true;
          break;
        }
        if (Date.now() >= deadline) {
          skipped[pass] += 1;
          job.skipped += 1;
          job.skippedLines.add(span.line);
          continue;
        }
        try {
          const token = answerSpan(head, job, span, rewrite);
          if (token) job.tokens.push(token);
          if (token?.def && referenceQueue) {
            referenceQueue.offer(
              token.def,
              { service: job.service, project: job.project, abs: job.abs, pos: span.pos, ...(span.self ? { selfPos: span.pos } : {}) },
              pass === "added" ? (span.self ? 1 : 2) : 3,
            );
          }
        } catch (error) {
          job.failed = `悬停失败：${String(error?.message ?? error).slice(0, 200)}`;
        }
      }
    }
    timing[pass === "added" ? "hoverAddedMs" : "hoverContextMs"] = Date.now() - t;
    progress(pass);
    t = Date.now();
  }
  const settle = () => {
    result.head.files = {};
    const failed = new Set(result.head.unindexed.map((entry) => entry.path));
    for (const job of jobs) {
      if (job.failed && job.tokens.length === 0) {
        if (!failed.has(job.path)) result.head.unindexed.push({ path: job.path, reason: job.failed });
        continue;
      }
      job.tokens.sort((x, y) => x.line - y.line || x.col - y.col);
      result.head.files[job.path] = { tokens: job.tokens, ...truncationOf(job) };
    }
    // Diff lines' symbols drill to full depth before the other lines start (§18.8.17).
    symbols.settle({ deadline });
    if (symbols.byKey.size > 0) result.head.symbols = symbols.out;
    if (symbols.capped > 0) result.head.symbolsCapped = symbols.capped;
    if (head.snippets.count > 0) result.head.snippets = head.snippets.out;
    if (head.snippets.capped.size > 0) result.head.snippetsCapped = head.snippets.capped.size;
    const unchanged = jobs.filter((job) => job.skippedUnchanged > 0);
    if (skipped.added + skipped.context > 0 || unchanged.length > 0) {
      const left = jobs.filter((job) => job.skipped > 0);
      result.head.skipped = {
        ...skipped,
        files: left.map((job) => job.path),
        lines: Object.fromEntries(left.map((job) => [job.path, [...job.skippedLines].sort((x, y) => x - y)])),
        ...(unchanged.length > 0
          ? { unchanged: unchanged.reduce((sum, job) => sum + job.skippedUnchanged, 0), unchangedFiles: unchanged.map((job) => job.path) }
          : {}),
      };
    }
  };
  settle();
  if (base) hoverDeletedLines(request, base, result.base, rewrite, deadline, maxTokens, timing);

  // §18.8.17 the fourth pass: a `full` file's other lines, once every diff line is done.
  const full = jobs.filter((job) => job.diff && !job.failed);
  if (full.length > 0) {
    if (request.onProgress) request.onProgress({ ...result, head: { ...result.head, files: { ...result.head.files } }, progress: { pass: "diff" } });
    t = Date.now();
    for (const job of full) {
      job.skippedUnchanged = 0;
      for (const span of job.spans) {
        if (job.diff.has(span.line)) continue;
        if (job.failed) break;
        if (job.tokens.length >= maxTokens) {
          job.unchangedTruncated = true;
          break;
        }
        if (Date.now() >= deadline) {
          job.skippedUnchanged += 1;
          continue;
        }
        try {
          const token = answerSpan(head, job, span, rewrite);
          if (token) job.tokens.push(token);
          // §18.8.18 priority 4: an unchanged line's definitions come last in the references pass.
          if (token?.def && referenceQueue) referenceQueue.offer(token.def, { service: job.service, project: job.project, abs: job.abs, pos: span.pos, ...(span.self ? { selfPos: span.pos } : {}) }, 4);
        } catch {
          // A failure past the diff lines leaves the file with what it has; its diff lines stand.
          break;
        }
      }
    }
    timing.hoverUnchangedMs = Date.now() - t;
    settle();
  }
  if (referenceQueue) {
    // §18.8.18 its own budget, after every hover pass: never takes hover time.
    t = Date.now();
    const options = request.references;
    const changedLines = new Map(request.head.files.filter((file) => file.added).map((file) => [file.path, new Set(file.added)]));
    const found = referencesPass(head, referenceQueue, {
      deadline: Date.now() + (options.budgetMs ?? DEFAULT_REFERENCES_BUDGET_MS),
      maxSymbols: options.maxSymbols,
      perSymbolMs: options.perSymbolMs,
      maxPerSymbol: options.maxPerSymbol,
      skip: new Set(options.skip ?? []),
      changedLines,
    }, rewrite);
    if (Object.keys(found.references).length > 0) result.head.references = found.references;
    if (Object.keys(found.skipped).length > 0) result.head.referencesSkipped = found.skipped;
    result.head.referencesScope = found.scope;
    timing.referencesMs = Date.now() - t;
  }
  timing.hoverMs = (timing.hoverAddedMs ?? 0) + (timing.hoverContextMs ?? 0) + (timing.hoverDeletedMs ?? 0) + (timing.hoverUnchangedMs ?? 0);
  timing.totalMs = Date.now() - started;
  return result;
}

/** A head file's cut flags: `truncated` (its diff lines), §18.8.17 `unchangedTruncated` (its other lines only). */
function truncationOf(job) {
  return { ...(job.truncated ? { truncated: true } : {}), ...(job.unchangedTruncated ? { unchangedTruncated: true } : {}) };
}

/**
 * §18.8.15 the third pass: identifiers on the deleted lines, asked of the
 * base side's services (its diagnostics are taken already, risk 4) until the
 * deadline the new side's passes left. Tokens go to `out.files` under the
 * head path; their defs are base paths, their symbols `b…` ids.
 */
function hoverDeletedLines(request, base, out, rewrite, deadline, maxTokens, timing) {
  const wanted = request.base.files.filter((file) => file.lines?.length);
  if (wanted.length === 0) return;
  const t = Date.now();
  // Base ids start with `b` (the server tells the sides apart by it), a follow-up pass's prefix after that.
  const symbols = new SymbolTable(base, rewrite, { maxSymbols: request.maxSymbols, maxRefs: request.maxRefs, refDepth: request.refDepth, idPrefix: `b${request.symbolIdPrefix ?? ""}` });
  const files = {};
  const unindexed = [];
  const skipped = { deleted: 0, files: [], lines: {} };
  for (const file of wanted) {
    const headPath = file.as ?? file.path;
    const abs = base.abs(file.path);
    if (!base.sys.fileExists(abs)) {
      unindexed.push({ path: headPath, reason: "旧版本中没有这个文件" });
      continue;
    }
    let planned;
    try {
      planned = planFile(base, abs, file.path, file.lines);
    } catch (error) {
      unindexed.push({ path: headPath, reason: `悬停失败：${String(error?.message ?? error).slice(0, 200)}` });
      continue;
    }
    if (planned.reason) {
      unindexed.push({ path: headPath, reason: planned.reason });
      continue;
    }
    const job = {
      path: file.path,
      abs,
      vue: isVuePath(file.path),
      text: base.sys.readFile(abs) ?? "",
      service: planned.service,
      seen: new Set(),
      defs: new Map(),
      defRefs: new Map(),
      symbols,
    };
    const tokens = [];
    let truncated = false;
    let failed;
    let left = 0;
    const leftLines = new Set();
    for (const span of planned.spans) {
      if (tokens.length >= maxTokens) {
        truncated = true;
        break;
      }
      if (Date.now() >= deadline) {
        left += 1;
        leftLines.add(span.line);
        continue;
      }
      try {
        const token = answerSpan(base, job, span, rewrite);
        if (token) tokens.push(token);
      } catch (error) {
        failed = `悬停失败：${String(error?.message ?? error).slice(0, 200)}`;
        break;
      }
    }
    if (left > 0) {
      skipped.deleted += left;
      skipped.files.push(headPath);
      skipped.lines[headPath] = [...leftLines].sort((x, y) => x - y);
    }
    if (failed && tokens.length === 0) {
      unindexed.push({ path: headPath, reason: failed });
      continue;
    }
    tokens.sort((x, y) => x.line - y.line || x.col - y.col);
    files[headPath] = { tokens, ...(truncated ? { truncated: true } : {}) };
  }
  out.files = files;
  symbols.settle({ deadline });
  if (symbols.byKey.size > 0) out.symbols = symbols.out;
  if (skipped.deleted > 0) out.skipped = skipped;
  if (unindexed.length > 0) out.unindexed = unindexed;
  timing.hoverDeletedMs = Date.now() - t;
}

// ---------------------------------------------------------------------------
// §18.8.19 serve mode: one long-lived process per (project, sha), answering
// the peek's whole-file lookups — quick info with its drill-down table, and
// references — one NDJSON request at a time on stdin.
// ---------------------------------------------------------------------------

const LOOKUP_MAX_SYMBOLS = 500;
const LOOKUP_REF_DEPTH = 6;
const LOOKUP_REFERENCES_BUDGET_MS = 10_000;
const LOOKUP_REFERENCES_PER_SYMBOL_MS = 5_000;

/**
 * The lookup service of one checkout. `init`: `{ dir, fallbackTypescript?,
 * cacheRoot?, rewrite?: [{ from }] }`. `handle(request)` answers
 * `{ kind: "quickinfo" | "references" | "fileReferences", file, from?, line, col }` where `file`
 * is an absolute path (in the checkout, or a dependency file under the cache
 * root) and `from` a repo path whose project a dependency file is asked in.
 */
export function createLookup(init) {
  const side = new Side(init.dir, init.fallbackTypescript, existsSync(join(init.dir, "node_modules", "vue")));
  side.cacheRoot = init.cacheRoot;
  const rewrite = makePathRewriter([side.dir, init.dir, ...(init.rewrite ?? []).map((entry) => entry.from)]);
  let counter = 0;

  /** The project to ask `abs` in: the nearest tsconfig above it in the checkout, else `from`'s, with `abs` as an extra root. */
  const projectOf = (abs, from) => {
    const inside = relative(side.dir, abs);
    if (!inside.startsWith("..") && !isAbsolute(inside) && !/[\\/]node_modules[\\/]/.test(abs)) {
      const project = side.projectFor(abs);
      if (project) return project;
    }
    const project = from ? side.projectFor(side.abs(from)) : undefined;
    if (project && !project.fileNames.includes(abs)) project.extraRoots.add(abs);
    return project;
  };

  /** The identifier span of `abs` covering line:col, with its service. */
  const spanAt = (abs, from, line, col) => {
    if (isVuePath(abs) && !side.vue) return { reason: side.vueProblem ?? "没有 Vue 语言服务" };
    const project = projectOf(abs, from);
    if (!project) return { reason: "没有 tsconfig.json" };
    const service = side.service(project);
    let spans;
    if (isVuePath(abs)) {
      service.getProgram();
      spans = vueSpans(side, side.languages.get(service), abs, new Set([line]));
    } else {
      const sourceFile = service.getProgram()?.getSourceFile(abs);
      if (!sourceFile) return { reason: "不在 TS 工程中" };
      spans = identifierSpans(side.ts, sourceFile, new Set([line]), (pos) => sourceFile.getLineAndCharacterOfPosition(pos).line + 1, 0, true);
    }
    const target = positionAt(side, abs, line, col);
    const span = spans.find((each) => each.pos <= target && target < each.pos + each.width);
    return span ? { span, service, project } : { reason: "none" };
  };

  const quickinfo = (request) => {
    const abs = realOf(request.file);
    const found = spanAt(abs, request.from, request.line, request.col);
    if (!found.span) return found.reason === "none" ? { status: "none" } : { status: "unavailable", reason: found.reason };
    counter += 1;
    const symbols = new SymbolTable(side, rewrite, { maxSymbols: LOOKUP_MAX_SYMBOLS, refDepth: LOOKUP_REF_DEPTH, idPrefix: `q${counter}.` });
    const path = displayPath(side, abs, rewrite);
    const job = {
      path, abs, vue: isVuePath(abs), text: side.text(abs), service: found.service, project: found.project,
      spans: [found.span], tokens: [], seen: new Set(), defs: new Map(), defRefs: new Map(), symbols, truncated: false, skipped: 0, skippedLines: new Set(),
    };
    const token = answerSpan(side, job, found.span, rewrite);
    if (!token) return { status: "none" };
    symbols.settle({ deadline: Date.now() + 5_000 });
    return { status: "ready", token, ...(symbols.byKey.size > 0 ? { symbols: symbols.out } : {}) };
  };

  const references = (request) => {
    const abs = realOf(request.file);
    const queue = new ReferenceQueue();
    let def;
    if (request.kind === "fileReferences") {
      const project = projectOf(abs, request.from);
      const service = project && side.service(project);
      if (!service?.getProgram()?.getSourceFile(abs)) return { status: "unavailable", reason: "文件不在 TypeScript 工程中" };
      def = { path: displayPath(side, abs, rewrite), line: 1, module: true };
      queue.offer(def, { service, project, abs }, 1);
    } else {
      const found = spanAt(abs, request.from, request.line, request.col);
      if (!found.span) return found.reason === "none" ? { status: "none" } : { status: "unavailable", reason: found.reason };
      const { service, project, span } = found;
      def = span.specifier ? moduleDefinition(side, service, abs, span.specifier)
        : span.self ? { path: displayPath(side, abs, rewrite), line: request.line, col: side.position(abs, span.pos).col }
        : definitionOf(side, service, abs, span.pos, rewrite)?.def;
      if (!def) return { status: "none" };
      queue.offer(def, { service, project, abs, pos: span.pos, ...(span.self ? { selfPos: span.pos } : {}) }, 1);
    }
    const out = referencesPass(side, queue, {
      deadline: Date.now() + LOOKUP_REFERENCES_BUDGET_MS,
      perSymbolMs: LOOKUP_REFERENCES_PER_SYMBOL_MS,
      maxPerSymbol: request.maxPerSymbol,
    }, rewrite);
    const key = referenceKeyOf(def);
    if (out.references[key]) return { status: "ready", def, set: out.references[key], scope: out.scope };
    return { status: "skipped", def, reason: out.skipped[key] ?? "error" };
  };

  return {
    typescript: { version: side.ts.version, from: side.tsFrom },
    handle(request) {
      if (request.kind === "quickinfo") return quickinfo(request);
      if (request.kind === "references" || request.kind === "fileReferences") return references(request);
      return { status: "unavailable", reason: `unknown kind ${request.kind}` };
    },
  };
}

function realOf(file) {
  try {
    return realpathSync(file);
  } catch {
    return file;
  }
}

/** Offset of 1-based line / UTF-16 column `col` in `abs`. */
function positionAt(side, abs, line, col) {
  side.position(abs, 0);
  const starts = side.lineStarts.get(abs);
  return (starts[line - 1] ?? 0) + col - 1;
}

/** A file as the card names it: repo-relative, or a dependency's path inside its package. */
function displayPath(side, abs, rewrite) {
  const pkg = packageOfPath(abs);
  if (pkg) return pkg.inner;
  const inRepo = relative(side.dir, abs);
  if (!inRepo.startsWith("..") && !isAbsolute(inRepo)) return inRepo.split(sep).join("/");
  return rewrite(abs).split("/").at(-1) ?? abs;
}

/** `--serve <init.json>`: one JSON request per stdin line, one answer per stdout line (`{ id, ...answer }`). */
async function serve(initPath) {
  let lookup;
  try {
    lookup = createLookup(JSON.parse(readFileSync(initPath, "utf8")));
    writeAllSync(1, `${JSON.stringify({ ready: true, typescript: lookup.typescript })}\n`);
  } catch (error) {
    writeAllSync(1, `${JSON.stringify({ ready: false, error: String(error?.message ?? error) })}\n`);
    process.exit(1);
  }
  const { createInterface } = await import("node:readline");
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.trim()) continue;
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      continue;
    }
    let answer;
    try {
      answer = lookup.handle(request);
    } catch (error) {
      answer = { status: "unavailable", reason: String(error?.message ?? error).slice(0, 300) };
    }
    writeAllSync(1, `${JSON.stringify({ id: request.id, ...answer })}\n`);
  }
}

/** `writeSync` until all of `text` is out; a non-blocking pipe that is full (EAGAIN) is waited on. */
export function writeAllSync(fd, text) {
  const buffer = Buffer.from(text, "utf8");
  let offset = 0;
  while (offset < buffer.length) {
    try {
      offset += writeSync(fd, buffer, offset, buffer.length - offset);
    } catch (error) {
      if (error?.code !== "EAGAIN") throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href && process.argv[2] === "--serve") {
  await serve(process.argv[3]);
} else if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const requestPath = process.argv[2];
  if (!requestPath) {
    process.stderr.write("usage: ci-agent-hover-ts <request.json>\n");
    process.exit(2);
  }
  try {
    const request = JSON.parse(readFileSync(requestPath, "utf8"));
    if (request.progress) {
      // Written out whole before hovering goes on (§18.8.5): an async write of a large line would sit
      // behind the next pass's synchronous work, and the server only reads complete lines.
      request.onProgress = (partial) => writeAllSync(1, `${JSON.stringify({ progress: partial.progress.pass, result: partial })}\n`);
    }
    const result = extract(request);
    // The result is always the last line; progress lines (if any) come before it.
    process.stdout.write(JSON.stringify(result));
  } catch (error) {
    process.stdout.write(JSON.stringify({ error: String(error?.message ?? error) }));
    process.exit(1);
  }
}
