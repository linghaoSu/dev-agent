// Merge request auto-fix (comment and failed-pipeline triggers, dedupe and
// delay), failed-pipeline summaries and /ci-rebase, moved verbatim out of the
// former http/helpers.ts (consolidation-plan-2026-11 §5 1.1).
import { autoFixFromTaskPayload, isCommentAutoFixSource, type AutoFixSourceSummary } from "../auto-fix-payload.ts";
import { buildMergeRequestRunnerContextReuse } from "./task-rerun.ts";
import { isGitLabNotFoundError, mergeRequestFromPayload, projectFromPayload, type GitLabMergeRequestDetails } from "@ci-agent/gitlab";
import { createSecretRedactor, inertSecretRedactor, type GitLabWebhookPayload, type ProjectRef, type SecretRedactor, type Task, type SlashCommand } from "@ci-agent/shared";
import type { ServerAppDependencies } from "../app.ts";
import type { ActiveMergeRequestAutoFixTaskSummary, MergeRequestAutoFixDecider, MergeRequestAutoFixDecision, MergeRequestAutoFixSourceSummary } from "../auto-fix-decider.ts";
import type { AppConfig } from "../config.ts";
import type { CreateTaskInput, TaskStore, UpdateTaskPatch } from "../store.ts";
import type { AgentRunner } from "@ci-agent/runner";
import { deniedLaunchBody, preflightLaunch, buildProviderRequest, deniedCommandNote } from "../task-launch-request.ts";
import { noteIdFromPayload, isRecord, enqueueWithQueuedStatusNote, messageFromError, type TaskCreationDeps, explicitFromCommand } from "./task-enqueue.ts";
import { headShaFromMergeRequestDetails, mergeRequestWithDetails } from "./merge-request-review.ts";
import { commandInheritsContext, runnerContextReuseDisabled } from "../context-reuse.ts";
import { agentFromCommand } from "./slash-commands.ts";
import { resolveGitLabActor } from "../actor-identity.ts";
import { writeMergeRequestPlanCommandNote, resolveMergeRequestPlanTarget } from "./merge-request-plan.ts";

export async function queueMergeRequestAutoFixFromComment(input: TaskCreationDeps & {
  payload: GitLabWebhookPayload;
  runner: Pick<AgentRunner, "cancelTask">;
  gitlabClient: ServerAppDependencies["gitlabClient"];
  autoFixDecider: MergeRequestAutoFixDecider;
}): Promise<Record<string, unknown>> {
  if (!input.gitlabClient) {
    return { status: "ignored", reason: "missing_gitlab_client" };
  }
  const project = projectFromPayload(input.payload);
  const payloadMergeRequest = mergeRequestFromPayload(input.payload);
  const details = await input.gitlabClient.getMergeRequest(project.id, payloadMergeRequest.iid).catch(() => undefined);
  if (!details) {
    return { status: "ignored", reason: "merge_request_lookup_failed" };
  }
  if (!isBotOwnedMergeRequest(details, input.config)) {
    return { status: "ignored", reason: "merge_request_not_authored_or_assigned_to_bot" };
  }
  const headSha = headShaFromMergeRequestDetails(details);
  if (!headSha) {
    return { status: "ignored", reason: "missing_head_sha" };
  }
  const source = autoFixSourceFromCommentPayload(input.payload);
  const mergeRequest = mergeRequestWithDetails(payloadMergeRequest, details);
  const activeAutoFixTasks = await listActiveMergeRequestAutoFixTasks(input.store, project.id, mergeRequest.iid, headSha);
  const decision = isUnresolvedInlineReviewSource(source)
    ? {
        shouldFix: true,
        shouldSupersedeActiveFix: activeAutoFixTasks.length > 0,
        reason: "unresolved inline review comment",
      } satisfies MergeRequestAutoFixDecision
    : await input.autoFixDecider.decide({
        project,
        mergeRequest,
        headSha,
        source,
        activeAutoFixTasks: activeAutoFixTaskSummaries(activeAutoFixTasks),
      }).catch((error) => ({
        shouldFix: false,
        shouldSupersedeActiveFix: false,
        reason: `auto-fix decision failed: ${messageFromError(error)}`,
      } satisfies MergeRequestAutoFixDecision));
  if (!decision.shouldFix) {
    const task = await recordIgnoredMergeRequestAutoFix({
      source,
      webhookPayload: input.payload,
      project,
      mergeRequest,
      headSha,
      config: input.config,
      store: input.store,
      decision,
      reason: "auto_fix_decision_no_fix",
    });
    return {
      status: "ignored",
      reason: "auto_fix_decision_no_fix",
      decisionReason: decision.reason,
      taskId: task.id,
    };
  }
  if (activeAutoFixTasks.length > 0 && !decision.shouldSupersedeActiveFix) {
    return {
      status: "ignored",
      reason: "auto_fix_decision_keep_active_fix",
      decisionReason: decision.reason,
      activeTaskIds: activeAutoFixTasks.map((task) => task.id),
    };
  }
  return replaceAndQueueMergeRequestAutoFix({
    source,
    webhookPayload: input.payload,
    project,
    mergeRequest,
    headSha,
    launchGate: input.launchGate,
    config: input.config,
    store: input.store,
    queue: input.queue,
    runner: input.runner,
    gitlabClient: input.gitlabClient,
    statusReporter: input.statusReporter,
    decision,
  });
}

