/**
 * Project profile page (docs/design/project-profile-design.md §2.1.4): labels
 * and the pure helpers the page and its tests share. Selection and rendering
 * come from `@ci-agent/shared`, the same functions the server injects with.
 */
import type {
  ProfileFalsePositiveGroup,
  ProfileHarvestRunSummary,
  ProfileHarvestStateRecord,
  ProfileHarvestView,
  ProfileRule,
  ProfileRuleCategory,
  ProfileRuleContent,
  ProfileRuleOrigin,
  ProfileRuleStatus,
  ProfileRuleStrength,
  ProfileRuleTrigger,
  ProfileRole,
  ProfileSettings,
  ProfileEmbeddingCredentialOption,
  ProfileEmbeddingSampleView,
  ProfileOutputFilterView,
} from "@ci-agent/shared";
import {
  PROFILE_FILTER_OVERRIDE_WARN_RATE,
  isAutoDisabledProfileRule,
  isRevivedProfileRule,
  profileAutoPromotedSignals,
  profileIndependentSignalCount,
  profileRuleMatchesPath,
  profileRulesLookSimilar,
} from "@ci-agent/shared";

export const STATUS_LABEL: Record<ProfileRuleStatus, string> = {
  active: "生效",
  candidate: "候选",
  disabled: "停用",
  rejected: "已驳回",
  expired: "已过期",
};

export const CATEGORY_LABEL: Record<ProfileRuleCategory, string> = {
  correctness: "正确性",
  security: "安全",
  compat: "兼容性",
  performance: "性能",
  test: "测试",
  style: "风格",
  arch: "架构",
  "fix-style": "修复风格",
};

export const STRENGTH_LABEL: Record<ProfileRuleStrength, string> = { must: "MUST", should: "SHOULD", avoid: "AVOID" };
export const STRENGTH_HINT: Record<ProfileRuleStrength, string> = { must: "必须", should: "建议", avoid: "不要提" };

export const TRIGGER_LABEL: Record<ProfileRuleTrigger, string> = { review: "评审", fix: "修复", plan: "计划" };

export const ORIGIN_LABEL: Record<ProfileRuleOrigin, string> = {
  manual: "手工添加",
  harvest_comment: "人工评论",
  harvest_finding: "finding 处理结果",
  harvest_fix: "AI 修复被改写",
  calibration: "误报率校准",
};

export const EVIDENCE_LABEL: Record<ProfileRule["evidence"][number]["kind"], string> = {
  manual: "手工",
  mr_note: "MR 评论",
  finding_outcome: "finding 被否决",
  fix_rewrite: "AI 修复被改写",
};

export const ROLE_LABEL: Record<ProfileRole, string> = {
  maintainer: "Maintainer · 可确认与设置",
  developer: "Developer · 可提议候选",
  reporter: "只读（Reporter）",
};

/** Languages offered as checkboxes; a rule may carry others (typed by API callers). */
export const LANGUAGE_CHOICES = ["ts", "js", "vue", "go", "py", "css", "scss"] as const;

export const REJECT_REASONS = ["不是通用约定", "只适用于那个 MR", "与现有规则冲突", "证据不足", "提炼有误", "其他…"] as const;
export type RejectReason = (typeof REJECT_REASONS)[number];
export const REJECT_OTHER: RejectReason = "其他…";

/** The note a rejection stores: the chosen reason, or the text typed for 「其他…」 (empty = no note). */
export function rejectNote(reason: RejectReason, other: string): string {
  return reason === REJECT_OTHER ? other.trim() : reason;
}

export const ruleId = (seq: number) => `P-${seq}`;

export function emptyContent(): ProfileRuleContent {
  return {
    title: "",
    body: "",
    category: "correctness",
    strength: "should",
    pathGlobs: [],
    languages: [],
    triggers: ["review", "fix"],
    examples: {},
    pinned: false,
  };
}

export function contentOf(rule: ProfileRule): ProfileRuleContent {
  return {
    title: rule.title,
    body: rule.body,
    ...(rule.why ? { why: rule.why } : {}),
    category: rule.category,
    strength: rule.strength,
    pathGlobs: [...rule.pathGlobs],
    languages: [...rule.languages],
    triggers: [...rule.triggers],
    examples: { ...rule.examples },
    pinned: rule.pinned,
  };
}

