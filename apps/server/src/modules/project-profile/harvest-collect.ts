/**
 * Project profile harvest, phase 1 (docs/design/project-profile-design.md
 * §2.2.1, §2.2.3, §2.2.4, §2.2.9): everything the server gathers from GitLab
 * before an agent sees anything. Deterministic and token-free.
 *
 * - Source A: human review notes on MRs that ended after the cursor, with the
 *   code they were anchored to.
 * - Source B: how each finding the bot published on those MRs ended
 *   (`judgeFindingOutcome`); the rejected ones go to the agent.
 * - Source C: lines the bot committed (its `Co-authored-by` trailer) that a
 *   person rewrote or removed before the MR merged.
 *
 * The result is cut at MR boundaries (input token cap, 40-file blame budget)
 * so the cursor only ever moves to an MR that was processed in full.
 */
import type {
  GitLabBlameRange,
  GitLabCommit,
  GitLabFileDiff,
  GitLabMergeRequestDetails,
  GitLabMergeRequestDiscussion,
  GitLabMergeRequestNote,
  GitLabProject,
  GitLabTreeEntry,
} from "@ci-agent/gitlab";
import { isGitLabNotFoundError, isNonActionableMergeRequestFixNote } from "@ci-agent/gitlab";
import {
  estimateProfileTokens,
  parseAgentTranscript,
  type ProfileEvidenceKind,
  type ProfileHarvestStateRecord,
  type ProfileRule,
  type Task,
} from "@ci-agent/shared";

import type { AppConfig } from "../../config.ts";
import { judgeFindingOutcome, replyDisagrees } from "./outcome.ts";
import { addedLines, anchorChanged, extractResolutionDiff } from "./harvest-diff.ts";
import { citedSeqs, taskProfilePayload } from "./inject.ts";
import type { FindingOutcomeInput } from "../../project-profile.ts";
import { extractReviewCommentsWithDiagnostics, type ReviewComment } from "../../reporter.ts";
import type { TaskLogStore, TaskQueueStore } from "../../store.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Without a cursor, the first harvest looks back this far. */
export const PROFILE_HARVEST_INITIAL_WINDOW_DAYS = 30;
/** §2.2.9: blamed files per run, counted at MR boundaries. */
export const PROFILE_HARVEST_FILE_BUDGET = 40;
/** §2.2.4: one comment or reply handed to the agent. */
export const PROFILE_HARVEST_NOTE_MAX_CHARS = 1500;
/** §2.2.4: comments this short carry no convention. */
export const PROFILE_HARVEST_MIN_NOTE_CHARS = 15;
/** A cut listing is read on from its last `updated_at`, up to this many rounds of `maxPages` pages per state. */
const LIST_FOLLOW_ROUNDS = 10;
/** A run processes at most this many MRs whatever the token cap. */
const MAX_MERGE_REQUESTS_PER_RUN = 100;
/** Files read for ±10-line snippets in one run. */
const MAX_SNIPPET_FILES = 80;
/** Unique ref compares made for comment resolution diffs in one run. */
const MAX_COMMENT_COMPARES = 30;
const RESOLUTION_DIFF_MAX_CHARS = 1200;
const SNIPPET_RADIUS = 10;
const MAX_REWRITES_PER_MERGE_REQUEST = 20;
const MAX_REWRITE_LINES = 30;
const EXCERPT_CHARS = 500;
const REVIEW_TRIGGERS = new Set<Task["trigger"]>(["MR_ASSIGNED_REVIEW", "MR_UPDATED_REVIEW", "SLASH_REVIEW"]);
const REVIEW_COMMENT_KIND = "ci-agent:comment-kind=review";
const BOT_MARKER = "ci-agent:comment-kind";

/** The GitLab reads the harvest needs; `GitLabClient` has all of them. */
export interface ProfileHarvestGitLab {
  listEndedMergeRequests(
    projectId: number | string,
    options: { state: "merged" | "closed"; updatedAfter?: string; sort?: "asc" | "desc"; maxPages?: number; page?: number },
  ): Promise<{ items: GitLabMergeRequestDetails[]; truncated: boolean }>;
  listAllMergeRequestDiscussions(projectId: number | string, mergeRequestIid: number): Promise<GitLabMergeRequestDiscussion[]>;
  listMergeRequestCommits(projectId: number | string, mergeRequestIid: number, options?: { maxPages?: number }): Promise<GitLabCommit[]>;
  getCommitDiff(projectId: number | string, sha: string, options?: { maxPages?: number }): Promise<GitLabFileDiff[]>;
  getFileBlame(projectId: number | string, filePath: string, ref: string, range?: { start: number; end: number }): Promise<GitLabBlameRange[]>;
  compareRefs(projectId: number | string, from: string, to: string): Promise<{ diffs: GitLabFileDiff[] }>;
  getProjectFileRaw(projectId: number | string, filePath: string, ref: string): Promise<string>;
  listRepositoryTree(projectId: number | string, options: { ref: string; maxPages?: number }): Promise<{ items: GitLabTreeEntry[]; truncated: boolean }>;
  getProject(projectId: number | string): Promise<GitLabProject>;
}

// ---------------------------------------------------------------------------
// Ended MRs after the cursor (§2.2.3)
// ---------------------------------------------------------------------------