export async function queueMergeRequestPipelineAutoFix(input: TaskCreationDeps & {
  payload: GitLabWebhookPayload;
  runner: Pick<AgentRunner, "cancelTask">;
  gitlabClient: ServerAppDependencies["gitlabClient"];
}): Promise<Record<string, unknown>> {
  if (
    !input.gitlabClient ||
    !input.gitlabClient.listPipelineJobs ||
    !input.gitlabClient.getJobTrace ||
    !input.gitlabClient.retryPipeline
  ) {
    return { status: "ignored", reason: "missing_gitlab_client" };
  }
  if (!input.payload.merge_request) {
    return { status: "ignored", reason: "missing_merge_request" };
  }
  if (!isOpenMergeRequestPayload(input.payload.merge_request)) {
    return { status: "ignored", reason: "merge_request_not_open" };
  }
  const pipelineId = pipelineIdFromPayload(input.payload);
  if (!pipelineId) {
    return { status: "ignored", reason: "missing_pipeline_id" };
  }
  const project = projectFromPayload(input.payload);
  const payloadMergeRequest = mergeRequestFromPayload(input.payload);
  const details = await input.gitlabClient.getMergeRequest(project.id, payloadMergeRequest.iid).catch(() => undefined);
  if (!details) {
    return { status: "ignored", reason: "merge_request_lookup_failed" };
  }
  if (!isBotOwnedMergeRequest(details, input.config)) {
    return { status: "ignored", reason: "merge_request_not_authored_or_assigned_to_bot" };
  }
  const retry = await retryFailedPipeline(input.gitlabClient, project.id, pipelineId);
  const headSha = headShaFromMergeRequestDetails(details);
  if (!headSha) {
    return { status: "ignored", reason: "missing_head_sha", retry };
  }
  const failedJobs = await failedPipelineJobSummaries(
    input.gitlabClient,
    project.id,
    pipelineId,
    createSecretRedactor([input.config.gitlabToken]),
  );
  if (
    failedJobs.length > 0 &&
    failedJobs.every((job) => job.trace && isInfrastructureFailureTrace(job.trace))
  ) {
    return { status: "ignored", reason: "pipeline_infrastructure_failure_retried", retry, failedJobCount: failedJobs.length };
  }

  return replaceAndQueueMergeRequestAutoFix({
    source: { kind: "pipeline" },
    webhookPayload: input.payload,
    project,
    mergeRequest: mergeRequestWithDetails(payloadMergeRequest, details),
    headSha,
    launchGate: input.launchGate,
    config: input.config,
    store: input.store,
    queue: input.queue,
    runner: input.runner,
    gitlabClient: input.gitlabClient,
    statusReporter: input.statusReporter,
    pipeline: {
      id: String(pipelineId),
      url: pipelineUrlFromPayload(input.payload) ?? details.head_pipeline?.web_url,
      retry,
      failedJobs: failedJobs.map(({ trace: _trace, ...job }) => job),
    },
  });
}

