import { ChevronDown } from "lucide-react";
import { useEffect, useState } from "react";

import {
  CodedApiError,
  fetchReviewViewSettings,
  fetchReviewViewUsage,
  saveReviewViewSettings,
  saveReviewViewTiming,
  type GroupReviewViewSettings,
  type ProjectReviewViewSettings,
  type ReviewViewDecision,
  type ReviewViewLock,
  type ReviewViewScopeMode,
  type ReviewViewSystemMode,
  type ReviewViewTiming,
  type ReviewViewTimingDecision,
  type ReviewViewTimingScopeMode,
  type ReviewViewUsageSummary,
  type SystemReviewViewSettings,
} from "../api.ts";
import { formatTokenCount } from "./shared.ts";
import { GroupEditor } from "./GroupEditor.tsx";
import { InlineNotice } from "./ui/inline-notice.tsx";

/**
 * review-view-design §14.8: the review view switch at each of its three
 * layers. The system picks a default (or a hard off), a group or project
 * inherits it or overrides it, and every card says what is in effect and which
 * layer decided. The project card keeps its 30-day usage figures (§14.5).
 */

export const REVIEW_VIEW_SWITCH_HINT = "每次 bot review 后额外生成按语义整理的审查页面，会增加 token 消耗。";
/** Site-wide figures from the first week after launch (2026-11-05 to 11-09). */
export const REVIEW_VIEW_REFERENCE_TEXT = "全站经验值：小 MR 不走缓存的部分约 +20%–35%，大 MR 可能达到数倍。";
export const REVIEW_VIEW_NO_DATA_TEXT = "暂无数据";
export const REVIEW_VIEW_SYSTEM_HINT =
  "默认开启：没有单独设置的群组和项目都生成审查视图。默认关闭：只有群组或项目显式开启时才生成。关闭：全站都不生成，群组和项目也不能开启。";
export const REVIEW_VIEW_ADMIN_TEXT =
  "以系统管理员身份修改：不校验你在该群组或项目上的 GitLab 权限，修改会记入审计。";
export const REVIEW_VIEW_SCOPE_HINT = "改动从下一次 bot review 起生效，已生成的审查视图仍可查看。";

const ERROR_TEXT: Record<string, string> = {
  forbidden: "你没有修改这一层设置的权限",
  access_check_unavailable: "暂时无法向 GitLab 校验你的权限，请稍后重试",
  unauthorized: "登录已失效，请重新登录",
};

export function reviewViewErrorMessage(error: unknown): string {
  const code = error instanceof CodedApiError ? error.code : undefined;
  if (code && ERROR_TEXT[code]) return ERROR_TEXT[code]!;
  return error instanceof Error ? error.message : String(error);
}

export const SYSTEM_MODE_OPTIONS: ReadonlyArray<{ value: ReviewViewSystemMode; label: string }> = [
  { value: "default_on", label: "默认开启" },
  { value: "default_off", label: "默认关闭" },
  { value: "disabled", label: "关闭" },
];

export const TIMING_LABEL: Record<ReviewViewTiming, string> = { immediate: "立即生成", on_open: "打开时生成" };

export const SYSTEM_TIMING_OPTIONS: ReadonlyArray<{ value: ReviewViewTiming; label: string }> = [
  { value: "immediate", label: TIMING_LABEL.immediate },
  { value: "on_open", label: TIMING_LABEL.on_open },
];

export const SCOPE_TIMING_OPTIONS: ReadonlyArray<{ value: ReviewViewTimingScopeMode; label: string }> = [
  { value: "inherit", label: "继承" },
  ...SYSTEM_TIMING_OPTIONS,
];

/** §20.1: what each timing means, under the timing control. */
export const REVIEW_VIEW_TIMING_HINT =
  "立即生成：review 完成后马上生成，打开链接时通常已经就绪，没人打开也会花 token。打开时生成：状态 note 照常带链接，第一次有人打开时才开始生成，约需几分钟；MR 有人看过后，新提交会立即增量生成。已经生成或正在生成的视图不受影响。";

/** §20.2: why the timing control is disabled, or null while it may be changed. */
export function reviewViewTimingDisabledText(
  settings: Pick<GroupReviewViewSettings, "lock" | "effective"> | null,
): string | null {
  if (!settings) return null;
  if (settings.lock) return "审查视图被锁定为关闭，生成时机也不能修改。";
  if (!settings.effective.enabled) return "先开启审查视图，再选择「立即生成」或「打开时生成」。";
  return null;
}

/** §20.2: why the system default timing is disabled — the deployment lock or a system-wide off — or null. */
export function systemReviewViewTimingDisabledText(settings: Pick<SystemReviewViewSettings, "lock" | "mode">): string | null {
  if (settings.lock) return "部署已用 REVIEW_VIEW_ENABLED=false 关闭审查视图，默认生成时机暂不能修改。";
  if (settings.mode === "disabled") return "系统已关闭审查视图，默认生成时机暂不能修改。";
  return null;
}

