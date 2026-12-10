import { useEffect, useState } from "react";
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

type Readiness = {
  effective?: ProjectEffectiveSettings;
  config?: ProjectConnectConfig;
  binding?: CredentialBinding;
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

export function ProjectReviewReadiness({ projectId, connection, revision }: {
  projectId: number;
  revision: number;
  connection: ProjectConnectPreviewItem | null | undefined;
}) {
  const [readiness, setReadiness] = useState<Readiness>();
  useEffect(() => {
    let current = true;
    const id = String(projectId);
    void Promise.all([
      fetchProjectEffectiveSettings(id).catch(() => undefined),
      fetchProjectConnectConfig().catch(() => undefined),
    ]).then(async ([effective, config]) => {
      if (!current) return;
      setReadiness({ effective, config });
      const setting = effective?.settings.find(({ key }) => key === "credential.binding");
      const credential = credentialValue(setting);
      const target = setting && credential?.status === "resolved" ? bindingTarget(id, setting.source) : undefined;
      if (!target || !credential?.bindingId) return;
      const result = await fetchCredentialBindings(target).catch(() => undefined);
      if (current) setReadiness({ effective, config, binding: result?.bindings.find(({ id: bindingId }) => bindingId === credential.bindingId) });
    });
    return () => { current = false; };
  }, [projectId, revision]);

  const setting = (key: string) => readiness?.effective?.settings.find((entry) => entry.key === key);
  const agentSetting = setting("runPreference.defaultAgent");
  const credential = setting("credential.binding");
  const reviewView = setting("reviewView.mode");
  const timing = setting("reviewView.timing");
  const knownSource = (entry: typeof reviewView) => entry?.source.layer === "project"
    || entry?.source.layer === "deployment" || Boolean(readiness?.effective?.projectPath);
  const viewEnabled = knownSource(reviewView) ? reviewView?.value : undefined;
  const viewTiming = knownSource(timing) ? timing?.value : undefined;
  const selected = credentialValue(credential);
  const agent = selected?.agent ?? agentSetting?.value;
  const name = typeof agent === "string" && readiness?.effective?.projectPath
    ? AGENT_LABEL[agent as keyof typeof AGENT_LABEL] ?? agent
    : "Agent";
  const binding = readiness?.binding;
  const credentialInvalid = binding?.disabledReason !== undefined || binding?.verifiedOk === false;
  const credentialReady = binding?.verifiedOk === true && !credentialInvalid;
  const credentialMissing = selected?.status === "none";
  const reviewTrigger = readiness?.config?.reviewTrigger;
  const botUsername = readiness?.config?.botUsername;
  const credentialText = credentialMissing ? "未找到可用凭证"
    : credentialInvalid ? "凭证验证失败"
      : selected?.status !== "resolved" ? unknown
        : credentialReady ? "上次验证通过" : "已找到绑定，验证状态暂无法确认";
  const ready = connection?.status === "configured" && credentialReady;
  const scope = encodeURIComponent(`project:${projectId}`);

  return (
    <section className="pp-card project-review-readiness" aria-label="首评审就绪">
      <div className="pp-card-head"><h2>首评审就绪</h2></div>
      <dl className="project-readiness-items">
        <div>
          <dt>机器人与 Webhook</dt>
          <dd>{connection?.status === "configured" ? "机器人权限和 Webhook 已就绪"
            : connection?.status === "unknown" || !connection ? unknown : "还有配置待完成"}</dd>
        </div>
        <div>
          <dt>{name} 凭证</dt>
          <dd>{readiness ? credentialText : "检查中…"}</dd>
          {selected?.status === "resolved" && credential && (
            <dd className="pp-note">{binding?.label ? `${binding.label} · ` : ""}来源 {settingSource(credential.source)}</dd>
          )}
          {(credentialMissing || credentialInvalid) && <dd><Link to={`/settings/project?scope=${scope}`}>检查项目凭证</Link></dd>}
        </div>
        <div>
          <dt>审查视图（可选）</dt>
          <dd>{viewEnabled === true ? (viewTiming === "on_open" ? "开启 · 打开时生成" : viewTiming === "immediate" ? "开启 · 立即生成" : "开启")
            : viewEnabled === false ? "关闭" : unknown}</dd>
          {reviewView && knownSource(reviewView)
            && <dd className="pp-note">来源 {settingSource(reviewView.source)}</dd>}
        </div>
        <div>
          <dt>怎么触发评审</dt>
          <dd>{botUsername && reviewTrigger
            ? <>在 GitLab 将 <code>{botUsername}</code> 设为{reviewTrigger === "assignee" ? "经办人" : "评审人"}。</>
            : unknown}</dd>
          <dd className="pp-note">也可在合并请求中评论 <code>/review</code>。</dd>
        </div>
      </dl>
      {ready && connection?.webUrl && (
        <div className="pp-card-foot project-first-review">
          <a className="text-button primary-button" href={`${connection.webUrl.replace(/\/+$/, "")}/-/merge_requests`} rel="noreferrer" target="_blank">
            前往 GitLab 合并请求
          </a>
        </div>
      )}
    </section>
  );
}
