export interface GitLabClientConfig {
  baseUrl: string;
  token: string;
  authType?: "private-token" | "bearer";
  requestTimeoutMs?: number;
  /** Awaited before every HTTP request, pages included (a shared rate limiter, project-profile §2.5.2). */
  beforeRequest?: () => Promise<void>;
}

export interface CreateNoteRequest {
  projectId: number | string;
  mergeRequestIid: number;
  body: string;
  signal?: AbortSignal;
}

export interface CreateIssueNoteRequest {
  projectId: number | string;
  issueIid: number;
  body: string;
}

export interface UpdateNoteRequest extends CreateNoteRequest {
  noteId: number | string;
}

export interface UpdateIssueNoteRequest extends CreateIssueNoteRequest {
  noteId: number | string;
  signal?: AbortSignal;
}

export interface GitLabNote {
  id?: number | string;
}

/** `POST /merge_requests/:iid/discussions` response, as far as callers read it. */
export interface GitLabCreatedDiscussion {
  id?: string;
  notes?: GitLabNote[];
}

/**
 * One entry of `GET /merge_requests/:iid/diffs` (GitLab 15.7+), the fields the
 * review view reads. `generated_file` arrived later (GitLab 16.x); an older
 * instance leaves it out.
 */
export interface GitLabMergeRequestDiff {
  old_path: string;
  new_path: string;
  /** Unified diff text (absent when GitLab collapsed a large file). */
  diff?: string;
  new_file?: boolean;
  renamed_file?: boolean;
  deleted_file?: boolean;
  generated_file?: boolean;
}

export interface GitLabMergeRequestDiffVersion {
  id: number;
  created_at?: string;
  merge_request_id: number;
  head_commit_sha: string;
  base_commit_sha: string;
  start_commit_sha: string;
  state: string;
  diffs?: Array<GitLabMergeRequestDiff & { collapsed?: boolean; too_large?: boolean }>;
}

/** One entry of `GET /merge_requests/:iid/closes_issues`. */
export interface GitLabClosesIssue {
  labels?: string[];
  confidential?: boolean;
  iid: number;
  project_id?: number;
  title?: string;
  description?: string | null;
  state?: string;
  web_url?: string;
}

export interface GitLabMergeRequestNote {
  id: number | string;
  body?: string;
  note?: string;
  type?: string | null;
  system?: boolean;
  internal?: boolean;
  confidential?: boolean;
  project_id?: number;
  noteable_id?: number;
  noteable_type?: string;
  noteable_iid?: number;
  resolvable?: boolean;
  resolved?: boolean;
  resolved_by?: { id?: number; username?: string; bot?: boolean } | null;
  resolved_at?: string | null;
  resolved_by_push?: boolean;
  created_at?: string;
  updated_at?: string;
  author?: {
    id?: number;
    username?: string;
    name?: string;
    avatar_url?: string | null;
  };
  position?: GitLabDiscussionNotePosition;
}

/**
 * GitLab sends `null` for the absent side's line (and for `line_range` on a
 * single-line note); the fields stay typed as optional for existing callers,
 * so compare with `== null`.
 */
export interface GitLabDiscussionNotePosition {
  base_sha?: string;
  start_sha?: string;
  head_sha?: string;
  position_type?: string;
  old_path?: string;
  new_path?: string;
  old_line?: number;
  new_line?: number;
  /** Image comments only. */
  width?: number;
  height?: number;
  x?: number;
  y?: number;
  line_range?: {
    start?: GitLabLineRangePoint;
    end?: GitLabLineRangePoint;
  };
}

export interface GitLabLineRangePoint {
  line_code?: string;
  type?: string;
  old_line?: number;
  new_line?: number;
}

export interface GitLabMergeRequestDiscussion {
  id: number | string;
  individual_note?: boolean;
  notes?: GitLabMergeRequestNote[];
}

export interface GitLabDiscussionPosition {
  baseSha: string;
  startSha: string;
  headSha: string;
  oldPath: string;
  newPath: string;
  oldLine?: number;
  newLine?: number;
  /** Multi-line comment; `oldLine` / `newLine` above are then the range's last line. */
  lineRange?: { start: GitLabDiscussionLineRangePoint; end: GitLabDiscussionLineRangePoint };
}

export interface GitLabDiscussionLineRangePoint {
  /** `sha1(path)_<old position>_<new position>`, as GitLab's diff parser numbers the line. */
  lineCode: string;
  /** "new" for an added line, "old" otherwise. */
  type: "new" | "old";
  oldLine?: number;
  newLine?: number;
}

/** One of the current user's pending review comments (`/draft_notes`). */
export interface GitLabDraftNote {
  id: number;
  author_id?: number;
  note?: string;
  discussion_id?: string | null;
  resolve_discussion?: boolean;
  position?: GitLabDiscussionNotePosition | null;
}

export interface CreateMergeRequestDraftNoteRequest {
  projectId: number | string;
  mergeRequestIid: number;
  body: string;
  position?: GitLabDiscussionPosition;
  inReplyToDiscussionId?: string;
}

export interface GitLabAwardEmoji {
  id: number;
  name: string;
  user?: { id?: number; username?: string };
}

/** `POST /projects/:id/uploads`. */
export interface GitLabUpload {
  alt?: string;
  url?: string;
  full_path?: string;
  markdown?: string;
}

/** GitLab-rendered parts of an MR note that the REST discussions API leaves out. */
export interface GitLabNoteRendering {
  noteId: string;
  bodyHtml: string;
  url?: string;
  awards: Array<{ name: string; username?: string }>;
}

export interface CreateMergeRequestDiscussionRequest {
  projectId: number | string;
  mergeRequestIid: number;
  body: string;
  position?: GitLabDiscussionPosition;
}

export interface CreateMergeRequestDiscussionNoteRequest {
  projectId: number | string;
  mergeRequestIid: number;
  discussionId: number | string;
  body: string;
}

export interface CreateIssueDiscussionNoteRequest {
  projectId: number | string;
  issueIid: number;
  discussionId: number | string;
  body: string;
}

export interface GitLabUserDetails {
  id?: number;
  username?: string;
  /** "active" / "blocked" / … — `/users?username=` always returns it. */
  state?: string;
  name?: string;
  email?: string;
  public_email?: string;
  avatar_url?: string;
  web_url?: string;
  /** GitLab external user: sees only public projects and the ones it is a member of. */
  external?: boolean;
}

export type GitLabTokenScopes =
  | { kind: "classic"; scopes: string[] }
  | { kind: "granular"; granularScopes: unknown[] }
  | { kind: "unsupported" };

export interface GitLabProjectPermissions {
  permissions?: {
    project_access?: { access_level?: number } | null;
    group_access?: { access_level?: number } | null;
  } | null;
}

export interface GitLabProjectMember {
  id?: number;
  username?: string;
  access_level?: number;
}

/** Group members are shaped exactly like project members; named apart so call sites read straight. */
export type GitLabGroupMember = GitLabProjectMember;

export interface GitLabProject extends GitLabProjectPermissions {
  id: number;
  name?: string;
  path_with_namespace: string;
  container_registry_image_prefix?: string | null;
  web_url?: string;
  archived?: boolean;
  default_branch?: string | null;
}

/**
 * A group as returned by `GET /groups`. That response carries no membership
 * level for the caller, so there is deliberately no access-level field here.
 */
export interface GitLabGroup {
  id: number;
  full_path: string;
  full_name?: string;
  web_url?: string;
}

export interface GitLabProjectHook {
  id: number;
  url: string;
  push_events?: boolean;
  merge_requests_events?: boolean;
  issues_events?: boolean;
  note_events?: boolean;
  pipeline_events?: boolean;
  tag_push_events?: boolean;
  job_events?: boolean;
  wiki_page_events?: boolean;
  deployment_events?: boolean;
  releases_events?: boolean;
  confidential_issues_events?: boolean;
  confidential_note_events?: boolean;
  enable_ssl_verification?: boolean;
  /** GitLab auto-disable state: `executable`, `disabled` or `temporarily_disabled`. */
  alert_status?: string;
  disabled_until?: string | null;
}

export interface GitLabProjectHookInput {
  url: string;
  token?: string;
  merge_requests_events?: boolean;
  issues_events?: boolean;
  note_events?: boolean;
  pipeline_events?: boolean;
  push_events?: boolean;
  tag_push_events?: boolean;
  job_events?: boolean;
  wiki_page_events?: boolean;
  deployment_events?: boolean;
  releases_events?: boolean;
  confidential_issues_events?: boolean;
  confidential_note_events?: boolean;
  enable_ssl_verification?: boolean;
}

export interface GitLabMergeRequestDetails {
  draft?: boolean;
  labels?: string[];
  id?: number;
  iid?: number;
  /** Target project (the MR's own project). */
  project_id?: number;
  /** A fork MR's source project differs from its target. */
  source_project_id?: number;
  target_project_id?: number;
  title?: string;
  description?: string;
  state?: string;
  source_branch?: string;
  target_branch?: string;
  /** GitLab reports a string, "1000+" past its own cap. */
  changes_count?: string | null;
  web_url?: string;
  webUrl?: string;
  sha?: string;
  author?: GitLabUserDetails;
  assignee?: GitLabUserDetails;
  assignees?: GitLabUserDetails[];
  reviewers?: Array<{
    id?: number;
    username?: string;
    name?: string;
    email?: string;
  }>;
  reviewer_ids?: number[];
  updated_at?: string;
  /** When a merged / closed MR reached that state; null while open. Unlike `updated_at`, a later edit does not move it. */
  merged_at?: string | null;
  closed_at?: string | null;
  /** Human (non-system) notes on the MR, as GitLab's list reports it. */
  user_notes_count?: number;
  merge_commit_sha?: string | null;
  squash_commit_sha?: string | null;
  diff_refs?: {
    base_sha?: string;
    start_sha?: string;
    head_sha?: string;
  };
  head_pipeline?: {
    id?: number;
    sha?: string;
    web_url?: string;
  };
}

