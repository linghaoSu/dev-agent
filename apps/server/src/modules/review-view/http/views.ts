import { randomUUID } from "node:crypto";

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { GitLabMergeRequestDetails } from "@ci-agent/gitlab";
import {
  comparisonCommentRuns,
  reviewFileDefinition,
  reviewViewCapabilities,
  summarizeDiffTrivia,
  type MergeRequestReviewViewRef,
  type ReviewViewCompareResponse,
  type ReviewViewVersion,
  type ReviewViewFileResponse,
  type ReviewViewDiffResponse,
  type DiffSnapshot,
  type ReviewViewDiffLineMap,
  type ReviewViewMeta,
  type ReviewViewFoldOverrides,
  type ReviewViewResponse,
  type ReviewViewRouteTable,
  type ReviewViewViewerState,
  type ReviewViewViewerUpdate,
  type ReviewViewProfileFiltered,
  type ReviewViewGenerationInfo,
  type ReviewViewStartBlock,
  type ReviewViewStartResponse,
  type Task,
} from "@ci-agent/shared";
import { outputFilterResultOf } from "../../../review-task-payload.ts";

import { actorIdentityFromOAuth } from "../../../actor-identity.ts";
import { DEFAULT_RETENTION_CONFIG, effectiveReviewViewTtlDays, reviewViewConfig, reviewViewHoverConfig, type AppConfig } from "../../../config.ts";
import type { CodeIndexStore } from "../../../services/code-index/code-index.ts";
import { routeTableOf } from "../code-index-routes.ts";
import { comparableView, rangeDiff, reviewViewVersions, structuralDiff } from "../compare.ts";
import {
  compareExplanationEstimate,
  compareExplanationRefusal,
  comparisonMetaOf,
  explanationOf,
  previousComparisonOf,
  requestCompareExplanation,
  settleStaleComparison,
  type CompareTaskStore,
} from "../compare-task.ts";
import { diffForResponse } from "../diff.ts";
import { changedLinesOf, isComparableSha, isSha, reviewViewDiffKey } from "../commits.ts";
import { comparisonHoverFile } from "../comparison-hover.ts";
import { ensureReviewViewDiffTask, type EnsureReviewViewDiffTaskInput } from "../diff-task.ts";
import { carryViewerState, REVIEW_VIEW_LINEAGE_MAX_HOPS, type LineageLink } from "../lineage.ts";
import { currentViewCheck, type CurrentViewStore } from "../hover.ts";
import { reviewViewHoverDiffRef, type ReviewViewHoverDiffStore } from "../hover-diff-store.ts";
import { activeReviewViewHoverTask, ensureReviewViewHoverTask, readHoverSummary, reviewViewHoverTaskPayloadOf } from "../hover-task.ts";
import { withReviewGroups } from "../normalize.ts";
import { withReadabilityDefaults } from "../readability.ts";
import {
  createReviewViewTask,
  checkDeferredStart,
  resetReviewViewForRegenerate,
  reviewViewTaskInput,
  settleStaleGeneratingView,
  startDeferredReviewView,
  type ReviewViewTaskStore,
} from "../task.ts";
import { defaultReviewViewEstimate, estimateReviewViewDuration } from "../estimate.ts";
import { reviewViewTaskRefusal, type ReviewViewTasks } from "../task-port.ts";
import { reviewViewNotResumed } from "../resume-reason.ts";
import type { TaskEnqueuePort } from "../../../ports/task-enqueue.ts";
import type { AuditStore, MergeRequestLifecycle, MergeRequestLifecycleStore, ReviewViewRecord, ReviewViewStore, TaskQueueStore } from "../../../store.ts";
import { hasWriteScope, oauthUserFromRequest, type AuthenticatedGitLabUser } from "../../../http/gitlab-user-auth.ts";

/**
 * What these routes read and write through the store: their own calls, plus
 * what the functions they hand the store to need — named where those files
 * export a type, otherwise taken from the function signature so those files
 * need not change (consolidation plan 1.4, B1c).
 */
type ViewRoutesStore = Pick<TaskQueueStore, "getTask">
  & Pick<ReviewViewStore, "closeReviewViews" | "deleteReviewViewDiff" | "findReviewViewComparison" | "getLatestReviewView" | "getReviewView" | "getReviewViewDiff" | "getReviewViewHoverFile" | "getReviewViewHoverSummary" | "getReviewViewViewerState" | "latestReviewViewViewerState" | "listReviewViews" | "markReviewViewOpened" | "saveReviewViewViewerState" | "updateReviewView">
  & Pick<MergeRequestLifecycleStore, "getMergeRequestLifecycle">
  & Pick<AuditStore, "createAuditEvent">
  & ReviewViewTaskStore
  & CompareTaskStore
  & CurrentViewStore
  & EnsureReviewViewDiffTaskInput["store"]
  & Parameters<typeof estimateReviewViewDuration>[0]
  & Parameters<typeof ensureReviewViewHoverTask>[0]["store"];

/**
 * MR review view read API, per-file diff lines and regenerate
 * (docs/design/review-view-design.md §6.1, §13.4). Access mirrors
 * `/api/tasks/:taskId`: open when GitLab user auth is off, otherwise Reporter+
 * on the project to read and Developer+ to regenerate. A view the caller
 * cannot read is a 404, like a task.
 */

/**
 * Whether `POST /api/review-views/:id/actions` (§6.3) exists. Set to true in
 * the P3 change that adds that route, and nowhere else: it is deliberately not
 * a setting, so nobody can advertise approve / adopt to the console while the
 * endpoint would answer 404.
 */
export const REVIEW_VIEW_ACTIONS_AVAILABLE = false;

const REPORTER_ACCESS = 20;
const DEVELOPER_ACCESS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface ReviewViewRoutesDeps {
  privateQuestionsAvailable?(request: FastifyRequest, viewId: string): Promise<boolean | "history" | "read">;
  store: ViewRoutesStore;
  config: AppConfig;
  codeIndexStore?: Pick<CodeIndexStore, "load">;
  hoverDiffs?: Pick<ReviewViewHoverDiffStore, "remove">;
  hasProjectAccess: (request: FastifyRequest, projectId: number, minimumAccessLevel: number) => Promise<boolean>;
  enqueueTask: (taskId: string) => Promise<void>;
  /** 建任务与建任务日志经任务入队端口（M7b）；重新生成在清空内容之前先经它只判定运行环境（阶段二 2.0 E2b-2）。 */
  tasks: ReviewViewTasks & Pick<TaskEnqueuePort, "runnerRefusal">;
  /** Tells a merged MR from a closed one on the read-only banner; optional. */
  getMergeRequest?: (projectId: number, mergeRequestIid: number) => Promise<GitLabMergeRequestDetails>;
}

