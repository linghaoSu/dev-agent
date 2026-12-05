// Minimal GitLab REST v4 client for e2e scenario driving.
//
// Two tokens are used deliberately:
//  - `botToken`: the production bot account (GITLAB_FE_PR_TOKEN). Used for
//    actions that must appear to originate from the bot, e.g. self-assigning
//    as reviewer (shouldConsiderBotSelfReviewTask, packages/gitlab/src/webhook.ts:207)
//    and creating the MR/branch/commit the bot will review.
//  - `driverToken`: a separate non-bot account (E2E_DRIVER_TOKEN). Required
//    because the webhook handler discards the bot's own note/issue events
//    (packages/gitlab/src/webhook.ts, checks against config.botUsername), so
//    issue assignment and slash-command notes must come from a different user.
//
// This is intentionally thin: just enough REST calls for the two e2e
// scenarios, not a general-purpose GitLab SDK.

export interface GitLabClientOptions {
  gitlabUrl: string;
  projectId: number;
  sandboxPath: string;
  botToken: string;
  driverToken: string;
  /**
   * Optional token for an account with less than Developer access on the
   * sandbox project (E2E_GUEST_TOKEN). Only the developer-access rejection
   * scenario uses it; see E2eEnv.guestToken for why the driver cannot stand
   * in for it.
   */
  guestToken?: string;
}

export interface GitLabMr {
  iid: number;
  id: number;
  web_url: string;
  state: string;
  source_branch: string;
  target_branch: string;
}

export interface GitLabIssue {
  iid: number;
  id: number;
  web_url: string;
}

export interface GitLabNote {
  id: number;
  body: string;
  author: { username: string };
  created_at: string;
  system: boolean;
}

export interface GitLabDiscussion {
  id: string;
  notes: GitLabNote[];
}

export class GitLabE2eClient {
  private readonly apiBase: string;
  private defaultBranchPromise: Promise<string> | undefined;
  private pathWithNamespacePromise: Promise<string> | undefined;

  constructor(private readonly options: GitLabClientOptions) {
    this.apiBase = `${options.gitlabUrl}/api/v4`;
  }

  /** The sandbox project's actual default branch (e.g. "master"). */
  async defaultBranch(): Promise<string> {
    this.defaultBranchPromise ??= this.request<{ default_branch: string }>(
      this.options.botToken,
      "GET",
      this.projectPath,
    ).then((project) => project.default_branch);
    return this.defaultBranchPromise;
  }

  /**
   * The sandbox project's `path_with_namespace`, as GitLab reports it.
   *
   * Needed by tests that hand-build a webhook payload: validateProject
   * (packages/gitlab/src/webhook.ts:660) requires the field, and
   * validateMergeRequestProjectRefs compares it against the MR's own project
   * refs, so a wrong value is rejected with 400 before the handler runs.
   * Compare the live path to the separately configured sandbox path before
   * mutating repository objects.
   */
  async pathWithNamespace(): Promise<string> {
    this.pathWithNamespacePromise ??= this.request<{ path_with_namespace: string }>(
      this.options.botToken,
      "GET",
      this.projectPath,
    ).then((project) => project.path_with_namespace);
    return this.pathWithNamespacePromise;
  }

  async assertSandbox(projectId = this.options.projectId): Promise<void> {
    if (projectId !== this.options.projectId ||
        !this.options.sandboxPath.trim() ||
        await this.pathWithNamespace() !== this.options.sandboxPath) {
      throw new Error("GitLab project identity does not match the configured disposable sandbox");
    }
  }

