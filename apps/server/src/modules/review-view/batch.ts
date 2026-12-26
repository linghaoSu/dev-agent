import { z } from "zod";

import type {
  DiffSnapshot,
  NormalizedReviewView,
  NormalizedUnit,
  ReviewGroup,
  ValidationIssue,
  ValidationReport,
  VerifiedEvidence,
} from "@ci-agent/shared";
import { hunkLines, reviewModelFailureMessages } from "@ci-agent/shared";

import {
  fitChars,
  REVIEW_VIEW_LIMITS,
  serverReviewUnit,
  type ReviewViewNormalizeResult,
} from "./normalize.ts";

/**
 * The pure half of batched review view generation
 * (docs/design/review-view-design.md §13.2): deciding whether an MR needs
 * batches, the planning round's input and its V11 validation, the
 * deterministic fallbacks, the per-group diff scope, and merging the groups'
 * normalized results into one view. The rounds themselves run in
 * `modules/review-view/run.ts`.
 *
 * Group ids are the server's: groups are renumbered g1…gN in their final
 * order, whatever ids the planning answer used.
 */

/** One organizing round's budget (§13.1), non-generated hunks only. */
export interface ReviewViewBudget {
  maxChangedLines: number;
  maxFiles: number;
}

export interface PlannedGroup {
  /** ≤ 40 chars. */
  title: string;
  /** ≤ 200 chars; may be empty. */
  summary: string;
  /** Non-generated hunks, in diff order. */
  hunkIds: string[];
  /** Server fallback groups: 「其他改动」 and the directory groups of a failed plan. */
  synthetic?: true;
  /**
   * §18.13.2: the group's id in the plan answer (a baseline group's id for a §16
   * incremental group), and the groups to read before it by those ids. Pieces
   * of a split group share both; the merge resolves them to final group ids.
   */
  planId?: string;
  dependsOn?: string[];
}

/**
 * §16.3 / §18.13.2: in the small plan round of an incremental view, the groups
 * carried from the baseline are listed as `existing.<baseline group id>`, and the
 * new plan's own ids (which restart at g1) become `new.<id>`. A carried group's
 * plan id is its baseline id, so a new group may depend on it.
 */
export const EXISTING_GROUP_PREFIX = "existing.";

export function existingGroupId(baselineGroupId: string): string {
  return `${EXISTING_GROUP_PREFIX}${baselineGroupId}`;
}

export function namespaceNewGroup(group: PlannedGroup): PlannedGroup {
  const own = (id: string) => (id.startsWith(EXISTING_GROUP_PREFIX) ? id.slice(EXISTING_GROUP_PREFIX.length) : `new.${id}`);
  return {
    ...group,
    ...(group.planId ? { planId: `new.${group.planId}` } : {}),
    ...(group.dependsOn ? { dependsOn: group.dependsOn.map(own) } : {}),
  };
}

export interface ReviewViewPlan {
  /** The whole MR's title and summary, when the planning answer gave them. */
  batch?: { title: string; summary: string };
  /** §15.2: the whole MR's intent and why it is split this way, when the planning answer gave them. */
  intent?: string;
  splitRationale?: string;
  groups: PlannedGroup[];
  /** V11 issues; paths are relative to the planning answer ("groups[2].hunkIds"). */
  repairs: ValidationIssue[];
  warnings: ValidationIssue[];
  /** Set when the planning round produced nothing usable and the groups come from directories. */
  fallbackReason?: string;
}

interface CodeHunk {
  hunkId: string;
  fileId: string;
  path: string;
  changedLines: number;
}

/** Non-generated hunks in diff order: what the agent organizes. */
function codeHunksOf(diff: DiffSnapshot): CodeHunk[] {
  return diff.files
    .filter((file) => !file.generated)
    .flatMap((file) => file.hunks.map((hunk) => ({
      hunkId: hunk.hunkId,
      fileId: file.fileId,
      path: file.newPath ?? file.oldPath ?? file.fileId,
      changedLines: hunkLines(hunk).filter((line) => line.kind !== "context").length,
    })));
}

/** §13.1 scale of the non-generated part: the files that have hunks, and their added + deleted lines. */
export function reviewViewScale(diff: DiffSnapshot): { changedLines: number; files: number } {
  const files = diff.files.filter((file) => !file.generated && file.hunks.length > 0);
  return {
    files: files.length,
    changedLines: files.reduce((sum, file) => sum + file.additions + file.deletions, 0),
  };
}

/** §13.2: batches only when the non-generated part exceeds one round's budget. */
export function needsBatching(diff: DiffSnapshot, budget: ReviewViewBudget): boolean {
  const scale = reviewViewScale(diff);
  return scale.changedLines > budget.maxChangedLines || scale.files > budget.maxFiles;
}

