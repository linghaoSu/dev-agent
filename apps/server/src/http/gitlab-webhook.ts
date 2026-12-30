import { InteractiveExecutableUnavailableError } from "@ci-agent/runner";
// GitLab webhook route: authenticates and validates a delivery, then dispatches
// it to the review / auto-fix / plan / slash-command handlers; the webhook inbox
// replays parked deliveries through the same dispatcher. Moved out of
// createServerApp (app.ts) (consolidation-plan-2026-11 §5 1.1).
import { getNoteBody, gitLabWebhookNoteId, headShaFromMergeRequestPayload, issueAutomationIntentFromPayload, issueFromPayload, mergeRequestFromPayload, projectFromPayload, shouldCreateIssuePlanTask, shouldConsiderMergeRequestAutoFixTask, shouldConsiderMergeRequestPipelineFailedTask, shouldConsiderMergeRequestReviewFollowupTask, shouldProcessSlashCommand, shouldStopMergeRequestLifecycle, shouldCloseMergeRequestLifecycle, botReviewAssignmentTransition, isMergedMergeRequestEvent, validateActionableWebhookPayload, GitLabRequestError } from "@ci-agent/gitlab";
import { GITLAB_REVIEW_NOTE_RERUN_REASON, parseSlashCommand, type AgentName, type GitLabWebhookPayload, type SlashCommand, type Task } from "@ci-agent/shared";
import { ISSUE_PLAN_TRIGGER_LABELS, ISSUE_PLANNED_IMPLEMENTATION_LABELS } from "../config.ts";
import { SessionCredentialDeniedError } from "../session.ts";
import { cancelActiveMergeRequestTasks, enqueueWithQueuedStatusNote, failTaskSetup, lifecycleEventTimeFromPayload, loadSkillsForTask, stopMergeRequestContainer, type CancelTaskOptions } from "./task-enqueue.ts";
import { handleIssuePlanCommand, postIssueAssignmentHandoff, queueInitialIssuePlan, queueIssueAutomationFromLabel } from "./issue-plan.ts";
import { traceGitLabNote, type WebhookReply } from "./gitlab-note-trace.ts";
import { headShaFromMergeRequestDetails, interruptWorkOnMergeRequestPush, liveBotReviewAssignment, queueAssignedMergeRequestReview, closeTimeForConfirmedRemoval, queueMergeRequestReviewFollowup, resolveAssignedReviewTask, resolveAutoAssignedBotReviewerTask } from "./merge-request-review.ts";
import { handleMergeRequestPlanCommand, isMergeRequestPlanCommandPayload, queueMergeRequestPlanFromSlashCommand } from "./merge-request-plan.ts";
import { queueCiCommitsFromSlashCommand, queueCiRebaseFromSlashCommand, queueMergeRequestAutoFixFromComment, queueMergeRequestPipelineAutoFix } from "./merge-request-auto-fix.ts";
import { DOCKER_LIVE_QUESTION_EXECUTION_KEY, DOCKER_LIVE_QUESTION_KEY, DOCKER_LIVE_TURN_APPROVAL_KEY, DOCKER_SESSION_OPEN_HEAD_KEY,
  isRemovedTerminalTurnCommand, isRetiredTerminalTurnQuestion } from "../review-question/public-task.ts";
import { agentFromCommand, formatSessionAgentMismatchNote, sessionCommandOwner, formatNoResumableSessionOpenNote, resolveAskAgent, formatSessionUrlNote, handleClearContextCommand, handleExistingSessionOpenCommand, handleHelpCommand, helpMergeRequestFromPayload, handleSessionCloseCommand, handleSessionUrlCommand, sessionOpenContextFromLifecycle, triggerFromCommand } from "./slash-commands.ts";
import { buildProviderRequest, deniedCommandNote, deniedLaunchBody, preflightLaunch } from "../task-launch-request.ts";
import { payloadWithoutProviderPreResolved, payloadWithoutProviderResolved } from "../provider-config.ts";
import { resolveGitLabActor } from "../actor-identity.ts";
import { tryAcquireWorkspaceLease } from "../workspace-lease.ts";
import { isTransactionConflictError } from "../transaction-retry.ts";
import { DEFAULT_WEBHOOK_INBOX_CONFIG, parkWebhook, staleMergeRequestHead, WebhookInboxReplayer } from "../webhook-inbox.ts";
import { dockerAskNoteDedupeKey, isDockerSessionSource, type CreateTaskInput, type MergeRequestLifecycle } from "../store.ts";
import { REQUEST_PATH_STATUS_NOTE_WRITEBACK_TIMEOUT_MS } from "../status-note.ts";
import type { FastifyInstance } from "fastify";
import type { ServerAppDependencies } from "../app.ts";
import { DEVELOPER_ACCESS } from "./route-access.ts";
import { gitLabRetryDelay, gitLabRetryErrorCategory } from "../gitlab-retry.ts";
import { explainClosedCommand, isClosedCommandAnswer } from "./closed-lifecycle-reply.ts";
import { commentMatchesCurrentDiff, createUnsignedMrSessionAdmission, handleSubstrateMrSessionCommand, verifyUnsignedSessionNote } from "./substrate-mr-session.ts";
import { queueSubstratePublicMrQuestion } from "./substrate-public-mr-question.ts";
import { isPinnedSubstrateReview } from "../runner-route.ts";

const REQUEST_PATH_WRITEBACK = { writebackTimeoutMs: REQUEST_PATH_STATUS_NOTE_WRITEBACK_TIMEOUT_MS } as const;

/** `reply`, except that an answer saying the bot no longer works on the MR first runs `explain`. */
function replyExplainingClosedCommand(reply: WebhookReply, explain: () => Promise<void>): WebhookReply {
  const wrapped: WebhookReply = {
    code: (statusCode) => {
      reply.code(statusCode);
      return wrapped;
    },
    send: (body) => (isClosedCommandAnswer(body) ? explain().then(() => reply.send(body)) : reply.send(body)),
  };
  return wrapped;
}

