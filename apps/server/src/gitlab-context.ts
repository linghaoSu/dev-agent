import { createHash } from "node:crypto";

import { isRelevantMergeRequestAutoFixNote, type GitLabMergeRequestNote } from "@ci-agent/gitlab";
import { DEFAULT_FIX_INSTRUCTION, DEFAULT_NO_PLAN_FIX_INSTRUCTION, parseSlashCommand } from "@ci-agent/shared";
import { DEVELOPER_ACCESS } from "./http/route-access.ts";
import { gitLabRetryErrorCategory, withGitLabRetry } from "./gitlab-retry.ts";
import { integrationDescriptionLinePattern } from "./integration-params.ts";
import { logWorkspaceGit, WORKSPACE_GIT_RETRY_DELAYS_MS } from "./workspace-git-retry.ts";
import type {
  GitLabDiscussionContext,
  GitLabNoteContext,
  IssueContextSnapshot,
  MergeRequestContextSnapshot,
  TriggerType,
} from "@ci-agent/shared";

export interface GitLabIssueContextRequest {
  taskId: string;
  projectId: number | string;
  issueIid: number;
  trigger: TriggerType;
  selector: "issue-plan";
  maxItems: number;
  maxBytes: number;
  includeSystemNotes?: boolean;
  includeBotNotes?: boolean;
  botUsername?: string;
}

export interface GitLabIssueContextClient {
  getIssue(projectId: number | string, issueIid: number): Promise<GitLabIssueDetailsLike>;
  listIssueNotes(projectId: number | string, issueIid: number): Promise<GitLabIssueNoteLike[]>;
}

export interface GitLabContextProviderLike {
  getIssueContext?(input: GitLabIssueContextRequest): Promise<IssueContextSnapshot>;
  hasNewerRelevantIssueNote?(snapshot: IssueContextSnapshot): Promise<boolean>;
  getMergeRequestContext?(input: GitLabMergeRequestContextRequest): Promise<MergeRequestContextSnapshot>;
}

export interface GitLabContextProviderOptions {
  now?: () => Date;
  botUsername?: string;
  /** Deployment-configured integration parameter prefixes; none means nothing is detected or redacted. */
  integrationParamPrefixes?: readonly string[];
  /** Test seam for the pause between retries of a transient GitLab failure. */
  sleep?: (ms: number) => Promise<void>;
}

export interface GitLabIssueDetailsLike {
  iid: number;
  title?: string;
  description?: string;
  state?: string;
  web_url?: string;
  webUrl?: string;
  updated_at?: string;
  updatedAt?: string;
  labels?: Array<string | { title?: string; name?: string }>;
}

export interface GitLabIssueNoteLike {
  id: number | string;
  body?: string;
  note?: string;
  system?: boolean;
  created_at?: string;
  createdAt?: string;
  updated_at?: string;
  updatedAt?: string;
  author?: {
    username?: string;
  };
}

export interface GitLabMergeRequestContextRequest {
  taskId: string;
  projectId: number | string;
  mergeRequestIid: number;
  trigger: TriggerType;
  selector: MergeRequestContextSnapshot["selector"];
  maxItems: number;
  maxBytes: number;
  botUsername: string;
  ignoredUsers?: string[];
  priorityNoteIds?: Array<number | string>;
}

export interface GitLabMergeRequestContextClient {
  getProjectMemberAccessLevel?(projectId: number | string, userId: number): Promise<number>;
  listMergeRequestContextPages?(projectId: number | string, iid: number): Promise<{
    notes: GitLabMergeRequestNoteLike[];
    discussions: GitLabMergeRequestDiscussionLike[];
    pagesTruncated: boolean;
  }>;
  getMergeRequest(projectId: number | string, mergeRequestIid: number): Promise<GitLabMergeRequestDetailsLike>;
  listMergeRequestNotes(projectId: number | string, mergeRequestIid: number): Promise<GitLabMergeRequestNoteLike[]>;
  listMergeRequestDiscussions(
    projectId: number | string,
    mergeRequestIid: number,
  ): Promise<GitLabMergeRequestDiscussionLike[]>;
}