export interface EndedMergeRequest {
  iid: number;
  title: string;
  state: "merged" | "closed";
  /** `merged_at` / `closed_at`: the cursor's clock, never `updated_at`. */
  endedAt: string;
  webUrl?: string;
  /** The MR's last head: blame and the anchor mapping read it. */
  headSha?: string;
  /** GitLab's `user_notes_count`, when the list reported it. */
  notes?: number;
}

export interface HarvestCursor {
  at?: string;
  iid?: number;
}

export function isAfterCursor(item: { endedAt: string; iid: number }, cursor: HarvestCursor): boolean {
  if (!cursor.at) return true;
  const at = new Date(item.endedAt).getTime();
  const cursorAt = new Date(cursor.at).getTime();
  return at > cursorAt || (at === cursorAt && item.iid > (cursor.iid ?? 0));
}

export function compareEnded(a: { endedAt: string; iid: number }, b: { endedAt: string; iid: number }): number {
  return new Date(a.endedAt).getTime() - new Date(b.endedAt).getTime() || a.iid - b.iid;
}

/**
 * MRs merged or closed after the cursor (or, with none, in the last 30 days),
 * oldest first. `updated_after = cursor - 1 day` only narrows what GitLab
 * returns: an MR's `updated_at` is at or after the time it ended.
 */
export async function listEndedMergeRequestsAfter(
  gitlab: Pick<ProfileHarvestGitLab, "listEndedMergeRequests">,
  projectId: number,
  cursor: HarvestCursor,
  now: Date,
  options: { maxPages?: number; floor?: string } = {},
): Promise<{ items: EndedMergeRequest[]; truncated: boolean }> {
  // Without a cursor: the given floor (§2.2.12, where the backfill stopped) or 30 days back.
  const floor = cursor.at
    ? new Date(new Date(cursor.at).getTime() - DAY_MS)
    : options.floor ? new Date(options.floor) : new Date(now.getTime() - PROFILE_HARVEST_INITIAL_WINDOW_DAYS * DAY_MS);

  // A caller that caps the pages (the scheduler's one-page probe) gets what that cap reads.
  const followCuts = options.maxPages === undefined;
  const lists = await Promise.all((["merged", "closed"] as const).map(async (state) => {
    const updatedAfter = floor.toISOString();
    const pagesPerRound = options.maxPages ?? 20;
    const items: GitLabMergeRequestDetails[] = [];
    const seenIids = new Set<number>();
    for (let round = 0; ; round += 1) {
      const result = await gitlab.listEndedMergeRequests(projectId, {
        state,
        updatedAfter,
        maxPages: pagesPerRound,
        ...(round > 0 ? { page: round * pagesPerRound + 1 } : {}),
      });
      for (const raw of result.items) {
        if (typeof raw.iid === "number" && seenIids.has(raw.iid)) continue;
        if (typeof raw.iid === "number") seenIids.add(raw.iid);
        items.push(raw);
      }
      // GitLab returns the least recently updated first, and an MR can end long before its last update.
      // A cut list may hide one that ended before an MR already read, and the shared cursor would then
      // pass it for good: read on, page by page (timestamps can repeat in bulk updates), until the list
      // is complete.
      if (!followCuts || !result.truncated || result.items.length === 0 || round + 1 >= LIST_FOLLOW_ROUNDS) {
        return { state, items, truncated: result.truncated };
      }
    }
  }));
  const items: EndedMergeRequest[] = [];
  const seen = new Set<number>();
  for (const list of lists) {
    for (const raw of list.items) {
      const endedAt = list.state === "merged" ? raw.merged_at : raw.closed_at;
      if (typeof raw.iid !== "number" || !endedAt || seen.has(raw.iid)) continue;
      const item: EndedMergeRequest = {
        iid: raw.iid,
        title: raw.title ?? "",
        state: list.state,
        endedAt: new Date(endedAt).toISOString(),
        ...(raw.web_url ? { webUrl: raw.web_url } : {}),
        ...(raw.sha ? { headSha: raw.sha } : {}),
        ...(typeof raw.user_notes_count === "number" ? { notes: raw.user_notes_count } : {}),
      };
      const ended = new Date(item.endedAt).getTime();
      if (ended > now.getTime()) continue;
      // The backfill includes its upper edge. Only a real cursor splits same-time MRs by IID.
      if (cursor.at ? !isAfterCursor(item, cursor) : ended <= floor.getTime()) continue;
      seen.add(raw.iid);
      items.push(item);
    }
  }
  return { items: items.sort(compareEnded), truncated: lists.some((list) => list.truncated) };
}

// ---------------------------------------------------------------------------
// The input file (§2.2.9) and its evidence keys
// ---------------------------------------------------------------------------

export interface HarvestInputRule {
  seq: number;
  title: string;
  category: string;
  strength: string;
  status: string;
  globs: string[];
}

export interface HarvestComment {
  key: string;
  mergeRequestIid: number;
  author?: string;
  path?: string;
  line?: number;
  body: string;
  /** The anchored code, ±10 lines, `<line>: <text>` per line. */
  snippet?: string;
  /** Unified diff around the anchored line between the comment's commit and the merged head. */
  resolutionDiff?: string;
}

export interface HarvestRejectedFinding {
  key: string;
  mergeRequestIid: number;
  category?: string;
  severity?: string;
  path?: string;
  line?: number;
  title?: string;
  excerpt: string;
  /** How it was rejected: `resolved_unchanged` or `replied_disagree`. */
  signal: string;
  replies: string[];
}