export interface GitLabPipelineJob {
  id: number;
  name?: string;
  stage?: string;
  status?: string;
  web_url?: string;
}

/** §18.4.3: a job of a pipeline with its artifact list (`file_type = "junit"` marks a test report). */
export interface GitLabPipelineJobDetails extends GitLabPipelineJob {
  started_at?: string;
  finished_at?: string;
  pipeline?: { id: number };
  artifacts?: Array<{ file_type?: string }>;
}

export interface GitLabPipelineSummary {
  id: number;
  sha: string;
  ref?: string;
  status?: string;
  source?: string;
  web_url?: string;
  /** Moves whenever a job of the pipeline is retried or finishes; versions the report cache. */
  updated_at?: string;
  finished_at?: string | null;
}

export interface GitLabCommitDetails {
  id: string;
  parent_ids?: string[];
}

/** One commit as `GET /merge_requests/:iid/commits` and the blame API return it. */
export interface GitLabCommit {
  id: string;
  short_id?: string;
  title?: string;
  message?: string;
  author_name?: string;
  author_email?: string;
  committer_email?: string;
  created_at?: string;
  authored_date?: string;
  parent_ids?: string[];
}

/** One file of a commit diff or a compare (`diff` is unified, with context; empty when too large). */
export interface GitLabFileDiff {
  old_path: string;
  new_path: string;
  diff?: string;
  new_file?: boolean;
  renamed_file?: boolean;
  deleted_file?: boolean;
  too_large?: boolean;
  collapsed?: boolean;
}

/** One range of `GET /repository/files/:path/blame`: consecutive lines last changed by one commit. */
export interface GitLabBlameRange {
  commit: GitLabCommit;
  lines: string[];
}

/** One entry of `GET /repository/tree`. */
/** `GET /groups/:id/projects` row, the fields the dependency scan reads (project-profile §2.5.1). */
export interface GitLabScanProject {
  id: number;
  path_with_namespace: string;
  default_branch?: string | null;
  archived?: boolean;
  visibility?: "public" | "internal" | "private";
  repository_access_level?: "enabled" | "private" | "disabled";
  forked_from_project?: { id: number } | null;
  created_at?: string;
  last_activity_at?: string;
}

export interface GitLabCommitSummary {
  id: string;
  title: string;
  author_name: string;
  created_at?: string;
}

export interface GitLabTreeEntry {
  id?: string;
  name?: string;
  type: "blob" | "tree" | "commit";
  path: string;
  mode?: string;
}

/** `GET /pipelines/:id/test_report`: only the fields the review view reads. */
export interface GitLabPipelineTestReport {
  total_count?: number;
  test_suites?: Array<{
    name?: string;
    total_count?: number;
    failed_count?: number;
    error_count?: number;
    skipped_count?: number;
    test_cases?: Array<{
      status?: string;
      name?: string;
      classname?: string;
      execution_time?: number;
      system_output?: string | null;
      stack_trace?: string | null;
    }>;
  }>;
}

/** A response body cut off at the caller's byte limit (§18.4.4). */
export class GitLabResponseTooLargeError extends Error {
  readonly maxBytes: number;

  constructor(maxBytes: number) {
    super(`GitLab response exceeded ${maxBytes} bytes`);
    this.maxBytes = maxBytes;
  }
}

export interface GitLabIssueDetails {
  project_id?: number;
  confidential?: boolean;
  labels?: string[];
  iid: number;
  title?: string;
  description?: string;
  state?: string;
  web_url?: string;
  updated_at?: string;
}

export interface GitLabIssueNote {
  id: number | string;
  body?: string;
  note?: string;
  system?: boolean;
  created_at?: string;
  updated_at?: string;
  author?: {
    username?: string;
  };
}

export interface UpdateMergeRequestReviewersRequest {
  projectId: number | string;
  mergeRequestIid: number;
  reviewerIds: number[];
}

export interface CreateDraftMergeRequestRequest {
  projectId: number | string;
  sourceBranch: string;
  targetBranch: string;
  title: string;
  description: string;
  removeSourceBranch?: boolean;
  /** Sent as `reviewer_ids` only when non-empty; absent keeps the request body unchanged. */
  reviewerIds?: number[];
}

export interface GitLabCreatedMergeRequest {
  iid: number;
  webUrl?: string;
}

export class GitLabClient {
  private readonly apiBase: string;
  private readonly requestTimeoutMs: number;

  constructor(private readonly config: GitLabClientConfig) {
    this.apiBase = `${config.baseUrl.replace(/\/$/, "")}/api/v4`;
    this.requestTimeoutMs = config.requestTimeoutMs ?? 45_000;
  }

  async createMergeRequestNote(request: CreateNoteRequest): Promise<GitLabNote | undefined> {
    const response = await this.request(
      `/projects/${encodeURIComponent(String(request.projectId))}/merge_requests/${request.mergeRequestIid}/notes`,
      {
        method: "POST",
        ...(request.signal ? { signal: request.signal, redirect: "error" as const } : {}),
        body: JSON.stringify({ body: request.body }),
        headers: { "content-type": "application/json" },
      },
    );
    return jsonOrUndefined<GitLabNote>(response);
  }

  async createIssueNote(request: CreateIssueNoteRequest): Promise<GitLabNote | undefined> {
    const response = await this.request(
      `/projects/${encodeURIComponent(String(request.projectId))}/issues/${request.issueIid}/notes`,
      {
        method: "POST",
        body: JSON.stringify({ body: request.body }),
        headers: { "content-type": "application/json" },
      },
    );
    return jsonOrUndefined<GitLabNote>(response);
  }

  async updateMergeRequestNote(request: UpdateNoteRequest): Promise<void> {
    await this.request(
      `/projects/${encodeURIComponent(String(request.projectId))}/merge_requests/${request.mergeRequestIid}/notes/${encodedNoteId(request.noteId)}`,
      {
        method: "PUT",
        body: JSON.stringify({ body: request.body }),
        headers: { "content-type": "application/json" },
        signal: request.signal,
      },
    );
  }

  async deleteMergeRequestNote(request: Pick<UpdateNoteRequest, "projectId" | "mergeRequestIid" | "noteId">): Promise<void> {
    await this.request(
      `/projects/${encodeURIComponent(String(request.projectId))}/merge_requests/${request.mergeRequestIid}/notes/${encodedNoteId(request.noteId)}`,
      { method: "DELETE" },
    );
  }

  async updateIssueNote(request: UpdateIssueNoteRequest): Promise<void> {
    await this.request(
      `/projects/${encodeURIComponent(String(request.projectId))}/issues/${request.issueIid}/notes/${encodedNoteId(request.noteId)}`,
      {
        method: "PUT",
        body: JSON.stringify({ body: request.body }),
        headers: { "content-type": "application/json" },
        signal: request.signal,
      },
    );
  }

  async createMergeRequestDiscussion(request: CreateMergeRequestDiscussionRequest): Promise<GitLabCreatedDiscussion | undefined> {
    const body: Record<string, unknown> = { body: request.body };
    if (request.position) {
      body["position"] = positionBody(request.position);
    }

    const response = await this.request(
      `/projects/${encodeURIComponent(String(request.projectId))}/merge_requests/${request.mergeRequestIid}/discussions`,
      {
        method: "POST",
        body: JSON.stringify(body),
        headers: { "content-type": "application/json" },
      },
    );
    return jsonOrUndefined<GitLabCreatedDiscussion>(response);
  }

  async createMergeRequestDiscussionNote(request: CreateMergeRequestDiscussionNoteRequest): Promise<GitLabNote | undefined> {
    const response = await this.request(
      `/projects/${encodeURIComponent(String(request.projectId))}/merge_requests/${request.mergeRequestIid}/discussions/${encodeURIComponent(String(request.discussionId))}/notes`,
      {
        method: "POST",
        body: JSON.stringify({ body: request.body }),
        headers: { "content-type": "application/json" },
      },
    );
    return jsonOrUndefined<GitLabNote>(response);
  }

  async createIssueDiscussionNote(request: CreateIssueDiscussionNoteRequest): Promise<GitLabNote | undefined> {
    const response = await this.request(
      `/projects/${encodeURIComponent(String(request.projectId))}/issues/${request.issueIid}/discussions/${encodeURIComponent(String(request.discussionId))}/notes`,
      {
        method: "POST",
        body: JSON.stringify({ body: request.body }),
        headers: { "content-type": "application/json" },
      },
    );
    return jsonOrUndefined<GitLabNote>(response);
  }

  async getMergeRequestNote(projectId: number | string, mergeRequestIid: number, noteId: number | string,
    options?: { signal: AbortSignal; maxBytes: number }): Promise<GitLabMergeRequestNote> {
    const response = await this.request(
      `${mergeRequestPath(projectId, mergeRequestIid)}/notes/${encodedNoteId(noteId)}`, { signal: options?.signal },
    );
    if (options) return JSON.parse(await readBodyUpTo(response, options.maxBytes)) as GitLabMergeRequestNote;
    return response.json() as Promise<GitLabMergeRequestNote>;
  }

