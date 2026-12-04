/**
 * §18.5 第 4 期 spike：代码索引原型（用完即弃，不参与构建）。
 *
 * 复用 §18.8 悬停类型那一套：仓库自带的 TypeScript LanguageService，Vue 经 Volar
 * （`loadTypescript` / `loadVue` 直接从 docker/ci-agent-hover-ts.mjs 引入）。
 * 在它的 Program + TypeChecker 上逐文件遍历，产出：
 *
 * - 符号表：函数、方法、类、赋给变量/属性的函数、Vue 组件（整文件一个），id 为
 *   `path#Container.name`（不含行号，改动只挪行时 id 不变，缓存的边仍然有效）；
 * - 边：`call`（调用 / new / JSX 标签）、`render`（模板或 JSX 使用组件）、`lazy`（动态 import）、
 *   `ref`（把函数当值传递，如回调、事件处理器）、`type`（类型位置引用）、`value`（引用顶层常量）；
 * - 路由片段：Vue Router 路由记录（path、name、component、meta 权限键、beforeEnter、children），
 *   Fastify / Express 的 `X.get/post/...(path, opts, handler)` 与 hook；
 * - meta 权限键的读取位置（`.meta.key`、`meta['key']`、作为参数传入的 `'key'` 字面量）。
 *
 * 缓存：按文件内容 sha1 存每个文件的结果；增量时只重走「内容变了的文件」以及
 * 「边解析进了变了的文件」的文件。Program 仍要重建（解析全部文件），检查器只为重走的文件求值。
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { loadTypescript, loadVue } from "../../../docker/ci-agent-hover-ts.mjs";

export const INDEX_VERSION = 3;
const SOURCE = /\.(ts|tsx|mts|cts|vue)$/;
const HTTP_METHODS = new Set(["get", "post", "put", "delete", "patch", "head", "options", "all"]);
// 有这些键之一才算 Vue Router 路由记录；只有 name / meta / props 的对象（例如叶子路由）
// 要在某条记录的 children 数组里才算，否则 `{ path, name }` 这类普通对象会被误认。
const ROUTE_KEYS = new Set(["component", "components", "children", "redirect", "beforeEnter"]);
const WEAK_ROUTE_KEYS = new Set(["name", "meta", "props", "alias"]);
const HOOK_NAMES = new Set(["onRequest", "preParsing", "preValidation", "preHandler"]);
/** 函数体里直接拒绝请求：`reply.code(401)`、`status(403)`、`statusCode: 401` 等。 */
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

/** 仓库里要建索引的文件：git 跟踪的 TS / Vue，不含声明文件与 node_modules。 */
export function listSources(repo) {
  const out = execFileSync("git", ["-C", repo, "ls-files", "-z"], { maxBuffer: 256 << 20 }).toString("utf8");
  return out.split("\0").filter((p) => SOURCE.test(p) && !p.endsWith(".d.ts") && !p.includes("node_modules/"));
}

/** 与 docker/ci-agent-hover-ts.mjs 的 Side 同一套项目发现与语言服务（精简版）。 */
class Projects {
  constructor(repo) {
    this.dir = realpathSync(repo);
    const loaded = loadTypescript(this.dir);
    if (!loaded) throw new Error("找不到 typescript");
    this.ts = loaded.ts;
    const vue = loadVue(this.dir);
    this.vue = vue?.core ? vue : undefined;
    this.parsed = new Map();
    this.services = new Map();
    this.languages = new Map();
  }

  parse(configPath) {
    let parsed = this.parsed.get(configPath);
    if (parsed) return parsed;
    const { ts } = this;
    if (this.vue) parsed = this.vue.core.createParsedCommandLine(ts, ts.sys, configPath);
    else {
      const read = ts.readConfigFile(configPath, ts.sys.readFile);
      parsed = ts.parseJsonConfigFileContent(read.config ?? {}, ts.sys, dirname(configPath), undefined, configPath);
    }
    parsed.configPath = configPath;
    parsed.extraRoots = new Set();
    this.parsed.set(configPath, parsed);
    return parsed;
  }