export interface HarvestFixRewrite {
  key: string;
  mergeRequestIid: number;
  path: string;
  line: number;
  change: "rewritten" | "reverted";
  before: string;
  after?: string;
  author?: string;
}

export interface HarvestReplyToClassify {
  key: string;
  mergeRequestIid: number;
  finding: string;
  reply: string;
}

export interface HarvestInputFile {
  version: 1;
  project: { id: number; path: string };
  window: { from?: { at: string; iid: number }; to?: { at: string; iid: number }; mergeRequests: number[] };
  rules: HarvestInputRule[];
  comments: HarvestComment[];
  rejectedFindings: HarvestRejectedFinding[];
  fixRewrites: HarvestFixRewrite[];
  repliesToClassify: HarvestReplyToClassify[];
}

/** What an evidence key in the input stands for: the row phase 3 writes when the agent cites it. */
export interface HarvestEvidenceRef {
  kind: ProfileEvidenceKind;
  sourceKey: string;
  mergeRequestIid: number;
  url?: string;
  quote?: string;
  authorUsername?: string;
  observedAt: string;
}

/** A finding outcome whose reply waits for the agent's stance (phase 3 writes it). */
export interface PendingFindingOutcome {
  record: FindingOutcomeInput;
  replyKeys: string[];
}

export interface ProfileHarvestCollection {
  input: HarvestInputFile;
  evidence: Record<string, HarvestEvidenceRef>;
  /** Decided without the agent; written by phase 1. */
  outcomes: FindingOutcomeInput[];
  pending: PendingFindingOutcome[];
  /** The last MR processed in full: where the cursor moves on success. */
  cursor?: { at: string; iid: number };
  /** The input stopped short of the ended MRs (token cap, file budget, MR cap). */
  truncated: boolean;
  notes: string[];
  /** §2.2.12: how many entries of the given backfill list this run got through (read, skipped as empty, or gone). */
  consumed: number;
}

/** One MR of a backfill batch's list; `skipRead` = no notes and no bot review, processed without reading. */
export type BackfillListItem = EndedMergeRequest & { skipRead?: boolean };

