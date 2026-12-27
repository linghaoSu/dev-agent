import type { PromptLanguage, PromptLanguagePreview, PromptLanguageSettings } from "@ci-agent/shared";
import { useEffect, useState } from "react";

import { previewPromptLanguage, promptLanguageSettings, type PreferenceScope } from "../api.ts";
import { promptLanguageDetail, promptLanguageLabels as labels, promptLanguageOrigin as origin } from "../lib/prompt-language.ts";
import { GroupEditor } from "./GroupEditor.tsx";
import { useReviewViewSettings } from "./ReviewViewSettingSection.tsx";

function LanguagePreview({ scope, choice, dirty }: {
  scope: PreferenceScope;
  choice: PromptLanguage | null;
  dirty: boolean;
}) {
  const [preview, setPreview] = useState<PromptLanguagePreview | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    previewPromptLanguage(scope, choice, controller.signal)
      .then(value => { if (!controller.signal.aborted) setPreview(value); })
      .catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [scope, choice]);
  if (failed || (preview && !preview.layers)) return <small role="status">暂时无法预览输出语言，请重新展开此项重试。</small>;
  if (!preview) return <small role="status">正在核对语言来源…</small>;
  return <div className="run-pref-note" aria-label="输出语言生效范围" role="group">
    {preview.layers.map(({ scope: layer, promptLanguage, effective }) =>
      <div key={origin(layer)}><small>
        {origin(layer)} · {promptLanguage ? labels[promptLanguage] : layer.layer === "system" ? "默认" : "继承"}
        {!promptLanguage && <> · {labels[effective.value]}（来自{origin(effective.source)}）</>}
        {effective.value === "none" && " · 不注入语言指令"}
      </small></div>)}
    {dirty && preview.impact && <small role="status">
      保存后，{preview.impact.changed} 个已接入项目的输出语言将改变。
      {preview.impact.unknown > 0 && <>另有 {preview.impact.unknown} 个项目缺少路径，未计入。</>}
    </small>}
  </div>;
}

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
      ? <><span role="alert">无法读取输出语言，请核对权限后重试。</span> <button type="button" className="btn" onClick={state.retry}>重试</button></>
      : "正在读取输出语言…"}
  </div>;

  const system = scope.kind === "system";
  const current = settings.promptLanguage ?? (system ? "none" : "");
  const { value } = settings.effective;
  const choice = draft === current ? settings.promptLanguage : draft || null;
  return <GroupEditor field="promptLanguage" busy={saving} dirty={current !== draft} saved={saved}
    onSelect={() => { setDraft(current); setSaved(false); }}
    rows={[{ label: "输出语言", value: labels[value], source: promptLanguageDetail(settings.effective) }]}>
    {cancel => <div className="group-preference-field">
      <select aria-label="输出语言" className="agent-select" data-testid="run-preference-language"
        value={draft} disabled={locked || saving} onChange={event => setDraft(event.currentTarget.value as PromptLanguage | "")}>
        {!system && <option value="">继承上级</option>}
        {Object.entries(labels).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
      </select>
      <LanguagePreview key={choice ?? "inherit"} scope={scope} choice={choice} dirty={current !== draft} />
      <small>{!system && "「无语言偏好」会停止继承。"}已启动的任务保留原设置。</small>
      <div className="group-preference-actions">
        <button type="button" className="btn" disabled={saving} onClick={cancel}>取消</button>
        <button type="button" className="btn btn-primary" disabled={locked || saving || current === draft}
          onClick={() => state.choose(draft)}>{saving ? "保存中…" : "保存"}</button>
      </div>
      {feedback?.tone === "err" && <span role="alert" className="run-pref-note err">未能保存输出语言，请核对权限后重试。</span>}
    </div>}
  </GroupEditor>;
}
