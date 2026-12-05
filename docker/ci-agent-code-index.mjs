#!/usr/bin/env node
/**
 * ci-agent-code-index: §18.5 code index of one checkout (runner image, no network).
 *
 *   node ci-agent-code-index.mjs <request.json>
 *   request: { dir, out, previous?, fallbackTypescript? }
 *
 * Walks every TS / Vue source of `dir` on the repo's own TypeScript program
 * (Vue through Volar — the same `Side` as the hover extractor, so the same
 * tsconfig discovery and module resolution) and writes, gzipped, to `out`:
 *
 * - symbols: functions, methods (interface method signatures included),
 *   classes, functions assigned to variables / properties, route handlers,
 *   top-level values and type declarations; one per `.vue` file for the
 *   component. Ids are `path#Container.name`, without line numbers, so an
 *   edge into a file that only moved lines stays valid in the cache.
 * - edges: call (call / new / JSX tag), render (component used in a template,
 *   JSX or a route), lazy (dynamic import), ref (function passed as a value),
 *   member (property of a symbol, e.g. a Pinia store member), value, type,
 *   impl (interface or base method → the class's own method).
 * - route fragments: Vue Router records, Fastify / Express routes and hooks;
 *   reads of route-meta permission keys.
 *
 * `previous` (an earlier index of the same project) is the cache: a file whose
 * content hash is unchanged keeps its entry; changed files are walked again,
 * and files whose edges resolve into a changed file are walked too only when
 * that file's symbol table changed. The result is the same as a cold build.
 *
 * stdout: one JSON line `{ ok, stats, typescript, vue? }` or `{ error }`.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { Side } from "./ci-agent-hover-ts.mjs";

export const INDEX_VERSION = 9;
const SOURCE = /\.(ts|tsx|mts|cts|vue)$/;
const HTTP_METHODS = new Set(["get", "post", "put", "delete", "patch", "head", "options", "all"]);
// An object with `path` and one of these is a Vue Router record. One with only name / meta / props
// (a leaf route) counts only inside a record's `children`; otherwise any `{ path, name }` would.
const ROUTE_KEYS = new Set(["component", "components", "children", "redirect", "beforeEnter"]);
const WEAK_ROUTE_KEYS = new Set(["name", "meta", "props", "alias"]);
const HOOK_NAMES = new Set(["onRequest", "preParsing", "preValidation", "preHandler"]);
/** A function body that refuses the request itself: `reply.code(401)`, `status(403)`, `statusCode: 401`. */
const DENIES = /\.(?:code|status)\(\s*40[13]\b|statusCode\s*[:=]\s*40[13]\b/;
const PERM_META = /perm|auth|role|access|privilege|scope/i;
const GUARD_CALL = /^(?:authorized?|(?:require|assert|ensure|authorize|check|can|has|verify)[A-Z]\w*)$/;
const GUARD_WORD = /auth|perm|owner|admin|level|role|user|manager|access|login|scope|member|group|project/i;

const sha1 = (text) => createHash("sha1").update(text).digest("hex");

function lineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1);
  return starts;
}
function lineAt(starts, pos) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= pos) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

/** What, besides the sources, decides how imports resolve: a change to any of them makes the cache useless. */
const CONFIG_FILE = /^(?:[tj]sconfig(?:\.[\w-]+)*\.json|package\.json|pnpm-lock\.yaml|package-lock\.json|yarn\.lock)$/;

/**
 * The TS / Vue sources of a checkout (a `git archive` export: no `.git`), by
 * a plain walk that skips `node_modules`, dot directories and declaration
 * files; and the configuration files that decide module resolution.
 */
export function scanCheckout(repo, requireLocalPackages = false) {
  const sources = [];
  const configs = [];
  const walk = (dir, rel) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(join(dir, entry.name), path);
      else if (!entry.isFile()) continue;
      else if (requireLocalPackages && /\.(?:js|jsx|mjs|cjs)$/u.test(entry.name)) {
        throw new Error("JavaScript caller analysis unavailable");
      }
      else if (SOURCE.test(entry.name) && !entry.name.endsWith(".d.ts")) sources.push(path);
      else if (CONFIG_FILE.test(entry.name) || entry.name.endsWith(".d.ts")) configs.push(path);
    }
  };
  walk(repo, "");
  return { sources: sources.sort(), configs: configs.sort() };
}

export function listSources(repo) {
  return scanCheckout(repo).sources;
}

/**
 * Project discovery and language services are the hover extractor's `Side` (nearest
 * tsconfig.json, solution-style references, Volar for Vue): the same Program as §18.8's types.
 */
class Projects {
  constructor(repo, fallbackDir, bundledOnly) {
    this.side = new Side(repo, fallbackDir, true, bundledOnly);
    this.ts = this.side.ts;
    this.vue = this.side.vue;
  }

  projectFor(abs) {
    return this.side.projectFor(abs);
  }

  service(project) {
    return this.side.service(project);
  }

  /** Volar's language (Vue projects only). */
  language(project) {
    return this.side.languages.get(this.side.service(project));
  }
}

/**
 * In the Program a `.vue` file is the TS Volar generates. Returns a function mapping a generated
 * offset back to the SFC, undefined for Volar's own scaffolding.
 */
function vueMapper(projects, project, abs, generatedText) {
  const generated = projects.language(project)?.scripts.get(abs)?.generated;
  const root = generated?.root;
  if (!root) return undefined;
  const script = generated.languagePlugin?.typescript?.getServiceScript?.(root);
  const code = script?.code ?? root;
  const generatedLength = code.snapshot.getLength();
  // The program's text is the generated code, preceded by a blank copy of the source (Volar's leading offset).
  const lead = generatedText.length - generatedLength;
  const segments = [];
  for (const mapping of code.mappings ?? []) {
    const lengths = mapping.generatedLengths ?? mapping.lengths;
    mapping.generatedOffsets.forEach((gen, i) => {
      const len = lengths[i] ?? 0;
      if (len > 0) segments.push([gen + lead, gen + lead + len, mapping.sourceOffsets[i]]);
    });
  }
  segments.sort((a, b) => a[0] - b[0]);
  return (pos) => {
    let lo = 0;
    let hi = segments.length - 1;
    let best;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (segments[mid][0] <= pos) {
        best = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    // Look back a few segments: they may overlap.
    for (let i = best ?? -1; i >= 0 && i >= (best ?? 0) - 8; i--) {
      const [from, to, src] = segments[i];
      if (pos >= from && pos < to) return src + (pos - from);
    }
    return undefined;
  };
}

/** A declaration's name in ids; undefined when anonymous. */
function declName(ts, node) {
  if (ts.isExportAssignment(node) || (ts.isFunctionDeclaration(node) && !node.name)) return "default";
  const name = node.name;
  if (!name) return undefined;
  if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name)) return name.text;
  if (ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text;
  if (ts.isComputedPropertyName(name)) return `[${name.expression.getText()}]`;
  return undefined;
}

const isFunctionInit = (ts, init) => !!init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init) || ts.isClassExpression(init));

/** The component function `memo(() => …)` / `forwardRef(() => …)` wraps. */
const WRAPPERS = new Set(["memo", "forwardRef"]);
function wrappedFunction(ts, init) {
  if (!init || !ts.isCallExpression(init)) return undefined;
  const callee = ts.isIdentifier(init.expression) ? init.expression.text : ts.isPropertyAccessExpression(init.expression) ? init.expression.name.text : undefined;
  if (!callee || !WRAPPERS.has(callee)) return undefined;
  const fn = init.arguments[0];
  return fn && (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) ? fn : undefined;
}

/** Whether `node` declares a symbol: a function, method, class, accessor, or a variable / property set to a function. */
function symbolKind(ts, node) {
  if (ts.isFunctionDeclaration(node) && node.name) return "function";
  // Anonymous default export: `export default () => {}`, `export default function () {}`.
  if (ts.isFunctionDeclaration(node) && !node.name && node.modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)) return "function";
  if (ts.isExportAssignment(node) && isFunctionInit(ts, node.expression)) return "function";
  if (ts.isMethodDeclaration(node)) return "method";
  // A method signature of an interface / type literal: a call through the interface (`this.store.addLog()`) targets it, not the whole interface.
  if (ts.isMethodSignature(node)) return "method";
  if (ts.isPropertySignature(node) && node.type && ts.isFunctionTypeNode(node.type)) return "method";
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && wrappedFunction(ts, node.initializer)) return "function";
  if (ts.isClassDeclaration(node) && node.name) return "class";
  if (ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) return "accessor";
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && isFunctionInit(ts, node.initializer)) return "function";
  if (ts.isPropertyAssignment(node) && isFunctionInit(ts, node.initializer)) return "method";
  if (ts.isPropertyDeclaration(node) && isFunctionInit(ts, node.initializer)) return "method";
  return undefined;
}

/** Top-level non-function constants are `value` targets too: route tables, config objects, store definitions. */
function isTopLevelValue(ts, node) {
  return ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && !isFunctionInit(ts, node.initializer)
    && ts.isVariableDeclarationList(node.parent) && ts.isVariableStatement(node.parent.parent) && ts.isSourceFile(node.parent.parent.parent);
}

function fileNodeId(path) {
  return path.endsWith(".vue") ? `${path}#default` : `${path}#<module>`;
}

