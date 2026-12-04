/**
 * 审查视图两段部署配置的形状、默认值与 env 解析（consolidation-plan-2026-11「阶段一零散退出项」第 1 项）：
 * 读者查询会话（REVIEW_VIEW_LOOKUP_*）与组件文档来源（REVIEW_VIEW_COMPONENT_DOCS_*）。
 * 由 config.ts 组装 AppConfig 时使用，原在 modules/review-view/lookup.ts / component-docs.ts，逐字下沉到内核，
 * 让内核的 config.ts 不再引用能力模块；两个模块文件按原名再导出，模块内的用法不变。
 */

export interface LookupConfig {
  enabled: boolean;
  maxSessions: number;
  idleMs: number;
  maxLifetimeMs: number;
  memoryMb: number;
  requestTimeoutMs: number;
  /** Requests waiting per session. */
  queue: number;
  /** Per reader, within `rateWindowMs`. */
  rate: number;
  rateWindowMs: number;
}

export const DEFAULT_LOOKUP_CONFIG: LookupConfig = {
  enabled: true,
  maxSessions: 2,
  idleMs: 10 * 60_000,
  maxLifetimeMs: 60 * 60_000,
  memoryMb: 2048,
  requestTimeoutMs: 10_000,
  queue: 20,
  rate: 30,
  rateWindowMs: 10_000,
};

export interface ComponentDocsSource {
  /** A package name, or a scope pattern ending in `*` (`@example-ui/*`). */
  pattern: string;
  /** The site's root; its `llms.txt` is `<base>/llms.txt`. */
  base: string;
}

/** `REVIEW_VIEW_COMPONENT_DOCS_SOURCES`: `pkg=url` pairs separated by commas or whitespace. Invalid pairs are skipped. */
export function parseComponentDocsSources(value: string | undefined): ComponentDocsSource[] {
  const sources: ComponentDocsSource[] = [];
  for (const pair of (value ?? "").split(/[\s,]+/)) {
    const at = pair.indexOf("=");
    if (at <= 0) continue;
    const pattern = pair.slice(0, at).trim();
    const base = pair.slice(at + 1).trim();
    try {
      const url = new URL(base);
      if (url.protocol !== "http:" && url.protocol !== "https:") continue;
    } catch {
      continue;
    }
    sources.push({ pattern, base: base.replace(/\/+$/, "") });
  }
  return sources;
}

export interface ComponentDocsOptions {
  enabled: boolean;
  sources: ComponentDocsSource[];
  /** Also try `<homepage>/llms.txt` of a package. */
  homepage: boolean;
  /** The whole step, per view. */
  timeoutMs: number;
  /** Online documents are fetched again after this long. */
  ttlMs: number;
}

export const COMPONENT_DOCS_DEFAULTS: ComponentDocsOptions = {
  enabled: true,
  sources: [],
  homepage: true,
  timeoutMs: 20_000,
  ttlMs: 24 * 60 * 60_000,
};