function groupSourceText(path: string, currentPath?: string): string {
  return path === currentPath ? "本群组设置" : `群组 ${path}`;
}

/** 「生成时机：打开时生成（来自群组 org）」 */
export function reviewViewTimingEffectiveText(
  decision: ReviewViewTimingDecision,
  self?: { groupPath?: string; projectId?: number },
): string {
  return `生成时机：${TIMING_LABEL[decision.timing]}（来自${reviewViewTimingSourceText(decision, self)}）`;
}

export function reviewViewTimingInheritText(inherited: ReviewViewTimingDecision): string {
  return `继承时为${TIMING_LABEL[inherited.timing]}（来自${reviewViewTimingSourceText(inherited)}）`;
}

function reviewViewTimingSourceText(
  decision: ReviewViewTimingDecision,
  self?: { groupPath?: string; projectId?: number },
): string {
  const source = decision.source;
  switch (source.layer) {
    case "system":
      return "系统设置";
    case "group":
      return groupSourceText(source.groupPath, self?.groupPath);
    case "project":
      return source.projectId === self?.projectId ? "本项目设置" : `项目 ${source.projectId}`;
  }
}

export const SCOPE_MODE_OPTIONS: ReadonlyArray<{ value: ReviewViewScopeMode; label: string }> = [
  { value: "inherit", label: "继承" },
  { value: "on", label: "开启" },
  { value: "off", label: "关闭" },
];

/**
 * Where a decision came from, in words. `self` names the scope on screen, so
 * its own choice reads 「本群组设置」 rather than repeating its path.
 */
export function reviewViewSourceText(
  decision: ReviewViewDecision,
  self?: { groupPath?: string; projectId?: number },
): string {
  const source = decision.source;
  switch (source.layer) {
    case "deployment":
      return "部署变量 REVIEW_VIEW_ENABLED=false";
    case "operator":
      return "运维强制关闭名单 REVIEW_VIEW_DISABLED_PROJECTS";
    case "system":
      return source.mode === "disabled" ? "系统设置「关闭」" : `系统设置「${source.mode === "default_on" ? "默认开启" : "默认关闭"}」`;
    case "group":
      return groupSourceText(source.groupPath, self?.groupPath);
    case "project":
      return source.projectId === self?.projectId ? "本项目设置" : `项目 ${source.projectId}`;
  }
}

// A missing project path means there was no group lookup. A project
// override or a hard lock still has an authoritative source.
export function unresolvedInheritance(settings: {
  scope: "project" | "group"; mode: ReviewViewScopeMode; lock: string | null; groupPathMissing?: true;
}): boolean {
  return settings.scope === "project" && settings.groupPathMissing === true && settings.mode === "inherit" && !settings.lock;
}

export const UNKNOWN_PARENT = "所属群组未确认";
export const UNKNOWN_EFFECTIVE = "生效值未确认";

/** 「当前生效：开启（来自群组 org/team）」 */
export function reviewViewEffectiveText(
  decision: ReviewViewDecision,
  self?: { groupPath?: string; projectId?: number },
): string {
  return `当前生效：${decision.enabled ? "开启" : "关闭"}（来自${reviewViewSourceText(decision, self)}）`;
}

/** The 继承 option's own hint: what choosing it would give right now. */
export function reviewViewInheritText(inherited: ReviewViewDecision): string {
  return `继承时为${inherited.enabled ? "开启" : "关闭"}（来自${reviewViewSourceText(inherited)}）`;
}

// A local override can have the same value as its parent. Keep the parent
// visible in that case so the user knows whose settings they would follow.
export function reviewScopeHint(settings: {
  effective: ReviewViewDecision; inherited: ReviewViewDecision; groupPathMissing?: true;
}, hint: string): string {
  if (settings.groupPathMissing) return UNKNOWN_PARENT + "。" + hint;
  const { effective, inherited } = settings;
  return effective.enabled === inherited.enabled && reviewViewSourceText(effective) === reviewViewSourceText(inherited)
    ? hint : reviewViewInheritText(inherited) + "。" + hint;
}

/** Why the group / project options are disabled, or null when they are not. */
export function reviewViewLockText(lock: ReviewViewLock | null): string | null {
  switch (lock) {
    case "deployment":
      return "部署已用 REVIEW_VIEW_ENABLED=false 关闭审查视图，各层设置暂不生效，也不能修改。";
    case "system":
      return "系统设置为「关闭」，群组和项目不能开启审查视图。如需开启，请联系系统管理员修改「更多 → 系统管理 → 审查视图」。";
    case "operator":
      return "运维已在 REVIEW_VIEW_DISABLED_PROJECTS 中关闭本项目的审查视图，此处暂不能修改。";
    default:
      return null;
  }
}