// ---------------------------------------------------------------------------
// Planning round input
// ---------------------------------------------------------------------------

export interface PlanManifestContext {
  findings: Array<{ index: number; title?: string; category?: string; severity?: string; location?: { path: string; line: number } }>;
  issues: Array<{ iid: number; title: string }>;
  /** §16.3 small planning round: the groups the rest of the MR is already organized in. */
  existingGroups?: Array<{ groupId?: string; title: string; summary: string }>;
  /**
   * §18.5 ②: hunk `from` uses what hunk `to` adds or changes, by the head's
   * code index (cross-file links only, strongest first, capped).
   */
  codeLinks?: Array<{ from: string; to: string; via: string }>;
}

/** `plan-manifest.json`: structure only, never a line of code. */
export function planManifestOf(diff: DiffSnapshot, context: PlanManifestContext, budget: ReviewViewBudget) {
  const scale = reviewViewScale(diff);
  return {
    baseSha: diff.baseSha,
    headSha: diff.headSha,
    budget: { changedLines: budget.maxChangedLines, files: budget.maxFiles },
    totals: { ...scale, hunks: codeHunksOf(diff).length },
    files: diff.files.filter((file) => !file.generated && file.hunks.length > 0).map((file) => ({
      fileId: file.fileId,
      oldPath: file.oldPath,
      newPath: file.newPath,
      change: file.change,
      additions: file.additions,
      deletions: file.deletions,
      hunks: file.hunks.map((hunk) => ({
        hunkId: hunk.hunkId,
        oldStart: hunk.oldStart,
        oldLines: hunk.oldLines,
        newStart: hunk.newStart,
        newLines: hunk.newLines,
        header: hunk.header,
        changedLines: hunkLines(hunk).filter((line) => line.kind !== "context").length,
        ...(hunk.trivia ? { trivia: hunk.trivia } : {}),
        ...(hunk.wrap ? { wrap: hunk.wrap } : {}),
      })),
    })),
    findings: context.findings.map((finding) => ({
      index: finding.index,
      ...(finding.title ? { title: finding.title } : {}),
      ...(finding.category ? { category: finding.category } : {}),
      ...(finding.severity ? { severity: finding.severity } : {}),
      ...(finding.location ? { path: finding.location.path, line: finding.location.line } : {}),
    })),
    issues: context.issues.map((issue) => ({ iid: issue.iid, title: issue.title })),
    ...(context.existingGroups ? { existingGroups: context.existingGroups } : {}),
    ...(context.codeLinks?.length ? { codeLinks: context.codeLinks } : {}),
  };
}

// ---------------------------------------------------------------------------
// Planning round answer: V11
// ---------------------------------------------------------------------------

const idList = z.array(z.string()).nullish().transform((value) => value ?? []);

const planSchema = z.object({
  batch: z.object({ title: z.string(), summary: z.string() }).nullish().transform((value) => value ?? undefined),
  intent: z.string().nullish().transform((value) => value ?? undefined),
  splitRationale: z.string().nullish().transform((value) => value ?? undefined),
  groups: z.array(z.object({
    groupId: z.string().nullish(),
    title: z.string(),
    summary: z.string().nullish().transform((value) => value ?? ""),
    fileIds: idList,
    hunkIds: idList,
    dependsOn: idList,
  })),
});

/** The planning JSON in an agent's final message: the whole message, or the last object carrying `groups`. */
export function reviewViewPlanTextOf(text: string): string | undefined {
  const trimmed = text.trim();
  for (let start = trimmed.lastIndexOf("{"); start >= 0; start = start === 0 ? -1 : trimmed.lastIndexOf("{", start - 1)) {
    const candidate = trimmed.slice(start);
    if (!candidate.endsWith("}") || !candidate.includes("groups")) {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) && "groups" in parsed) {
        return candidate;
      }
    } catch {
      // Not the object yet: keep widening.
    }
  }
  return undefined;
}

/**
 * V11 on the planning answer. Every non-generated hunk ends up in exactly one
 * group: unknown and generated ids are dropped, a repeated hunk stays with
 * the first group, groups left empty disappear, and whatever the plan left
 * out goes to 「其他改动」 grouped by directory. Groups over the budget are
 * cut in file order. An answer that cannot be read, or that names no hunk at
 * all, falls back to grouping by top-level directory — planning never fails
 * the view.
 */