/** A declaration's name within its file: enclosing classes / object variables / functions joined with `.`. */
function qualifiedName(ts, node) {
  const parts = [];
  for (let current = node; current && !ts.isSourceFile(current); current = current.parent) {
    if (symbolKind(ts, current) || (ts.isClassDeclaration(current) && current.name) || ts.isInterfaceDeclaration(current)
      || ts.isEnumDeclaration(current) || ts.isTypeAliasDeclaration(current) || ts.isModuleDeclaration(current)) {
      const name = declName(ts, current);
      if (name) parts.unshift(name);
    } else if (ts.isVariableDeclaration(current) && ts.isIdentifier(current.name) && current !== node) {
      parts.unshift(current.name.text);
    } else if (ts.isVariableDeclaration(current) && current === node) {
      parts.unshift(current.name.getText());
    }
  }
  return parts.join(".");
}

/** Module resolution; `.vue` specifiers TS does not resolve go through `paths` / relative paths by hand. */
function resolveModule(ts, spec, containingFile, options, sys) {
  const resolved = ts.resolveModuleName(spec, containingFile, options, sys).resolvedModule;
  if (resolved) return resolved.resolvedFileName;
  if (!/\.vue$/.test(spec)) return undefined;
  const candidates = [];
  if (spec.startsWith(".")) candidates.push(join(dirname(containingFile), spec));
  for (const [pattern, targets] of Object.entries(options.paths ?? {})) {
    const prefix = pattern.replace(/\*$/, "");
    if (pattern.endsWith("*") ? spec.startsWith(prefix) : spec === pattern) {
      for (const target of targets) candidates.push(join(options.pathsBasePath ?? options.baseUrl ?? "", target.replace(/\*$/, "") + spec.slice(prefix.length)));
    }
  }
  return candidates.find((file) => sys.fileExists(file));
}

/** One per checkout; `index()` builds cold, or incrementally from a previous index. */
export class Indexer {
  constructor(repo, { fallbackTypescript, bundledOnly = false, requireLocalPackages = false } = {}) {
    this.repo = realpathSync(repo);
    this.fallbackTypescript = fallbackTypescript;
    this.bundledOnly = bundledOnly;
    this.requireLocalPackages = requireLocalPackages;
  }

  /**
   * @param cache a previous index (`{ version, files }`); none for a cold build
   * @returns `{ index, stats }`
   */
  index(cache) {
    const t0 = performance.now();
    const scanned = scanCheckout(this.repo, this.requireLocalPackages);
    const paths = scanned.sources;
    const localPackages = new Set();
    if (this.requireLocalPackages) {
      // This builder cannot use repository-installed Volar. A partial graph
      // would hide unchanged Vue callers from an incremental review.
      if (paths.some(file => file.endsWith(".vue"))) throw new Error("Vue caller analysis unavailable");
      const manifests = scanned.configs.filter(path => path === "package.json" || path.endsWith("/package.json"))
        .map(path => JSON.parse(readFileSync(join(this.repo, path), "utf8")));
      for (const { name } of manifests) if (typeof name === "string") localPackages.add(name);
      for (const manifest of manifests) {
        for (const section of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
          for (const [alias, specifier] of Object.entries(manifest[section] ?? {})) {
            if (typeof specifier !== "string") continue;
            const versionAt = specifier.lastIndexOf("@");
            const aliasTarget = specifier.slice(4, versionAt > 4 ? versionAt : undefined);
            if (/^(workspace|file|link|portal):/u.test(specifier) ||
                (specifier.startsWith("npm:") && localPackages.has(aliasTarget))) localPackages.add(alias);
          }
        }
      }
    }
    // tsconfig paths, package exports, lockfiles, declaration files: when any changed, nothing cached is trusted.
    const config = sha1(scanned.configs.map((path) => `${path}\0${sha1(readFileSync(join(this.repo, path)))}`).join("\n"));
    const texts = new Map();
    const hashes = new Map();
    for (const path of paths) {
      const text = readFileSync(join(this.repo, path), "utf8");
      texts.set(path, text);
      hashes.set(path, sha1(text));
    }
    const prior = cache?.version === INDEX_VERSION && cache.config === config ? cache.files : {};
    const changed = new Set(paths.filter((path) => prior[path]?.hash !== hashes.get(path)));
    for (const path of Object.keys(prior)) if (!hashes.has(path)) changed.add(path);
    // Two-phase invalidation: walk the files whose content changed; only when one's symbol table
    // (ids and kinds) changed too are the files whose edges resolve into it walked again. Otherwise
    // their edges stay valid — ids carry no line numbers, moved lines do not matter.
    const walk = new Set(paths.filter((path) => changed.has(path)));
    const tList = performance.now();
    const files = {};
    for (const path of paths) if (!walk.has(path)) files[path] = prior[path];
    let tProgram = tList;
    let rewalked = 0;
    // A deletion alone walks nothing itself, but its dependents must be walked again (!233 review).
    if (changed.size) {
      const projects = new Projects(this.repo, this.fallbackTypescript, this.bundledOnly);
      this.projects = projects;
      const needsLocalResolution = spec => this.requireLocalPackages &&
        (spec.startsWith("#") || localPackages.has(packageOfSpec(spec)));
      function assertLocalTypeReferences(names) {
        for (const name of names) {
          const typesPackage = "@types/" + name.replace(/^@/, "").replace("/", "__");
          // The index does not account for implicit uses of global declarations
          // from an in-repository type package, even if its link resolves.
          if (needsLocalResolution(name) || localPackages.has(typesPackage)) {
            throw new Error("Local type-reference caller analysis unavailable");
          }
        }
      }
      function checkedImports(source) {
        const { importedFiles, typeReferenceDirectives } = projects.ts.preProcessFile(source, true, true);
        assertLocalTypeReferences(typeReferenceDirectives.map(({ fileName }) => fileName));
        return importedFiles;
      }
      const walkAll = (list) => {
        // Asked again on every pass: a pass may add files outside every tsconfig as extra roots,
        // and the language service only builds them into a new program (unchanged files are reused).
        const programs = new Map();
        const programOf = (project) => {
          if (!programs.has(project)) programs.set(project, projects.service(project).getProgram());
          return programs.get(project);
        };
        const byProject = new Map();
        for (const path of list) {
          const abs = join(this.repo, path);
          const project = projects.projectFor(abs);
          if (!project) {
            if (this.requireLocalPackages && checkedImports(texts.get(path)).some(({ fileName }) => needsLocalResolution(fileName))) throw new Error("local package resolution unavailable");
            files[path] = { hash: hashes.get(path), symbols: [], edges: [], routes: [], http: [], metaReads: [], resolvedInto: [], note: "no tsconfig" };
            // A Vue project with only jsconfig.json: its components' package references, syntactically.
            if (path.endsWith(".vue")) {
              try {
                const refs = vueSyntacticRefs(projects.ts, texts.get(path) ?? "", isPackageSpecSyntactic);
                if (refs.length > 0) files[path].externalRefs = refs;
              } catch {
                // Unparseable: no references.
              }
            }
            continue;
          }
          if (!byProject.has(project)) byProject.set(project, []);
          byProject.get(project).push(path);
        }
        if (this.requireLocalPackages) {
          // Validate each config visited during project discovery, including
          // a solution config or inherited config above the selected project.
          for (const config of projects.side.parsed.values()) {
            const read = projects.ts.readConfigFile(config.configPath, projects.side.sys.readFile);
            if (read.error || config.errors.some(error => error.category === projects.ts.DiagnosticCategory.Error)) {
              throw new Error("TypeScript configuration unavailable");
            }
          }
        }
        for (const [project, group] of byProject) {
          const program = programOf(project);
          if (tProgram === tList) tProgram = performance.now();
          const options = program.getCompilerOptions();
          const localAliases = this.requireLocalPackages ? Object.keys(options.paths ?? {}) : [];
          if (this.requireLocalPackages) assertLocalTypeReferences(options.types ?? []);
          const checker = program.getTypeChecker();
          for (const path of group) {
            const abs = join(this.repo, path);
            const source = program.getSourceFile(abs)?.text ?? texts.get(path);
            if (this.requireLocalPackages && checkedImports(source).some(({ fileName }) => {
              const mayResolveLocally = fileName.startsWith(".") || needsLocalResolution(fileName) || localAliases.some(pattern => {
                const star = pattern.indexOf("*");
                return star < 0 ? fileName === pattern
                  : fileName.startsWith(pattern.slice(0, star)) && fileName.endsWith(pattern.slice(star + 1));
              });
              if (!mayResolveLocally) return false;
              const resolved = resolveModule(projects.ts, fileName, abs, options, projects.side.sys);
              return !resolved || !this.rel(resolved);
            })) throw new Error("local package resolution unavailable");
            files[path] = this.walkFile(projects, project, program, checker, path, texts.get(path), hashes.get(path));
          }
        }
      };
      walkAll([...walk]);
      // A file's shape for the files that resolve into it: its symbols, and its import / export
      // statements (a barrel switching `export { f } from "./a"` to "./b" keeps its symbols).
      const signature = (file) => `${file?.shape ?? ""}\n${(file?.symbols ?? []).map((sym) => `${sym.id}:${sym.kind}`).sort().join("\n")}`;
      const reshaped = new Set([...changed].filter((path) => signature(prior[path]) !== signature(files[path])));
      // An added or deleted file can change where an unchanged import resolves: `./a` moves between
      // `a.ts` and `a/index.ts`, or between `a.ts` and `a.vue`. Files whose edges resolve into a file
      // of the same stem, or into a directory named like it, are walked again too (!233 review).
      const stemOf = (path) => path.replace(/\.[^./]+$/, "");
      const stems = new Set([...changed].filter((path) => !prior[path] !== !files[path]).map(stemOf));
      const shadowed = (into) => stems.has(stemOf(into)) || stems.has(dirname(into));
      const second = paths.filter((path) => !walk.has(path) && (
        (prior[path]?.resolvedInto ?? []).some((into) => reshaped.has(into) || shadowed(into))
        // A member access follows code, not only names: any change to a file it went through counts.
        || (prior[path]?.memberInto ?? []).some((into) => changed.has(into))
      ));
      rewalked = second.length;
      walkAll(second);
      for (const path of second) walk.add(path);
    }
    const tWalk = performance.now();
    return {
      index: { version: INDEX_VERSION, repo: this.repo, config, files },
      stats: {
        files: paths.length,
        changed: changed.size,
        walked: walk.size,
        rewalkedDependents: rewalked,
        msList: Math.round(tList - t0),
        msProgram: Math.round(tProgram - tList),
        msWalk: Math.round(tWalk - tProgram),
        msTotal: Math.round(tWalk - t0),
      },
    };
  }

