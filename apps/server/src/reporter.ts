import { approvedPlanReference } from "./plan-artifacts.ts";
import { isAgyIssuePlan } from "./coding-agent-addons.ts";
import { hasIssuePublication } from "./worker-support/issue-plan.ts";
import { buildPlanArchiveUrl } from "./worker-support/misc.ts";
import { isPublicMergeRequestAsk, savedRunnerRoute } from "./runner-route.ts";
import { publicMrQuestionFromTask } from "./review-question/public-task.ts";

import { GitLabRequestError } from "@ci-agent/gitlab";
import type {
  CreateIssueDiscussionNoteRequest,
  CreateIssueNoteRequest,
  CreateMergeRequestDiscussionNoteRequest,
  CreateMergeRequestDiscussionRequest,
  CreateNoteRequest,
  GitLabCreatedDiscussion,
  GitLabNote,
  GitLabClient,
  GitLabDiscussionPosition,
  GitLabMergeRequestDetails,
  UpdateIssueNoteRequest,
  UpdateNoteRequest,
} from "@ci-agent/gitlab";
import {
  finalAssistantMessage,
  parseAgentTranscript,
  parseAgentTokenUsage,
  isReviewPayloadShape,
  parseReviewPayload,
  preferenceOriginSuffix,
  profileCiteFooter,
  reviewPayloadTextOf,
  reviewScreenshots,
  stripAnsi,
  type AgentLog,
  type AgentTranscriptItem,
  type LogStream,
  type ReviewExtractionFunnel,
  type ReviewParseFailure,
  type ReviewParseFailureDetail,
  type ReviewViewFindingDiscussion,
  type Task,
  type TaskRunPreference,
} from "@ci-agent/shared";
import { claudeReviewMessages } from "./agents/claude/review-transcript.ts";
import { autoFixFromTaskPayload, type AutoFixPayloadSummary } from "./auto-fix-payload.ts";
import { runnerContextReuseFromPayload } from "./context-reuse.ts";
import { credentialAttributionNoteLine } from "./credential-attribution.ts";
import { extractFencedJsonBlocks, extractJsonCandidates, type JsonExtractionFailure } from "./json-extraction.ts";
import { providerResolvedFromTask } from "./provider-config.ts";
import { localizedCategory, localizedSeverity, normalizeReviewTaxonomy } from "./review-taxonomy.ts";
import { COMMENT_LIST_ALIASES, validateReviewPayload } from "./review-schema.ts";
import { triggerTraits } from "./trigger-traits.ts";
import { readDockerLiveQuestionPin } from "./runtime/docker/live-question-task.ts";
import { citedSeqs, taskProfilePayload } from "./review-citations.ts";
import {
  extractLatestIssuePlanWorkspaceChanges,
  isIssuePlanWorkspaceChangesLog,
  renderIssuePlanWorkspaceChangesMarkdown,
} from "./workspace-changes.ts";

const MAX_NOTE_LENGTH = 60_000;