export function planReviewViewGroups(
  answer: string | undefined,
  diff: DiffSnapshot,
  budget: ReviewViewBudget,
  roundFailure?: string,
): ReviewViewPlan {
  const hunks = codeHunksOf(diff);
  const fallback = (reason: string): ReviewViewPlan => {
    const split = splitToBudget(directoryGroups(hunks, "plan_failed"), hunks, budget);
    return {
      groups: split.groups,
      repairs: [{ rule: "V11.plan_failed", path: "", message: `规划轮失败（${reason}），已按顶层目录分组。` }, ...split.repairs],
      warnings: [],
      fallbackReason: reason,
    };
  };
  if (roundFailure) {
    return fallback(roundFailure);
  }
  const text = answer === undefined ? undefined : reviewViewPlanTextOf(answer);
  if (text === undefined) {
    return fallback("最终消息里找不到分组 JSON");
  }
  const parsed = planSchema.safeParse(JSON.parse(text));
  if (!parsed.success) {
    return fallback(`分组 JSON 不符合约定：${parsed.error.issues[0]?.message ?? "结构错误"}`);
  }

  const repairs: ValidationIssue[] = [];
  const byId = new Map(hunks.map((hunk) => [hunk.hunkId, hunk]));
  const order = new Map(hunks.map((hunk, index) => [hunk.hunkId, index]));
  const filesById = new Map(diff.files.map((file) => [file.fileId, file]));
  const assigned = new Set<string>();
  const groups: PlannedGroup[] = [];

  parsed.data.groups.forEach((raw, groupIndex) => {
    const at = `groups[${groupIndex}]`;
    const claimed: string[] = [];
    raw.fileIds.forEach((fileId) => {
      const file = filesById.get(fileId);
      if (!file) {
        repairs.push({ rule: "V11.unknown_file", path: `${at}.fileIds`, message: `分组「${raw.title}」引用了不存在的文件 ${fileId}，已忽略。` });
      } else if (file.generated) {
        repairs.push({ rule: "V11.generated_file", path: `${at}.fileIds`, message: `文件 ${fileId} 是生成文件，由服务端归入「生成文件」，已从分组「${raw.title}」中移除。` });
      } else {
        claimed.push(...file.hunks.map((hunk) => hunk.hunkId));
      }
    });
    raw.hunkIds.forEach((hunkId) => {
      if (byId.has(hunkId)) {
        claimed.push(hunkId);
        return;
      }
      const generated = diff.files.some((file) => file.generated && file.hunks.some((hunk) => hunk.hunkId === hunkId));
      repairs.push(generated
        ? { rule: "V11.generated_hunk", path: `${at}.hunkIds`, message: `hunk ${hunkId} 属于生成文件，由服务端归入「生成文件」，已从分组「${raw.title}」中移除。` }
        : { rule: "V11.unknown_hunk", path: `${at}.hunkIds`, message: `分组「${raw.title}」引用了不存在的 hunk ${hunkId}，已忽略。` });
    });
    const own: string[] = [];
    for (const hunkId of claimed) {
      if (own.includes(hunkId)) {
        continue;
      }
      if (assigned.has(hunkId)) {
        repairs.push({ rule: "V11.duplicate_hunk", path: at, message: `hunk ${hunkId} 已属于前面的分组，已从分组「${raw.title}」中移除。` });
        continue;
      }
      assigned.add(hunkId);
      own.push(hunkId);
    }
    if (own.length === 0) {
      repairs.push({ rule: "V11.empty_group", path: at, message: `分组「${raw.title}」没有有效的 hunk，已删除。` });
      return;
    }
    groups.push({
      title: clampPlanText(raw.title, REVIEW_VIEW_LIMITS.groupTitle, `${at}.title`, repairs) || `第 ${groupIndex + 1} 组`,
      summary: clampPlanText(raw.summary, REVIEW_VIEW_LIMITS.groupSummary, `${at}.summary`, repairs),
      hunkIds: own.sort((left, right) => order.get(left)! - order.get(right)!),
      planId: raw.groupId?.trim() || `g${groupIndex + 1}`,
      ...(raw.dependsOn.length ? { dependsOn: raw.dependsOn } : {}),
    });
  });

  if (groups.length === 0) {
    return fallback("没有任何有效分组");
  }
  const unassigned = hunks.filter((hunk) => !assigned.has(hunk.hunkId));
  if (unassigned.length > 0) {
    const leftovers = directoryGroups(unassigned, "unassigned");
    repairs.push({
      rule: "V11.unassigned",
      path: "groups",
      message: `${unassigned.length} 个 hunk 没有分配到任何分组，已按目录归入兜底组${leftovers.map((group) => `「${group.title}」`).join("")}。`,
    });
    groups.push(...leftovers);
  }
  const split = splitToBudget(groups, hunks, budget);
  repairs.push(...split.repairs);
  const batch = parsed.data.batch
    ? {
        title: clampPlanText(parsed.data.batch.title, REVIEW_VIEW_LIMITS.batchTitle, "batch.title", repairs),
        summary: clampPlanText(parsed.data.batch.summary, REVIEW_VIEW_LIMITS.batchSummary, "batch.summary", repairs),
      }
    : undefined;
  const intent = parsed.data.intent?.trim()
    ? clampPlanText(parsed.data.intent, REVIEW_VIEW_LIMITS.intent, "intent", repairs)
    : undefined;
  const splitRationale = parsed.data.splitRationale?.trim()
    ? clampPlanText(parsed.data.splitRationale, REVIEW_VIEW_LIMITS.splitRationale, "splitRationale", repairs)
    : undefined;
  return {
    ...(batch ? { batch } : {}),
    ...(intent ? { intent } : {}),
    ...(splitRationale ? { splitRationale } : {}),
    groups: split.groups,
    repairs,
    warnings: [],
  };
}

