import { useState } from "react";
import { reviewVisualSettings, type ReviewViewSettingsScope, type ReviewViewScopeMode, type VisualRules, type VisualSettings } from "../api.ts";
import { GroupEditor } from "./GroupEditor.tsx";
import { FeedbackLine, LoadErrorRow, ReviewViewModeControl, reviewViewSourceText, SCOPE_MODE_OPTIONS,
  UNKNOWN_EFFECTIVE, UNKNOWN_PARENT, useReviewViewSettings } from "./ReviewViewSettingSection.tsx";

const labels = { promptKeywords: "Prompt 关键词", mrKeywords: "MR 标题或描述关键词", mrLabels: "MR 标签", issueLabels: "Issue 标签" };
const fields = Object.keys(labels) as (keyof typeof labels)[];
const title = "浏览器视觉验证";
type Props = { scope: ReviewViewSettingsScope; onUnauthorized?: ((error: unknown) => void) | undefined };
type Draft = { all: boolean } & Record<keyof typeof labels, string>;
const words = (text: string) => [...new Set(text.split(/[,，\n]/).map(value => value.trim()).filter(Boolean))];
const draftOf = (rules: VisualRules): Draft => ({
  all: rules.all, promptKeywords: rules.promptKeywords.join(", "), mrKeywords: rules.mrKeywords.join(", "),
  mrLabels: rules.mrLabels.join(", "), issueLabels: rules.issueLabels.join(", "),
});

export function VisualVerificationSetting(props: Props) {
  return <VisualEditor key={JSON.stringify(props.scope)} {...props} />;
}

function VisualEditor({ scope, onUnauthorized }: Props) {
  const [draft, edit] = useState<Draft>();
  const system = scope.kind === "system";
  const state = useReviewViewSettings<VisualSettings, ReviewViewScopeMode>(
    () => reviewVisualSettings(scope),
    mode => reviewVisualSettings(scope, {
      mode: mode === "inherit" ? null : mode === "on",
      ...(mode === "on" && draft && { rules: { all: draft.all, promptKeywords: words(draft.promptKeywords),
        mrKeywords: words(draft.mrKeywords), mrLabels: words(draft.mrLabels), issueLabels: words(draft.issueLabels) } }),
    }),
    () => "已保存 · 下一次评审生效", [], onUnauthorized, () => edit(undefined),
  );
  const value = state.settings;
  if (!value) return state.loadState === "error" ? <LoadErrorRow loadError={state.loadError} onRetry={state.retry} />
    : <p role="status">正在读取浏览器视觉验证设置…</p>;
  const mode = value.mode === null ? "inherit" : value.mode ? "on" : "off";
  const inherited = mode === "inherit";
  const disabled = state.saving || Boolean(value.readOnly);
  const unknown = inherited && value.groupPathMissing;
  const source = unknown ? UNKNOWN_PARENT : reviewViewSourceText(value.effective, scope.kind === "project"
    ? { projectId: Number(scope.projectId) } : scope.kind === "group" ? { groupPath: scope.groupPath } : {});
  const rules = draft ?? draftOf(value.effectiveRules);
  const invalid = fields.some(field => {
    const list = words(rules[field]);
    return list.length > 32 || list.some(word => word.length > 128);
  });
  const empty = !rules.all && fields.every(field => !words(rules[field]).length);
  const content = <section className="settings-card review-view-setting-card visual-setting" data-testid="visual-setting">
    <div className="pref-row">
      <div className="pref-label"><strong>{system ? "系统默认" : "评审时使用浏览器"}</strong>
        <span>开启后，满足任一触发条件即可使用浏览器检查页面。修改从下一次评审生效。</span>
      </div>
      <ReviewViewModeControl label={title} disabled={disabled} value={mode}
        options={SCOPE_MODE_OPTIONS.filter(option => !system || option.value !== "inherit")}
        onChange={next => {
          if (next === mode || (draft && !window.confirm("放弃未保存的触发规则？"))) return;
          state.choose(next);
        }} />
    </div>
    {unknown && <p className="pref-row">{UNKNOWN_PARENT}，无法确定当前规则。</p>}
    {!unknown && value.effective.enabled && <>
      <div className="pref-row"><div className="pref-label"><strong>触发规则 · {source}</strong>
        <span>{inherited ? "选择「开启」可在本层覆盖规则。" : "每组最多 32 项，每项最多 128 字符。用逗号或换行分隔。"}</span>
        <span>关键词按子串、标签按完整名称匹配，均不区分大小写。</span></div>
        <label><input type="checkbox" checked={rules.all} disabled={disabled || inherited}
          onChange={event => edit({ ...rules, all: event.target.checked })} /> 所有 MR</label>
      </div>
      {rules.all && <p className="pref-row">所有 MR 均触发，其他 MR 条件不再限制。Issue 仍按适用规则判断。</p>}
      <div className="visual-rule-fields">{fields.map(field => <label className="pref-row" key={field}>
        <span className="pref-label">{labels[field]}</span>
        <textarea rows={2} placeholder="未配置"
          value={rules[field]} readOnly={inherited || Boolean(value.readOnly)}
          disabled={state.saving || (rules.all && (field === "mrKeywords" || field === "mrLabels"))}
          onChange={event => edit({ ...rules, [field]: event.target.value })} />
      </label>)}</div>
      {empty && <p className="pref-row" role="status">未配置规则，不会触发视觉验证。</p>}
      {invalid && <p className="pref-row" role="alert">每组最多 32 项，每项最多 128 字符。</p>}
      {!inherited && !value.readOnly && <div className="group-preference-actions visual-actions">
        <button className="text-button primary-button" type="button" disabled={!draft || disabled || invalid} onClick={() => state.choose("on")}>保存规则</button>
        <button className="text-button" type="button" disabled={!draft || disabled} onClick={() => edit(undefined)}>取消</button>
      </div>}
    </>}
    <FeedbackLine feedback={draft && state.feedback?.tone === "ok" ? null : state.feedback} />
  </section>;
  return system ? <section className="settings-section"><div className="settings-label"><h3>{title}</h3>
    <p>默认关闭。群组和项目可以覆盖系统设置。</p></div>{content}</section>
    : <GroupEditor field="visual-verification" dirty={Boolean(draft)} busy={state.saving} onSelect={() => edit(undefined)}
        rows={[{ label: title, value: unknown ? UNKNOWN_EFFECTIVE : value.effective.enabled ? "开启" : "关闭", source }]}>
        <section className="settings-section">{content}</section>
      </GroupEditor>;
}