/** GitLab executes quick actions on note creation and update, before Markdown rendering. */
export function renderPublicAskAnswer(answer: string): string {
  return answer.replaceAll("\r", "").replace(/^([^\S\n]*)\//gm, "$1&#47;").slice(0, MAX_NOTE_LENGTH);
}
const REPORT_RETRY_DELAYS_MS = [60_000, 5 * 60_000, 15 * 60_000] as const;
const TEXT_PREVIEW_LENGTH = 1_200;
const FINAL_SUMMARY_LENGTH = 2_000;
const REVIEW_COMMENT_PREVIEW_LIMIT = 5;

export interface GitLabNoteClient {
  createMergeRequestNote(request: CreateNoteRequest): Promise<GitLabNote | void>;
  createIssueNote(request: CreateIssueNoteRequest): Promise<GitLabNote | void>;
  updateMergeRequestNote?(request: UpdateNoteRequest): Promise<void>;
  getMergeRequestNote?: GitLabClient["getMergeRequestNote"];
  listRecentMergeRequestNotes?: GitLabClient["listRecentMergeRequestNotes"];
  getCurrentUser?: GitLabClient["getCurrentUser"];
  updateIssueNote?(request: UpdateIssueNoteRequest): Promise<void>;
  createMergeRequestDiscussion?(request: CreateMergeRequestDiscussionRequest): Promise<GitLabCreatedDiscussion | undefined | void>;
  createMergeRequestDiscussionNote?(request: CreateMergeRequestDiscussionNoteRequest): Promise<GitLabNote | void>;
  createIssueDiscussionNote?(request: CreateIssueDiscussionNoteRequest): Promise<GitLabNote | void>;
  getMergeRequest?(projectId: number | string, mergeRequestIid: number): Promise<GitLabMergeRequestDetails>;
}

export interface ReviewComment {
  body: string;
  category?: string;
  severity?: string;
  title?: string;
  location?: {
    path: string;
    line: number;
  };
  /** project-profile-design §4.4: the profile rules the agent says this finding violates, as written (`["P-12"]`). */
  profileRuleIds?: unknown[];
}

export type { ReviewExtractionFunnel } from "@ci-agent/shared";

/**
 * What `reportSuccess` hands back to the worker for persistence: the parsing
 * funnel (as before) plus, when the message carried review JSON that failed to
 * parse or failed schema validation, an observability-only failure record.
 *
 * `parseFailure` never affects what was reported to GitLab -- extraction is
 * best-effort and completes regardless. It exists so that a malformed or
 * off-shape payload leaves a durable trace instead of being silently dropped.
 */
export interface ReviewReportOutcome {
  funnel: ReviewExtractionFunnel;
  parseFailure?: ReviewParseFailure;
  /**
   * The GitLab discussion each published comment landed in, by its index in
   * the parsed `comments[]`. Only set by `reportSuccess` once discussions were
   * written; comments whose discussion could not be created are absent. The
   * review view keeps these to link adopted suggestions back (§6.3).
   */
  findingDiscussions?: ReviewViewFindingDiscussion[];
  /** project-profile-design §4.4: rules cited by the published findings, kept to the ones this task was given. */
  profileCitedSeqs?: number[];
}

/**
 * The full result of one extraction pass: the comments to publish plus the
 * observability record. `reportSuccess` computes this once, up front, so the
 * record can be persisted before any GitLab write (issue #58 review).
 */
interface ReviewExtraction extends ReviewReportOutcome {
  comments: ReviewComment[];
}

function reviewOutcomeFromTranscript(transcript: AgentTranscriptItem[], task: Pick<Task, "trigger">): ReviewExtraction {
  return extractReviewCommentsWithDiagnostics(transcript, triggerTraits(task.trigger).mrContext === "review");
}

/**
 * Builds the persistable outcome for one extraction pass.
 *
 * The funnel is kept for EVERY task that reaches the review-discussion path --
 * unexpected extraction behaviour on non-review output must stay visible (see
 * `reportSuccess`). The `parseFailure` record, however, is a statement that
 * output violated the *review* prompt contract, and only review-context
 * triggers are under that contract. Non-review MR triggers that fall through
 * to this path (MR_FIX_PLAN*, SLASH_FIX, CI_REBASE, ...) legitimately emit
 * other structured JSON -- e.g. the fenced `{"result":"fixed"}` an approved
 * plan implementation is *required* to end with -- which has no `comments` or
 * `changeSummary` and would otherwise persist a `reviewParseFailure(schema)`
 * on every healthy completion, polluting the task API and any alerting built
 * on it (a previous review review).
 */
function reportOutcomeOf(extraction: ReviewExtraction, task: Pick<Task, "trigger">): ReviewReportOutcome {
  return {
    funnel: extraction.funnel,
    ...(extraction.parseFailure && triggerTraits(task.trigger).mrContext === "review"
      ? { parseFailure: extraction.parseFailure }
      : {}),
  };
}

export interface SuppressedStatusNoteInput {
  status: string;
  title: string;
  lines: string[];
}

interface DiscussionRefs {
  baseSha: string;
  startSha: string;
  headSha: string;
}

interface ReviewResult {
  changeSummary?: string;
  comments: ReviewComment[];
  structured: boolean;
}

function commitsStatusMarker(task: Task) {
  return `<!-- ci-agent:commits-task=${task.id} -->`;
}

export class GitLabReporter {
  constructor(
    private readonly client: GitLabNoteClient | GitLabClient,
    private readonly taskUrlBase: string,
  ) {}

  async reportQueued(task: Task): Promise<string | undefined> {
    const terminalCommits = task.trigger === "CI_COMMITS" && task.status !== "PENDING" && task.status !== "RUNNING";
    const body = formatGitLabTaskNote({
      task,
      status: task.status,
      title: terminalCommits ? "CI Agent 提交整理" : "CI Agent 任务已排队",
      lines: [terminalCommits ? "正在回写提交整理结果。" : "任务已接收，正在等待 runner 执行。"],
      taskUrl: this.taskUrl(task.id),
    });
    const recoverable = task.mergeRequest && !task.statusNoteId && !sourceDiscussionId(task.payload) &&
      (task.trigger === "CI_COMMITS" || readDockerLiveQuestionPin(task) || (isPublicMergeRequestAsk(task) && publicMrQuestionFromTask(task)));
    try {
      const noteId = await this.writeTaskNote(task, body);
      return noteId ?? (recoverable ? await this.findCreatedStatusNote(task, body) : undefined);
    } catch (error) {
      const outcome = classifyGitLabReportError(error);
      if (recoverable && outcome.retryable && outcome.statusCode !== 429) {
        const noteId = await this.findCreatedStatusNote(task, body);
        if (noteId) return noteId;
      }
      throw error;
    }
  }

  async recoverCommitsStatusNote(task: Task): Promise<string | undefined> {
    if (task.trigger !== "CI_COMMITS" || task.statusNoteId) return;
    return this.findCreatedStatusNote(task, undefined);
  }

  private async findCreatedStatusNote(task: Task, body: string | undefined): Promise<string | undefined> {
    const iid = task.mergeRequest?.iid;
    if (!iid || !this.client.getCurrentUser || !this.client.listRecentMergeRequestNotes) return;
    const projectId = task.project.id;
    const signal = AbortSignal.timeout(2_500);
    try {
      const [bot, notes] = await Promise.all([
        this.client.getCurrentUser(signal),
        this.client.listRecentMergeRequestNotes(projectId, iid, signal),
      ]);
      if (!bot.id) return;
      // Only a server-authored commits status can survive a process restart without the original body.
      const expected = body?.replaceAll("\r", "").trimEnd();
      const prefix = `<!-- ci-agent:comment-kind=status trigger=CI_COMMITS -->\n${commitsStatusMarker(task)}\n`;
      const matching = notes.filter(note => note.author?.id === bot.id && note.project_id === projectId &&
        note.noteable_iid === iid && note.noteable_type === "MergeRequest" && note.system === false &&
        note.internal !== true && note.confidential !== true &&
        (note.internal === false || note.confidential === false) &&
        (expected === undefined ? note.body?.startsWith(prefix) : note.body === expected));
      if (matching.length !== 1) return;
      const id = String(matching[0]?.id);
      return /^[1-9][0-9]*$/.test(id) ? id : undefined;
    } catch {
      // Until the original write is confirmed, status-note creation remains failed.
      return undefined;
    }
  }

  /**
   * Reports a completed task back to GitLab. Returns a `ReviewReportOutcome`
   * -- the review-comment parsing funnel (see `ReviewExtractionFunnel`) plus,
   * when the message carried review JSON that failed to parse or failed schema
   * validation, an observability-only `parseFailure` record -- when this call
   * produced one (i.e. it reached `writeReviewDiscussions`), or `undefined`
   * otherwise (non-MR tasks, or when an auto-fix/follow-up reply
   * short-circuited before reaching the review-discussion path).
   *
   * Note that "reached `writeReviewDiscussions`" is *not* the same as "is a
   * review task": every MR-scoped trigger that is neither MR_AUTO_FIX nor
   * MR_REVIEW_FOLLOWUP falls through to that path, so SLASH_FIX, SLASH_BATCH,
   * MR_FIX_PLAN* and CI_REBASE also produce a funnel -- typically an all-zero
   * one, since their output carries no review JSON. Consumers computing review
   * parse-conversion rates must therefore filter by trigger (see
   * `isMergeRequestReviewContextTask`); the funnel is deliberately recorded for
   * all of them so that unexpected extraction behaviour on non-review output
   * stays visible rather than being discarded at write time.
   *
   * The outcome is returned rather than stashed on a shared field so that
   * callers get the exact result of *their own* call, with no risk of a
   * concurrent `reportSuccess` call (e.g. under `TASK_QUEUE_CONCURRENCY > 1`)
   * overwriting it first.
   */
  async reportSuccess(
    task: Task,
    output: string[] | AgentLog[],
    options: {
      baselineLogs?: AgentLog[];
      reviewViewUrl?: string;
      /** §20.5: the view is generated on its first open; said next to the link. */
      reviewViewDeferred?: boolean;
      /**
       * Findings kept off GitLab, by index in `comments[]` (the project profile's output filter,
       * project-profile-design §2.2.8). Decided before the writeback by the modules' writeback hooks (1.2 P3-1).
       */
      hiddenFindingIndexes?: readonly number[];
      /**
       * Lines at the end of the summary note, from the modules' writeback hooks (1.2 P3-1): the output filter's
       * count (project-profile-design §2.2.10) and the counts-only downstream impact line (project-profile-design §2.5.7).
       */
      footerLines?: readonly string[];
    } = {},
  ): Promise<ReviewReportOutcome | undefined> {
    const status = task.status === "COMPLETED_WITH_POLICY_VIOLATION"
      ? task.status
      : "COMPLETED";
    const logs = normalizeLogs(output);
    const dockerQuestion = readDockerLiveQuestionPin(task);
    if (isPublicMergeRequestAsk(task) || dockerQuestion) {
      const backend = dockerQuestion ? "Docker" : "Public MR";
      const answer = finalAssistantMessage(parseAgentTranscript(logs))?.trim();
      if (!answer) throw new Error(`${backend} question completed without a final answer`);
      const publicQuestion = dockerQuestion || publicMrQuestionFromTask(task);
      const written = await this.writeTaskNote(task, renderPublicAskAnswer(answer), publicQuestion
        ? { createIfMissing: false, confirmLostUpdateAck: true } : undefined);
      if (publicQuestion && !written) throw new Error(`${backend} question status note was not confirmed`);
      return undefined;
    }
    const taskUrl = this.taskUrl(task.id);
    const rebaseHead = task.trigger === "CI_REBASE" && savedRunnerRoute(task) === "ax"
      ? task.reportableHeadSha : undefined;
    const footerLines = rebaseHead
      ? [...(options.footerLines ?? []), `已发布变基提交 \`${rebaseHead}\`。`]
      : options.footerLines;

    if (await this.writeAutoFixDiscussionReply(task, logs, taskUrl, "success")) {
      return undefined;
    }
    const extraction = reviewOutcomeFromTranscript(parseAgentTranscript(logs), task);
    const noFindings = triggerTraits(task.trigger).mrContext === "review" &&
      extraction.comments.length === 0 && extraction.funnel.parsedBlocks > 0 && !extraction.parseFailure;
    await this.writeTaskNote(
      task,
      formatGitLabTaskNote({
        task,
        status,
        title: status === "COMPLETED_WITH_POLICY_VIOLATION"
          ? "CI Agent 任务已完成，但有策略警告"
          : "CI Agent 任务已完成",
        logs,
        baselineLogs: options.baselineLogs,
        taskUrl,
        reviewViewUrl: options.reviewViewUrl,
        ...(options.reviewViewDeferred ? { reviewViewDeferred: true } : {}),
        ...(options.hiddenFindingIndexes?.length ? { hiddenFindingIndexes: options.hiddenFindingIndexes } : {}),
        ...(footerLines?.length ? { footerLines: [...footerLines] } : {}),
        zeroFindings: noFindings && status === "COMPLETED",
      }),
      { confirmLostUpdateAck: task.trigger === "CI_COMMITS" || (task.trigger === "SLASH_REVIEW" && savedRunnerRoute(task) !== "ax") },
    );
    if (task.trigger === "CI_COMMITS") return undefined;
    if (await this.writeReviewFollowupReply(task, logs, taskUrl, "success")) {
      return undefined;
    }
    return this.writeReviewDiscussions(task, extraction, taskUrl, new Set(options.hiddenFindingIndexes ?? []), noFindings);
  }

  /**
   * The review comments `reportSuccess` would publish, parsed WITHOUT touching
   * GitLab; undefined when this task never reaches the review-discussion path.
   * The output filter (§2.2.8) decides on these before the writeback.
   */
  reviewCommentsFor(task: Task, output: string[] | AgentLog[]): ReviewComment[] | undefined {
    if (!this.willWriteReviewDiscussions(task)) {
      return undefined;
    }
    return reviewOutcomeFromTranscript(parseAgentTranscript(normalizeLogs(output)), task).comments;
  }

  /**
   * 「这条不该被过滤」(§2.2.10): publishes a filtered finding as the review
   * would have, plus a small line naming who restored it. Anchored on its line
   * when GitLab still accepts that position. A clear position rejection can
   * fall back to a general discussion. An unconfirmed submission throws.
   */
  async publishRestoredFinding(
    task: Task,
    finding: { title?: string; body: string; category?: string; severity?: string; path?: string; line?: number },
    restoredBy: string | undefined,
  ): Promise<{ noteUrl?: string }> {
    if (!task.mergeRequest || !this.client.createMergeRequestDiscussion) {
      throw new Error("GitLab merge request discussion API is unavailable");
    }
    const comment: ReviewComment = {
      body: finding.body,
      ...(finding.title ? { title: finding.title } : {}),
      ...(finding.category ? { category: finding.category } : {}),
      ...(finding.severity ? { severity: finding.severity } : {}),
      ...(finding.path && finding.line ? { location: { path: finding.path, line: finding.line } } : {}),
    };
    const restoredLine = `<sub>此意见曾被项目画像过滤，已由 ${restoredBy ? `@${restoredBy}` : "维护者"} 恢复</sub>`;
    const body = `${formatReviewCommentDiscussion(comment, this.taskUrl(task.id), task.trigger)}\n\n${restoredLine}`;
    const refs = await this.loadDiscussionRefs(task).catch(() => undefined);
    const position = refs && comment.location ? buildCommentPosition(refs, comment.location.path, comment.location.line) : undefined;
    const request = { projectId: task.project.id, mergeRequestIid: task.mergeRequest.iid, body, position } satisfies CreateMergeRequestDiscussionRequest;
    const created = await this.createFindingDiscussion(request);
    const discussion = findingDiscussionOf(0, created, task.mergeRequest.webUrl);
    return discussion?.noteUrl ? { noteUrl: discussion.noteUrl } : {};
  }

  /**
   * The review extraction outcome this task's output would produce, computed
   * WITHOUT touching GitLab.
   *
   * Pure and cheap (transcript in, diagnostics out), so callers can persist
   * the record on their own time budget *before* entering the GitLab writeback
   * window -- see `Worker.reportSuccess`. Returns `undefined` for tasks that
   * never reach the review-discussion path.
   */
  reviewOutcomeFor(task: Task, output: string[] | AgentLog[]): ReviewReportOutcome | undefined {
    if (!this.willWriteReviewDiscussions(task)) {
      return undefined;
    }
    return reportOutcomeOf(reviewOutcomeFromTranscript(parseAgentTranscript(normalizeLogs(output)), task), task);
  }

  /**
   * Whether `reportSuccess` will fall through to `writeReviewDiscussions` --
   * i.e. whether this call produces a review extraction outcome at all.
   * Mirrors the short-circuits below exactly, and is deliberately pure so it
   * can run before any GitLab write.
   */
  private willWriteReviewDiscussions(task: Task): boolean {
    if (task.trigger === "CI_COMMITS") return false;
    if (!task.mergeRequest || !this.client.createMergeRequestDiscussion || isPublicMergeRequestAsk(task) || readDockerLiveQuestionPin(task)) {
      return false;
    }
    if (task.trigger === "MR_REVIEW_FOLLOWUP") {
      return false;
    }
    if (task.trigger === "MR_AUTO_FIX") {
      const autoFix = autoFixFromTaskPayload(task.payload);
      return !(autoFix && uniqueAutoFixDiscussionSources(autoFix).length > 0);
    }
    return true;
  }

  async reportFailure(task: Task, errorMessage: string): Promise<void> {
    const taskUrl = this.taskUrl(task.id);
    if (await this.writeAutoFixDiscussionReply(task, linesToLogs([errorMessage]), taskUrl, "failure", errorMessage)) {
      return;
    }
    await this.writeTaskNote(
      task,
      formatGitLabTaskNote({
        task,
        status: task.status,
        title: "CI Agent 任务失败",
        lines: [errorMessage],
        taskUrl,
      }),
      { createIfMissing: !publicMrQuestionFromTask(task) && !readDockerLiveQuestionPin(task) },
    );
    await this.writeReviewFollowupReply(task, linesToLogs([errorMessage]), taskUrl, "failure", errorMessage);
  }

  /**
   * `createIfMissing` defaults to false: the normal writeback path only ever
   * UPDATES a note the queued report already created. Only the credential
   * launch gate passes true — it rejects before a task ever reaches the queue,
   * so there is no queued note to update and the terminal note is the first
   * and only one.
   */
  async reportSuppressedStatus(
    task: Task,
    input: SuppressedStatusNoteInput,
    options: { createIfMissing?: boolean; signal?: AbortSignal } = {},
  ): Promise<string | undefined> {
    const createIfMissing = options.createIfMissing ?? false;
    if (!task.statusNoteId && !createIfMissing) {
      return undefined;
    }
    return await this.writeTaskNote(
      task,
      formatGitLabTaskNote({
        task,
        status: input.status,
        title: input.title,
        lines: input.lines,
        taskUrl: this.taskUrl(task.id),
      }),
      { createIfMissing, signal: options.signal },
    );
  }

  private async confirmUpdatedReviewNote(target: Omit<UpdateNoteRequest, "body">, body: string, updateError: unknown): Promise<boolean> {
    if (!this.client.getMergeRequestNote) return false;
    const outcome = classifyGitLabReportError(updateError);
    if (!outcome.retryable || outcome.statusCode !== undefined) return false;
    try {
      const note = await this.client.getMergeRequestNote(target.projectId, target.mergeRequestIid, target.noteId, {
        signal: AbortSignal.timeout(2_500), maxBytes: 512 * 1024,
      });
      return (typeof note.id === "string" || Number.isSafeInteger(note.id)) && String(note.id) === String(target.noteId) &&
        (note.project_id === undefined || String(note.project_id) === String(target.projectId)) &&
        (note.noteable_iid === undefined || note.noteable_iid === target.mergeRequestIid) &&
        (note.noteable_type === undefined || note.noteable_type === "MergeRequest") &&
        !note.system && !note.internal && !note.confidential && note.body === body;
    } catch {
      return false;
    }
  }

  private async writeTaskNote(
    task: Task,
    body: string,
    options: { createIfMissing?: boolean; confirmLostUpdateAck?: boolean; signal?: AbortSignal } = {},
  ): Promise<string | undefined> {
    const createIfMissing = options.createIfMissing ?? true;
    if (task.mergeRequest) {
      if (task.statusNoteId && this.client.updateMergeRequestNote) {
        const target = { projectId: task.project.id, mergeRequestIid: task.mergeRequest.iid, noteId: task.statusNoteId };
        try {
          await this.client.updateMergeRequestNote({ ...target, body, ...(options.signal ? { signal: options.signal } : {}) });
        } catch (error) {
          if (!options.confirmLostUpdateAck || !await this.confirmUpdatedReviewNote(target, body, error)) throw error;
        }
        return task.statusNoteId;
      }
      if (task.trigger === "CI_COMMITS" && task.statusNoteId) throw new Error("Cannot update the original commits status note");
      if (!createIfMissing) {
        return undefined;
      }
      const discussionId = sourceDiscussionId(task.payload);
      if (discussionId && this.client.createMergeRequestDiscussionNote) {
        const note = await this.client.createMergeRequestDiscussionNote({
          projectId: task.project.id,
          mergeRequestIid: task.mergeRequest.iid,
          discussionId,
          body,
        });
        return noteIdFromResponse(note);
      }
      const note = await this.client.createMergeRequestNote({
        projectId: task.project.id,
        mergeRequestIid: task.mergeRequest.iid,
        body,
      });
      return noteIdFromResponse(note);
    }

    if (task.issue) {
      if (task.statusNoteId && this.client.updateIssueNote) {
        await this.client.updateIssueNote({
          projectId: task.project.id,
          issueIid: task.issue.iid,
          noteId: task.statusNoteId,
          body,
          ...(options.signal ? { signal: options.signal } : {}),
        });
        return task.statusNoteId;
      }
      if (!createIfMissing) {
        return undefined;
      }
      const discussionId = sourceDiscussionId(task.payload);
      if (discussionId && this.client.createIssueDiscussionNote) {
        const note = await this.client.createIssueDiscussionNote({
          projectId: task.project.id,
          issueIid: task.issue.iid,
          discussionId,
          body,
        });
        return noteIdFromResponse(note);
      }
      const note = await this.client.createIssueNote({
        projectId: task.project.id,
        issueIid: task.issue.iid,
        body,
      });
      return noteIdFromResponse(note);
    }

    throw new Error(`Task ${task.id} has no GitLab note target`);
  }

  private async writeReviewDiscussions(
    task: Task,
    { comments, funnel, parseFailure }: ReviewExtraction,
    taskUrl: string,
    filtered: ReadonlySet<number>,
    noFindings: boolean,
  ): Promise<ReviewReportOutcome | undefined> {
    if (!task.mergeRequest || !this.client.createMergeRequestDiscussion) {
      return undefined;
    }
    // The failure record is observability only: it is produced *before* the
    // early return below and returned on every path, so a message that both
    // failed schema validation and yielded zero comments still leaves a trace.
    const outcome = reportOutcomeOf({ comments, funnel, parseFailure }, task);
    if (comments.length === 0) {
      if (noFindings) {
        return { ...outcome, findingDiscussions: [] };
      }
      return outcome;
    }

    const refs = await this.loadDiscussionRefs(task).catch(() => undefined);
    const findingDiscussions: ReviewViewFindingDiscussion[] = [];
    const profile = taskProfilePayload(task.payload);
    const cited = new Set<number>();
    for (const [findingIndex, comment] of comments.entries()) {
      // §2.2.8: kept off GitLab by the output filter; no discussion, so no FindingOutcome either.
      if (filtered.has(findingIndex)) continue;
      const seqs = profile ? citedSeqs(comment.profileRuleIds, profile.seqs) : [];
      const position = refs && comment.location
        ? buildCommentPosition(refs, comment.location.path, comment.location.line)
        : undefined;
      const request = {
        projectId: task.project.id,
        mergeRequestIid: task.mergeRequest.iid,
        body: formatReviewCommentDiscussion(comment, taskUrl, task.trigger, profile?.citeFooter ? seqs : []),
        position,
      } satisfies CreateMergeRequestDiscussionRequest;

      let created: GitLabCreatedDiscussion | undefined | void;
      // Whether the comment reached the MR at all; a client may resolve without a body.
      let published = false;
      try {
        created = await this.createFindingDiscussion(request);
        published = true;
      } catch {
        created = undefined;
      }
      // §4.4: a rule counts as cited only by a finding that was actually published.
      if (published) for (const seq of seqs) cited.add(seq);
      const discussion = findingDiscussionOf(findingIndex, created, task.mergeRequest.webUrl);
      if (discussion) {
        findingDiscussions.push(discussion);
      }
    }
    return { ...outcome, findingDiscussions, ...(cited.size > 0 ? { profileCitedSeqs: [...cited].sort((a, b) => a - b) } : {}) };
  }

  private async createFindingDiscussion(request: CreateMergeRequestDiscussionRequest): Promise<GitLabCreatedDiscussion | undefined | void> {
    if (!this.client.createMergeRequestDiscussion) throw new Error("GitLab merge request discussion API is unavailable");
    try {
      return await this.client.createMergeRequestDiscussion(request);
    } catch (error) {
      // An uncertain POST may already have created the inline discussion.
      if (!request.position || !isGitLabPositionRejection(error)) throw error;
      return this.client.createMergeRequestDiscussion({ ...request, position: undefined });
    }
  }

  private async writeReviewFollowupReply(
    task: Task,
    logs: Array<Pick<AgentLog, "message" | "stream" | "timestamp">>,
    taskUrl: string,
    outcome: "success" | "failure",
    errorMessage?: string,
  ): Promise<boolean> {
    if (task.trigger !== "MR_REVIEW_FOLLOWUP") {
      return false;
    }
    if (!task.mergeRequest) {
      return true;
    }
    if (!this.client.createMergeRequestDiscussionNote) {
      throw new Error("GitLab merge request discussion reply API is unavailable");
    }
    const followup = reviewFollowupFromTaskPayload(task.payload);
    if (!followup) {
      throw new Error("Review follow-up payload is missing discussion metadata");
    }
    await this.client.createMergeRequestDiscussionNote({
      projectId: task.project.id,
      mergeRequestIid: task.mergeRequest.iid,
      discussionId: followup.discussionId,
      body: formatReviewFollowupReply({
        followup,
        outcome,
        taskUrl,
        summary: outcome === "failure" ? errorMessage ?? "任务失败，未捕获错误信息。" : reviewFollowupSummary(logs),
        rawOutput: outcome === "failure" ? undefined : structuredResultSource(logs),
      }),
    });
    return true;
  }

  private async writeAutoFixDiscussionReply(
    task: Task,
    logs: Array<Pick<AgentLog, "message" | "stream" | "timestamp">>,
    taskUrl: string,
    outcome: "success" | "failure",
    errorMessage?: string,
  ): Promise<boolean> {
    if (task.trigger !== "MR_AUTO_FIX") {
      return false;
    }
    if (!task.mergeRequest) {
      return true;
    }
    const autoFix = autoFixFromTaskPayload(task.payload);
    if (!autoFix) {
      return false;
    }
    if (!this.client.createMergeRequestDiscussionNote) {
      throw new Error("GitLab merge request discussion reply API is unavailable");
    }
    const discussionSources = uniqueAutoFixDiscussionSources(autoFix);
    if (discussionSources.length === 0) {
      return false;
    }
    const summary = outcome === "failure" ? errorMessage ?? "任务失败，未捕获错误信息。" : reviewFollowupSummary(logs);
    const rawOutput = outcome === "failure" ? undefined : structuredResultSource(logs);
    for (const source of discussionSources) {
      await this.client.createMergeRequestDiscussionNote({
        projectId: task.project.id,
        mergeRequestIid: task.mergeRequest.iid,
        discussionId: source.discussionId!,
        body: formatAutoFixDiscussionReply({
          autoFix,
          source,
          outcome,
          taskUrl,
          summary,
          rawOutput,
        }),
      });
    }
    return true;
  }

  private async loadDiscussionRefs(task: Task): Promise<DiscussionRefs | undefined> {
    if (!task.mergeRequest || !this.client.getMergeRequest) {
      return undefined;
    }
    const details = await this.client.getMergeRequest(task.project.id, task.mergeRequest.iid);
    const baseSha = details.diff_refs?.base_sha;
    const startSha = details.diff_refs?.start_sha;
    const headSha = details.diff_refs?.head_sha ?? task.headSha ?? details.sha ?? details.head_pipeline?.sha;
    if (!baseSha || !startSha || !headSha) {
      return undefined;
    }
    return { baseSha, startSha, headSha };
  }

  private taskUrl(taskId: string): string {
    return taskConsoleUrl(this.taskUrlBase, taskId);
  }
}

/** The console page of one task, as every note links it. */
export function taskConsoleUrl(publicBaseUrl: string, taskId: string): string {
  return `${publicBaseUrl.replace(/\/$/, "")}/?task=${encodeURIComponent(taskId)}`;
}

/** Where a published review comment lives on GitLab; undefined when the API did not say. */
function findingDiscussionOf(
  findingIndex: number,
  created: GitLabCreatedDiscussion | undefined | void,
  mergeRequestWebUrl: string | undefined,
): ReviewViewFindingDiscussion | undefined {
  const discussionId = created && typeof created.id === "string" && created.id ? created.id : undefined;
  if (!discussionId) {
    return undefined;
  }
  const noteId = created?.notes?.[0]?.id;
  const noteUrl = mergeRequestWebUrl
    ? noteId !== undefined ? `${mergeRequestWebUrl}#note_${noteId}` : mergeRequestWebUrl
    : "";
  return { findingIndex, discussionId, noteUrl };
}

function reviewFollowupFromTaskPayload(payload: unknown): {
  discussionId: string;
  noteId?: string;
  noteBody: string;
  authorUsername?: string;
} | undefined {
  if (!isRecord(payload) || !isRecord(payload["reviewFollowup"])) {
    return undefined;
  }
  const followup = payload["reviewFollowup"];
  const discussionId = stringValue(followup["discussionId"]);
  const noteBody = stringValue(followup["noteBody"]);
  if (!discussionId || !noteBody) {
    return undefined;
  }
  const noteId = stringValue(followup["noteId"]);
  const authorUsername = stringValue(followup["authorUsername"]);
  return {
    discussionId,
    ...(noteId ? { noteId } : {}),
    noteBody,
    ...(authorUsername ? { authorUsername } : {}),
  };
}

/**
 * The agent's final assistant message, verbatim. The rendered digest passed as
 * `summary` may truncate or reformat, so the structured `{"result": ...}`
 * declaration is looked for here first.
 */
/**
 * The text the structured `{"result": ...}` marker is looked for in.
 *
 * Deliberately BOTH the final assistant message and every raw log line.
 * Reading only the assistant message is a real bug, not a refinement:
 * `parseAgentTranscript` routes any stdout line that parses as JSON through
 * `parseStdoutFrame`, and a bare `{"result":"refused"}` on its own line
 * matches no known event shape, so it becomes a `raw` transcript item rather
 * than assistant text. The marker the agent was explicitly asked to emit would
 * therefore be invisible to the structured channel, and a refusal whose prose
 * wording had drifted away from `拒绝修复|无法安全修复` would fall through the
 * regex and be reported as `fixed` -- precisely the misclassification issue
 * #58 exists to eliminate.
 *
 * ORDERING (issue #58 review, revised twice in a previous review review): the scanner
 * `structuredFollowupResult` takes the LAST matching candidate, and the source
 * preserves the REAL chronological order of the log stream, with the final
 * assistant message spliced in at its own frame's position. Whichever
 * declaration the agent made last decides: a fenced conclusion after an
 * inline example wins, and a contract-mandated standalone marker logged AFTER
 * the assistant text wins over an example inside that text.
 *
 * STRICTNESS (a previous review review): only log frames that are, in their entirety, a
 * standalone result object (`{"result":"refused"}` possibly with extra keys)
 * enter the fallback at all. The assistant message gets the full
 * balanced-brace scan -- it is the agent's own conclusion and may inline the
 * marker in prose -- but raw logs also carry tool output (test runs, grep
 * hits, source dumps), where `{"result":"refused"}` can appear as an EXAMPLE
 * inside a longer frame. Feeding every log frame to the scanner let such an
 * example override a real "已修复" conclusion; a frame that is only quoting
 * the marker never consists of just the object, so requiring the whole frame
 * to parse as one keeps quotes and examples out without losing the marker
 * the agent was asked to emit on its own line.
 */
export function structuredResultSource(logs: Array<Pick<AgentLog, "message" | "stream" | "timestamp">>): string {
  // Chronological splice over REASSEMBLED frames (a previous review review, third
  // revision): raw AgentLogs are stdout data chunks — one logical frame can
  // arrive split across two logs, and one log can carry several frames.
  // Working on log indices misplaced the assistant text in both cases, so the
  // source is built from `parseAgentTranscript`'s ordered logical items
  // instead: it applies the pending-reassembly rules once, yielding each
  // assistant frame and each standalone marker frame at its true position.
  // The LAST declaration in that ordered stream wins, in both directions
  // (fenced conclusion after an inline example; contract-mandated standalone
  // marker logged after the assistant text).
  const transcript = parseAgentTranscript(logs);
  const lastAssistantIndex = transcript.reduce(
    (last, item, index) => (item.kind === "assistant" ? index : last),
    -1,
  );
  const parts: string[] = [];
  for (let index = 0; index < transcript.length; index += 1) {
    const item = transcript[index]!;
    if (index === lastAssistantIndex && item.kind === "assistant") {
      parts.push(item.message);
      continue;
    }
    if (item.kind === "raw" && isStandaloneResultMarker(item.message)) {
      parts.push(item.message.trim());
    }
  }
  // Frames are joined with a RECORD SEPARATOR, not a bare newline (a previous review
  // review): plain-text joining let truncated JSON at the END of one frame
  // (e.g. an assistant message ending in `[{"details":{"result":"fixed"}`)
  // swallow the standalone marker frame that FOLLOWED it — the scanner saw
  // one continuous text and treated the next frame as array payload. The
  // separator ends every frame's JSON context; the scanner splits on it and
  // adjudicates each frame independently.
  return parts.join(FRAME_SEPARATOR);
}

/**
 * Joins/splits logical frames in the structured-result source. U+001E is the
 * ASCII record separator — it cannot appear inside valid JSON tokens and no
 * runtime emits it in prose, so it unambiguously ends a frame's JSON context.
 */
const FRAME_SEPARATOR = "\n\u001e\n";

/**
 * Whether an entire log frame is exactly one structured result declaration.
 * Extra keys (`{"result":"refused","reason":...}`) are allowed; surrounding
 * text of any kind is not -- that is what separates the agent emitting the
 * marker from tool output merely containing one.
 */
function isStandaloneResultMarker(message: string): boolean {
  const trimmed = message.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
    return false;
  }
  let value: unknown;
  try {
    value = JSON.parse(trimmed);
  } catch {
    return false;
  }
  if (!isRecord(value)) {
    return false;
  }
  const result = stringValue(value["result"])?.trim().toLowerCase();
  return result === "fixed" || result === "refused";
}

