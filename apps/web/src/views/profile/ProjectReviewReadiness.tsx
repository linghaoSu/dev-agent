import { ChevronDown, ChevronRight, CircleAlert, CircleCheck, CircleHelp } from "lucide-react";
import { useEffect, useId, useState, type ReactNode } from "react";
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
import { copyText } from "../../lib/clipboard.ts";

type Readiness = {
  effective?: ProjectEffectiveSettings;
  config?: ProjectConnectConfig;
};

function settingSource(source: ProjectSettingSource) {
  if (source.layer === "group") return `群组 ${source.groupPath}`;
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
  return value as { agent?: string; status?: "resolved" | "none" | "unavailable"; bindingId?: string };
}

const unknown = "暂无法确认";

const readinessIcons = { confirmed: CircleCheck, invalid: CircleAlert, unknown: CircleHelp };

function ReadinessRow({ label, status, children }: {
  label: string; status: keyof typeof readinessIcons; children: ReactNode;
}) {
  const Icon = readinessIcons[status];
  return <div className={status}><dt><Icon aria-hidden="true" size={16} />{label}</dt>{children}</div>;
}

export function ProjectReviewReadiness({ projectId, connection, overview = false, hasReportedReview, onConfirmed }: {
  projectId: number;
  connection: ProjectConnectPreviewItem | null | undefined;
  overview?: boolean;
  hasReportedReview?: boolean;
  onConfirmed?: (count: number) => void;
}) {
  const [open, setOpen] = useState(true);
  const [copyFeedback, setCopyFeedback] = useState("");
  const detailId = useId();
  const [readiness, setReadiness] = useState<Readiness>();
  const [binding, setBinding] = useState<CredentialBinding>();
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
  // Task history may refer to the previous namespace after a transfer.
  const pathMatches = Boolean(effective?.projectPath && (livePath
    ? effective.projectPath === livePath
    : effective.projectPathSource === "gitlab"));
  const setting = (key: string) => effective?.settings.find((entry) => entry.key === key);
  const agentSetting = pathMatches ? setting("runPreference.defaultAgent") : undefined;
  const credential = pathMatches ? setting("credential.binding") : undefined;
  const selected = credentialValue(credential);
  const bindingId = selected?.status === "resolved" ? selected.bindingId : undefined;
  useEffect(() => {
    let current = true;
    const target = credential && bindingId ? bindingTarget(String(projectId), credential.source) : undefined;
    setBinding(undefined);
    if (target) {
      void fetchCredentialBindings(target).then(
        ({ bindings }) => { if (current) setBinding(bindings.find(({ id }) => id === bindingId)); },
        () => { if (current) setBinding(undefined); },
      );
    }
    return () => { current = false; };
  }, [bindingId, credential, projectId]);

  const reviewView = setting("reviewView.mode");
  const timing = setting("reviewView.timing");
  const knownSource = (entry: typeof reviewView) => entry?.source.layer === "project"
    || entry?.source.layer === "deployment" || pathMatches;
  const viewEnabled = knownSource(reviewView) ? reviewView?.value : undefined;
  const viewTiming = knownSource(timing) ? timing?.value : undefined;
  const agent = selected?.agent ?? agentSetting?.value;
  const name = typeof agent === "string" && pathMatches
    ? AGENT_LABEL[agent as keyof typeof AGENT_LABEL] ?? agent
    : "Agent";
  const activeBinding = bindingId && binding?.id === bindingId ? binding : undefined;
  const credentialInvalid = activeBinding?.disabledReason !== undefined || activeBinding?.verifiedOk === false;
  const credentialReady = activeBinding?.verifiedOk === true && !credentialInvalid;
  const credentialMissing = selected?.status === "none";
  const reviewTrigger = readiness?.config?.reviewTrigger;
  const botUsername = readiness?.config?.botUsername;
  const credentialText = credentialMissing ? "未找到可用凭证"
    : credentialInvalid ? "凭证验证失败"
      : selected?.status !== "resolved" ? unknown
        : credentialReady ? "上次验证通过" : "已找到绑定，验证状态暂无法确认";
  const reviewUrl = connection?.status === "configured" && connection.webUrl
    ? `${connection.webUrl.replace(/\/+$/, "")}/-/merge_requests`
    : undefined;
  const repairScope = new URLSearchParams({ scope: `project:${projectId}` });
  if (pathMatches && effective?.projectPath) repairScope.set("label", effective.projectPath);
  const connectionReady = connection?.status === "configured";
  const connectionUnknown = !connection || connection.status === "unknown";
  const viewKnown = typeof viewEnabled === "boolean";
  const triggerKnown = Boolean(botUsername && reviewTrigger);
  const checks = [connectionReady, credentialReady, viewKnown, triggerKnown];
  const confirmed = checks.filter(Boolean).length;
  const allConfirmed = confirmed === checks.length;
  const ToggleIcon = open ? ChevronDown : ChevronRight;
  const canOpenMergeRequests = Boolean(reviewUrl) && !credentialMissing && !credentialInvalid;
  const observedChecks = readiness !== undefined && connection !== undefined;
  useEffect(() => {
    if (observedChecks) onConfirmed?.(confirmed);
  }, [confirmed, observedChecks, onConfirmed]);

  return (
    <section className="pp-card project-review-readiness" aria-label="首评审就绪">
      <div className="pp-card-head">
        <h2>{overview ? "就绪清单" : <button aria-controls={detailId} aria-expanded={open}
          className="project-readiness-toggle" onClick={() => setOpen(!open)} type="button">
          <ToggleIcon aria-hidden="true" size={14} />首评审就绪
        </button>}</h2>
        {readiness && <span className={allConfirmed ? "pp-count" : "pp-count warn"}
          aria-label={`已确认 ${confirmed} 项，共 ${checks.length} 项`}>{confirmed}/{checks.length}</span>}
        {overview && <span className="pp-note">{hasReportedReview ? "已有成功回写的评审" : "尚未确认有成功回写的评审"}</span>}
      </div>
      <div id={detailId} hidden={!open}>
        <dl className="project-readiness-items">
          <ReadinessRow label="机器人与 Webhook" status={connectionReady ? "confirmed" : connectionUnknown ? "unknown" : "invalid"}>
            <dd>{connectionReady ? "机器人权限和 Webhook 已就绪" : connectionUnknown ? unknown : "还有配置待完成"}</dd>
          </ReadinessRow>
          <ReadinessRow label={`${name} 凭证`} status={credentialReady ? "confirmed" : credentialMissing || credentialInvalid ? "invalid" : "unknown"}>
            <dd>{readiness ? credentialText : "检查中…"}</dd>
            {selected?.status === "resolved" && credential && (
              <dd className="pp-note">{activeBinding?.label ? `${activeBinding.label} · ` : ""}来源 {settingSource(credential.source)}</dd>
            )}
            {(credentialMissing || credentialInvalid) && <dd><Link to={`/settings/project?${repairScope}`}>检查项目凭证</Link></dd>}
          </ReadinessRow>
          <ReadinessRow label="审查视图（可选）" status={viewKnown ? "confirmed" : "unknown"}>
            <dd>{viewEnabled === true ? (viewTiming === "on_open" ? "开启 · 打开时生成" : viewTiming === "immediate" ? "开启 · 立即生成" : "开启")
              : viewEnabled === false ? "关闭" : unknown}</dd>
            {reviewView && knownSource(reviewView)
              && <dd className="pp-note">来源 {settingSource(reviewView.source)}</dd>}
          </ReadinessRow>
          <ReadinessRow label="怎么触发评审" status={triggerKnown ? "confirmed" : "unknown"}>
            <dd>{triggerKnown
              ? <>在 GitLab 将 <code>{botUsername}</code> 设为{reviewTrigger === "assignee" ? "经办人" : "评审人"}。</>
              : unknown}</dd>
            <dd className="pp-note">也可在合并请求中评论 <code>/review</code>。</dd>
            {overview && botUsername && <dd className="project-readiness-copy">
              <button className="text-button" type="button" onClick={async () =>
                setCopyFeedback(await copyText(botUsername) ? "已复制" : "复制失败")}>复制账号名</button>
              {canOpenMergeRequests && <a href={reviewUrl} rel="noreferrer" target="_blank">查看 GitLab 合并请求</a>}
              <span role="status">{copyFeedback}</span>
            </dd>}
          </ReadinessRow>
        </dl>
        {!overview && readiness && canOpenMergeRequests && (
          <div className={credentialReady ? "pp-card-foot project-first-review" : "pp-card-foot project-readiness-gitlab"}>
            <a className={credentialReady ? "text-button primary-button" : "text-button"} href={reviewUrl} rel="noreferrer" target="_blank">
              {credentialReady ? "前往 GitLab 合并请求" : "查看 GitLab 合并请求"}
            </a>
          </div>
        )}
      </div>
    </section>
  );
}
