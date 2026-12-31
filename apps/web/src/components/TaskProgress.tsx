import type { ApprovalItem, Task, TaskDetail } from "../api.ts";
import { operationalStatusLabel, taskWaitReason } from "../task-status.ts";
import { isTerminalStatus, requiresNewMrQuestion } from "./shared.ts";
import { useTaskMessages } from "./task-i18n.ts";
import { InlineNotice } from "./ui/inline-notice.tsx";

export type CancelPhase = "sending" | "accepted" | "ignored" | "unknown" | "denied";

export function reportMatchesTask(task: Task) {
  const expected = task.execution?.publishedHeadSha ?? task.headSha;
  return task.reportStatus === "REPORTED"
    && (task.reportableGeneration === undefined || task.reportableGeneration === (task.generation ?? 1))
    && (!task.reportableHeadSha || !expected || task.reportableHeadSha === expected);
}

/** List positive receipts only. A phase transition, log line or socket close cannot confirm a write. */
export function ConfirmedOperations({ detail }: { detail: TaskDetail }) {
  const { locale } = useTaskMessages();
  const en = locale === "en";
  const { task } = detail;
  const confirmed = (action: string, result: string) => detail.auditEvents?.some(event =>
    event.taskId === task.id && event.action === action && event.result === result);
  const effect = task.execution?.effect?.stage;
  const steps = [
    confirmed("runner_auth_checked", "ok") && (en ? "Runner authentication" : "执行器认证"),
    confirmed("container_started", "ok") && (en ? "Container started" : "容器启动"),
    confirmed("container_started", "reused") && (en ? "Container reused" : "容器复用"),
    (task.execution?.runId || task.runnerExecution?.phase === "exited")
      && task.runnerExecution?.phase !== "unconfirmed" && (task.status === "COMPLETED" || task.status === "COMPLETED_WITH_POLICY_VIOLATION")
      && (en ? "Task execution" : "任务执行"),
    (task.execution?.publishedHeadSha || effect === "pushed" || effect === "verified")
      && (en ? "Source branch update" : "源分支推送"),
    reportMatchesTask(task) && (en ? "GitLab report" : "GitLab 回报"),
    detail.session && confirmed("session_open", "opened") && (en ? "Session opened" : "会话开启"),
  ].filter(Boolean);
  return <span>{steps.length ? (en ? "Confirmed · " : "已确认 · ") + steps.join(en ? ", " : "、")
    : (en ? "No completed steps confirmed yet." : "暂无已确认的完成记录。")}</span>;
}

function HistoricalWait({ estimate }: { estimate: NonNullable<TaskDetail["queueWait"]>["estimate"] }) {
  const en = useTaskMessages().locale === "en";
  if (!estimate) return null;
  const { lowMinutes, highMinutes, samples, validation: { earlier, within, later } } = estimate;
  const total = earlier + within + later;
  const range = lowMinutes === 0
    ? (en ? `up to ${highMinutes} min` : `${highMinutes} 分钟内`)
    : (en ? `${lowMinutes}–${highMinutes} min` : `${lowMinutes}–${highMinutes} 分钟`);
  return <span data-testid="queue-wait-estimate">
    <br /><strong>{en ? `Estimated time to first claim · ${range}` : `预计等待领取 · ${range}`}</strong>
    {en ? `Over the preceding 30 days, ${samples} earlier tasks from this project with the same trigger, Agent and comparable waits set the remaining range (10th–90th percentiles). Of ${total} newer tasks, ${earlier} started sooner, ${within} within the range and ${later} later.`
      : `按已等待时长，参考此前 30 天同项目、同触发方式、同 Agent 的 ${samples} 例领取记录，取剩余时间的第 10 至 90 百分位。较新 ${total} 例中，${earlier} 例更早，${within} 例在区间内，${later} 例更晚。`}
  </span>;
}

