// D-17 (docs/design/debt-list.md): a slash command on an MR the bot has
// stopped working on (its lifecycle is CLOSED, or GitLab no longer has the MR
// open) used to be answered with an HTTP "ignored" only, so the person who
// sent it saw nothing at all. This posts the reason on the MR, worked out from
// GitLab's live MR, with what to do about it.
import { getNoteBody, mergeRequestFromPayload, projectFromPayload } from "@ci-agent/gitlab";
import type { GitLabWebhookPayload } from "@ci-agent/shared";
import type { ServerAppDependencies } from "../app.ts";
import type { AppConfig } from "../config.ts";
import { REQUEST_PATH_STATUS_NOTE_WRITEBACK_TIMEOUT_MS } from "../status-note.ts";
import { isRecord } from "./task-enqueue.ts";
import { liveBotReviewAssignment, type WebhookLogger } from "./merge-request-review.ts";

/** The reasons a slash command answers with when the bot no longer works on the MR. */
const CLOSED_COMMAND_REASONS: ReadonlySet<string> = new Set(["merge_request_lifecycle_closed", "merge_request_not_open"]);

/** A slash command answer saying the command was ignored because the bot no longer works on the MR. */
export function isClosedCommandAnswer(body: unknown): boolean {
  return isRecord(body) && body.status === "ignored" && typeof body.reason === "string" && CLOSED_COMMAND_REASONS.has(body.reason);
}

/** Why the bot no longer works on the MR; `unknown` when GitLab could not be asked. */
export type ClosedCommandCause = "merged" | "closed" | "bot_not_assigned" | "stopped" | "unknown";

/** The note for a command the bot ignored because of `cause`; `command` is the command word as typed. */
export function closedCommandNote(command: string, cause: ClosedCommandCause, field: "reviewer" | "assignee"): string {
  const role = field === "reviewer" ? "评审人（Reviewer）" : "指派人（Assignee）";
  const notRun = `\`${command}\` 未执行：`;
  switch (cause) {
    case "merged":
      return `${notRun}这个 MR 已合并，机器人不再处理这里的命令。`;
    case "closed":
      return `${notRun}这个 MR 已关闭，机器人不再处理这里的命令。重新打开 MR 后，若机器人仍是${role}会恢复并评审当前提交；否则把它加为${role}。`;
    case "bot_not_assigned":
      return `${notRun}机器人当前不是这个 MR 的${role}。把机器人加为${role}后会自动评审，之后也可以再发命令。`;
    case "stopped":
      // GitLab's "Re-request review" exists for reviewers only (isMergeRequestReviewReRequested).
      return field === "reviewer"
        ? `${notRun}机器人在这个 MR 上的工作已停止（例如发过 \`/cancel\`）。在 GitLab Reviewer 面板上对机器人点「重新请求评审」，或把它移除后重新加为${role}，即可恢复。`
        : `${notRun}机器人在这个 MR 上的工作已停止（例如发过 \`/cancel\`）。把机器人移除后重新加为${role}，即可恢复。`;
    case "unknown":
      return `${notRun}机器人在这个 MR 上的工作已停止。可能是 MR 已关闭或合并、机器人已不是${role}，或发过 \`/cancel\`。MR 仍打开时，把机器人重新加为${role}即可恢复。`;
  }
}

/** The cause, from GitLab's live MR; the note payload's MR state when GitLab cannot be read. */
export async function closedCommandCause(input: {
  payload: GitLabWebhookPayload;
  config: Pick<AppConfig, "botUsername" | "mergeRequestReviewTrigger">;
  gitlabClient: ServerAppDependencies["gitlabClient"];
  log?: WebhookLogger;
}): Promise<ClosedCommandCause> {
  const project = projectFromPayload(input.payload);
  const mergeRequest = mergeRequestFromPayload(input.payload);
  const live = await liveBotReviewAssignment({
    gitlabClient: input.gitlabClient,
    config: input.config,
    projectId: project.id,
    mergeRequestIid: mergeRequest.iid,
    ...(input.log ? { log: input.log } : {}),
  });
  const payloadState = isRecord(input.payload.merge_request) ? input.payload.merge_request.state : undefined;
  const state = live?.state ?? payloadState;
  if (state === "merged") return "merged";
  if (state === "closed" || (live && !live.open)) return "closed";
  if (!live) return "unknown";
  return live.botAssigned ? "stopped" : "bot_not_assigned";
}

/**
 * Posts on the MR why its slash command was ignored. Best effort, and bounded:
 * the webhook answer waits for it, and GitLab counts a delivery not answered
 * within its own timeout (10 s by default) as failed, redelivers it and, after
 * repeated failures, disables the hook. So the whole step (the live MR read
 * and the note) gives up after REQUEST_PATH_STATUS_NOTE_WRITEBACK_TIMEOUT_MS;
 * a timeout or a failure is logged and the webhook answers as before. Only for
 * a note on an MR.
 */
export async function explainClosedCommand(input: {
  payload: GitLabWebhookPayload;
  config: Pick<AppConfig, "botUsername" | "mergeRequestReviewTrigger">;
  gitlabClient: ServerAppDependencies["gitlabClient"];
  log?: WebhookLogger;
}): Promise<void> {
  const createNote = input.gitlabClient?.createMergeRequestNote?.bind(input.gitlabClient);
  if (!isRecord(input.payload.merge_request) || !createNote) return;
  const post = async () => {
    const cause = await closedCommandCause(input);
    const command = getNoteBody(input.payload).trim().split(/\s+/)[0] || "命令";
    await createNote({
      projectId: projectFromPayload(input.payload).id,
      mergeRequestIid: mergeRequestFromPayload(input.payload).iid,
      body: closedCommandNote(command, cause, input.config.mergeRequestReviewTrigger ?? "reviewer"),
    });
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), REQUEST_PATH_STATUS_NOTE_WRITEBACK_TIMEOUT_MS);
  });
  // Settles either way, so a note that fails after the timeout is still logged, never left unhandled.
  const posting = post().then(
    () => "posted" as const,
    (error: unknown) => {
      input.log?.warn({ err: error }, "slash command on a stopped MR: could not post the reason");
      return "failed" as const;
    },
  );
  try {
    if (await Promise.race([posting, timeout]) === "timeout") {
      input.log?.warn({}, "slash command on a stopped MR: posting the reason timed out, answering without it");
    }
  } finally {
    clearTimeout(timer);
  }
}