export async function replaceAndQueueMergeRequestAutoFix(input: TaskCreationDeps & {
  source: {
    kind: string;
    discussionId?: string;
    noteId?: string;
    noteBody?: string;
    authorUsername?: string;
  };
  webhookPayload: GitLabWebhookPayload;
  project: ProjectRef;
  mergeRequest: NonNullable<CreateTaskInput["mergeRequest"]>;
  headSha: string;
  runner: Pick<AgentRunner, "cancelTask">;
  gitlabClient: NonNullable<ServerAppDependencies["gitlabClient"]>;
  decision?: MergeRequestAutoFixDecision;
  pipeline?: {
    id: string;
    url?: string;
    retry: string;
    failedJobs: Array<{
      id: string;
      name?: string;
      stage?: string;
      webUrl?: string;
      traceSummary?: string;
    }>;
  };
}): Promise<Record<string, unknown>> {
  const lifecycle = await input.store.getMergeRequestLifecycle(input.project.id, input.mergeRequest.iid);
  if (lifecycle?.status === "CLOSED") {
    return { status: "ignored", reason: "merge_request_lifecycle_closed", mergeRequestIid: input.mergeRequest.iid };
  }
  const processAfter = autoFixProcessAfter(input.source, input.config);
  const processDelay = processDelayMs(processAfter, new Date());
  const enqueueOptions = processAfter ? { delayMs: processDelay } : undefined;
  const generation = lifecycle?.generation ?? 1;
  const contextReuse = await buildMergeRequestRunnerContextReuse({
    store: input.store,
    projectId: input.project.id,
    mergeRequestIid: input.mergeRequest.iid,
    headSha: input.headSha,
    generation,
  });
  const dedupeSuffix = autoFixDedupeSuffix(input.source, input.pipeline, {
    projectId: input.project.id,
    mergeRequestIid: input.mergeRequest.iid,
    headSha: input.headSha,
    generation,
  });
  const appendPendingAggregate = async (): Promise<Task | undefined> => {
    if (!processAfter || !isCommentAutoFixSource(input.source)) {
      return undefined;
    }
    // Deliberately outside the preflight/obey flow below: this only APPENDS a
    // source to an existing PENDING task's payload (and pushes its debounce
    // deadline) — it never creates a row, and the task's agent and credential
    // verdict were fixed when it was created, so there is nothing here for
    // the gate to resolve or obey.
    return input.store.appendPendingMergeRequestAutoFixSource({
      projectId: input.project.id,
      mergeRequestIid: input.mergeRequest.iid,
      headSha: input.headSha,
      dedupeSuffix,
      webhookPayload: input.webhookPayload,
      source: input.source,
      decision: input.decision,
      processAfter,
    });
  };
  const pendingAggregate = await appendPendingAggregate();
  if (pendingAggregate) {
    await input.store.addLog(
      pendingAggregate.id,
      "system",
      `Aggregated MR auto-fix ${input.source.kind} trigger at ${input.headSha}`,
    );
    await input.queue.enqueue(pendingAggregate.id, enqueueOptions);
    return {
      status: "queued",
      taskId: pendingAggregate.id,
      deduped: true,
      supersededTaskIds: [],
    };
  }
  const activeAutoFixTasks = await listActiveMergeRequestAutoFixTasks(
    input.store,
    input.project.id,
    input.mergeRequest.iid,
    input.headSha,
  );
  const latePendingAggregate = await appendPendingAggregate();
  if (latePendingAggregate) {
    await input.store.addLog(
      latePendingAggregate.id,
      "system",
      `Aggregated MR auto-fix ${input.source.kind} trigger at ${input.headSha}`,
    );
    await input.queue.enqueue(latePendingAggregate.id, enqueueOptions);
    return {
      status: "queued",
      taskId: latePendingAggregate.id,
      deduped: true,
      supersededTaskIds: [],
    };
  }
  // Ahead of the note cleanup and the supersede loop below: both are
  // irreversible, and a denial after them would cancel the running auto-fix and
  // delete its notes while creating nothing in its place.
  const autoFixPreflight = await preflightLaunch(input.launchGate, {
    project: input.project,
    mergeRequest: input.mergeRequest,
    agent: input.config.defaultAgent,
    trigger: "MR_FIX_PLAN",
    explicit: {},
    headSha: input.headSha,
  });
  if (!autoFixPreflight.admit) {
    return { ...deniedLaunchBody(autoFixPreflight), supersededTaskIds: [] };
  }
  // An auto-fix trigger carries no explicit agent, so under enforce the gate's
  // obeyed agent is the one that runs.
  const autoFixAgent = autoFixPreflight.payload.providerPreResolved?.agent ?? input.config.defaultAgent;
  const cleanup = await deleteStatusNotesForSupersededAutoFixTasks(activeAutoFixTasks, input.gitlabClient);
  if (!cleanup.ok) {
    return {
      status: "cleanup_failed",
      taskId: cleanup.taskId,
      reason: cleanup.reason,
    };
  }

  const completedAt = new Date().toISOString();
  for (const task of activeAutoFixTasks) {
    const patch: UpdateTaskPatch = {
      status: "SUPERSEDED",
      completedAt,
      errorMessage: "Superseded by newer MR auto-fix trigger",
      reportStatus: "SUPPRESSED",
      statusNoteId: undefined,
      statusNoteState: undefined,
      runOwner: undefined,
      runClaimUntil: undefined,
      workerPhase: undefined,
    };
    const supersededPending = await input.store.updateTaskIfStatus(task.id, "PENDING", patch);
    if (!supersededPending) {
      const supersededRunning = await input.store.updateTaskIfStatus(task.id, "RUNNING", patch);
      if (supersededRunning) {
        await input.runner.cancelTask?.(task.id, "Superseded by newer MR auto-fix trigger");
      }
    }
  }

  const reservation = await input.store.tryCreateTask({
    trigger: "MR_FIX_PLAN",
    project: input.project,
    mergeRequest: input.mergeRequest,
    agent: autoFixAgent,
    payload: {
      webhook: input.webhookPayload,
      autoFix: {
        source: input.source,
        ...(isCommentAutoFixSource(input.source) ? { sources: [input.source] } : {}),
        ...(processAfter ? { debounceUntil: processAfter } : {}),
        ...(input.decision ? { decision: input.decision } : {}),
        ...(input.pipeline ? { pipeline: input.pipeline } : {}),
      },
      mrFixPlan: {
        source: {
          kind: input.pipeline ? "pipeline_auto_fix" : "comment_auto_fix",
          triggerKind: input.source.kind,
        },
        previousTaskId: contextReuse.previous?.taskId,
        previousContextSource: contextReuse.previous?.source,
        inheritContext: contextReuse.inheritContext,
      },
      runnerContextReuse: contextReuse,
      ...autoFixPreflight.payload,
    },
    dedupeSuffix,
    headSha: input.headSha,
    lastReviewedSha: lifecycle?.lastReviewedSha,
    processAfter,
    generation,
    containerId: lifecycle?.status === "OPEN" ? lifecycle.containerId : undefined,
    workspacePath: lifecycle?.status === "OPEN" ? lifecycle.workspacePath : undefined,
  });
  if (!reservation.created) {
    const aggregatedTask = await appendPendingAggregate();
    const task = aggregatedTask ?? reservation.task;
    await input.store.addLog(
      task.id,
      "system",
      `Aggregated MR auto-fix ${input.source.kind} trigger at ${input.headSha}`,
    );
    await input.queue.enqueue(task.id, enqueueOptions);
    return {
      status: "queued",
      taskId: task.id,
      deduped: true,
      supersededTaskIds: [],
    };
  }
  const task = reservation.task;
  await input.store.addLog(
    task.id,
    "system",
    `Queued MR fix plan for ${input.source.kind} trigger at ${input.headSha}`,
  );
  await enqueueWithQueuedStatusNote(task.id, input.queue, input.store, input.statusReporter, enqueueOptions);
  return {
    status: "queued",
    taskId: task.id,
    supersededTaskIds: activeAutoFixTasks.map((task) => task.id),
  };
}