export interface GitLabMergeRequestDetailsLike {
  iid?: number;
  title?: string;
  description?: string;
  state?: string;
  web_url?: string;
  webUrl?: string;
  source_branch?: string;
  sourceBranch?: string;
  target_branch?: string;
  targetBranch?: string;
  sha?: string;
  diff_refs?: {
    head_sha?: string;
  };
  head_pipeline?: {
    sha?: string;
  };
}

export interface GitLabMergeRequestNoteLike extends GitLabIssueNoteLike,
  Pick<GitLabMergeRequestNote, "internal" | "confidential" | "resolved_by" | "resolved_at" | "resolved_by_push"> {
  author?: { id?: number; username?: string; bot?: boolean };
  type?: string | null;
  resolvable?: boolean;
  resolved?: boolean;
  position?: GitLabMergeRequestNotePositionLike;
}

export interface GitLabMergeRequestDiscussionLike {
  id: number | string;
  individual_note?: boolean;
  notes?: GitLabMergeRequestNoteLike[];
}

export interface GitLabMergeRequestNotePositionLike {
  old_path?: string;
  new_path?: string;
  old_line?: number;
  new_line?: number;
  line_range?: {
    start?: {
      old_line?: number;
      new_line?: number;
    };
    end?: {
      old_line?: number;
      new_line?: number;
    };
  };
}

interface MergeRequestContextCandidate {
  discussionId: number | string;
  note: GitLabMergeRequestNoteLike;
  verifiedFix?: true;
  resolutionSource?: GitLabDiscussionContext["resolutionSource"];
  resolutionTime?: number;
  resolved?: boolean;
  filePath?: string;
  line?: number;
}

export class GitLabContextProvider implements GitLabContextProviderLike {
  private readonly now: () => Date;
  private readonly botUsername?: string;
  private readonly integrationParamPrefixes: readonly string[];
  private readonly client: GitLabIssueContextClient & Partial<GitLabMergeRequestContextClient>;

  constructor(
    client: GitLabIssueContextClient & Partial<GitLabMergeRequestContextClient>,
    options: GitLabContextProviderOptions = {},
  ) {
    // These reads run while a task prepares; one dropped connection or gateway
    // error used to fail the whole task. Retried like workspace clone/fetch
    // (same pauses); 4xx other than 429 still fail at once. Each method retries
    // on its own, so a retried read never repeats the reads beside it. The task
    // log (withWorkspaceGitLog in the worker) gets the method and an error
    // category, never the error text, which may quote a URL.
    this.client = withGitLabRetry(client, {
      delaysMs: WORKSPACE_GIT_RETRY_DELAYS_MS,
      sleep: options.sleep,
      log: (_message, retry) => void logWorkspaceGit(
        `GitLab context read ${retry.method} hit a transient error (${gitLabRetryErrorCategory(retry.error)}); retry ${retry.attempt} in ${Math.round(retry.delayMs / 1000)}s`,
      ),
    });
    this.now = options.now ?? (() => new Date());
    this.botUsername = options.botUsername;
    this.integrationParamPrefixes = options.integrationParamPrefixes ?? [];
  }