/** The system card only warns about the deployment switch; saving still lands. */
export function systemReviewViewNoticeText(settings: SystemReviewViewSettings | null): string | null {
  if (!settings || settings.deploymentEnabled) return null;
  return "部署已用 REVIEW_VIEW_ENABLED=false 关闭审查视图，这里的选择要等该变量恢复后才生效。";
}

export function reviewViewSavedText(
  settings: Pick<ProjectReviewViewSettings, "effective">,
  self?: { groupPath?: string; projectId?: number },
): string {
  return `已保存 · ${reviewViewEffectiveText(settings.effective, self)} · 从下一次 bot review 起生效`;
}

/** `1.27` → `127%`; rounds to whole percent, keeps one decimal under 10%. */
export function formatUsageRatio(ratio: number): string {
  const percent = ratio * 100;
  return `${percent < 10 ? percent.toFixed(1).replace(/\.0$/, "") : Math.round(percent)}%`;
}

export interface ReviewViewUsageLine {
  label: string;
  value: string;
}

/**
 * The stats block, or null for 「暂无数据」: a project whose views never ran in
 * the window has nothing of its own to show, and a 0% would read as "free".
 */
export function reviewViewUsageLines(usage: ReviewViewUsageSummary | null): ReviewViewUsageLine[] | null {
  // §20.4: a project whose views all wait for an open has spent nothing yet, but has something to show.
  const deferredRows = (usage?.opens?.waitingViews ?? 0) + (usage?.opens?.notGeneratedViews ?? 0);
  if (!usage || (usage.view.taskCount === 0 && deferredRows === 0)) return null;
  const ratio = (value: number | null) => (value === null ? "—" : formatUsageRatio(value));
  return [
    { label: "视图 / review token", value: `${ratio(usage.ratio.total)}` },
    { label: "其中不走缓存的部分", value: `${ratio(usage.ratio.uncached)}` },
    {
      label: "视图",
      value: `${usage.view.taskCount} 次 · ${formatTokenCount(usage.view.totalTokens)} token（不走缓存 ${formatTokenCount(usage.view.uncachedTokens)}）`,
    },
    {
      label: "review",
      value: `${usage.review.taskCount} 次 · ${formatTokenCount(usage.review.totalTokens)} token（不走缓存 ${formatTokenCount(usage.review.uncachedTokens)}）`,
    },
    // §20.8: only once open tracking has seen a view generated; older servers send no `opens`.
    ...(usage.opens && usage.opens.generatedViews > 0
      ? [{
        label: "生成后从未打开（自启用打开记录起）",
        value: `${usage.opens.neverOpenedViews} / ${usage.opens.generatedViews} 个视图 · ${formatTokenCount(usage.opens.neverOpenedTokens)} token（不走缓存 ${formatTokenCount(usage.opens.neverOpenedUncachedTokens)}）`,
      }]
      : []),
    // §20.4: only once views have been created to wait for an open.
    ...(usage.opens && ((usage.opens.waitingViews ?? 0) > 0 || (usage.opens.notGeneratedViews ?? 0) > 0)
      ? [{
        label: "打开时生成",
        value: `等待打开 ${usage.opens.waitingViews ?? 0} 个 · 从未打开、因此未生成 ${usage.opens.notGeneratedViews ?? 0} 个`,
      }]
      : []),
  ];
}

export type ReviewViewLoadState = "loading" | "error" | "ready";

export type Feedback = { tone: "ok" | "err"; text: string } | null;