const MAINTAINER_ACCESS = 40;

/** The review's filtered findings for the 「已按项目画像过滤」 section; nothing when there are none. */
async function profileFilteredOf(
  deps: Pick<ReviewViewRoutesDeps, "hasProjectAccess">,
  request: FastifyRequest,
  projectId: number,
  reviewTask: Pick<Task, "id" | "payload"> | undefined,
): Promise<{ profileFiltered?: ReviewViewProfileFiltered }> {
  const findings = reviewTask ? outputFilterResultOf(reviewTask.payload)?.filteredFindings ?? [] : [];
  if (!reviewTask || findings.length === 0) return {};
  return {
    profileFiltered: {
      taskId: reviewTask.id,
      projectId,
      findings,
      canRestore: await deps.hasProjectAccess(request, projectId, MAINTAINER_ACCESS),
    },
  };
}

/**
 * §20.5 / §20.8: the POSTs a reader makes by reading — recording the first
 * open, starting a view that waits for it. They write nothing to GitLab, so a
 * read-only (`read_api`) session may make them; the same-origin check and
 * the Reporter gate still apply.
 */
export function isReviewViewReaderPost(method: string, path: string): boolean {
  return method === "POST" && /^\/api\/review-views\/[^/]+\/(?:opened|start)$/.test(path);
}

/** 阶段二 2.0 E2b-2：任务会路由到的运行环境不支持，与入队闸门的 deniedLaunchBody 同一个 reason。 */
const RUNNER_ENVIRONMENT_UNSUPPORTED = "runner_environment_unsupported";

const START_BLOCK_ERROR: Record<ReviewViewStartBlock, string> = {
  disabled: "review_view_disabled",
  review_task_unavailable: "review_task_unavailable",
  stale: "review_view_stale",
  login_required: "login_required",
  bot: "bot_cannot_start",
};