  async getIssueContext(input: GitLabIssueContextRequest): Promise<IssueContextSnapshot> {
    const [issue, notes] = await Promise.all([
      this.client.getIssue(input.projectId, input.issueIid),
      this.client.listIssueNotes(input.projectId, input.issueIid),
    ]);
    const contextFetchedAt = this.now().toISOString();
    const inspectedDescription = inspectIntegrationDescription(issue.description, this.integrationParamPrefixes);
    const relevantNotes = notes.filter((note) => isRelevantNote(note, input));
    const latestQueriedNote = newestNote(notes);
    const selectedNotes: GitLabIssueNoteLike[] = [];
    let includedBytes = 0;
    let omittedItemCount = 0;

    for (const note of [...relevantNotes].sort(compareNotesNewestFirst)) {
      if (selectedNotes.length >= input.maxItems) {
        omittedItemCount += 1;
        continue;
      }
      const body = noteBody(note);
      const noteBytes = Buffer.byteLength(body, "utf8");
      if (includedBytes + noteBytes > input.maxBytes) {
        omittedItemCount += 1;
        continue;
      }
      selectedNotes.push(note);
      includedBytes += noteBytes;
    }

    const renderedNotes = selectedNotes
      .sort(compareNotesChronological)
      .map((note): GitLabNoteContext => {
        const body = noteBody(note);
        return {
          id: note.id,
          orderKey: noteOrderKey(note),
          authorUsername: note.author?.username,
          authorIsBot: Boolean(input.botUsername && note.author?.username === input.botUsername),
          system: note.system ?? false,
          createdAt: note.created_at ?? note.createdAt,
          updatedAt: note.updated_at ?? note.updatedAt,
          body,
          redactedBodyHash: hashBody(body),
          redacted: false,
        };
      });

    return {
      contextSnapshotId: `${input.taskId}:${input.selector}:${input.issueIid}:${contextFetchedAt}`,
      taskId: input.taskId,
      trigger: input.trigger,
      selector: input.selector,
      contextFetchedAt,
      integrationParametersDetected: inspectedDescription.detected,
      maxItems: input.maxItems,
      maxBytes: input.maxBytes,
      includedBytes,
      truncated: omittedItemCount > 0,
      omittedItemCount,
      latestIncludedNoteId: newestNote(selectedNotes)?.id,
      latestQueriedNoteId: latestQueriedNote?.id,
      redaction: inspectedDescription.detected
        ? { applied: true, rules: ["integration-parameter-values"] }
        : { applied: false, rules: [] },
      projectId: input.projectId,
      issue: {
        iid: issue.iid,
        title: issue.title ?? "",
        description: inspectedDescription.redacted,
        state: issue.state ?? "",
        webUrl: issue.web_url ?? issue.webUrl,
        updatedAt: issue.updated_at ?? issue.updatedAt,
        labels: issueLabelNames(issue.labels),
      },
      notes: renderedNotes,
    };
  }