export async function deleteStatusNotesForSupersededAutoFixTasks(
  tasks: Task[],
  gitlabClient: NonNullable<ServerAppDependencies["gitlabClient"]>,
): Promise<{ ok: true } | { ok: false; taskId: string; reason: string }> {
  for (const task of tasks) {
    if (!task.mergeRequest || !task.statusNoteId) {
      continue;
    }
    if (!gitlabClient.deleteMergeRequestNote) {
      return { ok: false, taskId: task.id, reason: "delete_merge_request_note_unavailable" };
    }
    try {
      await gitlabClient.deleteMergeRequestNote({
        projectId: task.project.id,
        mergeRequestIid: task.mergeRequest.iid,
        noteId: task.statusNoteId,
      });
    } catch (error) {
      if (isGitLabNotFoundError(error)) {
        continue;
      }
      return { ok: false, taskId: task.id, reason: messageFromError(error) };
    }
  }
  return { ok: true };
}

export async function recordIgnoredMergeRequestAutoFix(input: {
  source: AutoFixSourceSummary;
  webhookPayload: GitLabWebhookPayload;
  project: ProjectRef;
  mergeRequest: NonNullable<CreateTaskInput["mergeRequest"]>;
  headSha: string;
  config: AppConfig;
  store: TaskStore;
  decision: MergeRequestAutoFixDecision;
  reason: string;
}): Promise<Task> {
  const lifecycle = await input.store.getMergeRequestLifecycle(input.project.id, input.mergeRequest.iid);
  const task = await input.store.createTask({
    trigger: "MR_AUTO_FIX",
    project: input.project,
    mergeRequest: input.mergeRequest,
    agent: input.config.defaultAgent,
    payload: {
      webhook: input.webhookPayload,
      autoFix: {
        source: input.source,
        sources: [input.source],
        decision: input.decision,
        ignoredReason: input.reason,
      },
    },
    dedupeSuffix: [
      "auto-fix",
      "ignored",
      input.source.kind,
      input.source.discussionId ?? "no-discussion",
      input.source.noteId ?? "no-note",
      Date.now(),
    ].join(":"),
    headSha: input.headSha,
    lastReviewedSha: lifecycle?.lastReviewedSha,
    generation: lifecycle?.status === "OPEN" ? lifecycle.generation : undefined,
    containerId: lifecycle?.status === "OPEN" ? lifecycle.containerId : undefined,
    workspacePath: lifecycle?.status === "OPEN" ? lifecycle.workspacePath : undefined,
  });
  const ignored = await input.store.updateTask(task.id, {
    status: "IGNORED",
    completedAt: new Date().toISOString(),
    reportStatus: "SUPPRESSED",
    errorMessage: `${input.reason}: ${input.decision.reason}`,
  });
  await input.store.addLog(ignored.id, "system", `Ignored MR auto-fix trigger: ${input.decision.reason}`);
  return ignored;
}

