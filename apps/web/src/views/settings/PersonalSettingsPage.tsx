import { useLayoutEffect, useRef } from "react";
import { Navigate, useLocation } from "react-router-dom";
import { ConsoleLanguageSelect } from "../../components/ConsoleLanguageSelect.tsx";
import { useTaskMessages } from "../../components/task-i18n.ts";
import { MyCredentialsSection } from "../../components/credentials/MyCredentialsSection.tsx";
import { useSettingsContext } from "./SettingsLayout.tsx";

export function PersonalSettingsPage() {
  const { hash, state, search } = useLocation();
  const en = useTaskMessages().locale === "en";
  useLayoutEffect(() => {
    if (hash === "#preferences") document.getElementById("preferences")?.focus();
  }, [hash]);
  const {
    approvalNotificationsEnabled,
    approvalNotificationScope,
    theme,
    onApprovalNotificationsChange,
    onApprovalNotificationScopeChange,
    onToggleTheme,
  } = useSettingsContext();

  if (hash === "#credentials") {
    return <Navigate replace state={state} to={{ pathname: "/settings/credentials", search }} />;
  }

  return (
    <div className="set-group">
      <div className="set-group-head">
        <h2>{en ? "Personal settings" : "个人设置"}</h2>
        <span>{en ? "Preferences are saved in this browser." : "本地偏好保存在当前浏览器。"}</span>
      </div>

      <section className="settings-section" id="preferences" tabIndex={-1}>
        <div className="settings-label">
          <h3>{en ? "Local preferences" : "本地偏好"}</h3>
          <p>{en ? "Language, theme and notifications." : "语言、主题与通知提醒。"}</p>
        </div>
        <div className="settings-card">
          <div className="pref-row">
            <div className="pref-label">
              <strong>{en ? "Console language" : "界面语言"}</strong>
              <span>{en ? "Untranslated labels use Simplified Chinese. Model output follows its own settings."
                : "未翻译的内容按简体中文显示。模型输出语言沿用任务设置。"}</span>
            </div>
            <ConsoleLanguageSelect />
          </div>
          <div className="pref-row">
            <div className="pref-label">
              <strong>{en ? "Theme" : "主题"}</strong>
              <span>{en ? "Use this control or the toolbar to change the theme." : "深浅色跟随此处或顶栏切换"}</span>
            </div>
            <div className="segmented" role="group" aria-label={en ? "Theme" : "界面主题"}>
              <button
                aria-pressed={theme === "dark"}
                className={theme === "dark" ? "selected" : undefined}
                onClick={() => theme === "dark" || onToggleTheme()}
                type="button"
              >
                {en ? "Dark" : "深色"}
              </button>
              <button
                aria-pressed={theme === "light"}
                className={theme === "light" ? "selected" : undefined}
                onClick={() => theme === "light" || onToggleTheme()}
                type="button"
              >
                {en ? "Light" : "浅色"}
              </button>
            </div>
          </div>
          <label className="pref-row">
            <div className="pref-label">
              <strong>{en ? "Approval notifications" : "审批浏览器通知"}</strong>
              <span>{en ? "Notify me when a plan needs approval." : "有新的待审批计划时提醒"}</span>
            </div>
            <input
              aria-label={en ? "Approval notifications" : "审批浏览器通知"}
              checked={approvalNotificationsEnabled}
              className="switch"
              onChange={(event) => onApprovalNotificationsChange(event.currentTarget.checked)}
              type="checkbox"
            />
          </label>
          <div className="pref-row">
            <div className="pref-label">
              <strong>{en ? "Notify me about" : "通知范围"}</strong>
              <span>{en ? "Choose whose plans trigger a notification." : "只提醒我触发的计划，或所有人的"}</span>
            </div>
            <div className="segmented" role="group" aria-label={en ? "Approval notification scope" : "审批通知范围"}>
              <button
                aria-pressed={approvalNotificationScope === "mine"}
                className={approvalNotificationScope === "mine" ? "selected" : undefined}
                disabled={!approvalNotificationsEnabled}
                onClick={() => onApprovalNotificationScopeChange("mine")}
                type="button"
              >
                {en ? "My plans" : "仅我触发的"}
              </button>
              <button
                aria-pressed={approvalNotificationScope === "all"}
                className={approvalNotificationScope === "all" ? "selected" : undefined}
                disabled={!approvalNotificationsEnabled}
                onClick={() => onApprovalNotificationScopeChange("all")}
                type="button"
              >
                {en ? "All plans" : "全部"}
              </button>
            </div>
          </div>
        </div>
      </section>

    </div>
  );
}


export function PersonalCredentialsPage() {
  const { canWriteCredentials, gitlabUsername, onUnauthorized } = useSettingsContext();
  const { state } = useLocation();
  const section = useRef<HTMLElement>(null);
  const en = useTaskMessages().locale === "en";
  useLayoutEffect(() => section.current?.focus({ preventScroll: true }), []);
  return (
    <section aria-label={en ? "My credentials" : "我的凭证"} className="personal-credentials-page" id="credentials" ref={section} tabIndex={-1}>
      <MyCredentialsSection canWrite={canWriteCredentials} gitlabUsername={gitlabUsername} onUnauthorized={onUnauthorized}
        focusCredentialId={state?.focusCredentialId} />
    </section>
  );
}