export function TaskProgress({ task, detail, stale, approval, canCancel, cancelPhase, onObserve, onTerminal }: {
  task: Task;
  detail: TaskDetail | null;
  stale?: boolean;
  approval?: ApprovalItem;
  canCancel?: boolean;
  cancelPhase?: CancelPhase;
  onObserve?: () => void;
  onTerminal?: () => void;
}) {
  const { locale } = useTaskMessages();
  const en = locale === "en";
  const wait = taskWaitReason(task);
  const cancelled = task.status === "CANCELLED";
  const pendingCancel = !isTerminalStatus(task.status) && cancelPhase;
  const checking = task.runnerExecution?.phase === "unconfirmed" || (task.status === "RUNNING" && Boolean(task.errorMessage));
  const pendingReport = task.reportStatus === "SENDING" || task.reportStatus === "RETRY_SCHEDULED"
    || task.reportStatus === "FAILED_FINAL" || (task.reportStatus === "PENDING" && isTerminalStatus(task.status))
    || (task.reportStatus === "REPORTED" && !reportMatchesTask(task));
  const pendingPlan = approval?.approvalStatus === "PENDING" && approval.task.id === task.id &&
    approval.task.project.id === task.project.id && approval.project.id === task.project.id;
  const checkAt = Date.parse(task.processAfter ?? "");
  const observe = onObserve && <button className="text-button" type="button" onClick={onObserve}>
    {en ? "Check status" : "继续观察"}
  </button>;
  if (pendingCancel) {
    const reply = {
      sending: en ? "Requesting cancellation…" : "正在申请取消…",
      accepted: en ? "Cancellation accepted. Checking task status." : "取消已受理，正在核对任务状态。",
      ignored: en ? "The request did not cancel this task." : "本次请求未取消任务。",
      unknown: en ? "Cancellation unconfirmed. Check the task before trying again." : "取消结果待核对，请先查看最新状态。",
      denied: en ? "Your account cannot cancel this task." : "当前账号无法取消此任务。",
    }[pendingCancel];
    return <InlineNotice tone="info" testId="task-cancellation" title={reply} action={pendingCancel !== "sending" && observe}>
      {task.status === "PENDING"
        ? (en ? "At the last check, this task was queued and held no project slot." : "上次核对时，任务仍在排队，未占用项目运行名额。")
        : (en ? "At the last check, this task had been claimed. Any project slot it holds is released after cleanup or when the lease expires."
          : "上次核对时，任务已被领取。如占用项目运行名额，收尾完成或租约到期后才会释放。")}
      {en ? " Runner exit is checked separately." : "执行器退出需另行核对。"}
    </InlineNotice>;
  }
  if (cancelled) {
    const completedAt = Date.parse(task.completedAt ?? "");
    const slot = detail?.projectSlot;
    const state = slot?.state ?? (task.projectSlotHeld ? "held" : undefined);
    const unclaimed = detail && !state && !task.startedAt;
    const [occupancy, timeLabel] = state ? {
      held: en ? ["project slot still held", "Lease expires at"] : ["仍占用项目运行名额", "租约截止时间"],
      released: en ? ["project slot released", "Slot released at"] : ["项目运行名额已释放", "名额释放时间"],
      expired: en ? ["lease expired, project slot no longer held", "Lease expired at"] : ["租约已到期，不再占用项目运行名额", "租约到期时间"],
    }[state] : unclaimed
      ? [en ? "never claimed, no project slot held" : "任务未被领取，未占用项目运行名额"]
      : [en ? "project slot status unknown" : "项目运行名额状态未知"];
    return <InlineNotice tone={stale ? "warning" : "info"} testId="task-cancellation"
      title={(stale ? (en ? "Last known state · " : "上次记录 · ") : "") + operationalStatusLabel(task, locale, slot) + " · " + occupancy}>
      {Number.isFinite(completedAt) && <>{en ? "Cancellation recorded at " : "取消记录时间 "}
        <time dateTime={task.completedAt}>{new Date(completedAt).toLocaleString(locale)}</time> · </>}
      {slot && <>{timeLabel}{" "}
        <time dateTime={slot.at}>{new Date(slot.at).toLocaleString(locale)}</time>
        {slot.state === "held" && (en ? " (cleanup can release it sooner)" : "（收尾完成可提前释放）")} · </>}
      {!unclaimed && (task.runnerExecution?.phase === "exited"
        ? (en ? "The execution has an exit receipt." : "已收到本次执行的退出回执。")
        : (en ? "There is no confirmation of runner exit." : "尚无执行器退出的确认记录。"))}
      {en ? " This task will not rejoin the queue automatically." : " 本任务不会自动重新入队。"}
      {(checking || pendingReport) && (en ? " Unconfirmed writes still need checking." : " 未确认的写入仍待核对。")}
    </InlineNotice>;
  }
  if (stale || checking || pendingReport) {
    const title = stale ? (en ? "Updates interrupted · last known state" : "状态更新中断 · 显示上次记录")
      : checking ? (en ? "Execution needs checking" : "执行状态待核对") : (en ? "GitLab report unconfirmed" : "GitLab 回报待核对");
    return <InlineNotice tone="warning" testId="task-recovery" title={title} action={observe}>
      {detail && <ConfirmedOperations detail={detail} />}
      {en ? " Check unconfirmed writes in GitLab before retrying." : " 未确认的写入请先在 GitLab 核对，避免重复执行。"}
    </InlineNotice>;
  }
  if (pendingPlan) {
    return <InlineNotice tone="info" testId="task-approval" title={en ? "Plan awaiting approval" : "计划等待审批"}>
      {en ? "Check the plan in Approvals." : "请在待审批列表中核对计划。"}
    </InlineNotice>;
  }
  if (wait) {
    return <InlineNotice tone="info" testId="task-wait" title={operationalStatusLabel(task, locale)} action={observe}>
      {wait === "substrate_worker_ready"
        ? (en ? "Waiting for a worker to become available. No start time is confirmed." : "执行器尚未就绪，开始时间未定。")
        : checkAt > Date.now()
          ? (en ? "Scheduled capacity check · " : "计划检查名额 · ") + new Date(checkAt).toLocaleString(locale) +
            (en ? ". Start time is still unknown." : "。实际开始时间未定。")
          : (en ? "Waiting for the scheduler to check project capacity." : "等待调度器重新核对项目名额。")}
      {wait === "project_capacity" && <HistoricalWait estimate={detail?.queueWait?.estimate} />}
      <br />
      {en ? "Keep waiting for automatic checks. " : "继续等待时系统会自动检查。"}
      {canCancel
        ? (en ? "Once cancelled, this task will not rejoin the queue. Scheduling is unavailable. To run later, confirm cancellation and submit a new task when ready."
          : "取消成功后本任务不会重新入队。不支持自动改期。请在确认取消后择时发起新任务，重新排队。")
        : (en ? "Ask an authorized member to cancel or arrange a later run." : "取消或改期请联系有权限的成员。")}
    </InlineNotice>;
  }
  if (onTerminal && detail?.session?.status === "CLOSED") {
    return <InlineNotice tone="info" title={en ? "Session closed" : "会话已关闭"} testId="task-recovery"
      action={<button className="text-button" type="button" onClick={onTerminal}>{en ? "Review recovery options" : "查看恢复选项"}</button>}>
      <ConfirmedOperations detail={detail} />
    </InlineNotice>;
  }
  if (isTerminalStatus(task.status) && requiresNewMrQuestion(task)) {
    return <InlineNotice tone="info">
      {en ? "To ask again, post a new /ask comment on this MR." : "如需再次提问，请在当前 MR 重新发送 /ask。"}
    </InlineNotice>;
  }
  return null;
}
