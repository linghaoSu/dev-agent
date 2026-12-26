import { useAgentNames } from "../../coding-agent-addons.ts";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";

import type { ProfileHarvestEffectiveAgent, ProfileHarvestSettingsPatch, ProfilePromotionPolicy, ProfileSettings, ProfileTaskAgentSource } from "@ci-agent/shared";
import { PROFILE_HARVEST_LIMITS, PROFILE_SETTINGS_LIMITS, preferenceSourceLabel } from "@ci-agent/shared";
import {
  ApiError,
  resumeProfileHarvest,
  runProfileHarvest,
  saveProfileHarvestSettings,
  saveProfileSettings,
  type AgentName,
} from "../../api.ts";
import { InlineNotice } from "../../components/ui/inline-notice.tsx";
import {
  clockTime,
  compactTokens,
  dateTime,
  harvestMonthUsage,
  harvestRunRow,
  harvestRunSentence,
  harvestStatus,
  manualRunBlockedUntil,
  nextMonthStart,
} from "./model.ts";
import { BackfillSection } from "./ProfileBackfill.tsx";
import type { ProfileContext } from "./ProjectProfileView.tsx";

/**
 * Project profile phase 2 (docs/design/project-profile-design.md §2.2.2,
 * §2.2.4, §2.2.6, §2.2.7, §2.2.9): the overview's harvest card and recent
 * runs, the 「立即收集」 flow with its over-cap confirmation, and the
 * 收集设置 page. Every write is Maintainer-only on the server and audited.
 */

export function LockIcon() {
  return (
    <svg aria-hidden="true" className="pp-icon" fill="none" height="12" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" viewBox="0 0 24 24" width="12">
      <rect height="11" rx="2" width="14" x="5" y="10" />
      <path d="M8 10V7a4 4 0 0 1 8 0v3" />
    </svg>
  );
}

const taskLink = (taskId: string) => `/tasks?task=${encodeURIComponent(taskId)}`;
const shortTask = (taskId: string) => `${taskId.slice(0, 4)}…`;

type Message = { tone: "success" | "error" | "info" | "warning"; text: ReactNode };