function clampPlanText(value: string, max: number, path: string, repairs: ValidationIssue[]): string {
  const trimmed = value.trim();
  const fitted = fitChars(trimmed, max);
  if (fitted !== trimmed) {
    repairs.push({ rule: "V11.len", path, message: `文本有 ${[...trimmed].length} 字，超过 ${max} 字上限，已截断。` });
  }
  return fitted;
}

const ROOT_DIRECTORY = "根目录";

function topDirectory(path: string): string {
  const slash = path.indexOf("/");
  return slash < 0 ? ROOT_DIRECTORY : path.slice(0, slash);
}

/**
 * Deterministic groups by top-level directory, in diff order (the diff is
 * sorted by path). `plan_failed` names them after the directory;
 * `unassigned` is 「其他改动」, qualified by directory when there are several.
 */
function directoryGroups(hunks: CodeHunk[], kind: "plan_failed" | "unassigned"): PlannedGroup[] {
  const byDirectory = new Map<string, string[]>();
  for (const hunk of hunks) {
    const directory = topDirectory(hunk.path);
    byDirectory.set(directory, [...(byDirectory.get(directory) ?? []), hunk.hunkId]);
  }
  const several = byDirectory.size > 1;
  return [...byDirectory.entries()].map(([directory, hunkIds]): PlannedGroup => {
    const label = directory === ROOT_DIRECTORY ? ROOT_DIRECTORY : `${directory}/`;
    return {
      title: fitChars(
        kind === "plan_failed" ? label : several ? `其他改动：${label}` : "其他改动",
        REVIEW_VIEW_LIMITS.groupTitle,
      ),
      summary: kind === "plan_failed"
        ? `规划轮没有给出可用的分组，按目录 ${label} 归在一起的改动。`
        : `规划轮没有分配到任何分组的改动${several ? `（${label}）` : ""}。`,
      hunkIds,
      synthetic: true,
    };
  });
}

/**
 * V11 budget: a group over one round's budget is cut in file (diff) order at
 * hunk boundaries. The first part keeps the title; later parts are marked
 * 「（续）」, numbered from the third part on.
 */
function splitToBudget(
  groups: PlannedGroup[],
  hunks: CodeHunk[],
  budget: ReviewViewBudget,
): { groups: PlannedGroup[]; repairs: ValidationIssue[] } {
  const byId = new Map(hunks.map((hunk) => [hunk.hunkId, hunk]));
  const repairs: ValidationIssue[] = [];
  const result: PlannedGroup[] = [];
  groups.forEach((group, groupIndex) => {
    const parts: string[][] = [];
    let current: string[] = [];
    let lines = 0;
    let files = new Set<string>();
    for (const hunkId of group.hunkIds) {
      const hunk = byId.get(hunkId)!;
      const newFile = !files.has(hunk.fileId);
      const over = lines + hunk.changedLines > budget.maxChangedLines || (newFile && files.size + 1 > budget.maxFiles);
      if (current.length > 0 && over) {
        parts.push(current);
        current = [];
        lines = 0;
        files = new Set();
      }
      current.push(hunkId);
      lines += hunk.changedLines;
      files.add(hunk.fileId);
    }
    parts.push(current);
    if (parts.length > 1) {
      repairs.push({
        rule: "V11.split",
        path: `groups[${groupIndex}]`,
        message: `分组「${group.title}」超出单轮预算（${budget.maxChangedLines} 行 / ${budget.maxFiles} 个文件），已按文件顺序切成 ${parts.length} 组。`,
      });
    }
    parts.forEach((hunkIds, partIndex) => {
      const suffix = partIndex === 0 ? "" : partIndex === 1 ? "（续）" : `（续 ${partIndex}）`;
      result.push({
        ...group,
        title: suffix ? `${fitChars(group.title, REVIEW_VIEW_LIMITS.groupTitle - [...suffix].length)}${suffix}` : group.title,
        hunkIds,
      });
    });
  });
  return { groups: result, repairs };
}