  async getMergeRequestDiscussion(projectId: number, iid: number, id: string, signal?: AbortSignal): Promise<GitLabMergeRequestDiscussion> {
    const response = await this.request(`${mergeRequestPath(projectId, iid)}/discussions/${encodeURIComponent(id)}`, { signal });
    return JSON.parse(await readBodyUpTo(response, 2 * 1024 * 1024)) as GitLabMergeRequestDiscussion;
  }

  /** Every discussion of the MR, across all pages (`listMergeRequestDiscussions` reads one). */
  async listAllMergeRequestDiscussions(projectId: number | string, mergeRequestIid: number): Promise<GitLabMergeRequestDiscussion[]> {
    return this.requestAllPages<GitLabMergeRequestDiscussion>(
      `${mergeRequestPath(projectId, mergeRequestIid)}/discussions?per_page=100`,
    );
  }

  async resolveMergeRequestDiscussion(
    projectId: number | string,
    mergeRequestIid: number,
    discussionId: string,
    resolved: boolean,
  ): Promise<void> {
    await this.request(
      `${mergeRequestPath(projectId, mergeRequestIid)}/discussions/${encodeURIComponent(discussionId)}?resolved=${resolved}`,
      { method: "PUT" },
    );
  }

  /** The current user's pending review comments on the MR; GitLab only ever returns the caller's own. */
  async listMergeRequestDraftNotes(projectId: number | string, mergeRequestIid: number): Promise<GitLabDraftNote[]> {
    return this.requestAllPages<GitLabDraftNote>(`${mergeRequestPath(projectId, mergeRequestIid)}/draft_notes?per_page=100`);
  }

  async createMergeRequestDraftNote(request: CreateMergeRequestDraftNoteRequest): Promise<GitLabDraftNote | undefined> {
    const body: Record<string, unknown> = { note: request.body };
    if (request.position) body["position"] = positionBody(request.position);
    if (request.inReplyToDiscussionId) body["in_reply_to_discussion_id"] = request.inReplyToDiscussionId;
    const response = await this.request(`${mergeRequestPath(request.projectId, request.mergeRequestIid)}/draft_notes`, {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json" },
    });
    return jsonOrUndefined<GitLabDraftNote>(response);
  }

  async getMergeRequestDraftNote(projectId: number | string, mergeRequestIid: number, draftId: number | string): Promise<GitLabDraftNote> {
    const response = await this.request(`${mergeRequestPath(projectId, mergeRequestIid)}/draft_notes/${encodedNoteId(draftId)}`);
    return (await response.json()) as GitLabDraftNote;
  }

  /**
   * GitLab's `PUT draft_notes/:id` writes `position` from the request even
   * when it is absent (`update!(note:, position: params[:position])`, still so
   * in 18.11), so an edit that sends only the text turns a line comment into a
   * plain MR comment. Pass the draft's own `position`, as GitLab returned it,
   * to keep it where it was.
   */
  async updateMergeRequestDraftNote(
    projectId: number | string,
    mergeRequestIid: number,
    draftId: number | string,
    body: string,
    position?: GitLabDiscussionNotePosition | null,
  ): Promise<GitLabDraftNote | undefined> {
    const kept = position ? draftPositionBody(position) : undefined;
    const response = await this.request(`${mergeRequestPath(projectId, mergeRequestIid)}/draft_notes/${encodedNoteId(draftId)}`, {
      method: "PUT",
      body: JSON.stringify(kept ? { note: body, position: kept } : { note: body }),
      headers: { "content-type": "application/json" },
    });
    return jsonOrUndefined<GitLabDraftNote>(response);
  }

  async deleteMergeRequestDraftNote(projectId: number | string, mergeRequestIid: number, draftId: number | string): Promise<void> {
    await this.request(`${mergeRequestPath(projectId, mergeRequestIid)}/draft_notes/${encodedNoteId(draftId)}`, { method: "DELETE" });
  }

  /** Publishes all of the current user's drafts on the MR at once. */
  async bulkPublishMergeRequestDraftNotes(projectId: number | string, mergeRequestIid: number): Promise<void> {
    await this.request(`${mergeRequestPath(projectId, mergeRequestIid)}/draft_notes/bulk_publish`, { method: "POST" });
  }

  async listMergeRequestNoteAwardEmoji(
    projectId: number | string,
    mergeRequestIid: number,
    noteId: number | string,
  ): Promise<GitLabAwardEmoji[]> {
    return this.requestAllPages<GitLabAwardEmoji>(
      `${mergeRequestPath(projectId, mergeRequestIid)}/notes/${encodedNoteId(noteId)}/award_emoji?per_page=100`,
    );
  }

  async createMergeRequestNoteAwardEmoji(
    projectId: number | string,
    mergeRequestIid: number,
    noteId: number | string,
    name: string,
  ): Promise<GitLabAwardEmoji | undefined> {
    const response = await this.request(`${mergeRequestPath(projectId, mergeRequestIid)}/notes/${encodedNoteId(noteId)}/award_emoji`, {
      method: "POST",
      body: JSON.stringify({ name }),
      headers: { "content-type": "application/json" },
    });
    return jsonOrUndefined<GitLabAwardEmoji>(response);
  }

  async deleteMergeRequestNoteAwardEmoji(
    projectId: number | string,
    mergeRequestIid: number,
    noteId: number | string,
    awardId: number | string,
  ): Promise<void> {
    await this.request(
      `${mergeRequestPath(projectId, mergeRequestIid)}/notes/${encodedNoteId(noteId)}/award_emoji/${encodedNoteId(awardId)}`,
      { method: "DELETE" },
    );
  }

  /**
   * `POST /projects/:id/uploads`, streaming a multipart body straight through:
   * `contentType` must be the caller's own multipart header (with its
   * boundary) and the form field must be named `file`. Nothing is buffered or
   * written to disk; GitLab enforces its own size limit.
   */
  async uploadProjectFile(
    projectId: number | string,
    body: AsyncIterable<Uint8Array>,
    contentType: string,
    contentLength?: string,
  ): Promise<GitLabUpload> {
    const response = await this.request(`/projects/${encodeURIComponent(String(projectId))}/uploads`, {
      method: "POST",
      body: body as unknown as BodyInit,
      // Node's fetch needs half-duplex to send a streamed body.
      duplex: "half",
      headers: { "content-type": contentType, ...(contentLength ? { "content-length": contentLength } : {}) },
    } as RequestInit);
    return response.json() as Promise<GitLabUpload>;
  }

  /**
   * A file uploaded to the project's Markdown (`/uploads/<secret>/<filename>`),
   * streamed. Tries the uploads API (GitLab 17.4+), then the web path
   * GitLab's own pages link to; a login page or redirect counts as refused.
   */
  async downloadProjectUpload(projectId: number | string, secret: string, filename: string): Promise<GitLabUploadDownload> {
    const project = encodeURIComponent(String(projectId));
    const name = encodeURIComponent(filename);
    // The API's answer (e.g. 403 for a role it does not serve) explains more than a web login redirect.
    let refusal: GitLabRequestError | undefined;
    const refuse = (error: GitLabRequestError) => {
      refusal ??= error.statusCode >= 400 ? error : new GitLabRequestError(404, "upload not found");
    };
    for (const [path, absolute] of [
      [`/projects/${project}/uploads/${secret}/${name}`, false],
      [`${this.config.baseUrl.replace(/\/$/, "")}/-/project/${project}/uploads/${secret}/${name}`, true],
    ] as const) {
      try {
        const response = await this.request(path, { redirect: "manual" }, { absolute });
        const contentType = response.headers.get("content-type") ?? "application/octet-stream";
        if (/^text\/html/i.test(contentType) || response.status >= 300) {
          await response.body?.cancel();
          refuse(new GitLabRequestError(404, "upload not found"));
          continue;
        }
        const contentLength = response.headers.get("content-length");
        return { body: response.body, contentType, ...(contentLength ? { contentLength } : {}) };
      } catch (error) {
        if (!(error instanceof GitLabRequestError)) throw error;
        refuse(error);
      }
    }
    throw refusal ?? new GitLabRequestError(404, "upload not found");
  }

  /** GitLab-flavoured Markdown rendered as GitLab would show it in `project` (a full path). */
  async renderMarkdown(text: string, project: string): Promise<string> {
    const response = await this.request("/markdown", {
      method: "POST",
      body: JSON.stringify({ text, gfm: true, project }),
      headers: { "content-type": "application/json" },
    });
    const body = await response.json() as { html?: string };
    return body.html ?? "";
  }