/** What a save sends: blank globs dropped, text trimmed, empty optional text left out. */
export function cleanContent(content: ProfileRuleContent): ProfileRuleContent {
  const why = content.why?.trim();
  const bad = content.examples.bad?.trim();
  const good = content.examples.good?.trim();
  const { why: _why, ...rest } = content;
  return {
    ...rest,
    title: content.title.trim(),
    body: content.body.trim(),
    ...(why ? { why } : {}),
    pathGlobs: content.pathGlobs.map((glob) => glob.trim()).filter(Boolean),
    examples: { ...(bad ? { bad } : {}), ...(good ? { good } : {}) },
  };
}

/**
 * A rule text that talks about output format or pushing: those never take
 * effect (the contract blocks come after it), so the editor says so.
 */
export function mentionsContract(content: Pick<ProfileRuleContent, "title" | "body" | "why">): boolean {
  return /(push|force|markdown|输出格式|结果前缀|提交并推送|推送)/i.test(`${content.title}\n${content.body}\n${content.why ?? ""}`);
}

export interface RuleFilter {
  status: ProfileRuleStatus | "all";
  category: ProfileRuleCategory | "";
  strength: ProfileRuleStrength | "";
  path: string;
  /** Only rules never cited by a finding: the cleanup view. */
  neverCited: boolean;
  /** Only active rules the harvest flagged 「可能过期」 (`staleSince`). */
  stale?: boolean;
}

export type RuleSort = "cited" | "inject" | "seq";

export function filterRules(rules: readonly ProfileRule[], filter: RuleFilter, sort: RuleSort): ProfileRule[] {
  const path = filter.path.trim();
  const list = rules.filter((rule) =>
    (filter.status === "all" || rule.status === filter.status)
    && (!filter.category || rule.category === filter.category)
    && (!filter.strength || rule.strength === filter.strength)
    && (!path || profileRuleMatchesPath(rule, path))
    && (!filter.neverCited || rule.citeCount === 0)
    && (!filter.stale || ruleIsStale(rule)));
  return list.sort((a, b) =>
    sort === "cited" ? (b.lastCitedAt ?? "").localeCompare(a.lastCitedAt ?? "") || a.seq - b.seq
      : sort === "inject" ? b.injectCount - a.injectCount || a.seq - b.seq
        : a.seq - b.seq);
}

export function statusCounts(rules: readonly ProfileRule[]): Record<ProfileRuleStatus | "all", number> {
  const counts = { active: 0, candidate: 0, disabled: 0, rejected: 0, expired: 0, all: rules.length };
  for (const rule of rules) counts[rule.status] += 1;
  return counts;
}

export function summarizeActiveProfileRules(rules: readonly ProfileRule[]) {
  const active = rules.filter((rule) => rule.status === "active");
  return {
    active,
    injected: active.reduce((sum, rule) => sum + rule.injectCount, 0),
    cited: active.reduce((sum, rule) => sum + rule.citeCount, 0),
    uncited: active.filter((rule) => rule.citeCount === 0).length,
  };
}

/**
 * 「可能过期」 (§2.2.6, §2.2.9): the harvest computes it and stores
 * `staleSince`; it is shown, never acted on.
 */
export function ruleIsStale(rule: Pick<ProfileRule, "status" | "staleSince">): boolean {
  return rule.status === "active" && Boolean(rule.staleSince);
}

export function relativeDay(iso: string | undefined, now: Date): string {
  if (!iso) return "从未";
  const days = Math.floor((now.getTime() - new Date(iso).getTime()) / 86_400_000);
  if (days <= 0) return "今天";
  if (days === 1) return "昨天";
  return `${days} 天前`;
}

export function shortDate(iso: string | undefined): string {
  if (!iso) return "—";
  const date = new Date(iso);
  return `${String(date.getMonth() + 1).padStart(2, "0")}/${String(date.getDate()).padStart(2, "0")}`;
}

const DAY_MS = 86_400_000;