/** One three-way choice; stateless so a test can render each state. */
export function ReviewViewModeControl<Mode extends string>({
  label,
  options,
  value,
  disabled,
  onChange,
}: {
  label: string;
  options: ReadonlyArray<{ value: Mode; label: string }>;
  value: Mode | null;
  disabled: boolean;
  onChange: (mode: Mode) => void;
}) {
  return (
    <div aria-label={label} className="segmented review-view-mode" data-testid="review-view-mode" role="radiogroup">
      {options.map((option) => (
        <button
          aria-checked={value === option.value}
          className={value === option.value ? "selected" : ""}
          data-mode={option.value}
          disabled={disabled}
          key={option.value}
          onClick={() => {
            if (value !== option.value) onChange(option.value);
          }}
          role="radio"
          type="button"
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

/**
 * Loads one layer's settings and saves a new mode. A failed save keeps the
 * previous settings on screen, so the control never shows a mode the server
 * did not accept.
 */
export function useReviewViewSettings<Settings, Mode extends string, Timing extends string = never>(
  load: () => Promise<Settings>,
  save: (mode: Mode) => Promise<Settings>,
  savedText: (settings: Settings) => string,
  deps: readonly unknown[],
  onUnauthorized?: (error: unknown) => void,
  onSaved?: (settings: Settings) => void,
  /** §20.2: the timing control saves through the same state, with its own message. */
  timing?: { save: (timing: Timing) => Promise<Settings>; savedText: (settings: Settings) => string },
) {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [loadState, setLoadState] = useState<ReviewViewLoadState>("loading");
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>(null);
  const [retryToken, setRetryToken] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoadState("loading");
    setLoadError(null);
    setFeedback(null);
    void load()
      .then((next) => {
        if (cancelled) return;
        setSettings(next);
        setLoadState("ready");
      })
      .catch((caught: unknown) => {
        if (cancelled) return;
        setSettings(null);
        setLoadState("error");
        setLoadError(reviewViewErrorMessage(caught));
        if (caught instanceof CodedApiError && caught.status === 401) onUnauthorized?.(caught);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, retryToken]);

  const run = (request: () => Promise<Settings>, text: (settings: Settings) => string) => {
    if (saving || loadState !== "ready") return;
    setSaving(true);
    setFeedback(null);
    void request()
      .then((next) => {
        setSettings(next);
        setFeedback({ tone: "ok", text: text(next) });
        onSaved?.(next);
      })
      .catch((caught: unknown) => {
        setFeedback({ tone: "err", text: reviewViewErrorMessage(caught) });
        if (caught instanceof CodedApiError && caught.status === 401) onUnauthorized?.(caught);
      })
      .finally(() => setSaving(false));
  };
  const choose = (mode: Mode) => run(() => save(mode), savedText);
  const chooseTiming = (value: Timing) => {
    if (timing) run(() => timing.save(value), timing.savedText);
  };

  return { settings, loadState, loadError, saving, feedback, choose, chooseTiming, retry: () => setRetryToken((token) => token + 1) };
}

/**
 * What the scope card loads for: a change re-reads its settings. The refresh
 * token is part of it so a save on the system card, or re-opening the same
 * scope, re-reads a card whose own scope did not change.
 */
export function reviewViewScopeLoadKey(
  props:
    | { scope: "project"; projectId: string; projectPath?: string; refreshToken?: number }
    | { scope: "group"; groupPath: string; refreshToken?: number },
): string {
  const scope = props.scope === "project" ? `project:${props.projectId}:${props.projectPath ?? ""}` : `group:${props.groupPath}`;
  return `${scope}#${props.refreshToken ?? 0}`;
}

/** Group or project: 继承 / 开启 / 关闭. */
export function ReviewViewSettingSection(
  props: (
    | { scope: "project"; projectId: string; projectPath?: string }
    | { scope: "group"; groupPath: string }
  ) & {
    compact?: boolean;
    onUnauthorized?: (error: unknown) => void;
    /** A change re-reads the settings: another card on screen changed what this one depends on. */
    refreshToken?: number;
  },
) {
  const scope = props.scope === "project"
    ? { kind: "project" as const, projectId: props.projectId, ...(props.projectPath ? { projectPath: props.projectPath } : {}) }
    : { kind: "group" as const, groupPath: props.groupPath };
  const self = props.scope === "project" ? { projectId: Number(props.projectId) } : { groupPath: props.groupPath };
  const key = reviewViewScopeLoadKey(props);
  const state = useReviewViewSettings<GroupReviewViewSettings | ProjectReviewViewSettings, ReviewViewScopeMode, ReviewViewTimingScopeMode>(
    () => fetchReviewViewSettings(scope),
    (mode) => saveReviewViewSettings(scope, mode),
    (next) => unresolvedInheritance(next) ? "已保存 · " + UNKNOWN_EFFECTIVE : reviewViewSavedText(next, self),
    [key],
    props.onUnauthorized,
    undefined,
    {
      save: (timing) => saveReviewViewTiming(scope, timing),
      savedText: (next) => next.scope === "project" && next.groupPathMissing && next.timing === "inherit"
        ? "已保存 · " + UNKNOWN_EFFECTIVE
        : `已保存 · ${next.effectiveTiming ? reviewViewTimingEffectiveText(next.effectiveTiming, self) : "生成时机"} · 从下一次 bot review 起生效`,
    },
  );

  const [usage, setUsage] = useState<ReviewViewUsageSummary | null>(null);
  const [usageFailed, setUsageFailed] = useState(false);
  const projectId = props.scope === "project" ? props.projectId : null;
  useEffect(() => {
    if (projectId === null) return;
    let cancelled = false;
    setUsage(null);
    setUsageFailed(false);
    // The figures are auxiliary: their failure must not take the switch down.
    void fetchReviewViewUsage(projectId)
      .then((next) => {
        if (!cancelled) setUsage(next);
      })
      .catch(() => {
        if (!cancelled) setUsageFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  const [lastChange, setLastChange] = useState<"mode" | "timing">("mode");
  const card = (inline?: "mode" | "timing") => (
    <ReviewViewScopeCard
      {...(inline ? { inline } : {})}
      feedback={!inline || (props.scope === "group" && lastChange === inline) ? state.feedback : null}
      loadError={state.loadError}
      loadState={state.loadState}
      onChange={mode => { setLastChange("mode"); state.choose(mode); }}
      onRetry={state.retry}
      onTimingChange={timing => { setLastChange("timing"); state.chooseTiming(timing); }}
      saving={state.saving}
      self={self}
      settings={state.settings}
      {...(props.scope === "project" && inline !== "timing" ? { usage: { summary: usage, failed: usageFailed } } : {})}
    />
  );
  if (!props.compact) return card();
  if (!state.settings) return state.loadState === "error"
    ? <LoadErrorRow loadError={state.loadError} onRetry={state.retry} />
    : <p role="status">正在读取审查视图设置…</p>;
  const { effective, effectiveTiming, timing } = state.settings;
  const project = props.scope === "project";
  const unknown = unresolvedInheritance(state.settings);
  const timingUnknown = state.settings.scope === "project" && state.settings.groupPathMissing && timing === "inherit";
  return <>
    <GroupEditor field="review-view" busy={state.saving} rows={[{ label: "审查视图",
      value: unknown ? UNKNOWN_EFFECTIVE : effective.enabled ? "开启" : "关闭",
      source: unknown ? UNKNOWN_PARENT : reviewViewSourceText(effective, self),
    }]}>{card("mode")}</GroupEditor>
    {timing && <GroupEditor field="review-timing" busy={state.saving} rows={[{ label: "审查视图生成时机",
      value: effectiveTiming && !timingUnknown ? TIMING_LABEL[effectiveTiming.timing] : UNKNOWN_EFFECTIVE,
      ...(timingUnknown ? { source: UNKNOWN_PARENT } : effectiveTiming ? { source: reviewViewTimingSourceText(effectiveTiming, self) } : {}),
    }]}>{card("timing")}</GroupEditor>}
    {project && <FeedbackLine feedback={state.feedback} />}
  </>;
}

/** Stateless so the states can be rendered in tests without a server. */
export function ReviewViewScopeCard({
  inline,
  settings,
  self,
  usage,
  loadState,
  loadError,
  saving,
  feedback,
  onChange,
  onTimingChange,
  onRetry,
}: {
  inline?: "mode" | "timing";
  settings: GroupReviewViewSettings | ProjectReviewViewSettings | null;
  self: { groupPath?: string; projectId?: number };
  /** Project only. */
  usage?: { summary: ReviewViewUsageSummary | null; failed: boolean };
  loadState: ReviewViewLoadState;
  loadError: string | null;
  saving: boolean;
  feedback: Feedback;
  onChange: (mode: ReviewViewScopeMode) => void;
  /** §20.2; absent in tests that only render the switch. */
  onTimingChange?: (timing: ReviewViewTimingScopeMode) => void;
  onRetry?: () => void;
}) {
  const isProject = self.projectId !== undefined;
  const lockText = reviewViewLockText(settings?.lock ?? null);
  const timingDisabledText = reviewViewTimingDisabledText(settings);
  const missing = settings?.scope === "project" && settings.groupPathMissing;
  const inherited = settings?.inheritedTiming;
  const effective = settings?.effectiveTiming;
  const sameTiming = inherited && effective && inherited.timing === effective.timing &&
    reviewViewTimingSourceText(inherited) === reviewViewTimingSourceText(effective);
  const timingHint = missing ? UNKNOWN_PARENT : inherited && !sameTiming ? reviewViewTimingInheritText(inherited) : null;

  return (
    <section className="settings-section" data-testid="review-view-setting">
      {!inline && <div className="settings-label">
        <h3>审查视图</h3>
        <p>
          {isProject
            ? "按「系统 → 群组 → 项目」三级设置，取最近一层的显式选择。项目设为「继承」时沿用所属群组的设置，再逐级向上查找，直至系统设置。"
            : "按「系统 → 群组 → 项目」三级设置。子群组和项目设为「继承」时沿用这里的选择。"}
        </p>
      </div>}
      <div className="settings-card review-view-setting-card">
        {inline !== "timing" && <div className="pref-row">
          <div className="pref-label">
            {!inline && <strong>{isProject ? "本项目" : "本群组"}</strong>}
            <span>{REVIEW_VIEW_SWITCH_HINT}</span>
          </div>
          <ReviewViewModeControl
            disabled={loadState !== "ready" || saving || settings?.readOnly || settings?.lock != null}
            label="审查视图"
            onChange={onChange}
            options={SCOPE_MODE_OPTIONS}
            value={settings?.mode ?? null}
          />
        </div>}
        {inline !== "timing" && settings ? (
          <div className="pref-row review-view-effective" data-testid="review-view-effective">
            <div className="pref-label">
              {!inline && <strong>{unresolvedInheritance(settings) ? UNKNOWN_EFFECTIVE : reviewViewEffectiveText(settings.effective, self)}</strong>}
              <span>{reviewScopeHint(settings, REVIEW_VIEW_SCOPE_HINT)}</span>
            </div>
          </div>
        ) : null}
        {inline !== "mode" && settings?.timing && onTimingChange ? (
          <>
            <div className="pref-row" data-testid="review-view-timing">
              <div className="pref-label">
                {!inline && <strong>生成时机</strong>}
                <span>{timingDisabledText ?? REVIEW_VIEW_TIMING_HINT}</span>
              </div>
              <ReviewViewModeControl
                disabled={loadState !== "ready" || saving || settings.readOnly || timingDisabledText !== null}
                label="生成时机"
                onChange={onTimingChange}
                options={SCOPE_TIMING_OPTIONS}
                value={settings.timing}
              />
            </div>
            {effective && inherited && (!inline || timingHint) ? (
              <div className="pref-row review-view-effective" data-testid="review-view-timing-effective">
                <div className="pref-label">
                  {!inline && <strong>{missing && settings.timing === "inherit" ? UNKNOWN_EFFECTIVE : reviewViewTimingEffectiveText(effective, self)}</strong>}
                  {timingHint && <span>{timingHint}。</span>}
                </div>
              </div>
            ) : null}
          </>
        ) : null}
        {loadState === "error" ? <LoadErrorRow loadError={loadError} {...(onRetry ? { onRetry } : {})} /> : null}
        {lockText ? (
          <div className="pref-row">
            <InlineNotice tone="warning">{lockText}</InlineNotice>
          </div>
        ) : null}
        {settings?.actingAsSystemManager ? (
          <div className="pref-row" data-testid="review-view-admin-notice">
            <InlineNotice tone="info">{REVIEW_VIEW_ADMIN_TEXT}</InlineNotice>
          </div>
        ) : null}
        {settings && "groupPathMissing" in settings && settings.groupPathMissing ? (
          <div className="pref-row">
            <InlineNotice tone="warning">没有项目路径，无法读取所属群组的设置。继承值待确认。</InlineNotice>
          </div>
        ) : null}
        {usage && (inline ? <details className="group-review-usage">
          <summary>近 30 天本项目用量</summary>
          <UsageRow failed={usage.failed} summary={usage.summary} inline />
        </details> : <UsageRow failed={usage.failed} summary={usage.summary} />)}
        <FeedbackLine feedback={feedback} />
      </div>
    </section>
  );
}

/** System: 默认开启 / 默认关闭 / 关闭. */
export function useSystemReviewViewSettings(onUnauthorized?: (error: unknown) => void) {
  // A saved system mode changes what every scope card below inherits and
  // whether it is locked, so they re-read after each save.
  const [revision, setRevision] = useState(0);
  const state = useReviewViewSettings<SystemReviewViewSettings, ReviewViewSystemMode, ReviewViewTiming>(
    () => fetchReviewViewSettings({ kind: "system" }),
    (mode) => saveReviewViewSettings({ kind: "system" }, mode),
    (next) => `已保存 · ${reviewViewEffectiveText(next.effective)} · 从下一次 bot review 起生效`,
    [],
    onUnauthorized,
    () => setRevision((value) => value + 1),
    {
      save: (timing) => saveReviewViewTiming({ kind: "system" }, timing),
      savedText: (next) => `已保存 · 默认生成时机：${next.timing ? TIMING_LABEL[next.timing] : "—"} · 从下一次 bot review 起生效`,
    },
  );
  return { ...state, revision };
}

export type AdminScopeKind = "group" | "project";

/**
 * The scope a system manager typed in, or why it cannot be opened. A project
 * is addressed by its numeric id (the key the switch is stored under); its
 * path is optional and only lets the card read the group chain.
 */
export function parseAdminScopeInput(
  kind: AdminScopeKind,
  ref: string,
  projectPath: string,
): { scope: "group"; groupPath: string } | { scope: "project"; projectId: string; projectPath?: string } | { error: string } {
  const trimmed = ref.trim().replace(/^\/+|\/+$/g, "");
  if (kind === "group") {
    if (!trimmed || trimmed.split("/").some((segment) => segment.trim() === "")) return { error: "请输入群组的完整路径，例如 org/team" };
    return { scope: "group", groupPath: trimmed };
  }
  if (!/^[1-9]\d*$/.test(trimmed)) return { error: "请输入项目的数字 ID" };
  const path = projectPath.trim().replace(/^\/+|\/+$/g, "");
  return { scope: "project", projectId: trimmed, ...(path ? { projectPath: path } : {}) };
}

/**
 * System managers may change any group's or project's switch, member or not
 * (§14.8). The project settings picker only lists scopes the caller belongs
 * to, so this is where a manager reaches the others.
 */
export function AdminScopeReviewViewSection({
  onUnauthorized,
  refreshToken = 0,
}: {
  onUnauthorized?: (error: unknown) => void;
  /** Bumped by the system card after a save. */
  refreshToken?: number;
}) {
  // Re-opening the scope already on screen re-reads it too.
  const [openCount, setOpenCount] = useState(0);
  const [kind, setKind] = useState<AdminScopeKind>("group");
  const [ref, setRef] = useState("");
  const [projectPath, setProjectPath] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [opened, setOpened] = useState<Exclude<ReturnType<typeof parseAdminScopeInput>, { error: string }> | null>(null);
  const target = opened?.scope === "group" ? `群组 ${opened.groupPath}`
    : opened ? `项目 #${opened.projectId}${opened.projectPath ? " · " + opened.projectPath : ""}` : "";
  const resetTarget = () => {
    setOpened(null);
    setError(null);
  };

  const open = () => {
    const parsed = parseAdminScopeInput(kind, ref, projectPath);
    if ("error" in parsed) {
      setError(parsed.error);
      setOpened(null);
      return;
    }
    setError(null);
    setOpened(parsed);
    setOpenCount((count) => count + 1);
  };

  return (
    <section className="runtime-panel" id="system-override" tabIndex={-1} data-testid="review-view-admin-scope">
      <div className="runtime-heading"><h3>按范围修改审查视图</h3></div>
      <div className="group-setting-list">
        <details className="group-editor" onToggle={event => {
          const panel = event.currentTarget;
          if (panel.open && document.activeElement === panel.querySelector("summary")) {
            panel.querySelector("input")?.focus({ preventScroll: true });
          }
        }} onKeyDown={event => {
          if (event.key !== "Escape" || event.defaultPrevented || !event.currentTarget.open) return;
          event.preventDefault();
          event.currentTarget.open = false;
          event.currentTarget.querySelector("summary")?.focus();
        }}>
          <summary>
            <span className="group-setting-row">
              <span>指定项目或群组</span>
              <span className="group-setting-value"><strong>{target || "选择要查看的范围"}</strong><small>管理员操作</small></span>
              <ChevronDown aria-hidden="true" size={14} />
            </span>
          </summary>
          <div className="admin-scope-editor">
            {!opened && <InlineNotice tone="warning">系统管理员可修改任意群组或项目的审查视图设置，无需成员权限。修改会记入审计。</InlineNotice>}
            <form
              className="review-view-admin-form"
              onSubmit={(event) => {
                event.preventDefault();
                open();
              }}
            >
              <ReviewViewModeControl
                disabled={false}
                label="范围类型"
                onChange={(next) => {
                  if (next === kind) return;
                  setKind(next);
                  setRef("");
                  setProjectPath("");
                  resetTarget();
                }}
                options={[{ value: "group", label: "群组" }, { value: "project", label: "项目" }]}
                value={kind}
              />
              <input
                aria-label={kind === "group" ? "群组路径" : "项目 ID"}
                className="agent-auth-input mono"
                onChange={(event) => { setRef(event.currentTarget.value); resetTarget(); }}
                placeholder={kind === "group" ? "群组路径，例如 org/team" : "项目 ID，例如 1002"}
                value={ref}
              />
              {kind === "project" ? (
                <input
                  aria-label="项目路径（可选）"
                  className="agent-auth-input mono"
                  onChange={(event) => { setProjectPath(event.currentTarget.value); resetTarget(); }}
                  placeholder="项目路径（可选，用于读取所属群组）"
                  value={projectPath}
                />
              ) : null}
              <button className="btn" type="submit">打开</button>
            </form>
            {error && <InlineNotice tone="error">{error}</InlineNotice>}
            {opened && <ReviewViewSettingSection
              key={reviewViewScopeLoadKey(opened)}
              {...opened}
              refreshToken={refreshToken + openCount}
              {...(onUnauthorized ? { onUnauthorized } : {})}
            />}
          </div>
        </details>
      </div>
    </section>
  );
}

export function SystemReviewViewCard({
  settings,
  loadState,
  loadError,
  saving,
  feedback,
  onChange,
  onTimingChange,
  onRetry,
}: {
  settings: SystemReviewViewSettings | null;
  loadState: ReviewViewLoadState;
  loadError: string | null;
  saving: boolean;
  feedback: Feedback;
  onChange: (mode: ReviewViewSystemMode) => void;
  /** §20.2; absent in tests that only render the switch. */
  onTimingChange?: (timing: ReviewViewTiming) => void;
  onRetry?: () => void;
}) {
  const notice = systemReviewViewNoticeText(settings);
  return (
    <section className="settings-section" data-testid="review-view-system-setting">
      <div className="settings-label">
        <h3>审查视图</h3>
        <p>系统层是「系统 → 群组 → 项目」三级设置的最上层：决定没有单独设置的群组和项目是否生成审查视图，或者全站关闭。</p>
      </div>
      <div className="settings-card review-view-setting-card">
        <div className="pref-row">
          <div className="pref-label">
            <strong>系统默认</strong>
            <span>{REVIEW_VIEW_SYSTEM_HINT}</span>
          </div>
          <ReviewViewModeControl
            disabled={loadState !== "ready" || saving || (settings?.readOnly ?? true)}
            label="审查视图系统设置"
            onChange={onChange}
            options={SYSTEM_MODE_OPTIONS}
            value={settings?.mode ?? null}
          />
        </div>
        {settings ? (
          <div className="pref-row review-view-effective" data-testid="review-view-effective">
            <div className="pref-label">
              <strong>{reviewViewEffectiveText(settings.effective)}</strong>
              <span>
                {settings.readOnly
                  ? "只有凭证管理员（AGENT_AUTH_MANAGER_USERS）可以修改。"
                  : "群组和项目可以在「项目 → 管理项目与群组」中覆盖默认值。选择「关闭」后，群组和项目都不能开启。"}
              </span>
            </div>
          </div>
        ) : null}
        {settings?.timing && onTimingChange ? (
          <div className="pref-row" data-testid="review-view-timing">
            <div className="pref-label">
              <strong>默认生成时机</strong>
              <span>{systemReviewViewTimingDisabledText(settings) ?? `没有单独选择生成时机的群组和项目使用这里的值。${REVIEW_VIEW_TIMING_HINT}`}</span>
            </div>
            <ReviewViewModeControl
              disabled={loadState !== "ready" || saving || settings.readOnly || systemReviewViewTimingDisabledText(settings) !== null}
              label="默认生成时机"
              onChange={onTimingChange}
              options={SYSTEM_TIMING_OPTIONS}
              value={settings.timing}
            />
          </div>
        ) : null}
        {loadState === "error" ? <LoadErrorRow loadError={loadError} {...(onRetry ? { onRetry } : {})} /> : null}
        {notice ? (
          <div className="pref-row">
            <InlineNotice tone="warning">{notice}</InlineNotice>
          </div>
        ) : null}
        <FeedbackLine feedback={feedback} />
      </div>
    </section>
  );
}

export function LoadErrorRow({ loadError, onRetry }: { loadError: string | null; onRetry?: () => void }) {
  return (
    <div className="pref-row">
      <InlineNotice
        action={onRetry ? <button className="btn" onClick={onRetry} type="button">重试</button> : undefined}
        title="加载失败"
        tone="error"
      >
        {loadError ?? "无法读取审查视图设置"}
      </InlineNotice>
    </div>
  );
}

function UsageRow({ summary, failed, inline }: { summary: ReviewViewUsageSummary | null; failed: boolean; inline?: boolean }) {
  const lines = reviewViewUsageLines(summary);
  const usageText = failed ? "用量暂时读取失败" : summary === null ? "正在读取…" : REVIEW_VIEW_NO_DATA_TEXT;
  return (
    <div className="pref-row review-view-usage" data-testid="review-view-usage">
      <div className="pref-label">
        {!inline && <strong>近 30 天本项目用量</strong>}
        <span>{REVIEW_VIEW_REFERENCE_TEXT}</span>
      </div>
      {lines ? (
        <dl className="review-view-usage-list">
          {lines.map((line) => (
            <div key={line.label}>
              <dt>{line.label}</dt>
              <dd>{line.value}</dd>
            </div>
          ))}
        </dl>
      ) : (
        <span className="review-view-usage-empty">{usageText}</span>
      )}
    </div>
  );
}

export function FeedbackLine({ feedback }: { feedback: Feedback }) {
  return (
    <p
      aria-live={feedback?.tone === "err" ? undefined : "polite"}
      className={feedback
        ? (feedback.tone === "ok" ? "agent-auth-feedback ok" : "agent-auth-feedback err")
        : "agent-auth-feedback visually-hidden"}
      role={feedback?.tone === "err" ? "alert" : "status"}
    >
      {feedback?.text ?? ""}
    </p>
  );
}