  /**
   * Rendered HTML, web URL and award emoji of every note on the MR. The REST
   * discussions API has none of these, and asking per note would cost two
   * requests each; one paginated GraphQL query covers the lot.
   */
  async listMergeRequestNoteRenderings(projectPath: string, mergeRequestIid: number): Promise<GitLabNoteRendering[]> {
    const renderings: GitLabNoteRendering[] = [];
    let after: string | null = null;
    for (let page = 0; page < 100; page += 1) {
      const data: NoteRenderingsQuery = await this.graphql<NoteRenderingsQuery>(NOTE_RENDERINGS_QUERY, {
        project: projectPath,
        iid: String(mergeRequestIid),
        after,
      });
      const discussions = data.project?.mergeRequest?.discussions;
      if (!discussions) return renderings;
      for (const discussion of discussions.nodes ?? []) {
        for (const note of discussion?.notes?.nodes ?? []) {
          if (!note?.id) continue;
          renderings.push({
            noteId: note.id.slice(note.id.lastIndexOf("/") + 1),
            bodyHtml: note.bodyHtml ?? "",
            ...(note.url ? { url: note.url } : {}),
            awards: (note.awardEmoji?.nodes ?? []).flatMap((award) =>
              award?.name ? [{ name: award.name, ...(award.user?.username ? { username: award.user.username } : {}) }] : []),
          });
        }
      }
      if (!discussions.pageInfo?.hasNextPage || !discussions.pageInfo.endCursor) return renderings;
      after = discussions.pageInfo.endCursor;
    }
    throw new Error("GitLab GraphQL pagination exceeded 100 pages");
  }

