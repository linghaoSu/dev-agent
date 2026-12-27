import type { GitLabClient } from "@ci-agent/gitlab";
import { z } from "zod";
import type { ReviewViewScopeMode, Task } from "@ci-agent/shared";
import { ISSUE_PLANNED_IMPLEMENTATION_LABELS } from "./config.ts";
import { projectGroupChain, resolveReviewView } from "./scope-resolution.ts";
import { isPinnedSubstrateReview } from "./runner-route.ts";
import type { PreferenceSettingsStore } from "./store.ts";

const words = z.array(z.string().trim().min(1).max(128)).max(32).transform(items => [...new Set(items)]);
export const visualRules = z.object({
  all: z.boolean(), promptKeywords: words, mrKeywords: words, mrLabels: words, issueLabels: words,
}).strict();
export type VisualRules = z.infer<typeof visualRules>;
export const visualPatch = z.object({ mode: z.boolean().nullable(), rules: visualRules.nullish() }).strict()
  .refine(value => value.mode !== null || value.rules == null);

export function matchVisualVerification(rules: VisualRules, input: {
  isMergeRequest: boolean; prompt?: string; mrTitle?: string; mrDescription?: string; mrLabels?: string[]; issueLabels?: string[];
}): keyof VisualRules | undefined {
  if (input.isMergeRequest && rules.all) return "all";
  const contains = (text: string | undefined, terms: string[]) => {
    const lower = text?.toLowerCase();
    return terms.some(term => lower?.includes(term.toLowerCase()));
  };
  if (contains(input.prompt, rules.promptKeywords)) return "promptKeywords";
  if (input.isMergeRequest && (contains(input.mrTitle, rules.mrKeywords) || contains(input.mrDescription, rules.mrKeywords))) return "mrKeywords";
  for (const kind of ["mrLabels", "issueLabels"] as const) {
    if (kind === "mrLabels" && !input.isMergeRequest) continue;
    const labels = new Set(input[kind]?.map(label => label.toLowerCase()));
    if (rules[kind].some(label => labels.has(label.toLowerCase()))) return kind;
  }
}

type Layer = { reviewVisualVerification: boolean | null; reviewVisualRules?: VisualRules | null };
export function resolvedRules(system: Layer, groups: Layer[], project?: Layer): VisualRules {
  const source = project && project.reviewVisualVerification !== null ? project
    : groups.find(group => group.reviewVisualVerification !== null) ?? system;
  return source.reviewVisualRules ?? { all: false, promptKeywords: [], mrKeywords: [], mrLabels: [], issueLabels: [] };
}

type Store = Pick<PreferenceSettingsStore, "getSystemSettings" | "getProjectSettings" | "listGroupSettings">;
type Group = { groupPath: string; reviewVisualVerification: boolean | null };
type Project = { projectId: number; reviewVisualVerification: boolean | null };

const mode = (value: boolean | null): ReviewViewScopeMode => value === null ? "inherit" : value ? "on" : "off";

export function visualDecision(system: boolean, groups: Group[], project?: Project) {
  return resolveReviewView({
    deploymentEnabled: true,
    systemMode: system ? "default_on" : "default_off",
    groups: groups.map(group => ({ groupPath: group.groupPath, mode: mode(group.reviewVisualVerification) })),
    ...(project && { project: { projectId: project.projectId, mode: mode(project.reviewVisualVerification) } }),
  });
}

export async function decideReviewVisualVerification(store: Store, project: { id: number; pathWithNamespace: string }) {
  const [system, own, groups] = await Promise.all([
    store.getSystemSettings(), store.getProjectSettings(project.id),
    store.listGroupSettings(projectGroupChain(project.pathWithNamespace)),
  ]);
  return { ...visualDecision(system.reviewVisualVerification, groups, own), rules: resolvedRules(system, groups, own) };
}

function browserOffForTask(task: Task) {
  return (task.command?.kind === "review" && task.command.integration === false) ||
    Boolean(task.id && (task.payload as { reviewBrowserOffTaskId?: string } | undefined)?.reviewBrowserOffTaskId === task.id);
}

// Approved Issue recording has its own deployment policy. Only direct Issue
// work and MR reviews use the scoped visual verification rules.
export function usesVisualVerificationRules(task: Pick<Task, "trigger">) {
  return ["MR_UPDATED_REVIEW", "MR_ASSIGNED_REVIEW", "SLASH_REVIEW", "ISSUE_PLANNED_IMPLEMENTATION"].includes(task.trigger);
}

