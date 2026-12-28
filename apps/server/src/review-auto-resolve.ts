import {
  parseAgentTranscript,
  reviewPayloadTextOf,
  type AgentLog,
  type GitLabContextSnapshot,
  type ReviewAutoResolveLock,
  type ReviewViewDecision,
  type ReviewViewSystemMode,
  type Task,
} from "@ci-agent/shared";

import { hasReviewFixInstruction } from "./gitlab-context.ts";
import { extractFencedJsonBlocks } from "./json-extraction.ts";
import { projectGroupChain, resolveReviewView } from "./scope-resolution.ts";
import type { PreferenceSettingsStore } from "./store.ts";

/**
 * Auto-resolve of the bot's own review threads on a new commit.
 *
 * When the source branch head changes, the `MR_UPDATED_REVIEW` re-review is
 * handed every review thread the bot opened that is still unresolved, with the
 * replies in it. The agent checks each against the current checkout and lists
 * the threads it verified fixed (`resolvedDiscussions`), leaving out any whose
 * replies decline the fix or dispute it. After the review is written back, the
 * server re-reads each listed thread and resolves it — with a reply carrying
 * the agent's evidence — only when it is still unresolved and nobody has
 * replied since the review started. Threads already resolved are never
 * candidates.
 *
 * Switched like the review view (system → group → project), off by default.
 */

/** Payload key on a re-review that was handed open threads: the candidates and the notes each had. */
export const REVIEW_AUTO_RESOLVE_PAYLOAD_KEY = "reviewAutoResolve";

/** The hidden marker `formatReviewCommentDiscussion` opens every review thread with. */
export const REVIEW_COMMENT_MARKER = "<!-- ci-agent:comment-kind=review";
/** The marker on the reply posted when a thread is auto-resolved. */
export const AUTO_RESOLVE_REPLY_MARKER = "<!-- ci-agent:comment-kind=auto-resolve -->";

export const MAX_AUTO_RESOLVE_CANDIDATES = 30;
const MAX_FINDING_CHARS = 1_500;
const MAX_REPLY_CHARS = 600;
const MAX_EVIDENCE_CHARS = 2_000;

// ---------------------------------------------------------------------------
// The switch
// ---------------------------------------------------------------------------

type SettingsStore = Pick<PreferenceSettingsStore, "getSystemSettings" | "listGroupSettings" | "getProjectSettings">;

/** The nearest explicit project / group choice wins; a system `disabled` outranks them. */
export async function decideReviewAutoResolve(
  store: SettingsStore,
  project: { id: number; pathWithNamespace: string },
): Promise<ReviewViewDecision> {
  const [system, own, groups] = await Promise.all([
    store.getSystemSettings(),
    store.getProjectSettings(project.id),
    store.listGroupSettings(projectGroupChain(project.pathWithNamespace)),
  ]);
  return resolveReviewView({
    deploymentEnabled: true,
    systemMode: system.reviewAutoResolveMode,
    project: { projectId: project.id, mode: own.reviewAutoResolveMode },
    groups: groups.map((group) => ({ groupPath: group.groupPath, mode: group.reviewAutoResolveMode })),
  });
}

export function reviewAutoResolveLock(systemMode: ReviewViewSystemMode): ReviewAutoResolveLock | null {
  return systemMode === "disabled" ? "system" : null;
}

// ---------------------------------------------------------------------------
// Candidates
// ---------------------------------------------------------------------------

export interface AutoResolveNoteLike {
  id: number | string;
  internal?: boolean;
  confidential?: boolean;
  body?: string;
  note?: string;
  system?: boolean;
  resolvable?: boolean;
  resolved?: boolean;
  author?: { username?: string };
  position?: { new_path?: string; new_line?: number | null; old_path?: string; old_line?: number | null };
}

export interface AutoResolveDiscussionLike {
  id: number | string;
  notes?: AutoResolveNoteLike[];
}

export interface ReviewAutoResolveCandidate {
  discussionId: string;
  /** Every non-system note of the thread when it was read: a later one means somebody replied since. */
  noteIds: string[];
  path?: string;
  line?: number;
  finding: string;
  replies: Array<{ author: string; fromBot: boolean; body: string }>;
}

