import { createContext, useContext, useSyncExternalStore } from "react";
import { QUICK_ACCESS_MESSAGES, resolveQuickAccessLocale, type QuickAccessLocale } from "./quick-access-i18n.ts";

export type TaskLocale = QuickAccessLocale;
export const TaskLocaleContext = createContext<TaskLocale>("zh-CN");

type ConsoleLanguage = TaskLocale | "browser";
const languageKey = "ci-agent.consoleLanguage";
let temporaryChoice: ConsoleLanguage | undefined;

function preference(): ConsoleLanguage {
  if (temporaryChoice) return temporaryChoice;
  try {
    const value = window.localStorage.getItem(languageKey);
    if (value === "en" || value === "zh-CN") return value;
  } catch { /* Browser storage can be disabled. */ }
  return "browser";
}

export function changeConsoleLanguage(value: string) {
  if (value !== "browser" && value !== "zh-CN" && value !== "en") return;
  try {
    if (value === "browser") window.localStorage.removeItem(languageKey);
    else window.localStorage.setItem(languageKey, value);
    temporaryChoice = undefined;
  } catch { temporaryChoice = value; }
  // The native storage event only reaches other tabs.
  window.dispatchEvent(new Event(languageKey));
}

function subscribe(onChange: () => void) {
  window.addEventListener("languagechange", onChange);
  window.addEventListener("storage", onChange);
  window.addEventListener(languageKey, onChange);
  return () => {
    window.removeEventListener("languagechange", onChange);
    window.removeEventListener("storage", onChange);
    window.removeEventListener(languageKey, onChange);
  };
}

export function useConsoleLanguage() {
  return useSyncExternalStore(subscribe, preference, () => "browser" as const);
}

// The console follows the viewer. A project's prompt language belongs to the agent.
export function useBrowserTaskLocale(): TaskLocale {
  return useSyncExternalStore(subscribe, () => {
    const choice = preference();
    return choice === "browser" ? resolveQuickAccessLocale(navigator.language) : choice;
  }, () => "zh-CN" as const);
}

const zh = {
  tabs: { overview: "概览", transcript: "运行过程", terminal: "终端", skills: "技能", provenance: "溯源", recording: "录制" },
  tabList: "任务详情视图", parseAlert: "存在未解析候选块",
  queue: "任务队列", back: "返回任务队列", details: "任务详情", noSelection: "未选择任务",
  selectTask: "从左侧列表选择一个任务查看详情。", loading: "正在加载任务详情…",
  runner: "重跑使用的 Runner", runnerHint: "重跑时使用的 Runner；默认沿用原任务",
  runnerUnavailable: "此 Agent 不可用，请选择其他 Agent",
  rerun: "重跑", starting: "触发中", cancel: "取消", summary: "运行摘要",
  retryPreview: "仅复验预览", verifyingPreview: "正在复验",
  model: "模型", credential: "凭证", actor: "触发者", missing: "未记录",
  runtime: {
    generation: "代次", reviewed: "已评审", type: "任务类型", stage: "阶段", stages: "执行阶段",
    authentication: "认证来源", effort: "推理强度", claimExpires: "认领至", report: "回报", approver: "审批者",
    author: "提交身份", sessionUser: "Session 用户", initiator: "触发者", bot: "机器人",
    attempts: "回报次数", reportGeneration: "回报代次", reportHead: "回报 Head",
    created: "创建时间", container: "容器", latestLog: "最新日志", noOutput: "暂无输出",
    openProject: "打开项目", settings: "查看项目设置", project: "项目", gitlabProject: "GitLab 项目",
  },
  review: {
    view: "审查视图", compare: "版本对比", diff: "提交对比", typeInfo: "类型信息", prewarm: "依赖预热",
    viewTrace: "视图任务运行过程", parent: "所属 review 任务", posted: "评审结果已写回 GitLab",
    results: "评审结果", count: (n: number) => `已提取 ${n} 条意见`, empty: "暂无可查看的评审结果。",
    noChanges: "本次评审没有提出修改意见。", details: "运行详情", resources: "相关资源",
    comments: "已提取评论", preview: "已提取评论（预览）", views: "审查视图任务", open: "打开视图", viewTask: "视图任务",
    independent: "视图任务独立运行，可在其详情中单独取消，不影响本次审查。",
  },
  noRecording: "暂无浏览器录制。", expired: "本次录制不可用或已过期。",
  myTerminal: "我的终端会话", sessionOpen: "已打开", sessionClosed: "已关闭", sessionReplaced: "这次会话已结束或已被替换",
  visual: "浏览器视觉验证", off: "未开启", unmatched: "未命中触发规则", settingsError: "不可用 · 无法读取设置或关联信息",
  triggers: { all: "所有 MR", promptKeywords: "Prompt 关键词", mrKeywords: "MR 标题或描述关键词", mrLabels: "MR 标签", issueLabels: "Issue 标签" },
  matched: "命中", unavailable: "运行器缺失", operations: "浏览器操作",
  failed: (n: number) => `失败 ${n} 次`, passed: (n: number) => `成功 ${n} 次`, unknown: (n: number) => `结果未知 ${n} 次`,
  separator: "、", seeRecording: "，详见录制", noOperations: "未执行 · 无浏览器操作记录", waiting: "等待浏览器操作",
  attention: QUICK_ACCESS_MESSAGES["zh-CN"].badges.needsReview,
  plans: "计划审批", noPlans: "没有需要你处理的计划审批。", pending: "待审批",
  actorFilter: "触发人筛选", typeFilter: "类型筛选", projectFilter: "项目筛选", groupBy: "分组方式",
  mine: "我触发的", everyone: "全部人", all: "全部", allProjects: "全部项目", byProject: "按项目", byType: "按类型",
  showOthers: "切换到「全部人」查看其他人触发的待审批", adjustFilters: "调整类型或项目筛选",
  noOwn: "没有你触发的待审批", noMatches: "当前筛选无匹配审批", automatic: "自动触发",
  submitted: (age: string) => `${age}提交`,
  reviewPlan: "Plannotator 审阅", generating: "Plannotator 生成中", planArchive: "计划归档", target: "GitLab 目标",
  archiving: "归档中", archive: "归档并关闭",
  confirmArchive: "归档不会审批或发送反馈，Plannotator 将不再恢复；以后仍可重新生成计划。确认归档？",
};