  async getMergeRequestContext(input: GitLabMergeRequestContextRequest): Promise<MergeRequestContextSnapshot> {
    if (!this.client.getMergeRequest || !this.client.listMergeRequestNotes || !this.client.listMergeRequestDiscussions) {
      throw new Error("GitLab merge request context APIs are unavailable");
    }
    const [mergeRequest, { notes, discussions, pagesTruncated }] = await Promise.all([
      this.client.getMergeRequest(input.projectId, input.mergeRequestIid),
      this.client.listMergeRequestContextPages?.(input.projectId, input.mergeRequestIid) ?? Promise.all([
        this.client.listMergeRequestNotes(input.projectId, input.mergeRequestIid),
        this.client.listMergeRequestDiscussions(input.projectId, input.mergeRequestIid),
      ]).then(([notes, discussions]) => ({ notes, discussions, pagesTruncated: false })),
    ]);
    const contextFetchedAt = this.now().toISOString();
    const inspectedDescription = inspectIntegrationDescription(mergeRequest.description, this.integrationParamPrefixes);
    const all = mergeRequestContextCandidates(notes, discussions, input);
    if (input.selector === "mr-review") await this.verifyReviewFixes(all, input);
    const candidates = all.filter(candidate => candidate.verifiedFix || isRelevantMergeRequestContextCandidate(candidate, input));
    const latestQueried = newestMergeRequestNote([
      ...notes,
      ...discussions.flatMap((discussion) => discussion.notes ?? []),
    ]);
    const selected: MergeRequestContextCandidate[] = [];
    let includedBytes = 0;
    let omittedItemCount = 0;

    const priorityNoteIds = new Set((input.priorityNoteIds ?? []).map(String));
    const ordered = [...candidates].sort(priorityMergeRequestCandidateComparator(priorityNoteIds));
    const roots = new Map<string, string>();
    if (input.selector === "mr-review") {
      for (const discussion of discussions) {
        const root = discussion.notes?.[0];
        if (root) roots.set(String(discussion.id), String(root.id));
      }
    }
    const fixHistory = reviewFixHistory(candidates);
    let omittedUpdate = false;
    for (const candidate of orderWithDiscussionRoots(ordered, roots, priorityNoteIds, fixHistory)) {
      const priority = priorityNoteIds.has(String(candidate.note.id));
      const body = noteBody(candidate.note);
      const noteBytes = Buffer.byteLength(body, "utf8");
      if (!priority && (selected.length >= input.maxItems || includedBytes + noteBytes > input.maxBytes ||
        (candidate.verifiedFix && omittedUpdate))) {
        if (fixHistory.has(candidate)) omittedUpdate = true;
        omittedItemCount += 1;
        continue;
      }
      selected.push(candidate);
      includedBytes += noteBytes;
    }

    const renderedDiscussions = renderMergeRequestDiscussions(selected.sort(compareMergeRequestCandidatesChronological), input);
    for (const group of renderedDiscussions) {
      const root = roots.get(String(group.id));
      if (root && !group.notes.some(note => String(note.id) === root)) group.rootOmitted = true;
    }
    const latestIncluded = newestMergeRequestNote(selected.map((candidate) => candidate.note));
    const latestIncludedDiscussion = newestMergeRequestCandidate(selected)?.discussionId;
    const latestQueriedDiscussion = newestMergeRequestCandidate(candidates)?.discussionId;

    return {
      contextSnapshotId: `${input.taskId}:${input.selector}:${input.mergeRequestIid}:${contextFetchedAt}`,
      taskId: input.taskId,
      trigger: input.trigger,
      selector: input.selector,
      contextFetchedAt,
      integrationParametersDetected: inspectedDescription.detected,
      maxItems: input.maxItems,
      maxBytes: input.maxBytes,
      includedBytes,
      truncated: pagesTruncated || omittedItemCount > 0,
      ...(pagesTruncated ? { pagesTruncated } : {}),
      omittedItemCount,
      latestIncludedNoteId: latestIncluded?.id,
      latestIncludedDiscussionId: latestIncludedDiscussion,
      latestQueriedNoteId: latestQueried?.id,
      latestQueriedDiscussionId: latestQueriedDiscussion,
      redaction: inspectedDescription.detected
        ? { applied: true, rules: ["integration-parameter-values"] }
        : { applied: false, rules: [] },
      mergeRequest: {
        iid: mergeRequest.iid ?? input.mergeRequestIid,
        title: mergeRequest.title ?? "",
        description: inspectedDescription.redacted,
        state: mergeRequest.state ?? "",
        webUrl: mergeRequest.web_url ?? mergeRequest.webUrl,
        sourceBranch: mergeRequest.source_branch ?? mergeRequest.sourceBranch,
        targetBranch: mergeRequest.target_branch ?? mergeRequest.targetBranch,
        headSha: mergeRequest.sha ?? mergeRequest.diff_refs?.head_sha ?? mergeRequest.head_pipeline?.sha,
      },
      discussions: renderedDiscussions,
    };
  }