/** What the re-review records on its payload, for the writeback to check against. */
export interface ReviewAutoResolveMarker {
  headSha?: string;
  candidates: Array<{ discussionId: string; noteIds: string[] }>;
}

function noteText(note: AutoResolveNoteLike): string {
  return note.body ?? note.note ?? "";
}

function truncate(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

/** The finding as a reader sees it: without the hidden marker and the task link. */
function findingText(body: string): string {
  return body
    .split("\n")
    .filter((line) => !line.startsWith("<!-- ci-agent:") && !/^\[完整任务记录\]\(.*\)$/u.test(line.trim()))
    .join("\n")
    .trim();
}

/**
 * The bot's review threads still open: opened by the bot with the review
 * marker (a human pasting the marker does not count), resolvable, and not
 * resolved. Replies come along so the agent can tell a declined fix apart.
 */
export function reviewAutoResolveCandidates(
  discussions: readonly AutoResolveDiscussionLike[],
  botUsername: string,
  snapshot?: GitLabContextSnapshot,
): ReviewAutoResolveCandidate[] {
  const candidates: ReviewAutoResolveCandidate[] = [];
  for (const discussion of discussions) {
    const notes = (discussion.notes ?? []).filter((note) => !note.system);
    const first = notes[0];
    if (!first || first.author?.username !== botUsername) continue;
    if (!noteText(first).includes(REVIEW_COMMENT_MARKER)) continue;
    if (first.resolvable !== true || notes.some((note) => note.resolved === true)) continue;
    // This independent read must neither introduce unverified decisions nor hide an objection.
    const thread = snapshot?.selector === "mr-review"
      ? snapshot.discussions.find(group => String(group.id) === String(discussion.id) && !group.rootOmitted) : undefined;
    if (notes.some(note => note.internal || note.confidential ||
      (hasReviewFixInstruction(noteText(note)) && !thread?.notes.some(saved =>
        saved.verifiedFix && String(saved.id) === String(note.id) && saved.body === noteText(note))))) continue;
    const path = first.position?.new_path ?? first.position?.old_path;
    const line = first.position?.new_line ?? first.position?.old_line ?? undefined;
    candidates.push({
      discussionId: String(discussion.id),
      noteIds: notes.map((note) => String(note.id)),
      ...(path ? { path } : {}),
      ...(typeof line === "number" ? { line } : {}),
      finding: truncate(findingText(noteText(first)), MAX_FINDING_CHARS),
      replies: notes.slice(1).map((note) => ({
        author: note.author?.username ?? "unknown",
        fromBot: note.author?.username === botUsername,
        body: truncate(findingText(noteText(note)), MAX_REPLY_CHARS),
      })),
    });
    if (candidates.length >= MAX_AUTO_RESOLVE_CANDIDATES) break;
  }
  return candidates;
}

export function reviewAutoResolveMarkerOf(payload: unknown): ReviewAutoResolveMarker | undefined {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const marker = (payload as Record<string, unknown>)[REVIEW_AUTO_RESOLVE_PAYLOAD_KEY];
  if (!marker || typeof marker !== "object" || Array.isArray(marker)) return undefined;
  const raw = (marker as Record<string, unknown>)["candidates"];
  if (!Array.isArray(raw)) return undefined;
  const candidates = raw.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const discussionId = (entry as Record<string, unknown>)["discussionId"];
    const noteIds = (entry as Record<string, unknown>)["noteIds"];
    if (typeof discussionId !== "string" || !Array.isArray(noteIds)) return [];
    return [{ discussionId, noteIds: noteIds.filter((id): id is string => typeof id === "string") }];
  });
  const headSha = (marker as Record<string, unknown>)["headSha"];
  return { ...(typeof headSha === "string" ? { headSha } : {}), candidates };
}

export function reviewAutoResolveMarker(task: Pick<Task, "headSha">, candidates: readonly ReviewAutoResolveCandidate[]): ReviewAutoResolveMarker {
  return {
    ...(task.headSha ? { headSha: task.headSha } : {}),
    candidates: candidates.map(({ discussionId, noteIds }) => ({ discussionId, noteIds })),
  };
}