export interface GitLabWebhookRouteDeps {
  config: ServerAppDependencies["config"];
  store: ServerAppDependencies["store"];
  queue: ServerAppDependencies["queue"];
  runner: ServerAppDependencies["runner"];
  gitlabClient: ServerAppDependencies["gitlabClient"];
  statusReporter: ServerAppDependencies["statusReporter"];
  skillResolver: ServerAppDependencies["skillResolver"];
  sessions: NonNullable<ServerAppDependencies["sessions"]>;
  nativeReviewScope?: ServerAppDependencies["nativeReviewScope"];
  autoFixDecider: NonNullable<ServerAppDependencies["autoFixDecider"]>;
  launchGate: NonNullable<ServerAppDependencies["launchGate"]>;
  userAuth: Parameters<typeof handleSubstrateMrSessionCommand>[0]["userAuth"]
    & Pick<NonNullable<ServerAppDependencies["userAuth"]>, "projectAccessLevel">;
  gitlabUserClientFactory: Parameters<typeof handleSubstrateMrSessionCommand>[0]["gitlabUserClientFactory"];
  /** Cancel options every cancel path carries, so a cancelled task's proxy tokens are revoked. */
  revokeProxyTaskTokens: CancelTaskOptions;
  /**
   * Capability-module work on lifecycle close and merge, passed in so this kernel
   * file does not import the modules (review view: close its views; project
   * profile: queue a change notice draft for a merged MR, through onMerged since P2-6).
   */
  onLifecycleClosed(
    lifecycle: Pick<MergeRequestLifecycle, "projectId" | "mergeRequestIid" | "generation" | "closedAt">,
    log: { warn: (object: unknown, message: string) => void },
  ): Promise<void>;
  /** Capability-module work once a merge event has closed the lifecycle (P2-6); never throws, failures are logged. */
  onMerged(
    merge: { project: { id: number; pathWithNamespace: string; webUrl?: string }; mergeRequestIid: number; now: Date },
    log: { warn: (object: unknown, message: string) => void },
  ): Promise<void>;
  /** Capability-module work when a push moves the MR head (review view: cancel views of an older head; 1.3 H8). */
  onHeadMoved(mergeRequest: { projectId: number; mergeRequestIid: number }, stopRunner: (taskId: string, reason: string) => Promise<void>): Promise<void>;
}