function projectToolReport(logs: Array<Pick<AgentLog, "message" | "stream">>): string[] {
  const ran: string[] = [];
  const unavailable = new Set<string>();
  for (const { message, stream } of logs) {
    if (stream !== "system" || !message.startsWith("[project-run] ")) continue;
    const line = message.slice("[project-run] ".length);
    // Only server-generated summaries belong in the note. Exclude arguments, install sources and script output.
    if (/^[a-z][a-z0-9_-]{0,31} [a-zA-Z0-9_+. -]{1,128} 退出码 \d{1,3}$/.test(line) ||
        /^[a-z][a-z0-9_-]{0,31} 准备失败，改用 [a-z][a-z0-9_-]{0,31} 复试。$/.test(line)) ran.push(line);
    if (/^未验证 [\p{Script=Han}a-zA-Z0-9._+ 、，。-]{1,250}$/u.test(line)) unavailable.add(line.slice(4));
  }
  const section = (title: string, lines: string[]) => lines.length
    ? ["", "#### " + title, ...lines.slice(-12).map(text => "- `" + text + "`")] : [];
  return [...section("未验证", [...unavailable]), ...section("项目工具执行记录", ran)];
}

function reviewFollowupSummary(logs: Array<Pick<AgentLog, "message" | "stream" | "timestamp">>): string {
  const digest = buildGitLabDigest(parseAgentTranscript(logs));
  return [...digest.lines, ...projectToolReport(logs)].join("\n").trim() || "任务已完成，但未捕获摘要。";
}