export async function listActiveMergeRequestAutoFixTasks(
  store: TaskStore,
  projectId: number,
  mergeRequestIid: number,
  headSha: string,
): Promise<Task[]> {
  return (await store.listActiveMergeRequestTasks(projectId, mergeRequestIid))
    .filter((task) => (task.trigger === "MR_AUTO_FIX" || task.trigger === "MR_FIX_PLAN") && task.headSha === headSha);
}

export function activeAutoFixTaskSummaries(tasks: Task[]): ActiveMergeRequestAutoFixTaskSummary[] {
  return tasks.map((task) => ({
    id: task.id,
    status: task.status,
    createdAt: task.createdAt,
    source: autoFixSourceFromTaskPayload(task.payload),
  }));
}

export function autoFixSourceFromTaskPayload(payload: unknown): MergeRequestAutoFixSourceSummary | undefined {
  return autoFixFromTaskPayload(payload)?.source;
}

export function autoFixSourceFromCommentPayload(payload: GitLabWebhookPayload): {
  kind: "discussion" | "note";
  discussionId?: string;
  noteId?: string;
  noteBody?: string;
  authorUsername?: string;
} {
  const objectAttributes = payload.object_attributes ?? {};
  const type = typeof objectAttributes["type"] === "string" ? objectAttributes["type"] : undefined;
  const discussionId = stringValue(objectAttributes["discussion_id"]);
  const isDiscussion = Boolean(discussionId && (type === "DiffNote" || type === "DiscussionNote"));
  const position = autoFixPositionFromPayload(payload);
  return {
    kind: isDiscussion ? "discussion" : "note",
    ...(discussionId ? { discussionId } : {}),
    noteId: noteIdFromPayload(payload),
    noteBody: stringValue(objectAttributes["note"]),
    ...(payload.user?.username ? { authorUsername: payload.user.username } : {}),
    ...(type ? { type } : {}),
    ...(typeof objectAttributes["resolvable"] === "boolean" ? { resolvable: objectAttributes["resolvable"] } : {}),
    ...(typeof objectAttributes["resolved"] === "boolean" ? { resolved: objectAttributes["resolved"] } : {}),
    ...position,
  };
}

export function isUnresolvedInlineReviewSource(source: MergeRequestAutoFixSourceSummary): boolean {
  return source.kind === "discussion" &&
    (source.type === "DiffNote" || source.type === "DiscussionNote") &&
    source.resolvable === true &&
    source.resolved === false;
}

export function autoFixPositionFromPayload(payload: GitLabWebhookPayload): { filePath?: string; line?: number } {
  const position = payload.object_attributes?.["position"];
  if (!isRecord(position)) {
    return {};
  }
  const filePath = stringValue(position["new_path"]) ?? stringValue(position["old_path"]);
  const line = numberValue(position["new_line"]) ??
    lineRangeNumber(position["line_range"], "end", "new_line") ??
    lineRangeNumber(position["line_range"], "start", "new_line") ??
    numberValue(position["old_line"]) ??
    lineRangeNumber(position["line_range"], "end", "old_line") ??
    lineRangeNumber(position["line_range"], "start", "old_line");
  return {
    ...(filePath ? { filePath } : {}),
    ...(line !== undefined ? { line } : {}),
  };
}

export function lineRangeNumber(value: unknown, edge: "start" | "end", key: "new_line" | "old_line"): number | undefined {
  if (!isRecord(value) || !isRecord(value[edge])) {
    return undefined;
  }
  return numberValue(value[edge][key]);
}

export function isBotOwnedMergeRequest(details: GitLabMergeRequestDetails, config: AppConfig): boolean {
  return details.author?.username === config.botUsername ||
    details.assignee?.username === config.botUsername ||
    (details.assignees ?? []).some((assignee) => assignee.username === config.botUsername);
}

export function autoFixDedupeSuffix(
  source: { kind: string; discussionId?: string; noteId?: string },
  pipeline?: { id: string },
  context?: {
    projectId: number;
    mergeRequestIid: number;
    headSha: string;
    generation?: number;
  },
): string {
  if (pipeline) {
    return `auto-fix:pipeline:${pipeline.id}:${Date.now()}`;
  }
  if (context && isCommentAutoFixSource(source)) {
    return [
      "auto-fix",
      "comment",
      context.projectId,
      context.mergeRequestIid,
      context.headSha,
      context.generation ?? "no-generation",
    ].join(":");
  }
  return [
    "auto-fix",
    source.kind,
    source.discussionId ?? "no-discussion",
    source.noteId ?? "no-note",
    Date.now(),
  ].join(":");
}