  rel(abs) {
    const real = abs.startsWith(this.repo) ? abs : (() => {
      try {
        return realpathSync(abs);
      } catch {
        return abs;
      }
    })();
    if (!real.startsWith(this.repo + sep)) return undefined;
    const path = relative(this.repo, real).split(sep).join("/");
    if (path.includes("node_modules/") || path.endsWith(".d.ts")) return undefined;
    return path;
  }

  walkFile(projects, project, program, checker, path, text, hash) {
    const { ts } = projects;
    const abs = join(this.repo, path);
    const sourceFile = program.getSourceFile(abs);
    const result = { hash, symbols: [], edges: [], routes: [], http: [], metaReads: [], resolvedInto: [] };
    if (!sourceFile) {
      result.note = "not in program";
      if (path.endsWith(".vue")) this.withVueSyntacticRefs(projects, program, abs, text, result);
      return result;
    }
    result.shape = sha1(
      sourceFile.statements
        .filter((statement) => ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement) || ts.isExportAssignment(statement) || ts.isImportEqualsDeclaration(statement))
        .map((statement) => statement.getText(sourceFile))
        .join("\n"),
    );
    const isVue = path.endsWith(".vue");
    const starts = lineStarts(text);
    const map = isVue ? vueMapper(projects, project, abs, sourceFile.text) : (pos) => pos;
    if (isVue && !map) {
      result.note = "no volar mapping";
      this.withVueSyntacticRefs(projects, program, abs, text, result);
      return result;
    }
    const lineOf = (pos) => {
      const src = map(pos);
      return src === undefined ? undefined : lineAt(starts, src);
    };
    const resolvedInto = new Set();
    // Files a member access resolved through (`useThing().run`, `store.has`): what it resolves to there depends on
    // the file's code (a return value, an object literal), not only its symbol table (!233 review).
    const memberInto = new Set();
    const self = fileNodeId(path);
    result.symbols.push({ id: self, kind: isVue ? "component" : "module", line: 1, end: starts.length });

