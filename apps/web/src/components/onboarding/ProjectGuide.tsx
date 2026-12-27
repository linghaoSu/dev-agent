import { useContext } from "react";
import type { ProjectConnectPreviewItem } from "../../api.ts";
import { TaskLocaleContext } from "../task-i18n.ts";
import { GuideStep, useGuide } from "./Guide.tsx";
import { connectionIssue } from "./checks.ts";

export function DirectoryGuide({ connected, open, retry }: { connected: boolean; open: () => void; retry?: () => void }) {
  const en = useContext(TaskLocaleContext) === "en";
  const guide = useGuide();
  if (!guide) return null;
  if (retry) return <GuideStep stage={2} target=".project-directory-head" access
    title={en ? "Check project access" : "暂时无法读取项目列表"}
    description={en ? "Confirm your GitLab account and retry. If you need access, ask the project maintainer."
      : "核对 GitLab 登录账号后重新读取。需要访问权限时，可向项目维护者申请。"}
    action={[en ? "Try again" : "重新读取", retry]} />;
  return <GuideStep stage={2} align="end" target={connected ? ".project-directory-tools input" : ".project-connect-button"}
    title={en ? "Choose a GitLab project" : "选择一个 GitLab 项目"}
    description={connected
      ? (en ? "Open an existing project to check its connection and effective credentials. To add a different repository, use Connect project."
        : "点击列表中的项目检查接入和生效凭证。如果目标仓库还未接入，请点击「接入项目」。")
      : (en ? "Use Connect project to search repositories you maintain. Check bot access and webhook changes before confirming."
        : "点击「接入项目」，搜索你维护的仓库。确认前可以核对机器人权限和 Webhook 变更。")}
    action={[en ? "Connect project" : "接入项目", open]}
    link={[en ? "My credentials" : "我的凭证", () => guide.visit("credentials")]} access />;
}

export function PickerGuide({ confirming, selected, denied, result, configured, oauthMissing, requestProject }: {
  confirming?: boolean; selected?: number; denied?: boolean; result?: boolean; configured?: boolean; oauthMissing?: boolean;
  requestProject?: string;
}) {
  const en = useContext(TaskLocaleContext) === "en";
  if (oauthMissing) return <GuideStep stage={3} target=".repo-picker .repo-notice" access
    title={en ? "GitLab OAuth is unavailable" : "此部署未启用 GitLab OAuth"}
    description={en ? "Ask the platform administrator to enable GitLab sign-in before connecting a project."
      : "请先联系平台管理员启用 GitLab 登录，再接入项目。"} />;
  if (confirming) return <GuideStep stage={3} target=".repo-confirm[data-guided] .skill-dialog-inner" side="right" align="start"
    title={en ? "Confirm the list yourself" : "确认接入范围"}
    description={en ? "Review every repository, the bot's Developer access and the webhook changes. Only the confirmation button submits these changes."
      : "请逐项核对仓库、机器人的 Developer 权限和 Webhook 变更。只有你点击确认接入或重试后才会提交。"} />;
  if (result) return <GuideStep stage={3} target=".repo-picker .repo-other-results" side="right"
    title={en ? "Check each result" : "逐项查看接入结果"}
    description={en ? "Follow the project link to check first-review readiness. If setup is incomplete, review the errors and retry only the failed projects."
      : "点击目标项目的「检查首评审」。如有未完成项，先检查缺失项和失败原因，仅重试失败项目。"} />;
  if (selected) return <GuideStep stage={3} target=".repo-picker .repo-foot .btn-primary" side="right" align="end"
    title={en ? "Check your selection" : "只接入选中的仓库"}
    description={en ? `Review the ${selected} selected repositories, including other pages. Connecting adds a bot and configures a webhook. You need Maintainer or Owner access.`
      : `已选 ${selected} 个项目，可能含其他页。点击「接入所选项目」核对清单。接入会添加机器人并配置 Webhook，需要 Maintainer 或 Owner 权限。`} />;
  if (configured) return <GuideStep stage={3} target=".repo-picker .repo-existing-project" side="right"
    title={en ? "Already connected" : "项目已接入"}
    description={en ? "Check readiness for the matching project. No need to connect it again." : "点击目标项目的「检查首评审」，无需重复接入。"} />;
  return <GuideStep stage={3} target=".repo-picker #repo-pattern" side="right" access
    project={requestProject} permission={denied && requestProject ? "connect" : undefined}
    title={denied ? (en ? "Project not found?" : "没有找到可接入的项目") : (en ? "Search your projects" : "搜索要接入的项目")}
    description={denied
      ? (en ? "Check your GitLab site and account. Enter a full path or ID to prepare a request for a maintainer, or try the read-only sample."
        : "请核对 GitLab 站点和登录账号。输入完整项目路径或 ID 后可生成接入申请，也可先体验只读示例。")
      : (en ? "Search by path, URL or ID. Select the project you maintain. The search does not change project settings."
        : "输入项目路径、URL 或 ID，勾选你维护的项目。搜索和查看状态不会修改项目。")} />;
}

