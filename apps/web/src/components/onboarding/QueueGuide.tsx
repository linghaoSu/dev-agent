import { useContext } from "react";
import type { Task } from "../../api.ts";
import { TaskLocaleContext } from "../task-i18n.ts";
import { GuideStep, useGuide } from "./Guide.tsx";

export function matchesReviewReceipt(task: Task, projectId: string) {
  return String(task.project.id) === projectId && Boolean(task.id && task.mergeRequest?.iid && task.headSha)
    && (task.trigger === "SLASH_REVIEW" || task.trigger === "MR_ASSIGNED_REVIEW" || task.trigger === "MR_UPDATED_REVIEW")
    && task.status === "COMPLETED" && task.reportStatus === "REPORTED"
    && task.reportableHeadSha === task.headSha && task.reportableGeneration === (task.generation ?? 1);
}

export function QueueGuide({ accountOpen, openAccount, task }: {
  accountOpen: boolean; openAccount: () => void; task?: Task;
}) {
  const guide = useGuide();
  const en = useContext(TaskLocaleContext) === "en";
  if (!guide) return null;
  if (guide.page === "start") {
    if (accountOpen) return <GuideStep stage={5} target="#account-links a[href='/settings/credentials']" side="left" align="start"
      title={en ? "Open your credentials" : "从个人菜单进入「凭证」"}
      description={en ? "GitLab sign-in identifies you and your project permissions. Manage the model credentials used by Agents here."
        : "GitLab 登录用于识别身份和项目权限。在「凭证」中管理供 Agent 运行的模型授权。"}
      action={[en ? "My credentials" : "查看我的凭证", () => guide.visit("credentials")]} />;
    return <GuideStep stage={1} target=".sidebar a[href^='/projects']" side="right" align="start"
      title={en ? "Find your project" : "先找到你的项目"}
      description={en ? "Open Projects to connect a GitLab repository you maintain. Already connected? You can go directly to your model credentials."
        : "点击「项目」，接入你维护的 GitLab 仓库。如果项目已经接入，也可以直接检查模型凭证。"}
      action={[en ? "Open projects" : "打开项目", () => guide.visit("projects")]}
      link={[en ? "Set up credentials first" : "已有项目，先接入凭证", openAccount]} />;
  }
  if (guide.page !== "review" || !guide.projectId) return null;
  if (task && matchesReviewReceipt(task, guide.projectId)) {
    const ref = `${task.project.pathWithNamespace} !${task.mergeRequest!.iid} · ${task.headSha!.slice(0, 12)} · ${task.id}`;
    return <GuideStep stage={11} target=".detail-panel .panel-head" side="bottom"
      title={en ? "Check the review receipt" : "核对审查回执"}
      description={en ? `The selected review reports a successful writeback. Check the MR, commit and task against GitLab feedback before finishing. ${ref}`
        : `所选审查已回报。请核对 GitLab 上的反馈、合并请求、提交和任务是否一致。\n${ref}`}
      action={[en ? "I checked the MR" : "已核对，结束引导", guide.finish]} />;
  }
  return <GuideStep stage={11} target=".queue-panel-head" align="start"
    title={en ? "Find the matching review" : "找到对应的审查任务"}
    description={en ? "Select the review for your MR and commit. Wait for a successful report. If no task arrives, check webhook deliveries and project routing before repeating the command."
      : "选择同一 MR 和提交的审查任务，等待回写成功。未收到任务时，先检查 Webhook 事件、投递记录及项目路由，避免重复发送指令。"}
    link={[en ? "Recheck project" : "重新检查项目", () => guide.visit("connection")]} />;
}