/** The MR's own discussions answer 404: the MR is deleted. */
export class MergeRequestGoneError extends Error {
  constructor(mergeRequestIid: number, cause: unknown) {
    super(`!${mergeRequestIid} 已不存在：${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = "MergeRequestGoneError";
  }
}

/** The MR a run could not get past: a backfill records it as stuck (§2.2.12). */
export class HarvestMergeRequestReadError extends Error {
  readonly mergeRequestIid: number;

  constructor(mergeRequestIid: number, cause: unknown) {
    super(`读取 !${mergeRequestIid} 失败：${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = "HarvestMergeRequestReadError";
    this.mergeRequestIid = mergeRequestIid;
  }
}

export function harvestNeedsAgent(input: Pick<HarvestInputFile, "comments" | "rejectedFindings" | "fixRewrites" | "repliesToClassify">): boolean {
  return input.comments.length > 0 || input.rejectedFindings.length > 0 || input.fixRewrites.length > 0 || input.repliesToClassify.length > 0;
}

// ---------------------------------------------------------------------------
// Collection
// ---------------------------------------------------------------------------

export interface CollectProfileHarvestDeps {
  store: Pick<TaskQueueStore, "listTaskGroupTasks"> & Pick<TaskLogStore, "getLogs">;
  gitlab: ProfileHarvestGitLab;
  config: Pick<AppConfig, "botUsername" | "ignoredUsers" | "agentGitUserName" | "agentGitUserEmail">;
  log?: (message: string) => Promise<void> | void;
}

export interface CollectProfileHarvestInput {
  task: Pick<Task, "id" | "project">;
  state: Pick<ProfileHarvestStateRecord, "cursorAt" | "cursorIid" | "runInputTokenCap">;
  /** Every rule of the project (any status). */
  rules: readonly ProfileRule[];
  now: Date;
  /** Without a cursor, list MRs from here instead of 30 days back (§2.2.12). */
  floor?: string;
  /** §2.2.12: a backfill batch walks this list instead of listing MRs after the cursor. */
  backfill?: { mergeRequests: readonly BackfillListItem[] };
}

interface MergeRequestPart {
  comments: HarvestComment[];
  rejectedFindings: HarvestRejectedFinding[];
  fixRewrites: HarvestFixRewrite[];
  repliesToClassify: HarvestReplyToClassify[];
  evidence: Record<string, HarvestEvidenceRef>;
  outcomes: FindingOutcomeInput[];
  pending: PendingFindingOutcome[];
  /** Files blamed for source C. */
  files: number;
  notes: string[];
}

export async function collectProfileHarvest(
  deps: CollectProfileHarvestDeps,
  input: CollectProfileHarvestInput,
): Promise<ProfileHarvestCollection> {
  const { task, state, now } = input;
  const projectId = task.project.id;
  const rules: HarvestInputRule[] = input.rules
    .filter((rule) => rule.status === "active" || rule.status === "candidate")
    .map((rule) => ({ seq: rule.seq, title: rule.title, category: rule.category, strength: rule.strength, status: rule.status, globs: rule.pathGlobs }));
  const knownEvidenceUrls = new Set(input.rules.flatMap((rule) => rule.evidence.map((item) => item.url).filter((url): url is string => Boolean(url))));
  const collection: ProfileHarvestCollection = {
    input: {
      version: 1,
      project: { id: projectId, path: task.project.pathWithNamespace },
      window: {
        ...(state.cursorAt ? { from: { at: state.cursorAt, iid: state.cursorIid ?? 0 } } : {}),
        mergeRequests: [],
      },
      rules,
      comments: [],
      rejectedFindings: [],
      fixRewrites: [],
      repliesToClassify: [],
    },
    evidence: {},
    outcomes: [],
    pending: [],
    truncated: false,
    notes: [],
    consumed: 0,
  };
  const ended: { items: readonly BackfillListItem[]; truncated: boolean } = input.backfill
    ? { items: input.backfill.mergeRequests, truncated: false }
    : await listEndedMergeRequestsAfter(deps.gitlab, projectId, { at: state.cursorAt, iid: state.cursorIid }, now, input.floor ? { floor: input.floor } : {});
  if (ended.truncated) collection.notes.push("结束的 MR 太多，GitLab 列表只读了一部分；本轮只处理读到的部分");
  const context: CollectContext = {
    deps,
    projectId,
    projectWebUrl: task.project.webUrl,
    harvestTaskId: task.id,
    knownEvidenceUrls,
    snippetFiles: new Map(),
    compares: new Map(),
  };
  const cap = state.runInputTokenCap;
  let usedTokens = estimateProfileTokens(JSON.stringify(rules));
  let usedFiles = 0;
  let processed = 0;
  for (const mergeRequest of ended.items) {
    if (processed >= MAX_MERGE_REQUESTS_PER_RUN) {
      collection.truncated = true;
      collection.notes.push(`本轮最多处理 ${MAX_MERGE_REQUESTS_PER_RUN} 个 MR，其余留给下一轮`);
      break;
    }
    if (mergeRequest.skipRead) {
      // §2.2.12: no notes and never reviewed by the bot: nothing to read, nothing to judge.
      collection.consumed += 1;
      continue;
    }
    let part: MergeRequestPart;
    try {
      part = await collectMergeRequest(context, mergeRequest);
    } catch (error) {
      if (input.backfill && error instanceof MergeRequestGoneError) {
        // §2.2.12: the MR itself is deleted (its discussions answer 404); holding the backfill on it would
        // stall it forever. A 404 on anything inside it (a commit, a file) is a read failure like any other.
        collection.notes.push(`!${mergeRequest.iid} 已不存在（404），跳过`);
        collection.consumed += 1;
        continue;
      }
      // An unreadable MR is unknown, never empty: stop before it so the cursor
      // only passes MRs read in full. As the first MR, the run fails and retries.
      // MRs passed over before it (empty, gone) still count: the cursor moves up to it.
      if (collection.consumed === 0) throw new HarvestMergeRequestReadError(mergeRequest.iid, error);
      collection.truncated = true;
      collection.notes.push(`读取 !${mergeRequest.iid} 失败（${error instanceof Error ? error.message : String(error)}），它及之后的 MR 留给下一轮`);
      break;
    }
    const tokens = estimateProfileTokens(JSON.stringify([part.comments, part.rejectedFindings, part.fixRewrites, part.repliesToClassify]));
    if (processed > 0 && (usedTokens + tokens > cap || usedFiles + part.files > PROFILE_HARVEST_FILE_BUDGET)) {
      collection.truncated = true;
      collection.notes.push(usedTokens + tokens > cap
        ? `输入达到单次上限（约 ${cap} token），!${mergeRequest.iid} 及之后的 MR 留给下一轮`
        : `blame 文件预算（${PROFILE_HARVEST_FILE_BUDGET} 个）用完，!${mergeRequest.iid} 及之后的 MR 留给下一轮`);
      break;
    }
    if (usedTokens + tokens > cap) {
      // The first MR alone is over the cap: keep what fits so the cursor can still move past it.
      trimToTokens(part, cap - usedTokens);
      part.notes.push(`!${mergeRequest.iid} 的内容超过单次输入上限，只交给 agent 其中一部分`);
    }
    usedTokens += estimateProfileTokens(JSON.stringify([part.comments, part.rejectedFindings, part.fixRewrites, part.repliesToClassify]));
    usedFiles += part.files;
    processed += 1;
    collection.consumed += 1;
    mergePart(collection, part);
    collection.input.window.mergeRequests.push(mergeRequest.iid);
    collection.cursor = { at: mergeRequest.endedAt, iid: mergeRequest.iid };
  }
  if (collection.cursor) collection.input.window.to = collection.cursor;
  return collection;
}

interface CollectContext {
  deps: CollectProfileHarvestDeps;
  projectId: number;
  projectWebUrl?: string;
  harvestTaskId: string;
  knownEvidenceUrls: Set<string>;
  /** `<ref>\u0000<path>` → the file's lines; null = unreadable. */
  snippetFiles: Map<string, string[] | null>;
  /** `<from>..<to>` → the compare's files; null = unavailable. */
  compares: Map<string, GitLabFileDiff[] | null>;
}

function mergePart(collection: ProfileHarvestCollection, part: MergeRequestPart): void {
  collection.input.comments.push(...part.comments);
  collection.input.rejectedFindings.push(...part.rejectedFindings);
  collection.input.fixRewrites.push(...part.fixRewrites);
  collection.input.repliesToClassify.push(...part.repliesToClassify);
  Object.assign(collection.evidence, part.evidence);
  collection.outcomes.push(...part.outcomes);
  collection.pending.push(...part.pending);
  collection.notes.push(...part.notes);
}

/**
 * Drops the bulkiest items from the end until the part fits. Outcomes stay:
 * judging costs no tokens. A dropped reply's finding is then judged without it.
 */
function trimToTokens(part: MergeRequestPart, budget: number): void {
  const size = () => estimateProfileTokens(JSON.stringify([part.comments, part.rejectedFindings, part.fixRewrites, part.repliesToClassify]));
  const lists = [part.comments, part.fixRewrites, part.rejectedFindings, part.repliesToClassify] as unknown[][];
  while (size() > budget && lists.some((list) => list.length > 0)) {
    const longest = lists.reduce((a, b) => (b.length > a.length ? b : a));
    longest.pop();
  }
  const kept = new Set(part.repliesToClassify.map((item) => item.key));
  for (const pending of part.pending.splice(0)) {
    const replyKeys = pending.replyKeys.filter((key) => kept.has(key));
    if (replyKeys.length > 0) part.pending.push({ ...pending, replyKeys });
    else part.outcomes.push(pending.record);
  }
}

async function collectMergeRequest(context: CollectContext, mergeRequest: EndedMergeRequest): Promise<MergeRequestPart> {
  const { deps, projectId } = context;
  const part: MergeRequestPart = {
    comments: [],
    rejectedFindings: [],
    fixRewrites: [],
    repliesToClassify: [],
    evidence: {},
    outcomes: [],
    pending: [],
    files: 0,
    notes: [],
  };
  const discussions = await deps.gitlab.listAllMergeRequestDiscussions(projectId, mergeRequest.iid).catch((error: unknown) => {
    throw isGitLabNotFoundError(error) ? new MergeRequestGoneError(mergeRequest.iid, error) : error;
  });
  const reviewDiscussions = discussions.filter((discussion) => isBotReviewDiscussion(discussion, deps.config.botUsername));
  const reviewIds = new Set(reviewDiscussions.map((discussion) => String(discussion.id)));
  await collectFindingOutcomes(context, mergeRequest, reviewDiscussions, part);
  await collectComments(context, mergeRequest, discussions.filter((discussion) => !reviewIds.has(String(discussion.id))), part);
  if (mergeRequest.state === "merged") await collectFixRewrites(context, mergeRequest, part);
  return part;
}

// ---- helpers on notes ----

function noteBody(note: GitLabMergeRequestNote): string {
  return String(note.body ?? note.note ?? "");
}

function isBotReviewDiscussion(discussion: GitLabMergeRequestDiscussion, botUsername: string): boolean {
  const first = discussion.notes?.[0];
  return Boolean(first && first.author?.username === botUsername && noteBody(first).includes(REVIEW_COMMENT_KIND));
}

function isHumanNote(note: GitLabMergeRequestNote, config: CollectProfileHarvestDeps["config"]): boolean {
  const author = note.author?.username;
  if (note.system || !author || author === config.botUsername || config.ignoredUsers.includes(author)) return false;
  return !noteBody(note).includes(BOT_MARKER);
}

function charCount(text: string): number {
  return [...text].length;
}

function clip(text: string, max: number): string {
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, max).join("")}…（已截断）`;
}

const TRIVIAL_NOTE = /^(?:lgtm|looks good(?: to me)?|\+1|ok(?:ay)?|thanks?|thx|nice|done|fixed|已改|已修改|已修复|改了|好的|收到|谢谢|同意|ok了)[\s!！.。~～]*$/iu;
const EMOJI_ONLY = /^(?:[\p{Extended_Pictographic}\p{Emoji_Component}\s]|:[a-z0-9_+-]+:)+$/u;

/** §2.2.4 pre-filter: short, emoji-only or 「LGTM」 notes carry no convention. */
export function isTrivialNote(body: string): boolean {
  const text = body.trim();
  return charCount(text) <= PROFILE_HARVEST_MIN_NOTE_CHARS || TRIVIAL_NOTE.test(text) || EMOJI_ONLY.test(text);
}

function noteUrl(mergeRequest: EndedMergeRequest, noteId: number | string): string | undefined {
  return mergeRequest.webUrl ? `${mergeRequest.webUrl}#note_${noteId}` : undefined;
}

