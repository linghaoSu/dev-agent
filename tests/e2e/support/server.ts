// Thin client for the e2e server's operator HTTP API (apps/server/src/app.ts
// routes). The e2e stack runs without GitLab OAuth, so the API is unauthenticated.
//
// Imported by relative path (not the `@ci-agent/shared` package specifier)
// because `tests/` has no local node_modules/@ci-agent symlink — only
// apps/*/packages/* workspace packages get that symlink from pnpm.
import type { LogStream, Task } from "../../../packages/shared/src/types.ts";
import type {
  MergeRequestReviewViewRef,
  ProjectReviewViewSettings,
  ReviewViewScopeMode,
  ReviewViewResponse,
} from "../../../packages/shared/src/review-view.ts";
import type { AgentTokenUsageSummary } from "../../../packages/shared/src/agent-transcript.ts";

export interface E2eServerClientOptions {
  baseUrl: string;
}

export interface TaskListFilter {
  mergeRequestIid?: number;
  issueIid?: number;
  trigger?: string | string[];
  /**
   * Drop tasks whose id is in this set — the clock-skew-proof replacement for
   * a `createdAfter` timestamp cursor. Build it with {@link E2eServerClient.snapshotTaskIds}.
   *
   * WHY NO TIMESTAMP CURSOR EXISTS HERE (do not add one back):
   * `task.createdAt` is stamped by the *server* host, while any cursor a test
   * could compute (`new Date().toISOString()`) is stamped by the *CI runner*
   * host. Those are two different machines with a sub-second clock offset
   * whose sign is not fixed, so every `createdAt`-vs-local-time comparison is
   * flaky in both directions:
   *   - waiting ("a new task appeared"): server clock behind runner ->
   *     the freshly created task is filtered out -> false FAILURE
   *     (observed: a prior CI run, regression.e2e.ts (#34), 120s timeout with
   *     "Last matching task seen: <none>" while the task had in fact completed).
   *   - absence ("no task was created"): server clock behind runner ->
   *     a task that *was* wrongly created is filtered out -> false PASS,
   *     i.e. a silently useless assertion.
   * Task ids are host-independent, so snapshot-and-exclude has neither failure
   * mode. Comparing two `createdAt` values against *each other* is still fine —
   * both come from the same server clock.
   */
  excludeIds?: ReadonlySet<string>;
}

export interface AgentLogRow {
  /**
   * Typed as the shared LogStream union rather than `string` so these rows
   * feed parseAgentTranscript/parseAgentTokenUsage directly. The server only
   * ever serializes LogStream values here (apps/server/src/store.ts), so the
   * narrowing is faithful to the wire format, not a convenience cast.
   */
  stream: LogStream;
  message: string;
  timestamp: string;
}

/** The `GET /api/tasks/:taskId` response envelope (apps/server/src/http/task-detail.ts:77-123). */
export interface TaskEnvelope {
  task: Task;
  logs: AgentLogRow[];
  tokenUsage?: AgentTokenUsageSummary;
}

export interface ApprovalItem {
  id: string;
  type: "issue" | "merge_request";
  approvalStatus: string;
  planHash: string;
  task: Task;
  target: { iid?: number; kind: string; title?: string; webUrl?: string };
  links: { plannotatorUrl?: string; plannotatorPending: boolean; planArchiveUrl: string; gitlabTargetUrl?: string };
}

export interface WaitForTaskOptions {
  /** Statuses that count as success. */
  until: string[];
  /** Statuses that mean the wait should stop and throw immediately. */
  failOn?: string[];
  timeoutMs?: number;
  pollMs?: number;
  /** Optional human label included in error/diagnostic messages. */
  label?: string;
  /**
   * Ignore tasks whose id is in this set. Pass a {@link E2eServerClient.snapshotTaskIds}
   * result taken *before* the action under test to wait for a genuinely new
   * task without a cross-host timestamp comparison — see the WHY note on
   * {@link TaskListFilter.excludeIds}.
   */
  excludeIds?: ReadonlySet<string>;
}