    // 1. Symbols
    const symbolIdOf = new Map(); // node -> id
    const visitDecl = (node) => {
      const kind = symbolKind(ts, node);
      if (kind) {
        const nameNode = node.name ?? node;
        const line = lineOf(nameNode.getStart(sourceFile));
        if (line !== undefined) {
          const id = `${path}#${qualifiedName(ts, node)}`;
          symbolIdOf.set(node, id);
          const end = lineOf(node.end - 1) ?? line;
          const start = lineOf(node.getStart(sourceFile)) ?? line;
          result.symbols.push({ id, kind, line: start, end, nameLine: line, ...(DENIES.test(node.getText(sourceFile)) ? { denies: true } : {}) });
        }
      } else if (isTopLevelValue(ts, node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isEnumDeclaration(node)) {
        // Top-level values (route tables, config, stores) and type declarations: dependency targets, not call targets.
        const line = lineOf(node.name.getStart(sourceFile));
        if (line !== undefined) {
          const kindOf = isTopLevelValue(ts, node) ? "value" : "type";
          const start = lineOf((isTopLevelValue(ts, node) ? node.parent.parent : node).getStart(sourceFile)) ?? line;
          const id = `${path}#${qualifiedName(ts, node)}`;
          result.symbols.push({ id, kind: kindOf, line: start, end: lineOf(node.end - 1) ?? line, nameLine: line });
          // A top-level value owns the edges of its initializer (`const store = useStore()` in <script setup>),
          // instead of the module / component: a call path can then go through it (phase 5 feedback).
          if (kindOf === "value") symbolIdOf.set(node, id);
        }
      }
      // A route handler (`fastify.get("/x", async (request) => …)`, wrapped in `handle(async …)`, or the
      // `handler` of `fastify.route({ … })`) is anonymous: named after its route, its calls are its own
      // instead of the registering function's.
      const nameHandler = (fn, method, routePath) => {
        if (!fn || !(ts.isArrowFunction(fn) || ts.isFunctionExpression(fn))) return;
        const line = lineOf(fn.getStart(sourceFile));
        if (line === undefined) return;
        let outer = self;
        for (let current = node.parent; current; current = current.parent) {
          if (symbolIdOf.has(current)) {
            outer = symbolIdOf.get(current);
            break;
          }
        }
        const id = `${outer}/${method.toUpperCase()} ${routePath}`;
        symbolIdOf.set(fn, id);
        result.symbols.push({ id, kind: "handler", line, end: lineOf(fn.end - 1) ?? line, nameLine: line, ...(DENIES.test(fn.getText(sourceFile)) ? { denies: true } : {}) });
      };
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && HTTP_METHODS.has(node.expression.name.text)
        && node.arguments.length >= 2 && (ts.isStringLiteralLike(node.arguments[0]) || ts.isTemplateExpression(node.arguments[0]) || ts.isIdentifier(node.arguments[0]))) {
        let fn = node.arguments[node.arguments.length - 1];
        if (ts.isCallExpression(fn)) fn = fn.arguments.find((a) => ts.isArrowFunction(a) || ts.isFunctionExpression(a));
        const routePath = ts.isIdentifier(node.arguments[0]) ? node.arguments[0].text : node.arguments[0].getText(sourceFile).slice(1, -1);
        nameHandler(fn, node.expression.name.text, routePath);
      }
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "route"
        && node.arguments[0] && ts.isObjectLiteralExpression(node.arguments[0])) {
        const valueOf = (key) => {
          const property = node.arguments[0].properties.find((p) => ts.isPropertyAssignment(p) && p.name && declName(ts, p) === key);
          return property?.initializer;
        };
        const handler = valueOf("handler");
        const method = valueOf("method");
        const url = valueOf("url") ?? valueOf("path");
        if (handler && url) nameHandler(handler, method ? method.getText(sourceFile).replace(/['"`\[\]\s]/g, "") : "ROUTE", url.getText(sourceFile).replace(/^['"`]|['"`]$/g, ""));
      }
      ts.forEachChild(node, visitDecl);
    };
    visitDecl(sourceFile);

    // 2. Edges
    const seen = new Set();
    const addEdge = (from, to, kind, line) => {
      if (!to || from === to && kind !== "call") return;
      const key = `${from}|${to}|${kind}|${line}`;
      if (seen.has(key)) return;
      seen.add(key);
      result.edges.push({ from, to, kind, line });
    };
    const enclosing = (node) => {
      for (let current = node.parent; current; current = current.parent) {
        const id = symbolIdOf.get(current);
        if (id) return id;
      }
      return self;
    };
    const targetOf = (identifier) => {
      let symbol;
      try {
        // A shorthand property (`{ component }`, `{ has }`) refers to the value of that name, not to the property.
        if (ts.isShorthandPropertyAssignment(identifier.parent) && identifier.parent.name === identifier) {
          symbol = checker.getShorthandAssignmentValueSymbol(identifier.parent);
        }
        symbol ??= checker.getSymbolAtLocation(identifier);
      } catch {
        return undefined;
      }
      if (!symbol) return undefined;
      const hops = [];
      let guard = 0;
      while (symbol && symbol.flags & ts.SymbolFlags.Alias && guard++ < 10) {
        for (const decl of symbol.declarations ?? []) hops.push(decl.getSourceFile().fileName);
        let next;
        try {
          next = checker.getImmediateAliasedSymbol(symbol);
        } catch {
          next = undefined;
        }
        if (!next || next === symbol) break;
        symbol = next;
      }
      const decl = symbol?.valueDeclaration ?? symbol?.declarations?.[0];
      if (!decl) return undefined;
      const targetFile = this.rel(decl.getSourceFile().fileName);
      if (!targetFile) return undefined;
      for (const hop of hops) {
        const rel = this.rel(hop);
        if (rel && rel !== path) resolvedInto.add(rel);
      }
      if (targetFile !== path) resolvedInto.add(targetFile);
      return { decl, targetFile };
    };
    const idOfDecl = (decl, targetFile) => {
      if (ts.isSourceFile(decl)) return fileNodeId(targetFile);
      if (targetFile.endsWith(".vue")) {
        // Vue: the component itself (default export, generated setup) is the file's node;
        // named functions of <script setup> by their name.
        const kind = symbolKind(ts, decl);
        if (kind && decl.name && ts.isIdentifier(decl.name) && !decl.name.text.startsWith("__VLS")) return `${targetFile}#${qualifiedName(ts, decl)}`;
        if (ts.isExportAssignment(decl)) return fileNodeId(targetFile);
        // A top-level value of <script setup> (a store, a computed), as the template reads it.
        if (isTopLevelValue(ts, decl) && !decl.name.text.startsWith("__VLS")) return `${targetFile}#${decl.name.text}`;
        return undefined;
      }
      if (symbolKind(ts, decl)) return `${targetFile}#${qualifiedName(ts, decl)}`;
      if (ts.isExportAssignment(decl) && ts.isIdentifier(decl.expression)) {
        // `export default routes`: the declaration exported.
        const inner = targetOf(decl.expression);
        if (inner && inner.decl !== decl) return idOfDecl(inner.decl, inner.targetFile);
      }
      if (ts.isExportAssignment(decl)) return fileNodeId(targetFile);
      if (isTopLevelValue(ts, decl)) return `${targetFile}#${decl.name.text}`;
      if (ts.isInterfaceDeclaration(decl) || ts.isTypeAliasDeclaration(decl) || ts.isEnumDeclaration(decl)) return `${targetFile}#${qualifiedName(ts, decl)}`;
      if (ts.isParameter(decl) || ts.isBindingElement(decl)) return undefined;
      return undefined;
    };
    /**
     * Member access (`store.has`, `store.permissions`, `options.foo`): a shorthand property is
     * replaced by its value; what is still no symbol falls back to the symbol containing the
     * declaration (a Pinia setup store's function, say).
     */
    // Set when memberTarget's answer is the symbol *containing* the member, not the member itself.
    let viaContainer = false;
    const memberTarget = (decl, targetFile, depth = 0) => {
      if (depth === 0) viaContainer = false;
      if (depth > 3) return undefined;
      if (ts.isShorthandPropertyAssignment(decl)) {
        let value;
        try {
          value = checker.getShorthandAssignmentValueSymbol(decl);
        } catch {
          value = undefined;
        }
        const valueDecl = value?.valueDeclaration ?? value?.declarations?.[0];
        if (valueDecl && valueDecl !== decl) {
          const file = this.rel(valueDecl.getSourceFile().fileName);
          if (file) return idOfDecl(valueDecl, file) ?? memberTarget(valueDecl, file, depth + 1);
        }
      }
      // `const { has } = useScopedPermissions(...)`: the property of that name on the destructured value's type.
      if (ts.isBindingElement(decl) && ts.isObjectBindingPattern(decl.parent) && ts.isVariableDeclaration(decl.parent.parent) && decl.parent.parent.initializer) {
        const name = (decl.propertyName ?? decl.name).getText();
        let prop;
        try {
          prop = checker.getTypeAtLocation(decl.parent.parent.initializer).getProperty(name);
        } catch {
          prop = undefined;
        }
        const propDecl = prop?.valueDeclaration ?? prop?.declarations?.[0];
        const file = propDecl ? this.rel(propDecl.getSourceFile().fileName) : undefined;
        if (propDecl && file) return idOfDecl(propDecl, file) ?? memberTarget(propDecl, file, depth + 1);
        return undefined;
      }
      // `{ getSignalRef: getSignalRef as typeof getSignalRef }` (Volar's template context), `{ foo: bar }`: follow the value.
      if (ts.isPropertyAssignment(decl)) {
        let value = decl.initializer;
        while (value && (ts.isAsExpression(value) || ts.isParenthesizedExpression(value) || ts.isSatisfiesExpression?.(value) || ts.isTypeAssertionExpression?.(value))) value = value.expression;
        if (value && ts.isIdentifier(value)) {
          const inner = targetOf(value);
          if (inner && inner.decl !== decl) {
            const found = idOfDecl(inner.decl, inner.targetFile) ?? memberTarget(inner.decl, inner.targetFile, depth + 1);
            if (found) return found;
            if (inner.targetFile.endsWith(".vue")) return undefined;
          }
        }
      }
      if (!(ts.isShorthandPropertyAssignment(decl) || ts.isPropertyAssignment(decl) || ts.isPropertySignature(decl)
        || ts.isPropertyDeclaration(decl) || ts.isMethodSignature(decl) || ts.isVariableDeclaration(decl))) return undefined;
      // Vue: a binding of the same SFC (`emit`, `t`, a ref) is no dependency; another SFC's member is that component.
      if (targetFile.endsWith(".vue")) return targetFile === path ? undefined : fileNodeId(targetFile);
      for (let current = decl.parent; current && !ts.isSourceFile(current); current = current.parent) {
        if (symbolKind(ts, current) || isTopLevelValue(ts, current) || ts.isInterfaceDeclaration(current) || ts.isTypeAliasDeclaration(current) || ts.isEnumDeclaration(current)) {
          viaContainer = true;
          return `${targetFile}#${qualifiedName(ts, current)}`;
        }
      }
      return undefined;
    };
    const isTypePosition = (node) => {
      for (let current = node.parent; current; current = current.parent) {
        if (ts.isTypeNode(current) && !ts.isExpressionWithTypeArguments(current)) return true;
        if (ts.isExpression(current) || ts.isStatement(current) || ts.isSourceFile(current)) return false;
      }
      return false;
    };
    const calleeOf = (identifier) => {
      // The call this identifier is the callee of, if any.
      let expr = identifier;
      if (ts.isPropertyAccessExpression(expr.parent) && expr.parent.name === expr) expr = expr.parent;
      const parent = expr.parent;
      if (!parent) return undefined;
      if ((ts.isCallExpression(parent) || ts.isNewExpression(parent)) && parent.expression === expr) return parent;
      if (ts.isTaggedTemplateExpression(parent) && parent.tag === expr) return parent;
      if (ts.isDecorator(parent)) return parent;
      if ((ts.isJsxOpeningElement(parent) || ts.isJsxSelfClosingElement(parent)) && parent.tagName === expr) return parent;
      return undefined;
    };
    const inImportExport = (node) => {
      for (let current = node.parent; current; current = current.parent) {
        if (ts.isImportDeclaration(current) || ts.isExportDeclaration(current) || ts.isImportEqualsDeclaration(current)) return true;
        if (ts.isStatement(current)) return false;
      }
      return false;
    };
    const visitRefs = (node) => {
      if (ts.isIdentifier(node) && !inImportExport(node)) {
        const parent = node.parent;
        const isDeclName = parent && parent.name === node && (ts.isDeclaration?.(parent) || symbolKind(ts, parent) || ts.isVariableDeclaration(parent) || ts.isParameter(parent));
        const isKey = parent && ts.isPropertyAssignment(parent) && parent.name === node;
        if (!isDeclName && !isKey) {
          const line = lineOf(node.getStart(sourceFile));
          if (line !== undefined) {
            const target = targetOf(node);
            if (target) {
              const direct = idOfDecl(target.decl, target.targetFile);
              // Locals are not followed (a use in the same function is no dependency); member accesses and shorthands fall back to their symbol.
              const isMember = !direct && (ts.isPropertyAccessExpression(parent) && parent.name === node || ts.isShorthandPropertyAssignment(target.decl)
                // `const { getX } = useModel(); getX()`: a name destructured from a repo function's result
                || (ts.isBindingElement(target.decl) && ts.isObjectBindingPattern(target.decl.parent) && ts.isVariableDeclaration(target.decl.parent.parent)
                  && !!target.decl.parent.parent.initializer && ts.isCallExpression(target.decl.parent.parent.initializer)));
              const to = direct ?? (isMember ? memberTarget(target.decl, target.targetFile) : undefined);
              if (to && (!direct || (ts.isPropertyAccessExpression(parent) && parent.name === node))) {
                for (const file of [target.targetFile, to.slice(0, to.indexOf("#"))]) if (file && file !== path) memberInto.add(file);
              }
              // Calling a field whose value is only known at run time (`this.stopSweep?.()`): the class is not the callee.
              const unknownCallee = !direct && viaContainer && Boolean(calleeOf(node));
              // Volar maps a component's closing tag too; the opening tag already made the edge.
              const src = isVue ? map(node.getStart(sourceFile)) : undefined;
              const closingTag = src !== undefined && text[src - 1] === "/" && text[src - 2] === "<";
              if (to && !unknownCallee && !closingTag && !(to === enclosing(node) && !direct)) {
                const from = enclosing(node);
                let kind;
                // A type position first: `InstanceType<typeof Dialog>` names a component without rendering it.
                if (isTypePosition(node)) kind = "type";
                else if (!direct) kind = calleeOf(node) ? "call" : "member";
                else if (to.endsWith(".vue#default")) kind = "render";
                else if (calleeOf(node)) kind = "call";
                else if (target.decl && symbolKind(ts, target.decl)) kind = "ref";
                else kind = "value";
                addEdge(from, to, kind, line);
              }
            }
          }
        }
      }
      // Dynamic import / require of a literal path
      if (ts.isCallExpression(node) && node.arguments.length && ts.isStringLiteralLike(node.arguments[0])
        && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === "require"))) {
        const line = lineOf(node.getStart(sourceFile));
        const resolved = resolveModule(ts, node.arguments[0].text, abs, program.getCompilerOptions(), this.projects.side.sys);
        const targetFile = resolved ? this.rel(resolved) : undefined;
        if (line !== undefined && targetFile) {
          resolvedInto.add(targetFile);
          addEdge(enclosing(node), fileNodeId(targetFile), "lazy", line);
        }
      }
      ts.forEachChild(node, visitRefs);
    };
    visitRefs(sourceFile);