// ---- source B ----

async function collectFindingOutcomes(
  context: CollectContext,
  mergeRequest: EndedMergeRequest,
  discussions: GitLabMergeRequestDiscussion[],
  part: MergeRequestPart,
): Promise<void> {
  const { deps, projectId } = context;
  if (discussions.length === 0) return;
  const tasks = (await deps.store.listTaskGroupTasks(`mr:${projectId}:${mergeRequest.iid}`))
    .filter((task) => REVIEW_TRIGGERS.has(task.trigger) && (task.status === "COMPLETED" || task.status === "COMPLETED_WITH_POLICY_VIOLATION"))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const used = new Set<string>();
  for (const review of tasks) {
    const own = discussions.filter((discussion) => !used.has(String(discussion.id)) && noteBody(discussion.notes![0]!).includes(review.id));
    if (own.length === 0) continue;
    const logs = await deps.store.getLogs(review.id);
    const findings = extractReviewCommentsWithDiagnostics(parseAgentTranscript(logs), true).comments;
    const injected = taskProfilePayload(review.payload)?.seqs ?? [];
    for (const [findingIndex, finding] of findings.entries()) {
      const discussion = matchDiscussion(own, finding, used);
      if (!discussion) continue;
      used.add(String(discussion.id));
      const first = discussion.notes![0]!;
      const replies = (discussion.notes ?? []).slice(1).filter((note) => isHumanNote(note, deps.config));
      const replyTexts = replies.map((note) => noteBody(note).trim());
      const anchor = finding.location ? await findingAnchorChanged(context, review.headSha, mergeRequest.headSha, finding.location) : undefined;
      const judgement = judgeFindingOutcome({
        resolved: first.resolved === true,
        ...(anchor !== undefined ? { anchorChanged: anchor } : {}),
        replies: replyTexts,
      });
      const outcomeKey = `outcome:${review.id}:${findingIndex}`;
      const excerpt = clip([finding.title, finding.body].filter(Boolean).join("\n"), EXCERPT_CHARS);
      const seqs = citedSeqs(finding.profileRuleIds, injected);
      const record: FindingOutcomeInput = {
        projectId,
        mergeRequestIid: mergeRequest.iid,
        reviewTaskId: review.id,
        findingIndex,
        discussionId: String(discussion.id),
        ...(finding.category ? { category: finding.category } : {}),
        ...(finding.severity ? { severity: finding.severity } : {}),
        ...(finding.location ? { path: finding.location.path, line: finding.location.line } : {}),
        excerpt,
        ...(seqs.length > 0 ? { ruleSeqs: seqs } : {}),
        outcome: judgement.outcome,
        signal: judgement.signal,
        decidedAt: mergeRequest.endedAt,
        harvestTaskId: context.harvestTaskId,
      };
      const url = noteUrl(mergeRequest, first.id);
      if (judgement.outcome === "ignored") {
        // §2.2.9: a reply the phrases did not match, long enough to mean something, goes to the agent.
        const unclear = replies.filter((note) => charCount(noteBody(note).trim()) >= PROFILE_HARVEST_MIN_NOTE_CHARS && !replyDisagrees(noteBody(note)));
        if (unclear.length > 0) {
          const replyKeys: string[] = [];
          for (const note of unclear) {
            const key = `note:${mergeRequest.iid}:${note.id}`;
            replyKeys.push(key);
            part.repliesToClassify.push({
              key,
              mergeRequestIid: mergeRequest.iid,
              finding: clip(excerpt, 300),
              reply: clip(noteBody(note).trim(), PROFILE_HARVEST_NOTE_MAX_CHARS),
            });
            const replyUrl = noteUrl(mergeRequest, note.id);
            part.evidence[key] = {
              kind: "mr_note",
              sourceKey: key,
              mergeRequestIid: mergeRequest.iid,
              ...(replyUrl ? { url: replyUrl } : {}),
              quote: clip(noteBody(note).trim(), EXCERPT_CHARS),
              ...(note.author?.username ? { authorUsername: note.author.username } : {}),
              observedAt: note.created_at ? new Date(note.created_at).toISOString() : mergeRequest.endedAt,
            };
          }
          part.pending.push({ record, replyKeys });
          continue;
        }
      }
      part.outcomes.push(record);
      if (judgement.outcome === "rejected") {
        part.rejectedFindings.push({
          key: outcomeKey,
          mergeRequestIid: mergeRequest.iid,
          ...(finding.category ? { category: finding.category } : {}),
          ...(finding.severity ? { severity: finding.severity } : {}),
          ...(finding.location ? { path: finding.location.path, line: finding.location.line } : {}),
          ...(finding.title ? { title: finding.title } : {}),
          excerpt,
          signal: judgement.signal,
          replies: replyTexts.slice(0, 3).map((text) => clip(text, EXCERPT_CHARS)),
        });
        part.evidence[outcomeKey] = {
          kind: "finding_outcome",
          sourceKey: outcomeKey,
          mergeRequestIid: mergeRequest.iid,
          ...(url ? { url } : {}),
          quote: excerpt,
          observedAt: mergeRequest.endedAt,
        };
      }
    }
  }
}

