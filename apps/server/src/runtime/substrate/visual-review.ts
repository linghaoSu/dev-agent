import type { GitLabClient } from "@ci-agent/gitlab";
import type { Task } from "@ci-agent/shared";
import { decideReviewVisualVerification, matchVisualVerification, type VisualRules } from "../../review-visual-verification.ts";
import type { TaskStore } from "../../store.ts";

type ReadAccess = Partial<Pick<GitLabClient, "getMergeRequest" | "getIssue" | "listMergeRequestClosesIssuesPage">>;
type Decision = { status: "off" | "unmatched" | "enabled" | "unavailable" | "settings-error"; trigger?: keyof VisualRules };

export async function reviewVisualTrigger(task: Task, rules: VisualRules, gitlab: ReadAccess | undefined, signal: AbortSignal) {
  // Only literal instructions from the user are eligible. Never match the built
  // prompt, environment values, system policy, a skill or a stale webhook body.
  if (task.trigger === "ISSUE_PLANNED_IMPLEMENTATION") {
    if (!rules.issueLabels.length) return;
    if (!task.issue || task.mergeRequest || !gitlab?.getIssue) throw new Error("Visual Issue metadata unavailable");
    const issue = await gitlab.getIssue(task.project.id, task.issue.iid, AbortSignal.any([signal, AbortSignal.timeout(8000)]));
    if (issue.iid !== task.issue.iid || issue.project_id !== task.project.id || issue.state !== "opened" ||
        issue.confidential !== false || !Array.isArray(issue.labels)) throw new Error("Visual Issue scope unavailable");
    return matchVisualVerification(rules, { isMergeRequest: false, issueLabels: issue.labels });
  }
  if (!task.mergeRequest) return;
  const prompt = task.trigger === "SLASH_REVIEW" && task.command?.kind === "review" ? task.command.instruction : undefined;
  const immediate = matchVisualVerification(rules, { isMergeRequest: true, prompt });
  if (immediate || !(rules.mrKeywords.length || rules.mrLabels.length || rules.issueLabels.length)) return immediate;
  const project = task.project.id, iid = task.mergeRequest?.iid;
  if (!iid || !gitlab?.getMergeRequest) throw new Error("Visual review metadata unavailable");
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(8000)]);
  const mr = await gitlab.getMergeRequest(project, iid, bounded);
  if (mr.iid !== iid || mr.state !== "opened" || mr.source_project_id !== project ||
      mr.target_project_id !== project || !task.headSha || (mr.sha ?? mr.diff_refs?.head_sha) !== task.headSha) {
    throw new Error("Visual review source changed");
  }
  const direct = matchVisualVerification(rules, { isMergeRequest: true, mrTitle: mr.title, mrDescription: mr.description, mrLabels: mr.labels });
  if (direct || !rules.issueLabels.length) return direct;
  if (!gitlab.listMergeRequestClosesIssuesPage) throw new Error("Visual review linked issues unavailable");
  // The GitLab bot can see tickets outside this reviewer's project. Do not
  // infer labels from issue references, foreign projects or confidential rows.
  for (let page = 1; page <= 10; page++) {
    const linked = await gitlab.listMergeRequestClosesIssuesPage(project, iid, page, bounded);
    const issueLabels = linked.items.flatMap(issue => issue.project_id === project && issue.confidential === false ? issue.labels ?? [] : []);
    const match = matchVisualVerification(rules, { isMergeRequest: true, issueLabels });
    if (match || !linked.truncated) return match;
  }
  throw new Error("Visual review linked issue page budget exceeded");
}

async function resolveVisualReview(task: Task, store: TaskStore, gitlab: ReadAccess | undefined,
  available: ((task: Task) => boolean) | undefined, signal: AbortSignal): Promise<Decision> {
  try {
    const decision = await decideReviewVisualVerification(store, task.project);
    if (!decision.enabled) return { status: "off" };
    const trigger = await reviewVisualTrigger(task, decision.rules, gitlab, signal);
    if (!trigger) return { status: "unmatched" };
    const probe = { ...task, payload: { ...(task.payload as Record<string, unknown>), substrateVisualVerification: "enabled" } };
    return { trigger, status: available?.(probe) ? "enabled" : "unavailable" };
  } catch {
    signal.throwIfAborted();
    return { status: "settings-error" };
  }
}

// Keep the decision with the claim across Worker recovery. A setting change
// must never swap an in-flight Actor template or restart a verified run.
export async function pinVisualReview(task: Task, owner: string, store: TaskStore, gitlab: ReadAccess | undefined,
  available: ((task: Task) => boolean) | undefined, signal: AbortSignal) {
  if (!["MR_UPDATED_REVIEW", "MR_ASSIGNED_REVIEW", "SLASH_REVIEW", "ISSUE_PLANNED_IMPLEMENTATION"].includes(task.trigger)) return { task };
  let current = task;
  let status = (task.payload as Record<string, unknown> | undefined)?.substrateVisualVerification;
  if (!status) {
    const decision = await resolveVisualReview(task, store, gitlab, available, signal);
    status = decision.status;
    for (const [key, value] of [["substrateVisualVerificationTrigger", decision.trigger], ["substrateVisualVerification", status]] as const) {
      if (!value) continue;
      const saved = await store.setTaskPayloadKeyIfStatus({ id: task.id, status: "RUNNING", liveRunOwner: owner, key, value });
      if (!saved) throw new Error("Visual review lost the task claim");
      current = saved;
    }
    const note = status === "unavailable" ? "已命中视觉验证规则，但当前运行环境不支持浏览器。继续执行任务，页面未验证。"
      : status === "settings-error" ? "无法核实视觉验证设置或关联信息。继续执行任务，页面未验证。" : undefined;
    if (note) await store.addLog(task.id, "system", note);
  }
  const warning = status === "enabled" && available?.(current)
    ? "Report browser verification only when supported by successful browser operations. Mark checks that could not run as unverified."
    : "This review has no browser. Do not claim to have verified the UI visually.";
  return { task: current, warning };
}