// ---------------------------------------------------------------------------
// Unit rounds
// ---------------------------------------------------------------------------

/** The snapshot cut down to one group's hunks: what its `diff-manifest.json` is written from. */
export function groupDiffOf(diff: DiffSnapshot, hunkIds: readonly string[]): DiffSnapshot {
  const scope = new Set(hunkIds);
  return {
    ...diff,
    files: diff.files
      .map((file) => ({ ...file, hunks: file.hunks.filter((hunk) => scope.has(hunk.hunkId)) }))
      .filter((file) => file.hunks.length > 0),
  };
}

export interface ReviewViewGroupOutcome {
  group: PlannedGroup;
  /** The group's normalized answer (READY or FAILED); absent when its round failed or did not run. */
  result?: ReviewViewNormalizeResult;
  /** Why the round itself failed (runner error, no answer). */
  failure?: string;
  /**
   * §16.3: units carried from the baseline view, normalized on this head.
   * Their ids ("k.u3", "k.e2") never collide with a round's ("u1", "e1").
   */
  carried?: ReviewViewNormalizeResult;
  /** §16.3: the hunks the round organized; `group.hunkIds` when absent, empty when the group was carried whole. */
  roundHunkIds?: string[];
  /**
   * §17.1: the group's round has not finished. Only in the partial content
   * published while the view is GENERATING: the group is `pending` and one
   * placeholder unit covers its hunks.
   */
  pending?: true;
}

/** Title of the server's group for generated files, placed last (§13.2). */
export const GENERATED_GROUP_TITLE = "生成文件";
const GENERATED_GROUP_SUMMARY = "服务端判定为生成文件的改动，不交给 agent 整理。";

/**
 * Merges the groups' views into one (§13.2): unit, evidence, conflict and
 * suggestion item ids get the group prefix (`g2.u1`, `g2.e3`, `g2.c1`,
 * `g2.u1.s1`) so every reference inside a group still resolves, and each
 * group's ValidationReport paths get `groups[n].`. A failed group is covered
 * by one synthetic 「未整理：<组标题>」 unit and a `V11.group_failed` repair;
 * only when every group failed is the view FAILED. Generated files go to a
 * synthetic last group.
 */