function uniqueAutoFixDiscussionSources(autoFix: AutoFixPayloadSummary): Array<AutoFixPayloadSummary["source"]> {
  const sources = autoFix.sources.length > 0 ? autoFix.sources : [autoFix.source];
  const seen = new Set<string>();
  const discussionSources: Array<AutoFixPayloadSummary["source"]> = [];
  for (const source of sources) {
    if (source.kind !== "discussion" || !source.discussionId || seen.has(source.discussionId)) {
      continue;
    }
    seen.add(source.discussionId);
    discussionSources.push(source);
  }
  return discussionSources;
}

function formatReviewFollowupReply(input: {
  followup: {
    discussionId: string;
    noteId?: string;
    noteBody: string;
    authorUsername?: string;
  };
  outcome: "success" | "failure";
  taskUrl: string;
  summary: string;
  /** Raw agent output, searched for the structured `{"result": ...}` declaration. */
  rawOutput?: string;
}): string {
  const decision = reviewFollowupDecision(input.outcome, input.summary, input.rawOutput);
  const result = decision.result;
  const title = input.outcome === "success"
    ? "CI Agent 已完成 review 建议跟进"
    : "CI Agent 未能处理 review 建议";
  const body = [
    // Additive-only wire format (C2): the pre-existing `result=` attribute is
    // unchanged in name, position and value set; `result-detection=` is a new
    // trailing attribute that consumers parsing only `result=` ignore.
    `<!-- ci-agent:comment-kind=followup-fix trigger=MR_REVIEW_FOLLOWUP result=${result} result-detection=${decision.detection} -->`,
    "",
    `### ${title}`,
    "",
    ...[
      input.followup.authorUsername ? `- Reviewer: @${input.followup.authorUsername}` : undefined,
      `- Discussion: \`${input.followup.discussionId}\``,
      input.followup.noteId ? `- Note: \`${input.followup.noteId}\`` : undefined,
      `- 完整任务记录: ${input.taskUrl}`,
    ].filter(Boolean),
    "",
    "#### 原始建议",
    input.followup.noteBody,
    "",
    input.outcome === "success" ? "#### 跟进结果" : "#### 未处理原因",
    input.summary,
  ].join("\n");
  if (body.length <= MAX_NOTE_LENGTH) {
    return body;
  }
  const suffix = "\n\n_输出已截断。打开上方任务链接查看完整日志。_";
  return `${body.slice(0, MAX_NOTE_LENGTH - suffix.length)}${suffix}`;
}

function formatAutoFixDiscussionReply(input: {
  autoFix: AutoFixPayloadSummary;
  source: AutoFixPayloadSummary["source"];
  outcome: "success" | "failure";
  taskUrl: string;
  summary: string;
  /** Raw agent output, searched for the structured `{"result": ...}` declaration. */
  rawOutput?: string;
}): string {
  const decision = reviewFollowupDecision(input.outcome, input.summary, input.rawOutput);
  const result = decision.result;
  const title = input.outcome === "success"
    ? "CI Agent 已完成自动修复"
    : "CI Agent 未能完成自动修复";
  const body = [
    `<!-- ci-agent:comment-kind=auto-fix-result trigger=MR_AUTO_FIX result=${result} result-detection=${decision.detection} -->`,
    "",
    `### ${title}`,
    "",
    ...[
      input.source.authorUsername ? `- Trigger: @${input.source.authorUsername}` : undefined,
      input.source.discussionId ? `- Discussion: \`${input.source.discussionId}\`` : undefined,
      input.source.noteId ? `- Note: \`${input.source.noteId}\`` : undefined,
      input.autoFix.sources.length > 1 ? `- 聚合评论数: ${input.autoFix.sources.length}` : undefined,
      `- 完整任务记录: ${input.taskUrl}`,
    ].filter(Boolean),
    input.source.noteBody ? "\n#### 触发评论" : undefined,
    input.source.noteBody,
    "",
    input.outcome === "success" ? "#### 修复结果" : "#### 未处理原因",
    input.summary,
  ].filter((line) => line !== undefined).join("\n");
  if (body.length <= MAX_NOTE_LENGTH) {
    return body;
  }
  const suffix = "\n\n_输出已截断。打开上方任务链接查看完整日志。_";
  return `${body.slice(0, MAX_NOTE_LENGTH - suffix.length)}${suffix}`;
}

/**
 * The fixed/refused decision written into the reply's HTML-comment metadata
 * (wire format C2), together with how it was reached.
 *
 * `detection` is a *trace*, not a new wire field on its own: `regex-fallback`
 * means the agent emitted no structured result and the legacy
 * `拒绝修复|无法安全修复` regex decided -- the fragile path that must stay
 * visible so wording drift shows up as a measurable share rather than as
 * silent misclassification.
 */
export type ReviewFollowupResult = "fixed" | "refused" | "failed";

export interface ReviewFollowupDecision {
  result: ReviewFollowupResult;
  detection: "structured" | "regex-fallback" | "failure";
}

/**
 * Reads the agent's structured result declaration -- `{"result":"fixed"}` or
 * `{"result":"refused"}` -- out of its raw output, if present.
 *
 * Additive-only by construction: this only ever *adds* a preferred channel in
 * front of the regex. Output from an agent that never learned the structured
 * contract contains no such JSON, so this returns undefined and the caller
 * falls back to the original regex, producing byte-identical replies to
 * before. Balanced-brace scanning is used (rather than requiring a fence) so
 * the declaration is found whether the agent fences it or inlines it in prose.
 *
 * The LAST matching candidate wins (a previous review review): a reply that walks
 * through an example first ("拒绝时输出 {\"result\":\"refused\"}") and then
 * states its real conclusion at the end must resolve to the conclusion. The
 * source is assembled oldest-first (see `structuredResultSource`), so the
 * last match is chronologically the agent's final word.
 *
 * Only TOP-LEVEL objects are adjudicated (a previous review review, twice): a nested
 * `details.result` is part of its container's payload, never a newer
 * declaration — but a later INDEPENDENT declaration with the same bytes as a
 * nested value must still win. Containment cannot be decided from candidate
 * content (`includes()` conflated those two), so the scan is positional: the
 * text is walked left to right, each balanced top-level object is parsed,
 * and scanning resumes AFTER it — objects inside an outer object are never
 * yielded, while a later sibling is a new top-level candidate at a later
 * position. A fenced or whole-message object is itself a top-level object,
 * so this single scan covers all three previous sources.
 */
export function structuredFollowupResult(text: string): "fixed" | "refused" | undefined {
  let last: "fixed" | "refused" | undefined;
  // Frame boundaries reset JSON context (a previous review review): truncated JSON at
  // the end of one frame must not consume declarations in the frames after
  // it. `structuredResultSource` joins frames with FRAME_SEPARATOR; text
  // from other sources contains no separator and scans as a single frame.
  for (const frame of text.split(FRAME_SEPARATOR)) {
    for (const candidate of topLevelJsonObjects(frame)) {
      if (!isRecord(candidate)) {
        continue;
      }
      const result = stringValue(candidate["result"])?.trim().toLowerCase();
      if (result === "fixed" || result === "refused") {
        last = result;
      }
    }
  }
  return last;
}

/**
 * Parse every balanced `{...}` object in `text` at TOP level, in one linear
 * pass (a previous review review, twice):
 *
 * - Array elements are NOT top level: `[ {"result":"refused"} ]` is an
 *   example payload, not a declaration, so bracket depth is tracked alongside
 *   brace depth and objects opened at array depth > 0 are skipped.
 * - A `{` that never closes (truncated snippet, prose) must neither swallow
 *   later declarations nor trigger a rescan of the remaining text per
 *   character (O(n²)): the scan runs strictly left to right, pushing brace
 *   positions on a stack; when a top-level object closes it is parsed, and
 *   an unclosed brace simply never produces a candidate — no backtracking.
 *   Only object spans that fail JSON.parse are rescanned from inside (rare,
 *   bounded by the failed span, keeps "objects inside prose braces" found).
 */
function topLevelJsonObjects(text: string): unknown[] {
  const values: unknown[] = [];
  scanTopLevelObjects(text, 0, values, 0);
  return values;
}

const MAX_OBJECT_RESCAN_DEPTH = 4;

function scanTopLevelObjects(text: string, offset: number, out: unknown[], rescanDepth: number): void {
  let inString = false;
  let escaped = false;
  /** Open delimiter positions — `{` and `[` share one stack. */
  const open: Array<{ char: "{" | "["; pos: number }> = [];
  for (let index = offset; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === "\"") {
        inString = false;
      }
      continue;
    }
    // Strings only matter inside a candidate; a quote in plain prose must not
    // put the scanner into string mode forever.
    if (char === "\"" && open.length > 0) {
      inString = true;
    } else if (char === "{" || char === "[") {
      open.push({ char, pos: index });
    } else if (char === "}" || char === "]") {
      const expected = char === "}" ? "{" : "[";
      if (open.length === 0 || open[open.length - 1]!.char !== expected) {
        // Unmatched or mismatched closer: prose, ignore.
        continue;
      }
      const opened = open.pop()!;
      if (open.length > 0 || opened.char !== "{") {
        // Nested value, or a top-level array (array elements are examples,
        // never declarations — a previous review review).
        continue;
      }
      const span = text.slice(opened.pos, index + 1);
      try {
        out.push(JSON.parse(span));
      } catch {
        // Prose braces wrapping a genuine object: rescan INSIDE the failed
        // span only — bounded and non-overlapping with the outer scan.
        //
        // A span that IS a JSON object but fails to parse (trailing comma,
        // single quotes, comments — display-only payloads) is NOT prose
        // (a previous review review): its members are container-internal values, and
        // rescanning would promote a nested `details.result` to a top-level
        // declaration. Such spans invalidate only themselves.
        if (rescanDepth < MAX_OBJECT_RESCAN_DEPTH && span.length > 2 && !looksLikeJsonObject(span)) {
          scanTopLevelObjects(span.slice(1, -1), 0, out, rescanDepth + 1);
        }
      }
    }
  }
  // Unclosed delimiters at EOF (truncated snippets, prose "{" / "数组从 [ 开始"):
  // each must invalidate only ITSELF (a previous review review). The segments strictly
  // between consecutive unclosed positions — and after the last one — are
  // internally balanced by stack discipline, so rescanning each segment
  // independently finds complete declarations a dead opener hid, the segments
  // are disjoint, and total work stays linear.
  //
  // An unclosed `[` needs one distinction (a previous review review, round 19): a
  // TRUNCATED JSON array ("示例：[ {"result":"refused"}" missing its `]`)
  // still provides array context — the objects after it are examples, exactly
  // as if the `]` were present — while a `[` inside prose ("数组从 [ 开始,
  // 后接元素。") is just text. They are told apart the same way JSON would:
  // in a real array the bracket is followed (modulo whitespace) by a value,
  // and elements are separated by commas/whitespace only. A segment that
  // contains prose between the bracket and the object is not array context.
  if (open.length > 0 && rescanDepth < MAX_OBJECT_RESCAN_DEPTH) {
    for (let index = 0; index < open.length; index += 1) {
      const segmentStart = open[index]!.pos + 1;
      const segmentEnd = index + 1 < open.length ? open[index + 1]!.pos : text.length;
      const segment = text.slice(segmentStart, segmentEnd);
      if (open[index]!.char === "[" && looksLikeArrayElements(segment)) {
        // Established array context. Every LATER unclosed opener is a
        // descendant of this array (stack discipline), so their segments are
        // array payload too — rescanning them would promote nested examples
        // like `[{"details":{"result":"refused"}` to top level (a previous review
        // review, round 22). Stop here; the array invalidates its entire
        // remainder.
        break;
      }
      if (segmentEnd - segmentStart > 1) {
        scanTopLevelObjects(segment, 0, out, rescanDepth + 1);
      }
    }
  }
}