  async graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    const url = `${this.apiBase.replace(/\/v4$/, "")}/graphql`;
    const response = await this.request(url, {
      method: "POST",
      body: JSON.stringify({ query, variables }),
      headers: { "content-type": "application/json" },
    }, { absolute: true });
    const body = await response.json() as { data?: T; errors?: Array<{ message?: string }> };
    if (body.errors?.length || !body.data) {
      throw new Error(`GitLab GraphQL request failed: ${body.errors?.map((error) => error.message).join("; ") ?? "no data"}`);
    }
    return body.data;
  }

  /** A repository file at `ref`, streamed as GitLab serves it (for binary files the console previews). */
  async downloadProjectFileRaw(projectId: number | string, filePath: string, ref: string, signal?: AbortSignal): Promise<GitLabUploadDownload> {
    const response = await this.request(
      `/projects/${encodeURIComponent(String(projectId))}/repository/files/${encodeURIComponent(filePath)}/raw?ref=${encodeURIComponent(ref)}`, { signal },
    );
    const contentLength = response.headers.get("content-length");
    return {
      body: response.body,
      contentType: response.headers.get("content-type") ?? "application/octet-stream",
      ...(contentLength ? { contentLength } : {}),
    };
  }

  async downloadMergeRequestRawDiff(projectId: number, iid: number, signal: AbortSignal) {
    return (await this.request(`${mergeRequestPath(projectId, iid)}/raw_diffs`, { signal })).body;
  }

  /** Search results are locators only. Callers read the actual text at the requested commit. */
  async searchReviewCode(projectId: number, ref: string, search: string, page: number, signal: AbortSignal) {
    const params = new URLSearchParams({ scope: "blobs", search, ref, per_page: "10", page: String(page) });
    const response = await this.request(`/projects/${projectId}/search?${params}`, { signal });
    const hits = JSON.parse(await readBodyUpTo(response, 1024 * 1024)) as { path: string; startline?: number }[];
    return hits.map(hit => ({ path: hit.path, start: hit.startline }));
  }

  /** Resolve includes at this exact commit, without a pipeline simulation on the default branch. */
  async getCiLint(projectId: number, commitSha: string, signal?: AbortSignal): Promise<unknown> {
    const params = new URLSearchParams({ content_ref: commitSha, include_jobs: "true" });
    const response = await this.request(`/projects/${projectId}/ci/lint?${params}`, { signal, redirect: "error" });
    return JSON.parse(await readBodyUpTo(response, 2 * 1024 * 1024, true));
  }

  async getProjectFileRaw(projectId: number | string, filePath: string, ref: string): Promise<string> {
    const encodedProject = encodeURIComponent(String(projectId));
    const encodedPath = encodeURIComponent(filePath);
    const response = await this.request(
      `/projects/${encodedProject}/repository/files/${encodedPath}/raw?ref=${encodeURIComponent(ref)}`,
    );
    return response.text();
  }

  async getMergeRequestChanges(projectId: number | string, mergeRequestIid: number): Promise<unknown> {
    const response = await this.request(
      `/projects/${encodeURIComponent(String(projectId))}/merge_requests/${mergeRequestIid}/changes`,
    );
    return response.json();
  }

  async getMergeRequest(projectId: number | string, mergeRequestIid: number, signal?: AbortSignal): Promise<GitLabMergeRequestDetails> {
    const response = await this.request(
      `/projects/${encodeURIComponent(String(projectId))}/merge_requests/${mergeRequestIid}`,
      { signal },
    );
    return response.json() as Promise<GitLabMergeRequestDetails>;
  }

  async listMergeRequestDiffVersions(projectId: number, iid: number, signal?: AbortSignal): Promise<GitLabMergeRequestDiffVersion[]> {
    const response = await this.request(`${mergeRequestPath(projectId, iid)}/versions?per_page=100`, { signal });
    return JSON.parse(await readBodyUpTo(response, 256 * 1024)) as GitLabMergeRequestDiffVersion[];
  }

  async getMergeRequestDiffVersion(projectId: number, iid: number, versionId: number, signal?: AbortSignal): Promise<GitLabMergeRequestDiffVersion> {
    const response = await this.request(`${mergeRequestPath(projectId, iid)}/versions/${encodeURIComponent(versionId)}`, { signal });
    return JSON.parse(await readBodyUpTo(response, 8 * 1024 * 1024)) as GitLabMergeRequestDiffVersion;
  }

  /** A branch's push permission and HEAD as the caller sees them (controlled MR writer proof). */
  async getRepositoryBranch(projectId: number | string, branch: string): Promise<{ name?: string; can_push?: boolean; commit?: { id?: string } }> {
    const response = await this.request(`/projects/${encodeURIComponent(String(projectId))}/repository/branches/${encodeURIComponent(branch)}`);
    return response.json();
  }

  /**
   * The MR's latest diff version, file by file (`GET /merge_requests/:iid/diffs`).
   * Walks every page up to `maxPages`; `truncated` says the budget cut it short.
   */
  async listMergeRequestDiffs(
    projectId: number | string,
    mergeRequestIid: number,
    options: { maxPages?: number; signal?: AbortSignal } = {},
  ): Promise<{ items: GitLabMergeRequestDiff[]; truncated: boolean }> {
    return this.requestPagesUpTo<GitLabMergeRequestDiff>(
      `/projects/${encodeURIComponent(String(projectId))}/merge_requests/${mergeRequestIid}/diffs?per_page=100`,
      options.maxPages ?? 50,
      "truncate", true, options.signal,
    );
  }

  /** A project's most recently updated merge requests, any state (`GET /projects/:id/merge_requests`). */
  async listRecentMergeRequests(projectId: number | string, limit = 10): Promise<GitLabMergeRequestDetails[]> {
    const perPage = Math.max(1, Math.min(100, Math.trunc(limit)));
    const response = await this.request(
      `/projects/${encodeURIComponent(String(projectId))}/merge_requests?state=all&order_by=updated_at&sort=desc&per_page=${perPage}`,
    );
    return response.json() as Promise<GitLabMergeRequestDetails[]>;
  }

  /**
   * Merged or closed MRs, oldest update first (`GET /projects/:id/merge_requests?state=…`).
   * `updatedAfter` only narrows the list: the harvest cursor compares `merged_at` / `closed_at`
   * (project-profile-design §2.2.3, §2.2.9).
   */
  async listEndedMergeRequests(
    projectId: number | string,
    options: { state: "merged" | "closed"; updatedAfter?: string; sort?: "asc" | "desc"; maxPages?: number; page?: number },
  ): Promise<{ items: GitLabMergeRequestDetails[]; truncated: boolean }> {
    const query = [
      `state=${options.state}`,
      "order_by=updated_at",
      `sort=${options.sort ?? "asc"}`,
      "per_page=100",
      // Where a caller that read `maxPages` pages and was cut off goes on from.
      ...(options.page && options.page > 1 ? [`page=${options.page}`] : []),
      ...(options.updatedAfter ? [`updated_after=${encodeURIComponent(options.updatedAfter)}`] : []),
    ].join("&");
    return this.requestPagesUpTo<GitLabMergeRequestDetails>(
      `/projects/${encodeURIComponent(String(projectId))}/merge_requests?${query}`,
      options.maxPages ?? 20,
      "truncate",
    );
  }

  /** The MR's commits (`GET /merge_requests/:iid/commits`), newest first as GitLab returns them. */
  async listMergeRequestCommits(projectId: number | string, mergeRequestIid: number, options: { maxPages?: number; signal?: AbortSignal } = {}): Promise<GitLabCommit[]> {
    return (await this.requestPagesUpTo<GitLabCommit>(
      `${mergeRequestPath(projectId, mergeRequestIid)}/commits?per_page=100`,
      options.maxPages ?? 10,
      "truncate", true, options.signal,
    )).items;
  }

  /** The files one commit changed, with unified diffs (`GET /repository/commits/:sha/diff`). */
  async getCommitDiff(projectId: number | string, sha: string, options: { maxPages?: number } = {}): Promise<GitLabFileDiff[]> {
    return (await this.requestPagesUpTo<GitLabFileDiff>(
      `/projects/${encodeURIComponent(String(projectId))}/repository/commits/${encodeURIComponent(sha)}/diff?per_page=100`,
      options.maxPages ?? 10,
      "truncate",
    )).items;
  }

  /** `from` → `to` directly (`straight=true`, not from the merge base), file by file. */
  async compareRefs(projectId: number | string, from: string, to: string, signal?: AbortSignal): Promise<{ diffs: GitLabFileDiff[] }> {
    const response = await this.request(
      `/projects/${encodeURIComponent(String(projectId))}/repository/compare?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&straight=true`,
      signal ? { signal } : {},
    );
    const body = await response.json() as { diffs?: GitLabFileDiff[] };
    return { diffs: Array.isArray(body.diffs) ? body.diffs : [] };
  }

  /** Blame of a file at `ref`, optionally only lines `range.start`–`range.end` (1-based, inclusive). */
  async getFileBlame(
    projectId: number | string,
    filePath: string,
    ref: string,
    range?: { start: number; end: number },
  ): Promise<GitLabBlameRange[]> {
    const rangeQuery = range ? `&range[start]=${range.start}&range[end]=${range.end}` : "";
    const response = await this.request(
      `/projects/${encodeURIComponent(String(projectId))}/repository/files/${encodeURIComponent(filePath)}/blame?ref=${encodeURIComponent(ref)}${rangeQuery}`,
    );
    const body = await response.json() as GitLabBlameRange[];
    return Array.isArray(body) ? body : [];
  }

  /** Every entry under the repository root at `ref` (`recursive=true`), up to `maxPages` pages of 100. */
  async listRepositoryTree(
    projectId: number | string,
    options: { ref: string; maxPages?: number },
  ): Promise<{ items: GitLabTreeEntry[]; truncated: boolean }> {
    return this.requestPagesUpTo<GitLabTreeEntry>(
      `/projects/${encodeURIComponent(String(projectId))}/repository/tree?recursive=true&per_page=100&ref=${encodeURIComponent(options.ref)}`,
      options.maxPages ?? 500,
      "truncate",
    );
  }

  /** One directory level of the tree at `ref` (project-profile §2.5.2 workspace expansion). */
  async listRepositoryDirectory(
    projectId: number | string,
    options: { ref: string; path: string; maxPages?: number },
  ): Promise<{ items: GitLabTreeEntry[]; truncated: boolean }> {
    const params = new URLSearchParams({ per_page: "100", ref: options.ref });
    if (options.path) params.set("path", options.path);
    return this.requestPagesUpTo<GitLabTreeEntry>(
      `/projects/${encodeURIComponent(String(projectId))}/repository/tree?${params.toString()}`,
      options.maxPages ?? 5,
      "truncate",
    );
  }

  /**
   * Project profile §2.7.2: one page of a group's non-archived projects (its
   * subgroups included) whose name or path matches `search`.
   */
  async searchGroupProjects(group: string | number, search: string, options: { perPage?: number } = {}): Promise<GitLabScanProject[]> {
    const params = new URLSearchParams({
      search,
      include_subgroups: "true",
      archived: "false",
      per_page: String(options.perPage ?? 20),
      order_by: "id",
      sort: "asc",
    });
    const response = await this.request(`/groups/${encodeURIComponent(String(group))}/projects?${params.toString()}`);
    return response.json() as Promise<GitLabScanProject[]>;
  }

  /** The commit a branch points at. */
  async getBranchHeadSha(projectId: number | string, branch: string, signal?: AbortSignal): Promise<string> {
    const response = await this.request(
      `/projects/${encodeURIComponent(String(projectId))}/repository/branches/${encodeURIComponent(branch)}`,
      signal ? { signal } : {},
    );
    const body = await response.json() as { commit?: { id?: string } };
    if (!body.commit?.id) throw new Error(`GitLab branch ${branch} has no commit`);
    return body.commit.id;
  }

  /** The newest commits of `ref` (one page). */
  async listRecentCommits(projectId: number | string, options: { ref: string; perPage?: number }): Promise<GitLabCommitSummary[]> {
    const params = new URLSearchParams({ ref_name: options.ref, per_page: String(options.perPage ?? 20) });
    const page = await this.requestOnePage<GitLabCommitSummary>(
      `/projects/${encodeURIComponent(String(projectId))}/repository/commits?${params.toString()}`,
    );
    return page.items;
  }

  listMergeRequestClosesIssuesPage(projectId: number, iid: number, page: number, signal: AbortSignal) {
    return this.requestOnePage<GitLabClosesIssue>(
      `/projects/${projectId}/merge_requests/${iid}/closes_issues?per_page=100&page=${page}`, signal);
  }

  /** Issues this MR closes when merged (`Closes #12` in the description, or linked by GitLab). */
  async listMergeRequestClosesIssues(projectId: number | string, mergeRequestIid: number, signal?: AbortSignal): Promise<GitLabClosesIssue[]> {
    const response = await this.request(
      `/projects/${encodeURIComponent(String(projectId))}/merge_requests/${mergeRequestIid}/closes_issues?per_page=100`, { signal },
    );
    return response.json() as Promise<GitLabClosesIssue[]>;
  }

  async listRecentMergeRequestNotes(projectId: number, mergeRequestIid: number, signal: AbortSignal): Promise<GitLabMergeRequestNote[]> {
    const response = await this.request(
      `${mergeRequestPath(projectId, mergeRequestIid)}/notes?per_page=20&sort=desc&order_by=created_at`, { signal },
    );
    return JSON.parse(await readBodyUpTo(response, 512 * 1024)) as Promise<GitLabMergeRequestNote[]>;
  }

  /** Keep recent replies even when their original discussion falls outside the page budget. */
  async listMergeRequestContextPages(projectId: number | string, iid: number, signal?: AbortSignal) {
    const base = mergeRequestPath(projectId, iid);
    const [notes, discussions] = await Promise.all([
      this.requestPagesUpTo<GitLabMergeRequestNote>(
        base + "/notes?per_page=100&sort=desc&order_by=created_at", 10, "truncate", true, signal,
      ),
      this.requestPagesUpTo<GitLabMergeRequestDiscussion>(
        base + "/discussions?per_page=100", 10, "truncate", true, signal,
      ),
    ]);
    return { notes: notes.items, discussions: discussions.items, pagesTruncated: notes.truncated || discussions.truncated };
  }

  async listMergeRequestNotes(projectId: number | string, mergeRequestIid: number): Promise<GitLabMergeRequestNote[]> {
    const response = await this.request(
      `/projects/${encodeURIComponent(String(projectId))}/merge_requests/${mergeRequestIid}/notes?per_page=100&sort=asc&order_by=created_at`,
    );
    return response.json() as Promise<GitLabMergeRequestNote[]>;
  }

  async listMergeRequestDiscussions(
    projectId: number | string,
    mergeRequestIid: number,
  ): Promise<GitLabMergeRequestDiscussion[]> {
    const response = await this.request(
      `/projects/${encodeURIComponent(String(projectId))}/merge_requests/${mergeRequestIid}/discussions?per_page=100`,
    );
    return response.json() as Promise<GitLabMergeRequestDiscussion[]>;
  }

  async listPipelineJobs(
    projectId: number | string,
    pipelineId: number | string,
    scope: "failed",
  ): Promise<GitLabPipelineJob[]> {
    const response = await this.request(
      `/projects/${encodeURIComponent(String(projectId))}/pipelines/${encodeURIComponent(String(pipelineId))}/jobs?scope[]=${encodeURIComponent(scope)}&per_page=100`,
    );
    return response.json() as Promise<GitLabPipelineJob[]>;
  }

  /** §18.4.3: pipelines of the MR (detached and merged results), newest first. */
  async listMergeRequestPipelines(projectId: number | string, mergeRequestIid: number, signal?: AbortSignal): Promise<GitLabPipelineSummary[]> {
    const response = await this.request(
      `/projects/${encodeURIComponent(String(projectId))}/merge_requests/${mergeRequestIid}/pipelines?per_page=20`,
      signal ? { signal } : {},
    );
    return response.json() as Promise<GitLabPipelineSummary[]>;
  }

  /** §18.4.3: pipelines that ran on exactly this commit, newest first. */
  async listPipelinesForSha(projectId: number | string, sha: string, signal?: AbortSignal): Promise<GitLabPipelineSummary[]> {
    const response = await this.request(
      `/projects/${encodeURIComponent(String(projectId))}/pipelines?sha=${encodeURIComponent(sha)}&per_page=20&order_by=id&sort=desc`,
      signal ? { signal } : {},
    );
    return response.json() as Promise<GitLabPipelineSummary[]>;
  }

  async getPipeline(projectId: number | string, pipelineId: number | string, signal?: AbortSignal): Promise<GitLabPipelineSummary> {
    const response = await this.request(
      `/projects/${encodeURIComponent(String(projectId))}/pipelines/${encodeURIComponent(String(pipelineId))}`,
      signal ? { signal } : {},
    );
    return response.json() as Promise<GitLabPipelineSummary>;
  }

  /** Review evidence samples one page. A named verification job can be on any page. */
  async listPipelineJobsWithArtifacts(
    projectId: number | string,
    pipelineId: number | string,
    signal?: AbortSignal,
    pages: "first" | "all" = "first",
  ): Promise<GitLabPipelineJobDetails[]> {
    const path = `/projects/${encodeURIComponent(String(projectId))}/pipelines/${encodeURIComponent(String(pipelineId))}/jobs?per_page=100`;
    const result = await this.requestPagesUpTo<GitLabPipelineJobDetails>(path, pages === "all" ? 100 : 1, "truncate", true, signal);
    if (pages === "all" && result.truncated) throw new Error("Cannot verify a partial GitLab pipeline job list");
    return result.items;
  }

  async getCommit(projectId: number | string, sha: string, signal?: AbortSignal): Promise<GitLabCommitDetails> {
    const response = await this.request(
      `/projects/${encodeURIComponent(String(projectId))}/repository/commits/${encodeURIComponent(sha)}`,
      signal ? { signal } : {},
    );
    return response.json() as Promise<GitLabCommitDetails>;
  }

  /**
   * §18.4.4: the pipeline's JUnit test report. The body is read as a stream
   * and abandoned past `maxBytes` (`GitLabResponseTooLargeError`), so a huge
   * report never sits in memory whole.
   */
  async getPipelineTestReport(
    projectId: number | string,
    pipelineId: number | string,
    options: { maxBytes: number; signal?: AbortSignal },
  ): Promise<GitLabPipelineTestReport> {
    const response = await this.request(
      `/projects/${encodeURIComponent(String(projectId))}/pipelines/${encodeURIComponent(String(pipelineId))}/test_report`,
      options.signal ? { signal: options.signal } : {},
    );
    return JSON.parse(await readBodyUpTo(response, options.maxBytes)) as GitLabPipelineTestReport;
  }

  async getJobTrace(projectId: number | string, jobId: number | string): Promise<string> {
    const response = await this.request(
      `/projects/${encodeURIComponent(String(projectId))}/jobs/${encodeURIComponent(String(jobId))}/trace`,
    );
    return response.text();
  }

  async retryPipeline(projectId: number | string, pipelineId: number | string): Promise<void> {
    await this.request(
      `/projects/${encodeURIComponent(String(projectId))}/pipelines/${encodeURIComponent(String(pipelineId))}/retry`,
      { method: "POST" },
    );
  }

  async getIssue(projectId: number | string, issueIid: number, signal?: AbortSignal): Promise<GitLabIssueDetails> {
    const response = await this.request(
      `/projects/${encodeURIComponent(String(projectId))}/issues/${issueIid}`, { signal },
    );
    return response.json() as Promise<GitLabIssueDetails>;
  }

  async listIssueNotes(projectId: number | string, issueIid: number): Promise<GitLabIssueNote[]> {
    const response = await this.request(
      `/projects/${encodeURIComponent(String(projectId))}/issues/${issueIid}/notes?per_page=100&sort=asc&order_by=created_at`,
    );
    return response.json() as Promise<GitLabIssueNote[]>;
  }

  /**
   * Scopes of the token this client authenticates with, from
   * `/personal_access_tokens/self`. Distinguishes three cases so callers can
   * fail closed: classic `scopes`, granular PATs (GitLab 19.2+, which report
   * `granular_scopes` and may omit `scopes`), and an instance that does not
   * expose the endpoint at all (404 only — GitLab < 15.5). A 403 or a 2xx
   * with neither field is an error, not "unsupported": the token's real
   * permissions are unknown and callers must fail closed.
   */
  async getCurrentTokenScopes(): Promise<GitLabTokenScopes> {
    let response: Response;
    try {
      response = await this.request("/personal_access_tokens/self");
    } catch (error) {
      if (error instanceof GitLabRequestError && error.statusCode === 404) return { kind: "unsupported" };
      throw error;
    }
    const body = await response.json() as { scopes?: unknown; granular_scopes?: unknown };
    if (Array.isArray(body.scopes) && body.scopes.length > 0) {
      return { kind: "classic", scopes: body.scopes.filter((scope): scope is string => typeof scope === "string") };
    }
    if (Array.isArray(body.granular_scopes)) {
      return { kind: "granular", granularScopes: body.granular_scopes };
    }
    throw new Error("GitLab /personal_access_tokens/self returned neither scopes nor granular_scopes");
  }

  /** `GET /version`: the instance's version and revision (系统设置 · 版本信息). */
  async getVersion(): Promise<{ version: string; revision?: string }> {
    const response = await this.request("/version");
    return response.json() as Promise<{ version: string; revision?: string }>;
  }

  async getCurrentUser(signal?: AbortSignal): Promise<GitLabUserDetails> {
    const response = await this.request("/user", { signal });
    return response.json() as Promise<GitLabUserDetails>;
  }

  /**
   * The caller's effective level on a project.
   *
   * `GET /projects/:id` reports `permissions` as the *requesting user's* own
   * membership, but it leaves both halves null for some inherited memberships
   * (observed on gitlab.com: a Developer inheriting from the parent
   * group gets `{project_access: null, group_access: null}` while
   * `/members/all/:user_id` answers 30). Trusting `permissions` alone therefore
   * denies access to real Developers, so a null reading falls back to the
   * membership endpoint, which is authoritative — `userId` is required for that
   * second call and the fallback is skipped without it.
   */
  async getProjectAccessLevel(projectId: number | string, userId?: number, signal?: AbortSignal): Promise<number> {
    return (await this.getProjectWithAccessLevel(projectId, userId, signal)).level;
  }

  /** Reuse the membership read for callers that also need the current namespace. */
  async getProjectWithAccessLevel(projectId: number | string, userId?: number, signal?: AbortSignal) {
    const project = await this.getProject(projectId, signal);
    const fromPermissions = Math.max(
      project.permissions?.project_access?.access_level ?? 0,
      project.permissions?.group_access?.access_level ?? 0,
    );
    // Only a zero is ambiguous: any positive level is already the real answer,
    // and paying a second request for it would double the cost of every check.
    if (fromPermissions > 0 || userId === undefined) return { project, level: fromPermissions };
    const member = await this.getProjectMemberAll(projectId, userId, signal);
    return { project, level: member?.access_level ?? 0 };
  }

  async getProjectMemberAccessLevel(projectId: number | string, userId: number): Promise<number> {
    const response = await this.request(
      `/projects/${encodeURIComponent(String(projectId))}/members/all/${userId}`,
    );
    const member = await response.json() as GitLabProjectMember;
    return member.access_level ?? 0;
  }

  /**
   * Projects the current token's identity belongs to.
   *
   * `minAccessLevel` is omitted when unset so Guest memberships are included.
   * Pass `page` to fetch exactly one GitLab page (`truncated` then means Link
   * rel=next is present). Without `page`, the walk is the same as before:
   * `maxPages` truncates, otherwise it throws after 100 pages.
   */
  async listMemberProjects(
    options: {
      minAccessLevel?: number;
      archived?: boolean;
      maxPages?: number;
      page?: number;
      perPage?: number;
      search?: string;
    } = { minAccessLevel: 40 },
  ): Promise<{ items: GitLabProject[]; truncated: boolean }> {
    const params = new URLSearchParams({
      membership: "true",
      archived: String(options.archived ?? false),
      simple: "false",
      per_page: String(options.perPage ?? 100),
      order_by: options.search ? "similarity" : "id",
      sort: options.search ? "desc" : "asc",
    });
    if (options.minAccessLevel !== undefined) {
      params.set("min_access_level", String(options.minAccessLevel));
    }
    if (options.search) {
      params.set("search", options.search);
      params.set("search_namespaces", "true");
    }
    if (options.page !== undefined) {
      params.set("page", String(options.page));
      return this.requestOnePage<GitLabProject>(`/projects?${params.toString()}`);
    }
    return options.maxPages === undefined
      ? this.requestPagesUpTo<GitLabProject>(`/projects?${params.toString()}`, 100, "throw")
      : this.requestPagesUpTo<GitLabProject>(`/projects?${params.toString()}`, options.maxPages, "truncate");
  }

  /**
   * Groups the current token's identity belongs to at `minAccessLevel` or
   * above, inherited membership included.
   *
   * `all_available=false` is load-bearing: the default lists every public group
   * on the instance, and `min_access_level` does not filter those, so a picker
   * built on it would fill up with paths the caller cannot act on.
   *
   * The response carries no membership level for the caller (unlike projects,
   * which expose `permissions`), so callers must not infer one from this list.
   */
  async listMemberGroups(
    options: {
      minAccessLevel?: number;
      maxPages?: number;
      page?: number;
      perPage?: number;
      search?: string;
    } = { minAccessLevel: 40 },
  ): Promise<{ items: GitLabGroup[]; truncated: boolean }> {
    const params = new URLSearchParams({
      all_available: "false",
      per_page: String(options.perPage ?? 100),
      order_by: "path",
      sort: "asc",
    });
    if (options.minAccessLevel !== undefined) {
      params.set("min_access_level", String(options.minAccessLevel));
    }
    if (options.search) params.set("search", options.search);
    if (options.page !== undefined) {
      params.set("page", String(options.page));
      return this.requestOnePage<GitLabGroup>(`/groups?${params.toString()}`);
    }
    return options.maxPages === undefined
      ? this.requestPagesUpTo<GitLabGroup>(`/groups?${params.toString()}`, 100, "throw")
      : this.requestPagesUpTo<GitLabGroup>(`/groups?${params.toString()}`, options.maxPages, "truncate");
  }

  /**
   * `signal` lets a caller with its own deadline cut the request short rather
   * than waiting out `requestTimeoutMs`; it is combined with that timeout, not
   * substituted for it.
   */
  async getProject(projectId: number | string, signal?: AbortSignal): Promise<GitLabProject> {
    const response = await this.request(
      `/projects/${encodeURIComponent(String(projectId))}`,
      signal ? { signal } : {},
    );
    return response.json() as Promise<GitLabProject>;
  }

  /** Effective (direct or inherited) membership; undefined when the user is not a member at all. */
  async getProjectMemberAll(
    projectId: number | string,
    userId: number,
    signal?: AbortSignal,
  ): Promise<GitLabProjectMember | undefined> {
    try {
      const response = await this.request(
        `/projects/${encodeURIComponent(String(projectId))}/members/all/${encodeURIComponent(String(userId))}`,
        signal ? { signal } : {},
      );
      return await response.json() as GitLabProjectMember;
    } catch (error) {
      if (isGitLabNotFoundError(error)) return undefined;
      throw error;
    }
  }

  /** Direct project membership only; undefined when access is inherited or absent. */
  async getProjectDirectMember(projectId: number | string, userId: number): Promise<GitLabProjectMember | undefined> {
    try {
      const response = await this.request(
        `/projects/${encodeURIComponent(String(projectId))}/members/${encodeURIComponent(String(userId))}`,
      );
      return await response.json() as GitLabProjectMember;
    } catch (error) {
      if (isGitLabNotFoundError(error)) return undefined;
      throw error;
    }
  }

  /** Effective (direct or inherited) group membership; undefined when the user is not a member at all. */
  async getGroupMemberAll(
    groupPath: number | string,
    userId: number,
    signal?: AbortSignal,
  ): Promise<GitLabGroupMember | undefined> {
    try {
      const response = await this.request(
        `/groups/${encodeURIComponent(String(groupPath))}/members/all/${encodeURIComponent(String(userId))}`,
        signal ? { signal } : {},
      );
      return await response.json() as GitLabGroupMember;
    } catch (error) {
      if (isGitLabNotFoundError(error)) return undefined;
      throw error;
    }
  }

  /** Looks a user up by numeric id; undefined once the account has been deleted. */
  async getUser(userId: number | string): Promise<GitLabUserDetails | undefined> {
    try {
      const response = await this.request(`/users/${encodeURIComponent(String(userId))}`);
      return await response.json() as GitLabUserDetails;
    } catch (error) {
      if (isGitLabNotFoundError(error)) return undefined;
      throw error;
    }
  }

  async addProjectMember(projectId: number | string, userId: number, accessLevel: number): Promise<GitLabProjectMember> {
    const response = await this.request(`/projects/${encodeURIComponent(String(projectId))}/members`, {
      method: "POST",
      body: JSON.stringify({ user_id: userId, access_level: accessLevel }),
      headers: { "content-type": "application/json" },
    });
    return response.json() as Promise<GitLabProjectMember>;
  }

  async updateProjectMember(projectId: number | string, userId: number, accessLevel: number): Promise<GitLabProjectMember> {
    const response = await this.request(
      `/projects/${encodeURIComponent(String(projectId))}/members/${encodeURIComponent(String(userId))}`,
      {
        method: "PUT",
        body: JSON.stringify({ access_level: accessLevel }),
        headers: { "content-type": "application/json" },
      },
    );
    return response.json() as Promise<GitLabProjectMember>;
  }

  async listProjectHooks(projectId: number | string): Promise<GitLabProjectHook[]> {
    return this.requestAllPages<GitLabProjectHook>(
      `/projects/${encodeURIComponent(String(projectId))}/hooks?per_page=100`,
    );
  }

  async createProjectHook(projectId: number | string, hook: GitLabProjectHookInput): Promise<GitLabProjectHook> {
    const response = await this.request(`/projects/${encodeURIComponent(String(projectId))}/hooks`, {
      method: "POST",
      body: JSON.stringify(hook),
      headers: { "content-type": "application/json" },
    });
    return response.json() as Promise<GitLabProjectHook>;
  }

  async updateProjectHook(
    projectId: number | string,
    hookId: number,
    hook: GitLabProjectHookInput,
  ): Promise<GitLabProjectHook> {
    const response = await this.request(
      `/projects/${encodeURIComponent(String(projectId))}/hooks/${encodeURIComponent(String(hookId))}`,
      {
        method: "PUT",
        body: JSON.stringify(hook),
        headers: { "content-type": "application/json" },
      },
    );
    return response.json() as Promise<GitLabProjectHook>;
  }

  /** Deletes a project hook. Resolves `false` when it was already gone (404). */
  async deleteProjectHook(projectId: number | string, hookId: number): Promise<boolean> {
    try {
      await this.request(
        `/projects/${encodeURIComponent(String(projectId))}/hooks/${encodeURIComponent(String(hookId))}`,
        { method: "DELETE" },
      );
      return true;
    } catch (error) {
      if (isGitLabNotFoundError(error)) return false;
      throw error;
    }
  }

  /** Removes a direct project member. Resolves `false` when there was no direct membership (404). */
  async removeProjectMember(projectId: number | string, userId: number): Promise<boolean> {
    try {
      await this.request(
        `/projects/${encodeURIComponent(String(projectId))}/members/${encodeURIComponent(String(userId))}`,
        { method: "DELETE" },
      );
      return true;
    } catch (error) {
      if (isGitLabNotFoundError(error)) return false;
      throw error;
    }
  }

  async getUserByUsername(username: string): Promise<GitLabUserDetails | undefined> {
    const response = await this.request(`/users?username=${encodeURIComponent(username)}`);
    const users = await response.json() as GitLabUserDetails[];
    return users[0];
  }

  async updateMergeRequestReviewers(request: UpdateMergeRequestReviewersRequest): Promise<GitLabMergeRequestDetails | undefined> {
    const response = await this.request(
      `/projects/${encodeURIComponent(String(request.projectId))}/merge_requests/${request.mergeRequestIid}`,
      {
        method: "PUT",
        body: JSON.stringify({ reviewer_ids: request.reviewerIds }),
        headers: { "content-type": "application/json" },
      },
    );
    return jsonOrUndefined<GitLabMergeRequestDetails>(response);
  }

  async findIssueImplementationMergeRequest(input: {
    projectId: number; sourceBranch: string; targetBranch: string; headSha: string; taskId: string; planHash?: string; approvalNoteId?: string;
  }): Promise<GitLabCreatedMergeRequest | undefined> {
    const query = new URLSearchParams({ scope: "all", state: "all", source_branch: input.sourceBranch,
      target_branch: input.targetBranch, per_page: "100" });
    const matches = await this.requestAllPages<{ iid: number; web_url?: string; source_branch: string; target_branch: string;
      source_project_id: number; target_project_id: number; sha: string; description?: string }>(
      `/projects/${input.projectId}/merge_requests?${query}`);
    if (!matches.length) return undefined;
    const match = matches[0];
    if (matches.length !== 1 || !Number.isSafeInteger(match.iid) || match.iid <= 0 ||
        match.source_project_id !== input.projectId || match.target_project_id !== input.projectId ||
        match.source_branch !== input.sourceBranch || match.target_branch !== input.targetBranch || match.sha !== input.headSha ||
        !match.description?.includes(`Implementation task: \`${input.taskId}\``) ||
        (input.approvalNoteId !== undefined && !match.description.split(/\r?\n/).includes(`Approval note: ${input.approvalNoteId}`)) ||
        (input.planHash === undefined
          ? match.description.includes("Approved plan:")
          : !match.description.includes(`Approved plan: \`${input.planHash}\``))) {
      throw new Error("Issue implementation merge request does not match its task, plan or pushed commit");
    }
    return { iid: match.iid, webUrl: match.web_url };
  }

  async createDraftMergeRequest(request: CreateDraftMergeRequestRequest): Promise<GitLabCreatedMergeRequest> {
    const response = await this.request(
      `/projects/${encodeURIComponent(String(request.projectId))}/merge_requests`,
      {
        method: "POST",
        body: JSON.stringify({
          source_branch: request.sourceBranch,
          target_branch: request.targetBranch,
          title: request.title,
          description: request.description,
          remove_source_branch: request.removeSourceBranch ?? true,
          draft: true,
          ...(request.reviewerIds?.length ? { reviewer_ids: request.reviewerIds } : {}),
        }),
        headers: { "content-type": "application/json" },
      },
    );
    const body = await response.json() as { iid?: number; web_url?: string };
    if (typeof body.iid !== "number") {
      throw new Error("GitLab create draft merge request response missing iid");
    }
    return {
      iid: body.iid,
      webUrl: body.web_url,
    };
  }

  /**
   * Follows `Link: <…>; rel="next"` until exhausted. A next URL is only
   * followed when it stays under this client's API base: the token travels in
   * the request headers, so an unexpected host in `Link` must not receive it.
   *
   * `onLimit` decides what hitting `maxPages` means. Callers that need a
   * complete list keep the default and get an error; a picker that only has to
   * offer *some* choices passes "truncate" and takes the pages it got.
   */
  private async requestAllPages<T>(
    path: string,
    maxPages = 100,
    onLimit: "throw" | "truncate" = "throw",
  ): Promise<T[]> {
    return (await this.requestPagesUpTo<T>(path, maxPages, onLimit)).items;
  }

  /**
   * One GitLab page. `truncated` is true when Link rel=next is present; the
   * next URL is not followed. Off-origin Links are ignored rather than fetched.
   */
  private async requestOnePage<T>(path: string, signal?: AbortSignal): Promise<{ items: T[]; truncated: boolean }> {
    const response = await this.request(`${this.apiBase}${path}`, { signal }, { absolute: true });
    const page = await response.json() as T[];
    if (!Array.isArray(page)) {
      throw new Error("GitLab paginated response was not an array");
    }
    const next = nextLinkUrl(response.headers.get("link"));
    const headerPage = Number(response.headers.get("x-next-page"));
    return { items: page, truncated: Boolean(next) || (Number.isSafeInteger(headerPage) && headerPage > 0) };
  }

  /**
   * Same walk as `requestAllPages`, but reports whether the page budget cut the
   * list short. Callers cannot infer that from the item count: a GitLab instance
   * may cap `per_page` below what was asked for, so a truncated list can be far
   * shorter than `maxPages * per_page`.
   */
  private async requestPagesUpTo<T>(
    path: string,
    maxPages: number,
    onLimit: "throw" | "truncate",
    fixedResource = false,
    signal?: AbortSignal,
  ): Promise<{ items: T[]; truncated: boolean }> {
    const items: T[] = [];
    let next: string | undefined = `${this.apiBase}${path}`;
    let pages = 0;
    while (next) {
      if (pages >= maxPages) {
        if (onLimit === "truncate") return { items, truncated: true };
        throw new Error(`GitLab pagination exceeded ${maxPages} pages`);
      }
      pages += 1;
      const response = await this.request(next, { signal }, { absolute: true });
      const page = await response.json() as T[];
      if (!Array.isArray(page)) {
        throw new Error("GitLab paginated response was not an array");
      }
      items.push(...page);
      next = nextLinkUrl(response.headers.get("link"));
      if (fixedResource) {
        // Only copy the next page number. Never switch projects or change the requested order.
        const url = new URL(this.apiBase + path);
        const link = next ? new URL(next, url) : undefined;
        const pageNumber = link?.searchParams.get("page") || response.headers.get("x-next-page");
        if (!next && !pageNumber) break;
        if ((link && (link.origin !== url.origin || link.pathname !== url.pathname)) ||
            Number(pageNumber) !== pages + 1) return { items, truncated: true };
        url.searchParams.set("page", String(pages + 1));
        next = url.href;
      }
      if (next && !this.isSameApiOrigin(next)) {
        throw new Error("GitLab pagination Link pointed outside the configured API origin");
      }
    }
    return { items, truncated: false };
  }

  private isSameApiOrigin(url: string): boolean {
    try {
      const candidate = new URL(url);
      const base = new URL(this.apiBase);
      return candidate.origin === base.origin && candidate.pathname.startsWith(base.pathname);
    } catch {
      return false;
    }
  }

  private async request(path: string, init: RequestInit = {}, options: { absolute?: boolean } = {}): Promise<Response> {
    await this.config.beforeRequest?.();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.requestTimeoutMs);
    // Combined, not replaced: honouring only the caller's signal would silently
    // drop the per-request timeout, so a caller passing a deadline signal would
    // hang forever on a GitLab that never answers.
    const signal = init.signal
      ? AbortSignal.any([init.signal, controller.signal])
      : controller.signal;
    let response: Response;
    try {
      response = await fetch(options.absolute ? path : `${this.apiBase}${path}`, {
        ...init,
        signal,
        headers: {
          ...(this.config.authType === "bearer"
            ? { authorization: `Bearer ${this.config.token}` }
            : { "PRIVATE-TOKEN": this.config.token }),
          ...(init.headers ?? {}),
        },
      });
    } catch (error) {
      if (controller.signal.aborted) {
        throw new Error(`GitLab request timed out after ${this.requestTimeoutMs}ms`);
      }
      throw error;
    } finally {
      clearTimeout(timeout);
    }

    if (!response.ok) {
      const text = await response.text();
      throw new GitLabRequestError(response.status, text, response.headers.get("retry-after") ?? undefined);
    }

    return response;
  }
}