export function mergeReviewViewGroups(input: {
  diff: DiffSnapshot;
  plan: ReviewViewPlan;
  outcomes: ReviewViewGroupOutcome[];
  batch: { title: string; summary: string };
}): ReviewViewNormalizeResult {
  const { diff, plan, outcomes } = input;
  const validation: ValidationReport = {
    fatal: [],
    repairs: plan.repairs.map((issue) => prefixIssue(issue, "plan")),
    warnings: plan.warnings.map((issue) => prefixIssue(issue, "plan")),
  };
  const groups: ReviewGroup[] = [];
  const units: NormalizedUnit[] = [];
  const evidence: VerifiedEvidence[] = [];
  // §15.1.3: group by group in plan order, each group in its own reading order.
  const readingOrder: string[] = [];
  // §18.13.2: plan ids → final group ids (a split group has several), for the groups' dependsOn.
  const finalIds = new Map<string, string[]>();
  outcomes.forEach((outcome, index) => {
    const planId = outcome.group.planId;
    if (planId !== undefined) finalIds.set(planId, [...(finalIds.get(planId) ?? []), `g${index + 1}`]);
  });
  const dependsOnOf = (group: PlannedGroup, groupId: string): { dependsOn?: string[] } => {
    const resolved = [...new Set((group.dependsOn ?? []).flatMap((planId) => (planId === group.planId ? [] : (finalIds.get(planId) ?? []))))].filter((id) => id !== groupId);
    return resolved.length ? { dependsOn: resolved } : {};
  };

  outcomes.forEach((outcome, index) => {
    const groupId = `g${index + 1}`;
    const at = `groups[${index}]`;
    const { group, result } = outcome;
    const base = { groupId, title: group.title, ...(group.synthetic ? { synthetic: true as const } : {}), ...dependsOnOf(group, groupId) };
    if (outcome.pending) {
      // `p1`: never one of a finished group's ids (u…, k.…, x1).
      const unit = { ...serverReviewUnit(diff, `${groupId}.p1`, group.hunkIds, { kind: "pending", groupTitle: group.title }), groupId };
      units.push(unit);
      readingOrder.push(unit.unitId);
      groups.push({ ...base, summary: group.summary, unitIds: [unit.unitId], hunkCount: unit.hunkIds.length, status: "pending" });
      return;
    }
    let failedParts: string | undefined;
    if (outcome.carried !== undefined || outcome.roundHunkIds !== undefined) {
      const merged = mergeIncrementalGroup(diff, outcome, groupId, at, validation);
      if ("failed" in merged) {
        failedParts = merged.failed;
      } else {
        units.push(...merged.units);
        evidence.push(...merged.evidence);
        readingOrder.push(...merged.readingOrder);
        groups.push({
          ...base,
          summary: group.summary,
          unitIds: merged.units.map((unit) => unit.unitId),
          hunkCount: merged.units.reduce((sum, unit) => sum + unit.hunkIds.length, 0),
          status: "ok",
        });
        return;
      }
    }
    if (result?.status === "READY" && result.content) {
      const prefixed = prefixContent(result.content, groupId);
      units.push(...prefixed.units);
      evidence.push(...prefixed.evidence);
      readingOrder.push(...prefixed.readingOrder);
      validation.repairs.push(...result.validation.repairs.map((issue) => prefixIssue(issue, at)));
      validation.warnings.push(...result.validation.warnings.map((issue) => prefixIssue(issue, at)));
      groups.push({
        ...base,
        summary: group.summary || fitChars(result.content.batch.summary, REVIEW_VIEW_LIMITS.groupSummary),
        unitIds: prefixed.units.map((unit) => unit.unitId),
        hunkCount: prefixed.units.reduce((sum, unit) => sum + unit.hunkIds.length, 0),
        status: "ok",
      });
      return;
    }
    const reason = failedParts ?? outcome.failure ?? result?.validation.fatal[0]?.message ?? "没有可用的结果";
    const unit = { ...serverReviewUnit(diff, `${groupId}.u1`, group.hunkIds, { kind: "unorganized", groupTitle: group.title, reason }), groupId };
    units.push(unit);
    readingOrder.push(unit.unitId);
    validation.repairs.push({
      rule: "V11.group_failed",
      path: at,
      message: `第 ${index + 1} 组「${group.title}」整理失败（${reason}），其 ${group.hunkIds.length} 个 hunk 已归入合成单元「${unit.title}」。`,
    });
    // The group's own fatal issues explain the failure; the view as a whole is not failed by them.
    // (An incremental group already recorded those of each of its parts.)
    if (failedParts === undefined) {
      validation.warnings.push(...(result?.validation.fatal ?? []).map((issue) => prefixIssue(issue, at)));
    }
    groups.push({ ...base, summary: group.summary, unitIds: [unit.unitId], hunkCount: unit.hunkIds.length, status: "failed" });
  });

  // A pending group is not a failure: partial content is never FAILED.
  if (outcomes.length > 0 && groups.every((group) => group.status === "failed")) {
    const hint = Object.values(reviewModelFailureMessages).find(message => outcomes.some(outcome => outcome.failure === message));
    validation.fatal.push({
      rule: "V11.all_groups_failed",
      path: "groups",
      message: `全部 ${outcomes.length} 组都整理失败，视图失败。${hint ?? ""}`,
    });
    return { status: "FAILED", validation };
  }

  const generated = diff.files.filter((file) => file.generated).flatMap((file) => file.hunks.map((hunk) => hunk.hunkId));
  if (generated.length > 0) {
    const groupId = `g${groups.length + 1}`;
    const unit = { ...serverReviewUnit(diff, `${groupId}.u1`, generated, { kind: "generated" }), groupId };
    units.push(unit);
    readingOrder.push(unit.unitId);
    groups.push({
      groupId,
      title: GENERATED_GROUP_TITLE,
      summary: GENERATED_GROUP_SUMMARY,
      unitIds: [unit.unitId],
      hunkCount: unit.hunkIds.length,
      status: "ok",
      synthetic: true,
    });
  }

  const content: NormalizedReviewView = {
    schemaVersion: 1,
    batch: input.batch,
    ...(plan.intent ? { intent: plan.intent } : {}),
    ...(plan.splitRationale ? { splitRationale: plan.splitRationale } : {}),
    readingOrder,
    groups,
    units,
    evidence,
  };
  return { status: "READY", content: JSON.parse(JSON.stringify(content)) as NormalizedReviewView, validation };
}

