import {
  fetchReviewAutoResolveSettings,
  saveReviewAutoResolveSettings,
  type GroupReviewAutoResolveSettings,
  type ProjectReviewAutoResolveSettings,
  type ReviewViewScopeMode,
  type ReviewViewSystemMode,
  type SystemReviewAutoResolveSettings,
} from "../api.ts";
import {
  FeedbackLine,
  LoadErrorRow,
  REVIEW_VIEW_ADMIN_TEXT,
  ReviewViewModeControl,
  reviewViewEffectiveText,
  reviewViewInheritText,
  reviewViewScopeLoadKey,
  reviewViewSourceText,
  SCOPE_MODE_OPTIONS,
  SYSTEM_MODE_OPTIONS,
  useReviewViewSettings,
  unresolvedInheritance,
  UNKNOWN_EFFECTIVE,
  UNKNOWN_PARENT,
  type Feedback,
  type ReviewViewLoadState,
} from "./ReviewViewSettingSection.tsx";
import { InlineNotice } from "./ui/inline-notice.tsx";
import { GroupEditor } from "./GroupEditor.tsx";

/**
 * Auto-resolve of the bot's review threads on a new commit, switched at the
 * same three layers as the review view (system → group → project).
 */

export const REVIEW_AUTO_RESOLVE_HINT =
  "源分支有新提交触发重新评审时，agent 会在新代码上逐条验证 bot 之前提出、仍未 resolve 的评审讨论；确认已修复、且讨论里没有人表示不修或有异议的，自动回复验证依据并 resolve。";
export const REVIEW_AUTO_RESOLVE_SYSTEM_HINT =
  "默认开启：没有单独设置的 group 和项目都自动 resolve。默认关闭：只有 group 或项目显式开启时才自动 resolve。关闭：全站都不自动 resolve，group 和项目也不能开启。";
export const REVIEW_AUTO_RESOLVE_LOCK_TEXT =
  "系统设置为「关闭」，group 和项目不能开启评审讨论自动 resolve。如需开启，请联系系统管理员修改「设置 → 系统管理」。";
const SCOPE_HINT = "改动从下一次新提交触发的重新评审起生效。";

/** Group or project: 继承 / 开启 / 关闭. */
export function ReviewAutoResolveSettingSection(
  props: (
    | { scope: "project"; projectId: string; projectPath?: string }
    | { scope: "group"; groupPath: string }
  ) & { onUnauthorized?: (error: unknown) => void; refreshToken?: number },
) {
  const scope = props.scope === "project"
    ? { kind: "project" as const, projectId: props.projectId, ...(props.projectPath ? { projectPath: props.projectPath } : {}) }
    : { kind: "group" as const, groupPath: props.groupPath };
  const self = props.scope === "project" ? { projectId: Number(props.projectId) } : { groupPath: props.groupPath };
  const state = useReviewViewSettings<GroupReviewAutoResolveSettings | ProjectReviewAutoResolveSettings, ReviewViewScopeMode>(
    () => fetchReviewAutoResolveSettings(scope),
    (mode) => saveReviewAutoResolveSettings(scope, mode),
    (next) => `已保存 · ${unresolvedInheritance(next) ? UNKNOWN_EFFECTIVE : reviewViewEffectiveText(next.effective, self)} · ${SCOPE_HINT}`,
    [reviewViewScopeLoadKey(props)],
    props.onUnauthorized,
  );
  const card = (
    <ReviewAutoResolveScopeCard
      inline
      feedback={props.scope === "project" ? null : state.feedback}
      loadError={state.loadError}
      loadState={state.loadState}
      onChange={state.choose}
      onRetry={state.retry}
      saving={state.saving}
      self={self}
      settings={state.settings}
    />
  );
  if (!state.settings) return state.loadState === "error"
    ? <LoadErrorRow loadError={state.loadError} onRetry={state.retry} />
    : <p role="status">正在读取自动 resolve 设置…</p>;
  const { effective } = state.settings;
  const unknown = unresolvedInheritance(state.settings);
  return <>
    <GroupEditor field="review-auto-resolve" rows={[{ label: "评审讨论自动 resolve",
      value: unknown ? UNKNOWN_EFFECTIVE : effective.enabled ? "开启" : "关闭",
      source: unknown ? UNKNOWN_PARENT : reviewViewSourceText(effective, self),
    }]}>{close => <>
      {card}
      {props.scope === "project" && <button type="button" className="btn" disabled={state.saving} onClick={close}>收起本项</button>}
    </>}</GroupEditor>
    {props.scope === "project" && <FeedbackLine feedback={state.feedback} />}
  </>;
}

