/**
 * 存储区端口（StorageAreaPort）的内核实现（consolidation-plan-2026-11 §2.3，阶段一 1.2 M4）。
 * 阶段一按现状把各存储区放在悬停根目录（REVIEW_VIEW_HOVER_ROOT）下，路径与之前逐字相同；
 * 存储区的位置改由设置注册表决定是之后的事。
 */
import path from "node:path";

import type { StorageAreaPort } from "./ports/settings-retention.ts";

/** 存储区名与目录名不同的：符号扫描的临时目录沿用原来的 `work`（P2-3 前 index.ts 直接拼的路径）。 */
const AREA_DIRS: Readonly<Record<string, string>> = { "symbol-scan-work": "work" };

export function hoverRootStorageArea(hover: { root: string }): StorageAreaPort {
  return { dataRoot: (area) => path.join(hover.root, AREA_DIRS[area] ?? area) };
}