/** The discussion a finding was published in: same review task, its body carries the finding's body. */
function matchDiscussion(
  discussions: GitLabMergeRequestDiscussion[],
  finding: ReviewComment,
  used: ReadonlySet<string>,
): GitLabMergeRequestDiscussion | undefined {
  const normalize = (text: string) => text.replace(/\s+/g, " ").trim();
  const needle = normalize(finding.body).slice(0, 200);
  if (!needle) return undefined;
  return discussions.find((discussion) => !used.has(String(discussion.id)) && normalize(noteBody(discussion.notes![0]!)).includes(needle));
}

async function findingAnchorChanged(
  context: CollectContext,
  reviewHead: string | undefined,
  finalHead: string | undefined,
  location: { path: string; line: number },
): Promise<boolean | undefined> {
  if (!reviewHead || !finalHead) return undefined;
  if (reviewHead === finalHead) return false;
  const key = `${reviewHead}..${finalHead}`;
  if (!context.compares.has(key)) {
    const diffs = await context.deps.gitlab.compareRefs(context.projectId, reviewHead, finalHead)
      .then((result) => result.diffs, () => null);
    context.compares.set(key, diffs);
  }
  const diffs = context.compares.get(key);
  return diffs ? anchorChanged(diffs, location.path, location.line) : undefined;
}

// ---- source A ----