export function reviewBrowserWasOff(task: Task) {
  if (!usesVisualVerificationRules(task)) return false;
  if (browserOffForTask(task)) return true;
  // Older reviews have only the selected runner's recorded decision.
  if (!task.startedAt) return false;
  const payload = task.payload as { substrateVisualVerification?: unknown; dockerVisualReview?: { status?: unknown } } | undefined;
  const native = isPinnedSubstrateReview(task);
  const status = native ? payload?.substrateVisualVerification : payload?.dockerVisualReview?.status;
  // Docker direct Issues predating the pilot had no browser decision or access.
  if (!native && task.trigger === "ISSUE_PLANNED_IMPLEMENTATION") return status !== "enabled";
  return status === "off" || status === "unmatched";
}

// A task can yield its workspace before reaching either runner. Keep an
// initial opt-out through that wait. Opt-ins still require the live rules.
export async function reviewBrowserOffAtClaim(store: Store, task: Task) {
  if (reviewBrowserWasOff(task)) return true;
  if (task.startedAt || !usesVisualVerificationRules(task)) return false;
  try { return !(await decideReviewVisualVerification(store, task.project)).enabled; }
  catch { return false; } // The normal runner check handles unavailable settings.
}

export type VisualReadAccess = Partial<Pick<GitLabClient, "getMergeRequest" | "getIssue" | "listMergeRequestClosesIssuesPage">>;
type Decision = { status: "off" | "unmatched" | "enabled" | "unavailable" | "settings-error"; trigger?: keyof VisualRules };

async function reviewVisualTrigger(task: Task, rules: VisualRules, gitlab: VisualReadAccess | undefined, signal: AbortSignal, docker: boolean) {
  // Only literal instructions from the user are eligible. Never match the built
  // prompt, environment values, system policy, a skill or a stale webhook body.
  if (task.trigger === "ISSUE_PLANNED_IMPLEMENTATION") {
    if (!rules.issueLabels.length) return;
    if (!task.issue || task.mergeRequest || !gitlab?.getIssue) throw new Error("Visual Issue metadata unavailable");
    const issue = await gitlab.getIssue(task.project.id, task.issue.iid, AbortSignal.any([signal, AbortSignal.timeout(8000)]));
    if (issue.iid !== task.issue.iid || issue.project_id !== task.project.id || issue.state !== "opened" ||
        issue.confidential !== false || !Array.isArray(issue.labels)) throw new Error("Visual Issue scope unavailable");
    if (docker && !issue.labels.some(label => ISSUE_PLANNED_IMPLEMENTATION_LABELS.includes(label.toLowerCase()))) return;
    return matchVisualVerification(rules, { isMergeRequest: false, issueLabels: issue.labels });
  }
  if (!task.mergeRequest) return;
  const prompt = task.trigger === "SLASH_REVIEW" && task.command?.kind === "review" ? task.command.instruction : undefined;
  const immediate = matchVisualVerification(rules, { isMergeRequest: true, prompt });
  // Docker needs a fresh GitLab head even for all-MR or instruction matches.
  if (immediate && !docker) return immediate;
  if (!immediate && !(rules.mrKeywords.length || rules.mrLabels.length || rules.issueLabels.length)) return;
  const project = task.project.id, iid = task.mergeRequest?.iid;
  if (!iid || !gitlab?.getMergeRequest) throw new Error("Visual review metadata unavailable");
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(8000)]);
  const mr = await gitlab.getMergeRequest(project, iid, bounded);
  if (mr.iid !== iid || mr.state !== "opened" || mr.source_project_id !== project ||
      mr.target_project_id !== project || !task.headSha || (mr.sha ?? mr.diff_refs?.head_sha) !== task.headSha) {
    throw new Error("Visual review source changed");
  }
  if (immediate) return immediate;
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

export async function resolveVisualReview(task: Task, store: Store, gitlab: VisualReadAccess | undefined,
  available: (task: Task) => boolean | Promise<boolean>, signal: AbortSignal, docker = false): Promise<Decision> {
  if (browserOffForTask(task)) return { status: "off" };
  try {
    const decision = await decideReviewVisualVerification(store, task.project);
    if (!decision.enabled) return { status: "off" };
    const trigger = await reviewVisualTrigger(task, decision.rules, gitlab, signal, docker);
    if (!trigger) return { status: "unmatched" };
    return { trigger, status: await available(task) ? "enabled" : "unavailable" };
  } catch {
    signal.throwIfAborted();
    return { status: "settings-error" };
  }
}

// Once a browser-specific prompt and execution environment have been prepared
// they cannot be reused as a plain review after permission is withdrawn.
export async function assertReviewBrowserAllowed(...input: Parameters<typeof resolveVisualReview>) {
  const decision = await resolveVisualReview(...input);
  if (decision.status !== "enabled") throw new Error("无法确认当前浏览器验证权限，已停止启动。请重新发起评审。");
}

export function visualReviewNote(status: Decision["status"]) {
  return status === "unavailable" ? "已命中视觉验证规则，但当前运行环境不支持浏览器。继续执行任务，页面未验证。"
    : status === "settings-error" ? "无法核实视觉验证设置或关联信息。继续执行任务，页面未验证。" : undefined;
}