const DEFAULT_FAIL_ON = ["FAILED", "CANCELLED", "FAILED_POLICY", "IGNORED"];

export class E2eServerClient {
  constructor(private readonly options: E2eServerClientOptions) {}

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await fetch(`${this.options.baseUrl}${path}`, {
      method,
      headers: {
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new Error(`e2e server API ${method} ${path} failed: ${response.status} ${response.statusText} ${text}`);
    }
    return (await response.json()) as T;
  }

  async listTasks(filter: TaskListFilter = {}): Promise<Task[]> {
    const { tasks } = await this.request<{ tasks: Task[] }>("GET", "/api/tasks");
    return tasks.filter((task) => {
      if (filter.mergeRequestIid !== undefined && task.mergeRequest?.iid !== filter.mergeRequestIid) return false;
      if (filter.issueIid !== undefined && task.issue?.iid !== filter.issueIid) return false;
      if (filter.trigger !== undefined) {
        const triggers = Array.isArray(filter.trigger) ? filter.trigger : [filter.trigger];
        if (!triggers.includes(task.trigger)) return false;
      }
      if (filter.excludeIds !== undefined && filter.excludeIds.has(task.id)) return false;
      return true;
    });
  }

  /**
   * Current task ids (optionally narrowed by `filter`) captured as a cursor.
   * Take this immediately *before* the action under test, then pass it to
   * {@link E2eServerClient.waitForNewTask} / {@link E2eServerClient.waitForTask}
   * `excludeIds` / {@link E2eServerClient.listTasks} `excludeIds`.
   *
   * This is the only supported "since now" cursor in this suite; a timestamp
   * cursor cannot be used because the runner and the server are different
   * hosts with an unpredictably-signed clock offset (see
   * {@link TaskListFilter.excludeIds}).
   */
  async snapshotTaskIds(filter: TaskListFilter = {}): Promise<Set<string>> {
    const tasks = await this.listTasks(filter);
    return new Set(tasks.map((task) => task.id));
  }

  async getTask(taskId: string, expectedBackend?: "docker" | "substrate"): Promise<Task> {
    // GET /api/tasks/:taskId returns an envelope `{ task, logs, tokenUsage, ... }`
    // (apps/server/src/app.ts) — the actual Task is nested under `.task`.
    const query = expectedBackend ? `?expectedBackend=${expectedBackend}` : "";
    const { task } = await this.request<{ task: Task }>("GET", `/api/tasks/${encodeURIComponent(taskId)}${query}`);
    if (expectedBackend && (task.id !== taskId || task.execution?.backend !== expectedBackend || !task.execution.runId)) {
      throw new Error(`Missing verified ${expectedBackend} execution for task ${taskId}`);
    }
    return task;
  }

  async getTaskLogs(taskId: string): Promise<Array<{ stream: string; message: string; timestamp: string }>> {
    const { logs } = await this.request<{ logs: Array<{ stream: string; message: string; timestamp: string }> }>(
      "GET",
      `/api/tasks/${encodeURIComponent(taskId)}/logs`,
    );
    return logs;
  }

  /**
   * The full `GET /api/tasks/:taskId` envelope. Prefer {@link getTask} when
   * you only need the Task; this exists for the fields the envelope carries
   * *alongside* it — notably `tokenUsage`, which is computed server-side by
   * parseAgentTokenUsage and is not reachable from /api/tasks at all.
   */
  async getTaskEnvelope(taskId: string): Promise<TaskEnvelope> {
    return this.request<TaskEnvelope>("GET", `/api/tasks/${encodeURIComponent(taskId)}`);
  }

  /** `GET /api/review-views/:id` (apps/server/src/modules/review-view/http/views.ts). */
  async getReviewView(viewId: string): Promise<ReviewViewResponse> {
    return this.request<ReviewViewResponse>("GET", `/api/review-views/${encodeURIComponent(viewId)}`);
  }

  /** `GET /api/merge-requests/:projectId/:iid/review-view`: the MR's latest view of its current lifecycle generation. */
  async getMergeRequestReviewView(projectId: number, mergeRequestIid: number): Promise<MergeRequestReviewViewRef> {
    return this.request<MergeRequestReviewViewRef>(
      "GET",
      `/api/merge-requests/${encodeURIComponent(String(projectId))}/${encodeURIComponent(String(mergeRequestIid))}/review-view`,
    );
  }

  /**
   * `PUT /api/projects/:projectId/review-view` (apps/server/src/http/project-settings.ts):
   * review views are opt-in per project (review-view-design §14). The e2e stack
   * runs without GitLab OAuth, so its console — this route included — is open.
   */
  /**
   * `PUT /api/projects/:projectId/review-view` (§14.8). Throws on a 409 when
   * the stack's system layer is `disabled` or REVIEW_VIEW_ENABLED is false.
   */
  async setProjectReviewView(projectId: number, mode: ReviewViewScopeMode): Promise<ProjectReviewViewSettings> {
    return this.request<ProjectReviewViewSettings>(
      "PUT",
      `/api/projects/${encodeURIComponent(String(projectId))}/review-view`,
      { mode },
    );
  }

  /** review-view-design §20.2 `PUT /api/projects/:id/review-view/timing`. */
  async setProjectReviewViewTiming(projectId: number, timing: "inherit" | "immediate" | "on_open"): Promise<ProjectReviewViewSettings> {
    return this.request<ProjectReviewViewSettings>(
      "PUT",
      `/api/projects/${encodeURIComponent(String(projectId))}/review-view/timing`,
      { timing },
    );
  }

  /**
   * `POST /api/review-views/:id/regenerate`. Unlike {@link request} this does
   * NOT throw on a non-2xx answer: the 409 refusals (`review_view_closed`,
   * `review_view_not_regenerable`) are the behaviour scenarios assert on, so
   * the status and parsed body are returned as-is.
   */
  async regenerateReviewView(viewId: string): Promise<{ status: number; body: Record<string, unknown> }> {
    const response = await fetch(
      `${this.options.baseUrl}/api/review-views/${encodeURIComponent(viewId)}/regenerate`,
      { method: "POST" },
    );
    const text = await response.text();
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(text) as Record<string, unknown>;
    } catch {
      body = { raw: text };
    }
    return { status: response.status, body };
  }