async function collectComments(
  context: CollectContext,
  mergeRequest: EndedMergeRequest,
  discussions: GitLabMergeRequestDiscussion[],
  part: MergeRequestPart,
): Promise<void> {
  const { deps } = context;
  for (const discussion of discussions) {
    let attachedResolution = false;
    for (const note of discussion.notes ?? []) {
      if (!isHumanNote(note, deps.config)) continue;
      const body = noteBody(note).trim();
      if (isNonActionableMergeRequestFixNote(body) || isTrivialNote(body)) continue;
      const url = noteUrl(mergeRequest, note.id);
      // §2.2.4: a note an existing rule already cites is not news.
      if (url && context.knownEvidenceUrls.has(url)) continue;
      const key = `note:${mergeRequest.iid}:${note.id}`;
      const position = note.position;
      const deleted = position?.new_line == null && position?.old_line != null;
      const path = deleted ? position.old_path : position?.new_path ?? position?.old_path;
      const line = position?.new_line ?? position?.old_line ?? undefined;
      const ref = deleted ? position.base_sha : position?.head_sha ?? mergeRequest.headSha;
      const snippet = path && typeof line === "number" && ref ? await readSnippet(context, path, ref, line) : undefined;
      let resolutionDiff: string | undefined;
      if (
        !attachedResolution
        && !deleted
        && mergeRequest.state === "merged"
        && path
        && typeof line === "number"
        && note.position?.head_sha
        && mergeRequest.headSha
        && note.position.head_sha !== mergeRequest.headSha
      ) {
        resolutionDiff = await readCommentResolutionDiff(context, note.position.head_sha, mergeRequest.headSha, path, line);
        if (resolutionDiff) attachedResolution = true;
      }
      part.comments.push({
        key,
        mergeRequestIid: mergeRequest.iid,
        ...(note.author?.username ? { author: note.author.username } : {}),
        ...(path ? { path } : {}),
        ...(typeof line === "number" ? { line } : {}),
        body: clip(body, PROFILE_HARVEST_NOTE_MAX_CHARS),
        ...(snippet ? { snippet } : {}),
        ...(resolutionDiff ? { resolutionDiff } : {}),
      });
      part.evidence[key] = {
        kind: "mr_note",
        sourceKey: key,
        mergeRequestIid: mergeRequest.iid,
        ...(url ? { url } : {}),
        quote: clip(body, EXCERPT_CHARS),
        ...(note.author?.username ? { authorUsername: note.author.username } : {}),
        observedAt: note.created_at ? new Date(note.created_at).toISOString() : mergeRequest.endedAt,
      };
    }
  }
}

async function readCommentResolutionDiff(
  context: CollectContext,
  commentHead: string,
  finalHead: string,
  path: string,
  line: number,
): Promise<string | undefined> {
  const key = `${commentHead}..${finalHead}`;
  if (!context.compares.has(key)) {
    if (context.compares.size >= MAX_COMMENT_COMPARES) return undefined;
    const diffs = await context.deps.gitlab.compareRefs(context.projectId, commentHead, finalHead)
      .then((result) => result.diffs, () => null);
    context.compares.set(key, diffs);
  }
  const diffs = context.compares.get(key);
  if (!diffs) return undefined;
  const diff = extractResolutionDiff(diffs, path, line);
  return diff ? clip(diff, RESOLUTION_DIFF_MAX_CHARS) : undefined;
}

async function readSnippet(context: CollectContext, path: string, ref: string, line: number): Promise<string | undefined> {
  const key = `${ref}\u0000${path}`;
  if (!context.snippetFiles.has(key)) {
    if (context.snippetFiles.size >= MAX_SNIPPET_FILES) return undefined;
    const lines = await context.deps.gitlab.getProjectFileRaw(context.projectId, path, ref)
      .then((text) => text.split("\n"), () => null);
    context.snippetFiles.set(key, lines);
  }
  const lines = context.snippetFiles.get(key);
  if (!lines || line < 1 || line > lines.length) return undefined;
  const start = Math.max(1, line - SNIPPET_RADIUS);
  const end = Math.min(lines.length, line + SNIPPET_RADIUS);
  return lines.slice(start - 1, end).map((text, index) => `${start + index}: ${text}`).join("\n");
}

// ---- source C ----

/** The bot's commits carry `Co-authored-by: <bot name> <<bot email>>` (workspace.ts attribution hook). */
export function isBotCommit(commit: Pick<GitLabCommit, "message">, bot: { name: string; email: string }): boolean {
  const trailers = (commit.message ?? "").match(/^co-authored-by:.*$/gim) ?? [];
  const email = bot.email.toLowerCase();
  const name = bot.name.toLowerCase();
  return trailers.some((line) => {
    const lower = line.toLowerCase();
    return (email !== "" && lower.includes(`<${email}>`)) || (name !== "" && lower.includes(`: ${name} <`));
  });
}

interface BotRun {
  sha: string;
  path: string;
  firstLine: number;
  lines: string[];
  before?: string;
}