export function autoFixProcessAfter(source: { kind: string }, config: AppConfig): string | undefined {
  const debounceMs = config.mrAutoFixDebounceMs ?? 10_000;
  if (!isCommentAutoFixSource(source) || debounceMs <= 0) {
    return undefined;
  }
  return new Date(Date.now() + debounceMs).toISOString();
}

export function processDelayMs(processAfter: string | undefined, now: Date): number {
  if (!processAfter) {
    return 0;
  }
  const processAfterMs = new Date(processAfter).getTime();
  return Number.isFinite(processAfterMs) ? Math.max(0, processAfterMs - now.getTime()) : 0;
}

export async function retryFailedPipeline(
  gitlabClient: NonNullable<ServerAppDependencies["gitlabClient"]>,
  projectId: number | string,
  pipelineId: number | string,
): Promise<string> {
  try {
    await gitlabClient.retryPipeline?.(projectId, pipelineId);
    return "requested";
  } catch (error) {
    return `failed: ${messageFromError(error)}`;
  }
}

/**
 * Failed jobs for a pipeline, with their traces.
 *
 * `redactor` is not optional decoration: a CI job trace is third-party text
 * that routinely echoes the environment it ran with, and `traceSummary` is
 * carried into the task payload, which is persisted. GitLab masks its own
 * masked variables in a trace, but it has no idea about the PAT this system
 * hands to the runner — so the trace is scrubbed here, at the point it enters
 * the system, rather than at each of the places it later ends up.
 */
export async function failedPipelineJobSummaries(
  gitlabClient: NonNullable<ServerAppDependencies["gitlabClient"]>,
  projectId: number | string,
  pipelineId: number | string,
  redactor: SecretRedactor = inertSecretRedactor,
): Promise<Array<{
  id: string;
  name?: string;
  stage?: string;
  webUrl?: string;
  trace?: string;
  traceSummary?: string;
}>> {
  const jobs = await gitlabClient.listPipelineJobs?.(projectId, pipelineId, "failed") ?? [];
  return Promise.all(jobs.map(async (job) => {
    let trace: string | undefined;
    try {
      const fetched = await gitlabClient.getJobTrace?.(projectId, job.id);
      trace = fetched === undefined ? undefined : redactor.redact(fetched);
    } catch (error) {
      // The failure message can quote the request URL, which carries the token.
      trace = redactor.redact(`Failed to fetch job trace: ${messageFromError(error)}`);
    }
    return {
      id: String(job.id),
      name: job.name,
      stage: job.stage,
      webUrl: job.web_url,
      ...(trace ? { trace, traceSummary: summarizeJobTrace(trace) } : {}),
    };
  }));
}

export function summarizeJobTrace(trace: string): string {
  const normalized = trace.replace(/\r\n/g, "\n").split("\n").map((line) => line.trimEnd());
  const meaningful = normalized.filter((line) => line.trim().length > 0);
  const tail = meaningful.slice(-80).join("\n");
  return tail.length <= 8_000 ? tail : tail.slice(tail.length - 8_000);
}

export function isInfrastructureFailureTrace(trace: string): boolean {
  return /(?:ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ESOCKETTIMEDOUT|TLS handshake timeout|i\/o timeout|network timeout|connection (?:reset|refused|timed out)|temporary failure|could not resolve host|DNS|502 Bad Gateway|503 Service Unavailable|504 Gateway Timeout|no healthy upstream|runner system failure|failed to pull image|pulling image .* timed out|registry.*(?:timeout|unavailable)|npm ERR!.*(?:network|fetch failed|EAI_AGAIN)|pnpm.*(?:ERR_PNPM_FETCH|fetch failed|EAI_AGAIN)|yarn.*(?:network|ESOCKETTIMEDOUT))/i
    .test(trace);
}

export function pipelineIdFromPayload(payload: GitLabWebhookPayload): number | string | undefined {
  const value = payload.object_attributes?.["id"] ?? payload.object_attributes?.["pipeline_id"];
  if (typeof value === "number" || (typeof value === "string" && value.trim())) {
    return value;
  }
  return undefined;
}