  projectFor(abs) {
    for (let dir = dirname(abs); dir === this.dir || dir.startsWith(this.dir + sep); dir = dirname(dir)) {
      const config = join(dir, "tsconfig.json");
      if (existsSync(config)) {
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
            if (existsSync(next)) queue.push(next);
          }
        }
        const nearest = this.parse(config);
        nearest.extraRoots.add(abs);
        return nearest;
      }
      if (dir === this.dir) break;
    }
    return undefined;
  }

  service(project) {
    let service = this.services.get(project);
    if (service) return service;
    const { ts } = this;
    const roots = () => [...project.fileNames, ...project.extraRoots];
    const host = {
      getCompilationSettings: () => project.options,
      getScriptFileNames: roots,
      getScriptVersion: () => "0",
      getScriptSnapshot: (file) => (ts.sys.fileExists(file) ? ts.ScriptSnapshot.fromString(ts.sys.readFile(file) ?? "") : undefined),
      getCurrentDirectory: () => dirname(project.configPath),
      getDefaultLibFileName: (options) => ts.getDefaultLibFilePath(options),
      fileExists: ts.sys.fileExists,
      readFile: ts.sys.readFile,
      readDirectory: ts.sys.readDirectory,
      directoryExists: ts.sys.directoryExists,
      getDirectories: ts.sys.getDirectories,
      realpath: ts.sys.realpath,
      getProjectReferences: () => project.projectReferences,
      useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
    };
    if (this.vue) {
      host.getScriptKind = (file) => ts.getScriptKindFromFileName?.(file) ?? ts.ScriptKind.Unknown;
      const options = { ...project.options, allowNonTsExtensions: true };
      host.getCompilationSettings = () => options;
      const resolutionCache = ts.createModuleResolutionCache(host.getCurrentDirectory(), (name) => name, project.options);
      host.resolveModuleNameLiterals = (literals, containingFile, redirected, opts) =>
        literals.map((literal) => ts.resolveModuleName(literal.text, containingFile, opts, ts.sys, resolutionCache, redirected));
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
      this.languages.set(project, { language, plugin });
    } else {
      service = ts.createLanguageService(host, ts.createDocumentRegistry());
    }
    this.services.set(project, service);
    return service;
  }
}

/**
 * `.vue` 文件在 Program 里是 Volar 生成的 TS。返回把生成代码的偏移映射回 SFC 偏移的函数；
 * 映射不到（Volar 的脚手架代码）时返回 undefined。
 */
function vueMapper(projects, project, abs, generatedText) {
  const entry = projects.languages.get(project);
  const root = entry?.language.scripts.get(abs)?.generated?.root;
  if (!root) return undefined;
  const script = entry.plugin.typescript?.getServiceScript?.(root);
  const code = script?.code ?? root;
  const generatedLength = code.snapshot.getLength();
  // 非插件模式下 snapshot 就是生成代码；若前面拼了源文件（插件模式），按长度差平移。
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
    // 往回找几个，覆盖重叠的段。
    for (let i = best ?? -1; i >= 0 && i >= (best ?? 0) - 8; i--) {
      const [from, to, src] = segments[i];
      if (pos >= from && pos < to) return src + (pos - from);
    }
    return undefined;
  };
}

/** 声明节点在 id 里用的名字；匿名返回 undefined。 */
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

/** 是否是一个「符号节点」：函数、方法、类、构造器、取值器，或初始化为函数的变量 / 属性。 */
/** `memo(() => …)`、`forwardRef(() => …)` 包着的组件函数。 */
const WRAPPERS = new Set(["memo", "forwardRef"]);
function wrappedFunction(ts, init) {
  if (!init || !ts.isCallExpression(init)) return undefined;
  const callee = ts.isIdentifier(init.expression) ? init.expression.text : ts.isPropertyAccessExpression(init.expression) ? init.expression.name.text : undefined;
  if (!callee || !WRAPPERS.has(callee)) return undefined;
  const fn = init.arguments[0];
  return fn && (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) ? fn : undefined;
}

