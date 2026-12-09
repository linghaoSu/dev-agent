import { useEffect, useId, useState } from "react";

import { fetchProjectPrompt, saveProjectPrompt, type ProjectPromptSettings } from "../api.ts";

export function ProjectPromptSettingSection({ projectId }: { projectId: string }) {
  const inputId = useId();
  const [settings, setSettings] = useState<ProjectPromptSettings>();
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    fetchProjectPrompt(projectId).then(
      (value) => {
        if (!active) return;
        setSettings(value);
        setDraft(value.prompt);
      },
      () => { if (active) setError("无法读取项目全局提示词。"); },
    );
    return () => { active = false; };
  }, [projectId]);

  async function save() {
    setSaving(true);
    setError("");
    setSaved(false);
    try {
      const value = await saveProjectPrompt(projectId, draft);
      setSettings(value);
      setDraft(value.prompt);
      setSaved(true);
    } catch {
      setError("保存失败，请重试。");
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="settings-section">
      <div className="settings-label">
        <h3><label htmlFor={inputId}>项目全局提示词</label></h3>
        <p>写下本项目自动化任务通用的约定。设置后从新启动的任务生效，清空后保存即可移除。请勿填写密钥。</p>
      </div>
      <div className="settings-card">
        {settings ? (
          <form onSubmit={(event) => { event.preventDefault(); void save(); }}>
            <textarea
              id={inputId}
              className="agent-auth-input"
              maxLength={12_000}
              placeholder="例如：新增 API 时，先更新接口文档。"
              readOnly={!settings.canEdit || saving}
              rows={6}
              value={draft}
              onChange={(event) => { setDraft(event.currentTarget.value); setSaved(false); }}
            />
            {settings.canEdit
              ? <button className="btn" type="submit" disabled={saving || draft === settings.prompt}>{saving ? "保存中…" : "保存"}</button>
              : <p>仅项目 Maintainer 可以修改。</p>}
          </form>
        ) : !error ? <p role="status">正在读取…</p> : null}
        {saved ? <p role="status">已保存。</p> : null}
        {error ? <p role="alert">{error}</p> : null}
      </div>
    </section>
  );
}