export function registerReviewViewRoutes(fastify: FastifyInstance, deps: ReviewViewRoutesDeps): void {
  const { store, config, tasks } = deps;
  const referencesEnabled = (reviewViewHoverConfig(config)?.referencesBudgetMs ?? 0) > 0;

  /**
   * §20.6: who started the latest generation and how long it may take, and for
   * a DEFERRED view whether this reader's open may start it.
   */
  const generationInfoOf = async (
    view: ReviewViewRecord,
    viewTask: Task | undefined,
    user: AuthenticatedGitLabUser | undefined,
  ): Promise<{ generationInfo?: ReviewViewGenerationInfo }> => {
    if (view.status === "DEFERRED") {
      const check = await checkDeferredStart({ store, config }, view, user);
      return {
        generationInfo: {
          deferred: check.ok ? { canStart: true } : { canStart: false, blocked: check.block, reason: check.reason },
        },
      };
    }
    const notResumed = reviewViewNotResumed(viewTask);
    if (view.status !== "GENERATING" && !view.generationTrigger && !notResumed) return {};
    const actor = viewTask?.triggerActor;
    const info: ReviewViewGenerationInfo = {
      ...(view.generationTrigger ? { trigger: view.generationTrigger } : {}),
      ...(actor?.username ? { triggeredBy: { username: actor.username, ...(actor.name ? { name: actor.name } : {}) } } : {}),
    };
    if (notResumed) info.notResumed = notResumed;
    if (view.status === "GENERATING") {
      if (viewTask?.startedAt) info.startedAt = viewTask.startedAt;
      if (viewTask?.status === "PENDING") info.queued = true;
      info.estimate = await estimateReviewViewDuration(store, view.stats?.changedLines ?? 0).catch(() =>
        defaultReviewViewEstimate(view.stats?.changedLines ?? 0));
    }
    return { generationInfo: info };
  };

  const readableView = async (
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<ReviewViewRecord | undefined> => {
    const id = (request.params as { id: string }).id;
    const view = await store.getReviewView(id);
    // §18.3.1: a tombstone reads as deleted.
    if (!view || view.status === "EXPIRED" || !(await deps.hasProjectAccess(request, view.projectId, REPORTER_ACCESS))) {
      reply.code(404).send({ error: "review_view_not_found" });
      return undefined;
    }
    return view;
  };

  fastify.get("/api/review-views/:id", async (request, reply) => {
    const found = await readableView(request, reply);
    if (!found) return reply;
    const view = await settleStaleGeneratingView(store, found);
    const lifecycle = await store.getMergeRequestLifecycle(view.projectId, view.mergeRequestIid);
    const lifecycleOpen = lifecycle?.status === "OPEN" && lifecycle.generation === view.generation;
    const viewTask = view.viewTaskId ? await store.getTask(view.viewTaskId) : undefined;
    const reviewTask = await store.getTask(view.reviewTaskId);
    const sourceTask = viewTask ?? reviewTask;
    const user = oauthUserFromRequest(request);
    const latest = await store.getLatestReviewView(view.projectId, view.mergeRequestIid, view.generation);
    // Views stored before §13.2 get their single "g1" group here, and views
    // stored before §15 a reading order, roles and their coverage.
    const content = view.view ? withReadabilityDefaults(withReviewGroups(view.view), view.diff ?? undefined) : undefined;
    const diff = view.diff ? diffForResponse(view.diff, reviewViewConfig(config).inlineDiffLines) : undefined;

    const meta: ReviewViewMeta = {
      id: view.id,
      projectId: view.projectId,
      mergeRequestIid: view.mergeRequestIid,
      generation: view.generation,
      headSha: view.headSha,
      status: view.status,
      statusReason: view.statusReason ?? null,
      agent: sourceTask?.agent ?? config.defaultAgent,
      reviewTaskId: view.reviewTaskId,
      viewTaskId: view.viewTaskId ?? null,
      createdAt: view.createdAt,
      readyAt: view.readyAt ?? null,
      closedAt: view.closedAt ?? null,
      stats: view.stats ?? null,
      progress: view.progress ?? null,
    };
    const mergeRequestRef = sourceTask?.mergeRequest;
    const previousComparison = await previousComparisonOf(store, view);
    // §18.8.3: only the summary rides on the view; file slices come with GET …/files/:fileId.
    // Only a current view gets it (§18.8.3: no historical one, nor one with a newer READY view),
    // whatever a row not yet cleaned up still holds.
    const current = view.diff && !(await currentViewCheck(store, view));
    const hover = current ? await readHoverSummary(store, view, config.reviewViewHover) : undefined;
    const isDeveloper = await deps.hasProjectAccess(request, view.projectId, DEVELOPER_ACCESS);
    const rebuildTypes = isDeveloper && (!user || hasWriteScope(user)) && referencesEnabled && current &&
      view.status === "READY" && lifecycleOpen && lifecycle.headSha === view.headSha &&
      view.diff?.headSha === view.headSha && view.diff.files.some(file => reviewFileDefinition(file));
    const privateQuestions = (view.status === "READY" || view.status === "SUPERSEDED") && lifecycleOpen && user &&
      await deps.privateQuestionsAvailable?.(request, view.id);
    const body: ReviewViewResponse = {
      view: meta,
      currentUser: user
        ? { username: user.username, name: user.name ?? user.username, ...(user.avatarUrl ? { avatarUrl: user.avatarUrl } : {}) }
        : null,
      capabilities: { ...reviewViewCapabilities(view.status, {
        lifecycleOpen,
        isDeveloper,
        hasWriteOAuth: Boolean(user && hasWriteScope(user)),
        isLoggedIn: Boolean(user),
        hasSuggestionItems: Boolean(content?.units.some((unit) => unit.suggestion.items.length > 0)),
        actionsAvailable: REVIEW_VIEW_ACTIONS_AVAILABLE,
        hasDiff: Boolean(view.diff),
      }), ...(rebuildTypes && { rebuildTypes: true }), ...(privateQuestions === "history" ? { privateQuestionHistory: true }
        : privateQuestions === "read" ? { reviewQuestionsReadOnly: true } : privateQuestions ? { privateQuestions: true } : {}) },
      ...(diff ? { diff: diff.diff, ...(diff.linesOmitted ? { diffLinesOmitted: true } : {}) } : {}),
      // §13.9: from the full snapshot, lines included, whatever the response omits.
      ...(view.diff ? { triviaSummary: summarizeDiffTrivia(view.diff.files, reviewViewConfig(config).triviaMaxChangedLines, reviewViewConfig(config).triviaExtensions) } : {}),
      ...(content ? { content } : {}),
      ...(view.validation ? { validation: view.validation } : {}),
      ...(user ? await viewerOrCarried(store, view, user.id) : {}),
      mergeRequest: {
        title: mergeRequestRef?.title ?? "",
        webUrl: mergeRequestRef?.webUrl ?? "",
        sourceBranch: mergeRequestRef?.sourceBranch ?? "",
        targetBranch: mergeRequestRef?.targetBranch ?? "",
        state: await mergeRequestState(deps, view, lifecycleOpen),
      },
      ...(latest && latest.id !== view.id
        // §19.2: a newer view with its diff already has a file view to open.
        ? { newer: { id: latest.id, status: latest.status, ...(latest.status === "GENERATING" && latest.diff ? { files: true } : {}) } }
        : {}),
      readOnly: view.status === "CLOSED",
      ...(view.closedAt ? { expiresAt: expiresAtOf(config, view.closedAt) } : {}),
      ...(view.findingDiscussions ? { findingDiscussions: view.findingDiscussions } : {}),
      // project-profile-design §2.2.10 方案 A: readable already means Reporter+ (`readableView`).
      ...(await profileFilteredOf(deps, request, view.projectId, reviewTask)),
      ...(previousComparison ? { previousComparison } : {}),
      ...(hover ? { hover } : {}),
      ...(await generationInfoOf(view, viewTask, user)),
    };
    return reply.send(body);
  });

  /**
   * §20.5: the first open of a DEFERRED view starts it. Reading the page never
   * does: the page posts here once it has the view. Same access as reading
   * (Reporter+; open without OAuth); the bot's own requests never start one.
   */
  fastify.post("/api/review-views/:id/start", async (request, reply) => {
    const found = await readableView(request, reply);
    if (!found) return reply;
    const user = oauthUserFromRequest(request);
    const actor = user ? actorIdentityFromOAuth(user, config.gitlabUrl) : undefined;
    const result = await startDeferredReviewView({ store, config, tasks }, found.id, {
      ...(user ? { userId: user.id, username: user.username } : {}),
      ...(actor ? { actor } : {}),
    });
    if (result.kind === "blocked") {
      const code = result.block === "bot" ? 403 : 409;
      return reply.code(code).send({ error: START_BLOCK_ERROR[result.block], message: result.reason });
    }
    if (result.kind === "not_deferred") {
      const body: ReviewViewStartResponse = { status: result.view.status, started: false };
      return reply.send(body);
    }
    if (result.kind === "refused") {
      // Phase 2 2.0 E2b-2: the runner environment this view's task would route to does not support it; the row is FAILED with the reason.
      return reply.code(409).send({ error: RUNNER_ENVIRONMENT_UNSUPPORTED, message: result.reason });
    }
    try {
      await deps.enqueueTask(result.task.id);
    } catch (error) {
      // The PENDING task is bound; the recovery sweep enqueues it (§20.5).
      request.log.warn({ err: error, taskId: result.task.id }, "review view start enqueue failed");
    }
    await store.createAuditEvent({
      ...(actor ? { actor } : {}),
      action: "rerun",
      source: "console",
      result: `review_view_start view=${found.id}`,
      taskId: result.task.id,
      projectId: found.projectId,
      mergeRequestIid: found.mergeRequestIid,
      detail: "审查视图首次打开时开始生成",
    }).catch(() => undefined);
    const body: ReviewViewStartResponse = { status: result.view.status, started: true };
    return reply.code(202).send(body);
  });

  // §18.5 ④: the route and permission coverage table of the view's head, from its code index.
  fastify.get("/api/review-views/:id/routes", async (request, reply) => {
    const view = await readableView(request, reply);
    if (!view) return reply;
    const codeIndexStore = deps.codeIndexStore;
    const index = await codeIndexStore?.load(view.projectId, view.headSha);
    if (!index || !view.diff) {
      const unavailable: ReviewViewRouteTable = {
        status: "unavailable",
        reason: !codeIndexStore
          ? "这个部署关闭了代码索引"
          : "这个版本没有代码索引：不是 TS / Vue 项目，或者索引还在生成、生成失败",
        headSha: view.headSha,
        vue: [],
        permissionKeys: [],
        http: [],
      };
      return reply.send(unavailable);
    }
    return reply.send(routeTableOf(index, view.diff, view.view ?? undefined));
  });

  // §13.4: one file with every hunk's lines, for views whose GET left them out.
  // Same access as the view itself; works for every view that has a snapshot.
  fastify.get("/api/review-views/:id/files/:fileId", async (request, reply) => {
    const found = await readableView(request, reply);
    if (!found) return reply;
    const fileId = (request.params as { fileId: string }).fileId;
    const file = found.diff?.files.find((candidate) => candidate.fileId === fileId);
    if (!file) {
      return reply.code(404).send({ error: "review_view_file_not_found" });
    }
    const current = !(await currentViewCheck(store, found));
    const hover = current ? await store.getReviewViewHoverFile(found.id, file.fileId) : undefined;
    // §18.8.5 incremental: a slice written while the index is pending is final only once its part is done.
    // `hoverPending` with no slice yet, too: the file is still to come (the web keeps asking while a card is open).
    const summary = current ? await store.getReviewViewHoverSummary(found.id) : undefined;
    const hoverPending = summary?.status === "pending" && !summary.finalFileIds?.includes(file.fileId);
    // §18.8.17 its diff lines are final; only the unchanged lines may still grow.
    const unchangedOnly = hoverPending && Boolean(hover) && summary?.diffFinalFileIds?.includes(file.fileId);
    const body: ReviewViewFileResponse = {
      fileId: file.fileId,
      hunks: file.hunks,
      ...(hover ? { hover } : {}),
      ...(hoverPending ? { hoverPending: true } : {}),
      ...(unchangedOnly ? { hoverPendingUnchanged: true } : {}),
    };
    return reply.send(body);
  });

  // §19.3.3: a comparison diff of this view (a single commit, or any two versions). READY from the row; otherwise
  // a light task computes it (202 PENDING, the page asks again). `retry=1` starts a FAILED or stuck one over.
  fastify.get("/api/review-views/:id/diffs", async (request, reply) => {
    const found = await readableView(request, reply);
    if (!found) return reply;
    const query = request.query as { from?: string; to?: string; retry?: string };
    if (!found.diff) return reply.code(409).send({ error: "review_view_no_diff" });
    if (!isSha(query.from) || !isSha(query.to) || query.from === query.to || !isComparableSha(found.diff, query.from) || !isComparableSha(found.diff, query.to)) {
      return reply.code(400).send({ error: "review_view_diff_range" });
    }
    const key = reviewViewDiffKey(query.from, query.to);
    let stored = await store.getReviewViewDiff(found.id, key);
    const stuck = stored?.status === "PENDING" && Date.now() - new Date(stored.updatedAt).getTime() > REVIEW_VIEW_DIFF_PENDING_TTL_MS;
    if (stored && (stuck || (query.retry === "1" && stored.status === "FAILED"))) {
      await store.deleteReviewViewDiff(found.id, key);
      stored = undefined;
    }
    if (stored?.status === "READY" && stored.diff && stored.map) {
      const response = diffForResponse(stored.diff, reviewViewConfig(config).inlineDiffLines);
      const body: ReviewViewDiffResponse = {
        status: "READY",
        fromSha: stored.fromSha,
        toSha: stored.toSha,
        diff: response.diff,
        map: stored.map,
        commentRuns: comparisonCommentRuns(found.diff, stored.diff, stored.map),
        changedLines: mappedChangedLines(found.diff, stored.map),
        ...(response.linesOmitted ? { diffLinesOmitted: true } : {}),
      };
      return reply.send(body);
    }
    if (stored?.status === "FAILED") {
      return reply.send({ status: "FAILED", error: stored.error ?? "计算对比失败" } satisfies ReviewViewDiffResponse);
    }
    if (!stored) {
      const ensured = await ensureReviewViewDiffTask({ store, tasks, view: found, fromSha: query.from, toSha: query.to, key });
      if (!ensured) return reply.code(404).send({ error: "review_view_not_found" });
      if (ensured.task) await deps.enqueueTask(ensured.task.id);
      if (ensured.status === "FAILED") {
        const failed = await store.getReviewViewDiff(found.id, key);
        return reply.send({ status: "FAILED", error: failed?.error ?? "计算对比失败" } satisfies ReviewViewDiffResponse);
      }
    }
    return reply.code(202).send({ status: "PENDING" } satisfies ReviewViewDiffResponse);
  });

  // §19.3.5: one file of a comparison diff, with the view's hover slice where the file's sides are the view's own.
  fastify.get("/api/review-views/:id/diffs/files/:fileId", async (request, reply) => {
    const found = await readableView(request, reply);
    if (!found) return reply;
    const query = request.query as { from?: string; to?: string };
    if (!isSha(query.from) || !isSha(query.to)) return reply.code(400).send({ error: "review_view_diff_range" });
    const stored = await store.getReviewViewDiff(found.id, reviewViewDiffKey(query.from, query.to));
    const fileId = (request.params as { fileId: string }).fileId;
    const file = stored?.diff?.files.find((candidate) => candidate.fileId === fileId);
    if (!stored || stored.status !== "READY" || !file) return reply.code(404).send({ error: "review_view_file_not_found" });
    const current = !(await currentViewCheck(store, found));
    const hover = current && found.diff && stored.diff
      ? await comparisonHoverFile(found.diff, stored.diff, file, id => store.getReviewViewHoverFile(found.id, id))
      : undefined;
    const body: ReviewViewFileResponse = { fileId: file.fileId, hunks: file.hunks, ...(hover ? { hover } : {}) };
    return reply.send(body);
  });

  // §6.1 / §15.1.7: the signed-in viewer's 已看 / 已决定 / fold state; each field sent replaces the stored one.
  // CLOSED views are read-only (409); SUPERSEDED ones still take viewer state.
  fastify.put("/api/review-views/:id/viewer", async (request, reply) => {
    const found = await readableView(request, reply);
    if (!found) return reply;
    const user = oauthUserFromRequest(request);
    if (!user) {
      return reply.code(401).send({ error: "login_required", message: "需要先用 GitLab 登录" });
    }
    if (found.status === "CLOSED") {
      return reply.code(409).send({ error: "review_view_closed" });
    }
    const update = parseViewerUpdate(request.body);
    if (!update) {
      return reply.code(400).send({ error: "invalid_viewer_state" });
    }
    const body: ReviewViewViewerState = await store.saveReviewViewViewerState(found.id, user.id, update);
    return reply.send(body);
  });

  /**
   * §20.8: the page reports its first open. Idempotent: only the first call
   * stamps the row. A request that got past `readableView` without a user
   * comes from a deployment without GitLab OAuth, where everyone may read and
   * the open is recorded without a user. The bot's own reads never count.
   */
  fastify.post("/api/review-views/:id/opened", async (request, reply) => {
    const found = await readableView(request, reply);
    if (!found) return reply;
    const user = oauthUserFromRequest(request);
    if (user && user.username === config.botUsername) {
      return reply.send({ recorded: false });
    }
    if (found.firstOpenedAt !== undefined) return reply.send({ recorded: false });
    const recorded = await store.markReviewViewOpened(found.id, { at: new Date().toISOString(), ...(user ? { userId: user.id } : {}) });
    return reply.send({ recorded });
  });

  fastify.get("/api/merge-requests/:projectId/:iid/review-view", async (request, reply) => {
    const params = request.params as { projectId: string; iid: string };
    const projectId = Number(params.projectId);
    const mergeRequestIid = Number(params.iid);
    if (!Number.isSafeInteger(projectId) || !Number.isSafeInteger(mergeRequestIid)) {
      return reply.code(400).send({ error: "invalid_merge_request" });
    }
    if (!(await deps.hasProjectAccess(request, projectId, REPORTER_ACCESS))) {
      return reply.code(404).send({ error: "review_view_not_found" });
    }
    const query = request.query as { generation?: string; headSha?: string };
    let generation: number | undefined;
    if (query.headSha !== undefined || query.generation !== undefined) {
      generation = Number(query.generation);
      if (typeof query.headSha !== "string" || !query.headSha || typeof query.generation !== "string" ||
          !query.generation || !Number.isSafeInteger(generation) || generation < 0) {
        return reply.code(400).send({ error: "invalid_review_revision" });
      }
    } else {
      generation = (await store.getMergeRequestLifecycle(projectId, mergeRequestIid))?.generation;
    }
    const latest = await store.getLatestReviewView(projectId, mergeRequestIid, generation, query.headSha);
    // A tombstone has no content to open (§18.3.1): the task summary hides the entry, as for no view.
    if (!latest || latest.status === "EXPIRED") {
      return reply.code(404).send({ error: "review_view_not_found" });
    }
    const view = await settleStaleGeneratingView(store, latest);
    const body: MergeRequestReviewViewRef = { id: view.id, status: view.status };
    return reply.send(body);
  });

  // §15.3.3: every version of one lifecycle generation, oldest first; the current generation by default.
  // §18.3.2: `?generation=all` lists every generation, tombstones included.
  fastify.get("/api/merge-requests/:projectId/:iid/review-views", async (request, reply) => {
    const params = request.params as { projectId: string; iid: string };
    const query = request.query as { generation?: string };
    const projectId = Number(params.projectId);
    const mergeRequestIid = Number(params.iid);
    const allGenerations = query.generation === "all";
    const requestedGeneration = query.generation === undefined || allGenerations ? undefined : Number(query.generation);
    if (
      !Number.isSafeInteger(projectId) ||
      !Number.isSafeInteger(mergeRequestIid) ||
      (requestedGeneration !== undefined && (!Number.isSafeInteger(requestedGeneration) || requestedGeneration < 1))
    ) {
      return reply.code(400).send({ error: "invalid_merge_request" });
    }
    if (!(await deps.hasProjectAccess(request, projectId, REPORTER_ACCESS))) {
      return reply.code(404).send({ error: "review_view_not_found" });
    }
    let generation: number | "all" | undefined = allGenerations ? "all" : requestedGeneration;
    if (generation === undefined) {
      const lifecycle = await store.getMergeRequestLifecycle(projectId, mergeRequestIid);
      generation = lifecycle?.generation ?? (await store.getLatestReviewView(projectId, mergeRequestIid))?.generation;
    }
    if (generation === undefined) {
      return reply.send([] satisfies ReviewViewVersion[]);
    }
    const views = await Promise.all(
      (await store.listReviewViews({ projectId, mergeRequestIid, generation })).map((view) => settleStaleGeneratingView(store, view)),
    );
    const body: ReviewViewVersion[] = reviewViewVersions(views);
    return reply.send(body);
  });

  // §15.3.4: the structural difference and the range-diff, computed now from the
  // two stored views (no tokens, not stored), with the explanation if there is one.
  fastify.get("/api/review-views/:id/compare", async (request, reply) => {
    const found = await readableView(request, reply);
    if (!found) return reply;
    const fromId = (request.query as { from?: string }).from;
    if (!fromId) {
      return reply.code(400).send({ error: "invalid_compare", message: "缺少 from 参数" });
    }
    const pair = await comparablePair(found, fromId);
    if ("error" in pair) {
      return reply.code(pair.status).send({ error: pair.error, message: pair.message });
    }
    const { from, to, versions } = pair;
    const fromView = comparableView(from)!;
    const toView = comparableView(to)!;
    const manual = await store.findReviewViewComparison(from.id, to.id, "manual");
    const comparison = manual ? await settleStaleComparison(store, manual) : undefined;
    const isDeveloper = await deps.hasProjectAccess(request, to.projectId, DEVELOPER_ACCESS);
    const sourceTask = await compareSourceTask(to);
    const refusal = await compareExplanationRefusal(deps, from, to, sourceTask?.mergeRequest ? sourceTask.project : undefined);
    const reason = !isDeveloper
      ? "需要 Developer 及以上项目权限"
      : refusal
        ? refusal.message
        : comparison?.status === "READY" || comparison?.status === "CLOSED"
          ? "已有这两个版本的说明"
          : comparison?.status === "GENERATING"
            ? "说明正在生成"
            : undefined;
    const explanation = explanationOf(comparison);
    const body: ReviewViewCompareResponse = {
      from: versions.get(from.id)!,
      to: versions.get(to.id)!,
      structural: structuralDiff(fromView, toView),
      rangeDiff: rangeDiff(fromView.diff, toView.diff),
      ...(explanation ? { explanation } : {}),
      ...(comparison ? { comparison: await comparisonMetaOf(store, comparison) } : {}),
      estimate: await compareExplanationEstimate(store, to.projectId),
      capabilities: reason ? { explain: false, reason } : { explain: true },
    };
    return reply.send(body);
  });

  // §15.3.4 「生成说明」: Developer+; an existing explanation (or one being made) is
  // returned with 200, a new task answers 202. A FAILED one may be asked for again.
  fastify.post("/api/review-views/:id/compare/explanations", async (request, reply) => {
    const found = await readableView(request, reply);
    if (!found) return reply;
    if (!(await deps.hasProjectAccess(request, found.projectId, DEVELOPER_ACCESS))) {
      return reply.code(403).send({ error: "forbidden", message: "需要 Developer 及以上项目权限" });
    }
    const body = request.body as { fromViewId?: unknown } | undefined;
    const fromId = typeof body?.fromViewId === "string" ? body.fromViewId : undefined;
    if (!fromId) {
      return reply.code(400).send({ error: "invalid_compare", message: "缺少 fromViewId" });
    }
    const pair = await comparablePair(found, fromId);
    if ("error" in pair) {
      return reply.code(pair.status).send({ error: pair.error, message: pair.message });
    }
    const { from, to } = pair;
    const sourceTask = await compareSourceTask(to);
    const refusal = await compareExplanationRefusal(deps, from, to, sourceTask?.mergeRequest ? sourceTask.project : undefined);
    if (refusal) {
      return reply.code(refusal.status).send({ error: refusal.error, message: refusal.message });
    }
    const user = oauthUserFromRequest(request);
    const actor = user ? actorIdentityFromOAuth(user, config.gitlabUrl) : undefined;
    const result = await requestCompareExplanation({
      store,
      tasks,
      from,
      to,
      sourceTask: sourceTask!,
      ...(actor ? { actor } : {}),
      ...(user ? { triggeredByUserId: user.id } : {}),
    });
    if (result.kind === "refused") {
      return reply.code(result.status).send({ error: result.error, message: result.message });
    }
    if (result.kind === "existing") {
      return reply.code(200).send({ comparison: await comparisonMetaOf(store, result.comparison) });
    }
    try {
      await deps.enqueueTask(result.task.id);
    } catch (error) {
      // The PENDING row is picked up by the recovery sweep; the comparison stays GENERATING meanwhile.
      request.log.warn({ err: error, taskId: result.task.id }, "review view compare enqueue failed");
    }
    await store.createAuditEvent({
      ...(actor ? { actor } : {}),
      action: "review_view_compare",
      source: "console",
      result: "queued",
      taskId: result.task.id,
      projectId: to.projectId,
      mergeRequestIid: to.mergeRequestIid,
      detail: `生成审查视图对比说明 ${from.id} → ${to.id}`,
    }).catch(() => undefined);
    return reply.code(202).send({ comparison: await comparisonMetaOf(store, result.comparison) });
  });

  /**
   * The two views of a comparison, `to` being the one in the URL: same MR,
   * different rows, both organized. They may be of different generations
   * (§18.3.2); a tombstone is never a baseline (410). Versions are numbered
   * within each generation.
   */
  const comparablePair = async (
    to: ReviewViewRecord,
    fromId: string,
  ): Promise<
    | { from: ReviewViewRecord; to: ReviewViewRecord; versions: Map<string, ReviewViewVersion> }
    | { status: 404 | 409 | 410; error: string; message: string }
  > => {
    const from = fromId === to.id ? undefined : await store.getReviewView(fromId);
    if (!from || from.projectId !== to.projectId || from.mergeRequestIid !== to.mergeRequestIid) {
      return { status: 404, error: "review_view_not_found", message: "找不到要对比的版本" };
    }
    if (from.status === "EXPIRED") {
      return { status: 410, error: "review_view_expired", message: "该版本已过期删除，不能用作对比基线" };
    }
    if (!comparableView(from) || !comparableView(to)) {
      return { status: 409, error: "review_view_not_comparable", message: "两个版本都需要已整理完成的视图" };
    }
    const versions = new Map(reviewViewVersions(await store.listReviewViews({
      projectId: to.projectId,
      mergeRequestIid: to.mergeRequestIid,
      generation: "all",
    })).map((version) => [version.id, version]));
    return { from, to, versions };
  };

  /** The task an explanation copies its project, MR and agent from: the newer view's task, else its review. */
  const compareSourceTask = async (view: ReviewViewRecord) =>
    (view.viewTaskId ? await store.getTask(view.viewTaskId) : undefined) ?? await store.getTask(view.reviewTaskId);

  fastify.post("/api/review-views/:id/rebuild-types", async (request, reply) => {
    const view = await readableView(request, reply);
    if (!view) return reply;
    if (!(await deps.hasProjectAccess(request, view.projectId, DEVELOPER_ACCESS))) {
      return reply.code(403).send({ error: "forbidden", message: "重建类型信息需要 Developer 及以上项目权限" });
    }
    const body = request.body as { headSha?: unknown; viewTaskId?: unknown } | undefined;
    if (view.status !== "READY" || !view.diff || body?.headSha !== view.headSha ||
      (body.viewTaskId ?? null) !== (view.viewTaskId ?? null) || await currentViewCheck(store, view, true)) {
      return reply.code(409).send({ error: "not_current", message: "审查版本已变化，请刷新后重试" });
    }
    if (!referencesEnabled) return reply.code(409).send({ error: "disabled", message: "未启用类型信息或引用生成" });
    const producer = view.viewTaskId ? await store.getTask(view.viewTaskId) : undefined;
    const sourceTask = producer ?? await store.getTask(view.reviewTaskId);
    if (!sourceTask || !reviewViewHoverDiffRef(view, sourceTask, producer?.id)) {
      return reply.code(409).send({ error: "missing_source", message: "找不到当前版本的原始任务" });
    }
    const user = oauthUserFromRequest(request);
    const actor = user ? actorIdentityFromOAuth(user, config.gitlabUrl) : undefined;
    const result = await ensureReviewViewHoverTask({
      store, tasks, view, diff: view.diff, sourceTask: actor ? { ...sourceTask, triggerActor: actor } : sourceTask,
      nonce: `rebuild:${view.viewTaskId ?? view.reviewTaskId}`, handoff: "published",
    });
    if (!result) return reply.code(409).send({ error: "not_available", message: "当前版本没有可重建的类型信息" });
    if (result.created) {
      const taskId = result.task.id;
      await deps.enqueueTask(taskId).catch(error => request.log.warn({ err: error, taskId }, "hover rebuild awaiting queue recovery"));
      await store.createAuditEvent({
        ...(actor ? { actor } : {}), action: "rerun", source: "console", result: "queued", taskId,
        projectId: view.projectId, mergeRequestIid: view.mergeRequestIid, detail: `重建审查视图类型信息 ${view.id}`,
      }).catch(() => undefined);
    }
    return reply.code(202).send({ status: "pending" });
  });

  fastify.post("/api/review-views/:id/regenerate", async (request, reply) => {
    const found = await readableView(request, reply);
    if (!found) return reply;
    if (!(await deps.hasProjectAccess(request, found.projectId, DEVELOPER_ACCESS))) {
      return reply.code(403).send({ error: "forbidden", message: "需要 Developer 及以上项目权限" });
    }
    if (found.status === "CLOSED") {
      return reply.code(409).send({ error: "review_view_closed" });
    }
    const lifecycle = await store.getMergeRequestLifecycle(found.projectId, found.mergeRequestIid);
    if (lifecycle?.status !== "OPEN" || lifecycle.generation !== found.generation) {
      // The lifecycle ended (or moved on to a new generation); the view is read-only.
      return reply.code(409).send({ error: "review_view_closed" });
    }
    // A GENERATING row whose task died becomes FAILED here, and so regenerable.
    const view = await settleStaleGeneratingView(store, found);
    if (view.status !== "FAILED" && view.status !== "READY" && view.status !== "SUPERSEDED") {
      return reply.code(409).send({ error: "review_view_not_regenerable", status: view.status });
    }
    const viewTask = view.viewTaskId ? await store.getTask(view.viewTaskId) : undefined;
    const sourceTask = viewTask ?? await store.getTask(view.reviewTaskId);
    if (!sourceTask?.mergeRequest) {
      return reply.code(409).send({ error: "review_task_unavailable", message: "原 review 任务已被清理，无法重新生成" });
    }
    const user = oauthUserFromRequest(request);
    const actor = user ? actorIdentityFromOAuth(user, config.gitlabUrl) : undefined;
    const taskInput = {
      view,
      sourceTask,
      reviewTaskId: view.reviewTaskId,
      coldStart: true,
      dedupeNonce: `regen:${randomUUID()}`,
      generationTrigger: "regenerate" as const,
      ...(actor ? { triggerActor: actor } : {}),
    };
    // Phase 2 2.0 E2b-2: ask before the reset, so a refusal leaves the view (and a READY view's content) as it was.
    const refusal = await reviewViewTaskRefusal(tasks, reviewViewTaskInput(taskInput));
    if (refusal !== undefined) {
      return reply.code(409).send({ error: RUNNER_ENVIRONMENT_UNSUPPORTED, message: refusal });
    }
    const reset = await resetReviewViewForRegenerate(store, view.id, view.viewTaskId ?? null);
    if (!reset) {
      const current = await store.getReviewView(view.id);
      return reply.code(409).send({ error: "review_view_not_regenerable", status: current?.status });
    }
    const created = await createReviewViewTask({ store, tasks, ...taskInput, view: reset });
    if (!created.ok && created.refused) {
      // Decided differently between the check and the create (the route config changed): createReviewViewTask set the row FAILED with the reason.
      return reply.code(409).send({ error: RUNNER_ENVIRONMENT_UNSUPPORTED, message: created.reason });
    }
    if (!created.ok) {
      await store.updateReviewView(
        view.id,
        { status: "FAILED", statusReason: `重新生成未能创建任务：${created.reason}` },
        { statuses: ["GENERATING"], viewTaskId: null },
      );
      return reply.code(409).send({ error: "review_view_not_regenerable", message: created.reason });
    }
    const outgoing = viewTask && reviewViewHoverDiffRef(view, viewTask, viewTask.id);
    if (outgoing && deps.hoverDiffs) await activeReviewViewHoverTask(store, view).then(async active => {
      if (reviewViewHoverTaskPayloadOf(active?.payload)?.viewTaskId !== outgoing.viewTaskId) await deps.hoverDiffs?.remove(outgoing, "file");
    }).catch(error => request.log.warn({ err: error }, "replaced review-view hover handoff cleanup failed"));
    try {
      await deps.enqueueTask(created.task.id);
    } catch (error) {
      // The PENDING row is picked up by the recovery sweep; the view stays GENERATING meanwhile.
      request.log.warn({ err: error, taskId: created.task.id }, "review view regenerate enqueue failed");
    }
    await store.createAuditEvent({
      ...(actor ? { actor } : {}),
      action: "rerun",
      source: "console",
      result: "queued",
      taskId: created.task.id,
      projectId: view.projectId,
      mergeRequestIid: view.mergeRequestIid,
      detail: `重新生成审查视图 ${view.id}`,
    }).catch(() => undefined);
    return reply.code(202).send({ id: view.id, status: "GENERATING", viewTaskId: created.task.id });
  });
}

/**
 * §5.2: the lifecycle closed (webhook close / merge, or `/cancel`), so every
 * unfinished view of its generation becomes read-only. Content stays. A
 * failure here must not undo the close that already happened, so it is only
 * logged; the views then stay as they were until the next close event.
 */
export async function closeReviewViewsOfLifecycle(
  store: Pick<ReviewViewStore, "closeReviewViews">,
  lifecycle: Pick<MergeRequestLifecycle, "projectId" | "mergeRequestIid" | "generation" | "closedAt">,
  log: { warn: (object: unknown, message: string) => void },
): Promise<void> {
  try {
    await store.closeReviewViews({
      projectId: lifecycle.projectId,
      mergeRequestIid: lifecycle.mergeRequestIid,
      generation: lifecycle.generation,
      closedAt: lifecycle.closedAt ?? new Date().toISOString(),
    });
  } catch (error) {
    log.warn({ err: error, projectId: lifecycle.projectId, mergeRequestIid: lifecycle.mergeRequestIid }, "closing review views failed");
  }
}

/** §19.3.4 the changed-line count of each full-diff hunk a comparison's map points into. */
export function mappedChangedLines(full: DiffSnapshot, map: ReviewViewDiffLineMap): Record<string, number> {
  const wanted = new Set(Object.values(map).flat().flatMap((entry) => (entry && entry !== "undone" ? [entry.hunkId] : [])));
  const counts: Record<string, number> = {};
  for (const file of full.files) {
    for (const hunk of file.hunks) {
      if (wanted.has(hunk.hunkId)) counts[hunk.hunkId] = changedLinesOf(hunk).length;
    }
  }
  return counts;
}

/** §19.3.3 a PENDING comparison older than this lost its task (a restart); the next read starts it over. */
const REVIEW_VIEW_DIFF_PENDING_TTL_MS = 5 * 60_000;

export { comparisonHoverSlice } from "../comparison-hover.ts";

/** Bounds a body far above any real view (hunks + files), so one request cannot store an unbounded row. */
const MAX_VIEWER_ENTRIES = 20_000;
const MAX_VIEWER_ID_LENGTH = 200;

function viewerIds(value: unknown): string[] | null | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > MAX_VIEWER_ENTRIES) return null;
  return value.every((id) => typeof id === "string" && id.length > 0 && id.length <= MAX_VIEWER_ID_LENGTH) ? [...new Set(value as string[])] : null;
}