  private async verifyReviewFixes(candidates: MergeRequestContextCandidate[], input: GitLabMergeRequestContextRequest): Promise<void> {
    if (!this.client.getProjectMemberAccessLevel) return;
    const access = new Map<number, number>();
    for (const candidate of candidates) {
      const { note } = candidate;
      const author = note.author;
      if (note.system || !author?.username || author.bot ||
        author.username === input.botUsername || input.ignoredUsers?.includes(author.username) ||
        typeof author.id !== "number" || !hasReviewFixInstruction(noteBody(note))) continue;
      let level = access.get(author.id);
      if (level === undefined) {
        level = await this.client.getProjectMemberAccessLevel(input.projectId, author.id).catch(() => 0);
        access.set(author.id, level);
      }
      if (level >= DEVELOPER_ACCESS) candidate.verifiedFix = true;
    }
  }

  async hasNewerRelevantIssueNote(snapshot: IssueContextSnapshot): Promise<boolean> {
    if (snapshot.projectId === undefined) {
      throw new Error("GitLab context snapshot is missing project id");
    }
    const notes = await this.client.listIssueNotes(snapshot.projectId, snapshot.issue.iid);
    const fetchedAt = Date.parse(snapshot.contextFetchedAt);
    return notes.some((note) =>
      isRelevantNote(note, { botUsername: this.botUsername, includeBotNotes: false, includeSystemNotes: false }) &&
      !wasNoteKnownAtSnapshot(note, snapshot) &&
      isNoteNewerThanSnapshot(note, snapshot, fetchedAt)
    );
  }
}

export function hasReviewFixInstruction(body: string): boolean {
  try {
    const command = parseSlashCommand(body);
    return command?.kind === "fix" && command.instruction !== DEFAULT_FIX_INSTRUCTION &&
      command.instruction !== DEFAULT_NO_PLAN_FIX_INSTRUCTION;
  } catch {
    return false;
  }
}