export interface GitLabUploadDownload {
  body: ReadableStream<Uint8Array> | null;
  contentType: string;
  contentLength?: string;
}

export class GitLabRequestError extends Error {
  readonly statusCode: number;
  readonly responseText: string;

  constructor(statusCode: number, responseText: string, readonly retryAfter?: string) {
    super(`GitLab request failed ${statusCode}: ${responseText}`);
    this.statusCode = statusCode;
    this.responseText = responseText;
  }
}

export function isGitLabNotFoundError(error: unknown): boolean {
  if (error instanceof GitLabRequestError) {
    return error.statusCode === 404;
  }
  if (typeof error === "object" && error !== null) {
    const status = (error as { statusCode?: unknown; status?: unknown }).statusCode ??
      (error as { statusCode?: unknown; status?: unknown }).status;
    if (status === 404) {
      return true;
    }
  }
  const message = error instanceof Error ? error.message : String(error);
  return /\bGitLab request failed 404\b/.test(message);
}

export class GitLabInvalidTextEncodingError extends Error {
  constructor() {
    super("GitLab response is not valid UTF-8");
  }
}

/** The body as text, or `GitLabResponseTooLargeError` once it passes `maxBytes`. */
export async function readBodyUpTo(response: Response, maxBytes: number, strictUtf8 = false): Promise<string> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new GitLabResponseTooLargeError(maxBytes);
  }
  if (!response.body) {
    return "";
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: strictUtf8 });
  const decode = (value?: Uint8Array): string => {
    try {
      return decoder.decode(value, { stream: value !== undefined });
    } catch {
      throw new GitLabInvalidTextEncodingError();
    }
  };
  let text = "";
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decode();
      total += value.byteLength;
      if (total > maxBytes) throw new GitLabResponseTooLargeError(maxBytes);
      text += decode(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  }
}