export function registerGitLabWebhookRoute(fastify: FastifyInstance, {
  config, store, queue, runner, gitlabClient, statusReporter, skillResolver, sessions, autoFixDecider, launchGate, userAuth, gitlabUserClientFactory, nativeReviewScope,
  revokeProxyTaskTokens: REVOKE_PROXY_TASK_TOKENS, onLifecycleClosed, onHeadMoved, onMerged,
}: GitLabWebhookRouteDeps): void {
  /**
   * The actor's access level, `0` for a non-member (404), or `undefined` when
   * GitLab could not answer: a fast network error or 5xx is retried once; a
   * timeout (the client already waited its full budget) and any other failure
   * are not. An unanswered lookup must not read as "below Developer".
   */
  const writeCommandAccessLevel = async (
    lookup: (projectId: number | string, userId: number) => Promise<number>,
    projectId: number | string,
    userId: number,
  ): Promise<number | undefined> => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await lookup(projectId, userId);
      } catch (error) {
        if (error instanceof GitLabRequestError && error.statusCode === 404) return 0;
        const transient = error instanceof GitLabRequestError
          ? error.statusCode >= 500
          : !/timed out/i.test(error instanceof Error ? error.message : String(error));
        if (transient && attempt === 0) continue;
        fastify.log.warn({ projectId, userId, error: gitLabRetryErrorCategory(error) }, "Write command access check failed");
        return undefined;
      }
    }
  };
  /** `access_check_failed` when GitLab could not tell whether the actor may write. */
  const authorizeWriteSlashCommand = async (
    command: SlashCommand,
    payload: GitLabWebhookPayload,
  ): Promise<true | "developer_access_required" | "access_check_failed"> => {
    const requiresDeveloper = command.kind === "fix" ||
      command.kind === "batch" ||
      command.kind === "ci-rebase" ||
      command.kind === "ci-commits" ||
      (command.kind === "plan" && command.action === "approve");
    if (!requiresDeveloper) return true;
    const userId = payload.user?.id;
    const project = projectFromPayload(payload);
    const lookup = gitlabClient?.getProjectMemberAccessLevel?.bind(gitlabClient);
    const accessLevel = typeof userId === "number" && lookup
      ? await writeCommandAccessLevel(lookup, project.id, userId)
      : 0;
    if (accessLevel !== undefined && accessLevel >= DEVELOPER_ACCESS) return true;
    const body = accessLevel === undefined
      ? "### CI Agent 暂时无法核实权限\n\n查询你在本项目的 GitLab 权限时请求失败，请稍后重试该命令。"
      : "### CI Agent 写命令被拒绝\n\n仅 Developer 及以上项目成员可执行该命令。";
    if (isMergeRequestPlanCommandPayload(payload)) {
      const mergeRequest = mergeRequestFromPayload(payload);
      await gitlabClient?.createMergeRequestNote?.({
        projectId: project.id,
        mergeRequestIid: mergeRequest.iid,
        body,
      }).catch(() => undefined);
    } else {
      const issue = issueFromPayload(payload);
      await gitlabClient?.createIssueNote?.({
        projectId: project.id,
        issueIid: issue.iid,
        body,
      }).catch(() => undefined);
    }
    return accessLevel === undefined ? "access_check_failed" : "developer_access_required";
  };
  const issueAssignmentHandoffKeys = new Set<string>();

  const webhookDecisionConfig = {
    botUsername: config.botUsername,
    ignoredUsers: config.ignoredUsers,
    mergeRequestReviewTrigger: config.mergeRequestReviewTrigger,
    autoAssignBotReviewer: config.autoAssignBotReviewer,
    autoAssignBotReviewerProjects: config.autoAssignBotReviewerProjects,
    mrAutoFixEnabled: config.mrAutoFixEnabled,
    issuePlanTriggerLabels: [...ISSUE_PLAN_TRIGGER_LABELS],
    issuePlannedImplementationLabels: [...ISSUE_PLANNED_IMPLEMENTATION_LABELS],
  };
  const tryAdmitUnsignedMrSession = createUnsignedMrSessionAdmission();
  const tryAdmitUnsignedReviewNote = createUnsignedMrSessionAdmission();
  const tryAdmitUnsignedDockerAskNote = createUnsignedMrSessionAdmission();
  const verifyUnsignedDockerAskNote = async (payload: GitLabWebhookPayload, projectId: number, mergeRequestIid: number, noteId: number) => {
    const release = tryAdmitUnsignedDockerAskNote();
    if (!release) return false;
    try {
      const proof = await verifyUnsignedSessionNote({
        payload: { ...payload, object_attributes: { ...payload.object_attributes, id: noteId } },
        projectId, mergeRequestIid, gitlabClient, webhookDecisionConfig,
      });
      return proof !== undefined && proof.note.author?.username === payload.user?.username;
    } finally {
      release();
    }
  };
  const replayDockerAsk = async (task: Task) => {
    // A replay acknowledges its original Docker task. Never dispatch it on a new route.
    if ((task.payload as Record<string, unknown>)?.substrateTurnNoteDigest) return { status: "ask_skipped", reason: "ask_note_already_used" };
    if (task.status === "PENDING" && task.mergeRequest && !sessions.substrateSessionsAvailable(task.project.id, "ask")) {
      const lifecycle = await store.getMergeRequestLifecycle(task.project.id, task.mergeRequest.iid);
      if (!lifecycle || (lifecycle.status === "OPEN" && lifecycle.generation === (task.generation ?? 1))) {
        await enqueueWithQueuedStatusNote(task.id, queue, store, statusReporter, { updateExistingQueuedNote: false });
      }
    }
    return { status: task.status === "PENDING" || task.status === "RUNNING" ? "queued" : task.status.toLowerCase(),
      taskId: task.id, deduped: true };
  };
  const verifyUnsignedReviewNote = async (payload: GitLabWebhookPayload, projectId: number, mergeRequestIid: number,
    lifecycle: MergeRequestLifecycle | undefined, native: boolean): Promise<{ head?: string } | undefined> => {
    const head = lifecycle?.lastReviewedSha;
    const deliveredHead = headShaFromMergeRequestPayload(payload);
    const noteId = gitLabWebhookNoteId(payload);
    const report = (stage: string, error?: unknown): undefined => {
      if (native) fastify.log.warn({ projectId, mergeRequestIid, noteId, stage,
        ...(error ? { category: gitLabRetryErrorCategory(error) } : {}) }, "Native review head verification");
    };
    if (!native && (!head || lifecycle?.status !== "OPEN")) return;
    if (!gitlabClient?.getMergeRequest || !gitlabClient.getProjectMemberAccessLevel || !noteId) return report("missing_input");
    const release = tryAdmitUnsignedReviewNote();
    if (!release) return report("rate_limited");
    const started = performance.now();
    // Surface read errors for this call only. A valid response with mismatched proof is final.
    const onReadError = (error: unknown): never => { throw error; };
    let stage = "note";
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          stage = "note";
          const proof = await verifyUnsignedSessionNote({
            payload: { ...payload, object_attributes: { ...payload.object_attributes, id: noteId } },
            gitlabClient, projectId, mergeRequestIid, webhookDecisionConfig, onReadError,
          });
          if (!proof || proof.note.author?.username !== payload.user?.username) return report("note_mismatch");
          stage = "target_and_membership";
          const [details, access] = await Promise.all([
            gitlabClient.getMergeRequest(projectId, mergeRequestIid),
            gitlabClient.getProjectMemberAccessLevel(projectId, proof.authorId),
          ]);
          if (details.state !== "opened" || details.iid !== mergeRequestIid || details.project_id !== projectId || !(access > 0)) {
            return report("target_or_membership_mismatch");
          }
          const currentHead = headShaFromMergeRequestDetails(details);
          const eligible = native || (lifecycle?.headSha === head && currentHead === head);
          if (!eligible || !currentHead || !/^[a-f0-9]{40}$/.test(currentHead)
            || (deliveredHead !== undefined && deliveredHead !== currentHead)) {
            report("head_mismatch");
            return {};
          }
          stage = "diff";
          if (!await commentMatchesCurrentDiff({ gitlabClient, projectId, mergeRequestIid, onReadError }, details, currentHead, proof.createdAt)) {
            report("diff_or_time_mismatch");
            return {};
          }
          return { head: currentHead };
        } catch (error) {
          const unseen = stage === "note" && error instanceof GitLabRequestError && error.statusCode === 404;
          const retry = native && attempt === 0 && performance.now() - started < 1500
            && (unseen || gitLabRetryDelay(error, 0, [300]) === 300);
          report(retry ? stage + "_retry" : stage + "_failed", error);
          if (!retry) return;
          await new Promise(resolve => setTimeout(resolve, 300));
        }
      }
    } finally {
      release();
    }
  };
  const webhookInboxConfig = config.webhookInbox ?? DEFAULT_WEBHOOK_INBOX_CONFIG;

  fastify.post("/gitlab/webhook", async (request, response) => {
    const secret = request.headers["x-gitlab-token"];
    if (config.webhookSecret && secret !== config.webhookSecret) {
      return response.code(401).send({ error: "Invalid GitLab webhook token" });
    }

    const payload = request.body as GitLabWebhookPayload;
    const reply: WebhookReply = await traceGitLabNote(response, payload, store, webhookDecisionConfig, fastify.log) ?? response;
    const validation = validateActionableWebhookPayload(request.body, webhookDecisionConfig);
    if (!validation.valid) {
      return reply.code(400).send({
        error: "Invalid GitLab webhook payload",
        reason: validation.reason,
      });
    }

    const webhookAuthenticated = Boolean(config.webhookSecret);
    try {
      return await dispatchGitLabWebhook(payload, reply, webhookAuthenticated);
    } catch (error) {
      // Serializable transactions that still conflict after the store's retry
      // policy (transaction-retry.ts) are parked instead of answered 5xx:
      // GitLab never redelivers a failed webhook and auto-disables a hook that
      // keeps failing. Nothing goes to the merge request; the replay does.
      const entry = isTransactionConflictError(error)
        ? await parkWebhook({ store, payload, webhookAuthenticated, error, config: webhookInboxConfig, logger: fastify.log })
        : undefined;
      if (!entry) {
        await reply.failed?.();
        throw error;
      }
      return reply.code(202).send({ status: "accepted", reason: "deferred_transaction_conflict", inboxId: entry.id });
    }
  });

  /**
   * Everything the webhook route does after authenticating and validating the
   * delivery. The webhook inbox replays parked events through this same
   * function. The replay passes the original note verification state so paths
   * that use the commenter's OAuth can reject legacy entries without proof.
   */
  const dispatchGitLabWebhook = async (delivery: GitLabWebhookPayload, reply: WebhookReply, webhookAuthenticated: boolean): Promise<unknown> => {
    // Only a parsed command and server-side decisions may supply launch fields.
    // Apply the same boundary to a fresh delivery and an inbox replay.
    const {
      providerRequest: _request, runnerContextReuse: _reuse, runnerSubstratePrivateQuestion: _private, ...payload
    } = payloadWithoutProviderPreResolved(payloadWithoutProviderResolved(delivery)) as GitLabWebhookPayload & Record<string, unknown>;
    const decisionConfig = webhookDecisionConfig;

    if (shouldStopMergeRequestLifecycle(payload, decisionConfig)) {
      const project = projectFromPayload(payload);
      const mergeRequest = mergeRequestFromPayload(payload);
      // D-17: removing the bot from reviewers does not touch the MR's
      // `updated_at`, so the payload time cannot order it against a re-add.
      // GitLab's live state does: bot back on the MR means this removal is
      // stale; bot gone closes just before the payload time on GitLab's clock
      // (closeTimeForConfirmedRemoval), so a re-add carrying the same
      // `updated_at` reopens. Closing or merging the MR itself writes the row,
      // so its payload time is kept; so is the removal's when GitLab cannot be
      // read in time.
      let eventTime = lifecycleEventTimeFromPayload(payload);
      if (!shouldCloseMergeRequestLifecycle(payload) && botReviewAssignmentTransition(payload, decisionConfig) === "removed") {
        const live = await liveBotReviewAssignment({
          gitlabClient,
          config,
          projectId: project.id,
          mergeRequestIid: mergeRequest.iid,
          log: fastify.log,
        });
        if (live?.botAssigned && live.open) {
          return reply.send({ status: "ignored", reason: "stale_lifecycle_event", mergeRequestIid: mergeRequest.iid });
        }
        if (live) {
          const current = await store.getMergeRequestLifecycle(project.id, mergeRequest.iid);
          eventTime = closeTimeForConfirmedRemoval(eventTime, current?.status === "OPEN" ? current.generationStartedAt : undefined);
        }
      }
      const lifecycle = await store.closeMergeRequestLifecycle(project.id, mergeRequest.iid, {
        eventTime,
      });
      if (lifecycle?.status !== "CLOSED") {
        return reply.send({ status: "ignored", reason: "stale_lifecycle_event", mergeRequestIid: mergeRequest.iid });
      }
      await cancelActiveMergeRequestTasks(project.id, mergeRequest.iid, lifecycle.generation, store, queue, statusReporter, runner, { ...REQUEST_PATH_WRITEBACK, ...REVOKE_PROXY_TASK_TOKENS });
      // Interactive sessions live outside the persistent MR container and
      // survive task cancellation; left open they keep the generation-less MR
      // lease into a reopened lifecycle (a previous review review).
      await sessions.closeMergeRequestSessions?.(project.id, mergeRequest.iid, lifecycle.generation);
      await stopMergeRequestContainer(project.id, mergeRequest.iid, lifecycle.containerId, lifecycle.generation, runner, config.runnerBackend);
      await onLifecycleClosed(lifecycle, fastify.log);
      // project-profile-design §2.5.8: a merge whose API changes are used downstream gets a notice draft (best effort;
      // the profile module's onMerged since P2-6, same arguments, same warning when it fails).
      if (isMergedMergeRequestEvent(payload)) {
        await onMerged(
          { project: { id: project.id, pathWithNamespace: project.pathWithNamespace, ...(project.webUrl ? { webUrl: project.webUrl } : {}) }, mergeRequestIid: mergeRequest.iid, now: new Date() },
          fastify.log,
        );
      }
      return reply.send({ status: "lifecycle_closed", mergeRequestIid: mergeRequest.iid });
    }

    if (shouldConsiderMergeRequestPipelineFailedTask(payload, decisionConfig)) {
      return reply.send(await queueMergeRequestPipelineAutoFix({
        payload,
        config,
        store,
        queue,
        gitlabClient,
        statusReporter,
        launchGate,
        runner,
      }));
    }

    const assignedReview = await resolveAssignedReviewTask(payload, decisionConfig, gitlabClient);
    if (assignedReview.shouldCreate) {
      return reply.send(await queueAssignedMergeRequestReview({
        payload,
        details: assignedReview.details,
        config,
        store,
        queue,
        gitlabClient,
        statusReporter,
        launchGate,
        runner,
        onHeadMoved,
        log: fastify.log,
      }));
    }

    const autoAssignedReview = await resolveAutoAssignedBotReviewerTask(payload, decisionConfig, gitlabClient, assignedReview.details);
    if (!autoAssignedReview.shouldCreate) {
      // head-change.ts: a push interrupts old-head /review and fix tasks on
      // every MR, not only those the bot reviews automatically.
      await interruptWorkOnMergeRequestPush({ store, queue, statusReporter, runner, gitlabClient }, payload).catch(() => undefined);
    }
    if (autoAssignedReview.shouldCreate) {
      return reply.send(await queueAssignedMergeRequestReview({
        payload,
        details: autoAssignedReview.details,
        config,
        store,
        queue,
        gitlabClient,
        statusReporter,
        launchGate,
        runner,
        onHeadMoved,
      }));
    }

    if (shouldConsiderMergeRequestAutoFixTask(payload, decisionConfig)) {
      return reply.send(await queueMergeRequestAutoFixFromComment({
        payload,
        config,
        store,
        queue,
        gitlabClient,
        statusReporter,
        launchGate,
        autoFixDecider,
        runner,
      }));
    }

    if (shouldConsiderMergeRequestReviewFollowupTask(payload, decisionConfig)) {
      if (!config.webhookSecret) {
        return reply.send({ status: "ignored", reason: "webhook_secret_required" });
      }
      return reply.send(await queueMergeRequestReviewFollowup({
        payload,
        config,
        store,
        queue,
        gitlabClient,
        statusReporter,
        launchGate,
      }));
    }

    const issueAutomationIntent = issueAutomationIntentFromPayload(payload, decisionConfig);
    if (issueAutomationIntent) {
      return reply.send(await queueIssueAutomationFromLabel({
        payload,
        intent: issueAutomationIntent,
        config,
        store,
        queue,
        gitlabClient,
        statusReporter,
        launchGate,
      }));
    }

    if (shouldCreateIssuePlanTask(payload, decisionConfig)) {
      return reply.send(await postIssueAssignmentHandoff({
        payload,
        gitlabClient,
        handoffKeys: issueAssignmentHandoffKeys,
      }));
    }

    if (shouldProcessSlashCommand(payload, decisionConfig)) {
      let command: SlashCommand | null;
      try {
        command = parseSlashCommand(getNoteBody(payload));
      } catch {
        return reply.code(400).send({
          error: "Invalid GitLab webhook payload",
          reason: "invalid slash command",
        });
      }
      if (!command) {
        return reply.send({ status: "ignored" });
      }
      await reply.matched?.(command);
      if (command.kind === "help") {
        return reply.send(await handleHelpCommand({
          command,
          payload,
          gitlabClient,
        }));
      }
      if (command.kind === "issue-plan" && isMergeRequestPlanCommandPayload(payload)) {
        return reply.send({ status: "ignored", reason: "issue_only" });
      }
      const writeAccess = await authorizeWriteSlashCommand(command, payload);
      if (writeAccess !== true) {
        return reply.send({ status: "ignored", reason: writeAccess });
      }
      // D-17: a command the bot ignores because it no longer works on this MR
      // gets the reason posted on the MR before the webhook answers.
      const commandReply = replyExplainingClosedCommand(reply, () => explainClosedCommand({
        payload,
        config,
        gitlabClient,
        log: fastify.log,
      }));

      if (command.kind === "clear_context") {
        return commandReply.send(await handleClearContextCommand({
          command,
          payload,
          store,
          gitlabClient,
        }));
      }

      if (command.kind === "issue-plan") {
        const result = await queueInitialIssuePlan({
          command, payload, config, store, queue, gitlabClient, statusReporter, launchGate,
        });
        // Deferred and blocked commands can also reference a task without joining it.
        if (webhookAuthenticated && payload.object_attributes?.system !== true && payload.user?.id &&
            (result.status === "queued" || result.status === "duplicate")) {
          reply.verifiedRequester?.(payload.user.id);
        }
        return commandReply.send(result);
      }

      if (command.kind === "plan") {
        return commandReply.send(isMergeRequestPlanCommandPayload(payload)
          ? await handleMergeRequestPlanCommand({
            command,
            payload,
            config,
            store,
            queue,
            gitlabClient,
            statusReporter,
            launchGate,
          })
          : await handleIssuePlanCommand({
            command,
            payload,
            config,
            store,
            queue,
            gitlabClient,
            statusReporter,
            launchGate,
          }));
      }

      if (command.kind === "cancel") {
        const project = projectFromPayload(payload);
        const mergeRequest = mergeRequestFromPayload(payload);
        const lifecycle = await store.closeMergeRequestLifecycle(project.id, mergeRequest.iid, {
          eventTime: lifecycleEventTimeFromPayload(payload),
        });
        if (lifecycle?.status !== "CLOSED") {
          await store.createAuditEvent({
            actor: await resolveGitLabActor(payload.user, config.gitlabUrl, gitlabClient),
            action: "cancel",
            source: "gitlab",
            result: "ignored",
            projectId: project.id,
            mergeRequestIid: mergeRequest.iid,
          }).catch(() => undefined);
          return commandReply.send({ status: "ignored", reason: "stale_lifecycle_event", mergeRequestIid: mergeRequest.iid });
        }
        await cancelActiveMergeRequestTasks(project.id, mergeRequest.iid, lifecycle.generation, store, queue, statusReporter, runner, { ...REQUEST_PATH_WRITEBACK, ...REVOKE_PROXY_TASK_TOKENS });
        await sessions.closeMergeRequestSessions?.(project.id, mergeRequest.iid, lifecycle.generation);
        await stopMergeRequestContainer(project.id, mergeRequest.iid, lifecycle.containerId, lifecycle.generation, runner, config.runnerBackend);
        await onLifecycleClosed(lifecycle, fastify.log);
        await store.createAuditEvent({
          actor: await resolveGitLabActor(payload.user, config.gitlabUrl, gitlabClient),
          action: "cancel",
          source: "gitlab",
          result: "cancelled",
          projectId: project.id,
          mergeRequestIid: mergeRequest.iid,
        }).catch(() => undefined);
        return commandReply.send({ status: "cancelled", mergeRequestIid: mergeRequest.iid });
      }

      if (command.kind === "ci-rebase") {
        return commandReply.send(isMergeRequestPlanCommandPayload(payload)
          ? await queueCiRebaseFromSlashCommand({
            command,
            payload,
            config,
            store,
            queue,
            gitlabClient,
            statusReporter,
            launchGate,
          })
          : { status: "ignored", reason: "ci_rebase_requires_merge_request" });
      }

      if (command.kind === "ci-commits") {
        return commandReply.send(isMergeRequestPlanCommandPayload(payload)
          ? await queueCiCommitsFromSlashCommand({
            command,
            payload,
            config,
            store,
            queue,
            gitlabClient,
            statusReporter,
            launchGate,
          })
          : { status: "ignored", reason: "ci_commits_requires_merge_request" });
      }

      if (command.kind === "session" && (command.action === "open" || command.action === "url")) {
        const mergeRequest = helpMergeRequestFromPayload(payload);
        if (!mergeRequest) return commandReply.send({ status: "ignored", reason: "unsupported_session_target" });
        const project = projectFromPayload(payload);
        const now = new Date().toISOString();
        const openSession = await store.resolveLatestOpenMergeRequestSession(project.id, mergeRequest.iid, now);
        if (openSession && isDockerSessionSource(openSession.task)) {
          const { task, session } = openSession;
          const owner = await sessionCommandOwner(userAuth, webhookAuthenticated, payload.user?.id, session.gitlabUserId, project.id);
          if (!owner) return commandReply.send(command.action === "url" ? { status: "session_url_posted", active: false }
            : { status: "session_open_failed", reason: "session_owned_by_other_user" });
          const post = (body: string) => gitlabClient?.createMergeRequestNote?.({ projectId: project.id, mergeRequestIid: mergeRequest.iid, body });
          if (command.action === "open" && command.agent && task.agent !== command.agent) {
            await post(formatSessionAgentMismatchNote(task.agent, command.agent));
            return commandReply.send({ status: "session_open_skipped", reason: "active_session_agent_mismatch" });
          }
          const webUrl = `${config.publicBaseUrl}/web/tasks/${task.id}/terminal`;
          await post(formatSessionUrlNote({ webUrl, cliCommand: "" }));
          return commandReply.send({ status: command.action === "open" ? "session_opened" : "session_url_posted", taskId: task.id, webUrl });
        }
        const nativeSessionRequested = command.action === "open" ? sessions.substrateSessionsAvailable(project.id) :
          Boolean(openSession && isPinnedSubstrateReview(openSession.task));
        const ownerWithProtectedSession = command.action === "url" && webhookAuthenticated &&
          (await store.listOpenMergeRequestSessions(project.id, mergeRequest.iid)).some(({ session, task }) =>
            session.gitlabUserId !== undefined && session.gitlabUserId === payload.user?.id && session.expiresAt > now &&
            isPinnedSubstrateReview(task));
        if (nativeSessionRequested || ownerWithProtectedSession) {
          const unsignedOpen = !webhookAuthenticated && command.action === "open";
          const release = unsignedOpen ? tryAdmitUnsignedMrSession() : undefined;
          if (unsignedOpen && !release) return commandReply.send({ status: "session_open_failed", reason: "session_note_rate_limited" });
          try {
            return commandReply.send(await handleSubstrateMrSessionCommand({
              payload, action: command.action, publicBaseUrl: config.publicBaseUrl, projectId: project.id, mergeRequestIid: mergeRequest.iid,
              requestedAgent: command.action === "open" ? command.agent : undefined, webhookAuthenticated, webhookDecisionConfig,
              codingAgentAddons: config.codingAgentAddons,
              store, sessions, gitlabClient, gitlabUserClientFactory, userAuth,
            }));
          } finally {
            release?.();
          }
        }
      }

      if (command.kind === "session" && command.action === "url") {
        return commandReply.send(await handleSessionUrlCommand({
          payload,
          store,
          gitlabClient,
          sessions,
        }));
      }

      if (command.kind === "session" && command.action === "close") {
        const result = await handleSessionCloseCommand({
          payload,
          store,
          gitlabClient,
          sessions,
          webhookAuthenticated,
          userAuth,
        });
        await store.createAuditEvent({
          actor: await resolveGitLabActor(payload.user, config.gitlabUrl, gitlabClient),
          action: "session_close",
          source: "gitlab",
          result: typeof result["status"] === "string" ? result["status"] : "unknown",
          taskId: typeof result["taskId"] === "string" ? result["taskId"] : undefined,
          projectId: projectFromPayload(payload).id,
          mergeRequestIid: mergeRequestFromPayload(payload).iid,
        }).catch(() => undefined);
        return commandReply.send(result);
      }

      if (command.kind === "session" && command.action === "open") {
        const reused = await handleExistingSessionOpenCommand({
          payload,
          store,
          gitlabClient,
          sessions,
          requestedAgent: command.agent,
        });
        if (reused) return commandReply.send(reused);
      }

      let askAgent: AgentName | undefined;
      let askAgentFromSession = false;
      let verifiedDockerAskNoteId: number | undefined;
      if (command.kind === "ask") {
        if (isRemovedTerminalTurnCommand(command.message)) {
          return commandReply.send({ status: "ask_skipped", reason: "approved_terminal_turn_unavailable" });
        }
        const project = projectFromPayload(payload);
        const mergeRequest = helpMergeRequestFromPayload(payload);
        const nativeQuestion = sessions.substrateSessionsAvailable(project.id, "ask");
        const noteId = gitLabWebhookNoteId(payload);
        const prior = mergeRequest && noteId !== undefined
          ? await store.findTaskByDedupeKey(dockerAskNoteDedupeKey(project.id, mergeRequest.iid, noteId)) : undefined;
        if (prior && isRetiredTerminalTurnQuestion(prior)) {
          return commandReply.send({ status: "ask_skipped", reason: "ask_note_already_used" });
        }
        if (mergeRequest && noteId !== undefined) {
          // A verified replay follows its original Docker task even if dispatch now selects Substrate.
          const verified = payload.object_attributes?.system !== true && (prior || !nativeQuestion) && (webhookAuthenticated ||
            await verifyUnsignedDockerAskNote(payload, project.id, mergeRequest.iid, noteId));
          if (prior) {
            return commandReply.send(verified ? await replayDockerAsk(prior) :
              { status: "ask_skipped", reason: "ask_note_unverified" });
          }
          if (verified) verifiedDockerAskNoteId = noteId;
        }
        if (nativeQuestion) {
          const release = webhookAuthenticated ? undefined : tryAdmitUnsignedMrSession();
          if (!webhookAuthenticated && !release) return commandReply.send({ status: "ask_skipped", reason: "session_note_rate_limited" });
          try {
            return commandReply.send(await queueSubstratePublicMrQuestion({
              payload, command, webhookAuthenticated, webhookDecisionConfig, config, store, gitlabClient, userAuth, gitlabUserClientFactory,
              launchGate, queue, statusReporter,
            }));
          } finally {
            release?.();
          }
        }
        const resolved = await resolveAskAgent({
          payload,
          store,
          gitlabClient,
          sessions,
          requestedAgent: command.agent,
          defaultAgent: config.defaultAgent,
        });
        if ("refused" in resolved) return commandReply.send(resolved.refused);
        askAgent = resolved.agent;
        askAgentFromSession = resolved.fromSession;
      }

      if (command.kind === "fix" || command.kind === "batch") {
        return commandReply.send(await queueMergeRequestPlanFromSlashCommand({
          command,
          payload,
          config,
          store,
          queue,
          gitlabClient,
          statusReporter,
          launchGate,
        }));
      }

      const trigger = triggerFromCommand(command);
      const agent = askAgent ?? agentFromCommand(command) ?? config.defaultAgent;
      const project = projectFromPayload(payload);
      const mergeRequest = mergeRequestFromPayload(payload);
      const lifecycle = await store.getMergeRequestLifecycle(project.id, mergeRequest.iid);
      if (lifecycle?.status === "CLOSED") {
        return commandReply.send({ status: "ignored", reason: "merge_request_lifecycle_closed", mergeRequestIid: mergeRequest.iid });
      }
      const initialNativeReview = !webhookAuthenticated && command.kind === "review" &&
        Boolean(nativeReviewScope?.({ trigger, project, mergeRequest, agent, payload: {} }));
      const initialReviewNote = command.kind === "review" && !webhookAuthenticated
        ? await verifyUnsignedReviewNote(payload, project.id, mergeRequest.iid, lifecycle, initialNativeReview) : undefined;
      const deliveredHead = webhookAuthenticated && command.kind === "review"
        ? payload.merge_request?.last_commit?.id ?? payload.merge_request?.last_commit?.sha : undefined;
      const authenticatedReviewHead = typeof deliveredHead === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(deliveredHead)
        ? deliveredHead : undefined;
      const sessionOpenContext = command.kind === "session" && command.action === "open"
        ? sessionOpenContextFromLifecycle(lifecycle)
        : undefined;
      const triggerActor = await resolveGitLabActor(payload.user, config.gitlabUrl, gitlabClient);
      // `askAgent` is deliberately absent from `explicit`: when the user omits
      // `--agent`, it is the open session's agent, a resolution rather than an
      // intent. Recording it would let a rerun months later pin an agent the
      // user never typed, permanently shadowing their preference rows.
      const explicit = agentFromCommand(command) ? { agent: agentFromCommand(command)! } : {};
      const providerRequest = buildProviderRequest(explicit);
      const preflightHead = initialReviewNote?.head ?? (authenticatedReviewHead && nativeReviewScope?.({
        trigger, project, mergeRequest, agent, payload: providerRequest,
      }) ? authenticatedReviewHead : undefined);
      const preflight = await preflightLaunch(launchGate, {
        project,
        mergeRequest,
        agent,
        trigger,
        explicit,
        payload: providerRequest,
        ...(preflightHead ? { headSha: preflightHead } : {}),
        // And a session-bound askAgent is obey-proof for the same reason it is
        // not explicit: it is a resolution, but one whose continuity the
        // session depends on — the ask task shares the session's retained
        // container, so a preference row must not switch CLIs mid-session.
        ...(askAgentFromSession ? { lockAgent: true } : {}),
        ...(triggerActor ? { triggerActor } : {}),
      });
      if (!preflight.admit) {
        // A slash command someone just typed: a runner-environment refusal (phase 2 2.0 E2a) creates no task and so no
        // status note, so its reason goes back on the merge request. Credential refusals keep their status note.
        if (preflight.runnerUnsupported) {
          await gitlabClient?.createMergeRequestNote?.({ projectId: project.id, mergeRequestIid: mergeRequest.iid, body: deniedCommandNote(preflight) });
        }
        return commandReply.send(deniedLaunchBody(preflight));
      }
      // The agent the gate resolved a credential for (preference obey under
      // enforce); the created task must run the same agent its pre-resolution
      // snapshot names.
      const launchAgent = preflight.payload.providerPreResolved?.agent ?? agent;
      const taskPayload: Record<string, unknown> = { ...(payload as unknown as Record<string, unknown>),
        ...providerRequest, ...preflight.payload };
      delete taskPayload[DOCKER_LIVE_TURN_APPROVAL_KEY];
      delete taskPayload[DOCKER_LIVE_QUESTION_KEY];
      delete taskPayload[DOCKER_LIVE_QUESTION_EXECUTION_KEY];
      delete taskPayload[DOCKER_SESSION_OPEN_HEAD_KEY];
      if (sessionOpenContext?.ok && lifecycle?.headSha) taskPayload[DOCKER_SESSION_OPEN_HEAD_KEY] = lifecycle.headSha;
      const requireNativeHead = command.kind === "review"
        && nativeReviewScope?.({ trigger, project, mergeRequest, agent: launchAgent, payload: taskPayload });
      // The enforced project/group preference can change the backend after admission.
      // Never reuse the other backend's note proof or rerun permissions in that case.
      const nativeUnsignedReview = !webhookAuthenticated && Boolean(requireNativeHead);
      const unsignedReviewNote = nativeUnsignedReview !== initialNativeReview
        ? await verifyUnsignedReviewNote(payload, project.id, mergeRequest.iid, lifecycle, nativeUnsignedReview)
        : initialReviewNote;
      const unsignedReviewHead = unsignedReviewNote?.head;
      const verifiedReviewNote = command.kind === "review" && (webhookAuthenticated || unsignedReviewHead !== undefined) &&
        payload.object_attributes?.system !== true && gitLabWebhookNoteId(payload) !== undefined;
      if (verifiedReviewNote && payload.user?.id) reply.verifiedRequester?.(payload.user.id);
      // A verified /review note stays on the delivered revision while it waits for either runner.
      const reviewHead = webhookAuthenticated && (requireNativeHead || verifiedReviewNote) ? authenticatedReviewHead : unsignedReviewHead;
      if (requireNativeHead && !reviewHead) {
        fastify.log.warn({ projectId: project.id, mergeRequestIid: mergeRequest.iid,
          webhookAuthenticated, nativeUnsignedReview, agent, launchAgent }, "Native review head unavailable");
        return commandReply.code(422).send({ status: "review_skipped", reason: "native_review_head_unavailable" });
      }
      const taskInput: CreateTaskInput = {
        trigger,
        project,
        mergeRequest,
        agent: launchAgent,
        command,
        payload: taskPayload,
        triggerActor,
        generation: sessionOpenContext?.ok
          ? sessionOpenContext.generation
          : lifecycle?.status === "OPEN"
          ? lifecycle.generation
          : requireNativeHead ? 1 : undefined,
        containerId: sessionOpenContext?.ok ? sessionOpenContext.containerId : undefined,
        workspacePath: sessionOpenContext?.ok ? sessionOpenContext.workspacePath : undefined,
        ...(reviewHead ? { headSha: reviewHead } : {}),
        ...(verifiedReviewNote ? { rerunReason: GITLAB_REVIEW_NOTE_RERUN_REASON } : {}),
        ...(verifiedDockerAskNoteId !== undefined ? { verifiedDockerAskNoteId, dedupeAcrossStatuses: true } : {}),
      };
      const priorReview = unsignedReviewNote && !unsignedReviewHead
        ? await store.findGitLabReviewNoteTask({ ...taskInput, rerunReason: GITLAB_REVIEW_NOTE_RERUN_REASON }) : undefined;
      const createResult = priorReview ? { task: priorReview, created: false } : await store.tryCreateTask(taskInput);
      const task = createResult.task;
      if (command.kind === "session" && command.action === "open") {
        // Creator-only open (a previous review review): a concurrent duplicate webhook
        // dedupes onto the same task. Only the request that CREATED the task
        // may run sessions.open() and write its terminal state — the loser
        // reporting busy against the shared task would mark a session that
        // the winner successfully started as FAILED.
        if (!createResult.created) {
          // Takeover for stalled duplicates (a previous review review): if the creator's
          // attempt died between opening (or failing) the session and writing
          // the terminal state — e.g. a transient DB error made the webhook
          // 500 — the reused task sits PENDING with no live or pending
          // session process, and startup recovery excludes session commands.
          // A redelivery is then the only compensation path: when no process
          // exists for the task, fall through and run the open again instead
          // of reporting in-progress forever.
          const stillStarting = sessions.hasActiveProcess(task.id) || sessions.hasPendingProcess(task.id);
          const latest = await store.getTask(task.id);
          if (stillStarting || latest?.status !== "PENDING") {
            return commandReply.send({ status: "session_open_in_progress", taskId: task.id });
          }
        }
        // Atomic per-task claim (a previous review review): the PENDING/no-process check
        // above is not atomic, so two concurrent redeliveries could both take
        // over the same stalled task — one opening the WebTTY, the other
        // failing on the busy MR and marking the shared task FAILED. All
        // webhook deliveries land on this process, so an in-process mutex is
        // a sufficient owner: only the claim holder may open the session and
        // write terminal state; the loser reports in-progress.
        const releaseOpenClaim = tryAcquireWorkspaceLease(`session-open-claim:${task.id}`);
        if (!releaseOpenClaim) {
          return commandReply.send({ status: "session_open_in_progress", taskId: task.id });
        }
        try {
        if (!sessionOpenContext?.ok) {
          const errorMessage = "No resumable Codex session context for this merge request";
          await store.addLog(task.id, "system", errorMessage);
          // Checked only on this failure path. The lifecycle cannot tell (a reserved review creates it with no
          // container or workspace), so read the last task's runner record.
          await store.updateTask(task.id, {
            status: "FAILED",
            completedAt: new Date().toISOString(),
            errorMessage,
          });
          await gitlabClient?.createMergeRequestNote?.({
            projectId: project.id,
            mergeRequestIid: mergeRequest.iid,
            body: formatNoResumableSessionOpenNote(),
          });
          return commandReply.send({
            status: "session_open_failed",
            reason: sessionOpenContext?.reason ?? "no_resumable_context",
            taskId: task.id,
          });
        }
        try {
          await loadSkillsForTask(task, store, skillResolver);
        } catch (error) {
          await failTaskSetup(task.id, error, store);
          throw error;
        }
        let result;
        try {
          result = await sessions.open(task);
        } catch (error) {
          // A busy MR (worker task or another session holds the lease) is an
          // expected, retryable outcome — the SESSION_OPEN task must reach a
          // terminal state with a clear GitLab hint, not linger PENDING
          // behind a 500 (a previous review review).
          const reason = error instanceof SessionCredentialDeniedError ? error.reason :
            error instanceof InteractiveExecutableUnavailableError ? "agent_executable_unavailable" : "busy_or_error";
          const retryCommand = `\`/session open --agent ${task.agent}\``;
          const errorMessage = error instanceof SessionCredentialDeniedError
            ? error.userMessage
            : reason === "agent_executable_unavailable"
              ? `Runner 镜像找不到 ${task.agent} 的可执行文件。请联系管理员安装或配置该工具，然后重新执行 ${retryCommand}。`
              : `CI Agent 暂时无法开启交互会话。请稍后重新执行 ${retryCommand}。`;
          await store.addLog(task.id, "system", `Interactive session open failed: ${errorMessage}`).catch(() => undefined);
          // The FAILED write is the terminal-state guarantee itself: startup
          // recovery excludes session commands, so a swallowed write failure
          // here would strand the task in PENDING forever. Let it propagate —
          // the webhook then errors, GitLab redelivers, and the takeover
          // branch above (no live/pending process + still PENDING) retries
          // the open on the redelivery instead of parking at
          // session_open_in_progress (a previous review review).
          await store.updateTask(task.id, {
            status: "FAILED",
            completedAt: new Date().toISOString(),
            errorMessage,
          });
          await gitlabClient?.createMergeRequestNote?.({
            projectId: project.id,
            mergeRequestIid: mergeRequest.iid,
            // The gate's own note is the only one that says where to bind a
            // credential, so it replaces the generic wording rather than being
            // posted alongside it — this stays the single note on the MR.
            body: error instanceof SessionCredentialDeniedError ? error.comment : errorMessage,
          }).catch(() => undefined);
          return commandReply.send({ status: "session_open_failed", reason, taskId: task.id });
        }
        await store.addLog(task.id, "system", "Interactive session opened");
        await store.updateTask(task.id, {
          status: "COMPLETED",
          completedAt: new Date().toISOString(),
        });
        if (gitlabClient?.createMergeRequestNote) {
          await gitlabClient.createMergeRequestNote({
            projectId: project.id,
            mergeRequestIid: mergeRequest.iid,
            body: formatSessionUrlNote(result),
          });
        }
        return commandReply.send({ status: "session_opened", taskId: task.id, webUrl: result.webUrl, cliCommand: result.cliCommand,
          ...(result.waitingForAttach ? { waitingForAttach: true } : {}) });
        } finally {
          releaseOpenClaim();
        }
      }

      if (verifiedDockerAskNoteId !== undefined && !createResult.created) {
        return commandReply.send(await replayDockerAsk(task));
      }
      if ((verifiedReviewNote || priorReview) && !createResult.created) {
        if (verifiedReviewNote && task.status === "PENDING") await enqueueWithQueuedStatusNote(task.id, queue, store, statusReporter,
          { updateExistingQueuedNote: false });
        return commandReply.send({ status: task.status === "PENDING" || task.status === "RUNNING" ? "queued" : task.status.toLowerCase(),
          taskId: task.id, deduped: true });
      }
      await enqueueWithQueuedStatusNote(task.id, queue, store, statusReporter);
      return commandReply.send({ status: "queued", taskId: task.id });
    }

    return reply.send({ status: "ignored" });
  };

  const webhookInbox = new WebhookInboxReplayer({
    store,
    dispatch: async (payload, webhookAuthenticated) => {
      const captured = { statusCode: 200, body: undefined as unknown };
      const reply: WebhookReply = {
        code(statusCode) {
          captured.statusCode = statusCode;
          return reply;
        },
        send(body) {
          captured.body = body;
          return reply;
        },
      };
      const traced = await traceGitLabNote(reply, payload, store, webhookDecisionConfig, fastify.log, true) ?? reply;
      try {
        const stale = gitlabClient
          ? await staleMergeRequestHead(payload, async (projectId, mergeRequestIid) =>
            headShaFromMergeRequestDetails(await gitlabClient.getMergeRequest(projectId, mergeRequestIid)))
          : undefined;
        if (stale) await traced.send({ status: "ignored", reason: "stale_merge_request_head", ...stale });
        else await dispatchGitLabWebhook(payload, traced, webhookAuthenticated);
      } catch (error) {
        await traced.failed?.();
        throw error;
      }
      return captured;
    },
    config: webhookInboxConfig,
    logger: fastify.log,
  });
  fastify.decorate("webhookInbox", webhookInbox);
  fastify.addHook("onClose", async () => {
    await webhookInbox.stop();
  });
}