    // 3. External references (project-profile §2.5.3, §2.6.5): uses of what bare-specifier imports bind
    // (`Users.ListUsers`, `Button`, `ListUsersRequest.pageSize`), so a provider package's exports can be
    // counted in this consumer. Syntactic for the import bindings; field-level only when types resolve.
    const externalRefs = this.externalRefsOf(ts, checker, program, sourceFile, abs, lineOf);
    if (externalRefs.length > 0) result.externalRefs = externalRefs;

    // Implementation edges: a method of an implemented interface / extended class → the class's own method
    // (kind "impl"). A call through the interface lands on its method; a call path follows impl to each implementation.
    const visitImpls = (node) => {
      if ((ts.isClassDeclaration(node) || ts.isClassExpression(node)) && node.heritageClauses) {
        const members = new Map();
        for (const member of node.members) {
          const id = symbolIdOf.get(member);
          const name = member.name && declName(ts, member);
          if (id && name) members.set(name, id);
        }
        for (const clause of node.heritageClauses) {
          for (const typeNode of clause.types) {
            let type;
            try {
              type = checker.getTypeAtLocation(typeNode);
            } catch {
              continue;
            }
            for (const prop of type.getProperties()) {
              const classMember = members.get(prop.name);
              const decl = prop.valueDeclaration ?? prop.declarations?.[0];
              if (!classMember || !decl) continue;
              const file = this.rel(decl.getSourceFile().fileName);
              const from = file ? idOfDecl(decl, file) : undefined;
              if (!from || from === classMember) continue;
              if (file !== path) resolvedInto.add(file);
              addEdge(from, classMember, "impl", lineOf(typeNode.getStart(sourceFile)) ?? 1);
            }
          }
        }
      }
      ts.forEachChild(node, visitImpls);
    };
    visitImpls(sourceFile);