  async listApprovals(): Promise<ApprovalItem[]> {
    const { approvals } = await this.request<{ approvals: ApprovalItem[] }>("GET", "/api/approvals");
    return approvals;
  }

  /**
   * Polls /api/tasks until a task matching `matcher` reaches one of the
   * `until` statuses. Throws immediately (with recent task logs attached to
   * the error message) if a matching task reaches a status in `failOn`
   * before reaching `until`, rather than waiting out the full timeout.
   */
  async waitForTask(
    matcher: (task: Task) => boolean,
    options: WaitForTaskOptions,
  ): Promise<Task> {
    const timeoutMs = options.timeoutMs ?? 120_000;
    const pollMs = options.pollMs ?? 2_000;
    const failOn = options.failOn ?? DEFAULT_FAIL_ON;
    const label = options.label ?? "task";
    const deadline = Date.now() + timeoutMs;

    let lastSeen: Task | undefined;
    while (Date.now() < deadline) {
      const tasks = await this.listTasks({ excludeIds: options.excludeIds });
      const candidate = tasks.find(matcher);
      if (candidate) {
        lastSeen = candidate;
        if (options.until.includes(candidate.status)) {
          return candidate;
        }
        if (failOn.includes(candidate.status)) {
          const logs = await this.getTaskLogs(candidate.id).catch(() => []);
          const logTail = logs.slice(-20).map((log) => `[${log.stream}] ${log.message}`).join("\n");
          throw new Error(
            `waitForTask(${label}): task ${candidate.id} reached unexpected terminal status ` +
              `${candidate.status} (expected one of ${options.until.join(", ")}).\n` +
              `errorMessage=${candidate.errorMessage ?? "<none>"}\nrecent logs:\n${logTail}`,
          );
        }
      }
      await sleep(pollMs);
    }

    throw new Error(
      `waitForTask(${label}): timed out after ${timeoutMs}ms waiting for a task reaching status ` +
        `${options.until.join(", ")}. Last matching task seen: ${
          lastSeen ? `${lastSeen.id} (status=${lastSeen.status})` : "<none>"
        }${await this.timeoutDiagnostics(lastSeen)}`,
    );
  }

