import { reviewViewInputRound } from "../../ports/review-view-payload.ts";
export { reviewViewInputRound };
import type { GitLabClosesIssue, GitLabIssueDetails, GitLabIssueNote, GitLabMergeRequestDetails, GitLabMergeRequestDiff } from "@ci-agent/gitlab";
import {
  REVIEW_VIEW_COMPARE_TOKEN_PHASE,
  finalAssistantMessage,
  parseAgentTokenUsage,
  parseAgentTranscript,
  type AgentLog,
  type DiffSnapshot,
  type EffectiveReviewViewIgnoreRule,
  type NormalizedReviewView,
  type ReviewLayout,
  type ReviewViewIncremental,
  type ReviewViewProgress,
  type ReviewViewProgressGroup,
  type ReviewViewStats,
  type Task,
} from "@ci-agent/shared";

import { reviewViewConfig, type AppConfig } from "../../config.ts";
import {
  REVIEW_VIEW_COMPARE_INPUT_DIR,
  REVIEW_VIEW_COMPARE_INPUT_FILE,
  REVIEW_VIEW_INPUT_DIR,
  REVIEW_VIEW_PREVIOUS_FILE,
} from "../../prompt-contract.ts";
import type { ReviewComment } from "../../reporter.ts";
import { reviewResultOfLogs } from "../../review-result.ts";
import {
  fallbackBatch,
  groupDiffOf,
  existingGroupId,
  mergeReviewViewGroups,
  namespaceNewGroup,
  needsBatching,
  planManifestOf,
  planReviewViewGroups,
  type PlannedGroup,
  type ReviewViewBudget,
  type ReviewViewGroupOutcome,
  type ReviewViewPlan,
} from "./batch.ts";
import { comparableView, markMatchedPrevious } from "./compare.ts";
import {
  autoComparePreviousOf,
  normalizeAutoComparison,
  type AutoComparePrevious,
  type CompareExplanationInput,
} from "./compare-round.ts";
import { computeDiffSnapshot, diffManifestOf } from "./diff.ts";
import { computeReviewViewI18n } from "./i18n.ts";
import { listReviewViewCommits, type ComparisonDiffOptions } from "./commits.ts";
import {
  gitLineMapper,
  markCarriedUnits,
  planIncrementalReviewView,
  type IncrementalDecision,
  type IncrementalFinding,
  type IncrementalGroupPlan,
  type IncrementalPlan,
  type LineMapper,
} from "./incremental.ts";
import {
  checkSplitRationale,
  cleanProcessText,
  reviewViewCoverage,
  reviewViewLayout,
  truncationWarnings,
  withReadingOrder,
} from "./readability.ts";
import {
  REVIEW_VIEW_LIMITS,
  fitChars,
  generatedOnlyReviewView,
  hasOnlyGeneratedHunks,
  normalizeReviewView,
  reviewViewStats,
  staleReviewViewResult,
  type NormalizeReviewViewOptions,
  type ReviewViewContext,
  type ReviewViewNormalizeResult,
  type ReviewViewVerifier,
} from "./normalize.ts";
import { decideProjectReviewView, type ScopeSettingsStore } from "./scope.ts";
import {
  collectRunContext,
  createJUnitReportReader,
  isRunEvidenceGitLabClient,
  type BrowserRunSource,
  type ReviewViewRunContext,
  type RunEvidenceSources,
} from "./run-evidence.ts";
import { createGitReviewViewVerifier, isIssueLinked, type ReviewViewTicketContext } from "./verifier.ts";
import type { CodeIndex } from "../../services/code-index/code-index.ts";
import { planCodeLinks } from "./code-deps.ts";
import { roundCodeHints, withReadingPath } from "./reading-path.ts";
import { withUpstreamRisk } from "./upstream-risk.ts";
import type { InterfaceChangeImpactProvider } from "../../ports/review-context.ts";
import type { AgentInputWriter } from "../../ports/task-handler.ts";
import type { MergeRequestLifecycleStore, ReviewViewRecord, ReviewViewStore } from "../../store.ts";

/** What this file reads and writes through the store: its own calls, plus what `decideProjectReviewView` needs (consolidation plan 1.4, B1b). */
type RunStore = Pick<ReviewViewStore, "createReviewViewComparison" | "findReviewViewComparison" | "supersedeReviewViews" | "updateReviewView" | "updateReviewViewComparison">
  & Pick<MergeRequestLifecycleStore, "getMergeRequestLifecycle">
  & ScopeSettingsStore;

/**
 * What an `MR_REVIEW_VIEW` task does around the agent run
 * (docs/design/review-view-design.md §2, §3.1, §4):
 *
 *   - prepare: compute the DiffSnapshot in the lifecycle workspace, gather the
 *     review's findings and the linked issues, and write
 *     `.ci-agent/review-view/{diff-manifest.json, context.json}` for the agent;
 *   - finalize: normalize the agent's answer with the real git verifier and
 *     persist READY / FAILED / SUPERSEDED on the row. An MR that only touches
 *     generated files (§13.1) skips the agent and gets the server-made view.
 *
 * An MR whose non-generated part exceeds one round's budget is organized in
 * batches instead (§13.2, `runBatchedReviewView`): a planning round, then one
 * round per group, each normalized on its own and merged before finalize.
 */

/** At most this many issues are snapshotted for ticket evidence. */
const MAX_LINKED_ISSUES = 10;
/** Per-issue comment cap, newest kept. */
const MAX_ISSUE_NOTES = 50;

export interface ReviewViewGitLabClient {
  getMergeRequest?(projectId: number | string, mergeRequestIid: number): Promise<GitLabMergeRequestDetails>;
  listMergeRequestClosesIssues?(projectId: number | string, mergeRequestIid: number): Promise<GitLabClosesIssue[]>;
  getIssue?(projectId: number | string, issueIid: number): Promise<GitLabIssueDetails>;
  listIssueNotes?(projectId: number | string, issueIid: number): Promise<GitLabIssueNote[]>;
  /** V3: GitLab's own `generated_file` verdict per path. */
  listMergeRequestDiffs?(projectId: number | string, mergeRequestIid: number, options?: { maxPages?: number }): Promise<{ items: GitLabMergeRequestDiff[]; truncated: boolean }>;
}

export interface ReviewViewIssueContext {
  iid: number;
  title: string;
  description: string | null;
  notes: string[];
  /** Listed by GitLab's `closes_issues` for this MR. */
  closedByMergeRequest: boolean;
  webUrl?: string;
}

/** `context.json` (§2.3). */
export interface ReviewViewAgentContext {
  mergeRequest: {
    iid: number;
    title: string;
    description: string | null;
    sourceBranch: string;
    targetBranch: string;
    webUrl?: string;
  };
  repository: { defaultBranch?: string };
  baseSha: string;
  headSha: string;
  /** §15.1.1: "diff" asks for few units and side-note prose; batched runs are always "units". */
  layout: ReviewLayout;
  issues: ReviewViewIssueContext[];
  review: {
    changeSummary?: string;
    findings: Array<{ index: number } & ReviewComment>;
  };
  /** §18.4.3: pipelines, JUnit cases and screenshots on this head that `run` evidence may cite. */
  runs?: ReviewViewRunContext;
  /** §13.2 group rounds only: the group this round organizes. */
  group?: {
    index: number;
    total: number;
    title: string;
    summary: string;
    /** §16.3: units of this group carried from the previous view; the round organizes only the rest. */
    carriedUnits?: Array<{ title: string }>;
  };
  /**
   * §17.2 group rounds only: every group of the merge request as planned.
   * Each round starts a fresh session, so this is how it learns where the
   * rest of the change is organized.
   */
  plan?: {
    batch: { title: string; summary: string };
    groups: Array<{ groupId: string; title: string; summary: string; hunkCount: number }>;
  };
}