/**
 * §17.1: partial content of a view that stops before every group is done
 * (preempted by a new head, §16.7): each `pending` group becomes `failed`,
 * its placeholder replaced by a 「未整理」 unit over the same hunks with
 * `reason`. Undefined when no group was organized: nothing is worth keeping.
 * Content without pending groups comes back unchanged.
 */
export function settlePendingGroups(
  content: NormalizedReviewView,
  diff: DiffSnapshot,
  reason: string,
): NormalizedReviewView | undefined {
  const pending = (content.groups ?? []).filter((group) => group.status === "pending");
  if (pending.length === 0) {
    return content;
  }
  // The server's own 「生成文件」 group does not count as organized.
  if (!content.groups.some((group) => group.status === "ok" && !(group.synthetic && group.title === GENERATED_GROUP_TITLE))) {
    return undefined;
  }
  const replacements = new Map<string, NormalizedUnit>();
  for (const group of pending) {
    const hunkIds = content.units.filter((unit) => unit.groupId === group.groupId).flatMap((unit) => unit.hunkIds);
    replacements.set(group.groupId, {
      ...serverReviewUnit(diff, `${group.groupId}.u1`, hunkIds, { kind: "unorganized", groupTitle: group.title, reason }),
      groupId: group.groupId,
    });
  }
  return {
    ...content,
    groups: content.groups.map((group) => {
      const unit = replacements.get(group.groupId);
      return unit ? { ...group, unitIds: [unit.unitId], hunkCount: unit.hunkIds.length, status: "failed" as const } : group;
    }),
    units: content.units.flatMap((unit) => {
      if (!unit.placeholder) {
        return [unit];
      }
      const replacement = replacements.get(unit.groupId);
      return replacement ? [replacement] : [];
    }),
    ...(content.readingOrder
      ? {
        readingOrder: content.readingOrder.map((unitId) => {
          const unit = content.units.find((candidate) => candidate.unitId === unitId);
          return unit?.placeholder ? replacements.get(unit.groupId)?.unitId ?? unitId : unitId;
        }),
      }
      : {}),
  };
}

/**
 * §16.3: a group put together from carried units and a round over the rest.
 * Whatever part has no usable content (the round failed, or the carried
 * units did not survive normalization) goes to one synthetic 「未整理」 unit
 * covering just those hunks. When no part is usable it returns why: the
 * group then fails as a whole, the way a full round's group does.
 */
function mergeIncrementalGroup(
  diff: DiffSnapshot,
  outcome: ReviewViewGroupOutcome,
  groupId: string,
  at: string,
  validation: ValidationReport,
): { units: NormalizedUnit[]; evidence: VerifiedEvidence[]; readingOrder: string[] } | { failed: string } {
  const { group } = outcome;
  const roundHunkIds = outcome.roundHunkIds ?? group.hunkIds;
  const roundScope = new Set(roundHunkIds);
  const parts: NormalizedReviewView[] = [];
  const unorganized: string[] = [];
  const reasons: string[] = [];
  const issues: ValidationIssue[] = [];
  if (outcome.carried) {
    if (outcome.carried.status === "READY" && outcome.carried.content) {
      parts.push(outcome.carried.content);
      issues.push(...outcome.carried.validation.repairs.map((issue) => prefixIssue(issue, `${at}.carried`)));
      validation.warnings.push(...outcome.carried.validation.warnings.map((issue) => prefixIssue(issue, `${at}.carried`)));
    } else {
      unorganized.push(...group.hunkIds.filter((hunkId) => !roundScope.has(hunkId)));
      reasons.push(`沿用的单元未通过校验：${outcome.carried.validation.fatal[0]?.message ?? "没有可用的结果"}`);
      validation.warnings.push(...outcome.carried.validation.fatal.map((issue) => prefixIssue(issue, `${at}.carried`)));
    }
  }
  if (roundHunkIds.length > 0) {
    const { result } = outcome;
    if (result?.status === "READY" && result.content) {
      parts.push(result.content);
      issues.push(...result.validation.repairs.map((issue) => prefixIssue(issue, at)));
      validation.warnings.push(...result.validation.warnings.map((issue) => prefixIssue(issue, at)));
    } else {
      unorganized.push(...roundHunkIds);
      reasons.push(outcome.failure ?? result?.validation.fatal[0]?.message ?? "没有可用的结果");
      validation.warnings.push(...(result?.validation.fatal ?? []).map((issue) => prefixIssue(issue, at)));
    }
  }
  if (parts.length === 0) {
    return { failed: reasons.join("；") || "没有可用的结果" };
  }
  validation.repairs.push(...issues);
  const units: NormalizedUnit[] = [];
  const evidence: VerifiedEvidence[] = [];
  const readingOrder: string[] = [];
  for (const part of parts) {
    const prefixed = prefixContent(part, groupId);
    units.push(...prefixed.units);
    evidence.push(...prefixed.evidence);
    readingOrder.push(...prefixed.readingOrder);
  }
  if (unorganized.length > 0) {
    const order = new Map(group.hunkIds.map((hunkId, position) => [hunkId, position]));
    unorganized.sort((left, right) => (order.get(left) ?? 0) - (order.get(right) ?? 0));
    const reason = reasons.join("；");
    // `x1`: the round's own units are u1…, carried ones k.….
    const unit = { ...serverReviewUnit(diff, `${groupId}.x1`, unorganized, { kind: "unorganized", groupTitle: group.title, reason }), groupId };
    units.push(unit);
    readingOrder.push(unit.unitId);
    validation.repairs.push({
      rule: "V11.group_failed",
      path: at,
      message: `「${group.title}」中需要重新整理的部分失败（${reason}），其 ${unorganized.length} 个 hunk 已归入合成单元「${unit.title}」。`,
    });
  }
  return { units, evidence, readingOrder };
}

