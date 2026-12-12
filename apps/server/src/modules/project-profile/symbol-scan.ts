/**
 * 符号扫描的装配（project-profile-design §2.5.3、§2.6.6；consolidation-plan-2026-11「P2 的 MR 拆分」P2-3）：
 * 从 index.ts 原样搬来，容器与存储区改经端口（ports.containers、ports.storage）。
 * 符号扫描先读审查视图的代码索引；自己建的（没有装依赖）放在单独的存储区，不顶替审查视图的。
 * 默认分支快照与 git archive 不在端口里，由组合根交入（P2 待定 4，阶段二再定工作区端口）。
 */
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";

import { reviewViewHoverConfig, type AppConfig } from "../../config.ts";
import type { ModulePorts } from "../../ports/capability-module.ts";
import { GOINDEX_PATH, HOVER_FALLBACK_TYPESCRIPT_DIR } from "../../runner-image-paths.ts";
import { CodeIndexService } from "../../services/code-index/service.ts";
import type { SymbolScanDeps } from "./dependency-symbols.ts";

/** 存储区名：符号扫描的临时目录（storage-area.ts 映射到悬停根目录下原来的 `work`）。 */
export const SYMBOL_SCAN_WORK_AREA = "symbol-scan-work";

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
export function profileSymbolScanDeps(deps: ProfileSymbolScanDeps, ports: Pick<ModulePorts, "containers" | "storage">): SymbolScanDeps | undefined {
  const hover = reviewViewHoverConfig(deps.config);
  if (!hover) return undefined;
  const codeIndexService = new CodeIndexService({ storage: ports.storage, enabled: hover.codeIndexEnabled, maxBytes: hover.codeIndexMaxBytes });
  const symbolScanIndex = codeIndexService.storeFor("symbol-scan");
  const reviewViewIndex = codeIndexService.storeFor("review-view");
  if (!symbolScanIndex || !reviewViewIndex) return undefined;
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