export function pipelineUrlFromPayload(payload: GitLabWebhookPayload): string | undefined {
  const value = payload.object_attributes?.["url"] ?? payload.object_attributes?.["web_url"];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function isOpenMergeRequestPayload(mergeRequest: NonNullable<GitLabWebhookPayload["merge_request"]>): boolean {
  if (!mergeRequest.state && !mergeRequest.action) {
    return true;
  }
  return mergeRequest.state === "opened" ||
    mergeRequest.action === "open" ||
    mergeRequest.action === "reopen" ||
    mergeRequest.action === "update";
}

export function stringValue(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) {
    return value.trim();
  }
  if (typeof value === "number") {
    return String(value);
  }
  return undefined;
}

export function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export async function queueCiRebaseFromSlashCommand(input: TaskCreationDeps & {
  command: Extract<SlashCommand, { kind: "ci-rebase" }>;
  payload: GitLabWebhookPayload;
  gitlabClient: ServerAppDependencies["gitlabClient"];
}): Promise<Record<string, unknown>> {
  const target = await resolveMergeRequestPlanTarget(input.payload, input.store, input.gitlabClient);
  if (!target.ok) {
    return { status: "ignored", reason: target.reason };
  }
  const { project, mergeRequest, headSha, generation, lifecycle } = target;
  const noteId = noteIdFromPayload(input.payload);
  const contextReuse = commandInheritsContext(input.command)
    ? await buildMergeRequestRunnerContextReuse({
      store: input.store,
      command: input.command,
      projectId: project.id,
      mergeRequestIid: mergeRequest.iid,
      headSha,
      generation,
    })
    : runnerContextReuseDisabled("mr_fix_plan");
  const rebaseAgent = agentFromCommand(input.command) ?? input.config.defaultAgent;
  const rebaseExplicit = explicitFromCommand(input.command);
  const rebaseActor = await resolveGitLabActor(input.payload.user, input.config.gitlabUrl, input.gitlabClient);
  // The MR is resolved in its target project. A fork is only the push source.
  const targetProjectId = project.id;
  const targetHead = await input.gitlabClient?.getBranchHeadSha?.(targetProjectId, mergeRequest.targetBranch).catch(() => undefined);
  const targetHeadSha = targetHead && /^[a-f0-9]{40}$/.test(targetHead) ? targetHead : undefined;
  const rebaseTarget = targetHeadSha ? { targetProjectId, targetHeadSha } : undefined;
  const rebasePreflight = await preflightLaunch(input.launchGate, {
    project,
    mergeRequest,
    agent: rebaseAgent,
    trigger: "CI_REBASE",
    explicit: rebaseExplicit,
    ...(rebaseActor ? { triggerActor: rebaseActor } : {}),
    headSha,
    payload: { ciRebase: rebaseTarget, runnerContextReuse: contextReuse },
  });
  if (!rebasePreflight.admit) {
    await writeMergeRequestPlanCommandNote(
      input.gitlabClient,
      project.id,
      mergeRequest.iid,
      deniedCommandNote(rebasePreflight),
    );
    return deniedLaunchBody(rebasePreflight);
  }
  // The agent the gate resolved a credential for (preference obey under
  // enforce); the rebase task must run that same agent.
  const rebaseLaunchAgent = rebasePreflight.payload.providerPreResolved?.agent ?? rebaseAgent;
  const reservation = await input.store.tryCreateTask({
    trigger: "CI_REBASE",
    project,
    mergeRequest,
    agent: rebaseLaunchAgent,
    command: input.command,
    payload: {
      webhook: input.payload,
      ciRebase: {
        sourceBranch: mergeRequest.sourceBranch,
        targetBranch: mergeRequest.targetBranch,
        targetRemoteRef: `refs/remotes/origin/${mergeRequest.targetBranch}`,
        ...rebaseTarget,
        actorUsername: input.payload.user?.username,
        noteId,
        previousTaskId: contextReuse.previous?.taskId,
        previousContextSource: contextReuse.previous?.source,
        inheritContext: contextReuse.inheritContext,
      },
      runnerContextReuse: contextReuse,
      ...buildProviderRequest(rebaseExplicit),
      ...rebasePreflight.payload,
    },
    headSha,
    generation,
    containerId: lifecycle?.status === "OPEN" ? lifecycle.containerId : undefined,
    workspacePath: lifecycle?.status === "OPEN" ? lifecycle.workspacePath : undefined,
    dedupeSuffix: `ci-rebase:${noteId}`,
    ...(rebaseActor ? { triggerActor: rebaseActor } : {}),
    rerunReason: "ci_rebase",
  });
  if (!reservation.created) {
    return {
      status: reservation.task.status === "PENDING" ? "queued" : reservation.task.status.toLowerCase(),
      taskId: reservation.task.id,
      deduped: true,
    };
  }
  await input.store.addLog(reservation.task.id, "system", "Queued CI rebase for /ci-rebase");
  await enqueueWithQueuedStatusNote(reservation.task.id, input.queue, input.store, input.statusReporter);
  return { status: "queued", taskId: reservation.task.id, deduped: false };
}