/** The PUT body, or null when any field present is malformed. */
export function parseViewerUpdate(body: unknown): ReviewViewViewerUpdate | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const raw = body as Record<string, unknown>;
  const viewedHunkIds = viewerIds(raw.viewedHunkIds);
  const decidedUnitIds = viewerIds(raw.decidedUnitIds);
  if (viewedHunkIds === null || decidedUnitIds === null) return null;
  let fold: ReviewViewFoldOverrides | undefined;
  if (raw.fold !== undefined) {
    if (!raw.fold || typeof raw.fold !== "object" || Array.isArray(raw.fold)) return null;
    const entries = Object.entries(raw.fold as Record<string, unknown>);
    if (entries.length > MAX_VIEWER_ENTRIES) return null;
    fold = {};
    for (const [key, state] of entries) {
      if (key.length === 0 || key.length > MAX_VIEWER_ID_LENGTH || (state !== "open" && state !== "closed")) return null;
      fold[key] = state;
    }
  }
  // §19.3.4: partly seen hunks — hunk id → indexes of its changed lines.
  let seenLines: Record<string, number[]> | undefined;
  if (raw.seenLines !== undefined) {
    if (!raw.seenLines || typeof raw.seenLines !== "object" || Array.isArray(raw.seenLines)) return null;
    const entries = Object.entries(raw.seenLines as Record<string, unknown>);
    if (entries.length > MAX_VIEWER_ENTRIES) return null;
    seenLines = {};
    for (const [key, indexes] of entries) {
      if (key.length === 0 || key.length > MAX_VIEWER_ID_LENGTH || !Array.isArray(indexes) || indexes.length > MAX_VIEWER_ENTRIES) return null;
      if (!indexes.every((index) => Number.isSafeInteger(index) && (index as number) >= 0)) return null;
      if (indexes.length > 0) seenLines[key] = [...new Set(indexes as number[])].sort((a, b) => a - b);
    }
  }
  return {
    ...(viewedHunkIds ? { viewedHunkIds } : {}),
    ...(decidedUnitIds ? { decidedUnitIds } : {}),
    ...(fold ? { fold } : {}),
    ...(seenLines ? { seenLines } : {}),
  };
}