export function ProjectIntro({ restricted, unavailable, denied }: { restricted: boolean; unavailable?: boolean; denied?: boolean }) {
  const guide = useGuide();
  const en = useContext(TaskLocaleContext) === "en";
  if (!guide) return null;
  if (restricted) return <GuideStep stage={4} target=".pp-page > .pp-tabs, .pp-page > .pp-note" access
    permission={unavailable ? (denied ? "view" : undefined) : guide.page === "binding" ? "binding" : "connect"}
    title={en ? "Check project access" : "核对项目权限"}
    description={en ? "Check the account and path. Ask a maintainer to check setup and grant access. Never share a key."
      : "核对当前账号和项目路径。请维护者检查接入并授予所需权限，无需传递密钥。"}
    action={[en ? "Projects" : "返回项目列表", () => guide.visit("projects")]}
    link={unavailable ? undefined : [en ? "Check an existing review" : "核对已有审查", () => guide.visit("review")]} />;
  return <GuideStep stage={4} target=".pp-tabs a[href$='/connection']"
    title={en ? "Check this project" : "检查这个项目"}
    description={en ? "Open Connection to check the bot, webhook and default Agent. Only maintainers can verify GitLab setup."
      : "请在「接入」页核对机器人、Webhook 和默认 Agent。检测 GitLab 接入状态需要维护权限。"}
    action={[en ? "Check connection" : "检查接入", () => guide.visit("connection")]}
    link={[en ? "Project credentials" : "项目凭证", () => guide.visit("binding")]} />;
}

export function ReadinessGuide({ connection, ready, checkCredential, agent, open, recheck, code, blocked }: {
  connection: ProjectConnectPreviewItem | null; ready: boolean; checkCredential: boolean; agent: string;
  open: boolean; recheck: () => void; code?: string; blocked?: string;
}) {
  const guide = useGuide();
  const en = useContext(TaskLocaleContext) === "en";
  if (!guide) return null;
  if (!open) return <GuideStep stage={4} target=".project-readiness-toggle"
    title={en ? "Open the checklist" : "展开就绪清单"}
    description={en ? "Expand the checklist to see the next step." : "点击「首评审就绪」查看下一步。"} />;
  const issue = connectionIssue(connection, code);
  const back: [string, () => void] = [en ? "Back to projects" : "返回项目列表", () => guide.visit("projects")];
  if (issue === "permission" || issue === "visibility") return <GuideStep stage={4} target=".project-recheck" access
    permission={issue === "permission" ? "connect" : "view"}
    title={en ? "Check access for this project" : "请核对当前项目的访问权限"}
    description={en ? "Confirm your GitLab account and project. A Maintainer can check the connection for you."
      : "请核对项目和当前 GitLab 账号。可将本项目的接入检查转交给 Maintainer。"}
    action={[en ? "Recheck this item" : "只重查此项", recheck]}
    link={issue === "permission" ? [en ? "Check an existing review" : "核对已有审查", () => guide.visit("review")] : back} />;
  if (issue === "identity" || issue === "oauth" || blocked) return <GuideStep stage={4} target=".project-connection-checks" access
    title={en ? "Check deployment settings" : "核对部署与 Agent 配置"}
    description={blocked ?? (en ? "Check the site, OAuth and bot identity before retrying the connection."
      : "请先核对站点、OAuth 和机器人身份，再重新检测。")}
    action={[en ? "Recheck this item" : "只重查此项", recheck]} link={back} />;
  if (connection?.status === "partial" || connection?.status === "unconfigured") {
    return <GuideStep stage={4} target=".project-repair" access
      permission={issue === "bot" ? "bot" : undefined}
      title={en ? "Connection incomplete" : "接入尚未完成"}
      description={en ? "Review missing items. Open the repair dialog and confirm the changes yourself."
        : "先核对缺失项，点击「检查并修复接入」，在确认窗口查看本次变更。"}
      action={[en ? "Recheck this item" : "只重查此项", recheck]} link={back} />;
  }
  if (checkCredential) return <GuideStep stage={4} target=".project-readiness-items a" side="right"
    title={en ? `Check the ${agent} credential` : `检查 ${agent} 凭证`}
    description={en ? "The default Agent has no confirmed usable credential. Check project, group and system routing before adding a new credential."
      : "默认 Agent 暂无验证通过的生效凭证。先检查项目、群组和系统来源，再决定是否添加个人凭证。"}
    action={[en ? "Project credentials" : "检查项目凭证", () => guide.visit("binding")]} />;
  if (ready) return <GuideStep stage={11} target=".project-first-review a" side="left" align="end"
    title={en ? "Ready for a first review" : "四项已确认，去发起首评"}
    description={en ? "Readiness is not a completed review. In GitLab, comment /review on a small draft MR to use model quota and post feedback without changing code. Then check the matching task."
      : "4/4 表示已就绪。在 GitLab 的小型草稿 MR 评论 /review 会使用模型额度并回写审查反馈，不修改代码。随后在队列核对同一 MR 和提交。"}
    action={[en ? "Check task queue" : "去队列核对回执", () => guide.visit("review")]} />;
  return <GuideStep stage={4} target=".project-recheck" access
    title={en ? "Some checks are unconfirmed" : "还有项目状态待确认"}
    description={en ? "Check access and try again. Ask a maintainer to check GitLab setup and the platform administrator to check project routing. Do not share secrets."
      : "核对权限后重新检测。接入状态请联系项目维护者，缺少运行路由请联系平台管理员。无需传递密钥。"}
    action={[en ? "Recheck this item" : "只重查此项", recheck]} link={back} />;
}
