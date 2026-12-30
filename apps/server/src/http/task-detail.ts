import { nativePlaywrightPreviewUrl } from "./playwright-preview.ts";
import { personalTaskStatus } from "../personal-task-status.ts";
import { isPinnedSubstrateReview } from "../runner-route.ts";
import { isAgyIssuePlan } from "../coding-agent-addons.ts";
import { buildPlanArchiveUrl } from "./plan-archive.ts";
import { readTaskPlanEffect, taskExecutionEvidence, verifiedExecutionBackend } from "../task-execution-evidence.ts";
import { usageTaskRef } from "../model-request.ts";
import { estimateQueueWait } from "../queue-wait.ts";
import { cancelledProjectSlot } from "../project-capacity.ts";
// Console task detail: the task with its logs, usage, subagent threads and
// browser artifacts, plus the on-demand sub-resources (a skill's SKILL.md, a
// prompt block, the rebuilt prompt segments, a browser artifact file, the
// logs alone). Moved out of createServerApp (app.ts)
// (consolidation-plan-2026-11 §5 1.1).
import type { FastifyInstance, FastifyRequest } from "fastify";
import { agentTokenUsageBaseline, parseAgentTokenUsage, summarizeAgentTokenUsage, parseSkillContent, type AgentLog, type AgentSubagentThread,
  type ReviewViewProfileFiltered, type SecretRedactor, type Task } from "@ci-agent/shared";
import type { ServerAppDependencies } from "../app.ts";
import { dockerPlaywrightPreviewUrl, isDockerVisualTask, usesDockerPlaywright } from "../docker-playwright-preview.ts";
import { hasBrowserVideo, browserArtifactsWithUrls, openBrowserArtifactFile, readBrowserArtifacts, resolveBrowserTaskArtifactDir } from "../browser-artifacts.ts";
import { browserTaskArtifactDirCandidates } from "../runner-options.ts";
import { runnerContextReuseFromPayload } from "../context-reuse.ts";
import { isDockerSessionSource, taskRequesterGitLabUserIds, type TaskSnapshotStore } from "../store.ts";
import { rebuildPromptFromBlocks } from "../prompt-preview.ts";
import { auditForOperatorApi, browserArtifactContentType, browserArtifactUrl, logsForOperatorApi, parseByteRange, taskForOperatorApi, type TaskApiOptions } from "./operator-api.ts";
import { hasWriteScope, oauthUserFromRequest } from "./gitlab-user-auth.ts";
import { sessionSummary } from "./task-session.ts";
import { matchesTaskSessionLifecycle } from "./task-session-open.ts";
import { DEVELOPER_ACCESS, REPORTER_ACCESS, type RouteAccess } from "./route-access.ts";
import { registerGitLabNoteTraceRoute } from "./gitlab-note-trace.ts";

export interface TaskDetailRouteDeps {
  readSubagentThreads(task: Task, logs: AgentLog[], debug: (fields: Record<string, unknown>, message: string) => void): Promise<AgentSubagentThread[]>;
  config: ServerAppDependencies["config"];
  store: ServerAppDependencies["store"];
  sessions: Partial<Pick<NonNullable<ServerAppDependencies["sessions"]>, "acceptsSubstrateSession">>;
  taskForUser: RouteAccess["taskForUser"];
  hasProjectAccess: RouteAccess["hasProjectAccess"];
  /** A module may require system-manager access instead of project membership. */
  moduleCancelPermission?: (task: Task, request: FastifyRequest) => boolean | undefined;
  taskApiOptions: () => TaskApiOptions;
  operatorLogRedactor: SecretRedactor;
  playwrightPreviewEnabled?: boolean;
  nativeFrames?: ServerAppDependencies["nativePreviewFrames"];
  /**
   * What the project profile output filter kept off GitLab for this task,
   * passed in so this kernel file does not import the project profile module.
   */
  taskProfileFiltered(request: FastifyRequest, task: Task): Promise<{ profileFiltered?: ReviewViewProfileFiltered }>;
}