function symbolKind(ts, node) {
  if (ts.isFunctionDeclaration(node) && node.name) return "function";
  // 匿名默认导出：`export default () => {}`、`export default function () {}`
  if (ts.isFunctionDeclaration(node) && !node.name && node.modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)) return "function";
  if (ts.isExportAssignment(node) && isFunctionInit(ts, node.expression)) return "function";
  if (ts.isMethodDeclaration(node)) return "method";
  // 接口 / 类型字面量里的方法签名：经接口调用（`this.store.addLog()`）时，目标是这个方法而不是整个接口。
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

/** 顶层常量（非函数）也作为 `value` 目标：路由记录、配置对象、store 定义等。 */
function isTopLevelValue(ts, node) {
  return ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && !isFunctionInit(ts, node.initializer)
    && ts.isVariableDeclarationList(node.parent) && ts.isVariableStatement(node.parent.parent) && ts.isSourceFile(node.parent.parent.parent);
}

function fileNodeId(path) {
  return path.endsWith(".vue") ? `${path}#default` : `${path}#<module>`;
}

/** 声明在文件内的限定名：外层类 / 对象变量 / 外层函数的名字用 . 连起来。 */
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

/** 模块解析；TS 不认 `.vue` 时按 paths / 相对路径手工解析（与 Volar 的 resolveModuleNameLiterals 等价的最小版本）。 */
function resolveModule(ts, spec, containingFile, options) {
  const resolved = ts.resolveModuleName(spec, containingFile, options, ts.sys).resolvedModule;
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
  return candidates.find((file) => ts.sys.fileExists(file));
}

/** 每个仓库一个 Indexer；`index()` 冷启动或带缓存增量。 */
export class Indexer {
  constructor(repo, { log = () => {} } = {}) {
    this.repo = realpathSync(repo);
    this.log = log;
  }

