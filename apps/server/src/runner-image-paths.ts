/**
 * runner 镜像里固定的工具路径（docker/runner.Dockerfile），供内核与能力模块共用
 * （consolidation-plan-2026-11「1.2 的 MR 拆分」M7a）。值从审查视图原样搬来，不变；
 * modules/review-view/hover.ts、hover-go.ts 保留同名再导出。
 */

/** 代码索引工具与悬停提取器同目录安装。 */
export const CODE_INDEX_EXTRACTOR_PATH = "/usr/local/lib/ci-agent/ci-agent-code-index.mjs";

export const HOVER_EXTRACTOR_PATH = "/usr/local/lib/ci-agent/ci-agent-hover-ts.mjs";

/** 镜像自带的 TypeScript，项目没装 typescript 时悬停与代码索引用它。 */
export const HOVER_FALLBACK_TYPESCRIPT_DIR = "/opt/ci-agent-hover";

/** Go 的索引与引用扫描工具（悬停、按需查询、画像的 Go 下游扫描）。 */
export const GOINDEX_PATH = "/usr/local/bin/ci-agent-goindex";