export function registerTaskDetailRoutes(fastify: FastifyInstance, {
  moduleCancelPermission,
  config, store, sessions, playwrightPreviewEnabled, nativeFrames, readSubagentThreads, taskForUser, hasProjectAccess, taskApiOptions, operatorLogRedactor, taskProfileFiltered,
}: TaskDetailRouteDeps): void {
  registerGitLabNoteTraceRoute(fastify, store, hasProjectAccess);
  fastify.get("/api/tasks/:taskId", async (request, reply) => {
    const taskId = (request.params as { taskId: string }).taskId;
    const task = await taskForUser(request, reply, taskId, REPORTER_ACCESS);
    if (!task) return reply;
    const { expectedBackend } = request.query as { expectedBackend?: unknown };
    if (expectedBackend !== undefined && expectedBackend !== "docker" && expectedBackend !== "substrate") {
      return reply.code(400).send({ error: "expectedBackend must be docker or substrate" });
    }
    const events = await store.listAuditEvents({ taskId });
    const requesterGitLabUserIds = taskRequesterGitLabUserIds(task, events);
    const execution = taskExecutionEvidence(task, events);
    const native = isPinnedSubstrateReview(task);
    if (expectedBackend && verifiedExecutionBackend(task, execution) !== expectedBackend) {
      return reply.code(409).send({ error: "Task execution could not be verified for the expected backend", taskId, expectedBackend, execution });
    }
    const plan = await readTaskPlanEffect(task, store);
    if (plan) execution.effect = plan;
    // Check before reading files: if the upload finishes between these two reads,
    // another detail poll is harmless. The reverse order could miss the final video.
    const browserRecordingPending = task.status === "CANCELLED" && task.trigger === "ISSUE_PLAN_APPROVED_IMPLEMENTATION"
      && isPinnedSubstrateReview(task) && await store.isBrowserRecordingPending?.(taskId);
    const logs = await store.getLogs(taskId, { operatorDetail: Boolean(oauthUserFromRequest(request)) });
    const previousTaskId = runnerContextReuseFromPayload(task.payload)?.previous?.taskId;
    const baselineLogs = previousTaskId ? await store.getLogs(previousTaskId) : [];
    const visibleLogs = logsForOperatorApi(logs, operatorLogRedactor);
    // Retention can remove usage frames, and a native run can end before its final activity.
    // The ledger already contains increments, so never add them to the CLI samples.
    const loggedUsage = parseAgentTokenUsage(logs, { baselineLogs });
    const tokenUsage = loggedUsage.samples.length ? loggedUsage
      : summarizeAgentTokenUsage(await store.listTaskUsageSamples(task.project.id, task.id));
    const browserTaskDir = await resolveBrowserTaskArtifactDir(browserTaskArtifactDirCandidates(task, config));
    const browserArtifacts = await readBrowserArtifacts(browserTaskDir);
    const dockerTask = usesDockerPlaywright(config, task);
    const preview = dockerTask && playwrightPreviewEnabled
      ? await dockerPlaywrightPreviewUrl(config, task)
      : await nativePlaywrightPreviewUrl(task, nativeFrames?.(task));
    const subagentThreads = await readSubagentThreads(task, logs, (fields, message) => request.log.debug(fields, message));
    const storedSession = await store.getSession(taskId);
    const user = oauthUserFromRequest(request);
    const docker = isDockerSessionSource(task);
    const ownedTerminal = native || docker && (user !== undefined || storedSession?.gitlabUserId !== undefined);
    const authorized = ownedTerminal && user && hasWriteScope(user) && await hasProjectAccess(request, task.project.id, DEVELOPER_ACCESS);
    const session = !ownedTerminal || (authorized && storedSession?.gitlabUserId === user?.id) ? storedSession : undefined;
    const controls = authorized && (storedSession?.status === "OPEN" ? Boolean(session)
      : (docker || sessions.acceptsSubstrateSession?.(task)) && await matchesTaskSessionLifecycle(store, task, docker));
    const visible = taskForOperatorApi(task, taskApiOptions());
    const readOnlyPlan = isAgyIssuePlan(task) ? await store.getIssuePlanArtifactForTask(taskId) : undefined;
    const projectSlot = await cancelledProjectSlot(store, task);
    const waiting = visible.waitingReason === "project_capacity" || visible.waitingReason === "substrate_worker_ready";
    // The cancellation route checks again on submission. Reuse the Developer
    // check for an owned terminal and never let a statistics outage block detail.
    const queueWait = waiting ? {
      canCancel: moduleCancelPermission?.(task, request) ?? (ownedTerminal && user ? Boolean(authorized)
        : (!user || hasWriteScope(user)) && await hasProjectAccess(request, task.project.id, DEVELOPER_ACCESS)),
      estimate: await estimateQueueWait(store, visible).catch(() => undefined),
    } : undefined;
    return {
      ...(queueWait && { queueWait }),
      ...(projectSlot && { projectSlot }),
      ...(readOnlyPlan && { readOnlyPlan: {
        id: readOnlyPlan.id,
        archiveUrl: buildPlanArchiveUrl(config.publicBaseUrl, readOnlyPlan.id),
        archived: readOnlyPlan.approvalStatus === "SUPERSEDED",
        canArchive: readOnlyPlan.approvalStatus === "PENDING" && (!user || hasWriteScope(user)) &&
          await hasProjectAccess(request, task.project.id, DEVELOPER_ACCESS),
      } }),
      task: {
        ...visible,
        execution,
        ...(browserTaskDir && task.status !== "RUNNING" && task.status !== "PENDING" &&
          await hasBrowserVideo(browserTaskDir, browserArtifacts).catch(() => false) && { hasPlayableRecording: true }),
      },
      ...((native || isDockerVisualTask(task)) && task.status !== "PENDING" && visualReviewSnapshot(task, native)),
      logs: visibleLogs,
      tokenUsage,
      usageTaskRef: usageTaskRef(task),
      // Codex reports usage as a running SESSION total, so a resumed task must
      // subtract where the previous one left off. The browser recomputes
      // per-turn usage and needs the same carry-over — the derived baseline
      // rather than the previous task's whole log.
      tokenUsageBaseline: agentTokenUsageBaseline(baselineLogs, logs, visibleLogs),
      subagentThreads,
      browserArtifacts: await browserArtifactsWithUrls(
        browserTaskDir,
        browserArtifacts,
        (relativePath) => browserArtifactUrl(taskId, relativePath),
      ),
      ...(browserRecordingPending && { browserRecordingPending: true }),
      browserPreviewUrl: preview,
      ...(preview ? { browserPreviewStatus: "ready" } : {}),
      requesterGitLabUserIds,
      personalStatus: personalTaskStatus(task, requesterGitLabUserIds, user?.id, config.publicBaseUrl),
      auditEvents: events
        .filter(event => event.action !== "model_dispatch")
        .filter(event => !ownedTerminal || !event.action.startsWith("session_") ||
          session && (!event.actor || event.actor.gitlabUserId === session.gitlabUserId))
        .map(event => auditForOperatorApi(ownedTerminal && event.action === "session_close" && event.result === "expired"
          ? { ...event, detail: undefined } : event)),
      session: session && sessionSummary(session),
      ...(ownedTerminal && { sessionTerminalOpen: Boolean(controls) }),
      // Frontmatter is parsed from the FULL content, not the preview: the
      // 240-character cut usually lands inside the block, before its closing
      // `---`, so parsing browser-side would fail on most skills. The body
      // preview stays truncated — the whole file is served on demand by
      // /api/tasks/:taskId/skills/:skillId.
      // Ordinals whose text is still retained. The composition on the task row
      // lists every block forever; the text expires far sooner, so the console
      // needs to know which blocks are actually openable rather than offering
      // a click that 404s.
      // Only blocks whose stored text still matches the task's recorded
      // composition. The two are written separately and either write can fail
      // on its own, so a rebuilt prompt can leave old text sitting under the
      // new composition's ordinals — text that was never sent, presented as an
      // audit record. Comparing hashes makes that mismatch invisible instead
      // of misleading.
      promptBlocksAvailable: await currentPromptBlockOrdinals(task, store, taskId),
      // project-profile-design §2.2.10: what the output filter kept off GitLab, so it can be
      // read and restored from the task detail too (a review without a review view).
      ...(await taskProfileFiltered(request, task)),
      skills: (await store.getSkills(taskId)).map(({ content, ...skill }) => {
        const parsed = parseSkillContent(content);
        return {
          ...skill,
          ...(parsed.frontmatter ? { frontmatter: parsed.frontmatter } : {}),
          bodyPreview: parsed.body.slice(0, 240),
          contentBytes: Buffer.byteLength(content, "utf8"),
        };
      }),
    };
  });

  /**
   * A skill's full `SKILL.md`.
   *
   * Served on demand rather than inlined into the task detail: a task carries
   * 15 skills and detail is polled every 5 seconds while a task runs, so
   * shipping every file on every poll would dwarf the rest of the response.
   * The content is already stored (SkillSnapshot.content); this only exposes
   * what the console needs to show it, behind the same project access check as
   * the task itself.
   */
  fastify.get("/api/tasks/:taskId/skills/:skillId", async (request, reply) => {
    const { taskId, skillId } = request.params as { taskId: string; skillId: string };
    const task = await taskForUser(request, reply, taskId, REPORTER_ACCESS);
    if (!task) return reply;
    // Looked up within the task's own skills, so a skill id from another task
    // cannot be read through a task the caller happens to have access to.
    const skill = (await store.getSkills(taskId)).find((entry) => entry.id === skillId);
    if (!skill) {
      return reply.code(404).send({ error: "Skill not found" });
    }
    const parsed = parseSkillContent(skill.content);
    return {
      id: skill.id,
      name: skill.name,
      source: skill.source,
      contentHash: skill.contentHash,
      ...(parsed.frontmatter ? { frontmatter: parsed.frontmatter } : {}),
      body: parsed.body,
      content: skill.content,
    };
  });

  /**
   * The verbatim text of one prompt block.
   *
   * Served per block and on demand: an assembled prompt runs to hundreds of
   * kilobytes, and the provenance panel only ever shows one block at a time.
   *
   * The text was redacted before it was stored (see Worker.persistPromptComposition),
   * so no scrubbing happens here — but it still carries the MR diff and the
   * GitLab context, so it sits behind the same project access check as the task
   * and is dropped by its own short retention sweep.
   */
  fastify.get("/api/tasks/:taskId/prompt-blocks/:ordinal", async (request, reply) => {
    const { taskId, ordinal } = request.params as { taskId: string; ordinal: string };
    const task = await taskForUser(request, reply, taskId, REPORTER_ACCESS);
    if (!task) return reply;
    const parsedOrdinal = Number(ordinal);
    const block = Number.isInteger(parsedOrdinal)
      ? await store.getPromptBlock(taskId, parsedOrdinal)
      : undefined;
    // Same check as the listing: text whose hash is not in the task's current
    // composition did not come from the prompt that ran.
    const currentHashes = new Set(task.promptComposition?.blocks.map((entry) => entry.hash) ?? []);
    if (!block || !currentHashes.has(block.contentHash)) {
      // Also the expired case: prompt text ages out well before the task does,
      // so a task page older than the TTL has blocks listed with no text.
      return reply.code(404).send({ error: "Prompt block not found or expired" });
    }
    return {
      ordinal: block.ordinal,
      blockId: block.blockId,
      contentHash: block.contentHash,
      content: block.content,
      createdAt: block.createdAt,
    };
  });

  /**
   * The task's whole prompt, rebuilt from its stored block texts and cut into
   * layered segments (slot-prompt-preview-plan Q9) — the same view the
   * binding preview shows. The prompt itself is not stored, only its blocks;
   * same access check and same retention as a single block.
   */
  fastify.get("/api/tasks/:taskId/prompt-segments", async (request, reply) => {
    const { taskId } = request.params as { taskId: string };
    const task = await taskForUser(request, reply, taskId, REPORTER_ACCESS);
    if (!task) return reply;
    const currentHashes = new Set(task.promptComposition?.blocks.map((entry) => entry.hash) ?? []);
    const blocks = (await store.getPromptBlocks(taskId)).filter((block) => currentHashes.has(block.contentHash));
    if (blocks.length === 0) {
      return reply.code(404).send({ error: "Prompt text not found or expired" });
    }
    const { segments } = rebuildPromptFromBlocks(blocks);
    return {
      segments,
      // Some block texts expired or failed to store: what is shown is partial.
      complete: blocks.length === (task.promptComposition?.blocks.length ?? 0),
      // Tasks from before every block was tracked (stage A) lack the task lines and result contracts.
      fullyTracked: blocks.some((block) => block.blockId === "task-statement"),
    };
  });

  fastify.get("/api/tasks/:taskId/browser-artifacts/file", async (request, reply) => {
    const { taskId } = request.params as { taskId: string };
    const relativePath = typeof (request.query as { path?: unknown }).path === "string"
      ? (request.query as { path: string }).path
      : "";
    const task = await taskForUser(request, reply, taskId, REPORTER_ACCESS);
    if (!task) return reply;
    try {
      const browserTaskDir = await resolveBrowserTaskArtifactDir(browserTaskArtifactDirCandidates(task, config));
      const artifacts = await readBrowserArtifacts(browserTaskDir);
      const opened = await openBrowserArtifactFile(browserTaskDir, relativePath, artifacts);
      if (!opened) {
        return reply.code(404).send({ error: "Browser artifact not found" });
      }
      let streamOwnsFile = false;
      try {
        const range = parseByteRange(request.headers.range, opened.stat.size);
        if (range === "unsatisfiable") {
          return reply
            .code(416)
            .header("Content-Range", `bytes */${opened.stat.size}`)
            .send();
        }
        reply.type(browserArtifactContentType(opened.filePath)).header("Accept-Ranges", "bytes");
        const stream = opened.file.createReadStream({
          ...(range ? { start: range.start, end: range.end } : {}),
          autoClose: true,
        });
        streamOwnsFile = true;
        if (range) {
          return reply
            .code(206)
            .header("Content-Length", range.end - range.start + 1)
            .header("Content-Range", `bytes ${range.start}-${range.end}/${opened.stat.size}`)
            .send(stream);
        }
        return reply
          .header("Content-Length", opened.stat.size)
          .send(stream);
      } finally {
        if (!streamOwnsFile) {
          await opened.file.close().catch(() => undefined);
        }
      }
    } catch {
      return reply.code(404).send({ error: "Browser artifact not found" });
    }
  });

  fastify.get("/api/tasks/:taskId/logs", async (request, reply) => {
    const taskId = (request.params as { taskId: string }).taskId;
    if (!(await taskForUser(request, reply, taskId, REPORTER_ACCESS))) return reply;
    return { logs: logsForOperatorApi(await store.getLogs(taskId, { operatorDetail: Boolean(oauthUserFromRequest(request)) }), operatorLogRedactor) };
  });
}