export function HarvestCard({ context }: { context: ProfileContext }) {
  const { harvest, harvestError, profile, projectId, now, putHarvest, reloadHarvest } = context;
  const maintainer = profile.role === "maintainer";
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<Message | null>(null);
  const [capConfirm, setCapConfirm] = useState<{ used: number; cap: number } | null>(null);

  if (!harvest) {
    return (
      <section className="pp-card">
        <div className="pp-card-head"><h2><span className="pp-num">②</span>定时收集</h2><span className="pp-phase p2">二期</span></div>
        {harvestError ? (
          <InlineNotice tone="error" action={<button className="text-button" onClick={() => void reloadHarvest()} type="button">重试</button>}>{harvestError}</InlineNotice>
        ) : <p className="pp-note">加载中…</p>}
      </section>
    );
  }

  const state = harvest.state;
  const status = harvestStatus(state);
  const usage = harvestMonthUsage(state, now);
  const blockedUntil = manualRunBlockedUntil(harvest, now);
  const last = harvest.runs.find((run) => run.taskId === state.lastTaskId) ?? harvest.runs[0];
  const outcomes = harvest.outcomeCounts;
  const showDetails = state.enabled || harvest.runs.length > 0;
  const cursor = state.cursorAt ? `${dateTime(state.cursorAt)}${state.cursorIid ? ` · !${state.cursorIid}` : ""}` : undefined;

  const run = async (confirmOverCap = false) => {
    setBusy(true);
    setMessage(null);
    try {
      const result = await runProfileHarvest(projectId, { confirmOverCap });
      if (result.kind === "over_cap") {
        setCapConfirm({ used: result.used, cap: result.cap });
        return;
      }
      setCapConfirm(null);
      if (result.kind === "rate_limited") {
        setMessage({ tone: "warning", text: `${result.message}${result.retryAt ? `，${clockTime(result.retryAt)} 后可再次收集` : ""}。` });
      } else if (result.kind === "running") {
        setMessage({
          tone: "info",
          text: <>已有收集任务在运行{result.taskId ? <>：<Link to={taskLink(result.taskId)}>任务 {shortTask(result.taskId)}</Link></> : null}，完成后再试。</>,
        });
      } else {
        setMessage({
          tone: "success",
          text: <>{result.created ? "已入队" : "今天的收集任务已存在"}：<Link to={taskLink(result.taskId)}>画像收集 {shortTask(result.taskId)}</Link>{confirmOverCap ? "（超额手动收集，已记审计）" : "（每项目每小时最多 1 次）"}</>,
        });
      }
      await reloadHarvest();
    } catch (caught) {
      setCapConfirm(null);
      setMessage({ tone: "error", text: caught instanceof ApiError ? caught.message : "立即收集失败" });
      void reloadHarvest();
    } finally {
      setBusy(false);
    }
  };

  const resume = async () => {
    setBusy(true);
    try {
      putHarvest(await resumeProfileHarvest(projectId));
      setMessage({ tone: "success", text: "已恢复收集，下一轮从游标处重跑。" });
    } catch (caught) {
      setMessage({ tone: "error", text: caught instanceof ApiError ? caught.message : "恢复收集失败" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="pp-card" data-testid="profile-harvest-card">
      <div className="pp-card-head"><h2><span className="pp-num">②</span>定时收集</h2><span className="pp-phase p2">二期</span></div>
      {status === "disabled" ? (
        <div className="pp-lead">定时收集未开启。{maintainer ? <Link className="pp-accent" to={`/profile/${projectId}/harvest`}>去开启</Link> : null}</div>
      ) : status === "paused_failures" ? (
        <div className="pp-pause">
          <span>
            <b>连续 {state.consecutiveFailures} 次收集失败，已暂停。</b>
            {state.lastError ? <> 最近一次：<code>{state.lastError}</code>。</> : null}
            {cursor ? ` 游标停在 ${cursor}，恢复后从这里重跑。` : " 恢复后从上次的游标重跑。"}
          </span>
          {maintainer ? <button className="text-button" disabled={busy} onClick={() => void resume()} type="button">恢复收集</button> : null}
        </div>
      ) : status === "monthly_cap" ? (
        <div className="pp-pause">
          <span><b>本月额度已用完（{compactTokens(usage.used)} / {compactTokens(usage.cap)}），自动收集暂停到 {nextMonthStart(now)}。</b> 手动收集仍可用，需要二次确认。</span>
        </div>
      ) : (
        <div className="pp-lead pp-ok-line"><CheckIcon /> 正常{cursor ? ` · 游标 ${cursor}` : " · 还没有处理过已结束的 MR"}</div>
      )}
      {!harvest.schedulerEnabled && state.enabled ? (
        <InlineNotice tone="info">本部署没有开启收集调度（PROFILE_HARVEST_SCHEDULER_ENABLED），不会自动运行；可以手动「立即收集」。</InlineNotice>
      ) : null}
      {!showDetails ? (
        <ul className="pp-features">
          <li>判定 bot 意见被认可还是否决，统计误报率（不花 token）</li>
          <li>从人工评论、被否决的意见、被改写的 AI 修复里提炼候选，进入审批队列</li>
          <li>默认每天 02:00–06:00 运行一次，每月最多 {compactTokens(state.monthlyTokenCap)} token</li>
        </ul>
      ) : (
        <dl className="pp-kv pp-kv-wide">
          <dt>上次运行</dt>
          <dd>
            {last ? <>{dateTime(state.lastRunAt ?? last.completedAt ?? last.createdAt)} · <Link className="pp-accent" to={taskLink(last.taskId)}>任务 {shortTask(last.taskId)}</Link> · {harvestRunSentence(last)}</>
              : state.lastRunAt ? dateTime(state.lastRunAt) : <span className="pp-faint">还没有运行过</span>}
          </dd>
          <dt>下次运行</dt>
          <dd>
            {status === "paused_failures" || status === "monthly_cap" ? <span className="pp-faint">已暂停</span>
              : !state.enabled ? <span className="pp-faint">未开启</span>
                : state.nextRunAt ? `${dateTime(state.nextRunAt)}（每天 02:00–06:00 错峰）` : "—"}
          </dd>
          <dt>本月用量</dt>
          <dd>
            <div className={usage.over ? "pp-meter over" : "pp-meter"}><i style={{ width: `${usage.percent}%` }} /></div>
            {compactTokens(usage.used)} / {compactTokens(usage.cap)} token（{usage.percent}%）
          </dd>
          <dt>finding 判定</dt>
          <dd>
            近 90 天 {outcomes.accepted + outcomes.rejected + outcomes.ignored} 条：认可 {outcomes.accepted} · 否决 {outcomes.rejected} · 忽略 {outcomes.ignored}{" "}
            <Link className="pp-accent" to={`/profile/${projectId}/stats`}>误报率 →</Link>
          </dd>
        </dl>
      )}
      {message ? <InlineNotice tone={message.tone}>{message.text}</InlineNotice> : null}
      <div className="pp-card-foot">
        {maintainer ? (
          <button
            className="text-button primary-button"
            disabled={busy || !state.enabled || blockedUntil !== undefined}
            onClick={() => void run()}
            title={blockedUntil ? `每个项目每小时只能手动收集一次，${clockTime(blockedUntil)} 后可再次收集` : undefined}
            type="button"
          >
            立即收集
          </button>
        ) : null}
        <Link className="text-button" to={`/profile/${projectId}/harvest`}>收集设置</Link>
        <Link className="text-button" to={`/profile/${projectId}/queue`}>审批队列</Link>
        {maintainer && blockedUntil ? <span className="pp-faint pp-foot-note">{clockTime(blockedUntil)} 后可再次收集</span> : null}
      </div>
      <BackfillSection context={context} />
      {capConfirm ? (
        <CapConfirmDialog
          busy={busy}
          cap={capConfirm.cap}
          onCancel={() => setCapConfirm(null)}
          onConfirm={() => void run(true)}
          runCap={state.runInputTokenCap}
          used={capConfirm.used}
        />
      ) : null}
    </section>
  );
}

function CheckIcon() {
  return (
    <svg aria-hidden="true" className="pp-icon" fill="none" height="12" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" viewBox="0 0 24 24" width="12">
      <path d="m5 12 5 5 9-10" />
    </svg>
  );
}

/** §2.2.9 月度额度: past the cap a manual run needs this second confirmation, and it is audited as over cap. */
function CapConfirmDialog({ used, cap, runCap, busy, onCancel, onConfirm }: {
  used: number;
  cap: number;
  runCap: number;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog || dialog.open) return;
    dialog.showModal();
    cancelRef.current?.focus();
    return () => dialog.close();
  }, []);
  return (
    <dialog aria-labelledby="pp-cap-title" className="pp-dialog" onCancel={(event) => { event.preventDefault(); onCancel(); }} ref={ref}>
      <h2 id="pp-cap-title">本月收集额度已用完</h2>
      <p>已用 {compactTokens(used)} / {compactTokens(cap)} token。这次手动收集还会消耗 token（单次输入最多约 {compactTokens(runCap)}），超出部分计入本月，并记入审计。</p>
      <div className="pp-dialog-actions">
        <button className="text-button" onClick={onCancel} ref={cancelRef} type="button">取消</button>
        <button className="text-button primary-button" disabled={busy} onClick={onConfirm} type="button">仍然收集</button>
      </div>
    </dialog>
  );
}

export function HarvestRunsSection({ context }: { context: ProfileContext }) {
  const { harvest } = context;
  if (!harvest) return null;
  return (
    <section className="settings-section pp-runs-section">
      <div className="settings-label">
        <h3>最近收集</h3>
        <p>没有新合入 / 关闭 MR 的日子不入队，这里也不出现记录。</p>
      </div>
      <div className="settings-card">
        <table className="pp-table pp-runs">
          <thead>
            <tr><th>时间</th><th>结果</th><th>新结束的 MR</th><th>finding 判定</th><th>候选</th><th>token</th><th>任务</th></tr>
          </thead>
          <tbody>
            {harvest.runs.length === 0 ? (
              <tr><td className="pp-empty" colSpan={7}>还没有收集记录。开启定时收集后，每天 02:00–06:00 运行一次。</td></tr>
            ) : harvest.runs.map((run) => {
              const row = harvestRunRow(run);
              return (
                <tr key={run.taskId}>
                  <td className="pp-when">{dateTime(run.createdAt).slice(5)}{run.manual ? <span className="pp-faint"> · 手动</span> : null}</td>
                  <td className={`pp-tone-${row.tone}`} title={run.errorMessage}>{row.label}</td>
                  <td>{row.mergeRequests}</td>
                  <td>{row.outcomes}</td>
                  <td>{row.candidates}</td>
                  <td>{row.tokens}</td>
                  <td><Link className="pp-accent" to={taskLink(run.taskId)}>{shortTask(run.taskId)}</Link></td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------
// 收集设置
// ---------------------------------------------------------------------------

interface HarvestDraft {
  enabled: boolean;
  monthlyTokenCap: number;
  runInputTokenCap: number;
  /** "" = follow the run preference. */
  agent: AgentName | "";
  model: string;
  promotionPolicy: ProfilePromotionPolicy;
  promotionThreshold: number;
  promotionDelayDays: number;
  negativeAutoDisable: boolean;
  negativeDisableThreshold: number;
  /** Percent, 50–100. */
  negativeDisableRatePercent: number;
}

const PROMOTION_CHOICES: Array<[ProfilePromotionPolicy, string]> = [
  ["manual", "人工筛选"],
  ["threshold", "按频次自动通过"],
  ["auto", "自动通过"],
];

function promotionHint(draft: HarvestDraft): string {
  if (draft.promotionPolicy === "manual") return "所有候选都要人工确认。";
  if (draft.promotionPolicy === "auto") return "收集到的候选直接生效。";
  return `独立信号（不同 MR 或不同人）累计 ≥ ${draft.promotionThreshold} 条后${draft.promotionDelayDays > 0 ? `进入 ${draft.promotionDelayDays} 天审批期，期内无人驳回即生效` : "立即生效"}。`;
}

function harvestAgentLayer(layer: { source: ProfileTaskAgentSource; ref?: string }): string {
  if (layer.source === "explicit") return "收集设置";
  const base = preferenceSourceLabel(layer.source);
  if (layer.source === "deployment") return base;
  return `${base}${layer.ref ? ` ${layer.ref}` : ""}运行偏好`;
}

/** 「当前生效：codex（来自 项目运行偏好）」 — the saved settings, not the draft. */
export function harvestAgentText(effective: ProfileHarvestEffectiveAgent): string {
  return `当前生效：${effective.agent}（来自 ${harvestAgentLayer(effective)}）`;
}

export function HarvestSettingsPage({ context }: { context: ProfileContext }) {
  const agents = useAgentNames();
  const { harvest, harvestError, profile, projectId, putHarvest, putSettings, reloadHarvest } = context;
  const editable = profile.role === "maintainer";
  const initial = (): HarvestDraft | null => harvest && {
    enabled: harvest.state.enabled,
    monthlyTokenCap: harvest.state.monthlyTokenCap,
    runInputTokenCap: harvest.state.runInputTokenCap,
    agent: (harvest.state.modelOverride?.agent as AgentName | undefined) ?? "",
    model: harvest.state.modelOverride?.model ?? "",
    promotionPolicy: profile.settings.promotionPolicy,
    promotionThreshold: profile.settings.promotionThreshold,
    promotionDelayDays: profile.settings.promotionDelayDays,
    negativeAutoDisable: profile.settings.negativeAutoDisable,
    negativeDisableThreshold: profile.settings.negativeDisableThreshold,
    negativeDisableRatePercent: Math.round(profile.settings.negativeDisableRate * 100),
  };
  const [draft, setDraft] = useState<HarvestDraft | null>(initial);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<Message | null>(null);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => setDraft(initial()), [harvest, profile.settings]);

  if (!harvest || !draft) {
    return harvestError ? (
      <InlineNotice tone="error" title="无法读取收集设置" action={<button className="text-button" onClick={() => void reloadHarvest()} type="button">重试</button>}>{harvestError}</InlineNotice>
    ) : <p className="pp-note">加载中…</p>;
  }

  const base = initial()!;
  const set = (patch: Partial<HarvestDraft>) => setDraft({ ...draft, ...patch });
  const harvestPatch: ProfileHarvestSettingsPatch = {};
  if (draft.enabled !== base.enabled) harvestPatch.enabled = draft.enabled;
  if (draft.monthlyTokenCap !== base.monthlyTokenCap) harvestPatch.monthlyTokenCap = draft.monthlyTokenCap;
  if (draft.runInputTokenCap !== base.runInputTokenCap) harvestPatch.runInputTokenCap = draft.runInputTokenCap;
  if (draft.agent !== base.agent || draft.model.trim() !== base.model) {
    harvestPatch.modelOverride = draft.agent || draft.model.trim()
      ? { ...(draft.agent ? { agent: draft.agent } : {}), ...(draft.model.trim() ? { model: draft.model.trim() } : {}) }
      : null;
  }
  const settingsPatch: Partial<ProfileSettings> = {};
  if (draft.promotionPolicy !== base.promotionPolicy) settingsPatch.promotionPolicy = draft.promotionPolicy;
  if (draft.promotionThreshold !== base.promotionThreshold) settingsPatch.promotionThreshold = draft.promotionThreshold;
  if (draft.promotionDelayDays !== base.promotionDelayDays) settingsPatch.promotionDelayDays = draft.promotionDelayDays;
  if (draft.negativeAutoDisable !== base.negativeAutoDisable) settingsPatch.negativeAutoDisable = draft.negativeAutoDisable;
  if (draft.negativeDisableThreshold !== base.negativeDisableThreshold) settingsPatch.negativeDisableThreshold = draft.negativeDisableThreshold;
  if (draft.negativeDisableRatePercent !== base.negativeDisableRatePercent) settingsPatch.negativeDisableRate = draft.negativeDisableRatePercent / 100;
  const dirty = Object.keys(harvestPatch).length > 0 || Object.keys(settingsPatch).length > 0;

  const inRange = (value: number, limits: { min: number; max: number }) => Number.isInteger(value) && value >= limits.min && value <= limits.max;
  const invalid = !inRange(draft.monthlyTokenCap, PROFILE_HARVEST_LIMITS.monthlyTokenCap) ? `每月 token 上限需在 ${PROFILE_HARVEST_LIMITS.monthlyTokenCap.min}–${PROFILE_HARVEST_LIMITS.monthlyTokenCap.max} 之间`
    : !inRange(draft.runInputTokenCap, PROFILE_HARVEST_LIMITS.runInputTokenCap) ? `单次输入上限需在 ${PROFILE_HARVEST_LIMITS.runInputTokenCap.min}–${PROFILE_HARVEST_LIMITS.runInputTokenCap.max} 之间`
      : !inRange(draft.promotionThreshold, PROFILE_SETTINGS_LIMITS.promotionThreshold) ? "阈值需在 2–20 之间"
        : !inRange(draft.promotionDelayDays, PROFILE_SETTINGS_LIMITS.promotionDelayDays) ? "审批期需在 0–30 天之间"
          : !inRange(draft.negativeDisableThreshold, PROFILE_SETTINGS_LIMITS.negativeDisableThreshold) ? "否决次数需在 2–50 之间"
            : !inRange(draft.negativeDisableRatePercent, { min: 50, max: 100 }) ? "否决率需在 50–100% 之间" : null;

  const save = async () => {
    setSaving(true);
    setMessage(null);
    try {
      if (Object.keys(settingsPatch).length > 0) putSettings(await saveProfileSettings(projectId, settingsPatch));
      if (Object.keys(harvestPatch).length > 0) putHarvest(await saveProfileHarvestSettings(projectId, harvestPatch));
      setMessage({ tone: "success", text: "已保存，写入审计 profile_setting_update。" });
    } catch (caught) {
      setMessage({ tone: "error", text: caught instanceof ApiError ? caught.message : "保存失败" });
    } finally {
      setSaving(false);
    }
  };

  const number = (value: number, onChange: (next: number) => void, limits: { min: number; max: number }, step = 1, label?: string) => (
    <input
      aria-label={label}
      className="pp-num-in"
      disabled={!editable}
      max={limits.max}
      min={limits.min}
      onChange={(event) => onChange(Number(event.currentTarget.value))}
      step={step}
      type="number"
      value={value}
    />
  );

  return (
    <div className="pp-harvest-settings">
      {!editable ? <div className="pp-ro-note"><LockIcon /> 画像设置涉及成本与规则生效，只有 Maintainer 能修改。</div> : null}
      <section className="settings-section">
        <div className="settings-label">
          <h3>定时收集</h3>
          <p>从已结束的 MR 里判定 finding 结果、提炼候选。候选不影响 prompt，除非下面的生效策略允许。</p>
        </div>
        <div className="settings-card">
          <label className="pref-row">
            <div className="pref-label">
              <strong>开启定时收集</strong>
              <span>每天 02:00–06:00 按项目错峰运行一次；没有新合入或关闭的 MR 时不入队。finding 结果判定是确定性的，不花 token。</span>
            </div>
            <input aria-label="开启定时收集" checked={draft.enabled} className="switch" disabled={!editable} onChange={(event) => set({ enabled: event.currentTarget.checked })} type="checkbox" />
          </label>
          <div className="pref-row">
            <div className="pref-label">
              <strong>每月 token 上限</strong>
              <span>用完后当月暂停自动收集，手动收集需二次确认。按 Token 看板同一口径统计。</span>
            </div>
            <div className="pp-inline">{number(draft.monthlyTokenCap, (value) => set({ monthlyTokenCap: value }), PROFILE_HARVEST_LIMITS.monthlyTokenCap, 100_000, "每月 token 上限")} token</div>
          </div>
          <div className="pref-row">
            <div className="pref-label">
              <strong>单次输入上限</strong>
              <span>超出时按 MR 结束时间截断，剩余部分留给下一轮。</span>
            </div>
            <div className="pp-inline">{number(draft.runInputTokenCap, (value) => set({ runInputTokenCap: value }), PROFILE_HARVEST_LIMITS.runInputTokenCap, 5000, "单次输入上限")} token</div>
          </div>
          <div className="pref-row">
            <div className="pref-label">
              <strong>收集用的模型</strong>
              <span>默认沿用运行偏好：项目 → 所属群组（由近到远）→ 系统，都没设时用部署默认。提炼对模型要求不高，可以换成更便宜的。覆盖只对原生登录的路由生效；Copilot 与自定义网关路由仍按凭证的模型映射。</span>
            </div>
            <div className="pp-inline">
              <select aria-label="收集用的 agent" disabled={!editable} onChange={(event) => set({ agent: event.currentTarget.value as AgentName | "" })} value={draft.agent}>
                <option value="">沿用运行偏好</option>
                {agents.map((agent) => <option key={agent} value={agent}>{agent}</option>)}
              </select>
              {draft.agent || draft.model ? (
                <input
                  aria-label="收集用的模型"
                  className="pp-model-in"
                  disabled={!editable}
                  onChange={(event) => set({ model: event.currentTarget.value })}
                  placeholder="模型，留空 = 该 agent 的默认"
                  value={draft.model}
                />
              ) : null}
              {harvest.effectiveAgent ? <span className="pp-effective-agent">{harvestAgentText(harvest.effectiveAgent)}</span> : null}
            </div>
          </div>
        </div>
      </section>
      <section className="settings-section">
        <div className="settings-label">
          <h3>候选生效策略</h3>
          <p>只作用于收集来的候选。Developer 手工提议的候选、以及所有 AVOID 候选，始终要 Maintainer 确认。</p>
        </div>
        <div className="settings-card">
          <div className="pref-row">
            <div className="pref-label">
              <strong>策略</strong>
              <span>{promotionHint(draft)}</span>
            </div>
            <div aria-label="候选生效策略" className="segmented" role="radiogroup">
              {PROMOTION_CHOICES.map(([policy, label]) => (
                <button
                  aria-checked={draft.promotionPolicy === policy}
                  className={draft.promotionPolicy === policy ? "selected" : undefined}
                  disabled={!editable}
                  key={policy}
                  onClick={() => set({ promotionPolicy: policy })}
                  role="radio"
                  type="button"
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          {draft.promotionPolicy === "threshold" ? (
            <div className="pref-row">
              <div className="pref-label">
                <strong>阈值与审批期</strong>
                <span>阈值 2–20；审批期 0–30 天，0 = 达到阈值立即生效。</span>
              </div>
              <div className="pp-inline">
                ≥ {number(draft.promotionThreshold, (value) => set({ promotionThreshold: value }), PROFILE_SETTINGS_LIMITS.promotionThreshold, 1, "独立信号阈值")} 条信号，审批期
                {number(draft.promotionDelayDays, (value) => set({ promotionDelayDays: value }), PROFILE_SETTINGS_LIMITS.promotionDelayDays, 1, "审批期天数")} 天
              </div>
            </div>
          ) : null}
        </div>
      </section>
      <section className="settings-section">
        <div className="settings-label">
          <h3>负信号自动停用</h3>
          <p>这是系统唯一会改变生效规则的地方：带「依据 P-n」的意见反复被否决时，停用 P-n 并在概览与审计里提示复核。</p>
        </div>
        <div className="settings-card">
          <label className="pref-row">
            <div className="pref-label">
              <strong>自动停用</strong>
              <span>近 90 天被否决 ≥ {draft.negativeDisableThreshold} 次且否决率 ≥ {draft.negativeDisableRatePercent}% 时停用。</span>
            </div>
            <input aria-label="负信号自动停用" checked={draft.negativeAutoDisable} className="switch" disabled={!editable} onChange={(event) => set({ negativeAutoDisable: event.currentTarget.checked })} type="checkbox" />
          </label>
          <div className="pref-row">
            <div className="pref-label">
              <strong>阈值</strong>
              <span>否决次数 2–50，否决率 50–100%。</span>
            </div>
            <div className="pp-inline">
              ≥ {number(draft.negativeDisableThreshold, (value) => set({ negativeDisableThreshold: value }), PROFILE_SETTINGS_LIMITS.negativeDisableThreshold, 1, "否决次数")} 次 且 ≥
              {number(draft.negativeDisableRatePercent, (value) => set({ negativeDisableRatePercent: value }), { min: 50, max: 100 }, 1, "否决率")} %
            </div>
          </div>
        </div>
      </section>
      {message ? <InlineNotice tone={message.tone}>{message.text}</InlineNotice> : null}
      {editable ? (
        <div className="pp-settings-foot">
          {invalid ? <span className="pp-warn">{invalid}</span> : null}
          <button className="text-button" disabled={!dirty || saving} onClick={() => setDraft(base)} type="button">撤销修改</button>
          <button className="text-button primary-button" disabled={!dirty || saving || invalid !== null} onClick={() => void save()} type="button">
            {saving ? "保存中…" : "保存"}
          </button>
        </div>
      ) : null}
    </div>
  );
}
