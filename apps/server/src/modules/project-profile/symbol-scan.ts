/**
 * 符号扫描的装配（project-profile-design §2.5.3、§2.6.6；consolidation-plan-2026-11「P2 的 MR 拆分」P2-3）：
 * 从 index.ts 原样搬来，容器与存储区改经端口（ports.containers、ports.storage）。
 * 符号扫描先读审查视图的代码索引；自己建的（没有装依赖）放在单独的存储区，不顶替审查视图的。
 * 默认分支快照与 git archive 不在端口里，由组合根交入（P2 待定 4，阶段二再定工作区端口）。
 */
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { reviewViewHoverConfig, type AppConfig } from "../../config.ts";
import type { ModulePorts } from "../../ports/capability-module.ts";
import { GOINDEX_PATH, HOVER_FALLBACK_TYPESCRIPT_DIR } from "../../runner-image-paths.ts";
import { CODE_INDEX_EXTRACTOR_PATH } from "../../services/code-index/code-index-run.ts";
import { CodeIndexService } from "../../services/code-index/service.ts";
import type { DependencyScanGitLab } from "./dependency-scan.ts";
import type { SymbolScanDeps } from "./dependency-symbols.ts";

/** 存储区名：符号扫描的临时目录（storage-area.ts 映射到悬停根目录下原来的 `work`）。 */
export const SYMBOL_SCAN_WORK_AREA = "symbol-scan-work";

const TYPESCRIPT_INDEX_FILE = "index.json.gz";
const GO_REFS_FILE = "go-refs.json";
const MIXED_RESULT = "mixed-result.json";
// Leave framing and status headroom under the scoped bridge's stream and total caps.
const MIXED_FILE_MAX_BYTES = 9 * 1024 * 1024;
const MIXED_FILES_MAX_BYTES = 15 * 1024 * 1024;
const AX_INDEX_MAX_CLEAR_BYTES = 128 * 1024 * 1024;

// The scratch cwd and final repository argv come from the owned AX tool invocation.
const ARCHIVE_AX_PROJECT = `
  const { execFileSync } = require("node:child_process");
  const { mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } = require("node:fs");
  const path = require("node:path");
  const [tool, commit, repository] = process.argv.slice(2);
  const options = { stdio: ["ignore", "ignore", "inherit"] };
  const cwd = process.cwd();
  const tree = path.join(cwd, "tree");
  const archive = path.join(cwd, "tree.tar");
  const head = execFileSync("git", ["-C", repository, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  if (head !== commit) process.exit(2);
  mkdirSync(tree);
  execFileSync("git", ["-C", repository, "archive", "--format=tar", "--output", archive, commit], options);
  execFileSync("tar", ["-xf", archive, "-C", tree], options);
  unlinkSync(archive);
`;

export const SCAN_AX_GO_REFS = `${ARCHIVE_AX_PROJECT}
  const { modules } = JSON.parse(readFileSync("modules.json", "utf8"));
  writeFileSync("refs.json", JSON.stringify({ dir: tree, modules }));
  execFileSync(tool, ["refs", "refs.json"], { stdio: ["ignore", "inherit", "inherit"] });
`;

const REMOVE_ARCHIVE_SYMLINKS = `
  function removeSymlinks(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const leaf = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) unlinkSync(leaf);
      else if (entry.isDirectory()) removeSymlinks(leaf);
    }
  }
  removeSymlinks(tree);
`;

const BUILD_BUNDLED_INDEX = `
  (async () => {
    const { buildBundledCodeIndex } = await import(require("node:url").pathToFileURL(tool).href);
    if (typeof buildBundledCodeIndex !== "function") {
      process.exitCode = 65;
      return;
    }
    const summary = buildBundledCodeIndex({ dir: tree, out: "${TYPESCRIPT_INDEX_FILE}", fallbackTypescript: readFileSync("compiler-dir", "utf8") });
    if (!summary.ok) throw new Error("Bundled index build failed");
  })().catch(() => { process.exitCode = 1; });
`;