// Both languages must supply every label and formatter, including accessible names.
const en: typeof zh = {
  tabs: { overview: "Overview", transcript: "Run trace", terminal: "Terminal", skills: "Skills", provenance: "Provenance", recording: "Recordings" },
  tabList: "Task detail tabs", parseAlert: "Unparsed candidate blocks",
  queue: "Task queue", back: "Back to task queue", details: "Task details", noSelection: "No task selected",
  selectTask: "Select a task from the list to see its details.", loading: "Loading task details…",
  runner: "Runner for rerun", runnerHint: "Reruns use the original runner by default.",
  runnerUnavailable: "This Agent is unavailable. Choose another Agent.",
  rerun: "Rerun", starting: "Starting…", cancel: "Cancel", summary: "Run summary",
  retryPreview: "Retry preview only", verifyingPreview: "Verifying…",
  model: "Model", credential: "Credential", actor: "Triggered by", missing: "Not recorded",
  runtime: {
    generation: "Generation", reviewed: "Reviewed", type: "Task type", stage: "Stage", stages: "Execution stages",
    authentication: "Authentication", effort: "Reasoning effort", claimExpires: "Claim expires", report: "Report", approver: "Approver",
    author: "Commit author", sessionUser: "Session user", initiator: "Initiator", bot: "Bot",
    attempts: "Report attempts", reportGeneration: "Report generation", reportHead: "Reported head",
    created: "Created", container: "Container", latestLog: "Latest log", noOutput: "No output yet",
    openProject: "Open project", settings: "Project settings", project: "Project", gitlabProject: "GitLab project",
  },
  review: {
    view: "Review view", compare: "Version comparison", diff: "Commit comparison", typeInfo: "Type information", prewarm: "Dependency prewarm",
    viewTrace: "View task trace", parent: "Parent review task", posted: "Review posted to GitLab",
    results: "Review results", count: (n) => `Comments · ${n}`, empty: "No review results available.",
    noChanges: "No changes requested.", details: "Run details", resources: "Related resources",
    comments: "Extracted comments", preview: "Extracted comments (preview)", views: "Review view tasks", open: "Open view", viewTask: "View task",
    independent: "View tasks run independently. Cancelling one leaves the parent review running.",
  },
  noRecording: "No browser recording.", expired: "This recording is unavailable or has expired.",
  myTerminal: "My terminal session", sessionOpen: "Open", sessionClosed: "Closed", sessionReplaced: "This session has ended or been replaced.",
  visual: "Browser visual verification", off: "Disabled", unmatched: "No matching rule", settingsError: "Unavailable · Could not read settings or linked items",
  triggers: { all: "all MRs", promptKeywords: "prompt keywords", mrKeywords: "MR title or description keywords", mrLabels: "MR labels", issueLabels: "Issue labels" },
  matched: "Matched ", unavailable: "Runner unavailable", operations: "Browser actions",
  failed: (n) => `${n} failed`, passed: (n) => `${n} succeeded`, unknown: (n) => `${n} unknown`,
  separator: ", ", seeRecording: ". See Recordings", noOperations: "Skipped · No browser actions recorded", waiting: "Waiting for browser actions",
  attention: QUICK_ACCESS_MESSAGES.en.badges.needsReview,
  plans: "Plan approvals", noPlans: "No plans need your review.", pending: "Pending approval",
  actorFilter: "Filter by initiator", typeFilter: "Filter by type", projectFilter: "Filter by project", groupBy: "Group by",
  mine: "Mine", everyone: "Everyone", all: "All", allProjects: "All projects", byProject: "By project", byType: "By type",
  showOthers: "Select Everyone to see plans submitted by others.", adjustFilters: "Adjust the type or project filter.",
  noOwn: "No pending plans from you", noMatches: "No matching approvals", automatic: "Automatic",
  submitted: (age) => `Submitted ${age}`,
  reviewPlan: "Review in Plannotator", generating: "Preparing Plannotator", planArchive: "Plan archive", target: "Open in GitLab",
  archiving: "Archiving…", archive: "Archive and close",
  confirmArchive: "Archiving closes Plannotator permanently without approving the plan or sending feedback. You can generate a new plan later. Archive this plan?",
};

export const taskMessages: Record<TaskLocale, typeof zh> = { "zh-CN": zh, en };

export function useTaskMessages() {
  const locale = useContext(TaskLocaleContext);
  return { locale, text: taskMessages[locale] };
}