/** Stateless so the states can be rendered in tests without a server. */
export function ReviewAutoResolveScopeCard({
  inline,
  settings,
  self,
  loadState,
  loadError,
  saving,
  feedback,
  onChange,
  onRetry,
}: {
  inline?: boolean;
  settings: GroupReviewAutoResolveSettings | ProjectReviewAutoResolveSettings | null;
  self: { groupPath?: string; projectId?: number };
  loadState: ReviewViewLoadState;
  loadError: string | null;
  saving: boolean;
  feedback: Feedback;
  onChange: (mode: ReviewViewScopeMode) => void;
  onRetry?: () => void;
}) {
  const isProject = self.projectId !== undefined;
  return (
    <section className="settings-section" data-testid="review-auto-resolve-setting">
      {!inline && <div className="settings-label">
        <h3>评审讨论自动 resolve</h3>
        <p>按「系统 → group → 项目」三级设置，取最近一层的显式选择；「继承」沿用上一层。</p>
      </div>}
      <div className="settings-card review-view-setting-card">
        <div className="pref-row">
          <div className="pref-label">
            <strong>{isProject ? "本项目" : "本 group"}</strong>
            <span>{REVIEW_AUTO_RESOLVE_HINT}</span>
          </div>
          <ReviewViewModeControl
            disabled={loadState !== "ready" || saving || settings?.lock != null}
            label="评审讨论自动 resolve"
            onChange={onChange}
            options={SCOPE_MODE_OPTIONS}
            value={settings?.mode ?? null}
          />
        </div>
        {settings ? (
          <div className="pref-row review-view-effective" data-testid="review-auto-resolve-effective">
            <div className="pref-label">
              <strong>{unresolvedInheritance(settings) ? UNKNOWN_EFFECTIVE : reviewViewEffectiveText(settings.effective, self)}</strong>
              <span>{settings.scope === "project" && settings.groupPathMissing ? UNKNOWN_PARENT : reviewViewInheritText(settings.inherited)}。{SCOPE_HINT}</span>
            </div>
          </div>
        ) : null}
        {loadState === "error" ? <LoadErrorRow loadError={loadError} {...(onRetry ? { onRetry } : {})} /> : null}
        {settings?.lock ? (
          <div className="pref-row">
            <InlineNotice tone="warning">{REVIEW_AUTO_RESOLVE_LOCK_TEXT}</InlineNotice>
          </div>
        ) : null}
        {settings?.actingAsSystemManager ? (
          <div className="pref-row">
            <InlineNotice tone="info">{REVIEW_VIEW_ADMIN_TEXT}</InlineNotice>
          </div>
        ) : null}
        {settings && "groupPathMissing" in settings && settings.groupPathMissing ? (
          <div className="pref-row">
            <InlineNotice tone="warning">没有项目路径，无法读取所属 group 的设置。继承值待确认。</InlineNotice>
          </div>
        ) : null}
        <FeedbackLine feedback={feedback} />
      </div>
    </section>
  );
}

/** System: 默认开启 / 默认关闭 / 关闭. */
export function SystemReviewAutoResolveSection({ onUnauthorized }: { onUnauthorized?: (error: unknown) => void }) {
  const state = useReviewViewSettings<SystemReviewAutoResolveSettings, ReviewViewSystemMode>(
    () => fetchReviewAutoResolveSettings({ kind: "system" }),
    (mode) => saveReviewAutoResolveSettings({ kind: "system" }, mode),
    (next) => `已保存 · ${reviewViewEffectiveText(next.effective)} · ${SCOPE_HINT}`,
    [],
    onUnauthorized,
  );
  return (
    <SystemReviewAutoResolveCard
      feedback={state.feedback}
      loadError={state.loadError}
      loadState={state.loadState}
      onChange={state.choose}
      onRetry={state.retry}
      saving={state.saving}
      settings={state.settings}
    />
  );
}

export function SystemReviewAutoResolveCard({
  settings,
  loadState,
  loadError,
  saving,
  feedback,
  onChange,
  onRetry,
}: {
  settings: SystemReviewAutoResolveSettings | null;
  loadState: ReviewViewLoadState;
  loadError: string | null;
  saving: boolean;
  feedback: Feedback;
  onChange: (mode: ReviewViewSystemMode) => void;
  onRetry?: () => void;
}) {
  return (
    <section className="settings-section" data-testid="review-auto-resolve-system-setting">
      <div className="settings-label">
        <h3>评审讨论自动 resolve</h3>
        <p>{REVIEW_AUTO_RESOLVE_HINT}</p>
      </div>
      <div className="settings-card review-view-setting-card">
        <div className="pref-row">
          <div className="pref-label">
            <strong>系统默认</strong>
            <span>{REVIEW_AUTO_RESOLVE_SYSTEM_HINT}</span>
          </div>
          <ReviewViewModeControl
            disabled={loadState !== "ready" || saving || (settings?.readOnly ?? true)}
            label="评审讨论自动 resolve 系统设置"
            onChange={onChange}
            options={SYSTEM_MODE_OPTIONS}
            value={settings?.mode ?? null}
          />
        </div>
        {settings ? (
          <div className="pref-row review-view-effective" data-testid="review-auto-resolve-effective">
            <div className="pref-label">
              <strong>{reviewViewEffectiveText(settings.effective)}</strong>
              <span>
                {settings.readOnly
                  ? "只有凭证管理员（AGENT_AUTH_MANAGER_USERS）可以修改。"
                  : "group 和项目可以在「设置 → 项目设置」里覆盖默认值；选「关闭」后它们不能再开启。"}
              </span>
            </div>
          </div>
        ) : null}
        {loadState === "error" ? <LoadErrorRow loadError={loadError} {...(onRetry ? { onRetry } : {})} /> : null}
        <FeedbackLine feedback={feedback} />
      </div>
    </section>
  );
}