/**
 * Whether a balanced `{...}` span that failed `JSON.parse` is itself a
 * JSON-shaped object (its first member starts with a quoted key) rather than
 * prose braces that happen to wrap an object (a previous review review).
 *
 * A JSON-shaped container failed for a syntax reason (trailing comma, single
 * quotes, comments, `...` elision) — it is a display-only payload, and the
 * objects inside it are its VALUES. Promoting them to top-level candidates
 * would let a nested `{"details":{"result":"refused"}}` outrank the agent's
 * real conclusion, so such a span invalidates only itself.
 *
 * A leading quote alone is not enough (a previous review review, round 2): prose may
 * open with a quoted phrase — `{ "请以下方标记为准" {"result":"refused"} }` —
 * and skipping its interior would hide a genuine declaration. JSON member
 * syntax requires the quoted key to be followed by a colon, so that is what
 * is checked.
 */
function looksLikeJsonObject(span: string): boolean {
  const inner = span.slice(1, -1).trimStart();
  if (!inner.startsWith("\"")) {
    return false;
  }
  // Walk the quoted token (honouring escapes); a JSON object has `:` next.
  let escaped = false;
  for (let index = 1; index < inner.length; index += 1) {
    const char = inner[index]!;
    if (escaped) {
      escaped = false;
    } else if (char === "\\") {
      escaped = true;
    } else if (char === "\"") {
      return inner.slice(index + 1).trimStart().startsWith(":");
    }
  }
  // Unterminated key: not JSON member syntax.
  return false;
}

/**
 * Whether `segment` (the text after an unclosed `[`) reads as JSON array
 * elements: values separated by COMMAS, nothing else. Prose after the bracket
 * disqualifies it, and so does a missing separator between two values
 * (`["fixed" {"result":...}` is not array context — the second value is an
 * independent frame appended after a truncated array, a previous review review).
 */
function looksLikeArrayElements(segment: string): boolean {
  let inString = false;
  let escaped = false;
  let depth = 0;
  /** After a complete value, only whitespace then a comma may follow. */
  let expectingSeparator = false;
  /** Currently inside a bare scalar token (number/boolean/null). */
  let inScalar = false;
  for (let index = 0; index < segment.length; index += 1) {
    const char = segment[index]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === "\"") {
        inString = false;
        if (depth === 0) {
          expectingSeparator = true;
        }
      }
      continue;
    }
    if (depth > 0) {
      if (char === "\"") {
        inString = true;
      } else if (char === "{" || char === "[") {
        depth += 1;
      } else if (char === "}" || char === "]") {
        depth -= 1;
        if (depth === 0) {
          expectingSeparator = true;
        }
      }
      continue;
    }
    if (/\s/.test(char)) {
      // Whitespace ends a bare scalar token: from here a new value needs a
      // comma first ([1 {"result":...} is truncation + independent frame,
      // not elements — a previous review review).
      if (inScalar) {
        inScalar = false;
        expectingSeparator = true;
      }
      continue;
    }
    if (char === ",") {
      expectingSeparator = false;
      inScalar = false;
      continue;
    }
    if (expectingSeparator) {
      // A second value with no comma in between: not an array element list.
      return false;
    }
    if (char === "{" || char === "[") {
      if (inScalar) {
        // A container immediately after a scalar with no separator.
        return false;
      }
      depth += 1;
    } else if (char === "\"") {
      if (inScalar) {
        return false;
      }
      inString = true;
    } else if (/[0-9eE+\-.truefalsn]/.test(char)) {
      // Part of a scalar token (number, true/false/null).
      inScalar = true;
    } else {
      // Not whitespace, comma, or part of a scalar token: prose.
      return false;
    }
  }
  return true;
}

export function reviewFollowupDecision(
  outcome: "success" | "failure",
  summary: string,
  rawOutput?: string,
): ReviewFollowupDecision {
  if (outcome === "failure") {
    return { result: "failed", detection: "failure" };
  }
  // Structured channel first: an explicit declaration beats any wording
  // heuristic. Both the raw agent output and the rendered summary are checked,
  // since the digest may or may not have carried the JSON through.
  const structured = (rawOutput ? structuredFollowupResult(rawOutput) : undefined) ??
    structuredFollowupResult(summary);
  if (structured) {
    return { result: structured, detection: "structured" };
  }
  return {
    result: /拒绝修复|无法安全修复/.test(summary) ? "refused" : "fixed",
    detection: "regex-fallback",
  };
}

/**
 * Legacy convenience wrapper: the result alone, with no raw agent output and
 * therefore no structured channel. Retained as an exported seam for callers
 * and tests that only care about the decision, not how it was reached.
 */
export function reviewFollowupResult(outcome: "success" | "failure", summary: string): ReviewFollowupResult {
  return reviewFollowupDecision(outcome, summary).result;
}

function noteIdFromResponse(note: GitLabNote | void): string | undefined {
  return note?.id === undefined ? undefined : String(note.id);
}

function sourceDiscussionId(payload: unknown): string | undefined {
  const webhook = isRecord(payload) && isRecord(payload["webhook"]) ? payload["webhook"] : payload;
  if (!isRecord(webhook) || !isRecord(webhook["object_attributes"])) {
    return undefined;
  }
  return stringValue(webhook["object_attributes"]["discussion_id"]);
}

/**
 * "模型" note line. `preference.model` is stamped only when the layered
 * resolution actually drove the launch (see `preferenceForLaunch`), so only
 * then may a layer be claimed. A bare `model` comes from models.json / the
 * console default / a copilot mapping id — sources no preference layer
 * controls, so it renders plain and must never claim one.
 */
function modelNoteLine(resolved: { model?: string; preference?: TaskRunPreference } | undefined): string {
  const preferred = resolved?.preference?.model;
  if (preferred) {
    return `- 模型：${preferred.value}${preferenceOriginSuffix(preferred)}`;
  }
  return resolved?.model ? `- 模型：${resolved.model}` : "";
}

/**
 * "推理强度" note line. Skipped for opencode: the runner strips `--variant`
 * for it, so an effort that was half-applied would be a lie in the note.
 */
function effortNoteLine(
  task: Pick<Task, "agent">,
  resolved: { preference?: TaskRunPreference } | undefined,
): string {
  const effort = resolved?.preference?.effort;
  if (!effort || task.agent === "opencode") {
    return "";
  }
  return `- 推理强度：${effort.value}${preferenceOriginSuffix(effort)}`;
}

/** §20.5: after the link of a view generated on its first open. */
export const REVIEW_VIEW_DEFERRED_NOTE_HINT = "（首次打开时生成，约需几分钟）";

/** Machine-readable acknowledgement placed before agent content in the public note. */
export function zeroFindingsStatusMarker(task: Pick<Task, "id" | "headSha">): string {
  return `<!-- ci-agent:review-result=empty task=${encodeURIComponent(task.id)} head=${task.headSha} -->`;
}

export function formatGitLabTaskNote(input: {
  task: Task;
  status: string;
  title: string;
  lines?: string[];
  logs?: Array<Pick<AgentLog, "message" | "stream" | "timestamp">>;
  baselineLogs?: Array<Pick<AgentLog, "message" | "stream" | "timestamp">>;
  taskUrl: string;
  /** The MR review view page; rendered right under the task link (review-view-design §2.4). */
  reviewViewUrl?: string;
  /** §20.5: the view waits for its first open; a hint follows the link. */
  reviewViewDeferred?: boolean;
  /** Closing lines after the digest (project-profile-design §2.2.10: the output filter's count). */
  footerLines?: string[];
  /** Review findings (by index) the digest must not list: the ones the output filter held back. */
  hiddenFindingIndexes?: readonly number[];
  zeroFindings?: boolean;
}): string {
  const target = input.task.mergeRequest
    ? `MR !${input.task.mergeRequest.iid}`
    : input.task.issue
      ? `Issue #${input.task.issue.iid}`
      : "GitLab 对象";
  const published = input.task.trigger === "CI_COMMITS" && input.status === "COMPLETED" && input.task.reportableHeadSha;
  const shaLine = published
    ? `- 已发布整理后的提交 \`${published}\`` + (input.task.headSha ? `（原提交 \`${input.task.headSha}\`）` : "")
    : input.task.headSha || input.task.lastReviewedSha
    ? `- 提交 SHA: \`${input.task.headSha ?? input.task.lastReviewedSha}\``
    : "";
  const logs = input.logs ?? linesToLogs(input.lines ?? []);
  const transcript = parseAgentTranscript(logs);
  const tokenUsage = parseAgentTokenUsage(logs, { baselineLogs: input.baselineLogs });
  const approved = approvedPlanReference(input.task);
  const mrImplementation = input.task.trigger === "MR_FIX_PLAN_APPROVED_IMPLEMENTATION";
  const implementation = mrImplementation || input.task.trigger === "ISSUE_PLAN_APPROVED_IMPLEMENTATION";
  const planArtifactLinks = implementation ? {} : extractPlanArtifactLinks(transcript);
  const planApprovalHint = (
    (input.task.trigger === "MR_FIX_PLAN" || input.task.trigger === "MR_FIX_PLAN_REVISED") &&
    (input.status === "COMPLETED" || input.status === "COMPLETED_WITH_POLICY_VIOLATION") &&
    planArtifactLinks.archiveUrl
  ) ? "- 下一步: 审阅计划后使用 `/plan approve` 审批。" : "";
  let retryApprovalHint = "";
  if (mrImplementation && approved && (input.status === "FAILED" || input.status === "CANCELLED")) {
    retryApprovalHint = "- 可从当前实施任务的详情页重跑，系统会核对原审批和推送状态。";
  } else if (implementation && ["FAILED", "FAILED_POLICY", "BLOCKED_AUTH", "BLOCKED_CREDENTIAL_SCOPE"].includes(input.status)) {
    retryApprovalHint = hasIssuePublication(input.task)
      ? "- 为避免重复推送，本次实施无法重跑。请核对目标分支和 Draft MR 的实际状态。"
      : "- 修复失败原因后，先用 `/plan status` 确认计划仍适用，再用新评论发送 `/plan approve` 重试。重投原评论不会重新实施。";
  }
  const nativeResumeWarning = formatNativeResumeWarning(input.task);
  const resolvedProvider = providerResolvedFromTask(input.task);
  // Value-level projection: only these fields reach the renderers, so
  // `ownerUsername` / `credentialId` cannot leak into a note even if a
  // helper is later changed to read them.
  const credentialLine = credentialAttributionNoteLine(
    resolvedProvider && { label: resolvedProvider.label, source: resolvedProvider.source },
  );
  const modelLine = modelNoteLine(resolvedProvider);
  const effortLine = effortNoteLine(input.task, resolvedProvider);
  const askAnswer = input.task.trigger === "SESSION_ASK" && input.status === "COMPLETED"
    ? finalAssistantMessage(transcript)?.trim()
    : undefined;
  const digest = buildGitLabDigest(transcript, new Set(input.hiddenFindingIndexes ?? []),
    triggerTraits(input.task.trigger).mrContext === "review", !askAnswer);
  const markers = [
    `<!-- ci-agent:comment-kind=status trigger=${input.task.trigger} -->`,
    ...(input.task.trigger === "CI_COMMITS" ? [commitsStatusMarker(input.task)] : []),
    ...(input.zeroFindings && input.task.headSha ? [zeroFindingsStatusMarker(input.task)] : []),
  ].join("\n");
  const taskDetails = [
    `- 目标: ${target}`,
    `- 触发器: \`${input.task.trigger}\``,
    input.task.triggerActor ? `- 由 @${input.task.triggerActor.username} 触发` : "",
    credentialLine,
    `- Agent：${input.task.agent}`,
    modelLine,
    effortLine,
    `- 状态: \`${input.status}\``,
    shaLine,
    `- 完整任务记录: ${input.taskUrl}`,
    input.reviewViewUrl ? `- 审查视图: ${input.reviewViewUrl}${input.reviewViewDeferred ? ` ${REVIEW_VIEW_DEFERRED_NOTE_HINT}` : ""}` : "",
    approved ? "- [已批准计划 · " + approved.planHash.slice(0, 8) + "](" +
      buildPlanArchiveUrl(input.taskUrl, approved.artifactId) + ")" : "",
    planArtifactLinks.planHash ? `- 计划哈希: \`${planArtifactLinks.planHash}\`` : "",
    planArtifactLinks.archiveUrl ? `- 计划归档: ${planArtifactLinks.archiveUrl}` : "",
    isAgyIssuePlan(input.task) ? "- AGY 只读计划，不支持修订或批准实施。"
      : planArtifactLinks.annotationUrl ? `- 批注链接: ${planArtifactLinks.annotationUrl}` : "",
    planApprovalHint,
    retryApprovalHint,
    nativeResumeWarning,
  ].filter(Boolean);
  const diagnostics = [
    ...taskDetails,
    ...projectToolReport(logs),
    "",
    ...formatTokenUsageBlock(tokenUsage),
    "",
    ...digest.lines,
    ...(input.footerLines?.length ? ["", ...input.footerLines] : []),
  ].join("\n");

  if (askAnswer) {
    const detailsStart = "\n\n<details>\n<summary>任务详情</summary>\n\n";
    const detailsEnd = "\n\n</details>";
    const answer = renderPublicAskAnswer(askAnswer);
    const remaining = MAX_NOTE_LENGTH - markers.length - detailsStart.length - detailsEnd.length - 2;
    const details = clipText(diagnostics, 8_000).value;
    const visibleAnswer = clipText(answer, remaining - details.length - 3).value;
    return `${markers}\n\n${visibleAnswer}${detailsStart}${details}${detailsEnd}`;
  }

  const body = `${markers}\n\n### ${localizedTaskTitle(input.title)}\n\n${diagnostics}`;
  if (body.length <= MAX_NOTE_LENGTH && !digest.truncated) {
    return body;
  }

  const suffix = "\n\n_输出已截断。打开上方任务链接查看完整日志。_";
  if (body.length + suffix.length <= MAX_NOTE_LENGTH) {
    return `${body}${suffix}`;
  }
  return `${body.slice(0, MAX_NOTE_LENGTH - suffix.length)}${suffix}`;
}

