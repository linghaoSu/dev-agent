/**
 * 代码索引服务（consolidation-plan-2026-11 §2.3 共用服务，阶段一 1.2 M4）。
 * 能力模块与内核装配处经它取索引存储、建索引：目录由平台的 StorageAreaPort 分配，容器经调用方给的执行器跑。
 * 两个存储区：
 * - review-view：审查视图悬停任务建、各查询功能共用的索引，`<dataRoot("code-index")>`，上限 codeIndexMaxBytes；
 * - symbol-scan：画像符号扫描自己建的索引（不装依赖），`<dataRoot("code-index-symbols")>`，上限为前者的 1/4，
 *   不顶替审查视图的索引（project-profile-design §2.5.3）。
 * 路径与上限与 M4 之前 index.ts、codeIndexStoreFor 的取值完全相同。
 */
import type { ContainerRunner } from "../../ports/container-exec.ts";
import type { CodeImpactProvider } from "../../ports/review-context.ts";
import type { StorageAreaPort } from "../../ports/settings-retention.ts";
import { codeImpactProvider } from "./code-impact.ts";
import { buildCodeIndex, type CodeIndexBuildInput, type CodeIndexBuildOutcome } from "./code-index-run.ts";
import { sharedCodeIndexStore, type CodeIndexStore } from "./code-index.ts";

export type CodeIndexArea = "review-view" | "symbol-scan";

const AREA_DIRS: Record<CodeIndexArea, string> = { "review-view": "code-index", "symbol-scan": "code-index-symbols" };

export interface CodeIndexServiceOptions {
  storage: StorageAreaPort;
  /** 悬停类型与代码索引都开着；否则两个存储区都不可用。 */
  enabled: boolean;
  /** review-view 存储区的上限；symbol-scan 取其 1/4。 */
  maxBytes: number;
}

/** 建索引时由调用方给的执行条件。 */
export interface CodeIndexBuildExec {
  run: ContainerRunner;
  image: string;
  timeoutMs: number;
  fallbackTypescriptDir?: string;
  log?: (message: string) => unknown;
}

export class CodeIndexService {
  constructor(private readonly options: CodeIndexServiceOptions) {}

  /** 存储区的索引存储；未启用时为空。同一目录只有一个实例。 */
  storeFor(area: CodeIndexArea): CodeIndexStore | undefined {
    if (!this.options.enabled) return undefined;
    const maxBytes = area === "symbol-scan" ? Math.floor(this.options.maxBytes / 4) : this.options.maxBytes;
    return sharedCodeIndexStore(this.options.storage.dataRoot(AREA_DIRS[area]), maxBytes);
  }

  /** 评审上下文端口的代码影响：读 review-view 存储区的两侧索引（M4b）。未启用时两侧都按缺失处理。 */
  codeImpact(): CodeImpactProvider {
    return codeImpactProvider(this.storeFor("review-view"));
  }

  /** 在该存储区建 head 的索引（已有则跳过）；未启用时返回失败，不抛错。 */
  async build(area: CodeIndexArea, input: CodeIndexBuildInput, exec: CodeIndexBuildExec): Promise<CodeIndexBuildOutcome> {
    const store = this.storeFor(area);
    if (!store) return { status: "failed", reason: "代码索引未启用" };
    return buildCodeIndex(input, { store, ...exec });
  }
}