function prefixIssue(issue: ValidationIssue, prefix: string): ValidationIssue {
  return { ...issue, path: issue.path ? `${prefix}.${issue.path}` : prefix };
}

/** Every id a group's view defines, and every reference to one, with the group prefix. */
function prefixContent(
  content: NormalizedReviewView,
  groupId: string,
): { units: NormalizedUnit[]; evidence: VerifiedEvidence[]; readingOrder: string[] } {
  const id = (value: string) => `${groupId}.${value}`;
  const ids = (values: string[]) => values.map(id);
  const units = content.units.map((unit): NormalizedUnit => ({
    ...unit,
    unitId: id(unit.unitId),
    groupId,
    narrative: {
      facts: unit.narrative.facts.map(prefixSegment(id)),
      briefed: unit.narrative.briefed.map(prefixSegment(id)),
      explained: unit.narrative.explained.map(prefixSegment(id)),
      guided: unit.narrative.guided.map(prefixSegment(id)),
    },
    ...(unit.criteria
      ? { criteria: { ...unit.criteria, items: unit.criteria.items.map((item) => ({ ...item, evidenceIds: ids(item.evidenceIds) })) } }
      : {}),
    blastRadius: unit.blastRadius.map((item) => ({ ...item, evidenceIds: ids(item.evidenceIds) })),
    conflicts: unit.conflicts.map((conflict) => ({
      ...conflict,
      conflictId: id(conflict.conflictId),
      sides: conflict.sides.map((side) => ({ ...side, evidenceId: id(side.evidenceId) })) as typeof conflict.sides,
    })),
    suggestion: {
      ...unit.suggestion,
      items: unit.suggestion.items.map((item) => ({ ...item, itemId: id(item.itemId), evidenceIds: ids(item.evidenceIds) })),
    },
    ...(unit.dependsOn ? { dependsOn: ids(unit.dependsOn) } : {}),
    ...(unit.risks ? { risks: unit.risks.map((risk) => ({ ...risk, evidenceIds: ids(risk.evidenceIds) })) } : {}),
    ...(unit.trace ? { trace: { ...unit.trace, evidenceId: id(unit.trace.evidenceId) } } : {}),
    ...(unit.selfAssessment ? { selfAssessment: { ...unit.selfAssessment, evidenceIds: ids(unit.selfAssessment.evidenceIds) } } : {}),
  }));
  const evidence = content.evidence.map((item) => ({ ...item, id: id(item.id) }));
  const order = content.readingOrder ?? content.units.map((unit) => unit.unitId);
  return { units, evidence, readingOrder: ids(order) };
}

function prefixSegment(id: (value: string) => string) {
  return (segment: { text: string; evidenceId?: string; cites?: string[] }) =>
    segment.evidenceId === undefined && segment.cites === undefined
      ? segment
      : {
        ...segment,
        ...(segment.evidenceId !== undefined ? { evidenceId: id(segment.evidenceId) } : {}),
        ...(segment.cites ? { cites: segment.cites.map(id) } : {}),
      };
}

/** The whole view's batch when the plan gave none: the MR title, and the groups as the summary. */
export function fallbackBatch(mergeRequestTitle: string, groups: PlannedGroup[]): { title: string; summary: string } {
  return {
    title: fitChars(mergeRequestTitle.trim() || "审查视图", REVIEW_VIEW_LIMITS.batchTitle),
    summary: fitChars(`本 MR 分 ${groups.length} 组整理：${groups.map((group) => group.title).join("、")}。`, REVIEW_VIEW_LIMITS.batchSummary),
  };
}