export interface PreparedReviewViewRun {
  view: ReviewViewRecord;
  workspacePath: string;
  /**
   * Phase 2 2.3-4: where the agent's input files go (the platform's AgentInputWriter, from the task's context at
   * prepare). Required, so a path that forgets to pass one fails the type check instead of writing to the wrong disk.
   */
  inputs: AgentInputWriter;
  diff: DiffSnapshot;
  /** §19.3.2: the options the diff was computed with; comparison diffs reuse them. */
  diffOptions?: ComparisonDiffOptions;
  findings: ReviewComment[];
  ticket: ReviewViewTicketContext;
  context: ReviewViewAgentContext;
  /** §18.4: where `run` evidence is checked at finalize; absent leaves it unverified. */
  runs?: RunEvidenceSources;
  /**
   * §18.5 ③: the head's code index, read once the run is prepared (the hover
   * pre-warm usually built it while the review ran); `graph` evidence is then
   * checked against it. Absent when there is none.
   */
  codeIndex?: CodeIndex;
  /**
   * §13.1: every hunk is in a generated file, so there is nothing for the
   * agent. The caller finalizes without running it.
   */
  generatedOnly: boolean;
  /**
   * §13.2: the non-generated part exceeds `budget`, so the caller runs
   * `runBatchedReviewView` instead of a single round. No inputs are written
   * by prepare then; each round writes its own.
   */
  batched: boolean;
  budget: ReviewViewBudget;
  /** §15.1.1: decided here, before the agent runs, so the prompt can follow it. */
  layout: ReviewLayout;
  /**
   * §16.3: carry what the last READY view still fits, organize the rest.
   * An incremental run is always `batched`. Absent for a generated-only MR.
   */
  incremental?: IncrementalDecision;
  /**
   * §15.3: the baseline — the lifecycle's last READY view on another head —
   * that `matchedPrevious` points into, and (§15.3.2) its suggestion items
   * for the automatic comparison round; `previous` is absent when it has
   * none, and the round is then skipped.
   */
  compare?: { baseline: ReviewViewRecord; previous?: AutoComparePrevious };
}

export interface PrepareReviewViewRunInput {
  task: Task;
  view: ReviewViewRecord;
  /**
   * Phase 2 2.3-5a: the workspace this server reads with git (diff, commit list, verifier, incremental decision): the
   * platform's prepare `workspacePath`, never `task.workspacePath` (on AX that is the agent's sandbox path). Absent
   * means no prepared workspace, refused as before; there is no fallback to the task's own path.
   */
  workspacePath: string | undefined;
  /** Phase 2 2.3-4: the platform's agent input writer (AgentTaskContext.agentInputs); see PreparedReviewViewRun.inputs. */
  inputs: AgentInputWriter;
  /** The review task's logs; its findings are read from them. Empty when the task is gone. */
  reviewLogs: Array<Pick<AgentLog, "message" | "stream" | "timestamp">>;
  config: AppConfig;
  client?: ReviewViewGitLabClient;
  log?: (message: string) => Promise<unknown>;
  /**
   * §16.3: the lifecycle's last READY view on another head, with its review's
   * logs; absent when there is none, incremental recompute is off, or the run
   * is a regenerate.
   */
  baseline?: { view: ReviewViewRecord; reviewLogs: Array<Pick<AgentLog, "message" | "stream" | "timestamp">> };
  /** Why there is no baseline, when that is worth a warning on the view. */
  noBaselineReason?: string;
  /**
   * §15.3: the lifecycle's last READY view on another head, whatever the
   * incremental settings, with its review's logs (for the findings its
   * suggestion items answered).
   */
  compareBaseline?: { view: ReviewViewRecord; reviewLogs: Array<Pick<AgentLog, "message" | "stream" | "timestamp">> };
  /** Injectable for tests; defaults to `git diff -U0` between the two heads in the workspace. */
  lineMapper?: (fromSha: string, toSha: string) => Promise<LineMapper>;
  /** §18.2: the project's merged ignore rules; a matching file is generated. None when absent. */
  ignoreRules?: readonly EffectiveReviewViewIgnoreRule[];
  /** §18.4.3: screenshots of this merge request's tasks; none when the browser chain is not configured. */
  browserRuns?: BrowserRunSource;
}

/**
 * §18.4: the GitLab and browser sources `run` evidence is collected from and
 * checked against, for one view's head. Undefined when neither is available.
 */
export function runEvidenceSourcesOf(
  task: Pick<Task, "project" | "mergeRequest">,
  headSha: string,
  client: unknown,
  gitlabUrl: string,
  browser?: BrowserRunSource,
): RunEvidenceSources | undefined {
  if (!task.mergeRequest) return undefined;
  const gitlab = isRunEvidenceGitLabClient(client) ? client : undefined;
  if (!gitlab && !browser) return undefined;
  return {
    projectId: task.project.id,
    mergeRequestIid: task.mergeRequest.iid,
    headSha,
    ...(gitlab
      ? { client: gitlab, reader: createJUnitReportReader({ client: gitlab, projectId: task.project.id, gitlabUrl }) }
      : {}),
    ...(browser ? { browser } : {}),
  };
}

/** How many files ignore rules made generated, for the task log; 0 when none. */
export function ignoredFileCount(diff: DiffSnapshot): number {
  return diff.files.filter((file) => file.ignoredBy).length;
}

/**
 * V3: the paths GitLab's MR diffs API flags `generated_file: true` — GitLab
 * knows generated code by name (`*.pb.go`, `*_pb2.py`, minified bundles…)
 * that our own rules miss. Undefined, with a warning in the task log, when
 * the API fails or the instance is too old to report the flag: V3 then runs
 * on its own rules alone and the view is generated all the same.
 *
 * The API describes the MR's latest version, not necessarily `headSha`;
 * GitLab decides by path, so the verdict carries over, and a path it does not
 * list just gets our own rules.
 */
export async function gitlabGeneratedPaths(
  task: Task,
  client: ReviewViewGitLabClient | undefined,
  log: (message: string) => Promise<unknown> = async () => undefined,
): Promise<ReadonlySet<string> | undefined> {
  if (!client?.listMergeRequestDiffs || !task.mergeRequest) {
    return undefined;
  }
  const warn = async (reason: string) => {
    const message = `Review view: warning: GitLab generated_file flags unavailable, using V3's own rules only: ${reason}`;
    console.warn(message);
    await log(message);
    return undefined;
  };
  let diffs: { items: GitLabMergeRequestDiff[]; truncated: boolean };
  try {
    diffs = await client.listMergeRequestDiffs(task.project.id, task.mergeRequest.iid);
  } catch (error) {
    return warn(messageOf(error));
  }
  if (diffs.items.length > 0 && diffs.items.every((diff) => typeof diff.generated_file !== "boolean")) {
    return warn("the MR diffs API reports no generated_file field (GitLab older than 16.x)");
  }
  if (diffs.truncated) {
    await log("Review view: GitLab MR diffs list was cut short by the page budget; unlisted files use V3's own rules");
  }
  const paths = new Set<string>();
  for (const diff of diffs.items) {
    if (diff.generated_file !== true) continue;
    paths.add(diff.deleted_file ? diff.old_path : diff.new_path);
  }
  return paths;
}