async function jsonOrUndefined<T>(response: Response): Promise<T | undefined> {
  const text = await response.text();
  return text ? JSON.parse(text) as T : undefined;
}

function mergeRequestPath(projectId: number | string, mergeRequestIid: number): string {
  return `/projects/${encodeURIComponent(String(projectId))}/merge_requests/${mergeRequestIid}`;
}

function positionBody(position: GitLabDiscussionPosition): Record<string, unknown> {
  return {
    position_type: "text",
    base_sha: position.baseSha,
    start_sha: position.startSha,
    head_sha: position.headSha,
    old_path: position.oldPath,
    new_path: position.newPath,
    ...(typeof position.oldLine === "number" ? { old_line: position.oldLine } : {}),
    ...(typeof position.newLine === "number" ? { new_line: position.newLine } : {}),
    ...(position.lineRange
      ? { line_range: { start: lineRangePointBody(position.lineRange.start), end: lineRangePointBody(position.lineRange.end) } }
      : {}),
  };
}

/**
 * A position GitLab returned, sent back as-is: only the fields its
 * `positional` params declare, nulls dropped. Undefined when the required
 * shas or type are missing, i.e. the draft has no usable position.
 */
function draftPositionBody(position: GitLabDiscussionNotePosition): Record<string, unknown> | undefined {
  if (!position.base_sha || !position.start_sha || !position.head_sha || !position.position_type) return undefined;
  if (!position.old_path && !position.new_path) return undefined;
  const body: Record<string, unknown> = {};
  for (const key of ["base_sha", "start_sha", "head_sha", "position_type", "old_path", "new_path"] as const) {
    if (typeof position[key] === "string") body[key] = position[key];
  }
  for (const key of ["old_line", "new_line", "width", "height", "x", "y"] as const) {
    if (typeof position[key] === "number") body[key] = position[key];
  }
  const range = position.line_range;
  if (range?.start && range.end) body["line_range"] = { start: rangePointOf(range.start), end: rangePointOf(range.end) };
  return body;
}

