/**
 * 能力模块边界检查的扫描逻辑（consolidation-plan-2026-11 §2.3，阶段一 1.2 M2）。
 * 读 apps/server/src 下每个 .ts 文件的 import / export-from / 动态 import（ts.preProcessFile），
 * 得到文件级依赖边，再按文件归属判断哪些边越界。tests/module-boundary.test.ts 用它对照基线。
 *
 * 读的是 import 图，不是源码里的字符串片段，改名或改写函数体不会让它误报（debt-list D-11 所说的那类
 * 读源码文本的守护测试与此不同）。
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import ts from "typescript";

export type BoundaryArea =
  | { kind: "kernel" }
  | { kind: "composition-root" }
  | { kind: "module"; name: string }
  | { kind: "service"; name: string };

/**
 * 过渡期按文件名识别能力模块；文件搬进 modules/<name>/ 后按目录识别，这里的文件名模式随搬迁逐步删掉。
 * 共用服务都已在 services/<name>/ 下（代码索引 M4 搬入），只按目录识别。
 */
const MODULE_FILE_PATTERNS: ReadonlyArray<{ name: string; pattern: RegExp }> = [
  // The profile routes moved to modules/project-profile/http/ (P2-5a) and the store-layer files to the kernel's store-*.ts (1.4);
  // only project-profile.ts (body validation and the project scope, which worker.ts still imports: P3) remains at the root.
  { name: "project-profile", pattern: /^project-profile\.ts$/ },
];

/** relPath 相对 apps/server/src，用 / 分隔。 */
export function boundaryAreaOf(relPath: string): BoundaryArea {
  if (relPath === "modules/index.ts" || relPath === "modules/settings-entries.ts") return { kind: "composition-root" };
  const dir = /^(modules|services)\/([^/]+)\//.exec(relPath);
  if (dir) return dir[1] === "modules" ? { kind: "module", name: dir[2]! } : { kind: "service", name: dir[2]! };
  for (const { name, pattern } of MODULE_FILE_PATTERNS) if (pattern.test(relPath)) return { kind: "module", name };
  return { kind: "kernel" };
}

/**
 * 一条边是否越界：
 * ① 内核不得引用能力模块；② 内核不得引用共用服务（核心流程只经端口使用，用户决定 2026-11-24）；
 * ③ 能力模块之间不得互相引用；④ 共用服务不得引用能力模块。
 * 例外：组合根（modules/index.ts 与设置组合根 modules/settings-entries.ts）可以引用模块；内核引用组合根本身不越界（组合根不是模块）。
 * 模块 → 内核、模块 → 共用服务、服务 → 内核都允许。
 */
export function boundaryRuleOf(from: BoundaryArea, to: BoundaryArea): string | undefined {
  if (from.kind === "composition-root") return undefined;
  if (from.kind === "kernel" && to.kind === "module") return "kernel-imports-module";
  if (from.kind === "kernel" && to.kind === "service") return "kernel-imports-service";
  if (from.kind === "module" && to.kind === "module" && from.name !== to.name) return "module-imports-module";
  if (from.kind === "service" && to.kind === "module") return "service-imports-module";
  return undefined;
}

export interface BoundaryEdge {
  from: string;
  to: string;
  rule: string;
}

function listTsFiles(root: string, dir = ""): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const rel = dir ? `${dir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...listTsFiles(root, rel));
    else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) out.push(rel);
  }
  return out;
}

/** 只解析指向 src 内文件的相对路径；包名（@ci-agent/*、node:*、第三方）不在本检查范围。 */
function resolveRelative(fromRel: string, specifier: string, known: ReadonlySet<string>): string | undefined {
  if (!specifier.startsWith(".")) return undefined;
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), specifier));
  const candidates = [base, base.replace(/\.js$/, ".ts"), `${base}.ts`, `${base}/index.ts`];
  return candidates.find((candidate) => known.has(candidate));
}

/** 越界的边，按 from、to 排序，同一对文件只记一次。 */
export function scanBoundaryViolations(srcRoot: string): BoundaryEdge[] {
  const files = listTsFiles(srcRoot);
  const known = new Set(files);
  const edges = new Map<string, BoundaryEdge>();
  for (const from of files) {
    const info = ts.preProcessFile(readFileSync(path.join(srcRoot, from), "utf8"), true, true);
    for (const ref of info.importedFiles) {
      const to = resolveRelative(from, ref.fileName, known);
      if ((from.startsWith("ports/") || from === "session.ts") && (ref.fileName.startsWith("@ci-agent/runner/src/ax/") ||
          to?.startsWith("runtime/ax/") || (to && /^ax-[^/]+\.ts$/.test(to)))) {
        const target = to ?? ref.fileName;
        const rule = from === "session.ts" ? "session-imports-ax-implementation" : "port-imports-ax-implementation";
        edges.set(`${from} -> ${target}`, { from, to: target, rule });
        continue;
      }
      if (!to) continue;
      const rule = boundaryRuleOf(boundaryAreaOf(from), boundaryAreaOf(to));
      if (rule) edges.set(`${from} -> ${to}`, { from, to, rule });
    }
  }
  return [...edges.values()].sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
}

/** ports/ 下的文件只允许 type-only 引用（端口只定义类型，不带运行时依赖）；返回违例。 */
export function portValueImports(srcRoot: string): string[] {
  const out: string[] = [];
  for (const rel of listTsFiles(srcRoot).filter((file) => file.startsWith("ports/"))) {
    const source = ts.createSourceFile(rel, readFileSync(path.join(srcRoot, rel), "utf8"), ts.ScriptTarget.Latest, false);
    for (const statement of source.statements) {
      if (ts.isImportDeclaration(statement)) {
        const clause = statement.importClause;
        const typeOnly = clause?.isTypeOnly
          || (clause && !clause.name && clause.namedBindings && ts.isNamedImports(clause.namedBindings)
            && clause.namedBindings.elements.length > 0
            && clause.namedBindings.elements.every((element) => element.isTypeOnly));
        if (!typeOnly) out.push(`${rel}: ${statement.moduleSpecifier.getText(source)}`);
      } else if (ts.isExportDeclaration(statement) && statement.moduleSpecifier && !statement.isTypeOnly) {
        out.push(`${rel}: ${statement.moduleSpecifier.getText(source)}`);
      }
    }
  }
  return out;
}

/** Only the runtime adapters and their shared gRPC helper may use transport. */
export function runnerTransportImports(srcRoot: string): string[] {
  const files = listTsFiles(srcRoot);
  const known = new Set(files);
  const selfImportPrefix = "@ci-agent/runner/src/";
  const isTransport = (file: string) => file.startsWith("ax/") || file.startsWith("substrate/") || file === "transport/grpc.ts";
  return files.filter((from) => !isTransport(from)).flatMap((from) => {
    const source = readFileSync(path.join(srcRoot, from), "utf8");
    return ts.preProcessFile(source, true, true).importedFiles.flatMap(({ fileName }) => {
      const to = fileName.startsWith(selfImportPrefix)
        ? fileName.slice(selfImportPrefix.length)
        : resolveRelative(from, fileName, known);
      const grpc = fileName === "@grpc/grpc-js" || fileName.startsWith("@grpc/grpc-js/")
        || fileName === "@grpc/proto-loader" || fileName.startsWith("@grpc/proto-loader/");
      return grpc || (to && isTransport(to)) ? [`${from} -> ${to ?? fileName}`] : [];
    });
  }).sort();
}
