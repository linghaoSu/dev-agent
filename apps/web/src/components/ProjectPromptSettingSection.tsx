import { useEffect, useId, useRef, useState } from "react";

import { fetchProjectPrompt, saveProjectPrompt, type ProjectPromptSettings } from "../api.ts";
import { GroupEditor } from "./GroupEditor.tsx";
import { useTaskMessages } from "./task-i18n.ts";

export function ProjectPromptSettingSection({ projectId }: { projectId: string }) {
  const { locale } = useTaskMessages();
  const inputId = useId();
  const [settings, setSettings] = useState<ProjectPromptSettings>();
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const input = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    let active = true;
    fetchProjectPrompt(projectId).then(
      (value) => { if (active) setSettings(value); },
      () => { if (active) setError("无法读取项目全局提示词。"); },
    );
    return () => { active = false; };
  }, [projectId, retry]);

  async function save() {
    if (!settings?.canEdit || saving || draft === settings.prompt) return;
    setSaving(true);
    setError("");
    try {
      const value = await saveProjectPrompt(projectId, draft);
      setSettings(value);
      setNotice(value.prompt ? "已保存全局 Prompt。" : "已清空全局 Prompt。");
    } catch {
      setError("保存失败，请重试。");
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="settings-section group-settings project-prompt-setting" aria-labelledby={inputId + "-title"}>
      <div className="settings-label">
        <h3 id={inputId + "-title"}>全局 Prompt</h3>
        {settings && !settings.canEdit && <p>需要项目 Maintainer 权限才能编辑。</p>}
      </div>
      <div className="group-setting-list">
        {settings ? (
          <GroupEditor field="project-prompt" busy={saving} saved={Boolean(notice)}
            dirty={settings.canEdit && draft !== settings.prompt}
            onSelect={() => { setDraft(settings.prompt); setNotice(""); setError(""); }}
            rows={[{ label: "项目指令", value: settings.prompt || "未配置", source: "跨任务类型" }]}>
            {cancel => <div className="project-setting-body">
              <p id={inputId + "-scope"}>{locale === "en"
                ? "Applies to reviews, plans, implementations, fixes and private Review View questions. Public MR /ask omits these instructions. Keep secrets out."
                : "适用于本项目的评审、规划、实施、修复和审查视图私有问答。MR 公开 /ask 不使用项目指令。请勿填写密钥。"}</p>
              {settings.canEdit ? (
                <form className="project-prompt-editor" onSubmit={event => { event.preventDefault(); void save(); }}>
                  <label htmlFor={inputId}>全局 Prompt</label>
                  <textarea aria-describedby={inputId + "-scope"} className="agent-auth-input" id={inputId}
                    maxLength={12_000} placeholder="输入本项目共用的指令" readOnly={saving} ref={input} rows={6}
                    value={draft} onChange={event => setDraft(event.currentTarget.value)} />
                  <div className="project-prompt-counter"><span>清空后保存即可移除项目指令。</span><span>{draft.length} / 12,000</span></div>
                  <div className="project-prompt-actions">
                    <button className="btn" disabled={saving || !draft} onClick={() => {
                      setDraft("");
                      input.current?.focus();
                    }} type="button">清空内容</button>
                    <div>
                      <button className="btn" disabled={saving} onClick={cancel} type="button">取消</button>
                      <button className="btn btn-primary" disabled={saving || draft === settings.prompt} type="submit">
                        {saving ? "保存中…" : "保存"}
                      </button>
                    </div>
                  </div>
                  {error && <p className="run-pref-note err" role="alert">{error}</p>}
                </form>
              ) : settings.prompt ? <pre className="project-prompt-value">{settings.prompt}</pre> : <p>未配置</p>}
            </div>}
          </GroupEditor>
        ) : !error ? <p role="status">正在读取…</p> : null}
        {notice && <p className="run-pref-note" role="status">{notice}</p>}
        {!settings && error && <p className="run-pref-note err" role="alert">{error}
          <button type="button" className="btn" onClick={() => {
            setError("");
            setRetry(value => value + 1);
          }}>重试</button>
        </p>}
      </div>
    </section>
  );
}