function rangePointOf(point: GitLabLineRangePoint): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  for (const key of ["line_code", "type"] as const) {
    if (typeof point[key] === "string") body[key] = point[key];
  }
  for (const key of ["old_line", "new_line"] as const) {
    if (typeof point[key] === "number") body[key] = point[key];
  }
  return body;
}

function lineRangePointBody(point: GitLabDiscussionLineRangePoint): Record<string, unknown> {
  return {
    line_code: point.lineCode,
    type: point.type,
    ...(typeof point.oldLine === "number" ? { old_line: point.oldLine } : {}),
    ...(typeof point.newLine === "number" ? { new_line: point.newLine } : {}),
  };
}

const NOTE_RENDERINGS_QUERY = `query($project: ID!, $iid: String!, $after: String) {
  project(fullPath: $project) {
    mergeRequest(iid: $iid) {
      discussions(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { notes { nodes { id bodyHtml url awardEmoji { nodes { name user { username } } } } } }
      }
    }
  }
}`;

interface NoteRenderingsQuery {
  project?: {
    mergeRequest?: {
      discussions?: {
        pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
        nodes?: Array<{
          notes?: {
            nodes?: Array<{
              id?: string;
              bodyHtml?: string | null;
              url?: string | null;
              awardEmoji?: { nodes?: Array<{ name?: string; user?: { username?: string } | null } | null> };
            } | null>;
          };
        } | null>;
      } | null;
    } | null;
  } | null;
}

function encodedNoteId(noteId: number | string): string {
  const value = String(noteId);
  if (!/^\d+$/.test(value)) {
    throw new Error(`Invalid GitLab note id: ${value}`);
  }
  return encodeURIComponent(value);
}

export function nextLinkUrl(header: string | null): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(",")) {
    const match = part.trim().match(/^<([^>]+)>\s*;(.*)$/);
    if (!match) continue;
    if (/(?:^|;)\s*rel\s*=\s*"?next"?\s*(?:;|$)/i.test(match[2]!)) {
      return match[1];
    }
  }
  return undefined;
}
