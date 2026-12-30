import { ChevronDown, ChevronRight, CircleAlert, CircleCheck, CircleHelp } from "lucide-react";
import { useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";

import {
  fetchCredentialBindings,
  fetchProjectConnectConfig,
  fetchProjectEffectiveSettings,
  type BindingTarget,
  type CredentialBinding,
  type ProjectConnectConfig,
  type ProjectConnectPreviewItem,
  type ProjectEffectiveSettings,
  type ProjectSettingSource,
} from "../../api.ts";
import { AGENT_LABEL } from "../../components/credentials/MyCredentialsSection.tsx";
import { ReadinessGuide } from "../../components/onboarding/ProjectGuide.tsx";
import { ConnectionChecks, RetrySetupItem } from "../../components/onboarding/ConnectionChecks.tsx";
import { addonReview, connectionIssue, deploymentChanged, type SetupIssue } from "../../components/onboarding/checks.ts";
import { TaskLocaleContext } from "../../components/task-i18n.ts";
import { CodingAgentAddons } from "../../coding-agent-addons.ts";

type Readiness = {
  effective?: ProjectEffectiveSettings;
  config?: ProjectConnectConfig;
};

function settingSource(source: ProjectSettingSource, en: boolean) {
  if (source.layer === "group") return (en ? "Group " : "群组 ") + source.groupPath;
  if (en) return { deployment: "Deployment", operator: "System", system: "System", default: "Default", project: "This project" }[source.layer];
  return { deployment: "部署", operator: "系统", system: "系统", default: "默认", project: "本项目" }[source.layer];
}

function bindingTarget(projectId: string, source: ProjectSettingSource): BindingTarget | undefined {
  if (source.layer === "project") return { kind: "project", ref: projectId };
  if (source.layer === "group") return { kind: "group", ref: source.groupPath };
  if (source.layer === "system") return { kind: "system" };
  return undefined;
}

function credentialValue(setting: ProjectEffectiveSettings["settings"][number] | undefined) {
  const value = setting?.value;
  if (!value || typeof value !== "object") return undefined;
  return value as { agent?: string; status?: "resolved" | "none" | "unavailable"; bindingId?: string; reason?: string };
}

const readinessIcons = { confirmed: CircleCheck, invalid: CircleAlert, unknown: CircleHelp };

function ReadinessRow({ label, status, children }: {
  label: string; status: keyof typeof readinessIcons; children: ReactNode;
}) {
  const Icon = readinessIcons[status];
  return <div className={status}><dt><Icon aria-hidden="true" size={16} />{label}</dt>{children}</div>;
}

export function ProjectReviewReadiness({ projectId, connection, overview = false, guideRecheck, code, checkingConnection }: {
  projectId: number;
  connection: ProjectConnectPreviewItem | null | undefined;
  overview?: boolean;
  guideRecheck?: () => void;
  checkingConnection?: boolean;
  code?: string;
}) {
  const addons = useContext(CodingAgentAddons);
  const locale = useContext(TaskLocaleContext);
  const en = locale === "en";
  const unknown = en ? "Unconfirmed" : "暂无法确认";
  const title = en ? "First review readiness" : "首评审就绪";
  const [open, setOpen] = useState(true);
  const [readiness, setReadiness] = useState<Readiness>();
  const [binding, setBinding] = useState<CredentialBinding | null>();
  const [retry, setRetry] = useState<"site" | "settings">();
  const [bindingAttempt, setBindingAttempt] = useState<{ bindingId: string }>();
  const lastPath = useRef<string>();
  useEffect(() => {
    let current = true;
    const id = String(projectId);
    void Promise.all([
      fetchProjectEffectiveSettings(id).catch(() => undefined),
      fetchProjectConnectConfig().catch(() => undefined),
    ]).then(([effective, config]) => {
      if (current) setReadiness({ effective, config });
    });
    return () => { current = false; };
  }, [projectId]);

  const effective = readiness?.effective;
  const livePath = connection?.pathWithNamespace;
  const issue = connectionIssue(connection, code);
  useEffect(() => {
    if (!livePath) return;
    if (lastPath.current && lastPath.current !== livePath) setRetry("settings");
    lastPath.current = livePath;
  }, [livePath]);
  useEffect(() => {
    if (!retry) return;
    let live = true;
    const before = readiness?.config;
    if (retry === "site") {
      void fetchProjectConnectConfig().catch(() => undefined).then(config => {
        if (!live) return;
        setReadiness(current => ({ ...current, config }));
        // The bot and the target hook are both checked by connect-status.
        // Refresh that evidence when its deployment inputs have changed.
        const siteChanged = before && config && before.gitlabUrl !== config.gitlabUrl;
        if (config && ((issue === "oauth" && config.oauthEnabled) || (before && deploymentChanged(before, config)))) {
          guideRecheck?.();
        }
        setRetry(siteChanged ? "settings" : undefined);
      });
    } else {
      void fetchProjectEffectiveSettings(String(projectId)).catch(() => undefined).then(next => {
        if (!live) return;
        setReadiness(current => ({ ...current, effective: next }));
        setRetry(undefined);
      });
    }
    return () => { live = false; };
  }, [retry, projectId, guideRecheck, readiness?.config, issue]);
  // Task history may refer to the previous namespace after a transfer.
  const pathMatches = Boolean(issue !== "visibility" && effective?.projectPath && (livePath
    ? effective.projectPath === livePath
    : effective.projectPathSource === "gitlab"));
  const setting = (key: string) => effective?.settings.find((entry) => entry.key === key);
  const agentSetting = pathMatches ? setting("runPreference.defaultAgent") : undefined;
  const credential = pathMatches ? setting("credential.binding") : undefined;
  const selected = credentialValue(credential);
  const bindingId = selected?.status === "resolved" ? selected.bindingId : undefined;
  // The resolver skips disabled credentials. Check only visible project bindings when no route won.
  const missingAgent = selected?.status === "none" && selected.reason === "no_binding" ? selected.agent : undefined;
  const target = credential && bindingId ? bindingTarget(String(projectId), credential.source)
    : missingAgent ? bindingTarget(String(projectId), { layer: "project" }) : undefined;
  const scope = target && (target.kind === "system" ? "system" : target.kind + ":" + target.ref);
  useEffect(() => {
    let current = true;
    setBinding(undefined);
    if (target) {
      void fetchCredentialBindings(target).then(
        ({ bindings }) => {
          if (!current) return;
          const found = bindingId ? bindings.find(({ id }) => id === bindingId)
            : bindings.find(row => row.primary && row.runnerAgent === missingAgent && row.disabledReason !== undefined);
          setBinding(found ?? null);
          if (bindingId && bindingAttempt?.bindingId === bindingId && !found) setRetry("settings");
        },
        () => { if (current) setBinding(null); },
      );
    }
    return () => { current = false; };
  }, [selected, scope, projectId, bindingAttempt]);

  const reviewView = setting("reviewView.mode");
  const timing = setting("reviewView.timing");
  const knownSource = (entry: typeof reviewView) => issue !== "visibility" && (entry?.source.layer === "project"
    || entry?.source.layer === "deployment" || pathMatches);
  const viewEnabled = knownSource(reviewView) ? reviewView?.value : undefined;
  const viewTiming = knownSource(timing) ? timing?.value : undefined;
  const agent = selected?.agent ?? agentSetting?.value;
  const review = addonReview(agent, addons, effective?.addonReviewBackend, locale);
  const blocked = review && !review.ready ? review.note : undefined;
  const name = typeof agent === "string" && pathMatches
    ? AGENT_LABEL[agent as keyof typeof AGENT_LABEL] ?? agent
    : "Agent";
  // settings/effective has already applied the project's distribution policy. The
  // bindings list marks the priority winner, which may be a different credential.
  const activeBinding = bindingId && binding?.id === bindingId ? binding : undefined;
  const credentialInvalid = activeBinding?.disabledReason !== undefined || activeBinding?.verifiedOk === false;
  const credentialReady = activeBinding?.verifiedOk === true && !credentialInvalid
    && activeBinding.quotaState !== "exhausted" && activeBinding.quotaState !== "reserved";
  const credentialMissing = selected?.status === "none";
  const checkCredential = credentialMissing || credentialInvalid || Boolean(activeBinding && !credentialReady);
  const checkingBinding = target && binding === undefined;
  const reviewTrigger = readiness?.config?.reviewTrigger;
  const botUsername = readiness?.config?.botUsername;
  const disabled = activeBinding?.disabledReason !== undefined ||
    (missingAgent && binding?.runnerAgent === missingAgent && binding.disabledReason !== undefined);
  const credentialText = () => {
    if (disabled) return en ? "Credential disabled. Bind an active credential." : "凭证已禁用，请改绑可用凭证";
    if (credentialMissing) return en ? "No eligible credential. Check project bindings." : "未找到可用凭证，请检查项目绑定";
    if (activeBinding?.loginRejected) return en ? "Login rejected. Ask the owner to sign in to this account again."
      : "授权未通过，请凭证所有者重新登录此账号";
    if (credentialInvalid) return en ? "Credential check failed. Verify again." : "凭证验证失败，请重新验证";
    if (selected?.status !== "resolved") return unknown;
    if (credentialReady) return en ? "Last verification passed" : "上次验证通过";
    return en ? "Binding found. Verification unconfirmed." : "已找到绑定，验证状态暂无法确认";
  };
  const reviewUrl = connection?.status === "configured" && connection.webUrl
    ? `${connection.webUrl.replace(/\/+$/, "")}/-/merge_requests`
    : undefined;
  const connectionReady = !checkingConnection && connection?.status === "configured";
  const connectionUnknown = !connection || connection.status === "unknown";
  const viewKnown = typeof viewEnabled === "boolean";
  const triggerKnown = Boolean(botUsername && reviewTrigger && !blocked);
  const checks = [connectionReady, credentialReady, viewKnown, triggerKnown];
  const confirmed = checks.filter(Boolean).length;
  const allConfirmed = confirmed === checks.length;
  const ToggleIcon = open ? ChevronDown : ChevronRight;
  const problem: SetupIssue | undefined = issue ?? (blocked ? "route"
    : !credentialReady ? bindingId || credentialMissing ? "credential" : "settings"
      : !viewKnown ? "settings" : !triggerKnown ? "site" : !reviewUrl ? "unconfirmed" : undefined);
  const pending = checkingConnection || checkingBinding || Boolean(retry);
  const retryItem = () => {
    if (problem === "site" || problem === "oauth") setRetry("site");
    else if (problem === "credential" && target && bindingId) {
      setBinding(undefined);
      setBindingAttempt({ bindingId });
    } else if (problem === "credential" || problem === "settings" || problem === "route") setRetry("settings");
    else guideRecheck?.();
  };

  return (
    <section className="pp-card project-review-readiness" lang={locale} aria-label={title} id={overview ? "first-review" : undefined}>
      {guideRecheck && readiness && connection !== undefined && !pending &&
        <ReadinessGuide connection={connection} ready={allConfirmed && Boolean(reviewUrl)}
          code={code} blocked={blocked}
          checkCredential={checkCredential} agent={name} open={open} recheck={retryItem} />}
      <div className="pp-card-head">
        <h2>{overview ? title : <button aria-controls="project-readiness-detail" aria-expanded={open}
          className="project-readiness-toggle" onClick={() => setOpen(!open)} type="button">
          <ToggleIcon aria-hidden="true" size={14} />{title}
        </button>}</h2>
        {readiness && <span className={allConfirmed ? "pp-count" : "pp-count warn"}
          aria-label={en ? `${confirmed} of ${checks.length} checks confirmed` : `已确认 ${confirmed} 项，共 ${checks.length} 项`}>{confirmed}/{checks.length}</span>}
      </div>
      <div id="project-readiness-detail" hidden={!open}>
        <dl className="project-readiness-items">
          <ReadinessRow label={en ? "Bot and webhook" : "机器人与 Webhook"} status={connectionReady ? "confirmed" : connectionUnknown ? "unknown" : "invalid"}>
            <dd>{connectionReady ? (en ? "Bot access and webhook are ready" : "机器人权限和 Webhook 已就绪") : overview && connection === undefined
              ? (en ? "A Maintainer can check this on the Connection tab." : "尚未检测，Maintainer 可在接入页检测")
              : connectionUnknown ? unknown : en ? "Setup incomplete" : "还有配置待完成"}</dd>
          </ReadinessRow>
          <ReadinessRow label={name + (en ? " credential" : " 凭证")} status={credentialReady ? "confirmed" : credentialMissing || credentialInvalid ? "invalid" : "unknown"}>
            <dd>{readiness && !checkingBinding ? credentialText() : en ? "Checking…" : "检查中…"}</dd>
            {selected?.status === "resolved" && credential && (
              <dd className="pp-note">{activeBinding?.label ? `${activeBinding.label} · ` : ""}{en ? "Source" : "来源"} {settingSource(credential.source, en)}</dd>
            )}
            {checkCredential && !blocked && <dd>
              <Link state={{ settingsReturn: overview ? { pathname: `/profile/${projectId}`, hash: "#first-review" }
                : { pathname: `/profile/${projectId}/connection` } }}
                to={`/profile/${projectId}/settings#credentials`}>{en ? "Check project credentials" : "检查项目凭证"}</Link>
            </dd>}
          </ReadinessRow>
          <ReadinessRow label={en ? "Review view (optional)" : "审查视图（可选）"} status={viewKnown ? "confirmed" : "unknown"}>
            <dd>{viewEnabled === true ? (viewTiming === "on_open" ? (en ? "On · Generate when opened" : "开启 · 打开时生成")
              : viewTiming === "immediate" ? (en ? "On · Generate immediately" : "开启 · 立即生成") : en ? "On" : "开启")
              : viewEnabled === false ? (en ? "Off" : "关闭") : unknown}</dd>
            {reviewView && knownSource(reviewView)
              && <dd className="pp-note">{en ? "Source" : "来源"} {settingSource(reviewView.source, en)}</dd>}
          </ReadinessRow>
          <ReadinessRow label={en ? "Start a review" : "怎么触发评审"} status={triggerKnown ? "confirmed" : "unknown"}>
            {review && <dd>{review.note}</dd>}
            {blocked ? <dd><Link to={`/profile/${projectId}/settings#defaults`}>{en ? "Check the default Agent" : "检查默认 Agent"}</Link></dd> : <>
            <dd>{triggerKnown
              ? en ? <>In GitLab, set <code>{botUsername}</code> as {reviewTrigger === "assignee" ? "the assignee" : "a reviewer"}.</>
                : <>在 GitLab 将 <code>{botUsername}</code> 设为{reviewTrigger === "assignee" ? "经办人" : "评审人"}。</>
              : unknown}</dd>
            <dd className="pp-note">{en ? "Or comment on the merge request with " : "也可在合并请求中评论 "}<code>/review</code>{en ? "." : "。"}</dd>
            </>}
          </ReadinessRow>
        </dl>
        {guideRecheck && readiness && connection !== undefined && !pending && problem &&
          <RetrySetupItem key={[projectId, problem, locale].join(":")} projectId={projectId} issue={problem} retry={retryItem} />}
        {pending && <p className="pp-note" role="status">{locale === "en" ? "Checking…" : "正在核对…"}</p>}
        {!overview && readiness && <ConnectionChecks connection={connection} config={readiness.config} code={code} />}
        {readiness && !pending && reviewUrl && !credentialMissing && !credentialInvalid && !blocked && (
          <div className={credentialReady ? "pp-card-foot project-first-review" : "pp-card-foot project-readiness-gitlab"}>
            <a className={credentialReady ? "text-button primary-button" : "text-button"} href={reviewUrl} rel="noreferrer" target="_blank">
              {credentialReady ? (en ? "Open GitLab merge requests" : "前往 GitLab 合并请求") : en ? "View GitLab merge requests" : "查看 GitLab 合并请求"}
            </a>
          </div>
        )}
      </div>
    </section>
  );
}
