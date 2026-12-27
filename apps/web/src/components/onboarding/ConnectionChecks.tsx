import { useContext, useState } from "react";
import type { ProjectConnectConfig, ProjectConnectPreviewItem } from "../../api.ts";
import { copyText } from "../../lib/clipboard.ts";
import { TaskLocaleContext } from "../task-i18n.ts";
import { connectionIssue, projectHandoff, repairLocations, siteCheck, type SetupIssue } from "./checks.ts";

export function RetrySetupItem({ projectId, issue, retry }: {
  projectId: number; issue: SetupIssue; retry: () => void;
}) {
  const locale = useContext(TaskLocaleContext);
  const en = locale === "en";
  const [copied, setCopied] = useState<boolean>();
  const request = projectHandoff(projectId, issue, locale);
  const subject = issue === "site" || issue === "oauth" ? en ? "Site" : "站点"
    : issue === "credential" ? en ? "Credential" : "凭证"
      : issue === "route" || issue === "settings" ? en ? "Effective settings" : "生效设置"
        : en ? "Project connection" : "项目接入";
  return <div className="pp-card-foot project-item-actions">
    <button className="text-button" type="button" onClick={retry} data-testid="retry-setup-item">
      {en ? "Recheck this item" : "只重查此项"} · {subject}</button>
    <details>
      <summary>{en ? "Hand off this step" : "转交缺项"}</summary>
      <p className="pp-note">{en ? "The recipient must sign in with their own account." : "接手人需使用本人的 GitLab 账号和权限。"}</p>
      <p data-testid="setup-handoff">{request}</p>
      <button type="button" className="text-button" onClick={() => void copyText(request).then(setCopied)}>
        {copied === undefined ? en ? "Copy instructions" : "复制转交说明" : copied ? en ? "Copied" : "已复制"
          : en ? "Select the text to copy" : "请手动复制"}</button>
    </details>
  </div>;
}

export function OAuthHelp() {
  const en = useContext(TaskLocaleContext) === "en";
  return <details className="pp-note">
    <summary>{en ? "OAuth redirect error?" : "登录时提示回调地址不符？"}</summary>
    <p>{en ? "Start from the public console address. Ask an administrator to compare the application's GitLab Redirect URI with the public origin plus "
      : "请从控制台的公开地址重新登录。请管理员核对 GitLab 应用的 Redirect URI，应为部署公开地址的协议、主机和端口加 "}
      <code>/api/auth/gitlab/callback</code>{en ? ". Check the reverse proxy if these differ." : "。如有差异，请同时检查反向代理。"}</p>
  </details>;
}

export function ConnectionChecks({ config, connection, code }: {
  config?: ProjectConnectConfig; connection?: ProjectConnectPreviewItem | null; code?: string;
}) {
  const en = useContext(TaskLocaleContext) === "en";
  const site = siteCheck(config, typeof window === "undefined" ? "" : window.location.origin);
  const issue = connectionIssue(connection, code);
  const locations = repairLocations(config, connection);
  const botAccess = connection && connection.status !== "unknown";
  const missingHook = connection?.missing.some(item => item !== "bot_access");
  return <details className="project-connection-checks" open={site?.originDiffers || Boolean(issue && issue !== "unconfirmed")}>
    <summary>{en ? "Check site, bot and delivery" : "核对站点、机器人与投递"}</summary>
    <dl className="project-readiness-items">
      <div>
        <dt>GitLab · OAuth</dt>
        <dd>{config?.gitlabUrl || (en ? "Site unconfirmed" : "站点暂无法确认")}</dd>
        <dd>{!config ? (en ? "Could not read the deployment settings. Check access and retry." : "暂时无法读取部署配置，请核对权限并重试。")
          : !config.oauthEnabled ? (en ? "Ask the deployment administrator to enable GitLab OAuth." : "请联系部署管理员启用 GitLab OAuth。")
            : <>{site?.originDiffers && <strong>{en ? "The current origin differs from the public console. " : "当前入口与部署公开地址不同。"}</strong>}
              {en ? "If sign-in reports a redirect mismatch, check the GitLab application's Redirect URI against the public callback address."
                : "若登录提示回调地址不符，请在 GitLab 应用中逐字核对 Redirect URI 与部署公开地址生成的回调地址。"}
              {site && <code>{site.callback}</code>}</>}</dd>
        {locations?.oauth && <dd><a target="_blank" rel="noreferrer" href={locations.oauth}>
          {en ? "Check personal GitLab OAuth applications" : "核对 GitLab 个人 OAuth 应用"}</a>
          {en ? " For a group or instance application, contact its administrator." : " 若为群组或实例应用，请由对应管理员核对。"}</dd>}
      </div>
      <div>
        <dt>{en ? "Review bot" : "审查机器人"} {config?.botUsername && "@" + config.botUsername}</dt>
        <dd>{issue === "identity" ? (en ? "An administrator must check the bot identity, token validity and API scope before retrying."
          : "机器人身份或授权检查未通过。请管理员核对账号、令牌有效期和 API 权限，再重新检测。")
          : issue === "permission" ? (en ? "Ask a Maintainer to check project access." : "请由项目 Maintainer 检查接入状态。")
            : !botAccess ? (en ? "Access unconfirmed. Retry after checking project membership." : "机器人权限暂无法确认。请检查项目成员权限后重新检测。")
              : issue === "bot" ? (en ? "Give the bot Developer access in GitLab project members, or use the connection repair action."
                : "机器人缺少 Developer 权限。请在 GitLab 项目成员中补齐，或通过「检查并修复接入」处理。")
                : (en ? "Developer access confirmed." : "已确认具备 Developer 或更高权限。")}</dd>
        {locations?.members && issue === "bot" && <dd><a target="_blank" rel="noreferrer" href={locations.members}>
          {en ? "Open GitLab project members" : "打开 GitLab 项目成员"}</a></dd>}
      </div>
      <div>
        <dt>Webhook</dt>
        {config?.webhookUrl && <dd><code>{config.webhookUrl}</code></dd>}
        {missingHook && <dd>{en ? "Configuration incomplete. Repair the missing webhook or events above." : "配置尚未完成。请修复上方标出的 Webhook 或缺失事件。"}</dd>}
        {locations?.hooks && <dd><a target="_blank" rel="noreferrer" href={locations.hooks}>
          {en ? "Open GitLab Webhooks" : "打开 GitLab Webhooks"}</a></dd>}
        <dd>{en ? "No task after /review? Check GitLab → Settings → Webhooks → Recent events for a Note event and the response. If absent, check enabled events and delivery. For failed requests, check network access and the webhook secret before retrying."
          : "评论 /review 后未收到任务？在 GitLab「设置 → Webhooks → 最近事件」核对 Note 事件和返回码。没有投递时检查事件订阅及启用状态，投递失败时检查网络与密钥配置。请先核对再重试。"}</dd>
      </div>
    </dl>
  </details>;
}