async function collectFixRewrites(context: CollectContext, mergeRequest: EndedMergeRequest, part: MergeRequestPart): Promise<void> {
  const { deps, projectId } = context;
  if (!mergeRequest.headSha) return;
  const commits = await deps.gitlab.listMergeRequestCommits(projectId, mergeRequest.iid);
  const bot = { name: deps.config.agentGitUserName, email: deps.config.agentGitUserEmail };
  const botShas = new Set(commits.filter((commit) => isBotCommit(commit, bot)).map((commit) => commit.id));
  if (botShas.size === 0) return;
  const humanCommits = new Map(commits.filter((commit) => !botShas.has(commit.id)).map((commit) => [commit.id, commit]));
  if (humanCommits.size === 0) return;
  // The bot's added lines, grouped into runs of consecutive lines per commit and file.
  const runsByFile = new Map<string, BotRun[]>();
  for (const sha of botShas) {
    // A failed read propagates: an empty diff would hide the bot's lines, not prove there were none.
    const diffs = await deps.gitlab.getCommitDiff(projectId, sha);
    for (const file of diffs) {
      if (file.deleted_file || !file.diff) continue;
      const runs = runsByFile.get(file.new_path) ?? [];
      let current: BotRun | undefined;
      for (const added of addedLines(file.diff)) {
        if (current && added.line === current.firstLine + current.lines.length) {
          current.lines.push(added.text);
        } else {
          current = { sha, path: file.new_path, firstLine: added.line, lines: [added.text], ...(added.before !== undefined ? { before: added.before } : {}) };
          runs.push(current);
        }
      }
      if (runs.length > 0) runsByFile.set(file.new_path, runs);
    }
  }
  const files = [...runsByFile.entries()]
    .map(([path, runs]) => ({ path, runs, added: runs.reduce((sum, run) => sum + run.lines.length, 0) }))
    .sort((a, b) => b.added - a.added || a.path.localeCompare(b.path));
  if (files.length > PROFILE_HARVEST_FILE_BUDGET) {
    part.notes.push(`!${mergeRequest.iid} 有 ${files.length - PROFILE_HARVEST_FILE_BUDGET} 个文件超出预算未分析`);
  }
  const analysed = files.slice(0, PROFILE_HARVEST_FILE_BUDGET);
  part.files = analysed.length;
  for (const file of analysed) {
    if (part.fixRewrites.length >= MAX_REWRITES_PER_MERGE_REQUEST) break;
    // One blame per file, at the MR's last head: unlike a squash commit it keeps who wrote each line.
    // Only a 404 (the file is gone at the head) means the bot's lines were removed; any other
    // failure is unknown and must not turn into 「被回退」 evidence, so it propagates.
    const blame = await deps.gitlab.getFileBlame(projectId, file.path, mergeRequest.headSha).catch((error: unknown) => {
      if (isGitLabNotFoundError(error)) return undefined;
      throw error;
    });
    const head = blame ? blame.flatMap((range) => range.lines.map((text) => ({ text, sha: range.commit.id, author: range.commit.author_name }))) : [];
    const surviving = new Map<string, number>();
    for (const line of head) {
      if (botShas.has(line.sha)) surviving.set(line.text.trim(), (surviving.get(line.text.trim()) ?? 0) + 1);
    }
    for (const run of file.runs) {
      if (part.fixRewrites.length >= MAX_REWRITES_PER_MERGE_REQUEST) break;
      const missing = run.lines.filter((text) => {
        const key = text.trim();
        if (key === "") return false;
        const left = surviving.get(key) ?? 0;
        if (left > 0) {
          surviving.set(key, left - 1);
          return false;
        }
        return true;
      });
      if (missing.length === 0) continue;
      const after = blame ? humanLinesAfter(head, run.before, humanCommits) : undefined;
      const key = `fix:${run.sha.slice(0, 8)}:${file.path}:${run.firstLine}`;
      const before = run.lines.slice(0, MAX_REWRITE_LINES).join("\n");
      const change = after && after.lines.length > 0 ? "rewritten" as const : "reverted" as const;
      part.fixRewrites.push({
        key,
        mergeRequestIid: mergeRequest.iid,
        path: file.path,
        line: run.firstLine,
        change,
        before,
        ...(change === "rewritten" ? { after: after!.lines.join("\n") } : {}),
        ...(after?.author ? { author: after.author } : {}),
      });
      const url = context.projectWebUrl ? `${context.projectWebUrl}/-/commit/${run.sha}` : mergeRequest.webUrl;
      part.evidence[key] = {
        kind: "fix_rewrite",
        sourceKey: key,
        mergeRequestIid: mergeRequest.iid,
        ...(url ? { url } : {}),
        quote: clip(change === "rewritten" ? `${before}\n→\n${after!.lines.join("\n")}` : `${before}\n→（已删除）`, EXCERPT_CHARS),
        ...(after?.author ? { authorUsername: after.author } : {}),
        observedAt: mergeRequest.endedAt,
      };
    }
  }
}

/**
 * What replaced a bot run at the head: the lines right after the run's
 * preceding context line that people's MR commits wrote. Undefined when the
 * context line is gone too.
 */
function humanLinesAfter(
  head: ReadonlyArray<{ text: string; sha: string; author?: string }>,
  before: string | undefined,
  humanCommits: ReadonlyMap<string, GitLabCommit>,
): { lines: string[]; author?: string } | undefined {
  if (before === undefined) return undefined;
  const anchor = head.findIndex((line) => line.text.trim() === before.trim() && before.trim() !== "");
  if (anchor < 0) return undefined;
  const lines: string[] = [];
  let author: string | undefined;
  for (const line of head.slice(anchor + 1)) {
    const commit = humanCommits.get(line.sha);
    if (!commit || lines.length >= MAX_REWRITE_LINES) break;
    author ??= commit.author_name ?? line.author;
    lines.push(line.text);
  }
  return { lines, ...(author ? { author } : {}) };
}