export async function prepareReviewViewRun(input: PrepareReviewViewRunInput): Promise<PreparedReviewViewRun> {
  const { task, view, workspacePath } = input;
  if (!task.mergeRequest || !workspacePath) {
    throw new Error("Review view task has no prepared merge request workspace");
  }
  const limits = reviewViewConfig(input.config);
  const gitlabGenerated = await gitlabGeneratedPaths(task, input.client, input.log);
  const diffOptions: ComparisonDiffOptions = {
    maxFileLines: limits.maxFileLines,
    generatedGlobs: limits.generatedGlobs,
    triviaExtensions: limits.triviaExtensions,
    triviaMaxFileBytes: limits.triviaMaxFileBytes,
    ...(input.ignoreRules ? { ignoreRules: input.ignoreRules } : {}),
    ...(gitlabGenerated ? { gitlabGenerated } : {}),
  };
  const diff: DiffSnapshot = await computeDiffSnapshot({
    ...diffOptions,
    cwd: workspacePath,
    baseSha: view.baseSha,
    startSha: view.startSha,
    headSha: view.headSha,
  });
  // §19.3.2: the MR's commits go with the diff, for the file view's version switch. Never fails the view.
  try {
    const listed = await listReviewViewCommits(workspacePath, view.baseSha, view.headSha);
    diff.commits = listed.commits;
    if (listed.truncated) diff.commitsTruncated = true;
  } catch (error) {
    await input.log?.(`Review view: listing the MR's commits failed, the file view has no version switch: ${messageOf(error)}`);
  }
  // Static i18n analysis for Vue / TSX / TS files in the diff. Never fails the view.
  try {
    const i18n = await computeReviewViewI18n({
      cwd: workspacePath,
      baseSha: view.baseSha,
      headSha: view.headSha,
      diff,
    });
    if (i18n) diff.i18n = i18n;
  } catch (error) {
    await input.log?.(`Review view: static i18n analysis failed: ${messageOf(error)}`);
  }
  const review = reviewResultOfLogs(input.reviewLogs);
  const { ticket, issues, mergeRequest } = await collectTicketContext(task, input.client, input.log);
  const context: ReviewViewAgentContext = {
    mergeRequest: {
      iid: task.mergeRequest.iid,
      title: mergeRequest.title,
      description: mergeRequest.description,
      sourceBranch: mergeRequest.sourceBranch,
      targetBranch: mergeRequest.targetBranch,
      ...(task.mergeRequest.webUrl ? { webUrl: task.mergeRequest.webUrl } : {}),
    },
    repository: {
      ...((task.project.defaultBranch ?? task.mergeRequest.targetProject?.defaultBranch)
        ? { defaultBranch: task.project.defaultBranch ?? task.mergeRequest.targetProject?.defaultBranch }
        : {}),
    },
    baseSha: view.baseSha,
    headSha: view.headSha,
    layout: "units",
    issues,
    review: {
      ...(review.changeSummary ? { changeSummary: review.changeSummary } : {}),
      findings: review.findings.map((finding, index) => ({ index, ...finding })),
    },
  };
  const generatedOnly = hasOnlyGeneratedHunks(diff);
  const runs = generatedOnly
    ? undefined
    : runEvidenceSourcesOf(task, view.headSha, input.client, input.config.gitlabUrl, input.browserRuns);
  if (runs) {
    context.runs = await collectRunContext(runs, task.id);
    if (context.runs.notes?.length) {
      await input.log?.(`Review view: run evidence context incomplete: ${context.runs.notes.join("; ")}`);
    }
  }
  const budget: ReviewViewBudget = { maxChangedLines: limits.batchMaxChangedLines, maxFiles: limits.batchMaxFiles };
  const incremental = generatedOnly
    ? undefined
    : await decideIncremental({
      diff,
      findings: review.findings,
      budget,
      maxChangedRatio: limits.incrementalMaxChangedRatio,
      workspacePath,
      headSha: view.headSha,
      ...(input.baseline ? { baseline: input.baseline } : {}),
      ...(input.noBaselineReason ? { noBaselineReason: input.noBaselineReason } : {}),
      ...(input.lineMapper ? { lineMapper: input.lineMapper } : {}),
    });
  const batched = !generatedOnly && (incremental?.kind === "incremental" || needsBatching(diff, budget));
  const layout = reviewViewLayout(diff, limits, batched);
  context.layout = layout;
  if (!generatedOnly && !batched) {
    await writeReviewViewInputs(input.inputs, diff, context);
  }
  const compareBaseline = input.compareBaseline?.view.status === "READY" && input.compareBaseline.view.view && input.compareBaseline.view.diff
    ? input.compareBaseline
    : undefined;
  const previous = compareBaseline && !generatedOnly
    ? autoComparePreviousOf(compareBaseline.view, reviewResultOfLogs(compareBaseline.reviewLogs).findings)
    : undefined;
  return {
    view,
    workspacePath,
    inputs: input.inputs,
    diff,
    diffOptions,
    findings: review.findings,
    ticket,
    context,
    ...(runs ? { runs } : {}),
    generatedOnly,
    batched,
    budget,
    layout,
    ...(incremental ? { incremental } : {}),
    ...(compareBaseline ? { compare: { baseline: compareBaseline.view, ...(previous ? { previous } : {}) } } : {}),
  };
}

/** §16.3: incremental when a usable baseline exists and enough of it still fits; otherwise full, with the reason. */
async function decideIncremental(input: {
  diff: DiffSnapshot;
  findings: ReviewComment[];
  budget: ReviewViewBudget;
  maxChangedRatio: number;
  workspacePath: string;
  headSha: string;
  baseline?: PrepareReviewViewRunInput["baseline"];
  noBaselineReason?: string;
  lineMapper?: (fromSha: string, toSha: string) => Promise<LineMapper>;
}): Promise<IncrementalDecision> {
  const { baseline } = input;
  if (!baseline) {
    return input.noBaselineReason
      ? { kind: "full", reason: input.noBaselineReason }
      : { kind: "full", reason: "没有可作基线的视图", silent: true };
  }
  if (baseline.view.status !== "READY" || !baseline.view.diff || !baseline.view.view) {
    return { kind: "full", reason: `基线视图 ${baseline.view.id} 不是可用的 READY 视图` };
  }
  // §18.15: a view from before the reading path orders and links its units inside out. Carrying
  // those units into an outside-in view would mark a callee as the entry (!245 review), so such a
  // baseline is reorganized whole once.
  if (!baseline.view.view.readingPath) {
    return { kind: "full", reason: `基线视图 ${baseline.view.id} 早于由外向内的阅读路径（§18.15），单元顺序与依赖方向不同，整份重新整理` };
  }
  let lineMapper: LineMapper;
  try {
    lineMapper = await (input.lineMapper ?? ((from, to) => gitLineMapper(input.workspacePath, from, to)))(
      baseline.view.headSha,
      input.headSha,
    );
  } catch (error) {
    return { kind: "full", reason: `无法比较基线 head ${baseline.view.headSha.slice(0, 8)} 与本次 head：${messageOf(error).split("\n")[0]}` };
  }
  return planIncrementalReviewView({
    diff: input.diff,
    baseline: {
      viewId: baseline.view.id,
      headSha: baseline.view.headSha,
      schemaVersion: baseline.view.schemaVersion,
      diff: baseline.view.diff,
      view: baseline.view.view,
      findings: reviewResultOfLogs(baseline.reviewLogs).findings.map(incrementalFindingOf),
    },
    findings: input.findings.map(incrementalFindingOf),
    lineMapper,
    budget: input.budget,
    maxChangedRatio: input.maxChangedRatio,
    schemaVersion: 1,
  });
}

function incrementalFindingOf(finding: ReviewComment): IncrementalFinding {
  return {
    ...(finding.category !== undefined ? { category: finding.category } : {}),
    ...(finding.severity !== undefined ? { severity: finding.severity } : {}),
    ...(finding.title !== undefined ? { title: finding.title } : {}),
    ...(finding.location ? { location: finding.location } : {}),
  };
}

/**
 * §4.1 ticket context: the MR's own text, the issues it closes, and the
 * issues its title, description or branch name refer to, each with its
 * description and human comments. GitLab failures degrade to "no ticket
 * context": ticket evidence then simply fails to verify.
 */
export async function collectTicketContext(
  task: Task,
  client: ReviewViewGitLabClient | undefined,
  log: (message: string) => Promise<unknown> = async () => undefined,
): Promise<{
  ticket: ReviewViewTicketContext;
  issues: ReviewViewIssueContext[];
  mergeRequest: { title: string; description: string | null; sourceBranch: string; targetBranch: string };
}> {
  const mergeRequestRef = task.mergeRequest!;
  const projectId = task.project.id;
  const details = await client?.getMergeRequest?.(projectId, mergeRequestRef.iid).catch(async (error: unknown) => {
    await log(`Review view: merge request details unavailable: ${messageOf(error)}`);
    return undefined;
  });
  const mergeRequest = {
    title: details?.title ?? mergeRequestRef.title ?? "",
    description: details?.description ?? null,
    sourceBranch: details?.source_branch ?? mergeRequestRef.sourceBranch,
    targetBranch: details?.target_branch ?? mergeRequestRef.targetBranch,
  };
  const closes = await (client?.listMergeRequestClosesIssues?.(projectId, mergeRequestRef.iid) ?? Promise.resolve([]))
    .catch(async (error: unknown) => {
      await log(`Review view: closes_issues unavailable: ${messageOf(error)}`);
      return [] as GitLabClosesIssue[];
    });
  // closes_issues can list issues of other projects; ticket evidence is this project's only.
  const closesIssueIids = closes
    .filter((issue) => issue.project_id === undefined || issue.project_id === projectId)
    .map((issue) => issue.iid);
  const ticketBase: ReviewViewTicketContext = { closesIssueIids, mergeRequest, issues: [] };
  const candidates = [...new Set([...closesIssueIids, ...referencedIssueIids(mergeRequest)])]
    .filter((iid) => isIssueLinked(iid, ticketBase))
    .slice(0, MAX_LINKED_ISSUES);

  const issues: ReviewViewIssueContext[] = [];
  for (const iid of candidates) {
    if (!client?.getIssue) {
      break;
    }
    const issue = await client.getIssue(projectId, iid).catch(() => undefined);
    if (!issue) {
      continue;
    }
    const notes = await (client.listIssueNotes?.(projectId, iid) ?? Promise.resolve([] as GitLabIssueNote[]))
      .catch(() => [] as GitLabIssueNote[]);
    issues.push({
      iid,
      title: issue.title ?? "",
      description: issue.description ?? null,
      notes: notes
        .filter((note) => !note.system)
        .map((note) => note.body ?? note.note ?? "")
        .filter((body) => body.trim() !== "")
        .slice(-MAX_ISSUE_NOTES),
      closedByMergeRequest: closesIssueIids.includes(iid),
      ...(issue.web_url ? { webUrl: issue.web_url } : {}),
    });
  }
  return {
    ticket: {
      ...ticketBase,
      issues: issues.map((issue) => ({ iid: issue.iid, description: issue.description, notes: issue.notes })),
    },
    issues,
    mergeRequest,
  };
}

