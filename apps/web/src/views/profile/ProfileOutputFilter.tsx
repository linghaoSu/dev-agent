import { useEffect, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";

import type { ProfileEmbeddingOptions, ProfileOutputFilterView } from "@ci-agent/shared";
import { DEFAULT_PROFILE_EMBEDDING_MODEL, PROFILE_SETTINGS_LIMITS } from "@ci-agent/shared";
import { ApiError, fetchProfileEmbeddingOptions, saveProfileSettings, type ProfileSettingsSave } from "../../api.ts";
import { InlineNotice } from "../../components/ui/inline-notice.tsx";
import {
  credentialOptionLabel,
  dateTime,
  METHOD_LABEL,
  outputFilterState,
  overrideRateTooHigh,
  percentText,
  READINESS_TEXT,
  sampleSourceText,
  weightText,
} from "./model.ts";
import { LockIcon } from "./ProfileHarvest.tsx";
import type { ProfileContext } from "./ProjectProfileView.tsx";

/**
 * Project profile phase 2, output-side filter (docs/design/project-profile-design.md
 * §2.2.8, §2.2.10): the overview card and the 「输出侧过滤」 tab — switch,
 * embedding credential and model, threshold, the 30-day figures and the
 * samples. Writes are Maintainer-only on the server; turning the filter on is
 * refused (409) without pgvector or a usable embedding credential.
 */

const taskLink = (taskId: string) => `/tasks?task=${encodeURIComponent(taskId)}`;

function PgvectorNotice({ view }: { view: ProfileOutputFilterView }) {
  if (view.readiness === "ready") return null;
  if (view.readiness === "extension_missing") {
    return (
      <InlineNotice tone="warning" title="数据库未安装 pgvector 扩展。">
        输出侧过滤需要 PostgreSQL 的 vector 扩展，部署方式见运维文档「升级到带 pgvector 的 Postgres 镜像」。换镜像后重启 server 即自动建表；其余画像功能不受影响。
      </InlineNotice>
    );
  }
  return (
    <InlineNotice tone="warning" title={`${READINESS_TEXT[view.readiness]}。`}>
      {view.readinessDetail ?? "输出侧过滤暂不可用，其余画像功能不受影响。"}
    </InlineNotice>
  );
}

export function OutputFilterCard({ context }: { context: ProfileContext }) {
  const { outputFilter: view, outputFilterError, projectId, reloadOutputFilter } = context;
  const head = <div className="pp-card-head"><h2>输出侧过滤</h2><span className="pp-phase p2">二期</span></div>;
  if (!view) {
    return (
      <section className="pp-card">
        {head}
        {outputFilterError ? (
          <InlineNotice tone="error" action={<button className="text-button" onClick={() => void reloadOutputFilter()} type="button">重试</button>}>{outputFilterError}</InlineNotice>
        ) : <p className="pp-note">加载中…</p>}
      </section>
    );
  }
  const state = outputFilterState(view);
  return (
    <section className="pp-card">
      {head}
      <p className="pp-lead">发布评论前，与本项目已否决的意见相似（≥ {view.threshold.toFixed(2)}）的 finding 不发到 GitLab，改放进审查视图的「已按项目画像过滤」区。</p>
      {state === "unavailable" ? <p className="pp-note pp-warn">{READINESS_TEXT[view.readiness]}，过滤开关不可用。</p> : null}
      <div className="pp-stats">
        <div className={state === "on" ? "pp-stat" : "pp-stat mut"}><b>{state === "on" ? "开" : state === "off" ? "关" : "不可用"}</b><span>状态</span></div>
        <div className="pp-stat"><b>{view.filtered30d}</b><span>近 30 天过滤</span></div>
        <div className={overrideRateTooHigh(view) ? "pp-stat warn" : view.restored30d > 0 ? "pp-stat warn" : "pp-stat"}>
          <b>{view.restored30d}</b><span>被恢复（误杀 {percentText(view.overrideRate)}）</span>
        </div>
        <div className="pp-stat"><b>{view.sampleCount}</b><span>否决样本</span></div>
      </div>
      {overrideRateTooHigh(view) ? <p className="pp-note pp-warn">误杀率超过 20%，建议把阈值调高。</p> : null}
      {view.lastFailure ? <p className="pp-note pp-danger">最近一次失败（已照常发布）：{view.lastFailure.message}</p> : null}
      <div className="pp-card-foot">
        <Link className="text-button" to={`/profile/${projectId}/filter`}>过滤设置</Link>
        <span className="pp-faint pp-foot-note">被过滤的意见在各 MR 审查视图的「已按项目画像过滤」区查看</span>
      </div>
    </section>
  );
}

interface FilterDraft {
  enabled: boolean;
  /** "" = follow the review's credential. */
  credentialId: string;
  /** "" = the default model. */
  model: string;
  threshold: number;
}

export function OutputFilterPage({ context }: { context: ProfileContext }) {
  const { outputFilter: view, outputFilterError, profile, projectId, putSettings, reloadOutputFilter } = context;
  const editable = profile.role === "maintainer";
  const initial = (): FilterDraft => ({
    enabled: profile.settings.outputFilterEnabled,
    credentialId: profile.settings.embeddingCredentialId ?? "",
    model: profile.settings.embeddingModel ?? "",
    threshold: profile.settings.outputFilterThreshold,
  });
  const [draft, setDraft] = useState<FilterDraft>(initial);
  const [options, setOptions] = useState<ProfileEmbeddingOptions | null>(null);
  const [optionsError, setOptionsError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ tone: "success" | "error" | "warning"; text: ReactNode } | null>(null);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => setDraft(initial()), [profile.settings]);

  useEffect(() => {
    if (!editable) return;
    let stale = false;
    fetchProfileEmbeddingOptions(projectId, draft.credentialId || undefined).then(
      (next) => { if (!stale) { setOptions(next); setOptionsError(null); } },
      (caught: unknown) => { if (!stale) setOptionsError(caught instanceof ApiError ? caught.message : "无法读取可选的凭证"); },
    );
    return () => { stale = true; };
  }, [editable, projectId, draft.credentialId]);

  if (!view) {
    return outputFilterError ? (
      <InlineNotice tone="error" title="无法读取输出侧过滤" action={<button className="text-button" onClick={() => void reloadOutputFilter()} type="button">重试</button>}>{outputFilterError}</InlineNotice>
    ) : <p className="pp-note">加载中…</p>;
  }

  const base = initial();
  const ready = view.readiness === "ready";
  const patch: ProfileSettingsSave = {};
  if (draft.enabled !== base.enabled) patch.outputFilterEnabled = draft.enabled;
  if (draft.credentialId !== base.credentialId) patch.embeddingCredentialId = draft.credentialId || null;
  if (draft.model !== base.model) patch.embeddingModel = draft.model || null;
  if (Math.abs(draft.threshold - base.threshold) > 1e-9) patch.outputFilterThreshold = draft.threshold;
  const dirty = Object.keys(patch).length > 0;
  const set = (next: Partial<FilterDraft>) => setDraft({ ...draft, ...next });
  const limits = PROFILE_SETTINGS_LIMITS.outputFilterThreshold;
  const defaultCredential = options?.credentials.find((option) => option.id === options.defaultCredentialId);
  const reviewFallback = view.effectiveCredential && !view.embeddingCredentialId ? view.effectiveCredential : undefined;
  const modelChoices = [...new Set([...(options?.models.map((model) => model.id) ?? []), DEFAULT_PROFILE_EMBEDDING_MODEL, ...(draft.model ? [draft.model] : [])])];

  const save = async () => {
    setSaving(true);
    setMessage(null);
    try {
      putSettings(await saveProfileSettings(projectId, patch));
      await reloadOutputFilter();
      setMessage({ tone: "success", text: "已保存，写入审计 profile_setting_update。" });
    } catch (caught) {
      setMessage({ tone: "error", text: caught instanceof ApiError ? caught.message : "保存失败" });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="pp-harvest-settings pp-filter-page">
      <PgvectorNotice view={view} />
      {!editable ? <div className="pp-ro-note"><LockIcon /> 输出侧过滤会改变哪些意见发到 GitLab，只有 Maintainer 能修改。</div> : null}
      <section className="settings-section">
        <div className="settings-label">
          <h3>输出侧过滤</h3>
          <p>reporter 发布评论之前，把每条 finding 与本项目被否决的意见、生效的 AVOID 规则做 embedding 相似度比较；相似且路径范围相交的不发布。引用 MUST 规则的、high / critical 的、涉及安全问题的意见不参与过滤。</p>
        </div>
        <div className="settings-card">
          <label className="pref-row">
            <div className="pref-label">
              <strong>开启过滤</strong>
              <span>默认关。需要先选一个能做 embedding 的凭证。embedding 调用失败时照常发布，不会因为过滤发不出评审。</span>
            </div>
            <input
              aria-label="开启输出侧过滤"
              checked={draft.enabled}
              className="switch"
              disabled={!editable || (!ready && !draft.enabled)}
              onChange={(event) => set({ enabled: event.currentTarget.checked })}
              type="checkbox"
            />
          </label>
          <div className="pref-row">
            <div className="pref-label">
              <strong>embedding 凭证</strong>
              <span>只列出你能绑定、且支持 embedding 的凭证（Copilot、OpenAI 兼容网关）。用量计入 Token 看板，用途显示为「画像 embedding」（phase profile_embedding）。</span>
            </div>
            <div className="pp-inline">
              {editable ? (
                <select aria-label="embedding 凭证" disabled={saving} onChange={(event) => set({ credentialId: event.currentTarget.value })} value={draft.credentialId}>
                  <option value="">
                    {defaultCredential ? `沿用评审凭证：${credentialOptionLabel(defaultCredential)}` : reviewFallback ? `沿用评审凭证：${reviewFallback.label}` : "沿用评审凭证（当前不可用）"}
                  </option>
                  {(options?.credentials ?? []).map((option) => (
                    <option disabled={Boolean(option.disabledReason)} key={option.id} value={option.id}>{credentialOptionLabel(option)}</option>
                  ))}
                </select>
              ) : (
                <span className="pp-ro-value">
                  {view.effectiveCredential ? `${view.effectiveCredential.label} · ${METHOD_LABEL[view.effectiveCredential.method] ?? view.effectiveCredential.method}${view.embeddingCredentialId ? "" : "（沿用评审凭证）"}` : "没有可用的凭证"}
                </span>
              )}
            </div>
          </div>
          <div className="pref-row">
            <div className="pref-label">
              <strong>模型</strong>
              <span>来自该凭证的模型目录。换模型后旧向量保留，新向量在下一轮收集时补算，补算完成前按旧模型检索。{optionsError ? <em className="pp-warn"> {optionsError}</em> : options?.modelsError ? <em className="pp-warn"> 模型目录读取失败：{options.modelsError}</em> : null}</span>
            </div>
            <div className="pp-inline">
              {editable ? (
                <select aria-label="embedding 模型" disabled={saving} onChange={(event) => set({ model: event.currentTarget.value === DEFAULT_PROFILE_EMBEDDING_MODEL && !base.model ? "" : event.currentTarget.value })} value={draft.model || DEFAULT_PROFILE_EMBEDDING_MODEL}>
                  {modelChoices.map((model) => <option key={model} value={model}>{model}</option>)}
                </select>
              ) : <code className="pp-ro-value">{view.effectiveModel}</code>}
            </div>
          </div>
          <div className="pref-row">
            <div className="pref-label">
              <strong>相似度阈值</strong>
              <span>
                {limits.min}–{limits.max}，越高越保守。近 30 天误杀率（被「这条不该被过滤」恢复的比例）{percentText(view.overrideRate)}；超过 20% 时建议调高。
                {overrideRateTooHigh(view) ? <em className="pp-warn"> 当前误杀率偏高，建议调高阈值。</em> : null}
              </span>
            </div>
            <div className="pp-inline pp-range">
              <input
                aria-label="相似度阈值"
                disabled={!editable || saving}
                max={limits.max}
                min={limits.min}
                onChange={(event) => set({ threshold: Number(event.currentTarget.value) })}
                step={0.01}
                type="range"
                value={draft.threshold}
              />
              <b>{draft.threshold.toFixed(2)}</b>
            </div>
          </div>
        </div>
      </section>
      <section className="settings-section">
        <div className="settings-label">
          <h3>近 30 天</h3>
          <p>
            过滤 <b>{view.filtered30d}</b> 条 · 被恢复 <b>{view.restored30d}</b> 条（误杀 {percentText(view.overrideRate)}）· 样本 <b>{view.sampleCount}</b> 条（模型 <code>{view.effectiveModel}</code>）
          </p>
        </div>
        {view.lastFailure ? (
          <InlineNotice tone="warning" title="最近一次过滤失败，已照常全部发布">
            {dateTime(view.lastFailure.at)} · <Link to={taskLink(view.lastFailure.taskId)}>任务 {view.lastFailure.taskId.slice(0, 8)}…</Link> · {view.lastFailure.message}
          </InlineNotice>
        ) : null}
      </section>
      <section className="settings-section pp-samples">
        <div className="settings-label">
          <h3>样本</h3>
          <p>只有被否决的 finding 和生效的 AVOID 规则会成为样本，由定时收集补算；被恢复过的样本权重减半，低于 0.25 不再参与检索。</p>
        </div>
        <div className="settings-card pp-table-card">
          <table className="pp-table">
            <thead><tr><th>样本</th><th>来源</th><th>权重</th><th>近 30 天命中</th></tr></thead>
            <tbody>
              {view.samples.length === 0 ? (
                <tr><td className="pp-empty" colSpan={4}>{ready ? "还没有样本。开启过滤后，下一轮定时收集会为被否决的意见和 AVOID 规则补算向量。" : "向量表未就绪，无法读取样本。"}</td></tr>
              ) : view.samples.map((sample) => (
                <tr key={sample.id}>
                  <td className="pp-sample-text">{sample.kind === "avoid_rule" && sample.label ? <span className="pp-rid">{sample.label} </span> : null}{sample.kind === "avoid_rule" ? sample.text.split("\n")[0] : `「${sample.text}」`}</td>
                  <td>{sample.url ? (sample.url.startsWith("/") ? <Link className="pp-accent" to={sample.url}>{sampleSourceText(sample)}</Link> : <a className="pp-accent" href={sample.url} rel="noreferrer" target="_blank">{sampleSourceText(sample)}</a>) : sampleSourceText(sample)}</td>
                  <td className={sample.weight < 1 ? "pp-warn" : undefined}>{weightText(sample.weight)}</td>
                  <td>{sample.hits30d}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
      {message ? <InlineNotice tone={message.tone}>{message.text}</InlineNotice> : null}
      {editable ? (
        <div className="pp-settings-foot">
          <button className="text-button" disabled={!dirty || saving} onClick={() => setDraft(base)} type="button">撤销修改</button>
          <button className="text-button primary-button" disabled={!dirty || saving} onClick={() => void save()} type="button">
            {saving ? "保存中…" : "保存"}
          </button>
        </div>
      ) : null}
    </div>
  );
}