// ---------------------------------------------------------------------------
// Prompt
// ---------------------------------------------------------------------------

/** The prompt block for the re-review (English, as the rest of the prompt). */
export function reviewAutoResolveStatement(candidates: readonly ReviewAutoResolveCandidate[]): string {
  const threads = candidates.map((candidate) => {
    const where = candidate.path ? ` (${candidate.path}${candidate.line ? `:${candidate.line}` : ""})` : " (general MR thread)";
    const replies = candidate.replies.map((reply) =>
      `  - reply by ${reply.author}${reply.fromBot ? " (CI Agent)" : ""}: ${reply.body.replace(/\n+/gu, " ")}`);
    return [
      `- discussionId ${candidate.discussionId}${where}`,
      ...candidate.finding.split("\n").map((line) => `  > ${line}`),
      ...(replies.length > 0 ? replies : ["  - no replies"]),
    ].join("\n");
  });
  return [
    "Open review threads: CI Agent raised these findings on earlier commits and they are still unresolved. For each one, verify on the current checkout whether the problem is actually fixed: read the code it points at (it may have moved) and every place the finding names, and do not infer a fix from the commit message or from the code having changed.",
    ...threads,
    [
      "Add a top-level `resolvedDiscussions` array to the review JSON, next to `changeSummary` and `comments`: `\"resolvedDiscussions\":[{\"discussionId\":\"<id from the list above>\",\"evidence\":\"file, line and fix in the current checkout\"}]`.",
      "List a thread only when both hold: you confirmed on the current checkout that the problem no longer exists, and no reply in it says the author will not fix it, disputes the finding, or asks to keep it open.",
      "When in doubt, or when the fix is partial, leave the thread out; it stays open for a human. Use `[]` when none qualifies. This list only decides which threads get resolved; report findings in `comments` exactly as you otherwise would.",
    ].join(" "),
  ].join("\n");
}

// ---------------------------------------------------------------------------
// The agent's verdict
// ---------------------------------------------------------------------------

export interface ResolvedDiscussionVerdict {
  discussionId: string;
  evidence: string;
}

function verdictsFromValue(value: unknown): ResolvedDiscussionVerdict[] | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const list = record["resolvedDiscussions"] ?? record["resolved_discussions"];
  if (!Array.isArray(list)) return undefined;
  return list.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const item = entry as Record<string, unknown>;
    const id = item["discussionId"] ?? item["discussion_id"] ?? item["id"];
    const evidence = item["evidence"] ?? item["reason"];
    const discussionId = typeof id === "number" ? String(id) : typeof id === "string" ? id.trim() : "";
    const text = typeof evidence === "string" ? evidence.trim() : "";
    return discussionId && text ? [{ discussionId, evidence: truncate(text, MAX_EVIDENCE_CHARS) }] : [];
  });
}

/** `resolvedDiscussions` from the review's final message: the review payload, else the last fenced JSON block carrying it. */
export function resolvedDiscussionsOfLogs(
  logs: Array<Pick<AgentLog, "message" | "stream" | "timestamp">>,
): ResolvedDiscussionVerdict[] {
  const transcript = parseAgentTranscript(logs);
  const final = [...transcript].reverse().find((item): item is Extract<typeof item, { kind: "assistant" }> => item.kind === "assistant");
  if (!final) return [];
  const message = final.message.trim();
  const candidates = [reviewPayloadTextOf(message), message, ...extractFencedJsonBlocks(message).reverse()];
  for (const text of candidates) {
    if (!text) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      continue;
    }
    const verdicts = verdictsFromValue(parsed);
    if (verdicts) return verdicts;
  }
  return [];
}

// ---------------------------------------------------------------------------
// Writeback
// ---------------------------------------------------------------------------

export interface ReviewAutoResolveClient {
  listAllMergeRequestDiscussions?(projectId: number | string, mergeRequestIid: number): Promise<AutoResolveDiscussionLike[]>;
  createMergeRequestDiscussionNote?(request: {
    projectId: number | string;
    mergeRequestIid: number;
    discussionId: string;
    body: string;
  }): Promise<unknown>;
  resolveMergeRequestDiscussion?(projectId: number | string, mergeRequestIid: number, discussionId: string, resolved: boolean): Promise<void>;
}

