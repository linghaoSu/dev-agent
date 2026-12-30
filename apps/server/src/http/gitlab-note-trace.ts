import { eventKind, getNoteBody, gitLabWebhookNoteId } from "@ci-agent/gitlab";
import type { GitLabWebhookPayload, SlashCommand } from "@ci-agent/shared";
import type { FastifyInstance } from "fastify";
import type { TaskStore } from "../store.ts";
import { personalTaskChanged } from "../personal-task-status.ts";
import type { RouteAccess } from "./route-access.ts";
import { REPORTER_ACCESS } from "./route-access.ts";

/** Shared by the HTTP response and the webhook inbox's captured response. */
export interface WebhookReply {
  code(statusCode: number): WebhookReply;
  send(body?: unknown): unknown;
  matched?(command: SlashCommand): Promise<void>;
  verifiedRequester?(taskId: string, created: boolean): Promise<void>;
  failed?(): Promise<void>;
}

const outcomes = new Set([
  "queued", "running", "completed", "duplicate", "failed", "ignored", "deferred", "blocked", "stale",
  "reported", "accepted", "help_posted", "help_skipped", "cancelled", "context_cleared", "context_clear_skipped",
  "session_opened", "session_open_failed", "session_open_skipped", "session_open_in_progress", "session_closed",
  "session_close_skipped", "session_url_posted", "session_url_skipped", "ask_skipped", "review_skipped",
]);
const reasons = new Set([
  "access_check_failed", "developer_access_required", "credential_scope_denied", "runner_environment_unsupported",
  "deferred_transaction_conflict", "stale_merge_request_head", "stale_lifecycle_event", "merge_request_lifecycle_closed",
  "webhook_secret_required", "missing_plan", "stale_plan", "annotation_pending", "no_plan_implementation",
  "active_plan_task", "active_implementation_task", "active_plan_or_write_task", "active_issue_context_task",
  "plan_agent_mismatch", "mr_plan_agent_unsupported", "invalid_implementation_source", "missing_head_sha",
  "issue_only", "issue_closed", "plan_artifact_exists", "read_only_issue_plan",
  "audit_failed", "enqueue_failed", "native_review_head_unavailable", "active_session_agent_mismatch",
  "ask_note_unverified", "ask_note_already_used", "session_note_rate_limited", "unsupported_session_target",
  "no_active_session", "no_resumable_context", "oauth_session_owner_required", "gitlab_webhook_auth_required",
  "missing_gitlab_client", "merge_request_lookup_failed", "merge_request_not_authored_or_assigned_to_bot",
  "auto_fix_decision_no_fix", "auto_fix_decision_keep_active_fix", "merge_request_not_open",
  "ci_rebase_requires_merge_request", "ci_commits_requires_merge_request", "session_owned_by_other_user",
  "issue_note_writeback_unavailable", "merge_request_note_writeback_unavailable", "approved_terminal_turn_unavailable",
]);

function gitLabNoteDetail(noteId: number): string {
  return `GitLab note #${noteId}`;
}

function databaseId(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 2147483647 ? value : undefined;
}

function noteOutcomeReason(outcome: string, reason: unknown, payload: GitLabWebhookPayload,
  config: { botUsername: string; ignoredUsers: string[] }): string | undefined {
  if (typeof reason === "string" && reasons.has(reason)) return reason;
  if (reason === "invalid slash command") return "invalid_command";
  if (outcome === "rejected") return "invalid_payload";
  if (reason) return "other";
  if (outcome !== "ignored") return;
  const actor = payload.user?.username;
  if (!actor) return "missing_author";
  if (actor === config.botUsername) return "bot_comment";
  if (config.ignoredUsers.includes(actor)) return "ignored_user";
  return getNoteBody(payload).trim().startsWith("/") ? "unknown_command" : "not_a_command";
}