/**
 * §19.5.1 the reader's state on this view; on their first visit, their latest
 * state on an earlier version is carried here along the lineage chain (once:
 * the carried state is written, and from then on this view's own counts).
 */
export async function viewerOrCarried(
  store: ViewRoutesStore,
  view: ReviewViewRecord,
  gitlabUserId: number,
): Promise<Pick<ReviewViewResponse, "viewer">> {
  const viewer = await store.getReviewViewViewerState(view.id, gitlabUserId);
  if (viewer) return { viewer };
  if (view.status === "CLOSED" || !view.diff?.lineage) return {};
  const chain: LineageLink[] = [{ viewId: view.id, headSha: view.headSha, lineage: view.diff.lineage }];
  while (chain.length <= REVIEW_VIEW_LINEAGE_MAX_HOPS) {
    const lineage = chain.at(-1)!.lineage;
    if (!lineage) break;
    const previous = await store.getReviewView(lineage.fromViewId);
    if (!previous) break;
    chain.push({ viewId: previous.id, headSha: previous.headSha, ...(previous.diff?.lineage ? { lineage: previous.diff.lineage } : {}) });
  }
  const latest = await store.latestReviewViewViewerState(chain.slice(1).map((link) => link.viewId), gitlabUserId);
  if (!latest) return {};
  const carried = carryViewerState(chain, { viewId: latest.viewId, state: latest.state });
  if (!carried) return {};
  const saved = await store.saveReviewViewViewerState(view.id, gitlabUserId, { ...carried.state, carry: carried.carry });
  return { viewer: saved };
}

/**
 * §6.1 `expiresAt = closedAt + min(reviewViewTtlDays, closedLifecycleTtlDays)`
 * — the same TTL the retention sweep deletes the view by.
 */
function expiresAtOf(config: AppConfig, closedAt: string): string {
  const ttlDays = effectiveReviewViewTtlDays(config.retention ?? DEFAULT_RETENTION_CONFIG);
  return new Date(new Date(closedAt).getTime() + ttlDays * DAY_MS).toISOString();
}

/**
 * GitLab's own state while the view is read-only (to tell merged from closed);
 * an open lifecycle is reported as "opened" without asking GitLab, since the
 * page polls while a view is generating.
 */
async function mergeRequestState(
  deps: ReviewViewRoutesDeps,
  view: ReviewViewRecord,
  lifecycleOpen: boolean,
): Promise<string> {
  if (lifecycleOpen) {
    return "opened";
  }
  const details = await deps.getMergeRequest?.(view.projectId, view.mergeRequestIid).catch(() => undefined);
  return details?.state ?? "closed";
}