const BUNDLED_INDEX_COMMAND = `
  const { readFileSync } = require("node:fs");
  const [tool, tree] = process.argv.slice(2);
  ${BUILD_BUNDLED_INDEX}
`;

export const SCAN_AX_TYPESCRIPT_INDEX = `${ARCHIVE_AX_PROJECT}${REMOVE_ARCHIVE_SYMLINKS}${BUILD_BUNDLED_INDEX}`;

export const SCAN_AX_MIXED_SYMBOLS = `${ARCHIVE_AX_PROJECT}${REMOVE_ARCHIVE_SYMLINKS}
  const { statSync } = require("node:fs");
  const { spawnSync } = require("node:child_process");
  const { goindex, timeoutMs, modules } = JSON.parse(readFileSync("mixed-request.json", "utf8"));
  const analyzerOptions = { timeout: timeoutMs, killSignal: "SIGKILL" };
  const result = { go: "failed", typescript: "failed" };
  writeFileSync("refs.json", JSON.stringify({ dir: tree, modules }));
  const go = spawnSync(goindex, ["refs", "refs.json"], { ...analyzerOptions, maxBuffer: ${MIXED_FILE_MAX_BYTES},
    stdio: ["ignore", "pipe", "ignore"] });
  let refs = Buffer.alloc(0);
  if (go.status === 0 && go.stdout.length <= ${MIXED_FILE_MAX_BYTES}) {
    try {
      const parsed = JSON.parse(go.stdout);
      if (parsed.truncated) result.go = "truncated";
      else if (!parsed.error && parsed.files && typeof parsed.files === "object" && !Array.isArray(parsed.files)) {
        refs = go.stdout;
        result.go = "ready";
      }
    } catch {}
  }
  writeFileSync("${GO_REFS_FILE}", refs);
  const typescript = spawnSync(process.execPath, [
    "--max-old-space-size=3072", "--input-type=commonjs", "-e", ${JSON.stringify(BUNDLED_INDEX_COMMAND)}, "bundled-index", tool, tree,
  ], { ...analyzerOptions, stdio: "ignore" });
  if (typescript.status === 65) result.typescript = "unsupported";
  if (typescript.status === 0) {
    const index = statSync("${TYPESCRIPT_INDEX_FILE}", { throwIfNoEntry: false });
    if (index?.isFile() && index.size > 0 && index.size <= ${MIXED_FILE_MAX_BYTES} &&
        index.size + refs.length <= ${MIXED_FILES_MAX_BYTES}) result.typescript = "ready";
  }
  if (result.typescript !== "ready") writeFileSync("${TYPESCRIPT_INDEX_FILE}", "");
  writeFileSync("${MIXED_RESULT}", JSON.stringify(result));
`;

function parseGoRefs(outcome: Awaited<ReturnType<ModulePorts["containers"]["runOnce"]>>):
  Awaited<ReturnType<NonNullable<SymbolScanDeps["goRefs"]>>> {
  if (outcome.timedOut) return { error: "超时" };
  try {
    const parsed = JSON.parse(outcome.stdout) as { files?: Record<string, Array<{ spec: string; name: string; line: number }>>; error?: string; truncated?: boolean };
    if (parsed.error || outcome.exitCode !== 0 || !parsed.files || typeof parsed.files !== "object" || Array.isArray(parsed.files)) return { error: parsed.error ?? `退出码 ${outcome.exitCode}` };
    // Past the file cap the result is partial: not written over a complete one.
    if (parsed.truncated) return { error: "Go 文件数超过扫描上限，结果不完整" };
    return { files: parsed.files };
  } catch {
    return { error: outcome.stderr.trim().split("\n").pop() || "输出不是 JSON" };
  }
}

