import { useEffect, useId, useRef, useState } from "react";

import { fetchProjectPrompt, saveProjectPrompt, type ProjectPromptSettings } from "../api.ts";

export function ProjectPromptSettingSection({ projectId }: { projectId: string }) {
  const inputId = useId();
  const [settings, setSettings] = useState<ProjectPromptSettings>();
  const [draft, setDraft] = useState("");
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const input = useRef<HTMLTextAreaElement>(null);
  const editButton = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef(false);

  useEffect(() => {
    let active = true;
    fetchProjectPrompt(projectId).then(
      (value) => { if (active) setSettings(value); },
      () => { if (active) setError("无法读取项目全局提示词。"); },
    );
    return () => { active = false; };
  }, [projectId]);

  useEffect(() => {
    if (editing) input.current?.focus();
    else if (returnFocus.current) {
      returnFocus.current = false;
      editButton.current?.focus();
    }
  }, [editing]);

  function finishEditing() {
    returnFocus.current = true;
    setEditing(false);
  }

  async function save() {
    if (!settings?.canEdit || !editing || saving || draft === settings.prompt) return;
    setSaving(true);
    setError("");
    try {
      const value = await saveProjectPrompt(projectId, draft);
      setSettings(value);
      setNotice(value.prompt ? "已保存全局 Prompt。" : "已清空全局 Prompt。");
      finishEditing();
    } catch {
      setError("保存失败，请重试。");
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="settings-section" aria-labelledby={`${inputId}-title`}>
      <div className="settings-card project-prompt-setting">
        <div className="project-prompt-heading">
          <h3 id={`${inputId}-title`}>全局 Prompt</h3>
          {settings?.canEdit && !editing ? (
            <button className="btn" ref={editButton} onClick={() => {
              setDraft(settings.prompt);
              setNotice("");
              setError("");
              setEditing(true);
            }} type="button">编辑</button>
          ) : null}
        </div>
        <p id={`${inputId}-scope`}>应用于本项目新启动的自动评审、规划、实现、修复和自动问答任务。请勿填写密钥。</p>
        {settings ? (
          editing ? (
            <form className="project-prompt-editor" onSubmit={event => { event.preventDefault(); void save(); }}>
              <label htmlFor={inputId}>项目指令</label>
              <textarea aria-describedby={`${inputId}-scope`} className="agent-auth-input" id={inputId}
                maxLength={12_000} placeholder="输入本项目共用的指令" readOnly={saving} ref={input} rows={5}
                value={draft} onChange={event => setDraft(event.currentTarget.value)} />
              <div className="project-prompt-actions">
                <button className="btn" disabled={saving || !draft} onClick={() => {
                  setDraft("");
                  input.current?.focus();
                }} type="button">清空内容</button>
                <div>
                  <button className="btn" disabled={saving} onClick={() => {
                    setError("");
                    finishEditing();
                  }} type="button">取消</button>
                  <button className="btn btn-primary" disabled={saving || draft === settings.prompt} type="submit">
                    {saving ? "保存中…" : "保存"}
                  </button>
                </div>
              </div>
            </form>
          ) : settings.prompt ? <pre className="project-prompt-value">{settings.prompt}</pre> : <p>未配置</p>
        ) : !error ? <p role="status">正在读取…</p> : null}
        {settings && !settings.canEdit ? <p>需要项目 Maintainer 权限才能编辑。</p> : null}
        {notice ? <p className="run-pref-note" role="status">{notice}</p> : null}
        {error ? <p className="run-pref-note err" role="alert">{error}</p> : null}
      </div>
    </section>
  );
}