/** `#12` / `/issues/12` in the MR title or description, and numbers in the source branch name. */
function referencedIssueIids(mergeRequest: { title: string; description: string | null; sourceBranch: string }): number[] {
  const found: number[] = [];
  for (const text of [mergeRequest.title, mergeRequest.description ?? ""]) {
    for (const match of text.matchAll(/(?:^|[^\w&!])#(\d+)|\/issues\/(\d+)/g)) {
      found.push(Number(match[1] ?? match[2]));
    }
  }
  for (const match of mergeRequest.sourceBranch.matchAll(/\d+/g)) {
    found.push(Number(match[0]));
  }
  return found.filter((iid) => Number.isSafeInteger(iid) && iid > 0);
}

/**
 * Writes the two agent inputs and keeps them out of git: a later fix task in
 * the same workspace must never commit them.
 *
 * The workspace is the MR's checkout, so anything on the input path may have
 * been committed by the MR author. A `.ci-agent` (or `review-view`, or either
 * JSON file) committed as a symlink would otherwise make the server write
 * context JSON wherever it points, outside the workspace. So no link is ever
 * followed: each directory level must be a real directory (or absent, and is
 * then created), the resolved directory must still sit inside the workspace,
 * and the files are opened with O_NOFOLLOW.
 */
export async function writeReviewViewInputs(
  inputs: AgentInputWriter,
  diff: DiffSnapshot,
  context: ReviewViewAgentContext,
  /** §18.15: the head's code index; its hunk links and entry hints go into the manifest. */
  codeIndex?: CodeIndex,
  /** Phase 2 2.3-5c: the round writing it (a group of a batched view run one at a time); absent for the view's own round. */
  round?: string,
): Promise<void> {
  await writeInputFiles(inputs, { "diff-manifest.json": { ...diffManifestOf(diff), ...roundCodeHints(diff, codeIndex) }, "context.json": context }, [], REVIEW_VIEW_INPUT_DIR, round);
}

/**
 * §13.2 planning round inputs: `plan-manifest.json` (structure only) and the
 * full `context.json`. A `diff-manifest.json` left by an earlier run is
 * removed, so the planning agent cannot mistake it for this MR's hunks.
 */
export async function writeReviewViewPlanInputs(
  inputs: AgentInputWriter,
  diff: DiffSnapshot,
  context: ReviewViewAgentContext,
  budget: ReviewViewBudget,
  existingGroups?: Array<{ groupId?: string; title: string; summary: string }>,
  /** §18.5 ②: the head's code index; its cross-file hunk links go into the manifest as `codeLinks`. */
  codeIndex?: CodeIndex,
): Promise<void> {
  const codeLinks = codeIndex && codeIndex.headSha === diff.headSha ? planCodeLinks(diff, codeIndex) : [];
  const manifest = planManifestOf(diff, {
    findings: context.review.findings,
    issues: context.issues,
    ...(existingGroups ? { existingGroups } : {}),
    ...(codeLinks.length > 0 ? { codeLinks } : {}),
  }, budget);
  await writeInputFiles(inputs, { "plan-manifest.json": manifest, "context.json": context }, ["diff-manifest.json"]);
}

/** §17.2: where a group round's inputs go, relative to the workspace; one directory per group, so rounds can run at once. */
export function reviewViewGroupInputDir(groupId: string): string {
  return `${REVIEW_VIEW_INPUT_DIR}/groups/${groupId}`;
}

/**
 * §17.2 group round inputs: the group's `diff-manifest.json` and
 * `context.json`, in the group's own directory. Same no-follow rules as the
 * single-round inputs.
 */
export async function writeReviewViewGroupInputs(
  inputs: AgentInputWriter,
  groupId: string,
  diff: DiffSnapshot,
  context: ReviewViewAgentContext,
  /** §18.15: the head's code index; the group's own hunk links and entry hints go into its manifest. */
  codeIndex?: CodeIndex,
): Promise<void> {
  await writeInputFiles(
    inputs,
    { "diff-manifest.json": { ...diffManifestOf(diff), ...roundCodeHints(diff, codeIndex) }, "context.json": context },
    [],
    reviewViewGroupInputDir(groupId),
    reviewViewInputRound(groupId),
  );
}

/** §15.3.2: the automatic comparison round's input, next to the view's own. */
export async function writeReviewViewPreviousInput(inputs: AgentInputWriter, previous: AutoComparePrevious): Promise<void> {
  await writeInputFiles(inputs, { [REVIEW_VIEW_PREVIOUS_FILE]: previous }, [], REVIEW_VIEW_INPUT_DIR, "compare");
}

/** §15.3.4: the MR_REVIEW_VIEW_COMPARE task's input, with the same no-follow rules. */
export async function writeReviewViewCompareInput(inputs: AgentInputWriter, input: CompareExplanationInput): Promise<void> {
  await writeInputFiles(inputs, { [REVIEW_VIEW_COMPARE_INPUT_FILE]: input }, [], REVIEW_VIEW_COMPARE_INPUT_DIR);
}

/**
 * The input files go through the platform's agent input writer (ports/task-handler.ts AgentInputWriter; phase 2 2.3-4):
 * on Docker it writes into the workspace on this server's disk, refusing symlinks and keeping `.ci-agent/` out of git
 * (agent-input-writer.ts, the code that used to be here). Each file is the JSON value, pretty-printed, with a newline.
 */
async function writeInputFiles(
  inputs: AgentInputWriter,
  files: Record<string, unknown>,
  remove: string[] = [],
  relativeDirectory: string = REVIEW_VIEW_INPUT_DIR,
  /** Phase 2 2.3-5c: AgentInputWriter's `round`; absent for the view's own round and the plan (`initial`). */
  round?: string,
): Promise<void> {
  await inputs.writeFiles(
    relativeDirectory,
    Object.fromEntries(Object.entries(files).map(([name, value]) => [name, `${JSON.stringify(value, null, 2)}\n`])),
    remove,
    round,
  );
}

// ---------------------------------------------------------------------------
// Finalize
// ---------------------------------------------------------------------------

export interface FinalizeReviewViewRunInput {
  store: RunStore;
  task: Pick<Task, "id" | "project" | "mergeRequest">;
  prepared: PreparedReviewViewRun;
  logs: Array<Pick<AgentLog, "message" | "stream" | "timestamp">>;
  /** Logs of the resumed review, so the token count is this run's alone. */
  baselineLogs?: Array<Pick<AgentLog, "message" | "stream" | "timestamp">>;
  /**
   * §13.2: the merged result of a batched run. Only V9 is checked again;
   * the token count still comes from `logs`, which hold every round.
   */
  batchedResult?: ReviewViewNormalizeResult;
  /**
   * §15.3.2: a single round's answer, normalized before the comparison round
   * ran — its final message is then no longer the last one in `logs`. Only
   * V9 is checked again.
   */
  singleRoundResult?: ReviewViewNormalizeResult;
  /** Injectable for tests; defaults to the git verifier in the workspace. */
  verifier?: ReviewViewVerifier;
  now?: () => Date;
  /** §18.5 ②: the head's code index, when it was built; the units' dependencies then come from it. */
  codeIndex?: CodeIndex;
  /**
   * project-profile §2.5.6 through the review context port (1.2 M5b): the API changes of this diff used
   * downstream, for the `risk` entries. Absent → none are added (the entries of an earlier run still go).
   */
  interfaceChangeImpact?: InterfaceChangeImpactProvider;
}

export interface FinalizeReviewViewRunResult {
  status: ReviewViewNormalizeResult["status"];
  /** False when the row moved on meanwhile (closed, regenerated) and kept its state. */
  applied: boolean;
  statusReason?: string;
}

export async function finalizeReviewViewRun(input: FinalizeReviewViewRunInput): Promise<FinalizeReviewViewRunResult> {
  const { store, prepared } = input;
  const { view, diff } = prepared;
  const now = input.now ?? (() => new Date());
  const viewContext = await reviewViewContextOf(store, prepared);
  let result: ReviewViewNormalizeResult;
  let tokens = 0;
  let compareTokens = 0;
  if (prepared.generatedOnly) {
    result = generatedOnlyReviewView(diff, viewContext);
  } else {
    if (input.batchedResult) {
      // V9 once more at completion: the last group may have run long. §17.1:
      // what was organized stays readable on the SUPERSEDED row.
      const stale = staleReviewViewResult(diff, viewContext);
      const kept = input.batchedResult.content;
      result = stale ? { ...stale, ...(kept ? { content: kept } : {}) } : input.batchedResult;
    } else if (input.singleRoundResult) {
      result = staleReviewViewResult(diff, viewContext) ?? input.singleRoundResult;
    } else {
      const finalMessage = finalAssistantMessage(parseAgentTranscript(input.logs)) ?? "";
      result = await normalizeReviewView(
        finalMessage,
        diff,
        viewContext,
        input.verifier ?? defaultVerifier(prepared),
      );
    }
    // §15.4: the comparison round's frames carry its phase; the view is the rest.
    const usage = parseAgentTokenUsage(input.logs, input.baselineLogs?.length ? { baselineLogs: input.baselineLogs } : {});
    compareTokens = usage.samples
      .filter((sample) => sample.phase === REVIEW_VIEW_COMPARE_TOKEN_PHASE)
      .reduce((sum, sample) => sum + sample.totalTokens, 0);
    tokens = usage.total.totalTokens - compareTokens;
  }
  const decision = prepared.incremental;
  if (decision?.kind === "full" && !decision.silent && result.status !== "SUPERSEDED") {
    result = {
      ...result,
      validation: {
        ...result.validation,
        warnings: [...result.validation.warnings, { rule: "V12.full", path: "", message: `没有做增量重算，整份视图重新整理：${decision.reason}。` }],
      },
    };
  }
  if (result.status === "READY" && result.content) {
    result = withReadability(result, prepared);
    // §18.15: V23 reorders outside in against the code index, the units' dependencies come from it
    // (§18.5 ②), V22 marks units whose files fall apart; `readingPath` is written with or without an index.
    result = withReadingPath(result, diff, input.codeIndex);
    // project-profile §2.5.6: the review's API change detection, if it ran for this diff — through the
    // review context port's interfaceChangeImpact (consolidation-plan-2026-11 §2.3, 1.2 M5b).
    const impact = await input.interfaceChangeImpact?.impactFor(view.projectId, diff.baseSha, diff.headSha).catch(() => undefined);
    result = withUpstreamRisk(result, diff, impact);
  }
  const incremental = result.content?.incremental;
  const stats: ReviewViewStats = {
    ...(result.content ? reviewViewStats(result.content, diff) : diffOnlyStats(diff)),
    tokens,
    compareTokens,
    ...(incremental ? { carriedUnits: incremental.carriedUnits, rerunHunks: incremental.rerunHunks } : {}),
  };
  const statusReason = result.status === "READY" ? undefined : result.validation.fatal[0]?.message;
  const at = now().toISOString();
  const updated = await store.updateReviewView(view.id, {
    status: result.status,
    statusReason: statusReason ?? null,
    diff,
    view: result.content ?? null,
    validation: result.validation,
    stats,
    progress: null,
    baselineViewId: incremental?.baselineViewId ?? null,
    ...(result.status === "READY" ? { readyAt: at } : {}),
    ...(result.status === "SUPERSEDED" ? { supersededAt: at } : {}),
  }, { statuses: ["GENERATING"], viewTaskId: input.task.id });
  if (prepared.compare) {
    // §15.4: the auto comparison this task ran gets its round's tokens.
    const comparison = await store.findReviewViewComparison(prepared.compare.baseline.id, view.id, "auto");
    if (comparison?.taskId === input.task.id && comparison.status !== "CLOSED") {
      await store.updateReviewViewComparison(comparison.id, { tokens: compareTokens }, { taskId: input.task.id });
    }
  }
  if (updated && result.status === "READY") {
    await store.supersedeReviewViews({
      projectId: view.projectId,
      mergeRequestIid: view.mergeRequestIid,
      generation: view.generation,
      currentHeadSha: view.headSha,
      supersededAt: at,
    });
  }
  return { status: result.status, applied: Boolean(updated), ...(statusReason ? { statusReason } : {}) };
}

/** §15 on the finished content, whatever made it: one round, the batch merge or the generated-only view. */
function withReadability(result: ReviewViewNormalizeResult, prepared: PreparedReviewViewRun): ReviewViewNormalizeResult {
  const cleaned = cleanProcessText(
    withReadingOrder(result.content!, prepared.diff),
    prepared.context.review?.changeSummary,
    REVIEW_VIEW_LIMITS.batchSummary,
  );
  const coverage = reviewViewCoverage(cleaned.content.units, prepared.diff);
  const linkedIssues = (prepared.context.issues ?? []).slice(0, 3).map((issue) => ({
    iid: issue.iid,
    title: issue.title,
    ...(issue.webUrl ? { webUrl: issue.webUrl } : {}),
  }));
  const content: NormalizedReviewView = {
    ...cleaned.content,
    layout: prepared.layout,
    ...(linkedIssues.length ? { linkedIssues } : {}),
    coverage,
  };
  // §15.3.1: pairs every re-organized unit with the baseline's, once, here.
  const baseline = prepared.compare ? comparableView(prepared.compare.baseline) : undefined;
  const paired = baseline ? markMatchedPrevious(content, prepared.diff, baseline) : content;
  return {
    ...result,
    content: paired,
    validation: {
      ...result.validation,
      repairs: [...result.validation.repairs, ...cleaned.repairs],
      warnings: [...result.validation.warnings, ...checkSplitRationale(content), ...truncationWarnings(coverage)],
    },
  };
}

/** The normalizer's context: the view's generation, the lifecycle as it stands now (V9), and the review's findings. */
async function reviewViewContextOf(store: RunStore, prepared: PreparedReviewViewRun): Promise<ReviewViewContext> {
  const { view } = prepared;
  const lifecycle = await store.getMergeRequestLifecycle(view.projectId, view.mergeRequestIid);
  return {
    generation: view.generation,
    lifecycle: {
      // A lifecycle that vanished counts as closed: V9 then marks the view stale.
      status: lifecycle?.status ?? "CLOSED",
      generation: lifecycle?.generation ?? view.generation,
      headSha: lifecycle?.headSha ?? null,
    },
    findings: prepared.findings.map((finding) => ({
      ...(finding.category !== undefined ? { category: finding.category } : {}),
      ...(finding.severity !== undefined ? { severity: finding.severity } : {}),
    })),
  };
}

function defaultVerifier(prepared: PreparedReviewViewRun): ReviewViewVerifier {
  return createGitReviewViewVerifier({
    cwd: prepared.workspacePath,
    headSha: prepared.view.headSha,
    findingCount: prepared.findings.length,
    ticket: prepared.ticket,
    ...(prepared.runs ? { runs: prepared.runs } : {}),
    ...(prepared.codeIndex ? { codeIndex: prepared.codeIndex } : {}),
  });
}

/**
 * A single round's answer normalized the way finalize would, for a run that
 * goes on to the comparison round (§15.3.2) before it finalizes: the round's
 * own final message, the lifecycle as it stands now, the git verifier.
 */
export async function normalizeSingleRoundReviewView(
  store: RunStore,
  prepared: PreparedReviewViewRun,
  finalMessage: string,
  verifier?: ReviewViewVerifier,
): Promise<ReviewViewNormalizeResult> {
  return normalizeReviewView(
    finalMessage,
    prepared.diff,
    await reviewViewContextOf(store, prepared),
    verifier ?? defaultVerifier(prepared),
  );
}

// ---------------------------------------------------------------------------
// §15.3.2 Automatic comparison round
// ---------------------------------------------------------------------------

export interface RunAutoComparisonInput {
  store: RunStore;
  config: AppConfig;
  task: Pick<Task, "id" | "project">;
  prepared: PreparedReviewViewRun;
  /** The view answer as normalized; the round runs only after a READY one. */
  viewResult: ReviewViewNormalizeResult;
  /**
   * Runs the comparison round's agent against `previous.json`. Throws only
   * for task-level failures (cancelled, lost claim); the worker writes the
   * phase markers around the round's output, so its tokens are metered apart.
   */
  runRound(): Promise<ReviewViewRoundOutcome>;
  stopIfCancelled(): Promise<void>;
  log(message: string): unknown;
  /** Injectable for tests; defaults to the git verifier in the workspace. */
  verifier?: ReviewViewVerifier;
  now?: () => Date;
}

export type AutoComparisonOutcome =
  | { ran: false; reason: string }
  | { ran: true; comparisonId: string; status: "READY" | "FAILED"; reason?: string };

/**
 * §15.3.2: after the view answer passed, asks the same conversation what
 * became of the baseline's suggestion items, applies V16 and stores the
 * result as the `auto` comparison of (baseline, this view). Skipped — no
 * row, no tokens — when the view is not READY, there is no baseline or it
 * has no items (§15.9-5), or the project no longer gets review views
 * (§14.8). A failed round fails only the comparison, never the view.
 */
export async function runAutoComparison(input: RunAutoComparisonInput): Promise<AutoComparisonOutcome> {
  const { store, prepared, viewResult } = input;
  const now = input.now ?? (() => new Date());
  if (viewResult.status !== "READY" || !viewResult.content) {
    return { ran: false, reason: `视图未就绪（${viewResult.status}）` };
  }
  const baseline = prepared.compare?.baseline;
  const previous = prepared.compare?.previous;
  if (!baseline) {
    return { ran: false, reason: "没有可作基线的视图" };
  }
  if (!previous) {
    return { ran: false, reason: `基线视图 ${baseline.id} 没有建议条目` };
  }
  const decision = await decideProjectReviewView({ store, config: input.config }, input.task.project);
  if (!decision.enabled) {
    return { ran: false, reason: "本项目未开启审查视图" };
  }

  const { view } = prepared;
  const created = await store.createReviewViewComparison({
    projectId: view.projectId,
    mergeRequestIid: view.mergeRequestIid,
    fromViewId: baseline.id,
    toViewId: view.id,
    kind: "auto",
    status: "GENERATING",
    taskId: input.task.id,
  });
  let comparison = created.comparison;
  if (!created.created) {
    // A regenerate of this view runs the round again on the same row.
    const reset = await store.updateReviewViewComparison(comparison.id, {
      status: "GENERATING",
      statusReason: null,
      taskId: input.task.id,
      tokens: null,
      content: null,
      validation: null,
      readyAt: null,
    }, { statuses: ["GENERATING", "READY", "FAILED"] });
    if (!reset) {
      return { ran: false, reason: `对比记录 ${comparison.id} 已关闭` };
    }
    comparison = reset;
  }
  const settle = async (
    patch: Parameters<RunStore["updateReviewViewComparison"]>[1],
  ): Promise<void> => {
    await store.updateReviewViewComparison(comparison.id, patch, { statuses: ["GENERATING"], taskId: input.task.id });
  };
  const fail = async (reason: string): Promise<AutoComparisonOutcome> => {
    await settle({ status: "FAILED", statusReason: reason });
    await input.log(`Review view ${view.id}: comparison with ${baseline.id} failed: ${reason}`);
    return { ran: true, comparisonId: comparison.id, status: "FAILED", reason };
  };

  try {
    await writeReviewViewPreviousInput(prepared.inputs, previous);
  } catch (error) {
    await input.stopIfCancelled();
    return fail(`无法写入对比输入：${messageOf(error)}`);
  }
  await input.log(`Review view ${view.id}: comparing ${previous.items.length} suggestion items of ${baseline.id}`);
  const outcome = await input.runRound();
  if (!outcome.ok) {
    return fail(outcome.reason);
  }
  const normalized = await normalizeAutoComparison({
    finalMessage: outcome.finalMessage,
    previous,
    view: viewResult.content,
    diff: prepared.diff,
    verifier: input.verifier ?? defaultVerifier(prepared),
  }).catch((error: unknown) => ({ ok: false as const, reason: `核实出错：${messageOf(error)}` }));
  if (!normalized.ok) {
    return fail(normalized.reason);
  }
  await settle({
    status: "READY",
    statusReason: null,
    content: normalized.content,
    validation: normalized.validation,
    readyAt: now().toISOString(),
  });
  return { ran: true, comparisonId: comparison.id, status: "READY" };
}

// ---------------------------------------------------------------------------
// §13.2 Batched runs
// ---------------------------------------------------------------------------

/** One agent round of a batched run. */
export type ReviewViewRound =
  | { kind: "plan"; label: string }
  | {
    kind: "group";
    index: number;
    total: number;
    title: string;
    label: string;
    /** §17.2: the round's own input directory, relative to the workspace. */
    inputDir: string;
  };

/** What a round left: the agent's final message, or why there is none (runner error, non-zero exit). */
export type ReviewViewRoundOutcome =
  | { ok: true; finalMessage: string }
  | { ok: false; reason: string };

/**
 * §17.2: handed to every group round. `signal` aborts when the run stops
 * early (a new head, the task failing in another round): the round should
 * end its agent process then.
 */
export interface ReviewViewRoundControl {
  signal: AbortSignal;
}

export interface RunBatchedReviewViewInput {
  store: RunStore;
  task: Pick<Task, "id">;
  prepared: PreparedReviewViewRun;
  /**
   * Runs one agent round against the inputs just written. Must throw only
   * for task-level failures (cancelled, lost claim); a round that merely
   * failed returns `{ ok: false }`. Group rounds may run concurrently
   * (§17.2), up to `concurrency` at a time.
   */
  runRound(round: ReviewViewRound, control: ReviewViewRoundControl): Promise<ReviewViewRoundOutcome>;
  log(message: string): unknown;
  /** Injectable for tests; defaults to the git verifier in the workspace. */
  verifier?: ReviewViewVerifier;
  normalizeOptions?: Omit<NormalizeReviewViewOptions, "hunkScope">;
  /** §18.5 ②: the head's code index, for the planning round's `codeLinks`. */
  codeIndex?: CodeIndex;
  /** §17.2 `REVIEW_VIEW_GROUP_CONCURRENCY`: group rounds running at once; 1 when absent. */
  concurrency?: number;
  /**
   * §17.2: how often V9 is checked while group rounds run, so a new head
   * stops every running round without waiting for one to finish. 30 s when
   * absent; 0 turns the timer off (checks before and after each round remain).
   */
  staleCheckIntervalMs?: number;
}

const DEFAULT_STALE_CHECK_INTERVAL_MS = 30_000;

/**
 * §13.2 / §17: plans the groups, then organizes them one round each, up to
 * `concurrency` rounds at a time, each normalized on its own (its own 20 s
 * verification budget). After the plan, and again each time a group
 * finishes, the merged content so far is published on the row while it stays
 * GENERATING (§17.1): finished groups as they are, the rest as `pending`
 * placeholders. V9 is checked before every round, after every round and on a
 * timer while rounds run: a new head aborts every running round and the run
 * returns SUPERSEDED, keeping whatever groups were finished.
 */
export async function runBatchedReviewView(input: RunBatchedReviewViewInput): Promise<ReviewViewNormalizeResult> {
  const { store, prepared } = input;
  const { view, diff, context, budget } = prepared;
  const guard = { statuses: ["GENERATING" as const], viewTaskId: input.task.id };
  // §13.8-2: once planned, every group's status rides along with the counts.
  let groupProgress: ReviewViewProgressGroup[] | undefined;
  const progressOf = (phase: "plan" | "units", groupsDone: number, groupsTotal: number): ReviewViewProgress => ({
    phase,
    groupsDone,
    groupsTotal,
    ...(groupProgress ? { groups: groupProgress.map((group) => ({ ...group })) } : {}),
  });
  const writeRow = async (patch: Parameters<RunStore["updateReviewView"]>[1]): Promise<void> => {
    const updated = await store.updateReviewView(view.id, patch, guard);
    if (!updated) {
      throw new Error(`Review view ${view.id} is no longer waiting for this task`);
    }
  };
  const progress = (phase: "plan" | "units", groupsDone: number, groupsTotal: number): Promise<void> =>
    writeRow({ progress: progressOf(phase, groupsDone, groupsTotal) });

  const planContext = await reviewViewContextOf(store, prepared);
  const planStale = staleReviewViewResult(diff, planContext);
  if (planStale) {
    return planStale;
  }
  const incremental = prepared.incremental?.kind === "incremental" ? prepared.incremental.plan : undefined;
  // §16.3: each entry is one group; `carry` when it continues a baseline group.
  const entries: Array<{ group: PlannedGroup; carry?: IncrementalGroupPlan }> = [];
  let plan: ReviewViewPlan;
  if (incremental) {
    entries.push(...incremental.groups.map((carry) => ({
      group: {
        title: carry.title,
        summary: carry.summary,
        hunkIds: carry.hunkIds,
        ...(carry.synthetic ? { synthetic: true as const } : {}),
        // §18.13.2: a baseline group keeps its links, by baseline ids.
        planId: carry.baselineGroupId,
        ...(carry.dependsOn ? { dependsOn: carry.dependsOn } : {}),
      },
      carry,
    })));
    await input.log(
      `Review view incremental from ${incremental.baseline.viewId}: ${incremental.carriedUnits} units ` +
        `(${incremental.carriedHunks}/${incremental.totalHunks} hunks) carried; ` +
        entries.map((entry, index) => `g${index + 1}「${entry.group.title}」` +
          (entry.carry!.rerunHunkIds.length === 0 ? " carried whole" : ` reruns ${entry.carry!.rerunHunkIds.length} hunks`)).join(", ") +
        (incremental.unassignedHunkIds.length > 0 ? `; ${incremental.unassignedHunkIds.length} new hunks to plan` : ""),
    );
    plan = { groups: [], repairs: [], warnings: [] };
    if (incremental.unassignedHunkIds.length > 0) {
      // The small planning round: only the hunks no baseline group could take.
      const newDiff = groupDiffOf(diff, incremental.unassignedHunkIds);
      await progress("plan", 0, 0);
      await writeReviewViewPlanInputs(
        prepared.inputs,
        newDiff,
        context,
        budget,
        entries.map((entry) => ({ groupId: existingGroupId(entry.carry!.baselineGroupId), title: entry.group.title, summary: entry.group.summary })),
        input.codeIndex,
      );
      const outcome = await input.runRound({ kind: "plan", label: "规划新增改动" }, { signal: new AbortController().signal });
      const newPlan = planReviewViewGroups(outcome.ok ? outcome.finalMessage : undefined, newDiff, budget, outcome.ok ? undefined : outcome.reason);
      await input.log(
        `Review view plan for new hunks: ${newPlan.groups.length} groups` +
          (newPlan.fallbackReason ? ` by directory (${newPlan.fallbackReason})` : ""),
      );
      // The small plan numbers its groups from g1 again: keep its ids apart from the baseline's (!220 review).
      entries.push(...newPlan.groups.map((group) => ({ group: namespaceNewGroup(group) })));
      plan = { ...plan, repairs: newPlan.repairs, warnings: newPlan.warnings };
    }
    plan = { ...plan, groups: entries.map((entry) => entry.group) };
  } else {
    await progress("plan", 0, 0);
    await writeReviewViewPlanInputs(prepared.inputs, diff, context, budget, undefined, input.codeIndex);
    const planOutcome = await input.runRound({ kind: "plan", label: "规划" }, { signal: new AbortController().signal });
    plan = planReviewViewGroups(
      planOutcome.ok ? planOutcome.finalMessage : undefined,
      diff,
      budget,
      planOutcome.ok ? undefined : planOutcome.reason,
    );
    await input.log(
      plan.fallbackReason
        ? `Review view plan failed (${plan.fallbackReason}); ${plan.groups.length} groups by top-level directory`
        : `Review view plan: ${plan.groups.length} groups, ${plan.repairs.length} repairs` +
          `${plan.groups.length ? ` — ${plan.groups.map((group, index) => `g${index + 1}「${group.title}」${group.hunkIds.length} hunks`).join(", ")}` : ""}`,
    );
    entries.push(...plan.groups.map((group) => ({ group })));
  }

  const verifier = input.verifier ?? defaultVerifier(prepared);
  const total = entries.length;
  const parallel = (input.concurrency ?? 1) > 1 && total > 1;
  const batch = plan.batch ?? fallbackBatch(context.mergeRequest.title, plan.groups);
  // The previous overview can describe fixed findings even when most hunks are unchanged.
  const currentSummary = context.review?.changeSummary?.trim();
  if (incremental && currentSummary) batch.summary = fitChars(currentSummary, REVIEW_VIEW_LIMITS.batchSummary);
  const planSummary: NonNullable<ReviewViewAgentContext["plan"]> = {
    batch,
    groups: entries.map((entry, position) => ({
      groupId: `g${position + 1}`,
      title: entry.group.title,
      summary: entry.group.summary,
      hunkCount: entry.group.hunkIds.length,
    })),
  };
  groupProgress = entries.map((entry, position) => ({ groupId: `g${position + 1}`, title: entry.group.title, status: "pending" }));
  const outcomes: Array<ReviewViewGroupOutcome | undefined> = new Array(total).fill(undefined);
  const finished = () => outcomes.filter((outcome) => outcome !== undefined).length;

  // §17.1: the content so far, every unfinished group as a placeholder. Row
  // writes from parallel rounds go through one chain, so a slower write never
  // lands after a newer one. The diff goes with the first publish only: it
  // does not change, and it is large.
  let diffPublished = false;
  let writes: Promise<void> = Promise.resolve();
  const enqueueWrite = (patchOf: () => Parameters<RunStore["updateReviewView"]>[1]): Promise<void> => {
    writes = writes.then(() => writeRow(patchOf()));
    return writes;
  };
  const publishProgress = (): Promise<void> => enqueueWrite(() => ({ progress: progressOf("units", finished(), total) }));
  const publish = (): Promise<void> => enqueueWrite(() => {
    const partial = mergeReviewViewGroups({
      diff,
      plan,
      outcomes: entries.map((entry, position) => outcomes[position] ?? { group: entry.group, pending: true as const }),
      batch,
    });
    const patch = {
      ...(diffPublished ? {} : { diff }),
      ...(partial.content ? { view: partial.content } : {}),
      progress: progressOf("units", finished(), total),
    };
    diffPublished = true;
    return patch;
  });

  // Stops every round: a new head (V9), or a task-level failure in one round.
  const stopController = new AbortController();
  // Fields, not `let`s: they are set inside the rounds' closures.
  const run: { stopped?: ReviewViewNormalizeResult; failure?: { error: unknown } } = {};
  const stopStale = async (result: ReviewViewNormalizeResult, where: string): Promise<void> => {
    if (run.stopped || run.failure) {
      return;
    }
    run.stopped = result;
    stopController.abort();
    await input.log(`Review view stopped ${where}: ${result.validation.fatal[0]?.message ?? "stale"}`);
  };
  const checkStale = async (where: string): Promise<ReviewViewContext | undefined> => {
    const current = await reviewViewContextOf(store, prepared);
    const stale = staleReviewViewResult(diff, current);
    if (stale) {
      await stopStale(stale, where);
      return undefined;
    }
    return current;
  };

  const runGroup = async (position: number): Promise<void> => {
    const { group, carry } = entries[position]!;
    const groupId = `g${position + 1}`;
    const index = position + 1;
    const viewContext = await checkStale(`before group ${index}/${total}`);
    if (!viewContext || run.stopped || run.failure) {
      return;
    }
    groupProgress![position]!.status = "running";
    await publishProgress();

    // §16.3: carried units are normalized like an answer, on this head, without an agent.
    let carried: ReviewViewNormalizeResult | undefined;
    if (carry?.carriedAnswer) {
      const scope = new Set(carry.carriedUnits.flatMap((unit) => unit.hunkIds));
      const result = await normalizeReviewView(carry.carriedAnswer, diff, viewContext, verifier, { ...input.normalizeOptions, hunkScope: scope, carried: true });
      if (result.status === "SUPERSEDED") {
        await stopStale(result, `in group ${index}/${total}`);
        return;
      }
      carried = result.status === "READY" && result.content ? { ...result, content: markCarriedUnits(result.content, carry.carriedUnits) } : result;
      await input.log(
        result.status === "READY"
          ? `Review view group ${index}/${total} carried ${result.content!.units.length} units, ` +
            `${result.validation.repairs.length} repairs, ${result.validation.warnings.length} warnings`
          : `Review view group ${index}/${total} carried units failed validation: ${result.validation.fatal[0]?.message ?? "fatal"}`,
      );
    }
    const roundHunkIds = carry ? carry.rerunHunkIds : group.hunkIds;
    const incrementalFields = carry ? { ...(carried ? { carried } : {}), roundHunkIds } : {};
    const finish = async (outcome: ReviewViewGroupOutcome, ok: boolean): Promise<void> => {
      outcomes[position] = outcome;
      groupProgress![position]!.status = ok ? "done" : "failed";
      await publish();
    };
    if (roundHunkIds.length === 0) {
      await finish({ group, ...incrementalFields }, carried?.status === "READY");
      return;
    }

    // Rounds one at a time keep the single input directory (and the e2e fake
    // agent's fixed path); parallel rounds each get their own.
    const inputDir = parallel ? reviewViewGroupInputDir(groupId) : REVIEW_VIEW_INPUT_DIR;
    const roundContext: ReviewViewAgentContext = {
      ...context,
      group: {
        index,
        total,
        title: group.title,
        summary: group.summary,
        ...(carried?.content ? { carriedUnits: carried.content.units.map((unit) => ({ title: unit.title })) } : {}),
      },
      plan: planSummary,
    };
    const roundDiff = groupDiffOf(diff, roundHunkIds);
    await (parallel
      ? writeReviewViewGroupInputs(prepared.inputs, groupId, roundDiff, roundContext, input.codeIndex)
      : writeReviewViewInputs(prepared.inputs, roundDiff, roundContext, input.codeIndex, reviewViewInputRound(groupId)));
    if (run.stopped || run.failure) {
      return;
    }
    const outcome = await input.runRound(
      { kind: "group", index, total, title: group.title, label: `第 ${index}/${total} 组「${group.title}」`, inputDir },
      { signal: stopController.signal },
    );
    if (run.stopped || run.failure) {
      // Aborted with the rest: its outcome says nothing about the group.
      return;
    }
    if (!outcome.ok) {
      await input.log(`Review view group ${index}/${total} failed: ${outcome.reason}`);
      await finish({ group, failure: outcome.reason, ...incrementalFields }, carried?.status === "READY");
      return;
    }
    const afterContext = await reviewViewContextOf(store, prepared);
    const result = await normalizeReviewView(outcome.finalMessage, diff, afterContext, verifier, {
      ...input.normalizeOptions,
      hunkScope: new Set(roundHunkIds),
    });
    if (result.status === "SUPERSEDED") {
      await stopStale(result, `after group ${index}/${total}`);
      return;
    }
    await input.log(
      result.status === "READY"
        ? `Review view group ${index}/${total} organized: ${result.content!.units.length} units, ` +
          `${result.validation.repairs.length} repairs, ${result.validation.warnings.length} warnings`
        : `Review view group ${index}/${total} failed validation: ${result.validation.fatal[0]?.message ?? "fatal"}`,
    );
    await finish({ group, result, ...incrementalFields }, result.status === "READY" || carried?.status === "READY");
  };

  await publish();
  const staleCheckIntervalMs = input.staleCheckIntervalMs ?? DEFAULT_STALE_CHECK_INTERVAL_MS;
  const concurrency = Math.max(1, Math.min(input.concurrency ?? 1, total));
  let staleCheck: Promise<unknown> = Promise.resolve();
  const staleTimer = staleCheckIntervalMs > 0
    ? setInterval(() => {
      // One check at a time; a store error here is left to the next round's own check.
      staleCheck = staleCheck.then(() => checkStale("while groups were running")).catch(() => undefined);
    }, staleCheckIntervalMs)
    : undefined;
  let next = 0;
  const lane = async (): Promise<void> => {
    while (!run.stopped && !run.failure && next < total) {
      const position = next;
      next += 1;
      try {
        await runGroup(position);
      } catch (error) {
        // A task-level failure (cancelled, lost claim, row taken over): the others stop too.
        if (!run.failure) {
          run.failure = { error };
          stopController.abort();
        }
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: concurrency }, lane));
  } finally {
    if (staleTimer) {
      clearInterval(staleTimer);
    }
    await staleCheck;
    await writes.catch(() => undefined);
  }
  if (run.failure) {
    throw run.failure.error;
  }
  if (run.stopped) {
    return withPublishedGroups(run.stopped, diff, plan, entries, outcomes, batch);
  }
  await progress("units", total, total);
  const merged = mergeReviewViewGroups({
    diff,
    plan,
    outcomes: outcomes.map((outcome) => outcome!),
    batch,
  });
  return incremental ? withIncrementalSummary(merged, incremental, outcomes.map((outcome) => outcome!), entries.length - incremental.groups.length) : merged;
}