  /**
   * @param cache 上一次的结果（`{ version, files: { path: FileResult } }`），没有就是冷启动
   * @returns `{ index, stats }`
   */
  index(cache) {
    const t0 = performance.now();
    const paths = listSources(this.repo);
    const texts = new Map();
    const hashes = new Map();
    for (const path of paths) {
      const text = readFileSync(join(this.repo, path), "utf8");
      texts.set(path, text);
      hashes.set(path, sha1(text));
    }
    const prior = cache?.version === INDEX_VERSION ? cache.files : {};
    const changed = new Set(paths.filter((path) => prior[path]?.hash !== hashes.get(path)));
    for (const path of Object.keys(prior)) if (!hashes.has(path)) changed.add(path);
    // 两阶段失效：先只重走内容变了的文件；它们的符号表（id 与种类的集合）若与上次不同，
    // 再重走「边解析进了这些文件」的文件。符号表不变时，别的文件指向它们的边仍然有效
    // （id 不含行号，只挪行不影响）。
    const walk = new Set(paths.filter((path) => changed.has(path)));
    const tList = performance.now();
    const files = {};
    for (const path of paths) if (!walk.has(path)) files[path] = prior[path];
    let tProgram = tList;
    let rewalked = 0;
    if (walk.size) {
      const projects = new Projects(this.repo);
      this.projects = projects;
      const programs = new Map();
      const programOf = (project) => {
        if (!programs.has(project)) programs.set(project, projects.service(project).getProgram());
        return programs.get(project);
      };
      const walkAll = (list) => {
        const byProject = new Map();
        for (const path of list) {
          const abs = join(this.repo, path);
          const project = projects.projectFor(abs);
          if (!project) {
            files[path] = { hash: hashes.get(path), symbols: [], edges: [], routes: [], http: [], metaReads: [], resolvedInto: [], note: "no tsconfig" };
            continue;
          }
          if (!byProject.has(project)) byProject.set(project, []);
          byProject.get(project).push(path);
        }
        for (const [project, group] of byProject) {
          const program = programOf(project);
          if (tProgram === tList) tProgram = performance.now();
          const checker = program.getTypeChecker();
          for (const path of group) files[path] = this.walkFile(projects, project, program, checker, path, texts.get(path), hashes.get(path));
        }
      };
      walkAll([...walk]);
      const signature = (file) => (file?.symbols ?? []).map((sym) => `${sym.id}:${sym.kind}`).sort().join("\n");
      const reshaped = new Set([...changed].filter((path) => signature(prior[path]) !== signature(files[path])));
      const second = paths.filter((path) => !walk.has(path) && (prior[path]?.resolvedInto ?? []).some((into) => reshaped.has(into)));
      rewalked = second.length;
      walkAll(second);
      for (const path of second) walk.add(path);
    }
    const tWalk = performance.now();
    return {
      index: { version: INDEX_VERSION, repo: this.repo, files },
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
      return result;
    }
    const isVue = path.endsWith(".vue");
    const starts = lineStarts(text);
    const map = isVue ? vueMapper(projects, project, abs, sourceFile.text) : (pos) => pos;
    if (isVue && !map) {
      result.note = "no volar mapping";
      return result;
    }
    const lineOf = (pos) => {
      const src = map(pos);
      return src === undefined ? undefined : lineAt(starts, src);
    };
    const resolvedInto = new Set();
    const self = fileNodeId(path);
    result.symbols.push({ id: self, kind: isVue ? "component" : "module", line: 1, end: starts.length });

    // 1. 符号表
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
        // 顶层常量（路由表、配置、store）与类型声明也进符号表：它们是「依赖」的目标，但不是调用的目标。
        const line = lineOf(node.name.getStart(sourceFile));
        if (line !== undefined) {
          const kindOf = isTopLevelValue(ts, node) ? "value" : "type";
          const start = lineOf((isTopLevelValue(ts, node) ? node.parent.parent : node).getStart(sourceFile)) ?? line;
          result.symbols.push({ id: `${path}#${qualifiedName(ts, node)}`, kind: kindOf, line: start, end: lineOf(node.end - 1) ?? line, nameLine: line });
        }
      }
      // 路由 handler（`fastify.get("/x", async (request) => …)`、`handle(async …)` 包一层）：本身是匿名函数，
      // 给它一个以路由命名的符号，handler 里的调用才不会都算到注册路由的外层函数上。
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && HTTP_METHODS.has(node.expression.name.text)
        && node.arguments.length >= 2 && (ts.isStringLiteralLike(node.arguments[0]) || ts.isTemplateExpression(node.arguments[0]) || ts.isIdentifier(node.arguments[0]))) {
        let fn = node.arguments[node.arguments.length - 1];
        if (ts.isCallExpression(fn)) fn = fn.arguments.find((a) => ts.isArrowFunction(a) || ts.isFunctionExpression(a));
        if (fn && (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn))) {
          const line = lineOf(fn.getStart(sourceFile));
          if (line !== undefined) {
            let outer = self;
            for (let current = node.parent; current; current = current.parent) {
              if (symbolIdOf.has(current)) {
                outer = symbolIdOf.get(current);
                break;
              }
            }
            const routePath = ts.isIdentifier(node.arguments[0]) ? node.arguments[0].text : node.arguments[0].getText(sourceFile).slice(1, -1);
            const id = `${outer}/${node.expression.name.text.toUpperCase()} ${routePath}`;
            symbolIdOf.set(fn, id);
            result.symbols.push({ id, kind: "handler", line, end: lineOf(fn.end - 1) ?? line, nameLine: line, ...(DENIES.test(fn.getText(sourceFile)) ? { denies: true } : {}) });
          }
        }
      }
      ts.forEachChild(node, visitDecl);
    };
    visitDecl(sourceFile);

    // 2. 边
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
        // `{ component }`、`{ has }` 这类简写属性：名字处引用的是同名的值，不是属性本身。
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
        // Vue：组件本身（默认导出、defineComponent、setup 生成物）都归到整文件节点；
        // <script setup> 里的具名函数按名字。
        const kind = symbolKind(ts, decl);
        if (kind && decl.name && ts.isIdentifier(decl.name) && !decl.name.text.startsWith("__VLS")) return `${targetFile}#${qualifiedName(ts, decl)}`;
        if (ts.isExportAssignment(decl)) return fileNodeId(targetFile);
        return undefined;
      }
      if (symbolKind(ts, decl)) return `${targetFile}#${qualifiedName(ts, decl)}`;
      if (ts.isExportAssignment(decl) && ts.isIdentifier(decl.expression)) {
        // `export default routes`：跟到被导出的那个声明。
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
     * 成员访问（`store.has`、`store.permissions`、`options.foo`）：声明是属性 / 简写属性时，
     * 简写属性先换成它的值；仍不是符号就回落到包含这个声明的符号（如 Pinia 的 setup store 函数）。
     */
    const memberTarget = (decl, targetFile, depth = 0) => {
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
      // `const { has } = useScopedPermissions(...)`：解构出来的名字跟到被解构对象类型上的同名属性。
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
      // `{ getSignalRef: getSignalRef as typeof getSignalRef }`（Volar 给模板生成的上下文）、`{ foo: bar }`：跟到值。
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
      // Vue：同一个 SFC 里的局部绑定（`emit`、`t`、ref）不是依赖；别的 SFC 的成员归到那个组件。
      if (targetFile.endsWith(".vue")) return targetFile === path ? undefined : fileNodeId(targetFile);
      for (let current = decl.parent; current && !ts.isSourceFile(current); current = current.parent) {
        if (symbolKind(ts, current)) return `${targetFile}#${qualifiedName(ts, current)}`;
        if (isTopLevelValue(ts, current) || ts.isInterfaceDeclaration(current) || ts.isTypeAliasDeclaration(current) || ts.isEnumDeclaration(current)) {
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
      // 返回包着这个标识符的调用（它是被调用者时）。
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
              // 局部变量不跟（同一函数里的引用不是依赖）；只有属性访问 / 简写属性才回落到所属符号。
              const isMember = !direct && (ts.isPropertyAccessExpression(parent) && parent.name === node || ts.isShorthandPropertyAssignment(target.decl)
                // `const { getX } = useModel(); getX()`：解构自本仓库函数返回值的名字
                || (ts.isBindingElement(target.decl) && ts.isObjectBindingPattern(target.decl.parent) && ts.isVariableDeclaration(target.decl.parent.parent)
                  && !!target.decl.parent.parent.initializer && ts.isCallExpression(target.decl.parent.parent.initializer)));
              const to = direct ?? (isMember ? memberTarget(target.decl, target.targetFile) : undefined);
              if (to && !(to === enclosing(node) && !direct)) {
                const from = enclosing(node);
                let kind;
                if (!direct) kind = calleeOf(node) ? "call" : "member";
                else if (to.endsWith("#default") && to.endsWith(".vue#default")) kind = "render";
                else if (isTypePosition(node)) kind = "type";
                else if (calleeOf(node)) kind = "call";
                else if (target.decl && symbolKind(ts, target.decl)) kind = "ref";
                else kind = "value";
                addEdge(from, to, kind, line);
              }
            }
          }
        }
      }
      // 动态 import / require 的字面量路径
      if (ts.isCallExpression(node) && node.arguments.length && ts.isStringLiteralLike(node.arguments[0])
        && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === "require"))) {
        const line = lineOf(node.getStart(sourceFile));
        const resolved = resolveModule(ts, node.arguments[0].text, abs, program.getCompilerOptions());
        const targetFile = resolved ? this.rel(resolved) : undefined;
        if (line !== undefined && targetFile) {
          resolvedInto.add(targetFile);
          addEdge(enclosing(node), fileNodeId(targetFile), "lazy", line);
        }
      }
      ts.forEachChild(node, visitRefs);
    };
    visitRefs(sourceFile);

    // 实现边：类实现 / 继承的接口或父类方法 → 类里的同名方法（kind "impl"）。
    // 经接口调用（`this.store.addLog()`）的边落在接口方法上，调用路径顺着 impl 走到各个实现。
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

    // 3. 路由与守卫（只看源文件本身：.vue 的生成代码里不写路由表）
    if (!isVue) {
      this.routesOf(ts, checker, program, sourceFile, path, lineOf, targetOf, idOfDecl, enclosing, result, resolvedInto, symbolIdOf);
    }
    this.metaReadsOf(ts, sourceFile, path, lineOf, enclosing, result);
    result.resolvedInto = [...resolvedInto].sort();
    return result;
  }

  /** 把一个表达式解析成路由记录引用：内联对象 → record，标识符 → 声明，调用 → 函数返回的对象，展开 → 数组。 */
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
          // 工厂函数的参数（`getAdminIndex(c, routes = adminPageNav)`）：调用处传的实参优先，没有就用默认值。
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

  /** 跨文件引用的键：用限定名而不是偏移，被引用的文件只挪行时键不变（缓存的引用仍有效）。 */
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
      // 守卫 / handler：标识符、调用（工厂）、内联函数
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
      // —— Vue Router 路由记录 ——
      if (ts.isObjectLiteralExpression(node)) {
        const pathProp = prop(node, "path");
        const routePath = pathProp && ts.isPropertyAssignment(pathProp) ? literal(pathProp.initializer) : undefined;
        const keys = node.properties.map((p) => (p.name ? declName(ts, p) : undefined)).filter(Boolean);
        const inChildren = ts.isArrayLiteralExpression(node.parent) && ts.isPropertyAssignment(node.parent.parent)
          && declName(ts, node.parent.parent) === "children";
        if (routePath !== undefined && (keys.some((k) => ROUTE_KEYS.has(k)) || (inChildren && keys.some((k) => WEAK_ROUTE_KEYS.has(k))))) {
          const record = { key: this.recordKey(node), path: routePath, line: lineOf(node.getStart(sourceFile)) };
          const name = prop(node, "name");
          if (name && ts.isPropertyAssignment(name)) record.name = literal(name.initializer) ?? text(name.initializer);
          const component = prop(node, "component");
          if (component) {
            const init = ts.isPropertyAssignment(component) ? component.initializer : component.name;
            const lazy = init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) ? init : undefined;
            if (lazy) {
              const call = ts.isCallExpression(lazy.body) ? lazy.body : undefined;
              if (call && call.expression.kind === ts.SyntaxKind.ImportKeyword && ts.isStringLiteralLike(call.arguments[0])) {
                const resolved = resolveModule(ts, call.arguments[0].text, sourceFile.fileName, program.getCompilerOptions());
                const file = resolved ? this.rel(resolved) : undefined;
                record.component = file ? fileNodeId(file) : call.arguments[0].text;
              }
            } else if (init) {
              const target = ts.isIdentifier(init) ? targetOf(init) : undefined;
              if (target && ts.isParameter(target.decl) && ts.isFunctionLike(target.decl.parent)) {
                // 工厂函数的参数（`getAdminIndex(component, …)`）：拼树时按调用处的实参解析。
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
          const before = prop(node, "beforeEnter");
          if (before && ts.isPropertyAssignment(before)) {
            const init = before.initializer;
            const list = ts.isArrayLiteralExpression(init) ? [...init.elements] : [init];
            record.beforeEnter = list.map(fnTarget);
          }
          const redirect = prop(node, "redirect");
          if (redirect && ts.isPropertyAssignment(redirect)) record.redirect = text(redirect.initializer).replace(/\s+/g, " ").slice(0, 80);
          const children = prop(node, "children");
          if (children && ts.isPropertyAssignment(children)) record.children = this.routeRefs(ts, checker, children.initializer, targetOf);
          result.routes.push({ type: "record", ...record });
        }
      }
      // 路由数组与返回路由记录的函数（供跨文件拼树）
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
      // —— Vue Router 全局守卫 ——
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
                return d ? `${this.rel(d.getSourceFile().fileName)}:${lineAt(lineStarts(d.getSourceFile().text), d.getStart())}` : text(receiver);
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
                line, receiver: receiverSymbol, handler: fnTarget(get("handler")), hooks, middlewares: [],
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

  /** handler / hook 函数体里（不进嵌套函数）调用的鉴权类函数：名字形如 requireUser、authorizeProject、canRead。 */
  guardCalls(ts, fn, sourceFile, lineOf, targetOf, idOfDecl) {
    const out = [];
    // `handle(async (request) => …)` 这类包装：看实参里的函数。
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

  /** meta 权限键的读取位置：`x.meta.key`、`meta['key']`，以及作为调用参数的 `'key'` 字面量。 */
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

/* ——————————————————— 查询（索引产物上的纯函数） ——————————————————— */

/** 把逐文件结果合成全局表。 */
export function assemble(index) {
  const symbols = new Map();
  const out = new Map();
  const into = new Map();
  const edges = [];
  for (const [path, file] of Object.entries(index.files)) {
    if (!file) continue;
    for (const symbol of file.symbols) symbols.set(symbol.id, { ...symbol, path });
    for (const edge of file.edges) {
      edges.push(edge);
      if (!out.has(edge.from)) out.set(edge.from, []);
      out.get(edge.from).push(edge);
      if (!into.has(edge.to)) into.set(edge.to, []);
      into.get(edge.to).push(edge);
    }
  }
  return { symbols, edges, out, into };
}

/** 文件 + 行 → 覆盖这一行的最内层符号。 */
export function symbolAt(index, path, line) {
  const file = index.files[path];
  if (!file) return undefined;
  let best;
  for (const symbol of file.symbols) {
    if (symbol.line <= line && line <= symbol.end && (!best || symbol.end - symbol.line < best.end - best.line)) best = symbol;
  }
  return best;
}

/**
 * 两个符号之间的调用路径（BFS，按边类型过滤），找不到返回 undefined。
 * 第 5 期的执行轨迹核实用：`findCallPath(g, "a.ts#foo", "b.ts#bar")`。
 */
export function findCallPath(graph, from, to, { kinds = ["call", "render", "lazy", "ref"], maxDepth = 8 } = {}) {
  if (from === to) return [from];
  const allowed = new Set(kinds);
  const prev = new Map([[from, undefined]]);
  let frontier = [from];
  for (let depth = 0; depth < maxDepth && frontier.length; depth++) {
    const next = [];
    for (const node of frontier) {
      for (const edge of graph.out.get(node) ?? []) {
        if (!allowed.has(edge.kind) || prev.has(edge.to)) continue;
        prev.set(edge.to, { node, edge });
        if (edge.to === to) {
          const path = [];
          for (let at = to; at !== undefined; at = prev.get(at)?.node) path.unshift(at);
          return path;
        }
        next.push(edge.to);
      }
    }
    frontier = next;
  }
  return undefined;
}

/**
 * 拼出 Vue Router 路由树。路由表常由多个文件的数组、展开和工厂函数拼成，所以：
 * 引用（`refs`）可以是内联记录、变量声明、函数调用（带实参）、函数参数（带默认值）；
 * 展开时把调用处的实参绑定到参数上。根 = 不会作为任何记录的 children 出现的记录。
 */
export function routeTree(index) {
  const records = new Map();
  const decls = new Map();
  for (const file of Object.values(index.files)) {
    for (const r of file?.routes ?? []) {
      if (r.type === "record") records.set(r.key, r);
      if (r.type === "decl") decls.set(r.key, r);
    }
  }
  // → [{ key, bindings }]
  const expand = (refs, bindings, depth = 0) => {
    const out = [];
    if (depth > 8) return out;
    for (const ref of refs ?? []) {
      if (ref.record && records.has(ref.record)) out.push({ key: ref.record, bindings });
      else if (ref.param !== undefined) {
        const bound = bindings?.[ref.param];
        out.push(...(bound ? expand(bound.refs, bound.bindings, depth + 1) : expand(ref.fallback, bindings, depth + 1)));
      } else if (ref.decl && decls.has(ref.decl)) {
        const args = ref.args ? ref.args.map((a) => ({ refs: a, bindings })) : undefined;
        out.push(...expand(decls.get(ref.decl).refs, args ?? bindings, depth + 1));
      }
    }
    return out;
  };
  const nested = new Set();
  const markChildren = (key, bindings, chain = []) => {
    const r = records.get(key);
    if (!r || chain.includes(key)) return;
    for (const child of expand(r.children, bindings)) {
      nested.add(child.key);
      markChildren(child.key, child.bindings, [...chain, key]);
    }
  };
  const contexts = new Map(); // record → 见过的绑定（来自顶层数组 / 调用）
  for (const decl of decls.values()) {
    for (const hit of expand(decl.refs, undefined)) {
      if (!contexts.has(hit.key)) contexts.set(hit.key, []);
      contexts.get(hit.key).push(hit.bindings);
      markChildren(hit.key, hit.bindings);
    }
  }
  for (const key of records.keys()) markChildren(key, undefined);
  const flat = [];
  const emitted = new Set();
  // 父路由的 beforeEnter 在进入子路由时同样执行（从外部进入时），所以和 meta 权限一样沿父链继承。
  const walk = (key, bindings, prefix, inherited, guards, chain) => {
    const r = records.get(key);
    if (!r || chain.includes(key)) return;
    const full = r.path.startsWith("/") ? r.path : r.path === "" ? prefix || "/" : `${prefix.replace(/\/$/, "")}/${r.path}`.replace(/\/+/g, "/");
    const permissions = [...inherited, ...(r.permissions ? [{ at: key, ...r.permissions }] : [])];
    const beforeEnter = [...guards, ...(r.beforeEnter ?? []).map((g) => ({ ...g, at: key }))];
    let component = r.component;
    if (r.componentParam !== undefined) {
      const bound = bindings?.[r.componentParam]?.refs?.find((ref) => ref.decl);
      if (bound) component = bound.decl.replace(/@decl@\d+$/, "");
    }
    const sig = `${key}|${full}|${component ?? ""}`;
    if (!emitted.has(sig)) {
      emitted.add(sig);
      flat.push({ key, fullPath: full || "/", name: r.name, component, permissions, beforeEnter, redirect: r.redirect, line: r.line });
    }
    for (const child of expand(r.children, bindings)) walk(child.key, child.bindings, full, permissions, beforeEnter, [...chain, key]);
  };
  for (const key of records.keys()) {
    if (nested.has(key)) continue;
    // 工厂函数里的记录：有调用处（带实参）时只按调用处展开，不再输出一份参数未绑定的。
    const all = contexts.get(key) ?? [undefined];
    const bound = all.filter(Boolean);
    for (const bindings of bound.length ? bound : [undefined]) walk(key, bindings, "", [], [], []);
  }
  return flat;
}

/** 反向调用闭包：哪些组件 / 函数（最多 depth 跳）会走到这个符号。 */
export function callersOf(graph, id, { depth = 3, kinds = ["call", "render", "ref"] } = {}) {
  const allowed = new Set(kinds);
  const seen = new Map([[id, 0]]);
  let frontier = [id];
  for (let d = 1; d <= depth && frontier.length; d++) {
    const next = [];
    for (const node of frontier) {
      for (const edge of graph.into.get(node) ?? []) {
        if (!allowed.has(edge.kind) || seen.has(edge.from)) continue;
        seen.set(edge.from, d);
        next.push(edge.from);
      }
    }
    frontier = next;
  }
  seen.delete(id);
  return seen;
}