/** `2026-11-17 03:42` in the browser's time zone. */
export function dateTime(iso: string | undefined): string {
  if (!iso) return "—";
  const date = new Date(iso);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** `HH:MM` in the browser's time zone. */
export function clockTime(iso: string): string {
  const date = new Date(iso);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/** 612000 → 612k, 24100 → 24.1k, 1523000 → 1.52M. */
export function compactTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 100_000) return `${Math.round(value / 1000)}k`;
  if (value >= 1000) return `${(value / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  return String(value);
}

// ---------------------------------------------------------------------------
// Phase 2: harvesting card (§2.2.2, §2.2.4, §2.2.9)
// ---------------------------------------------------------------------------

export type HarvestStatus = "disabled" | "paused_failures" | "monthly_cap" | "ok";

export function harvestStatus(state: Pick<ProfileHarvestStateRecord, "enabled" | "pausedReason">): HarvestStatus {
  if (!state.enabled) return "disabled";
  if (state.pausedReason === "consecutive_failures") return "paused_failures";
  if (state.pausedReason === "monthly_cap") return "monthly_cap";
  return "ok";
}

/** UTC+8 month key, as the server's `profileHarvestMonthKey`. */
function monthKey(now: Date): string {
  const local = new Date(now.getTime() + 8 * 3_600_000);
  return `${local.getUTCFullYear()}-${String(local.getUTCMonth() + 1).padStart(2, "0")}`;
}

/** This month's tokens (a state last written in an earlier month counts 0) against the cap. */
export function harvestMonthUsage(
  state: Pick<ProfileHarvestStateRecord, "monthTokens" | "monthKey" | "monthlyTokenCap" | "pausedReason">,
  now: Date,
): { used: number; cap: number; percent: number; over: boolean } {
  const used = !state.monthKey || state.monthKey === monthKey(now) ? state.monthTokens : 0;
  const cap = state.monthlyTokenCap;
  const percent = cap > 0 ? Math.min(100, Math.round((used / cap) * 100)) : 100;
  return { used, cap, percent, over: used >= cap || state.pausedReason === "monthly_cap" };
}

/** The first day of next month (UTC+8), as `MM/01`: when a monthly-cap pause lifts. */
export function nextMonthStart(now: Date): string {
  const local = new Date(now.getTime() + 8 * 3_600_000);
  return `${String(((local.getUTCMonth() + 1) % 12) + 1).padStart(2, "0")}/01`;
}

/** When 「立即收集」 is allowed again, if not now. */
export function manualRunBlockedUntil(view: Pick<ProfileHarvestView, "manualAvailableAt">, now: Date): string | undefined {
  return view.manualAvailableAt && new Date(view.manualAvailableAt).getTime() > now.getTime() ? view.manualAvailableAt : undefined;
}

export interface HarvestRunRow {
  label: string;
  tone: "ok" | "danger" | "muted";
  mergeRequests: string;
  outcomes: string;
  candidates: string;
  tokens: string;
}

/** One row of 「最近收集」. */
export function harvestRunRow(run: ProfileHarvestRunSummary): HarvestRunRow {
  const result = run.result;
  const label = run.status === "COMPLETED" ? "完成"
    : run.status === "FAILED" ? "失败 · 游标未前进"
      : run.status === "RUNNING" ? "运行中"
        : run.status === "PENDING" ? "排队中"
          : run.status === "CANCELLED" ? "已取消" : run.status;
  const tone = run.status === "COMPLETED" ? "ok" : run.status === "FAILED" ? "danger" : "muted";
  if (!result) return { label, tone, mergeRequests: "—", outcomes: "—", candidates: "—", tokens: "—" };
  const parts = [
    result.candidatesCreated > 0 ? `${result.candidatesCreated} 新` : "",
    result.evidenceAdded > 0 ? `${result.evidenceAdded} 补证据` : "",
    result.revived > 0 ? `${result.revived} 复活` : "",
    result.activated > 0 ? `${result.activated} 自动通过` : "",
  ].filter(Boolean);
  return {
    label,
    tone,
    mergeRequests: String(result.mergeRequests),
    outcomes: String(result.outcomes),
    candidates: !result.agentRan ? "无需提炼" : parts.length > 0 ? parts.join(" · ") : "无新候选",
    tokens: compactTokens(result.tokens),
  };
}

/** 「3 个 MR → 2 条新候选、1 条补证据」 for the card's last run. */
export function harvestRunSentence(run: ProfileHarvestRunSummary): string {
  const result = run.result;
  if (!result) return harvestRunRow(run).label;
  if (!result.agentRan) return `${result.mergeRequests} 个 MR → 无需提炼`;
  const parts = [
    `${result.candidatesCreated} 条新候选`,
    result.evidenceAdded > 0 ? `${result.evidenceAdded} 条补证据` : "",
    result.activated > 0 ? `${result.activated} 条自动通过` : "",
  ].filter(Boolean);
  return `${result.mergeRequests} 个 MR → ${parts.join("、")}`;
}

// ---------------------------------------------------------------------------
// Phase 2: the candidate queue (§2.2.5, §2.2.7, §2.2.9)
// ---------------------------------------------------------------------------

export type QueueTab = "pending" | "due" | "auto" | "expired" | "rejected";

export const QUEUE_TABS: ReadonlyArray<{ id: QueueTab; label: string }> = [
  { id: "pending", label: "待确认" },
  { id: "due", label: "审批期中" },
  { id: "auto", label: "自动通过" },
  { id: "expired", label: "已过期" },
  { id: "rejected", label: "已驳回" },
];

/** Active rules the promotion policy turned on; a Maintainer's disable clears the note, so they leave this list. */
export function isAutoPromoted(rule: Pick<ProfileRule, "status" | "statusNote">): boolean {
  return rule.status === "active" && profileAutoPromotedSignals(rule) !== undefined;
}

export function queueTabOf(rule: ProfileRule): QueueTab | undefined {
  if (rule.status === "candidate") return rule.promotionDueAt ? "due" : "pending";
  if (rule.status === "expired") return "expired";
  if (rule.status === "rejected") return "rejected";
  if (isAutoPromoted(rule)) return "auto";
  return undefined;
}

/** The rules of a tab: candidates by confidence then newest; the others newest first. */
export function queueRules(rules: readonly ProfileRule[], tab: QueueTab): ProfileRule[] {
  const list = rules.filter((rule) => queueTabOf(rule) === tab);
  return tab === "pending" || tab === "due"
    ? list.sort((a, b) => (b.confidence ?? 0) - (a.confidence ?? 0) || b.seq - a.seq)
    : list.sort((a, b) => (b.confirmedAt ?? b.updatedAt).localeCompare(a.confirmedAt ?? a.updatedAt) || b.seq - a.seq);
}

export function queueCounts(rules: readonly ProfileRule[]): Record<QueueTab, number> {
  const counts: Record<QueueTab, number> = { pending: 0, due: 0, auto: 0, expired: 0, rejected: 0 };
  for (const rule of rules) {
    const tab = queueTabOf(rule);
    if (tab) counts[tab] += 1;
  }
  return counts;
}

export const independentSignals = (rule: Pick<ProfileRule, "evidence">) => profileIndependentSignalCount(rule.evidence);

/** Harvested, not AVOID, not revived: a candidate the promotion policy may turn on. */
export function promotionEligible(rule: Pick<ProfileRule, "origin" | "strength" | "statusNote">): boolean {
  return rule.origin !== "manual" && rule.strength !== "avoid" && !isRevivedProfileRule(rule);
}

/**
 * Live rules this candidate may duplicate: those the harvest named in
 * 「可能与 P-n 重复」, then any active rule `profileRulesLookSimilar` matches now.
 * The first one is the merge's default target.
 */
export function duplicateTargets(rule: ProfileRule, rules: readonly ProfileRule[]): ProfileRule[] {
  const named = /^可能与 (.+) 重复/.exec(rule.statusNote ?? "")?.[1]
    ?.split("、")
    .map((id) => Number(/^P-(\d+)$/.exec(id.trim())?.[1]))
    .filter((seq) => Number.isInteger(seq)) ?? [];
  const live = (item: ProfileRule) => item.seq !== rule.seq && (item.status === "active" || item.status === "candidate" || item.status === "disabled");
  const out: ProfileRule[] = [];
  for (const seq of named) {
    const target = rules.find((item) => item.seq === seq);
    if (target && live(target) && !out.includes(target)) out.push(target);
  }
  for (const item of rules) {
    if (item.status === "active" && live(item) && !out.includes(item) && profileRulesLookSimilar(item, rule)) out.push(item);
  }
  return out;
}

export { isRevivedProfileRule };

/** 90 days after a rejection, a harvested candidate of the same fingerprint may enter the queue again (§2.2.9). */
export const REJECTION_SUPPRESS_DAYS = 90;

export function rejectionSuppressedUntil(rule: Pick<ProfileRule, "updatedAt">): string {
  return new Date(new Date(rule.updatedAt).getTime() + REJECTION_SUPPRESS_DAYS * DAY_MS).toISOString();
}

/** `fix_rewrite` evidence quotes the bot's lines, then `→`, then the merged lines (or 「（已删除）」). */
export function parseFixRewrite(quote: string | undefined): { before: string; after: string | null } | undefined {
  if (!quote) return undefined;
  const removed = quote.indexOf("\n→（已删除）");
  if (removed >= 0) return { before: quote.slice(0, removed), after: null };
  const at = quote.indexOf("\n→\n");
  if (at < 0) return undefined;
  return { before: quote.slice(0, at), after: quote.slice(at + 3) };
}

/** 「按频次（≥ 3，审批期 2 天）」: the policy a rule was promoted under, as configured now. */
export function promotionPolicyLabel(settings: Pick<ProfileSettings, "promotionPolicy" | "promotionThreshold" | "promotionDelayDays">): string {
  if (settings.promotionPolicy === "threshold") {
    return `按频次（≥ ${settings.promotionThreshold}${settings.promotionDelayDays > 0 ? `，审批期 ${settings.promotionDelayDays} 天` : ""}）`;
  }
  return settings.promotionPolicy === "auto" ? "自动通过" : "人工筛选";
}

// ---------------------------------------------------------------------------
// Phase 2: overview events (§2.2.6, §2.2.7)
// ---------------------------------------------------------------------------

export interface ProfileEvent {
  seq: number;
  title: string;
  at: string;
  kind: "auto_promoted" | "auto_disabled";
  text: string;
}

/** Auto-promotions and negative-signal disables, newest first. */
export function profileEvents(rules: readonly ProfileRule[]): ProfileEvent[] {
  const events: ProfileEvent[] = [];
  for (const rule of rules) {
    if (isAutoPromoted(rule)) {
      const at = rule.confirmedAt ?? rule.updatedAt;
      events.push({ seq: rule.seq, title: rule.title, at, kind: "auto_promoted", text: `${shortDate(at)} ${rule.statusNote ?? ""}` });
    } else if (isAutoDisabledProfileRule(rule)) {
      const reason = (rule.statusNote ?? "").replace(/，?系统自动停用$/, "");
      events.push({ seq: rule.seq, title: rule.title, at: rule.updatedAt, kind: "auto_disabled", text: `${shortDate(rule.updatedAt)} 系统自动停用：${reason}` });
    }
  }
  return events.sort((a, b) => b.at.localeCompare(a.at) || b.seq - a.seq);
}

export function autoPromotedSince(rules: readonly ProfileRule[], now: Date, days = 30): number {
  const since = now.getTime() - days * DAY_MS;
  return rules.filter((rule) => isAutoPromoted(rule) && new Date(rule.confirmedAt ?? rule.updatedAt).getTime() >= since).length;
}

export const autoDisabledCount = (rules: readonly ProfileRule[]) => rules.filter((rule) => isAutoDisabledProfileRule(rule)).length;

export { isAutoDisabledProfileRule };

// ---------------------------------------------------------------------------
// Phase 2: false-positive page (§2.2.1)
// ---------------------------------------------------------------------------

/** Rate at or above this is red and has a calibration candidate (§2.2.1). */
export const CALIBRATION_RATE = 0.6;

export interface FalsePositiveRow extends ProfileFalsePositiveGroup {
  decided: number;
  /** Below 10 decided samples the server gives no rate: 「样本不足（n）」. */
  insufficient: boolean;
  tone: "danger" | "warn" | "ok" | "none";
}

export function falsePositiveRows(groups: readonly ProfileFalsePositiveGroup[]): FalsePositiveRow[] {
  return groups
    .map((group) => {
      const decided = group.accepted + group.rejected;
      const tone: FalsePositiveRow["tone"] = group.rate === null ? "none" : group.rate >= CALIBRATION_RATE ? "danger" : group.rate >= 0.4 ? "warn" : "ok";
      return { ...group, decided, insufficient: group.rate === null, tone };
    })
    .sort((a, b) => (b.rate ?? -1) - (a.rate ?? -1) || b.decided - a.decided || a.category.localeCompare(b.category));
}

/** The calibration candidate (or rule) the harvest made for a group: its title names `category/severity`. */
export function calibrationRuleFor(group: Pick<ProfileFalsePositiveGroup, "category" | "severity">, rules: readonly ProfileRule[]): ProfileRule | undefined {
  const label = `${group.category}/${group.severity}`;
  const matches = rules.filter((rule) => rule.origin === "calibration" && rule.title.includes(label));
  return matches.find((rule) => rule.status === "candidate") ?? matches.find((rule) => rule.status === "active") ?? matches[0];
}

/** The finding category's label: a rule category's Chinese name, else the raw value. */
export function findingCategoryLabel(category: string): string {
  return (CATEGORY_LABEL as Record<string, string>)[category] ?? category;
}

/** How often the profile page re-reads harvesting while a run is in flight. */
export const PROFILE_HARVEST_POLL_MS = 10_000;

/** A harvest task of the project is still pending or running. */
export function profileHarvestInFlight(view: Pick<ProfileHarvestView, "runs">): boolean {
  return view.runs.some((run) => run.status === "PENDING" || run.status === "RUNNING");
}

// ---------------------------------------------------------------------------
// Output-side filter (§2.2.8, §2.2.10)
// ---------------------------------------------------------------------------

export const METHOD_LABEL: Record<string, string> = {
  copilot: "Copilot",
  openai_chat: "OpenAI 兼容网关",
  openai_responses: "OpenAI 兼容网关（Responses）",
  anthropic_messages: "Anthropic 兼容网关",
  openai_chat_as_anthropic: "OpenAI 网关（桥接 Anthropic）",
  apikey: "API Key",
  oauth: "OAuth 登录",
};

const SOURCE_LABEL: Record<ProfileEmbeddingCredentialOption["source"], string> = {
  own: "我的",
  project: "项目绑定",
  group: "group 绑定",
  system: "系统绑定",
};

/** `copilot-acme · Copilot（项目绑定）` — the picker's line for one credential. */
export function credentialOptionLabel(option: Pick<ProfileEmbeddingCredentialOption, "label" | "method" | "source" | "reviewCredential" | "disabledReason">): string {
  const tags = [SOURCE_LABEL[option.source], option.reviewCredential ? "评审在用" : undefined].filter(Boolean).join("，");
  const base = `${option.label} · ${METHOD_LABEL[option.method] ?? option.method}（${tags}）`;
  return option.disabledReason ? `${base} — ${option.disabledReason}` : base;
}

/** Whether the console should suggest raising the threshold: restored > 20% of filtered in 30 days. */
export function overrideRateTooHigh(view: Pick<ProfileOutputFilterView, "overrideRate">): boolean {
  return view.overrideRate !== null && view.overrideRate > PROFILE_FILTER_OVERRIDE_WARN_RATE;
}

export function percentText(rate: number | null): string {
  return rate === null ? "—" : `${Math.round(rate * 100)}%`;
}

export type OutputFilterState = "on" | "off" | "unavailable";

/** 开 / 关 / 不可用 (pgvector not ready: the switch is greyed out). */
export function outputFilterState(view: Pick<ProfileOutputFilterView, "enabled" | "readiness">): OutputFilterState {
  if (view.readiness !== "ready") return "unavailable";
  return view.enabled ? "on" : "off";
}

export const READINESS_TEXT: Record<ProfileOutputFilterView["readiness"], string> = {
  ready: "就绪",
  extension_missing: "数据库未安装 pgvector 扩展",
  error: "向量表就绪检查失败",
  unavailable: "当前部署不支持（内存存储模式）",
};

/** The sample table's source column: `!466 讨论` / `AVOID 规则 P-2`. */
export function sampleSourceText(sample: Pick<ProfileEmbeddingSampleView, "kind" | "label">): string {
  if (sample.kind === "avoid_rule") return sample.label ? `AVOID 规则 ${sample.label}` : "AVOID 规则（已删除）";
  return sample.label ? `${sample.label} 讨论` : "被否决的意见";
}

/** Weight with one decimal; a halved sample reads 0.5. */
export function weightText(weight: number): string {
  return weight >= 0.995 ? "1.0" : weight.toFixed(weight < 0.1 ? 3 : 2).replace(/0$/, "");
}