export async function queueCiCommitsFromSlashCommand(input: TaskCreationDeps & {
  command: Extract<SlashCommand, { kind: "ci-commits" }>;
  payload: GitLabWebhookPayload;
  gitlabClient: ServerAppDependencies["gitlabClient"];
}): Promise<Record<string, unknown>> {
  const target = await resolveMergeRequestPlanTarget(input.payload, input.store, input.gitlabClient);
  if (!target.ok) {
    if (target.reason === "missing_head_sha") {
      await writeMergeRequestPlanCommandNote(
        input.gitlabClient, projectFromPayload(input.payload).id, mergeRequestFromPayload(input.payload).iid,
        "`/ci-commits` 未创建任务。无法读取 MR 源分支的最新提交，请确认源分支存在且可访问后重试。",
      );
    }
    return { status: "ignored", reason: target.reason };
  }
  const { project, mergeRequest, headSha, generation, lifecycle } = target;
  const noteId = noteIdFromPayload(input.payload);
  const contextReuse = commandInheritsContext(input.command)
    ? await buildMergeRequestRunnerContextReuse({
      store: input.store,
      command: input.command,
      projectId: project.id,
      mergeRequestIid: mergeRequest.iid,
      headSha,
      generation,
    })
    : runnerContextReuseDisabled("mr_fix_plan");
  const commitsAgent = agentFromCommand(input.command) ?? input.config.defaultAgent;
  const commitsExplicit = explicitFromCommand(input.command);
  const commitsActor = await resolveGitLabActor(input.payload.user, input.config.gitlabUrl, input.gitlabClient);
  const targetProjectId = project.id;
  const targetHead = await input.gitlabClient?.getBranchHeadSha?.(targetProjectId, mergeRequest.targetBranch).catch(() => undefined);
  const targetHeadSha = targetHead && /^[a-f0-9]{40}$/.test(targetHead) ? targetHead : undefined;
  const commitsTarget = targetHeadSha ? { targetProjectId, targetHeadSha } : undefined;
  const preflight = await preflightLaunch(input.launchGate, {
    project,
    mergeRequest,
    agent: commitsAgent,
    trigger: "CI_COMMITS",
    explicit: commitsExplicit,
    ...(commitsActor ? { triggerActor: commitsActor } : {}),
    headSha,
    payload: { ciCommits: commitsTarget, runnerContextReuse: contextReuse },
  });
  if (!preflight.admit) {
    await writeMergeRequestPlanCommandNote(
      input.gitlabClient,
      project.id,
      mergeRequest.iid,
      deniedCommandNote(preflight),
    );
    return deniedLaunchBody(preflight);
  }
  const launchAgent = preflight.payload.providerPreResolved?.agent ?? commitsAgent;
  const reservation = await input.store.tryCreateTask({
    trigger: "CI_COMMITS",
    project,
    mergeRequest,
    agent: launchAgent,
    command: input.command,
    payload: {
      webhook: input.payload,
      ciCommits: {
        sourceBranch: mergeRequest.sourceBranch,
        targetBranch: mergeRequest.targetBranch,
        targetRemoteRef: `refs/remotes/origin/${mergeRequest.targetBranch}`,
        ...commitsTarget,
        ...(input.command.rebase ? { rebase: true } : {}),
        ...(input.command.instruction ? { instruction: input.command.instruction } : {}),
        actorUsername: input.payload.user?.username,
        noteId,
        previousTaskId: contextReuse.previous?.taskId,
        previousContextSource: contextReuse.previous?.source,
        inheritContext: contextReuse.inheritContext,
      },
      runnerContextReuse: contextReuse,
      ...buildProviderRequest(commitsExplicit),
      ...preflight.payload,
    },
    headSha,
    generation,
    containerId: lifecycle?.status === "OPEN" ? lifecycle.containerId : undefined,
    workspacePath: lifecycle?.status === "OPEN" ? lifecycle.workspacePath : undefined,
    dedupeSuffix: `ci-commits:${noteId}`,
    ...(commitsActor ? { triggerActor: commitsActor } : {}),
    rerunReason: "ci_commits",
  });
  if (!reservation.created) {
    return {
      status: reservation.task.status === "PENDING" ? "queued" : reservation.task.status.toLowerCase(),
      taskId: reservation.task.id,
      deduped: true,
    };
  }
  await input.store.addLog(reservation.task.id, "system", "Queued CI commits cleanup for /ci-commits");
  await enqueueWithQueuedStatusNote(reservation.task.id, input.queue, input.store, input.statusReporter);
  return { status: "queued", taskId: reservation.task.id, deduped: false };
}
