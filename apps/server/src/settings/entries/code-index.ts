import { defaultReviewViewHoverConfig } from "../../config.ts";
import { deploymentSetting } from "../deployment.ts";
import type { SettingDefinition } from "../types.ts";

/**
 * Code index settings (owner: codeIndex). Moves with the code index module.
 * The REVIEW_VIEW_CODE_INDEX_* variables keep their names but belong here:
 * the index is a shared service (consolidation-plan-2026-11 §2.4) read by the
 * review view's hover step and by the profile's symbol scan alike.
 */
const hover = defaultReviewViewHoverConfig("");
export const codeIndexSettings: SettingDefinition[] = [
  deploymentSetting({ key: "codeIndex.installEnabled", owner: "codeIndex", env: "CODEGRAPH_INSTALL_ENABLED", default: { value: true }, effect: "runner 启动时安装 CodeGraph 的 MCP 配置。" }),
  deploymentSetting({ key: "codeIndex.initEnabled", owner: "codeIndex", env: "CODEGRAPH_INIT_ENABLED", default: { value: true }, effect: "agent 运行前尽力初始化或刷新 CodeGraph 索引。" }),
  deploymentSetting({ key: "codeIndex.buildEnabled", owner: "codeIndex", env: "REVIEW_VIEW_CODE_INDEX_ENABLED", default: { value: hover.codeIndexEnabled }, effect: "服务端构建并使用代码索引（审查视图悬停与画像符号扫描共用）；只在悬停开启时生效。" }),
  deploymentSetting({ key: "codeIndex.buildTimeoutMs", owner: "codeIndex", env: "REVIEW_VIEW_CODE_INDEX_TIMEOUT_MS", default: { value: hover.codeIndexTimeoutMs }, effect: "单次构建代码索引的时限（毫秒）。" }),
  deploymentSetting({ key: "codeIndex.maxBytes", owner: "codeIndex", env: "REVIEW_VIEW_CODE_INDEX_MAX_BYTES", default: { value: hover.codeIndexMaxBytes }, effect: "所有代码索引文件的总字节上限，超出按最近最少使用清理；画像符号扫描另用其四分之一。" }),
];