  private async request<T>(
    token: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> {
    if (method !== "GET") await this.assertSandbox();
    const url = `${this.apiBase}${path}`;
    const response = await fetch(url, {
      method,
      headers: {
        "PRIVATE-TOKEN": token,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new Error(`GitLab API ${method} ${path} failed: ${response.status} ${response.statusText} ${text}`);
    }
    if (response.status === 204) {
      return undefined as T;
    }
    return (await response.json()) as T;
  }

  private get projectPath(): string {
    return `/projects/${this.options.projectId}`;
  }

  // --- branches / commits (bot token) -----------------------------------

  async createBranch(branchName: string, ref?: string): Promise<{ name: string }> {
    const baseRef = ref ?? (await this.defaultBranch());
    const params = new URLSearchParams({ branch: branchName, ref: baseRef });
    return this.request(this.options.botToken, "POST", `${this.projectPath}/repository/branches?${params.toString()}`);
  }

  /**
   * Commit a file on a branch.
   *
   * `actor` selects the authoring token and therefore the webhook payload's
   * `user.username`. This matters: `shouldConsiderMergeRequestReviewTask`
   * (packages/gitlab/src/webhook.ts) drops any merge_request webhook whose
   * actor is the bot itself, so a bot-authored push to an MR source branch
   * never produces MR_UPDATED_REVIEW. Pass `actor: "driver"` whenever the
   * push is meant to trigger a re-review.
   */
  async commitFile(input: {
    branch: string;
    filePath: string;
    content: string;
    commitMessage: string;
    action?: "create" | "update";
    actor?: "bot" | "driver";
  }): Promise<{ id: string }> {
    const token = input.actor === "driver" ? this.options.driverToken : this.options.botToken;
    return this.request(token, "POST", `${this.projectPath}/repository/commits`, {
      branch: input.branch,
      commit_message: input.commitMessage,
      actions: [
        {
          action: input.action ?? "create",
          file_path: input.filePath,
          content: input.content,
        },
      ],
    });
  }

  async findBranchesByPrefix(prefix: string): Promise<string[]> {
    const query = new URLSearchParams({ search: `^${prefix}`, per_page: "100" });
    const branches = await this.request<Array<{ name: string }>>(
      this.options.botToken, "GET", `${this.projectPath}/repository/branches?${query}`,
    );
    return branches.map(({ name }) => name).filter(name => name.startsWith(prefix));
  }

  async deleteBranch(branchName: string): Promise<void> {
    await this.request(
      this.options.botToken,
      "DELETE",
      `${this.projectPath}/repository/branches/${encodeURIComponent(branchName)}`,
    );
  }

  // --- merge requests (bot token) ----------------------------------------

  async createMr(input: {
    sourceBranch: string;
    targetBranch?: string;
    title: string;
    description?: string;
  }): Promise<GitLabMr> {
    return this.request(this.options.botToken, "POST", `${this.projectPath}/merge_requests`, {
      source_branch: input.sourceBranch,
      target_branch: input.targetBranch ?? (await this.defaultBranch()),
      title: input.title,
      description: input.description,
    });
  }

  /** Bot self-assigns as reviewer, which is the trigger for shouldConsiderBotSelfReviewTask. */
  async setMrReviewers(mrIid: number, reviewerUserIds: number[]): Promise<GitLabMr> {
    return this.request(this.options.botToken, "PUT", `${this.projectPath}/merge_requests/${mrIid}`, {
      reviewer_ids: reviewerUserIds,
    });
  }

  async closeMr(mrIid: number): Promise<GitLabMr> {
    return this.request(this.options.botToken, "PUT", `${this.projectPath}/merge_requests/${mrIid}`, {
      state_event: "close",
    });
  }

  async getMr(mrIid: number): Promise<GitLabMr> {
    return this.request(this.options.botToken, "GET", `${this.projectPath}/merge_requests/${mrIid}`);
  }

  /** Commits on an MR's source branch (used to verify commit author/committer identity, regression #9). */
  async getMrCommits(mrIid: number): Promise<Array<{
    id: string;
    author_name: string;
    author_email: string;
    /**
     * Full commit message including trailers. GitLab's MR-commits endpoint
     * always returns it; typed optional anyway so a payload shape change
     * surfaces as a readable assertion failure rather than a TypeError.
     */
    message?: string;
    committer_name?: string;
    committer_email?: string;
  }>> {
    return this.request(this.options.botToken, "GET", `${this.projectPath}/merge_requests/${mrIid}/commits`);
  }

  async findMrs(query: { sourceBranchStartsWith?: string; state?: string } = {}): Promise<GitLabMr[]> {
    const params = new URLSearchParams();
    if (query.state) params.set("state", query.state);
    const mrs = await this.request<GitLabMr[]>(
      this.options.botToken,
      "GET",
      `${this.projectPath}/merge_requests?${params.toString()}`,
    );
    if (!query.sourceBranchStartsWith) return mrs;
    return mrs.filter((mr) => mr.source_branch.startsWith(query.sourceBranchStartsWith!));
  }

  async getMrNotes(mrIid: number): Promise<GitLabNote[]> {
    return this.request(this.options.botToken, "GET", `${this.projectPath}/merge_requests/${mrIid}/notes`);
  }

  async getMrDiscussions(mrIid: number): Promise<GitLabDiscussion[]> {
    return this.request(this.options.botToken, "GET", `${this.projectPath}/merge_requests/${mrIid}/discussions`);
  }

  async postNote(mrIid: number, body: string): Promise<GitLabNote> {
    return this.request(this.options.botToken, "POST", `${this.projectPath}/merge_requests/${mrIid}/notes`, { body });
  }

  /**
   * Slash commands on an MR (e.g. `/review`, `/cancel`) must come from a
   * non-bot user — the webhook handler discards notes authored by
   * config.botUsername (shouldProcessSlashCommand, packages/gitlab/src/webhook.ts).
   */
  async postMrNoteAsDriver(mrIid: number, body: string): Promise<GitLabNote> {
    return this.request(this.options.driverToken, "POST", `${this.projectPath}/merge_requests/${mrIid}/notes`, { body });
  }

  /**
   * Posts a note as the sub-Developer guest account. Throws if
   * E2E_GUEST_TOKEN is not configured — callers must skip themselves on
   * `env.guestToken === undefined` rather than silently falling back to the
   * driver, which would turn the assertion into a false pass.
   */
  async postMrNoteAsGuest(mrIid: number, body: string): Promise<GitLabNote> {
    const token = this.options.guestToken;
    if (!token) {
      throw new Error("postMrNoteAsGuest requires E2E_GUEST_TOKEN to be exported");
    }
    return this.request(token, "POST", `${this.projectPath}/merge_requests/${mrIid}/notes`, { body });
  }

  /**
   * The caller's effective access level on the sandbox project, or 0 when the
   * account is not a member at all (GitLab answers 404 for a non-member).
   * Mirrors what authorizeWriteSlashCommand reads server-side
   * (GET /projects/:id/members/all/:userId, apps/server/src/http/gitlab-webhook.ts),
   * so a scenario can verify its actor really is below Developer (30) before
   * asserting on the rejection path.
   */
  async projectAccessLevel(token: string): Promise<number> {
    const user = await this.request<{ id: number }>(token, "GET", "/user");
    try {
      const member = await this.request<{ access_level: number }>(
        token,
        "GET",
        `${this.projectPath}/members/all/${user.id}`,
      );
      return member.access_level;
    } catch {
      return 0;
    }
  }

  // --- issues (driver token: issue assignment/slash notes must NOT be the bot) --

  async createIssue(input: { title: string; description?: string }): Promise<GitLabIssue> {
    return this.request(this.options.driverToken, "POST", `${this.projectPath}/issues`, {
      title: input.title,
      description: input.description,
    });
  }

  async assignIssue(issueIid: number, assigneeUserIds: number[]): Promise<GitLabIssue> {
    return this.request(this.options.driverToken, "PUT", `${this.projectPath}/issues/${issueIid}`, {
      assignee_ids: assigneeUserIds,
    });
  }

  async closeIssue(issueIid: number): Promise<GitLabIssue> {
    return this.request(this.options.driverToken, "PUT", `${this.projectPath}/issues/${issueIid}`, {
      state_event: "close",
    });
  }

  /** Slash commands (e.g. `/plan revise ...`) must come from the driver, not the bot. */
  async postIssueNote(issueIid: number, body: string): Promise<GitLabNote> {
    return this.request(this.options.driverToken, "POST", `${this.projectPath}/issues/${issueIid}/notes`, { body });
  }

  async getIssueNotes(issueIid: number): Promise<GitLabNote[]> {
    return this.request(this.options.driverToken, "GET", `${this.projectPath}/issues/${issueIid}/notes`);
  }

  /** Resolves a username to a GitLab user id (needed for reviewer_ids/assignee_ids). */
  async findUserId(username: string, token: string): Promise<number> {
    const users = await this.request<Array<{ id: number; username: string }>>(
      token,
      "GET",
      `/users?username=${encodeURIComponent(username)}`,
    );
    const match = users.find((user) => user.username === username);
    if (!match) {
      throw new Error(`GitLab user not found: ${username}`);
    }
    return match.id;
  }

  async botUserId(botUsername: string): Promise<number> {
    return this.findUserId(botUsername, this.options.botToken);
  }
}