/**
 * Ordinals whose stored text belongs to the task's current prompt.
 *
 * The composition (on the task row) and the block text (its own table) are
 * written separately, and each swallows its own failure so a transient
 * database error cannot fail a task before the agent runs. That leaves a
 * window where one succeeded and the other did not. Matching on hash closes it
 * at the read side, which covers every combination rather than just the one
 * ordering a transaction would fix.
 */
async function currentPromptBlockOrdinals(
  task: Task,
  store: Pick<TaskSnapshotStore, "listPromptBlockOrdinals">,
  taskId: string,
): Promise<number[]> {
  const hashes = new Set(task.promptComposition?.blocks.map((block) => block.hash) ?? []);
  if (hashes.size === 0) {
    return [];
  }
  const stored = await store.listPromptBlockOrdinals(taskId);
  return stored.filter((block) => hashes.has(block.contentHash)).map((block) => block.ordinal);
}

// Expose only the frozen decision and category. The triggering text and rules
// stay out of this projection, even if a task includes extra payload fields.
export function visualReviewSnapshot(task: Pick<Task, "trigger" | "payload">, native = true) {
  const directIssue = task.trigger === "ISSUE_PLANNED_IMPLEMENTATION";
  if (!directIssue && !["SLASH_REVIEW", "MR_ASSIGNED_REVIEW", "MR_UPDATED_REVIEW"].includes(task.trigger)) return {};
  const payload = task.payload as Record<string, unknown> | undefined;
  // Keep the existing console API while storing each backend's decision independently.
  const docker = payload?.dockerVisualReview as { status?: unknown; trigger?: unknown } | undefined;
  const status = native ? payload?.substrateVisualVerification : docker?.status;
  const trigger = native ? payload?.substrateVisualVerificationTrigger : docker?.trigger;
  if (status !== "off" && status !== "settings-error" && status !== "unmatched" &&
    status !== "enabled" && status !== "unavailable") return {};
  const known = directIssue ? trigger === "issueLabels" : trigger === "promptKeywords" || trigger === "mrKeywords" || trigger === "mrLabels" ||
    trigger === "issueLabels" || trigger === "all";
  return { substrateVisualVerification: status,
    ...(known && (status === "enabled" || status === "unavailable") && { substrateVisualVerificationTrigger: trigger }) };
}