export interface ProfileSymbolScanDeps {
  store: SymbolScanDeps["store"];
  config: Pick<AppConfig, "reviewViewHover">;
  /** 默认分支快照（WorkspaceProvider.prepareDefaultBranchSnapshot），组合根交入。 */
  prepareCheckout: SymbolScanDeps["prepareCheckout"];
  /** `git archive`（git-archive.ts），组合根交入。 */
  exportTree: SymbolScanDeps["exportTree"];
  log: (message: string) => void;
}

/** 依赖扫描用的符号扫描依赖；悬停类型或代码索引没开时为空（与原来一致：不数 TS / Go 引用）。 */
export function profileSymbolScanDeps(deps: ProfileSymbolScanDeps, ports: Pick<ModulePorts, "containers" | "storage">,
  gitlab?: Pick<DependencyScanGitLab, "getBranchHeadSha">): SymbolScanDeps | undefined {
  const hover = reviewViewHoverConfig(deps.config);
  if (!hover) return undefined;
  const codeIndexService = new CodeIndexService({ storage: ports.storage, enabled: hover.codeIndexEnabled, maxBytes: hover.codeIndexMaxBytes });
  const symbolScanIndex = codeIndexService.storeFor("symbol-scan");
  const reviewViewIndex = codeIndexService.storeFor("review-view");
  if (!symbolScanIndex || !reviewViewIndex) return undefined;
  const { scopedAxRun, canRunScopedAxTool } = ports.containers;
  const saveTransferredIndex = async (projectId: number, commit: string, workDir: string, index: Buffer) => {
    try {
      await mkdir(workDir, { recursive: true });
      const built = path.join(workDir, TYPESCRIPT_INDEX_FILE);
      await writeFile(built, index, { flag: "wx" });
      if (await symbolScanIndex.saveTransferred(projectId, commit, built, AX_INDEX_MAX_CLEAR_BYTES)) return;
      return "AX TypeScript 索引格式无效或解压超过上限";
    } catch {
      return "AX TypeScript 索引保存失败";
    }
  };
  return {
    store: deps.store,
    codeIndex: symbolScanIndex,
    sharedIndex: reviewViewIndex,
    workRoot: ports.storage.dataRoot(SYMBOL_SCAN_WORK_AREA),
    prepareCheckout: deps.prepareCheckout,
    exportTree: deps.exportTree,
    buildIndex: async (input) => {
      const outcome = await codeIndexService.build("symbol-scan", input, {
        image: ports.containers.runnerImage(),
        run: ports.containers.runOnce,
        timeoutMs: hover.codeIndexTimeoutMs,
        fallbackTypescriptDir: HOVER_FALLBACK_TYPESCRIPT_DIR,
        log: deps.log,
      });
      return outcome.status === "failed" ? outcome.reason : undefined;
    },
    ...(scopedAxRun && canRunScopedAxTool && gitlab ? {
      projectSymbolScan: (project) => canRunScopedAxTool(project) ? {
        resolveHead: () => gitlab.getBranchHeadSha(project.id, project.defaultBranch),
        goRefs: async (commit, modules) => parseGoRefs(await scopedAxRun({
          project: { id: project.id, pathWithNamespace: project.pathWithNamespace },
          commit,
          checkout: { kind: "project" },
          command: ["node", "--input-type=commonjs", "-e", SCAN_AX_GO_REFS, "ax-project-go", GOINDEX_PATH, commit],
          inputFiles: { "modules.json": Buffer.from(JSON.stringify({ modules })) },
          timeoutMs: hover.codeIndexTimeoutMs,
        })),
        buildIndex: async (commit, workDir) => {
          try {
            const result = await scopedAxRun({
              project: { id: project.id, pathWithNamespace: project.pathWithNamespace },
              commit,
              checkout: { kind: "project" },
              command: ["node", "--max-old-space-size=3072", "--input-type=commonjs", "-e",
                SCAN_AX_TYPESCRIPT_INDEX, "ax-project-typescript", CODE_INDEX_EXTRACTOR_PATH, commit],
              inputFiles: { "compiler-dir": Buffer.from(HOVER_FALLBACK_TYPESCRIPT_DIR) },
              outputFiles: [TYPESCRIPT_INDEX_FILE],
              timeoutMs: hover.codeIndexTimeoutMs,
            });
            if (result.timedOut) return "AX TypeScript 索引超时";
            if (result.exitCode === 65) return "AX runner 镜像尚不支持项目 TypeScript 索引";
            const index = result.files.get(TYPESCRIPT_INDEX_FILE);
            if (result.exitCode !== 0 || !index) return "AX TypeScript 索引未完整返回";
            return saveTransferredIndex(project.id, commit, workDir, index);
          } catch {
            return "AX TypeScript 索引构建或传输失败";
          }
        },
        mixed: async (commit, workDir, modules) => {
          const failure = "AX 混合符号扫描未完整返回";
          try {
            const perLanguageMs = Math.min(hover.codeIndexTimeoutMs, 1_000_000_000);
            const result = await scopedAxRun({
              project: { id: project.id, pathWithNamespace: project.pathWithNamespace },
              commit,
              checkout: { kind: "project" },
              command: ["node", "--input-type=commonjs", "-e", SCAN_AX_MIXED_SYMBOLS,
                "ax-project-mixed", CODE_INDEX_EXTRACTOR_PATH, commit],
              inputFiles: {
                "compiler-dir": Buffer.from(HOVER_FALLBACK_TYPESCRIPT_DIR),
                "mixed-request.json": Buffer.from(JSON.stringify({ goindex: GOINDEX_PATH, timeoutMs: perLanguageMs, modules })),
              },
              outputFiles: [MIXED_RESULT, GO_REFS_FILE, TYPESCRIPT_INDEX_FILE],
              timeoutMs: 2 * perLanguageMs + 30_000,
            });
            const envelope = result.files.get(MIXED_RESULT);
            const refs = result.files.get(GO_REFS_FILE);
            const index = result.files.get(TYPESCRIPT_INDEX_FILE);
            if (result.exitCode !== 0 || result.timedOut || !envelope || !refs || !index) throw new Error(failure);
            const status = JSON.parse(envelope.toString("utf8"));
            if (!["ready", "failed", "truncated"].includes(status?.go) ||
                !["ready", "failed", "unsupported"].includes(status?.typescript) ||
                (status.go === "ready") !== (refs.length > 0) ||
                (status.typescript === "ready") !== (index.length > 0)) throw new Error(failure);
            const go = status.go === "ready" ? parseGoRefs({ ...result, stdout: refs.toString("utf8"), stderr: "" })
              : { error: status.go === "truncated" ? "Go 文件数超过扫描上限，结果不完整" : failure };
            const indexFailure = status.typescript === "ready" ? await saveTransferredIndex(project.id, commit, workDir, index)
              : status.typescript === "unsupported" ? "AX runner 镜像尚不支持项目 TypeScript 索引" : failure;
            return { go, indexFailure };
          } catch {
            return { go: { error: failure }, indexFailure: failure };
          }
        },
      } : undefined,
    } : {}),
    // project-profile-design §2.6.6: Go consumers, syntactic, in the runner image's goindex; no network, read-only checkout.
    goRefs: async ({ headDir, workDir, modules }) => {
      const requestPath = path.join(workDir, "go-refs-request.json");
      await writeFile(requestPath, JSON.stringify({ dir: headDir, modules }));
      const outcome = await ports.containers.runOnce({
        name: `ci-agent-go-refs-${randomUUID().slice(0, 12)}`,
        image: ports.containers.runnerImage(),
        command: [GOINDEX_PATH, "refs", requestPath],
        mounts: [{ source: workDir, destination: workDir, readOnly: true }],
        network: "none",
        timeoutMs: hover.codeIndexTimeoutMs,
      });
      return parseGoRefs(outcome);
    },
  };
}
