import type { PromptLanguage, PromptLanguageSettings } from "@ci-agent/shared";
import { useState } from "react";

import { promptLanguageSettings, type PreferenceScope } from "../api.ts";
import { GroupEditor } from "./GroupEditor.tsx";
import { useReviewViewSettings } from "./ReviewViewSettingSection.tsx";

const labels: Record<PromptLanguage, string> = { "zh-CN": "简体中文", en: "English", none: "无语言偏好" };

export function PromptLanguageRow({ scope, locked, onUnauthorized }: {
  scope: PreferenceScope;
  locked: boolean;
  onUnauthorized?: (error: unknown) => void;
}) {
  const [draft, setDraft] = useState<PromptLanguage | "">("");
  const [saved, setSaved] = useState(false);
  const state = useReviewViewSettings<PromptLanguageSettings, PromptLanguage | "">(
    () => promptLanguageSettings(scope),
    value => promptLanguageSettings(scope, value || null),
    () => "输出语言已保存",
    [], onUnauthorized, () => setSaved(true),
  );
  const { settings, saving, feedback } = state;
  if (!settings) return <div className="run-pref-note">
    {state.loadError
      ? <><span role="alert">{state.loadError}</span> <button type="button" className="btn" onClick={state.retry}>重试</button></>
      : "正在读取输出语言…"}
  </div>;

  const system = scope.kind === "system";
  const current = settings.promptLanguage ?? (system ? "none" : "");
  const { source, value } = settings.effective;
  const origin = source.layer === "group" ? "群组 " + source.groupPath :
    source.layer === "project" ? "本项目" : source.layer === "system" ? "系统设置" : "系统默认";
  return <GroupEditor field="promptLanguage" busy={saving} dirty={current !== draft} saved={saved}
    onSelect={() => { setDraft(current); setSaved(false); }}
    rows={[{ label: "输出语言", value: labels[value], source: "来源为" + origin }]}>
    {cancel => <div className="group-preference-field">
      <select aria-label="输出语言" className="agent-select" data-testid="run-preference-language"
        value={draft} disabled={locked || saving} onChange={event => setDraft(event.currentTarget.value as PromptLanguage | "")}>
        {!system && <option value="">继承上级</option>}
        {Object.entries(labels).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
      </select>
      <small>{system ? "无语言偏好时，任务提示词不指定回答语言。" : "选择「无语言偏好」会停止继承，任务提示词不再指定回答语言。"}</small>
      <div className="group-preference-actions">
        <button type="button" className="btn" disabled={saving} onClick={cancel}>取消</button>
        <button type="button" className="btn btn-primary" disabled={locked || saving || current === draft}
          onClick={() => state.choose(draft)}>{saving ? "保存中…" : "保存"}</button>
      </div>
      {feedback?.tone === "err" && <span role="alert" className="run-pref-note err">{feedback.text}</span>}
    </div>}
  </GroupEditor>;
}