/** Never persist a command body, free-form rejection, session URL, or GitLab error here. */
export async function traceGitLabNote(
  reply: WebhookReply,
  payload: GitLabWebhookPayload,
  store: TaskStore,
  config: { botUsername: string; ignoredUsers: string[] },
  log: Pick<FastifyInstance["log"], "warn">,
  replay = false,
): Promise<WebhookReply | undefined> {
  // FastifyReply itself is thenable. Never return it before sending a response.
  if (!payload || eventKind(payload) !== "note") return;
  const noteId = gitLabWebhookNoteId(payload);
  const projectId = databaseId(payload.project?.id);
  if (!noteId || !projectId) return;
  let recorded = false;
  const record = async (result: string, taskId?: string, requesterId?: number) => {
    await store.createAuditEvent({
      action: "gitlab_note", source: "gitlab", projectId, taskId, result, detail: gitLabNoteDetail(noteId),
      // The audit actor schema requires a string login. Keep only the verified numeric identity.
      ...(taskId && requesterId ? { actor: { gitlabUserId: requesterId, username: "" } } : {}),
      mergeRequestIid: databaseId(payload.merge_request?.iid), issueIid: databaseId(payload.issue?.iid),
    }).catch(() => log.warn({ projectId, noteId }, "Could not record GitLab note delivery"));
  };
  await record(replay ? "replayed" : "received");
  const traced: WebhookReply = {
    code(statusCode) { reply.code(statusCode); return traced; },
    async verifiedRequester(taskId, created) {
      await record(created ? "queued" : "duplicate", taskId, databaseId(payload.user?.id));
      personalTaskChanged(store, taskId);
      recorded = true;
    },
    matched: command => record(`matched:${command.kind === "plan" ? `plan_${command.action}` : command.kind}`),
    failed: () => record("failed:dispatch_error"),
    async send(body) {
      const response = body as { status?: unknown; reason?: unknown; taskId?: unknown; deduped?: unknown } | undefined;
      const status = response?.status;
      const outcome = response?.deduped === true ? "duplicate"
        : typeof status === "string" && outcomes.has(status) ? status : status ? "handled" : "rejected";
      const code = noteOutcomeReason(outcome, response?.reason, payload, config);
      const taskId = typeof response?.taskId === "string" && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(response.taskId)
        ? response.taskId : undefined;
      // The accepted note was traced before dispatch. Keep any subsequent failure visible.
      if (!recorded || (outcome !== "queued" && outcome !== "duplicate")) {
        await record(code ? `${outcome}:${code}` : outcome, taskId);
      }
      return reply.send(body);
    },
  };
  return traced;
}

export function registerGitLabNoteTraceRoute(
  fastify: FastifyInstance,
  store: Pick<TaskStore, "listAuditEvents" | "getTask">,
  hasProjectAccess: RouteAccess["hasProjectAccess"],
): void {
  fastify.get("/api/projects/:projectId/gitlab-notes/:noteId", async (request, reply) => {
    const params = request.params as { projectId: string; noteId: string };
    const projectId = /^[1-9]\d*$/.test(params.projectId) ? databaseId(Number(params.projectId)) : undefined;
    const noteId = gitLabWebhookNoteId({ object_attributes: { id: params.noteId } });
    if (!projectId || !noteId || !await hasProjectAccess(request, projectId, REPORTER_ACCESS)) {
      return reply.code(404).send({ error: "GitLab note not found" });
    }
    const events = await store.listAuditEvents({
      actions: ["gitlab_note"], projectId, detail: gitLabNoteDetail(noteId), order: "desc", limit: 60,
    });
    if (!events.length) return reply.code(404).send({ error: "GitLab note not found" });
    const ids = [...new Set(events.flatMap(event => event.taskId ? [event.taskId] : []))];
    const tasks = (await Promise.all(ids.map(id => store.getTask(id)))).flatMap(task =>
      task && task.project.id === projectId && !task.privateReviewQuestion
        ? [{ id: task.id, status: task.status, statusNoteId: task.statusNoteId, statusNoteState: task.statusNoteState,
            reportStatus: task.reportStatus, reportAttempts: task.reportAttempts }] : []);
    // Audit ids are random UUIDs, so sort stages explicitly for a shared timestamp.
    const stage = (result: string) => result === "received" || result === "replayed" ? 0 : result.startsWith("matched:") ? 1 : 2;
    events.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || stage(a.result) - stage(b.result));
    return {
      projectId, noteId, tasks,
      events: events.map(({ createdAt, result, mergeRequestIid, issueIid, taskId, actor }) => ({
        createdAt, result, mergeRequestIid, issueIid,
        ...(tasks.some(task => task.id === taskId) ? { taskId, gitlabUserId: actor?.gitlabUserId } : {}),
      })),
    };
  });
}