    // 3. Routes and guards (TS sources only: route tables are not written in SFCs)
    if (!isVue) {
      this.routesOf(ts, checker, program, sourceFile, path, lineOf, targetOf, idOfDecl, enclosing, result, resolvedInto, symbolIdOf);
    }
    this.metaReadsOf(ts, sourceFile, path, lineOf, enclosing, result);
    for (const file of memberInto) resolvedInto.add(file);
    result.resolvedInto = [...resolvedInto].sort();
    if (memberInto.size) result.memberInto = [...memberInto].sort();
    return result;
  }

  /** project-profile §2.5.3: a `.vue` file outside Volar's reach still gets its package references, syntactically. */
  withVueSyntacticRefs(projects, program, abs, text, result) {
    try {
      const refs = vueSyntacticRefs(projects.ts, text, (spec) => this.isExternalSpec(projects.ts, spec, abs, program.getCompilerOptions()));
      if (refs.length > 0) result.externalRefs = refs;
    } catch {
      // Unparseable: the file stays without references, as before.
    }
  }

  /** Whether an import specifier names a package (not a path or an alias into this repository). */
  isExternalSpec(ts, spec, containingFile, options) {
    if (!spec || spec.startsWith(".") || spec.startsWith("/")) return false;
    const resolved = resolveModule(ts, spec, containingFile, options, this.projects.side.sys);
    if (!resolved) return !/^[@~#]\//.test(spec);
    // In the repository (an alias like `@/x`): not a package. `rel` also maps symlinks and drops node_modules.
    return resolved.includes("/node_modules/") || this.rel(resolved) === undefined;
  }

  externalRefsOf(ts, checker, program, sourceFile, abs, lineOf) {
    const options = program.getCompilerOptions();
    const bindings = new Map(); // symbol -> { spec, name }
    const specsByPackage = new Map(); // package name -> import specs of this file
    const specsOfImportedName = new Map(); // imported name -> specs (a field's container resolves to its import)
    const bindingsByLocal = new Map(); // local name -> { spec, name }: Volar's `__VLS_ctx.x` in templates
    for (const statement of sourceFile.statements) {
      if (!ts.isImportDeclaration(statement) || !ts.isStringLiteralLike(statement.moduleSpecifier)) continue;
      const spec = statement.moduleSpecifier.text;
      if (!this.isExternalSpec(ts, spec, abs, options)) continue;
      const pkg = packageOfSpec(spec);
      if (!specsByPackage.has(pkg)) specsByPackage.set(pkg, new Set());
      specsByPackage.get(pkg).add(spec);
      const clause = statement.importClause;
      if (!clause) continue;
      const bind = (nameNode, name) => {
        if (name !== "*" && name !== "default") {
          if (!specsOfImportedName.has(name)) specsOfImportedName.set(name, new Set());
          specsOfImportedName.get(name).add(spec);
        }
        bindingsByLocal.set(nameNode.text, { spec, name });
        try {
          const symbol = checker.getSymbolAtLocation(nameNode);
          if (symbol) bindings.set(symbol, { spec, name });
        } catch {
          // A binding the checker cannot see is not counted.
        }
      };
      if (clause.name) bind(clause.name, "default");
      const named = clause.namedBindings;
      if (named && ts.isNamespaceImport(named)) bind(named.name, "*");
      else if (named && ts.isNamedImports(named)) for (const element of named.elements) bind(element.name, (element.propertyName ?? element.name).text);
    }
    if (specsByPackage.size === 0) return [];
    const out = [];
    const seen = new Map();
    // One reference per source position: two uses on one line are two references, and a member
    // found both from its import and from its declaration is one.
    // The import a call went through names its public entry: found from the binding, it replaces
    // the declaring package's spec (a package re-exporting another's `Users`).
    const push = (spec, name, node, viaBinding = false) => {
      const start = node.getStart(sourceFile);
      const line = lineOf(start);
      if (line === undefined || !name) return;
      const key = `${name}|${start}`;
      const existing = seen.get(key);
      if (existing) {
        if (viaBinding) existing.spec = spec;
        return;
      }
      const ref = { spec, name, line };
      seen.set(key, ref);
      out.push(ref);
    };
    // A member declared inside a package this file imports: `ListUsersRequest.pageSize`.
    const memberRef = (symbol) => {
      const decl = symbol?.declarations?.[0];
      if (!decl) return undefined;
      const file = decl.getSourceFile().fileName;
      const at = file.lastIndexOf("/node_modules/");
      if (at < 0) return undefined;
      const inPackage = file.slice(at + "/node_modules/".length);
      const pkg = packageOfSpec(inPackage);
      const specs = specsByPackage.get(pkg);
      if (!specs) return undefined;
      let container = decl.parent;
      if (container && ts.isTypeLiteralNode(container)) container = container.parent;
      if (!container || !(ts.isTypeAliasDeclaration(container) || ts.isInterfaceDeclaration(container) || ts.isClassDeclaration(container)) || !container.name) return undefined;
      const containerName = container.name.text;
      const entryPath = inPackage.slice(pkg.length).replace(/\.d\.ts$|\.d\.mts$|\.ts$|\.js$|\.mjs$/, "").replace(/\/index$/, "");
      // The entry the container was imported from; else the one whose path matches the declaration file;
      // else, with one entry imported, that one; ambiguous otherwise — then the package root, never a guess.
      // Of the imports named like the container, the one from the declaring package (`Options` of two packages).
      const spec = [...(specsOfImportedName.get(containerName) ?? [])].find((candidate) => packageOfSpec(candidate) === pkg)
        ?? [...specs].find((candidate) => candidate === pkg + entryPath)
        ?? (specs.size === 1 ? [...specs][0] : pkg);
      return { spec, name: `${containerName}.${symbol.name}` };
    };
    const bindingOf = (identifier) => {
      try {
        const parent = identifier.parent;
        // `{ format }`: the shorthand's value is the import, not the object property.
        const symbol = parent && ts.isShorthandPropertyAssignment(parent) && parent.name === identifier
          ? checker.getShorthandAssignmentValueSymbol(parent)
          : checker.getSymbolAtLocation(identifier);
        return symbol ? bindings.get(symbol) : undefined;
      } catch {
        return undefined;
      }
    };
    // A member the package declares (a static method), not one of the value's type (`CountryCodes.map`).
    const declaredInPackage = (memberNode, spec) => {
      try {
        const file = checker.getSymbolAtLocation(memberNode)?.declarations?.[0]?.getSourceFile().fileName ?? "";
        return file.includes(`/node_modules/${packageOfSpec(spec)}/`);
      } catch {
        return false;
      }
    };
    // `node` is the expression standing for the import (an identifier, or Volar's `__VLS_ctx.x`); `at` its name.
    const refOf = (node, at, binding) => {
      const parent = node.parent;
      let name = binding.name;
      let member = parent && ts.isPropertyAccessExpression(parent) && parent.expression === node ? parent : undefined;
      let memberName = member?.name.text;
      if (name === "*") {
        // `ns.X`, `ns["X"]`, a type `ns.X` (qualified name), `const { X } = ns`.
        if (member) name = member.name.text;
        else if (parent && ts.isQualifiedName(parent) && parent.left === node) name = parent.right.text;
        else if (parent && ts.isElementAccessExpression(parent) && parent.expression === node && ts.isStringLiteralLike(parent.argumentExpression)) name = parent.argumentExpression.text;
        else if (parent && ts.isVariableDeclaration(parent) && parent.initializer === node && ts.isObjectBindingPattern(parent.name)) {
          for (const element of parent.name.elements) {
            if (element.dotDotDotToken) continue; // `...rest` names no export
            const key = element.propertyName ?? element.name;
            if (ts.isIdentifier(key)) push(binding.spec, key.text, key);
          }
          name = "";
        } else name = "";
        member = member && member.parent && ts.isPropertyAccessExpression(member.parent) && member.parent.expression === member ? member.parent : undefined;
        memberName = member?.name.text;
      }
      // `Users.ListUsers(...)`: a static member of an imported class names the RPC. A lowercase
      // member the package does not declare (`CountryCodes.map`) is a use of the export itself.
      const qualified = member && memberName && /^[A-Z]/.test(name) && (/^[A-Z]/.test(memberName) || declaredInPackage(member.name, binding.spec));
      if (qualified) name = `${name}.${memberName}`;
      // A qualified member is counted at the member's name, where its declaration path finds it too.
      if (name) push(binding.spec, name, qualified ? member.name : at, true);
    };
    const visit = (node) => {
      if (ts.isImportDeclaration(node)) return;
      if (ts.isIdentifier(node)) {
        const binding = bindingOf(node);
        if (binding) refOf(node, node, binding);
      }
      // Volar's template code reads script bindings off `__VLS_ctx`.
      if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "__VLS_ctx" && ts.isIdentifier(node.name)) {
        const binding = bindingsByLocal.get(node.name.text);
        if (binding) refOf(node, node.name, binding);
      }
      if (ts.isPropertyAccessExpression(node)) {
        try {
          const ref = memberRef(checker.getSymbolAtLocation(node.name));
          if (ref) push(ref.spec, ref.name, node.name);
        } catch {
          // Unresolved types: no field-level reference.
        }
      } else if ((ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) && node.name && ts.isIdentifier(node.name) && ts.isObjectLiteralExpression(node.parent)) {
        try {
          const contextual = checker.getContextualType(node.parent);
          const property = contextual?.getProperty(node.name.text);
          const ref = memberRef(property);
          if (ref) push(ref.spec, ref.name, node.name);
        } catch {
          // Unresolved types: no field-level reference.
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
    return out;
  }

  /** An expression as route record references: inline object → record, identifier → declaration, call → what the function returns, spread → array. */
  routeRefs(ts, checker, expr, targetOf) {
    const refs = [];
    const add = (e) => {
      if (!e) return;
      if (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression?.(e)) return add(e.expression);
      if (ts.isObjectLiteralExpression(e)) refs.push({ record: this.recordKey(e) });
      else if (ts.isArrayLiteralExpression(e)) e.elements.forEach(add);
      else if (ts.isSpreadElement(e)) add(e.expression);
      else if (ts.isIdentifier(e)) {
        const target = targetOf(e);
        if (target && (ts.isVariableDeclaration(target.decl) || ts.isExportAssignment(target.decl))) refs.push({ decl: this.declKey(target.decl) });
        else if (target && ts.isParameter(target.decl) && ts.isFunctionLike(target.decl.parent)) {
          // A factory's parameter (`getAdminIndex(c, routes = adminPageNav)`): the argument at the call, else the default.
          refs.push({ param: target.decl.parent.parameters.indexOf(target.decl), fallback: target.decl.initializer ? this.routeRefs(ts, checker, target.decl.initializer, targetOf) : [] });
        }
      } else if (ts.isCallExpression(e)) {
        const callee = ts.isIdentifier(e.expression) ? e.expression : ts.isPropertyAccessExpression(e.expression) ? e.expression.name : undefined;
        const target = callee ? targetOf(callee) : undefined;
        if (target) refs.push({ decl: this.declKey(target.decl), args: e.arguments.map((a) => this.routeRefs(ts, checker, a, targetOf)) });
      }
    };
    add(expr);
    return refs;
  }

  recordKey(node) {
    const file = this.rel(node.getSourceFile().fileName);
    return `${file}@${node.getStart()}`;
  }

  /** The key of a cross-file reference: by qualified name, not offset, so it survives moved lines in the cache. */
  declKey(node) {
    const file = this.rel(node.getSourceFile().fileName);
    const ts = this.projects.ts;
    if (ts.isExportAssignment(node)) return `${file}#default`;
    if ((ts.isVariableDeclaration(node) || ts.isFunctionDeclaration(node)) && node.name && ts.isIdentifier(node.name)) return `${file}#${qualifiedName(ts, node)}`;
    return `${file}@decl@${node.getStart()}`;
  }

  routesOf(ts, checker, program, sourceFile, path, lineOf, targetOf, idOfDecl, enclosing, result, resolvedInto, symbolIdOf) {
    const text = (node) => node.getText(sourceFile);
    const literal = (node) => (node && (ts.isStringLiteralLike(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : node && ts.isTemplateExpression(node) ? text(node).slice(1, -1) : undefined);
    const prop = (object, name) => object.properties.find((p) => (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p) || ts.isMethodDeclaration(p)) && p.name && declName(ts, p) === name);
    const fnTarget = (expr) => {
      // A guard / handler: identifier, call (a factory), inline function
      if (!expr) return undefined;
      if (ts.isIdentifier(expr) || ts.isPropertyAccessExpression(expr)) {
        const id = ts.isIdentifier(expr) ? expr : expr.name;
        const target = targetOf(id);
        return target ? { ref: idOfDecl(target.decl, target.targetFile) ?? `${target.targetFile}:${lineAt(lineStarts(target.decl.getSourceFile().text), target.decl.getStart())}`, text: text(expr) } : { text: text(expr) };
      }
      if (ts.isCallExpression(expr)) {
        const callee = ts.isIdentifier(expr.expression) ? expr.expression : ts.isPropertyAccessExpression(expr.expression) ? expr.expression.name : undefined;
        const target = callee ? targetOf(callee) : undefined;
        return { ref: target ? idOfDecl(target.decl, target.targetFile) : undefined, text: text(expr).slice(0, 160), factory: true };
      }
      if (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr)) return { inline: true, line: lineOf(expr.getStart(sourceFile)), text: text(expr).slice(0, 160) };
      return { text: text(expr).slice(0, 160) };
    };

    const visit = (node) => {
      // Vue Router records
      if (ts.isObjectLiteralExpression(node)) {
        const pathProp = prop(node, "path");
        const routePath = pathProp && ts.isPropertyAssignment(pathProp) ? literal(pathProp.initializer) : undefined;
        const keys = node.properties.map((p) => (p.name ? declName(ts, p) : undefined)).filter(Boolean);
        const inChildren = ts.isArrayLiteralExpression(node.parent) && ts.isPropertyAssignment(node.parent.parent)
          && declName(ts, node.parent.parent) === "children";
        if (routePath !== undefined && (keys.some((k) => ROUTE_KEYS.has(k)) || (inChildren && keys.some((k) => WEAK_ROUTE_KEYS.has(k))))) {
          const record = { key: this.recordKey(node), path: routePath, line: lineOf(node.getStart(sourceFile)), end: lineOf(node.end - 1) };
          const name = prop(node, "name");
          if (name && ts.isPropertyAssignment(name)) record.name = literal(name.initializer) ?? text(name.initializer);
          const component = prop(node, "component");
          if (component) {
            const init = ts.isPropertyAssignment(component) ? component.initializer : component.name;
            const lazy = init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) ? init : undefined;
            if (lazy) {
              const call = ts.isCallExpression(lazy.body) ? lazy.body : undefined;
              if (call && call.expression.kind === ts.SyntaxKind.ImportKeyword && ts.isStringLiteralLike(call.arguments[0])) {
                const resolved = resolveModule(ts, call.arguments[0].text, sourceFile.fileName, program.getCompilerOptions(), this.projects.side.sys);
                const file = resolved ? this.rel(resolved) : undefined;
                record.component = file ? fileNodeId(file) : call.arguments[0].text;
              }
            } else if (init) {
              const target = ts.isIdentifier(init) ? targetOf(init) : undefined;
              if (target && ts.isParameter(target.decl) && ts.isFunctionLike(target.decl.parent)) {
                // A factory's parameter (`getAdminIndex(component, …)`): resolved from the call's argument when the tree is put together.
                record.componentParam = target.decl.parent.parameters.indexOf(target.decl);
              }
              record.component = target ? idOfDecl(target.decl, target.targetFile) ?? text(init) : text(init);
            }
          }
          const meta = prop(node, "meta");
          if (meta && ts.isPropertyAssignment(meta) && ts.isObjectLiteralExpression(meta.initializer)) {
            record.meta = {};
            for (const p of meta.initializer.properties) {
              const key = p.name ? declName(ts, p) : undefined;
              if (!key) continue;
              const value = ts.isPropertyAssignment(p) ? text(p.initializer) : key;
              if (PERM_META.test(key)) (record.permissions ??= {})[key] = value.replace(/\s+/g, " ").slice(0, 300);
              else record.meta[key] = value.replace(/\s+/g, " ").slice(0, 80);
            }
          }
          // A shorthand (`{ path, children }`) is the value of that name, like a written-out property.
          const valueOf = (property) => (property && ts.isPropertyAssignment(property) ? property.initializer : property && ts.isShorthandPropertyAssignment(property) ? property.name : undefined);
          const before = prop(node, "beforeEnter");
          if (valueOf(before)) {
            const init = valueOf(before);
            const list = ts.isArrayLiteralExpression(init) ? [...init.elements] : [init];
            record.beforeEnter = list.map(fnTarget);
          }
          const redirect = prop(node, "redirect");
          if (redirect && ts.isPropertyAssignment(redirect)) record.redirect = text(redirect.initializer).replace(/\s+/g, " ").slice(0, 80);
          const children = valueOf(prop(node, "children"));
          if (children) record.children = this.routeRefs(ts, checker, children, targetOf);
          result.routes.push({ type: "record", ...record });
        }
      }
      // Route arrays and functions returning records (to put the tree together across files)
      if (ts.isVariableDeclaration(node) && node.initializer) {
        const refs = this.routeRefs(ts, checker, node.initializer, targetOf);
        if (refs.length) result.routes.push({ type: "decl", key: this.declKey(node), refs, line: lineOf(node.getStart(sourceFile)) });
      }
      if (ts.isExportAssignment(node)) {
        const refs = this.routeRefs(ts, checker, node.expression, targetOf);
        if (refs.length) result.routes.push({ type: "decl", key: this.declKey(node), refs, line: lineOf(node.getStart(sourceFile)) });
      }
      if ((ts.isFunctionDeclaration(node) || (ts.isVariableDeclaration(node) && node.initializer && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))))) {
        const fn = ts.isFunctionDeclaration(node) ? node : node.initializer;
        const refs = [];
        const body = fn.body;
        if (body && !ts.isBlock(body)) refs.push(...this.routeRefs(ts, checker, body, targetOf));
        else if (body) {
          const scan = (n) => {
            if (ts.isReturnStatement(n) && n.expression) refs.push(...this.routeRefs(ts, checker, n.expression, targetOf));
            if (!ts.isFunctionLike(n)) ts.forEachChild(n, scan);
          };
          ts.forEachChild(body, scan);
        }
        if (refs.some((r) => r.record)) result.routes.push({ type: "decl", key: this.declKey(node), refs: refs.filter((r) => r.record), line: lineOf(node.getStart(sourceFile)) });
      }
      // Vue Router global guards
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
        && ["beforeEach", "beforeResolve", "afterEach"].includes(node.expression.name.text)) {
        const receiverType = checker.typeToString(checker.getTypeAtLocation(node.expression.expression));
        if (/Router/.test(receiverType)) {
          result.routes.push({ type: "globalGuard", hook: node.expression.name.text, line: lineOf(node.getStart(sourceFile)), guard: fnTarget(node.arguments[0]), from: enclosing(node) });
        }
      }
      // —— Fastify / Express ——
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const method = node.expression.name.text;
        const receiver = node.expression.expression;
        const isHttp = HTTP_METHODS.has(method) || method === "route" || method === "addHook" || method === "use" || method === "register";
        if (isHttp) {
          let receiverType;
          try {
            receiverType = checker.typeToString(checker.getTypeAtLocation(receiver), undefined, ts.TypeFormatFlags.NoTruncation);
          } catch {
            receiverType = "";
          }
          const framework = /Fastify/.test(receiverType) ? "fastify" : /\b(Router|Express|Application)\b/.test(receiverType) ? "express" : undefined;
          if (framework) {
            const receiverSymbol = (() => {
              try {
                const s = checker.getSymbolAtLocation(ts.isPropertyAccessExpression(receiver) ? receiver.name : receiver);
                const d = s?.valueDeclaration ?? s?.declarations?.[0];
                // Name and line: two parameters of one function share a line (`buildApps(privateApp, publicApp)`).
                return d ? `${this.rel(d.getSourceFile().fileName)}:${lineAt(lineStarts(d.getSourceFile().text), d.getStart())}:${s.name}` : text(receiver);
              } catch {
                return text(receiver);
              }
            })();
            const line = lineOf(node.getStart(sourceFile));
            const args = node.arguments;
            const pathOf = (e) => {
              const direct = literal(e);
              if (direct !== undefined) return direct;
              if (e && ts.isIdentifier(e)) {
                const target = targetOf(e);
                const init = target && ts.isVariableDeclaration(target.decl) ? target.decl.initializer : undefined;
                if (init && literal(init) !== undefined) return literal(init);
                if (target && ts.isParameter(target.decl)) return `\${${e.text}}`;
              }
              return e ? `\${${text(e)}}` : undefined;
            };
            if (HTTP_METHODS.has(method) && args.length >= 2 && (literal(args[0]) !== undefined || ts.isIdentifier(args[0])) && (ts.isFunctionLike(args[args.length - 1]) || ts.isIdentifier(args[args.length - 1]) || ts.isCallExpression(args[args.length - 1]))) {
              const handler = args[args.length - 1];
              const hooks = [];
              const middlewares = [];
              if (framework === "fastify" && args.length >= 3 && ts.isObjectLiteralExpression(args[1])) {
                for (const p of args[1].properties) {
                  const key = p.name ? declName(ts, p) : undefined;
                  if (key && HOOK_NAMES.has(key) && ts.isPropertyAssignment(p)) {
                    const list = ts.isArrayLiteralExpression(p.initializer) ? [...p.initializer.elements] : [p.initializer];
                    for (const e of list) hooks.push({ hook: key, ...fnTarget(e) });
                  }
                }
              }
              if (framework === "express") for (const mw of args.slice(1, -1)) middlewares.push(fnTarget(mw));
              result.http.push({
                type: "route", framework, method: method.toUpperCase(), path: pathOf(args[0]), line, receiver: receiverSymbol,
                handler: fnTarget(handler), handlerId: (() => {
                  const fn = ts.isCallExpression(handler) ? handler.arguments.find((a) => ts.isArrowFunction(a) || ts.isFunctionExpression(a)) : handler;
                  return fn ? symbolIdOf.get(fn) : undefined;
                })(), hooks, middlewares, guardCalls: this.guardCalls(ts, handler, sourceFile, lineOf, targetOf, idOfDecl),
                from: enclosing(node),
              });
            } else if (method === "route" && args[0] && ts.isObjectLiteralExpression(args[0])) {
              const o = args[0];
              const get = (k) => {
                const p = prop(o, k);
                return p && ts.isPropertyAssignment(p) ? p.initializer : undefined;
              };
              const hooks = [];
              for (const k of HOOK_NAMES) {
                const v = get(k);
                if (v) for (const e of ts.isArrayLiteralExpression(v) ? v.elements : [v]) hooks.push({ hook: k, ...fnTarget(e) });
              }
              result.http.push({
                type: "route", framework, method: get("method") ? text(get("method")).replace(/['"]/g, "") : "?", path: literal(get("url") ?? get("path")),
                line, receiver: receiverSymbol, handler: fnTarget(get("handler")), ...(get("handler") && symbolIdOf.get(get("handler")) ? { handlerId: symbolIdOf.get(get("handler")) } : {}), hooks, middlewares: [],
                guardCalls: get("handler") ? this.guardCalls(ts, get("handler"), sourceFile, lineOf, targetOf, idOfDecl) : [], from: enclosing(node),
              });
            } else if (method === "addHook" && literal(args[0]) && HOOK_NAMES.has(literal(args[0]))) {
              result.http.push({ type: "hook", framework, hook: literal(args[0]), line, receiver: receiverSymbol, guard: fnTarget(args[1]), guardCalls: args[1] ? this.guardCalls(ts, args[1], sourceFile, lineOf, targetOf, idOfDecl) : [], from: enclosing(node) });
            } else if (method === "use" && framework === "express") {
              const first = literal(args[0]);
              result.http.push({ type: "use", framework, path: first, line, receiver: receiverSymbol, middlewares: args.slice(first === undefined ? 0 : 1).map(fnTarget), from: enclosing(node) });
            } else if (method === "register" && framework === "fastify") {
              const opts = args[1] && ts.isObjectLiteralExpression(args[1]) ? args[1] : undefined;
              const prefixProp = opts ? prop(opts, "prefix") : undefined;
              result.http.push({ type: "register", framework, line, receiver: receiverSymbol, plugin: fnTarget(args[0]), prefix: prefixProp && ts.isPropertyAssignment(prefixProp) ? literal(prefixProp.initializer) : undefined, from: enclosing(node) });
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }

  /** Guard-like calls in a handler / hook body (nested functions aside): names like requireUser, authorizeProject, canRead. */
  guardCalls(ts, fn, sourceFile, lineOf, targetOf, idOfDecl) {
    const out = [];
    // A wrapper like `handle(async (request) => …)`: the function among its arguments.
    if (fn && ts.isCallExpression(fn)) return fn.arguments.flatMap((a) => this.guardCalls(ts, a, sourceFile, lineOf, targetOf, idOfDecl));
    if (!fn || !(ts.isArrowFunction(fn) || ts.isFunctionExpression(fn))) return out;
    const scan = (n) => {
      if (ts.isCallExpression(n)) {
        const callee = ts.isIdentifier(n.expression) ? n.expression : ts.isPropertyAccessExpression(n.expression) ? n.expression.name : undefined;
        const name = callee?.text;
        if (name && GUARD_CALL.test(name) && GUARD_WORD.test(name)) {
          const target = targetOf(callee);
          out.push({ name, line: lineOf(n.getStart(sourceFile)), ref: target ? idOfDecl(target.decl, target.targetFile) : undefined });
        }
      }
      if (n !== fn && ts.isFunctionLike(n) && !ts.isArrowFunction(n)) return;
      ts.forEachChild(n, scan);
    };
    ts.forEachChild(fn, scan);
    return out;
  }

  /** Reads of a route-meta permission key: `x.meta.key`, `meta['key']`, and a `'key'` literal passed to a call. */
  metaReadsOf(ts, sourceFile, path, lineOf, enclosing, result) {
    const visit = (node) => {
      if (ts.isPropertyAccessExpression(node) && PERM_META.test(node.name.text)) {
        const object = node.expression;
        if (ts.isPropertyAccessExpression(object) && object.name.text === "meta") {
          const line = lineOf(node.name.getStart(sourceFile));
          if (line !== undefined) result.metaReads.push({ key: node.name.text, line, via: "property", from: enclosing(node) });
        }
      }
      if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) && PERM_META.test(node.argumentExpression.text)) {
        const object = node.expression;
        if ((ts.isPropertyAccessExpression(object) && object.name.text === "meta") || (ts.isIdentifier(object) && object.text === "meta")) {
          const line = lineOf(node.getStart(sourceFile));
          if (line !== undefined) result.metaReads.push({ key: node.argumentExpression.text, line, via: "element", from: enclosing(node) });
        }
      }
      if (ts.isStringLiteralLike(node) && PERM_META.test(node.text) && /^[A-Za-z_]\w*$/.test(node.text) && node.parent && ts.isCallExpression(node.parent) && node.parent.arguments.includes(node)) {
        const line = lineOf(node.getStart(sourceFile));
        if (line !== undefined) result.metaReads.push({ key: node.text, line, via: "argument", from: enclosing(node) });
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }
}

/** Runs one request; the summary line is what the server reads. */
/** `@acme/ui/form` → `@acme/ui`, `lodash/get` → `lodash`. */
function packageOfSpec(spec) {
  return spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0];
}

/** Without a TypeScript project to resolve aliases: a bare specifier that is not `@/`, `~/`, `#/`. */
function isPackageSpecSyntactic(spec) {
  return Boolean(spec) && !spec.startsWith(".") && !spec.startsWith("/") && !/^[@~#]\//.test(spec);
}

/** `Users.ListUsers` of `Users` and a member; a lowercase member of a value (`CountryCodes.map`) is the value. */
function syntacticName(binding, members) {
  let [first, second] = members;
  let name = binding.name;
  if (name === "*") {
    if (!first) return "";
    name = first;
    first = second;
  }
  return /^[A-Z]/.test(name) && first && /^[A-Z]/.test(first) ? `${name}.${first}` : name;
}

/**
 * A `.vue` file the program could not map (no Volar: the default-branch symbol
 * scan installs nothing): its package references read syntactically, so Vue
 * consumers are still counted. Script blocks are parsed with
 * the TypeScript parser alone; the template counts component tags
 * (`<Button>`, `<my-button>`) and words of `{{ }}` / bound attributes that
 * name an imported binding. Field-level references need types and are left out.
 */
export function vueSyntacticRefs(ts, text, isExternal) {
  const starts = lineStarts(text);
  const bindings = new Map(); // local name -> { spec, name }
  const out = [];
  const scripts = [...text.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)];
  const templateMatch = /<template\b[^>]*>([\s\S]*)<\/template>/.exec(text);
  const pushAt = (spec, name, offset) => out.push({ spec, name, line: lineAt(starts, offset) });
  for (const match of scripts) {
    const body = match[1];
    const base = match.index + match[0].indexOf(body);
    const sourceFile = ts.createSourceFile("block.ts", body, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    for (const statement of sourceFile.statements) {
      if (!ts.isImportDeclaration(statement) || !ts.isStringLiteralLike(statement.moduleSpecifier) || !statement.importClause) continue;
      const spec = statement.moduleSpecifier.text;
      if (!isExternal(spec)) continue;
      const clause = statement.importClause;
      if (clause.name) bindings.set(clause.name.text, { spec, name: "default" });
      const named = clause.namedBindings;
      if (named && ts.isNamespaceImport(named)) bindings.set(named.name.text, { spec, name: "*" });
      else if (named && ts.isNamedImports(named)) for (const element of named.elements) bindings.set(element.name.text, { spec, name: (element.propertyName ?? element.name).text });
    }
    const visit = (node) => {
      if (ts.isImportDeclaration(node)) return;
      if (ts.isIdentifier(node) && bindings.has(node.text)) {
        const parent = node.parent;
        const isDecl = parent && parent.name === node && (ts.isVariableDeclaration(parent) || ts.isParameter(parent) || ts.isFunctionDeclaration(parent));
        const isKey = parent && (ts.isPropertyAssignment(parent) || ts.isPropertyAccessExpression(parent)) && parent.name === node;
        if (!isDecl && !isKey) {
          const binding = bindings.get(node.text);
          const members = [];
          for (let access = node; access.parent && ts.isPropertyAccessExpression(access.parent) && access.parent.expression === access && members.length < 2; access = access.parent) {
            members.push(access.parent.name.text);
          }
          const name = syntacticName(binding, members);
          if (name) pushAt(binding.spec, name, base + node.getStart(sourceFile));
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }
  if (templateMatch && bindings.size > 0) {
    // Comments blanked (same length, offsets kept): a commented-out tag is no use.
    const base = templateMatch.index + templateMatch[0].indexOf(templateMatch[1]);
    const template = templateMatch[1].replace(/<!--[\s\S]*?-->/g, (comment) => comment.replace(/[^\n]/g, " "));
    const pascal = (tag) => tag.split("-").map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join("");
    // `<Button>`, `<my-button>`, and a namespace's component `<Icons.User>`.
    for (const tag of template.matchAll(/<([A-Za-z][\w-]*)(?:\.([A-Za-z][\w-]*))?/g)) {
      // Kebab-case names a component (`<my-button>` → MyButton); a single lowercase word is a native
      // element (`<button>` is not `Button`).
      const local = bindings.has(tag[1]) ? tag[1] : tag[1].includes("-") && bindings.has(pascal(tag[1])) ? pascal(tag[1]) : undefined;
      if (!local) continue;
      const binding = bindings.get(local);
      const name = tag[2] ? syntacticName(binding, [tag[2]]) : binding.name === "*" ? "" : binding.name;
      if (name) pushAt(binding.spec, name, base + tag.index + 1);
    }
    // Bound attribute values in either quote.
    const attribute = /(?:\s(?::|v-bind:|@|v-on:|v-[\w-]+=)[\w.:-]*=?\s*)(?:"([^"]*)"|'([^']*)')/g;
    const expressions = [
      ...[...template.matchAll(/\{\{([\s\S]*?)\}\}/g)].map((match) => ({ index: match.index + match[0].indexOf(match[1]), text: match[1] })),
      ...[...template.matchAll(attribute)].map((match) => {
        const text = match[1] ?? match[2];
        return { index: match.index + match[0].lastIndexOf(text), text };
      }),
    ];
    for (const expression of expressions) {
      const offset = base + expression.index;
      for (const word of expression.text.matchAll(/[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*){0,2}/g)) {
        const [head, ...members] = word[0].split(".");
        const binding = bindings.get(head);
        if (!binding) continue;
        const name = syntacticName(binding, members);
        if (name) pushAt(binding.spec, name, offset + word.index);
      }
    }
  }
  return out;
}

/** Fixed project snapshots use only the bundled compiler and their own tree. */
export function buildBundledCodeIndex({ dir, out, fallbackTypescript, requireLocalPackages, expectedSources }) {
  return buildCodeIndex({ dir, out, fallbackTypescript, requireLocalPackages, expectedSources }, true);
}

export function buildCodeIndex(request, bundledOnly = false) {
  let previous;
  if (request.previous) {
    try {
      previous = JSON.parse(gunzipSync(readFileSync(request.previous)).toString("utf8"));
    } catch {
      previous = undefined;
    }
  }
  const indexer = new Indexer(request.dir, { fallbackTypescript: request.fallbackTypescript, bundledOnly,
    requireLocalPackages: bundledOnly && request.requireLocalPackages === true });
  const { index, stats } = indexer.index(previous);
  if (indexer.requireLocalPackages) {
    const { expectedSources } = request;
    const files = Object.values(index.files);
    const incomplete = expectedSources && (files.length !== expectedSources.length ||
      expectedSources.some(file => !Object.hasOwn(index.files, file)));
    if (incomplete || files.some(file => file.note)) {
      throw new Error("Archived source coverage unavailable");
    }
  }
  // Paths stay repo-relative; the checkout's own location is not part of the index.
  delete index.repo;
  const bytes = Buffer.from(JSON.stringify(index), "utf8");
  writeFileSync(request.out, gzipSync(bytes));
  const projects = indexer.projects;
  return {
    ok: true,
    ...(indexer.requireLocalPackages ? { localPackagesVerified: true } : {}),
    stats: { ...stats, symbols: countOf(index, "symbols"), edges: countOf(index, "edges"), bytes: bytes.length, cached: Boolean(previous) },
    ...(projects ? { typescript: { version: projects.ts.version, from: projects.side.tsFrom } } : {}),
    ...(projects?.vue ? { vue: { version: projects.vue.version } } : {}),
  };
}

function countOf(index, key) {
  let total = 0;
  for (const file of Object.values(index.files)) total += file?.[key]?.length ?? 0;
  return total;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const requestPath = process.argv[2];
  if (!requestPath) {
    process.stderr.write("usage: ci-agent-code-index <request.json>\n");
    process.exit(2);
  }
  try {
    const result = buildCodeIndex(JSON.parse(readFileSync(requestPath, "utf8")));
    process.stdout.write(JSON.stringify(result));
  } catch (error) {
    process.stdout.write(JSON.stringify({ error: String(error?.message ?? error) }));
    process.exit(1);
  }
}