export interface ReviewAutoResolveOutcome {
  resolved: string[];
  skipped: Array<{ discussionId: string; reason: string }>;
}

export function formatAutoResolveReply(input: { headSha?: string; evidence: string; taskUrl: string }): string {
  return [
    AUTO_RESOLVE_REPLY_MARKER,
    "",
    `**已验证修复，自动 resolve**${input.headSha ? `（提交 \`${input.headSha.slice(0, 8)}\`）` : ""}`,
    "",
    input.evidence,
    "",
    `如判断有误，可直接重新打开此讨论。 · [完整任务记录](${input.taskUrl})`,
  ].join("\n");
}

/**
 * Resolves the threads the agent verified fixed. Only threads that were
 * candidates of this review are touched, and each is re-read first: one that
 * was resolved, deleted, or got a new reply while the review ran is left as
 * it is.
 */
export async function applyReviewAutoResolve(input: {
  client: ReviewAutoResolveClient;
  task: Pick<Task, "project" | "mergeRequest" | "headSha">;
  marker: ReviewAutoResolveMarker;
  verdicts: readonly ResolvedDiscussionVerdict[];
  taskUrl: string;
}): Promise<ReviewAutoResolveOutcome> {
  const { client, task, marker } = input;
  const outcome: ReviewAutoResolveOutcome = { resolved: [], skipped: [] };
  const byId = new Map(marker.candidates.map((candidate) => [candidate.discussionId, candidate]));
  const verdicts = new Map<string, ResolvedDiscussionVerdict>();
  for (const verdict of input.verdicts) {
    if (!byId.has(verdict.discussionId)) {
      outcome.skipped.push({ discussionId: verdict.discussionId, reason: "不是本次重审交给 agent 的讨论" });
      continue;
    }
    if (!verdicts.has(verdict.discussionId)) verdicts.set(verdict.discussionId, verdict);
  }
  if (verdicts.size === 0 || !task.mergeRequest) return outcome;
  if (!client.listAllMergeRequestDiscussions || !client.createMergeRequestDiscussionNote || !client.resolveMergeRequestDiscussion) {
    for (const id of verdicts.keys()) outcome.skipped.push({ discussionId: id, reason: "GitLab 客户端不支持读取或 resolve 讨论" });
    return outcome;
  }
  const live = new Map(
    (await client.listAllMergeRequestDiscussions(task.project.id, task.mergeRequest.iid)).map((discussion) => [String(discussion.id), discussion]),
  );
  for (const [discussionId, verdict] of verdicts) {
    const discussion = live.get(discussionId);
    if (!discussion) {
      outcome.skipped.push({ discussionId, reason: "讨论已不存在" });
      continue;
    }
    const notes = (discussion.notes ?? []).filter((note) => !note.system);
    if (notes.some((note) => note.resolved === true)) {
      outcome.skipped.push({ discussionId, reason: "讨论已被 resolve" });
      continue;
    }
    const known = new Set(byId.get(discussionId)!.noteIds);
    if (notes.some((note) => !known.has(String(note.id)))) {
      outcome.skipped.push({ discussionId, reason: "重审期间讨论有新回复" });
      continue;
    }
    try {
      await client.createMergeRequestDiscussionNote({
        projectId: task.project.id,
        mergeRequestIid: task.mergeRequest.iid,
        discussionId,
        body: formatAutoResolveReply({
          ...(marker.headSha ?? task.headSha ? { headSha: marker.headSha ?? task.headSha } : {}),
          evidence: verdict.evidence,
          taskUrl: input.taskUrl,
        }),
      });
      await client.resolveMergeRequestDiscussion(task.project.id, task.mergeRequest.iid, discussionId, true);
      outcome.resolved.push(discussionId);
    } catch (error) {
      outcome.skipped.push({ discussionId, reason: `GitLab 写入失败：${error instanceof Error ? error.message : String(error)}` });
    }
  }
  return outcome;
}