/**
 * §17.1: a run stopped by a new head keeps the groups it finished. They go
 * into the SUPERSEDED result's content, every unfinished group as 「未整理」
 * with the reason; with no finished group there is nothing worth keeping.
 */
function withPublishedGroups(
  stopped: ReviewViewNormalizeResult,
  diff: DiffSnapshot,
  plan: ReviewViewPlan,
  entries: Array<{ group: PlannedGroup }>,
  outcomes: Array<ReviewViewGroupOutcome | undefined>,
  batch: { title: string; summary: string },
): ReviewViewNormalizeResult {
  if (!outcomes.some((outcome) => outcome && (outcome.result?.status === "READY" || outcome.carried?.status === "READY"))) {
    return stopped;
  }
  const reason = `生成在完成前停止：${stopped.validation.fatal[0]?.message ?? "视图已过期"}`;
  const kept = mergeReviewViewGroups({
    diff,
    plan,
    outcomes: entries.map((entry, position) => outcomes[position] ?? { group: entry.group, failure: reason }),
    batch,
  });
  return kept.content ? { ...stopped, content: kept.content } : stopped;
}

/**
 * §16.3: records how the view was put together, in the content
 * (`incremental`) and as a `V12.incremental` warning; the plan's dropped
 * finding references become repairs.
 */
