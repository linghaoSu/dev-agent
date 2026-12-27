import { useContext, useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { confirmReviewReceipt, readReviewEvent, type ReviewEvent, type Task } from "../../api.ts";
import { copyText } from "../../lib/clipboard.ts";
import { credentialSourceLabel } from "../../task-status.ts";
import { TaskLocaleContext } from "../task-i18n.ts";
import { InlineNotice } from "../ui/inline-notice.tsx";
import { GuideStep, useGuide } from "./Guide.tsx";

export function matchesReviewReceipt(task: Task, projectId: string) {
  return String(task.project.id) === projectId && Boolean(task.id && task.mergeRequest?.iid && task.headSha)
    && (task.trigger === "SLASH_REVIEW" || task.trigger === "MR_ASSIGNED_REVIEW" || task.trigger === "MR_UPDATED_REVIEW")
    && task.status === "COMPLETED" && task.reportStatus === "REPORTED"
    && task.reportableHeadSha === task.headSha && task.reportableGeneration === (task.generation ?? 1);
}

// A queue can fall back to its first available row when a task expires. Keep
// the original task identity in the receipt so this never verifies that row.
export function receiptReference(task: Task) {
  if (!/^[a-z0-9_-]{1,128}$/i.test(task.id) || !/^[1-9]\d{0,19}$/.test(task.statusNoteId ?? "")
    || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(task.headSha ?? "")) return;
  return [task.id, task.generation ?? 1, task.headSha, task.statusNoteId].join(".");
}

export function receiptPath(task: Task) {
  const receipt = receiptReference(task);
  if (!receipt || !matchesReviewReceipt(task, String(task.project.id))) return;
  return "/tasks?" + new URLSearchParams({ project: String(task.project.id), task: task.id, receipt });
}

function receiptDescription(task: Task, en: boolean) {
  const source = task.authSource?.source;
  const labels = { explicit: "Explicit", project: "Project", group: "Group", system: "System" };
  const unknown = en ? "Unknown" : "未知";
  const origin = source && Object.hasOwn(labels, source) ? (en ? labels[source] : credentialSourceLabel(source)) : unknown;
  const backend = task.execution?.backend === "docker" ? "Docker" : task.execution?.backend === "substrate" ? "Substrate"
    : task.execution?.backend === "mixed" ? (en ? "Mixed" : "混合") : unknown;
  const ref = "!" + task.mergeRequest!.iid + " · " + task.headSha!.slice(0, 12);
  return en
    ? `${ref} · Generation ${task.generation ?? 1} · GitLab receipt #${task.statusNoteId}. Backend ${backend} · Image version unknown · Credential source ${origin}.`
    : `${ref} · 审查代次 ${task.generation ?? 1} · GitLab 回执 #${task.statusNoteId}。执行端 ${backend} · 镜像版本未知 · 凭证来源 ${origin}。`;
}

function ConfirmReceipt({ task, event, finish, change, en }: {
  task: Task; event?: ReviewEvent; finish?: () => void; change?: () => void; en: boolean;
}) {
  const [state, setState] = useState<"reading" | "matched" | "unconfirmed" | "finishing">("reading");
  const [copied, setCopied] = useState<boolean>();
  useEffect(() => {
    if (state !== "reading" && state !== "finishing") return;
    const controller = new AbortController();
    void confirmReviewReceipt(task, controller.signal, event).catch(() => false).then(result => {
      if (controller.signal.aborted) return;
      if (state === "finishing" && result && finish) finish();
      else setState(result ? "matched" : "unconfirmed");
    });
    return () => controller.abort();
  }, [state, event, task.id, task.project.id, task.mergeRequest?.iid, task.headSha, task.generation, task.statusNoteId]);
  const ref = "!" + task.mergeRequest!.iid + " · " + task.headSha!.slice(0, 12);
  const missing = en ? "The receipt may have expired. Recheck your access, the current commit and the bot's comment. This does not start another review."
    : "回执可能已过期。请重新核对访问权限、当前提交和 MR 中的机器人评论。重新检查不会重复发起审查。";
  const retry = en ? "Check again" : "重新核对";
  const checking = state === "reading" || state === "finishing";
  const matched = state === "matched";
  if (!finish) return <InlineNotice tone={checking ? "info" : matched ? "success" : "warning"}
    action={!checking && <button type="button" className="text-button" onClick={() => setState("reading")}>{retry}</button>}>
    {checking ? (en ? "Checking the GitLab receipt…" : "正在核对 GitLab 回执…") : matched ? receiptDescription(task, en) : missing}
  </InlineNotice>;
  if (checking) return <GuideStep stage={11} target=".detail-panel .panel-head" side="bottom"
    title={en ? "Checking the GitLab reply" : "正在核对 GitLab 回执"} description={ref} />;
  if (!matched) return <GuideStep stage={11} target=".detail-panel .panel-head" side="bottom"
    title={en ? "Review not confirmed yet" : "尚未确认审查结果"}
    description={ref + " · " + missing}
    link={change ? [en ? "Change target" : "更换核对目标", change] : undefined}
    action={[retry, () => setState("reading")]} />;
  const path = receiptPath(task);
  return <GuideStep stage={11} target=".detail-panel .panel-head" side="bottom"
    title={en ? "Review confirmed" : "首评回执已核对"}
    description={(event ? "#note_" + event.noteId + " · " : "") + receiptDescription(task, en) + (copied === false ? "\n" + path : "")}
    link={path ? [copied ? (en ? "Copied" : "已复制") : en ? "Copy receipt path" : "复制回执路径",
      () => void copyText(path).then(setCopied)] : undefined}
    action={[en ? "Recheck and finish" : "复核并完成引导", () => setState("finishing")]} />;
}

export function LinkedReviewReceipt({ task }: { task?: Task }) {
  const [params, setParams] = useSearchParams();
  const en = useContext(TaskLocaleContext) === "en";
  const guide = useGuide();
  const receipt = params.get("receipt");
  if (receipt === null) return null;
  if (task && receiptReference(task) === receipt && matchesReviewReceipt(task, params.get("project") ?? "")) {
    return guide?.page === "review" ? null : <ConfirmReceipt key={receipt} task={task} en={en} />;
  }
  return <InlineNotice tone="warning" action={<button className="text-button" type="button" onClick={() => {
    const next = new URLSearchParams(params);
    next.delete("receipt");
    setParams(next, { replace: true });
  }}>{en ? "Dismiss" : "关闭提示"}</button>}>
    {en ? "Waiting for the original task. If the link expired or your access changed, check the project and request a fresh receipt."
      : "尚未读到原任务。如链接已过期或权限有变化，请重新核对项目并获取最新回执。"}
  </InlineNotice>;
}

export function reviewNoteId(input: string) {
  const digits = /^(?:#note_)?([1-9]\d*)$/.exec(input.trim())?.[1];
  return digits && Number.isSafeInteger(Number(digits)) ? Number(digits) : undefined;
}

function ReviewTarget({ task, projectId, en, finish, back }: {
  task?: Task; projectId: string; en: boolean; finish: () => void; back: () => void;
}) {
  const [params, setParams] = useSearchParams();
  const draft = useRef("");
  const [request, setRequest] = useState<number>();
  const [result, setResult] = useState<Awaited<ReturnType<typeof readReviewEvent>> | "invalid">();
  const [manual, setManual] = useState<string>();
  useEffect(() => {
    if (!request) return;
    const controller = new AbortController();
    void readReviewEvent(Number(projectId), request, controller.signal).catch(() => "missing" as const).then(target => {
      if (controller.signal.aborted) return;
      setRequest(undefined);
      setResult(target);
      if (typeof target !== "string" && target.taskId !== params.get("task")) {
        setParams({ project: projectId, task: target.taskId });
      }
    });
    return () => controller.abort();
  }, [request, projectId]);

  // The queue automatically selects a row, including after an expired deep link.
  // Only a deliberate choice or the exact task resolved from the comment can finish.
  const receipt = task && matchesReviewReceipt(task, projectId) && receiptReference(task);
  const event = typeof result === "object" ? result : undefined;
  if (task && receipt && (manual === receipt || (event && task.trigger === "SLASH_REVIEW" &&
    task.id === event.taskId && task.mergeRequest?.iid === event.mergeRequestIid))) {
    return <ConfirmReceipt key={receipt} task={task} event={event} en={en} finish={finish}
      change={() => { setManual(undefined); setResult(undefined); }} />;
  }
  if (request) return <GuideStep stage={11} target=".queue-panel-head" align="start"
    title={en ? "Checking the comment" : "正在核对评论事件"} description={`#${projectId} · #note_${request}`} />;
  if (event) return <GuideStep stage={11} target=".queue-panel-head" align="start"
    title={en ? "Review task linked" : "已关联审查任务"}
    description={`#note_${event.noteId} · !${event.mergeRequestIid} · ${event.taskId}\n` +
      (en ? "Check this task's progress and its MR reply." : "请查看这条任务的执行状态和 MR 回执。")}
    link={[en ? "Change target" : "更换核对目标", () => setResult(undefined)]}
    action={[en ? "Check again" : "重新核对", () => setRequest(event.noteId)]} />;

  const ref = receipt && task ? "!" + task.mergeRequest!.iid + " · " + task.headSha!.slice(0, 12) + " · " + task.id : "";
  const title = result === "missing" ? (en ? "Comment event unavailable" : "未查到评论事件")
    : result === "unmatched" ? (en ? "No unique review task" : "未找到唯一的审查任务")
      : result === "blocked" ? (en ? "Check the credential binding" : "请检查凭证绑定")
        : result === "invalid" ? (en ? "Check the comment ID" : "请核对评论 ID")
          : (en ? "Find the matching review" : "找到对应的审查任务");
  const description = result === "missing"
    ? (en ? `Check Reporter access to project #${projectId} and the Note event in GitLab Webhooks → Recent events.`
      : `请核对项目 #${projectId} 的 Reporter 权限及 GitLab Webhook 最近投递的 Note 事件。`)
    : result === "unmatched" ? (en ? "Check that this MR comment matched /review and reached the queue."
      : "请核对这条 MR 评论是否匹配 /review 并成功入队。")
    : result === "blocked" ? (en ? "The review was blocked. Check the Agent's effective binding for this project."
      : "审查被拒绝，请核对本项目中 Agent 的生效绑定。")
    : result === "invalid" ? (en ? "Enter a number or #note_ followed by a number." : "请输入数字或 #note_ 加数字。")
    : ref ? (en ? `Enter the comment ID or leave blank to check the selected review ${ref}.` : `输入评论 ID。留空时核对当前任务 ${ref}。`)
    : (en ? "Select the review for your MR and commit, or enter the comment ID. Check webhook deliveries before repeating the command."
      : "选择同一 MR 和提交的审查任务，或输入评论 ID。请先检查 Webhook 投递，避免重复发送指令。");
  return <GuideStep stage={11} target=".queue-panel-head" align="start" title={title} description={description}
    field={{ label: en ? "Project /review comment ID" : "本项目 /review 评论 ID", placeholder: "#note_741",
      value: draft.current, change: value => { draft.current = value; } }}
    action={[en ? "Check target" : "核对目标", () => {
      const value = draft.current.trim();
      if (!value && receipt && !result) { setManual(receipt); return; }
      setManual(undefined);
      const noteId = reviewNoteId(value);
      if (noteId) setRequest(noteId);
      else setResult(value ? "invalid" : undefined);
    }]}
    link={[en ? "Recheck project" : "重新检查项目", back]} />;
}

export function QueueGuide({ accountOpen, openAccount, task }: {
  accountOpen: boolean; openAccount: () => void; task?: Task;
}) {
  const guide = useGuide();
  const en = useContext(TaskLocaleContext) === "en";
  const [params] = useSearchParams();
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
  const receipt = task && receiptReference(task);
  if (task && receipt && matchesReviewReceipt(task, guide.projectId) && params.get("receipt") === receipt) {
    return <ConfirmReceipt key={receipt} task={task} en={en} finish={guide.finish} />;
  }
  if (params.has("receipt")) return null; // The linked receipt notice can dismiss a stale link.
  return <ReviewTarget key={guide.projectId} task={task} projectId={guide.projectId} en={en}
    finish={guide.finish} back={() => guide.visit("connection")} />;
}
