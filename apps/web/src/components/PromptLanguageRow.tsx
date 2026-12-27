import type { PromptLanguage, PromptLanguagePreview, PromptLanguageSettings } from "@ci-agent/shared";
import { useEffect, useState } from "react";

import { previewPromptLanguage, promptLanguageSettings, type PreferenceScope } from "../api.ts";
import { promptLanguageDetail, promptLanguageLabels, promptLanguageOrigin as origin } from "../lib/prompt-language.ts";
import { useTaskMessages } from "./task-i18n.ts";
import { GroupEditor } from "./GroupEditor.tsx";
import { useReviewViewSettings } from "./ReviewViewSettingSection.tsx";

function LanguagePreview({ scope, choice, dirty }: {
  scope: PreferenceScope;
  choice: PromptLanguage | null;
  dirty: boolean;
}) {
  const { locale } = useTaskMessages();
  const en = locale === "en";
  const labels = promptLanguageLabels[locale];
  const [preview, setPreview] = useState<PromptLanguagePreview | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    previewPromptLanguage(scope, choice, controller.signal)
      .then(value => { if (!controller.signal.aborted) setPreview(value); })
      .catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
    // Scope objects are recreated on render. A display-language change must keep this preview.
  }, [scope.kind, scope.kind === "system" ? "" : scope.ref, choice]);
  if (failed || (preview && !preview.layers)) return <small role="status">{en ? "Preview unavailable. Reopen this setting to retry." : "暂时无法预览输出语言，请重新展开此项重试。"}</small>;
  if (!preview) return <small role="status">{en ? "Checking language sources…" : "正在核对语言来源…"}</small>;
  return <div className="run-pref-note" aria-label={en ? "Output language by scope" : "输出语言生效范围"} role="group">
    {preview.layers.map(({ scope: layer, promptLanguage, effective }) =>
      <div key={layer.layer === "group" ? "group/" + layer.groupPath : layer.layer}><small>
        {origin(layer, locale)} · {promptLanguage ? labels[promptLanguage] : layer.layer === "system" ? (en ? "Default" : "默认") : (en ? "Inherit" : "继承")}
        {!promptLanguage && <> · {labels[effective.value]}{en ? " (from " : "（来自"}{origin(effective.source, locale)}{en ? ")" : "）"}</>}
        {effective.value === "none" && (en ? " · No language instruction added" : " · 不注入语言指令")}
      </small></div>)}
    {dirty && preview.impact && <small role="status">
      {en ? <>Connected projects whose output language will change · {preview.impact.changed}</>
        : <>保存后，{preview.impact.changed} 个已接入项目的输出语言将改变。</>}
      {preview.impact.unknown > 0 && (en ? <> · Missing project paths excluded · {preview.impact.unknown}</>
        : <>另有 {preview.impact.unknown} 个项目缺少路径，未计入。</>)}
    </small>}
  </div>;
}

export function PromptLanguageRow({ scope, locked, onUnauthorized }: {
  scope: PreferenceScope;
  locked: boolean;
  onUnauthorized?: (error: unknown) => void;
}) {
  const { locale } = useTaskMessages();
  const en = locale === "en";
  const labels = promptLanguageLabels[locale];
  const title = en ? "Output language" : "输出语言";
  const [draft, setDraft] = useState<PromptLanguage | "">("");
  const [saved, setSaved] = useState(false);
  const state = useReviewViewSettings<PromptLanguageSettings, PromptLanguage | "">(
    () => promptLanguageSettings(scope),
    value => promptLanguageSettings(scope, value || null),
    () => en ? "Output language saved" : "输出语言已保存",
    [], onUnauthorized, () => setSaved(true),
  );
  const { settings, saving, feedback } = state;
  if (!settings) return <div className="run-pref-note">
    {state.loadError
      ? <><span role="alert">{en ? "Could not load output language. Check your access and retry." : "无法读取输出语言，请核对权限后重试。"}</span> <button type="button" className="btn" onClick={state.retry}>{en ? "Retry" : "重试"}</button></>
      : en ? "Loading output language…" : "正在读取输出语言…"}
  </div>;

  const system = scope.kind === "system";
  const current = settings.promptLanguage ?? (system ? "none" : "");
  const { value } = settings.effective;
  const choice = draft === current ? settings.promptLanguage : draft || null;
  return <GroupEditor field="promptLanguage" busy={saving} dirty={current !== draft} saved={saved}
    onSelect={() => { setDraft(current); setSaved(false); }}
    rows={[{ label: title, value: labels[value], source: promptLanguageDetail(settings.effective, locale) }]}>
    {cancel => <div className="group-preference-field">
      <select aria-label={title} className="agent-select" data-testid="run-preference-language"
        value={draft} disabled={locked || saving} onChange={event => setDraft(event.currentTarget.value as PromptLanguage | "")}>
        {!system && <option value="">{en ? "Inherit" : "继承上级"}</option>}
        {Object.entries(labels).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
      </select>
      <LanguagePreview key={choice ?? "inherit"} scope={scope} choice={choice} dirty={current !== draft} />
      <small>{!system && (en ? "“No language preference” stops inheritance. " : "「无语言偏好」会停止继承。")}
        {en ? "Running tasks keep their original settings." : "已启动的任务保留原设置。"}</small>
      <div className="group-preference-actions">
        <button type="button" className="btn" disabled={saving} onClick={cancel}>{en ? "Cancel" : "取消"}</button>
        <button type="button" className="btn btn-primary" disabled={locked || saving || current === draft}
          onClick={() => state.choose(draft)}>{saving ? (en ? "Saving…" : "保存中…") : (en ? "Save" : "保存")}</button>
      </div>
      {feedback?.tone === "err" && <span role="alert" className="run-pref-note err">{en ? "Could not save output language. Check your access and retry." : "未能保存输出语言，请核对权限后重试。"}</span>}
    </div>}
  </GroupEditor>;
}
