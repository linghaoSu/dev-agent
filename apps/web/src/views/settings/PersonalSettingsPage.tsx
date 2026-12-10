import { useLayoutEffect, useRef } from "react";
import { Navigate, useLocation } from "react-router-dom";
import { MyCredentialsSection } from "../../components/credentials/MyCredentialsSection.tsx";
import { useSettingsContext } from "./SettingsLayout.tsx";

export function PersonalSettingsPage() {
  const { hash, state, search } = useLocation();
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
        <h2>个人设置</h2>
        <span>本地偏好保存在当前浏览器。</span>
      </div>

      <section className="settings-section" id="preferences" tabIndex={-1}>
        <div className="settings-label">
          <h3>本地偏好</h3>
          <p>主题与通知提醒。</p>
        </div>
        <div className="settings-card">
          <div className="pref-row">
            <div className="pref-label">
              <strong>主题</strong>
              <span>深浅色跟随此处或顶栏切换</span>
            </div>
            <div className="segmented" role="group" aria-label="界面主题">
              <button
                aria-pressed={theme === "dark"}
                className={theme === "dark" ? "selected" : undefined}
                onClick={() => theme === "dark" || onToggleTheme()}
                type="button"
              >
                深色
              </button>
              <button
                aria-pressed={theme === "light"}
                className={theme === "light" ? "selected" : undefined}
                onClick={() => theme === "light" || onToggleTheme()}
                type="button"
              >
                浅色
              </button>
            </div>
          </div>
          <label className="pref-row">
            <div className="pref-label">
              <strong>审批浏览器通知</strong>
              <span>有新的待审批计划时提醒</span>
            </div>
            <input
              aria-label="审批浏览器通知"
              checked={approvalNotificationsEnabled}
              className="switch"
              onChange={(event) => onApprovalNotificationsChange(event.currentTarget.checked)}
              type="checkbox"
            />
          </label>
          <div className="pref-row">
            <div className="pref-label">
              <strong>通知范围</strong>
              <span>只提醒我触发的计划，或所有人的</span>
            </div>
            <div className="segmented" role="group" aria-label="审批通知范围">
              <button
                aria-pressed={approvalNotificationScope === "mine"}
                className={approvalNotificationScope === "mine" ? "selected" : undefined}
                disabled={!approvalNotificationsEnabled}
                onClick={() => onApprovalNotificationScopeChange("mine")}
                type="button"
              >
                仅我触发的
              </button>
              <button
                aria-pressed={approvalNotificationScope === "all"}
                className={approvalNotificationScope === "all" ? "selected" : undefined}
                disabled={!approvalNotificationsEnabled}
                onClick={() => onApprovalNotificationScopeChange("all")}
                type="button"
              >
                全部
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
  const section = useRef<HTMLElement>(null);
  useLayoutEffect(() => section.current?.focus({ preventScroll: true }), []);
  return (
    <section aria-label="我的凭证" className="personal-credentials-page" id="credentials" ref={section} tabIndex={-1}>
      <MyCredentialsSection canWrite={canWriteCredentials} gitlabUsername={gitlabUsername} onUnauthorized={onUnauthorized} />
    </section>
  );
}