function withIncrementalSummary(
  result: ReviewViewNormalizeResult,
  plan: IncrementalPlan,
  outcomes: ReviewViewGroupOutcome[],
  newGroups: number,
): ReviewViewNormalizeResult {
  if (result.status !== "READY" || !result.content) {
    return result;
  }
  const carriedUnits = result.content.units.filter((unit) => unit.carriedFrom);
  const carriedHunks = carriedUnits.reduce((sum, unit) => sum + unit.hunkIds.length, 0);
  const carriedGroups = outcomes.filter((outcome) => outcome.roundHunkIds?.length === 0).length;
  const summary: ReviewViewIncremental = {
    baselineViewId: plan.baseline.viewId,
    baselineHeadSha: plan.baseline.headSha,
    totalHunks: plan.totalHunks,
    carriedHunks,
    rerunHunks: plan.totalHunks - carriedHunks,
    carriedUnits: carriedUnits.length,
    carriedGroups,
    rerunGroups: outcomes.length - carriedGroups,
    newGroups,
  };
  return {
    ...result,
    content: { ...result.content, incremental: summary },
    validation: {
      ...result.validation,
      warnings: [
        ...result.validation.warnings,
        {
          rule: "V12.incremental",
          path: "",
          message: `增量重算：基于上一版视图（head ${plan.baseline.headSha.slice(0, 8)}）沿用 ${summary.carriedUnits} 个单元、` +
            `${summary.carriedHunks}/${summary.totalHunks} 个 hunk；${summary.carriedGroups} 组整组沿用，` +
            `${summary.rerunGroups} 组重新整理（其中新组 ${summary.newGroups} 个），重新整理 ${summary.rerunHunks} 个 hunk。`,
        },
      ],
    },
  };
}

function diffOnlyStats(diff: DiffSnapshot): ReviewViewStats {
  return {
    units: 0,
    humanUnits: 0,
    hunks: diff.files.reduce((sum, file) => sum + file.hunks.length, 0),
    changedLines: diff.files.reduce((sum, file) => sum + file.additions + file.deletions, 0),
    evidence: 0,
    unverified: 0,
  };
}

/** The view task failed before it could finish the row: FAILED with the error, if it still owns it. */
export async function failReviewViewRun(
  store: RunStore,
  task: Pick<Task, "id" | "payload">,
  viewId: string,
  reason: string,
): Promise<boolean> {
  const updated = await store.updateReviewView(
    viewId,
    { status: "FAILED", statusReason: reason },
    { statuses: ["GENERATING"], viewTaskId: task.id },
  );
  return Boolean(updated);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// consolidation-plan-2026-11 1.2 M8d-4: moved to the kernel / shared; re-exported under their names so module code and tests keep their imports.
export { finalAssistantMessage, reviewResultOfLogs };
