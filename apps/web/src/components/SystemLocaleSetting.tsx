import { isSystemLocale, type SystemLocale } from "@ci-agent/shared";
import { useState } from "react";
import { useSystemLocale } from "../system-locale.tsx";

export function SystemLocaleSetting({ readOnly }: { readOnly: boolean }) {
  const { locale, text, updateLocale } = useSystemLocale();
  const [draft, setDraft] = useState<SystemLocale>();
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<"saved" | "error">();

  async function save() {
    if (!draft || readOnly || saving || draft === locale) return;
    setSaving(true);
    setFeedback(undefined);
    try {
      const response = await fetch("/api/system/locale", {
        method: "PUT",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ locale: draft }),
      });
      if (!response.ok) throw new Error("Locale save rejected");
      const data: { locale?: unknown } = await response.json();
      if (!isSystemLocale(data.locale)) throw new Error("Invalid saved locale");
      updateLocale(data.locale);
      setDraft(undefined);
      setFeedback("saved");
    } catch {
      setFeedback("error");
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="settings-section" aria-labelledby="system-locale-heading">
      <div className="settings-label"><h3 id="system-locale-heading">{text("系统语言", "System language")}</h3></div>
      <div className="settings-card">
        <div className="pref-row">
          <label>
            {text("语言", "Language")}{" "}
            <select className="agent-select" disabled={readOnly || saving} value={draft ?? locale}
              onChange={event => { if (isSystemLocale(event.currentTarget.value)) setDraft(event.currentTarget.value); }}>
              <option value="zh-CN">简体中文</option>
              <option value="en">English</option>
            </select>
          </label>
          <button className="btn btn-primary" disabled={readOnly || saving || !draft || draft === locale} onClick={() => void save()} type="button">
            {saving ? text("保存中…", "Saving…") : text("保存", "Save")}
          </button>
        </div>
        {feedback ? <p className={feedback === "error" ? "run-pref-note err" : "run-pref-note"} role="status">
          {feedback === "saved" ? text("系统语言已保存", "System language saved") : text("系统语言保存失败", "Could not save the system language")}
        </p> : null}
      </div>
    </section>
  );
}