  /**
   * Best-effort extra context attached to a waitForTask timeout error: recent
   * logs for the last-seen task (if any), so a timeout doesn't leave us
   * blind the way a bare "<none>"/timed-out message would. Never throws —
   * diagnostics that fail to fetch are folded into the string instead of
   * masking the original timeout.
   */
  private async timeoutDiagnostics(lastSeen: Task | undefined): Promise<string> {
    if (!lastSeen) return "";
    try {
      const logs = await this.getTaskLogs(lastSeen.id);
      const logTail = logs.slice(-20).map((log) => `[${log.stream}] ${log.message}`).join("\n");
      return `\nerrorMessage=${lastSeen.errorMessage ?? "<none>"}\nrecent logs for last-seen task:\n${logTail}`;
    } catch (error) {
      return `\n(failed to fetch diagnostic logs for last-seen task: ${
        error instanceof Error ? error.message : String(error)
      })`;
    }
  }

  /**
   * {@link E2eServerClient.waitForTask} scoped to tasks that did not exist when
   * `snapshot` was taken. Preferred spelling for "wait for the task my action
   * just created": clock-skew-proof by construction, since it never compares a
   * server-stamped `createdAt` to a runner-stamped timestamp.
   */
  async waitForNewTask(
    snapshot: ReadonlySet<string>,
    matcher: (task: Task) => boolean,
    options: WaitForTaskOptions,
  ): Promise<Task> {
    return this.waitForTask(matcher, { ...options, excludeIds: snapshot });
  }

  /**
   * Polls /api/approvals until a matching approval is PENDING with a
   * resolved (non-pending-sentinel) plannotatorUrl. The pending sentinel is
   * `links.plannotatorUrl === undefined` while `links.plannotatorPending === true`
   * (see apps/server/src/http/operator-api.ts approvalForOperatorApi() /
   * isPlanAnnotationPending()).
   */
  async waitForApprovalReady(
    matcher: (approval: ApprovalItem) => boolean,
    options: { timeoutMs?: number; pollMs?: number; label?: string } = {},
  ): Promise<ApprovalItem> {
    const timeoutMs = options.timeoutMs ?? 120_000;
    const pollMs = options.pollMs ?? 2_000;
    const label = options.label ?? "approval";
    const deadline = Date.now() + timeoutMs;

    let lastSeen: ApprovalItem | undefined;
    while (Date.now() < deadline) {
      const approvals = await this.listApprovals();
      const candidate = approvals.find(matcher);
      if (candidate) {
        lastSeen = candidate;
        if (
          candidate.approvalStatus === "PENDING" &&
          !candidate.links.plannotatorPending &&
          candidate.links.plannotatorUrl !== undefined
        ) {
          return candidate;
        }
      }
      await sleep(pollMs);
    }

    throw new Error(
      `waitForApprovalReady(${label}): timed out after ${timeoutMs}ms. Last matching approval seen: ${
        lastSeen
          ? `${lastSeen.id} (approvalStatus=${lastSeen.approvalStatus}, plannotatorPending=${lastSeen.links.plannotatorPending})`
          : "<none>"
      }`,
    );
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