function formatNativeResumeWarning(task: Task): string {
  const nativeResume = runnerContextReuseFromPayload(task.payload)?.nativeResume;
  if (!nativeResume?.attempted || nativeResume.succeeded || !nativeResume.fallbackUsed) {
    return "";
  }
  const reason = nativeResume.failedReason ? `原因: ${clipText(nativeResume.failedReason, 300).value}` : "原因: 未知";
  return `- 警告: 原生 resume 失败，已回退为普通执行。${reason}`;
}

function formatTokenUsageBlock(tokenUsage: ReturnType<typeof parseAgentTokenUsage>): string[] {
  if (tokenUsage.samples.length === 0) {
    return [];
  }
  const lines = [
    "#### Token 消耗",
    `- 合计: ${formatTokenUsageTotals(tokenUsage.total)}`,
  ];
  for (const sample of tokenUsage.samples.slice(-5)) {
    lines.push(`- ${sample.label}: ${formatTokenUsageTotals(sample)}`);
  }
  if (tokenUsage.samples.length > 5) {
    lines.push(`- 前面还有 ${tokenUsage.samples.length - 5} 次消耗保留在任务记录中。`);
  }
  return lines;
}

function formatTokenUsageTotals(usage: {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  totalTokens: number;
}): string {
  return [
    `input ${usage.inputTokens}`,
    `output ${usage.outputTokens}`,
    `cached ${usage.cachedInputTokens}`,
    `total ${usage.totalTokens}`,
  ].join(" / ");
}