export function inspectIntegrationDescription(
  description: string | undefined,
  prefixes: readonly string[],
): {
  detected: boolean;
  redacted: string;
} {
  let detected = false;
  const pattern = integrationDescriptionLinePattern(prefixes);
  if (!pattern) {
    return { detected, redacted: description ?? "" };
  }
  const redacted = (description ?? "").split("\n").map((line) => {
    const match = line.match(pattern);
    if (!match) {
      return line;
    }
    const value = match[2]!.trim();
    const unquoted = value.replace(/^(['"])(.*?)\1(?:\s+#.*)?$/, "$2").replace(/\s+#.*$/, "").trim();
    if (!unquoted || unquoted.startsWith("#") || /^(?:\.\.\.|<[^>]*>|\$\{[^}]*\})$/.test(unquoted)) {
      return line;
    }
    detected = true;
    return `${match[1]}[REDACTED]`;
  }).join("\n");
  return { detected, redacted };
}

// Classify the current root on this thread only. Bulk resolve may have just
// one system event for several discussions, and no human reply on any of them.
function reviewResolution(root: GitLabMergeRequestNoteLike, botUsername: string): GitLabDiscussionContext["resolutionSource"] {
  if (root.resolved_by_push === true) return "automatic";
  const resolver = root.resolved_by;
  const username = resolver?.username?.trim().toLowerCase();
  if (resolver?.bot === true || (username && username === botUsername.trim().toLowerCase())) return "bot";
  if (!username || !botUsername.trim()) return "unknown";
  return "human";
}

function mergeRequestContextCandidates(
  notes: GitLabMergeRequestNoteLike[],
  discussions: GitLabMergeRequestDiscussionLike[],
  input: Pick<GitLabMergeRequestContextRequest, "botUsername" | "selector">,
): MergeRequestContextCandidate[] {
  const seenNoteIds = new Set<string>();
  const candidates: MergeRequestContextCandidate[] = [];
  const addCandidate = (candidate: MergeRequestContextCandidate): void => {
    const key = String(candidate.note.id);
    if (seenNoteIds.has(key)) {
      return;
    }
    seenNoteIds.add(key);
    if (input.selector === "mr-review" && (candidate.note.internal || candidate.note.confidential)) return;
    candidates.push(candidate);
  };

  for (const discussion of discussions) {
    const root = discussion.notes?.[0];
    const review = input.selector === "mr-review";
    const reopened = review && discussion.notes?.some(n => !n.system && n.resolvable !== false && n.resolved === false);
    const source = review && root?.resolved === true && !root.system && !reopened
      ? reviewResolution(root, input.botUsername) : undefined;
    for (const note of discussion.notes ?? []) {
      const position = mergeRequestNotePosition(note);
      addCandidate({
        discussionId: discussion.id,
        note,
        resolved: reopened ? false : note.resolved,
        ...(note === root && source ? {
          resolutionSource: source,
          resolutionTime: source === "human" && note.resolved_at ? Date.parse(note.resolved_at) : undefined,
        } : {}),
        filePath: position.filePath,
        line: position.line,
      });
    }
  }

  for (const note of notes) {
    const position = mergeRequestNotePosition(note);
    addCandidate({
      discussionId: `note:${note.id}`,
      note,
      resolved: note.resolved,
      filePath: position.filePath,
      line: position.line,
    });
  }

  return candidates;
}

function isRelevantMergeRequestContextCandidate(
  candidate: MergeRequestContextCandidate,
  input: Pick<GitLabMergeRequestContextRequest, "botUsername" | "ignoredUsers">,
): boolean {
  return isRelevantMergeRequestAutoFixNote({
    body: noteBody(candidate.note),
    system: candidate.note.system,
    type: candidate.note.type ?? undefined,
    authorUsername: candidate.note.author?.username,
    botUsername: input.botUsername,
    ignoredUsers: input.ignoredUsers,
  });
}

function renderMergeRequestDiscussions(
  candidates: MergeRequestContextCandidate[],
  input: Pick<GitLabMergeRequestContextRequest, "botUsername">,
): GitLabDiscussionContext[] {
  const groups = new Map<string, GitLabDiscussionContext>();
  for (const candidate of candidates) {
    const discussionKey = String(candidate.discussionId);
    const existing = groups.get(discussionKey);
    const body = noteBody(candidate.note);
    const contextNote: GitLabNoteContext = {
      id: candidate.note.id,
      orderKey: noteOrderKey(candidate.note),
      ...(candidate.verifiedFix ? { verifiedFix: true } : {}),
      authorUsername: candidate.note.author?.username,
      authorIsBot: Boolean(input.botUsername && candidate.note.author?.username === input.botUsername),
      system: candidate.note.system ?? false,
      createdAt: candidate.note.created_at ?? candidate.note.createdAt,
      updatedAt: candidate.note.updated_at ?? candidate.note.updatedAt,
      body,
      redactedBodyHash: hashBody(body),
      redacted: false,
    };
    if (existing) {
      existing.notes.push(contextNote);
      if (candidate.resolutionSource) existing.resolutionSource = candidate.resolutionSource;
      existing.resolved = existing.resolved && candidate.resolved !== false;
      existing.filePath = existing.filePath ?? candidate.filePath;
      existing.line = existing.line ?? candidate.line;
      continue;
    }
    groups.set(discussionKey, {
      id: candidate.discussionId,
      notes: [contextNote],
      resolved: candidate.resolved,
      ...(candidate.resolutionSource ? { resolutionSource: candidate.resolutionSource } : {}),
      filePath: candidate.filePath,
      line: candidate.line,
    });
  }
  return Array.from(groups.values()).map((discussion) => ({
    ...discussion,
    notes: discussion.notes.sort(compareRenderedNotesChronological),
  }));
}

function newestMergeRequestCandidate(candidates: MergeRequestContextCandidate[]): MergeRequestContextCandidate | undefined {
  return [...candidates].sort(compareMergeRequestCandidatesNewestFirst)[0];
}

function newestMergeRequestNote(notes: GitLabMergeRequestNoteLike[]): GitLabMergeRequestNoteLike | undefined {
  return [...notes].sort(compareNotesNewestFirst)[0];
}

function compareMergeRequestCandidatesNewestFirst(
  left: MergeRequestContextCandidate,
  right: MergeRequestContextCandidate,
): number {
  return compareNotesNewestFirst(left.note, right.note);
}

function compareMergeRequestCandidatesChronological(
  left: MergeRequestContextCandidate,
  right: MergeRequestContextCandidate,
): number {
  return compareNotesChronological(left.note, right.note);
}

// An author can withdraw a decision in the original thread or a separate MR comment.
function reviewFixHistory(candidates: MergeRequestContextCandidate[]): Set<MergeRequestContextCandidate> {
  if (!candidates.some(c => c.verifiedFix)) return new Set();
  const threads = new Set<number | string>();
  const authors = new Set<number>();
  const history = [...candidates].sort(compareMergeRequestCandidatesChronological).filter(candidate => {
    const author = candidate.note.author?.id;
    if (candidate.verifiedFix) {
      threads.add(candidate.discussionId);
      if (author !== undefined) authors.add(author);
    }
    return threads.has(candidate.discussionId) || (author !== undefined && authors.has(author));
  });
  return new Set(history.reverse());
}

// A recent human decision needs its original finding. Only promote a root from
// the same GitLab thread that already passed relevance and ignored-user checks.
function orderWithDiscussionRoots(
  ordered: MergeRequestContextCandidate[],
  roots: Map<string, string>,
  priority: Set<string>,
  fixHistory: Set<MergeRequestContextCandidate>,
): Iterable<MergeRequestContextCandidate> {
  if (!roots.size && !fixHistory.size) return ordered;
  const byId = new Map(ordered.map(candidate => [String(candidate.note.id), candidate]));
  const result = new Set(ordered.filter(candidate => priority.has(String(candidate.note.id))));
  // Keep decisions with their evidence and later replies, within the ordinary budget.
  const addWithRoot = (candidate: MergeRequestContextCandidate) => {
    result.add(candidate);
    const rootId = roots.get(String(candidate.discussionId));
    const root = rootId && byId.get(rootId);
    if (root && !fixHistory.has(root) && root.discussionId === candidate.discussionId) result.add(root);
  };
  fixHistory.forEach(addWithRoot);
  ordered.forEach(addWithRoot);
  return result;
}

function priorityMergeRequestCandidateComparator(
  priorityNoteIds: Set<string>,
): (left: MergeRequestContextCandidate, right: MergeRequestContextCandidate) => number {
  return (left, right) => {
    const leftPriority = priorityNoteIds.has(String(left.note.id));
    const rightPriority = priorityNoteIds.has(String(right.note.id));
    if (leftPriority !== rightPriority) {
      return leftPriority ? -1 : 1;
    }
    // A click updates the decision without adding a new comment.
    const activity = (item: MergeRequestContextCandidate) =>
      Math.max(noteTimestamp(item.note), item.resolutionTime || 0);
    return activity(right) - activity(left) || compareMergeRequestCandidatesNewestFirst(left, right);
  };
}

function compareRenderedNotesChronological(left: GitLabNoteContext, right: GitLabNoteContext): number {
  return left.orderKey.localeCompare(right.orderKey) || String(left.id).localeCompare(String(right.id));
}

function mergeRequestNotePosition(note: GitLabMergeRequestNoteLike): { filePath?: string; line?: number } {
  const position = note.position;
  if (!position) {
    return {};
  }
  const filePath = position.new_path ?? position.old_path;
  const line = position.new_line ??
    position.line_range?.end?.new_line ??
    position.line_range?.start?.new_line ??
    position.old_line ??
    position.line_range?.end?.old_line ??
    position.line_range?.start?.old_line;
  return {
    ...(filePath ? { filePath } : {}),
    ...(typeof line === "number" ? { line } : {}),
  };
}

function isRelevantNote(
  note: GitLabIssueNoteLike,
  input: Pick<GitLabIssueContextRequest, "botUsername" | "includeBotNotes" | "includeSystemNotes">,
): boolean {
  if (!input.includeSystemNotes && note.system) {
    return false;
  }
  if (!input.includeBotNotes && input.botUsername && note.author?.username === input.botUsername) {
    return false;
  }
  return noteBody(note).trim().length > 0;
}

function wasNoteKnownAtSnapshot(note: GitLabIssueNoteLike, snapshot: IssueContextSnapshot): boolean {
  const noteId = String(note.id);
  const knownNoteIds = new Set(
    [
      snapshot.latestIncludedNoteId,
      snapshot.latestQueriedNoteId,
      ...snapshot.notes.map((item) => item.id),
    ]
      .filter((id): id is number | string => id !== undefined)
      .map(String),
  );
  if (knownNoteIds.has(noteId)) {
    return true;
  }
  const latestQueriedNoteId = snapshot.latestQueriedNoteId;
  if (latestQueriedNoteId === undefined) {
    return false;
  }
  const idOrder = compareNumericIds(note.id, latestQueriedNoteId);
  return idOrder !== undefined && idOrder <= 0;
}

function isNoteNewerThanSnapshot(
  note: GitLabIssueNoteLike,
  snapshot: IssueContextSnapshot,
  fetchedAt: number,
): boolean {
  if (noteTimestamp(note) > fetchedAt) {
    return true;
  }
  const latestQueriedNoteId = snapshot.latestQueriedNoteId;
  if (latestQueriedNoteId === undefined) {
    return false;
  }
  const idOrder = compareNumericIds(note.id, latestQueriedNoteId);
  return idOrder !== undefined && idOrder > 0;
}

function compareNumericIds(left: number | string, right: number | string): number | undefined {
  const leftNumber = numericId(left);
  const rightNumber = numericId(right);
  if (leftNumber === undefined || rightNumber === undefined) {
    return undefined;
  }
  return leftNumber - rightNumber;
}

function numericId(value: number | string): number | undefined {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) ? value : undefined;
  }
  if (!/^\d+$/.test(value)) {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function newestNote(notes: GitLabIssueNoteLike[]): GitLabIssueNoteLike | undefined {
  return [...notes].sort(compareNotesNewestFirst)[0];
}

function compareNotesNewestFirst(left: GitLabIssueNoteLike, right: GitLabIssueNoteLike): number {
  const byTime = noteTimestamp(right) - noteTimestamp(left);
  return byTime !== 0 ? byTime : String(right.id).localeCompare(String(left.id));
}

function compareNotesChronological(left: GitLabIssueNoteLike, right: GitLabIssueNoteLike): number {
  const byTime = noteTimestamp(left) - noteTimestamp(right);
  return byTime !== 0 ? byTime : String(left.id).localeCompare(String(right.id));
}

function noteTimestamp(note: GitLabIssueNoteLike): number {
  const timestamp = note.created_at ?? note.createdAt ?? note.updated_at ?? note.updatedAt ?? "";
  const value = Date.parse(timestamp);
  return Number.isFinite(value) ? value : 0;
}

function noteOrderKey(note: GitLabIssueNoteLike): string {
  return `${note.created_at ?? note.createdAt ?? ""}:${note.id}`;
}

function noteBody(note: GitLabIssueNoteLike): string {
  return note.body ?? note.note ?? "";
}

function issueLabelNames(labels: GitLabIssueDetailsLike["labels"]): string[] | undefined {
  if (!Array.isArray(labels)) {
    return undefined;
  }
  const names = labels
    .map((label) => {
      if (typeof label === "string") {
        return label.trim();
      }
      return label.title?.trim() || label.name?.trim() || undefined;
    })
    .filter((label): label is string => Boolean(label));
  return names.length > 0 ? names : undefined;
}

function hashBody(body: string): string {
  return createHash("sha256").update(body).digest("hex");
}