function isGitLabPositionRejection(error: unknown): boolean {
  if (!(error instanceof GitLabRequestError) || (error.statusCode !== 400 && error.statusCode !== 422) ||
      error.responseText.length > 4096) return false;
  try {
    const message: unknown = JSON.parse(error.responseText)?.message;
    // GitLab's Discussions API wraps DiffNote validation errors as "Note {:field=>[...]}".
    if (typeof message === "string") {
      return /^Note \{:(?:line_code|position|original_position)=>\[/u.test(message);
    }
    if (!message || typeof message !== "object" || Array.isArray(message)) return false;
    const fields = Object.entries(message);
    return fields.length > 0 && fields.every(([field, errors]) =>
      ["line_code", "position", "original_position"].includes(field) && Array.isArray(errors) && errors.length > 0);
  } catch {
    return false;
  }
}

export function classifyGitLabReportError(error: unknown): { retryable: boolean; statusCode?: number } {
  const explicitStatus = statusCodeFromErrorObject(error);
  const message = error instanceof Error ? error.message : String(error);
  const statusCode = explicitStatus ?? statusCodeFromMessage(message);
  if (statusCode !== undefined) {
    if (statusCode === 408 || statusCode === 429 || (statusCode >= 500 && statusCode <= 599)) {
      return { retryable: true, statusCode };
    }
    return { retryable: false, statusCode };
  }
  if (error instanceof TypeError) {
    return { retryable: true };
  }
  if (/status note creation in progress/i.test(message)) {
    return { retryable: true };
  }
  if (/ETIMEDOUT|timed out|timeout|aborted/i.test(message)) {
    return { retryable: true };
  }
  return { retryable: false };
}

export function nextReportDelayMs(reportAttempts: number): number | undefined {
  return REPORT_RETRY_DELAYS_MS[reportAttempts];
}

function normalizeLogs(output: string[] | AgentLog[]): Array<Pick<AgentLog, "message" | "stream" | "timestamp">> {
  return output.map((item, index) =>
    typeof item === "string"
      ? {
        message: item,
        stream: "stdout",
        timestamp: new Date(index).toISOString(),
      }
      : item
  );
}

function linesToLogs(lines: string[]): Array<{ message: string; stream: LogStream; timestamp: string }> {
  return lines.map((message, index) => ({
    message,
    stream: "stdout",
    timestamp: new Date(index).toISOString(),
  }));
}

function buildGitLabDigest(transcript: AgentTranscriptItem[], hidden: ReadonlySet<number> = new Set(),
  reviewContext = false, includeAnswer = true): { lines: string[]; truncated: boolean } {
  if (transcript.length === 0) {
    return { lines: ["未捕获输出。"], truncated: false };
  }

  const lines: string[] = [];
  let truncated = false;
  const workspaceChanges = extractLatestIssuePlanWorkspaceChanges(
    transcript
      .filter((item): item is Extract<AgentTranscriptItem, { kind: "event" }> => item.kind === "event")
      .map((item) => ({ message: item.message })),
  );
  const assistantMessage = reviewContext ? reviewTranscriptOutcome(transcript, true).message : finalAssistantMessage(transcript);
  if (includeAnswer && assistantMessage !== undefined) {
    const summary = summarizeFinalAssistantMessage(assistantMessage, hidden);
    const clipped = clipText(summary.value, FINAL_SUMMARY_LENGTH);
    truncated ||= clipped.truncated;
    lines.push(...(summary.structured ? [clipped.value] : ["#### 摘要", clipped.value]));
  }

  if (workspaceChanges) {
    lines.push(
      lines.length > 0 ? "" : "",
      ...renderIssuePlanWorkspaceChangesMarkdown(workspaceChanges, {
        heading: "#### 计划阶段工作区变更",
        entryLimit: 8,
      }),
    );
  }

  const rawRows = transcript.filter((item): item is Extract<AgentTranscriptItem, { kind: "raw" }> => item.kind === "raw");
  const plainRows = rawRows.filter((item) => item.reason === "plain_text");
  // The parser merges a run of adjacent plain rows into one multi-line item,
  // so the bullets are built from LINES, not rows: otherwise a whole probe
  // banner lands in a single bullet (GitLab's lazy continuation runs it
  // together) and the head-clip drops the tail, which is what "最近输出" is for.
  const plainLines = plainRows.flatMap((row) => row.message.split("\n")).map((line) => line.trimEnd()).filter(Boolean);
  if (assistantMessage === undefined && plainLines.length > 0) {
    lines.push(lines.length > 0 ? "" : "", "#### 最近输出");
    for (const line of plainLines.slice(-5)) {
      const clipped = clipText(line, TEXT_PREVIEW_LENGTH);
      truncated ||= clipped.truncated;
      lines.push(`- ${clipped.value || "未捕获输出。"}`);
    }
    if (plainLines.length > 5) {
      truncated = true;
      lines.push(`- 前面还有 ${plainLines.length - 5} 行输出保留在任务记录中。`);
    }
  }

  const notableEvents = transcript.filter((item): item is Extract<AgentTranscriptItem, { kind: "event" }> =>
    item.kind === "event" &&
    !isHiddenPlanArtifactReadyEvent(item) &&
    !isIssuePlanWorkspaceChangesLog(item.message) &&
    (item.stream === "stderr" || item.stream === "system" || item.stream === "gitlab")
  ).flatMap((event) => {
    // A tool's colour progress bar arrives as stderr too; once cleaned it is
    // nothing a reader can use, so it must not take one of the five slots.
    const message = notableEventText(event.message);
    return message ? [{ ...event, message }] : [];
  });
  if (notableEvents.length > 0) {
    lines.push(lines.length > 0 ? "" : "", "#### 重要事件");
    for (const event of notableEvents.slice(-5)) {
      const clipped = clipText(event.message, TEXT_PREVIEW_LENGTH);
      truncated ||= clipped.truncated;
      lines.push(`- ${event.label}: ${clipped.value}`);
    }
    if (notableEvents.length > 5) {
      truncated = true;
      lines.push(`- 前面还有 ${notableEvents.length - 5} 条事件保留在任务记录中。`);
    }
  }

  if (rawRows.some((item) => item.reason !== "plain_text")) {
    lines.push(lines.length > 0 ? "" : "", "_无法识别或格式异常的 agent 事件已保留在任务记录中。_");
  }

  return { lines: lines.filter((line, index, all) => line !== "" || (index > 0 && all[index - 1] !== "")), truncated };
}

function extractPlanArtifactLinks(transcript: AgentTranscriptItem[]): { archiveUrl?: string; annotationUrl?: string; planHash?: string } {
  for (const event of [...transcript].reverse()) {
    if (event.kind !== "event" || !isPlanArtifactReadyEvent(event)) {
      continue;
    }
    return extractPlanArtifactLinksFromMessage(event.message);
  }
  return {};
}

function isHiddenPlanArtifactReadyEvent(item: Extract<AgentTranscriptItem, { kind: "event" }>): boolean {
  if (!isPlanArtifactReadyEvent(item)) {
    return false;
  }
  const links = extractPlanArtifactLinksFromMessage(item.message);
  return Boolean(links.archiveUrl && (!isPlanArtifactFallbackEvent(item) || links.annotationUrl));
}

function isPlanArtifactReadyEvent(item: Extract<AgentTranscriptItem, { kind: "event" }>): boolean {
  return item.stream === "system" && item.message.startsWith("Plan archive ready: ");
}

function isPlanArtifactFallbackEvent(item: Extract<AgentTranscriptItem, { kind: "event" }>): boolean {
  return item.message.includes("; annotation fallback to source URL:");
}

function extractPlanArtifactLinksFromMessage(message: string): { archiveUrl?: string; annotationUrl?: string; planHash?: string } {
  const archiveUrl = message.match(/^Plan archive ready:\s*(https?:\/\/\S+)/)?.[1]?.replace(/;$/, "");
  const annotationUrl = message.match(/;\s*annotation fallback to source URL:\s*https?:\/\/\S+/)
    ? archiveUrl?.replace(/\/web\/plans\/([^/?#]+)\/?$/, "/web/plannotator/$1/")
    : message.match(/;\s*annotation:\s*(https?:\/\/\S+)/)?.[1]?.replace(/;$/, "");
  const planHash = message.match(/\(plan hash ([^) ,]+)/)?.[1];
  return {
    ...(archiveUrl ? { archiveUrl } : {}),
    ...(annotationUrl ? { annotationUrl } : {}),
    ...(planHash ? { planHash } : {}),
  };
}

function summarizeFinalAssistantMessage(message: string, hidden?: ReadonlySet<number>): { value: string; structured: boolean } {
  const structured = summarizeStructuredReviewMessage(message, hidden);
  if (structured) {
    return { value: structured, structured: true };
  }
  const summary = reviewScreenshots(message, { savedOnly: true });
  return { value: [readableTextSummary(summary.text), ...recordingNotice(summary.paths)].join("\n"), structured: false };
}

function recordingNotice(paths: string[]): string[] {
  if (!paths.length) return [];
  const media = [...new Set(paths.map(path => /\.webm$/i.test(path) ? "视频" : "截图"))].join("和");
  return [`如有保留，可在「完整任务记录」的「录制」中查看${media}。`];
}

function summarizeStructuredReviewMessage(message: string, hidden?: ReadonlySet<number>): string | undefined {
  const values = explicitJsonValues(message);
  for (const value of values) {
    const summary = summarizeStructuredReviewValue(value, hidden);
    if (summary) {
      return summary;
    }
  }
  return undefined;
}

function summarizeStructuredReviewValue(value: unknown, hidden: ReadonlySet<number> = new Set()): string | undefined {
  const result = reviewResultFromJsonValue(value);
  if (!result.structured) {
    return undefined;
  }

  // project-profile-design §2.2.10: findings the output filter held back are not named in the note.
  const comments = result.comments.filter((_comment, index) => !hidden.has(index));
  const summary = reviewScreenshots(result.changeSummary ?? "");
  const lines = result.changeSummary ? [
    "#### 变更摘要", summary.text,
    ...recordingNotice(summary.paths),
    "", "#### 审查结果",
  ] : ["#### 审查结果"];
  if (comments.length === 0) {
    lines.push("无明显问题，审查通过。");
    return lines.join("\n");
  }

  const locatedCount = comments.filter((comment) => comment.location).length;
  const globalCount = comments.length - locatedCount;
  lines.push(`审查完成，共 ${comments.length} 条结构化审查评论。`);
  if (locatedCount > 0 || globalCount > 0) {
    lines.push([
      locatedCount > 0 ? `${locatedCount} 条行内` : undefined,
      globalCount > 0 ? `${globalCount} 条全局` : undefined,
    ].filter(Boolean).join("、") + "评论线程已准备提交到 GitLab。");
  }

  for (const comment of comments.slice(0, REVIEW_COMMENT_PREVIEW_LIMIT)) {
    const label = formatReviewCommentHeading(comment) || comment.body;
    lines.push(`- ${label}`);
  }
  if (comments.length > REVIEW_COMMENT_PREVIEW_LIMIT) {
    lines.push(`- 还有 ${comments.length - REVIEW_COMMENT_PREVIEW_LIMIT} 条评论可在 GitLab discussion 中查看。`);
  }
  return lines.join("\n");
}

function readableTextSummary(message: string): string {
  const normalized = message
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .trim();
  if (!normalized) {
    return "未捕获最终助手摘要。";
  }
  const lines = normalized.split("\n").filter((line) => line.trim().length > 0);
  return lines.slice(0, 12).join("\n");
}

export function extractReviewComments(transcript: AgentTranscriptItem[]): ReviewComment[] {
  return extractReviewCommentsWithFunnel(transcript).comments;
}

export function extractReviewCommentsWithFunnel(
  transcript: AgentTranscriptItem[],
): { comments: ReviewComment[]; funnel: ReviewExtractionFunnel } {
  const { comments, funnel } = extractReviewCommentsWithDiagnostics(transcript);
  return { comments, funnel };
}

/**
 * Same extraction as `extractReviewCommentsWithFunnel`, plus the
 * observability-only `parseFailure` record (malformed JSON and/or schema
 * mismatches found while extracting).
 *
 * Deliberately a *separate* entry point rather than a widened return shape:
 * `extractReviewCommentsWithFunnel` /
 * `extractReviewCommentsFromMessageWithFunnel` are pinned field-for-field by
 * the differential baseline in `tests/fixtures/review-baseline/`, which exists
 * precisely to prove that hardening changed nothing about what gets extracted.
 */
export function extractReviewCommentsWithDiagnostics(
  transcript: AgentTranscriptItem[],
  reviewContext = false,
): { comments: ReviewComment[]; funnel: ReviewExtractionFunnel; parseFailure?: ReviewParseFailure } {
  return reviewTranscriptOutcome(transcript, reviewContext).extraction;
}

export function reviewTranscriptOutcome(transcript: AgentTranscriptItem[], reviewContext: boolean): {
  message?: string;
  extraction: ReviewExtraction;
} {
  const { message, precedingResult } = reviewContext
    ? claudeReviewMessages(transcript, message => extractReviewCommentsFromMessageWithDiagnostics(message, true).funnel.candidateBlocks > 0)
    : { message: finalAssistantMessage(transcript), precedingResult: undefined };
  if (message === undefined) {
    return { extraction: { comments: [], funnel: { candidateBlocks: 0, parsedBlocks: 0, extractedComments: 0 } } };
  }
  const extraction = extractReviewCommentsFromMessageWithDiagnostics(message, reviewContext);
  const current = { message, extraction };

  // A scheduled Claude loop can wake after the review has finished and print
  // a plain acknowledgement. Preserve the preceding structured result and
  // its diagnostics. A later reply with a JSON candidate still takes priority.
  if (precedingResult === undefined || extraction.funnel.candidateBlocks > 0) return current;
  const prior = extractReviewCommentsFromMessageWithDiagnostics(precedingResult, true);
  return prior.funnel.candidateBlocks > 0 ? { message: precedingResult, extraction: prior } : current;
}

export function extractReviewCommentsFromMessage(message: string): ReviewComment[] {
  return extractReviewCommentsFromMessageWithFunnel(message).comments;
}

export function extractReviewCommentsFromMessageWithFunnel(
  message: string,
  reviewContext = false,
): { comments: ReviewComment[]; funnel: ReviewExtractionFunnel } {
  const { comments, funnel } = extractReviewCommentsFromMessageWithDiagnostics(message, reviewContext);
  return { comments, funnel };
}

export function extractReviewCommentsFromMessageWithDiagnostics(
  message: string,
  reviewContext = false,
): { comments: ReviewComment[]; funnel: ReviewExtractionFunnel; parseFailure?: ReviewParseFailure } {
  const { values, candidateBlocks, parsedBlocks, failures } = explicitJsonValuesWithFunnel(message, reviewContext);

  // Schema validation runs *alongside* extraction, never in front of it: the
  // comments below are produced by exactly the same duck-typing path as before
  // this hardening, so a schema mismatch can never cost a comment. It only
  // adds a record.
  //
  // `schemaErrors` counts CANDIDATES that failed validation, not field-level
  // issues -- matching `parseErrors` (candidate blocks that failed
  // `JSON.parse`) and the documented contract on `ReviewParseFailure`. The
  // individual field issues stay in `details`, where their dotted paths are
  // what makes the record diagnosable. Counting issues here meant one
  // candidate with five bad fields read as "5 errors" against a `parsedBlocks`
  // denominator that only ever counts candidates, making any ratio computed
  // from the two meaningless.
  const schemaIssues: ReviewParseFailureDetail[] = [];
  let schemaInvalidCandidates = 0;
  for (const value of values) {
    const validation = validateReviewPayload(value);
    if (validation.ok) {
      continue;
    }
    schemaInvalidCandidates += 1;
    for (const issue of validation.issues) {
      schemaIssues.push({ kind: "schema", message: issue.message, path: issue.path });
    }
  }

  const comments = values.flatMap((value) => reviewResultFromJsonValue(value).comments);
  // Block counts and comment counts are different units, so `parsedBlocks -
  // extractedComments` can neither prove nor disprove loss. Count the rejected
  // entries in the same unit as the published comments: a single block holding
  // one good comment and one whose body landed in an unsupported field reports
  // 1/1/1 while still having dropped feedback.
  const commentCandidates = values.reduce<number>((total, value) => total + countReviewCommentCandidates(value), 0);
  const rejectedComments = Math.max(0, commentCandidates - comments.length);
  const parseFailure = reviewParseFailure(failures, schemaIssues, schemaInvalidCandidates, rejectedComments);
  return {
    comments,
    funnel: { candidateBlocks, parsedBlocks, extractedComments: comments.length },
    ...(parseFailure ? { parseFailure } : {}),
  };
}

const MAX_PARSE_FAILURE_DETAILS = 10;

function reviewParseFailure(
  parseFailures: JsonExtractionFailure[],
  schemaIssues: ReviewParseFailureDetail[],
  /** Candidates that failed validation -- NOT the number of field-level issues. */
  schemaInvalidCandidates: number,
  /** Comment entries present in the payload that yielded no published comment. */
  rejectedComments: number,
): ReviewParseFailure | undefined {
  if (parseFailures.length === 0 && schemaIssues.length === 0 && rejectedComments === 0) {
    return undefined;
  }
  const details: ReviewParseFailureDetail[] = [
    ...parseFailures.map((failure): ReviewParseFailureDetail => ({
      kind: "parse",
      message: failure.error,
      rawPreview: failure.raw,
    })),
    ...schemaIssues,
  ].slice(0, MAX_PARSE_FAILURE_DETAILS);
  const kind = parseFailures.length > 0 && schemaIssues.length > 0
    ? "both"
    : parseFailures.length > 0
      ? "parse"
      : "schema";
  return {
    kind,
    parseErrors: parseFailures.length,
    schemaErrors: schemaInvalidCandidates,
    // ALWAYS recorded, including 0 (discussion e47552e6): the field's
    // PRESENCE is what tells a reader this record was written by the
    // rejection-aware extractor. Omitting it at 0 made "new format, nothing
    // rejected" indistinguishable from an old record that never counted, so
    // the frontend fell back to the `parsedBlocks - extractedComments`
    // heuristic — different units, and misleading in exactly that case.
    rejectedComments,
    details,
    detectedAt: new Date().toISOString(),
  };
}

function explicitJsonValues(message: string): unknown[] {
  return explicitJsonValuesWithFunnel(message).values;
}

// A "candidate block" only counts when the agent appears to have *attempted*
// to emit structured JSON. The normal, expected agent output shape is prose
// followed by one or more fenced ```json blocks (see prompts.ts), so:
//   - A valid trailing review object takes priority over fenced examples. In a
//     review task, the trigger supplies enough context to accept the tolerant
//     body-only format; elsewhere the payload still has to match the stricter
//     review shape so ordinary API responses do not become discussions.
//   - Otherwise, when fenced blocks are present, each fenced block is a
//     candidate on its own; the surrounding prose is never counted.
//   - When there are no fenced blocks at all, the whole message is treated as
//     a candidate when it *opens* like a top-level JSON value: trimmed message
//     starts with '{', or starts with '[' whose first non-whitespace element
//     character is '{', '"' or ']' (see arrayOpensWithJsonElement). The
//     shared console parser also recognizes a valid review object appended
//     after prose; in that case the exact trailing object is the candidate so
//     the UI cannot preview comments that this reporter silently drops.
//     closing character is deliberately NOT required (issue #67): an unfenced
//     top-level JSON reply truncated mid-token (token budget, stream cut)
//     would otherwise be recorded as candidateBlocks = 0 — a real parse
//     failure with zero funnel trace — even though fenced truncation already
//     leaves one via the tokenizer's `closed:false` path. Since legacy-skill-pack'
//     `--emit ci-agent` profile now contracts the final message to be a single
//     *unfenced* JSON object, this is the main review path, not a residual
//     edge case.
//     candidateBlocks is an *observability* metric, not a gate — it is
//     computed from the parse results, never consulted before them — so the
//     two halves of this rule have different, and asymmetric, costs:
//       * The object relaxation is a strict gain. Every message it newly
//         admits was previously invisible; each one can only ever land in
//         `failures` (a complete `{...}` object already ended with '}' and was
//         admitted before), so it adds funnel gaps that correspond to real
//         parse failures and can never remove a successful extraction. The
//         cost is precision: prose that happens to begin with '{' now records
//         one phantom gap (1 candidate / 0 parsed). That is rare but real, and
//         is pinned by a test rather than left as an assertion here.
//       * The array heuristic is NOT purely a relaxation — it genuinely
//         narrows recall relative to the old "must end with ']'" rule. A valid
//         top-level array whose first element is a number, boolean, null or a
//         nested array (e.g. `[1,2,3]`) used to be admitted and now is not.
//         This is accepted, not overlooked: such a payload yields no review
//         comment under reviewCommentFromCandidate, so it parsed to 0 comments
//         before and is simply uncounted now — candidateBlocks and
//         parsedBlocks both drop by one and the funnel *gap* is unchanged at
//         0. We trade that unobservable case to keep bracket-leading prose
//         (markdown links, "[WARN] ...", "[1] 参考") out of the metric, which
//         is the false positive that would actually mislead.
//     Plain-text messages that never intended to produce JSON (e.g. "no
//     changes needed") must not be counted as a parsing loss — candidateBlocks
//     stays 0 and the funnel gap is 0.
function explicitJsonValuesWithFunnel(
  message: string,
  reviewContext = false,
): { values: unknown[]; candidateBlocks: number; parsedBlocks: number; failures: JsonExtractionFailure[] } {
  const trimmed = message.trim();
  const payloadText = reviewPayloadTextOf(trimmed);
  const payload = payloadText ? parseReviewPayload(payloadText) : undefined;
  if (payloadText && payloadText !== trimmed && payload && (reviewContext || isReviewPayloadShape(payload))) {
    const { candidates, failures } = extractJsonCandidates(payloadText, {
      includeWhole: true,
      includeFenced: false,
      includeBalancedBraces: false,
    });
    return {
      values: candidates,
      candidateBlocks: candidates.length + failures.length,
      parsedBlocks: candidates.length,
      failures,
    };
  }

  const fencedBlocks = extractFencedJsonBlocks(message, { requireNewline: true });

  if (fencedBlocks.length > 0) {
    const { candidates, failures } = extractJsonCandidates(message, {
      includeWhole: false,
      includeFenced: true,
      fenceRequiresNewline: true,
      includeBalancedBraces: false,
    });
    return {
      values: candidates,
      candidateBlocks: candidates.length + failures.length,
      parsedBlocks: candidates.length,
      failures,
    };
  }

  const looksLikeJsonObject = trimmed.startsWith("{");
  const looksLikeJsonArray = trimmed.startsWith("[") && arrayOpensWithJsonElement(trimmed);
  if (!looksLikeJsonObject && !looksLikeJsonArray) {
    // Not shaped like an attempt at a top-level JSON value (e.g. a markdown
    // link "[查看详情](url) ..." starts with `[` but its first element
    // character is a CJK letter, not `{`/`"`) — never count it as a
    // candidate, since it was never an attempt to emit JSON.
    return { values: [], candidateBlocks: 0, parsedBlocks: 0, failures: [] };
  }

  const { candidates, failures } = extractJsonCandidates(message, {
    includeWhole: true,
    includeFenced: false,
    includeBalancedBraces: false,
  });
  return {
    values: candidates,
    candidateBlocks: candidates.length + failures.length,
    parsedBlocks: candidates.length,
    failures,
  };
}

/**
 * Heuristic for the unfenced top-level *array* branch: decides whether a
 * trimmed string that already starts with '[' looks like an attempt at a JSON
 * array rather than prose that merely opens with a bracket (markdown links
 * like `[查看详情](url)`, `[WARN] ...`, `[1] 参考`). Accepted first
 * non-whitespace characters after the '[':
 *   - '{' or '"' — a review payload array is an array of comment objects or,
 *     defensively, of strings.
 *   - ']' — the empty array `[]`, a legitimate "reviewed, found nothing"
 *     payload that parses cleanly (1/1). It must stay a candidate: dropping
 *     it would silently deflate parsedBlocks, the funnel's success numerator.
 *   - nothing at all — a bare `[` is the maximal truncation of an array
 *     opening (stream cut at the first token), not prose; counting it is the
 *     whole point of issue #67.
 * This deliberately does NOT accept a digit, '-', 't'/'f'/'n' or a nested
 * '[': see the recall note on the caller.
 */
function arrayOpensWithJsonElement(trimmed: string): boolean {
  const rest = trimmed.slice(1).trimStart();
  return rest === "" || rest.startsWith("{") || rest.startsWith("\"") || rest.startsWith("]");
}

/**
 * Count the comment-shaped entries a payload offered, in the same unit as the
 * published comments. Extraction is duck-typed and best-effort, so this is
 * deliberately generous: anything sitting in a recognised comment list counts
 * as an attempted comment, whether or not it survives extraction.
 *
 * Every present alias list is summed, NOT resolved with the extractor's `??`
 * chain (discussion 48e9b4b5). The extractor takes the first non-nullish
 * alias, so `{comments: [A], findings: [B, C]}` publishes only A and drops B
 * and C without a trace — the exact shadowed-alias loss #58's schema records
 * as drift. Mirroring the `??` chain here would count 1 candidate against 1
 * published comment and report `rejectedComments: 0`, hiding the loss in the
 * one metric meant to expose it. Summing makes rejected = candidates -
 * extracted account for the shadowed entries.
 *
 * Entries are counted whether or not they are objects (discussion 002c6de2):
 * the extractor drops non-object entries (e.g. `comments: ["text feedback"]`)
 * exactly like it drops shadowed aliases, so filtering to records here would
 * report rejectedComments=0 while every entry was lost. Anything an agent put
 * in a comment list was an attempted comment.
 *
 * The extractor itself is unchanged: this is observability, never a gate.
 */
function countReviewCommentCandidates(value: unknown): number {
  if (Array.isArray(value)) {
    return value.length;
  }
  if (!isRecord(value)) {
    return 0;
  }
  return COMMENT_LIST_ALIASES.reduce<number>((total, alias) => {
    const list = value[alias];
    return total + (Array.isArray(list) ? list.length : 0);
  }, 0);
}

function reviewResultFromJsonValue(value: unknown): ReviewResult {
  if (Array.isArray(value)) {
    return {
      comments: value.flatMap(reviewCommentFromCandidate),
      structured: true,
    };
  }
  if (!isRecord(value)) {
    return { comments: [], structured: false };
  }
  const changeSummary = stringValue(value["changeSummary"]) ?? stringValue(value["change_summary"]);
  const list = value["comments"] ?? value["findings"] ?? value["reviewComments"] ?? value["review_comments"];
  const hasCommentList = Array.isArray(list);
  const comments = hasCommentList ? list.flatMap(reviewCommentFromCandidate) : [];
  return {
    changeSummary,
    comments,
    structured: Boolean(changeSummary) || hasCommentList,
  };
}

function reviewCommentFromCandidate(value: unknown): ReviewComment[] {
  if (!isRecord(value)) {
    return [];
  }
  const body = stringValue(value["body"]) ??
    stringValue(value["comment"]) ??
    stringValue(value["message"]) ??
    stringValue(value["description"]);
  const title = stringValue(value["title"]);
  if (!body && !title) {
    return [];
  }
  const taxonomy = normalizeReviewTaxonomy(
    stringValue(value["category"]),
    stringValue(value["severity"]),
  );
  const profileRuleIds = Array.isArray(value["profileRuleIds"]) ? value["profileRuleIds"] : undefined;
  return [{
    body: body ?? title ?? "",
    category: taxonomy.category,
    severity: taxonomy.severity,
    title,
    location: reviewCommentLocation(value),
    ...(profileRuleIds ? { profileRuleIds } : {}),
  }];
}

function reviewCommentLocation(value: Record<string, unknown>): ReviewComment["location"] | undefined {
  const location = isRecord(value["location"]) ? value["location"] : value;
  const path = normalizeReviewPath(stringValue(location["path"]) ?? stringValue(location["file"]) ?? "");
  const line = numberValue(location["line"]) ?? numberValue(location["newLine"]) ?? numberValue(location["new_line"]);
  if (!path || !line || line < 1) {
    return undefined;
  }
  return { path, line };
}

function normalizeReviewPath(value: string): string | undefined {
  const withoutCodeTicks = value.trim().replace(/^`|`$/g, "");
  if (!withoutCodeTicks || withoutCodeTicks.includes("://")) {
    return undefined;
  }

  const withoutCommonRoot = withoutCodeTicks
    .replace(/^\/?(?:work|workspace|repo|app)\//, "")
    .replace(/^\.\//, "");
  const repoSegment = withoutCommonRoot.match(/(?:^|\/)(?<path>(?:src|apps|packages|tests?|docs|scripts|\.labmate)\/[^#?\s]+)$/i)?.groups?.["path"];
  const normalized = (repoSegment ?? withoutCommonRoot).replace(/^\//, "");
  if (/^(?:(?:[A-Za-z0-9_.@-]+\/)+[A-Za-z0-9_.@-]+|Dockerfile|Containerfile|Makefile|package\.json|pnpm-lock\.yaml|[A-Za-z0-9_.@-]+\.[A-Za-z0-9_.@-]+)$/i.test(normalized)) {
    return normalized;
  }
  return undefined;
}

function buildCommentPosition(refs: DiscussionRefs, path: string, line: number): GitLabDiscussionPosition {
  return {
    baseSha: refs.baseSha,
    startSha: refs.startSha,
    headSha: refs.headSha,
    oldPath: path,
    newPath: path,
    newLine: line,
  };
}

function formatReviewCommentDiscussion(comment: ReviewComment, taskUrl: string, trigger: Task["trigger"], profileSeqs: readonly number[] = []): string {
  const heading = formatReviewCommentHeading(comment);
  return [
    `<!-- ci-agent:comment-kind=review trigger=${trigger} -->`,
    "",
    heading ? `**${heading}**` : undefined,
    heading ? "" : undefined,
    comment.body,
    "",
    // §4.4: names the project rule the finding rests on, and anchors feedback on it to that rule.
    profileSeqs.length > 0 ? profileCiteFooter(profileSeqs) : undefined,
    profileSeqs.length > 0 ? "" : undefined,
    `[完整任务记录](${taskUrl})`,
  ].filter((line) => line !== undefined).join("\n");
}

function localizedTaskTitle(title: string): string {
  const known = new Map<string, string>([
    ["CI Agent task queued", "CI Agent 任务已排队"],
    ["CI Agent task running", "CI Agent 任务运行中"],
    ["CI Agent task completed", "CI Agent 任务已完成"],
    ["CI Agent task completed with policy warning", "CI Agent 任务已完成，但有策略警告"],
    ["CI Agent task failed", "CI Agent 任务失败"],
    ["CI Agent task cancelled", "CI Agent 任务已取消"],
    ["CI Agent task superseded", "CI Agent 任务已被取代"],
  ]);
  return known.get(title) ?? title;
}

function formatReviewCommentHeading(comment: ReviewComment): string {
  const categoryAndSeverity = [
    localizedCategory(comment.category),
    localizedSeverity(comment.severity),
  ].filter(Boolean).join(" · ");
  if (categoryAndSeverity && comment.title) {
    return `${categoryAndSeverity}：${comment.title}`;
  }
  return categoryAndSeverity || comment.title || "";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function numberValue(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isInteger(value)) {
    return value;
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    return Number(value);
  }
  return undefined;
}

const PROGRESS_BAR_GLYPHS = /[█▉▊▋▌▍▎▏▓▒░■□▪▫]/;
// A line made only of these is a progress frame when it carries a percentage
// or a spinner glyph; digits and punctuation alone (a date, a count) stay.
const PROGRESS_FRAME_CHARS = /^[\s\d.,%|│/\\·•*+✢✳✶✷✸✹✺✻✼✽\u2800-\u28ff-]*$/u;
const PROGRESS_FRAME_MARK = /[%✢✳✶✷✸✹✺✻✼✽\u2800-\u28ff]/u;
// The status half of a frame: a spinner glyph, then the phase ("✶ Parsing code").
const PROGRESS_STATUS = /^[│|\s]*[·✢✳✶✷✸✹✺✻✼✽\u2800-\u28ff]\s/u;

/**
 * 重要事件 text as a reader sees it: no escape sequences or control bytes, and
 * no progress-bar frames. A CLI redraws its bar in place with CR or "erase
 * line", so those become line breaks before the frames are dropped. Log rows
 * are cut at arbitrary byte counts, so a row can also start in the middle of a
 * colour code whose ESC is in the previous row, or in the middle of a UTF-8
 * character (U+FFFD). Returns "" when nothing readable is left.
 */
export function notableEventText(message: string): string {
  const esc = String.fromCharCode(27);
  const separated = message
    .replace(new RegExp(`^[0-9;]+m(?=${esc})`), "")
    .replace(new RegExp(`${esc}\\[[0-9;]*[KG]`, "g"), "\n");
  const kept: string[] = [];
  for (const raw of stripAnsi(separated).split(/\r\n|\r|\n/)) {
    // Keep tabs; every other C0/DEL byte (an orphaned ESC included) is noise.
    const line = raw.replace(/[\u0000-\u0008\u000b-\u001f\u007f\ufffd]/g, "").trim();
    if (!line || PROGRESS_BAR_GLYPHS.test(line) || PROGRESS_STATUS.test(line)
      || (PROGRESS_FRAME_CHARS.test(line) && PROGRESS_FRAME_MARK.test(line))) continue;
    if (kept[kept.length - 1] !== line) kept.push(line);
  }
  return kept.join("\n");
}

function clipText(value: string, limit: number): { value: string; truncated: boolean } {
  const normalized = value.replace(/\r\n/g, "\n").trim();
  if (normalized.length <= limit) {
    return { value: normalized, truncated: false };
  }
  return { value: `${normalized.slice(0, limit).trimEnd()}...`, truncated: true };
}

function statusCodeFromErrorObject(error: unknown): number | undefined {
  if (!error || typeof error !== "object") {
    return undefined;
  }
  const value = (error as { statusCode?: unknown; status?: unknown }).statusCode ??
    (error as { statusCode?: unknown; status?: unknown }).status;
  return typeof value === "number" ? value : undefined;
}

function statusCodeFromMessage(message: string): number | undefined {
  const match = /\b(?:GitLab request failed|HTTP|status)\s*:?\s*([1-5][0-9]{2})\b/i.exec(message);
  return match ? Number(match[1]) : undefined;
}
