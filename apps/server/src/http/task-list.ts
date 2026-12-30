import { taskRecordingProjection } from "./task-recording.ts";
import { projectExecutionChecks } from "./project-execution-checks.ts";
import { heldProjectSlots } from "../project-capacity.ts";
// Console task queue: the paged task list and the task groups (list, locate,
// a group's tasks). Moved out of createServerApp (app.ts)
// (consolidation-plan-2026-11 §5 1.1).
import type { FastifyInstance, FastifyRequest } from "fastify";
import { discoversTaskGroup, foldReviewViewTasks, isTaskQueueFilter, parseTaskGroupKey, reviewViewOwnerTaskId, summarizeScanBatch, summarizeTaskGroup, taskGroupKey, taskMatchesFilter, type Task, type TaskGroupCursor, type TaskGroupRow, type TaskGroupSummary, type TaskQueueFilter } from "@ci-agent/shared";
import type { TaskPageCursor, TaskProjectStatusCounts, TaskStatusCounts, TaskStore } from "../store.ts";
import { taskForOperatorApi, type TaskApiOptions } from "./operator-api.ts";
import { oauthUserFromRequest, type GitLabUserAuth } from "./gitlab-user-auth.ts";
import { REPORTER_ACCESS, type RouteAccess } from "./route-access.ts";
import type { ModuleChildTaskSummary } from "../ports/task-handler.ts";

export interface TaskListRouteDeps {
  store: TaskStore;
  browserArtifactRoot?: string;
  userAuth: Pick<GitLabUserAuth, "enabled">;
  hasProjectAccess: RouteAccess["hasProjectAccess"];
  isSystemManager: RouteAccess["isSystemManager"];
  taskForUser: RouteAccess["taskForUser"];
  taskApiOptions: () => TaskApiOptions;
  /**
   * Module task reads through the modules' console hooks (consolidation-plan-2026-11「1.3 的 MR 拆分」H6, H6b-2),
   * so this kernel file does not import a module: the parent a module task hangs under (a review view comparison:
   * the review whose view it explains), the fields a parent row gets from its module children (the review view
   * summary), and a module task as its review's detail shows it.
   */
  moduleParentTaskId(task: Task): Promise<string | undefined>;
  moduleParentRowFields(childTasks: readonly Task[]): Promise<Record<string, unknown> | undefined>;
  describeModuleChildTask(task: Task, apiOptions: TaskApiOptions): Promise<ModuleChildTask>;
}

export function registerTaskListRoutes(fastify: FastifyInstance, {
  store, browserArtifactRoot, userAuth, hasProjectAccess, isSystemManager, taskForUser, taskApiOptions,
  moduleParentTaskId, moduleParentRowFields, describeModuleChildTask,
}: TaskListRouteDeps): void {
  const projectRuns = taskRecordingProjection(browserArtifactRoot);
  const listOptions = async (tasks: Task[]): Promise<TaskApiOptions> => ({
    ...taskApiOptions(), heldProjectSlots: await heldProjectSlots(store, tasks),
  });
  fastify.get<{ Params: { projectId: string } }>("/api/projects/:projectId/execution-checks", async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const projectId = scopedProjectId(request.params.projectId);
    if (!projectId || !await hasProjectAccess(request, projectId, REPORTER_ACCESS)) {
      return reply.code(404).send({ error: "Project not found" });
    }
    return projectExecutionChecks(store, projectId);
  });
  fastify.get("/api/project-stars", async (request, reply) => {
    const user = oauthUserFromRequest(request);
    if (!user) return reply.code(401).send({ error: "GitLab authentication required" });
    return { projectIds: await store.listProjectStars(user.id) };
  });

  fastify.put<{ Params: { projectId: string }; Body: { starred?: unknown } }>("/api/project-stars/:projectId", async (request, reply) => {
    const user = oauthUserFromRequest(request);
    if (!user) return reply.code(401).send({ error: "GitLab authentication required" });
    const projectId = scopedProjectId(request.params.projectId);
    const starred = request.body?.starred;
    if (!projectId || typeof starred !== "boolean") return reply.code(400).send({ error: "Invalid star" });
    if (starred && !await hasProjectAccess(request, projectId, REPORTER_ACCESS)) {
      return reply.code(404).send({ error: "Project not found" });
    }
    await store.setProjectStar(user.id, projectId, starred);
    return reply.code(204).send();
  });

  /**
   * Paged task queue.
   *
   * Previously this returned every task on every poll, and the console
   * filtered and counted in the browser. That is a full table scan and a
   * full serialization every 60 seconds per open tab, growing without bound.
   *
   * The filter now runs in the database (shared rules, so both sides agree),
   * the page is keyset-cursored on `(createdAt, id)`, and the status tiles
   * come from grouped counts over the whole queue rather than the page.
   */
  fastify.get("/api/tasks", async (request) => {
    const query = request.query as { limit?: string; cursor?: string; filter?: string };
    const filter = isTaskQueueFilter(query.filter) ? query.filter : "all";
    const limit = taskPageLimit(query.limit);
    const cursor = parseTaskCursor(query.cursor);

    // Resolve project access ONCE per request and reuse it for both the rows
    // and the counts. Each miss is a live GitLab membership call, and this
    // endpoint is polled every 60 seconds per open tab — asking twice for the
    // same project doubles that traffic for no new information.
    const access = new Map<number | string, Promise<boolean>>();
    const canRead = (projectId: number | string): Promise<boolean> => {
      if (!userAuth.enabled) return Promise.resolve(true);
      const cached = access.get(projectId);
      if (cached) return cached;
      const pending = hasProjectAccess(request, projectId, REPORTER_ACCESS);
      access.set(projectId, pending);
      return pending;
    };
    const keepReadable = async <T>(items: T[], projectId: (item: T) => number | string): Promise<T[]> => {
      const allowed = await Promise.all(items.map((item) => canRead(projectId(item))));
      return items.filter((_, index) => allowed[index]);
    };

    // ACLs are applied AFTER the page is read, so a page can come back mostly
    // or entirely filtered out — a user with access to one project in a busy
    // instance would otherwise see an empty list and a scroll that never
    // advances. Keep pulling until the page is full or the queue is exhausted,
    // bounded so one request cannot walk the whole table.
    const tasks: Task[] = [];
    let readCursor = cursor;
    let projectCounts: TaskProjectStatusCounts[] = [];
    let reachedEnd = false;
    for (let attempt = 0; attempt < MAX_TASK_PAGE_READS; attempt += 1) {
      // Status counts describe the whole queue and are identical on every
      // attempt, so they are asked for once. Recomputing them per attempt cost
      // up to 5 full-queue groupBy sweeps per poll, which is the load this
      // endpoint exists to remove.
      const page = await store.listTaskPage({
        // Read only what is still missing. A full-size read on a later attempt
        // would return more visible tasks than can be sent, and the surplus
        // would be dropped below while the cursor had already moved past them.
        limit: limit - tasks.length,
        filter,
        ...(readCursor ? { cursor: readCursor } : {}),
        ...(attempt === 0 ? {} : { skipStatusCounts: true }),
      });
      if (attempt === 0) {
        projectCounts = page.statusCounts;
      }
      tasks.push(...await keepReadable(page.tasks, (task) => task.project.id));
      readCursor = page.nextCursor;
      if (!readCursor) {
        reachedEnd = true;
        break;
      }
      if (tasks.length >= limit) {
        break;
      }
    }
    // The cursor must name the last task actually SENT, not how far the reads
    // got. Advancing past undelivered rows would skip them permanently: the
    // next request resumes after them and nothing ever pages them back in.
    const lastSent = tasks.at(-1);
    const nextCursor = reachedEnd || !lastSent
      ? undefined
      : { createdAt: lastSent.createdAt, id: lastSent.id };
    // The tiles describe the whole queue, not the page — but only the projects
    // the caller can read, or the totals would disclose activity in projects
    // they have no access to.
    const visibleCounts = await keepReadable(projectCounts, (counts) => counts.projectId);
    const apiOptions = await listOptions(tasks);
    const visibleTasks = tasks.map((item) => taskForOperatorApi(item, apiOptions));
    await projectRuns(visibleTasks);
    return {
      tasks: visibleTasks,
      // Absent means the end of the queue; the console stops scrolling on it.
      ...(nextCursor ? { nextCursor: encodeTaskCursor(nextCursor) } : {}),
      statusCounts: sumTaskStatusCounts(visibleCounts),
    };
  });

  /**
   * The task queue grouped by MR / issue (docs/design/task-list-grouping.md).
   *
   * Same paging contract as `/api/tasks` — filter in the store, keyset
   * cursor, ACLs applied after the read with bounded refills, counts over the
   * whole queue — but the unit is a group: a page never splits one. Children
   * are fetched per group by `/api/task-groups/:key/tasks`.
   */
  fastify.get("/api/task-groups", async (request, reply) => {
    const query = request.query as { limit?: string; cursor?: string; filter?: string; project?: string; kind?: string; scope?: string };
    const projectId = scopedProjectId(query.project);
    if (projectId === null) return reply.code(400).send({ error: "invalid project" });
    const kind = query.kind;
    if (kind !== undefined && kind !== "mr" && kind !== "issue") {
      return reply.code(400).send({ error: "invalid group kind" });
    }
    const filter = isTaskQueueFilter(query.filter) ? query.filter : "all";
    const limit = Math.min(taskPageLimit(query.limit), MAX_TASK_GROUP_PAGE_SIZE);
    const cursor = parseTaskGroupCursor(query.cursor);
    const canRead = projectReader(request);
    const stars = await starsForScope(request, query.scope);
    // Apply both stars and current access before the grouped page and counts run.
    const projectIds = stars === undefined ? undefined : (await Promise.all([...stars].map(async (id) =>
      await canRead(id) ? id : null))).filter((id) => id !== null);

    const storePosition = new Map<string, string>();
    const groups: TaskGroupSummary[] = [];
    let readCursor = cursor;
    let projectCounts: TaskProjectStatusCounts[] = [];
    let reachedEnd = false;
    for (let attempt = 0; attempt < MAX_TASK_PAGE_READS; attempt += 1) {
      const page = await store.listTaskGroupPage({
        limit: limit - groups.length,
        filter,
        projectId,
        projectIds,
        kind,
        ...(readCursor ? { cursor: readCursor } : {}),
        ...(attempt === 0 ? {} : { skipStatusCounts: true }),
      });
      if (attempt === 0) {
        projectCounts = page.statusCounts;
      }
      // An MR / issue group lives in one project, so its project decides the whole group. A
      // dependency-scan batch spans projects: it is recomputed over the rows the caller may read.
      const scanReader = scanRowReader(request, canRead, projectId, stars);
      const visible = await Promise.all(page.groups.map(async (group): Promise<TaskGroupSummary | null> => {
        if (group.kind === "scan") {
          // Shown with the time and latest task of the visible rows; paging keeps the
          // store's position below, or groups between the two times would be skipped.
          storePosition.set(group.key, group.lastActivityAt);
          return (await taskGroupRows(group.key, filter, scanReader)).group;
        }
        return (await canRead(group.project.id)) ? group : null;
      }));
      groups.push(...visible.filter((group): group is TaskGroupSummary => group !== null));
      readCursor = page.nextCursor;
      if (!readCursor) {
        reachedEnd = true;
        break;
      }
      if (groups.length >= limit) {
        break;
      }
    }
    // As on /api/tasks: the cursor names the last group SENT.
    const lastSent = groups.at(-1);
    const nextCursor = reachedEnd || !lastSent ? undefined : { lastActivityAt: storePosition.get(lastSent.key) ?? lastSent.lastActivityAt, key: lastSent.key };
    const countsAllowed = await Promise.all(projectCounts.map((counts) => canRead(counts.projectId)));
    const apiOptions = await listOptions(groups.map(group => group.latestTask));
    const visibleGroups = groups.map((group) => taskGroupForOperatorApi(group, apiOptions));
    await projectRuns(visibleGroups.map(group => group.latestTask));
    return {
      groups: visibleGroups,
      ...(nextCursor ? { nextCursor: encodeTaskGroupCursor(nextCursor) } : {}),
      statusCounts: sumTaskStatusCounts(projectCounts.filter((_, index) => countsAllowed[index])),
    };
  });

  /**
   * Where a task sits in the grouped queue, for `?task=` deep links into
   * groups that are not on the loaded pages. A review-view task resolves to
   * the review row it is folded into.
   */
  fastify.get("/api/task-groups/locate", async (request, reply) => {
    const query = request.query as { task?: string; filter?: string; project?: string; scope?: string };
    const projectId = scopedProjectId(query.project);
    if (projectId === null) return reply.code(400).send({ error: "invalid project" });
    const filter = isTaskQueueFilter(query.filter) ? query.filter : "all";
    if (!query.task) {
      return reply.code(400).send({ error: "task is required" });
    }
    const task = await taskForUser(request, reply, query.task, REPORTER_ACCESS);
    if (!task) return reply;
    if (projectId !== undefined && task.project.id !== projectId) {
      return reply.code(404).send({ error: "Task not found" });
    }
    const groupKey = taskGroupKey(task);
    const stars = await starsForScope(request, query.scope);
    if (stars && !stars.has(task.project.id)) return { groupKey, rowTaskId: task.id, group: null };
    const { group } = await taskGroupRows(groupKey, filter, scanRowReader(request, projectReader(request), projectId, stars));
    // Resolved against the review's existence, not the filtered rows: under a
    // filter the review may be hidden, and the view task is never a row.
    const owner = reviewViewOwnerTaskId(task);
    const ownerTask = owner ? await store.getTask(owner) : undefined;
    const rowTaskId = ownerTask && taskGroupKey(ownerTask) === groupKey ? ownerTask.id : task.id;
    if (group) await projectRuns([group.latestTask]);
    return { groupKey, rowTaskId, group };
  });

  fastify.get("/api/task-groups/:key/tasks", async (request, reply) => {
    const key = (request.params as { key: string }).key;
    const query = request.query as { filter?: string; project?: string; scope?: string };
    const scope = scopedProjectId(query.project);
    if (scope === null) return reply.code(400).send({ error: "invalid project" });
    const filter = isTaskQueueFilter(query.filter) ? query.filter : "all";
    const parsed = parseTaskGroupKey(key);
    if (!parsed) {
      return reply.code(400).send({ error: "invalid group key" });
    }
    const canRead = projectReader(request);
    const stars = await starsForScope(request, query.scope);
    const { group, rows, projectId } = await taskGroupRows(key, filter, scanRowReader(request, canRead, scope, stars));
    // Unknown and unreadable look the same, so the endpoint does not confirm
    // that a group exists in a project the caller cannot see.
    if (projectId === undefined || (parsed.kind !== "scan" &&
        ((scope !== undefined && projectId !== scope) || (stars && !stars.has(projectId)) || !await canRead(projectId)))) {
      return reply.code(404).send({ error: "Task group not found" });
    }
    await projectRuns(rows.map(row => row.task));
    return { group, tasks: rows };
  });

  async function starsForScope(request: FastifyRequest, scope: string | undefined): Promise<ReadonlySet<number> | undefined> {
    if (scope !== "starred") return undefined;
    const user = oauthUserFromRequest(request);
    return new Set(user ? await store.listProjectStars(user.id) : []);
  }

  /**
   * Rows of a dependency-scan batch the caller may see (project-profile §2.7.7):
   * a system manager sees every project, everyone else the projects they are
   * a Reporter+ member of.
   */
  function scanRowReader(
    request: FastifyRequest,
    canRead: (projectId: number | string) => Promise<boolean>,
    projectId?: number,
    stars?: ReadonlySet<number>,
  ): (task: Task) => Promise<boolean> {
    const manager = isSystemManager(request);
    return async (task) => (projectId === undefined || task.project.id === projectId) &&
      (stars === undefined ? manager || await canRead(task.project.id) : stars.has(task.project.id) && await canRead(task.project.id));
  }

  /** Per-request project access, each project asked about once. */
  function projectReader(request: FastifyRequest): (projectId: number | string) => Promise<boolean> {
    const access = new Map<number | string, Promise<boolean>>();
    return (projectId) => {
      if (!userAuth.enabled) return Promise.resolve(true);
      const cached = access.get(projectId);
      if (cached) return cached;
      const pending = hasProjectAccess(request, projectId, REPORTER_ACCESS);
      access.set(projectId, pending);
      return pending;
    };
  }

  /**
   * One group's rows under a filter, review-view tasks folded into their
   * reviews, plus the summary those rows produce. The summary is the same one
   * the group page computes, so a parent row and its expansion agree.
   */
  async function taskGroupRows(groupKey: string, filter: TaskQueueFilter, scanReader: (task: Task) => Promise<boolean>): Promise<{
    group: TaskGroupSummary | null;
    rows: ConsoleTaskGroupRow[];
    projectId: number | undefined;
  }> {
    let all = await store.listTaskGroupTasks(groupKey);
    const scanBatch = parseTaskGroupKey(groupKey)?.kind === "scan";
    if (scanBatch) {
      // Only the rows the caller may see; counts and progress follow (§2.7.7).
      const allowed = await Promise.all(all.map((task) => scanReader(task)));
      all = all.filter((_, index) => allowed[index]);
    }
    const ids = new Set(all.map((task) => task.id));
    // A module task the module hangs under another task of the group (a review view comparison: the review whose
    // view it explains), read through the module's console hook.
    const compareOwners = new Map<string, string>();
    for (const task of all) {
      const owner = await moduleParentTaskId(task);
      if (owner && ids.has(owner)) compareOwners.set(task.id, owner);
    }
    const folded = foldReviewViewTasks(all.filter((task) => !compareOwners.has(task.id)));
    for (const row of folded) {
      const compares = all.filter((task) => compareOwners.get(task.id) === row.task.id);
      if (compares.length) {
        row.viewTasks = [...row.viewTasks, ...compares].sort((left, right) => right.createdAt.localeCompare(left.createdAt));
      }
    }
    // A review that matches the filter carries its view tasks beneath it. When
    // it does not, its view tasks that do match stand as rows of their own, so
    // a filter never hides a running view behind a finished review.
    const visible: Array<{ task: Task; viewTasks: Task[] }> = [];
    for (const row of folded) {
      if (taskMatchesFilter(row.task, filter)) {
        visible.push(row);
      } else {
        visible.push(...row.viewTasks.filter((task) => taskMatchesFilter(task, filter)).map((task) => ({ task, viewTasks: [] })));
      }
    }
    visible.sort((left, right) => right.task.createdAt.localeCompare(left.task.createdAt));
    const apiOptions = await listOptions(visible.flatMap(row => [row.task, ...row.viewTasks]));
    const rows = await Promise.all(visible.map(async (row): Promise<ConsoleTaskGroupRow> => {
      const task = taskForOperatorApi(row.task, apiOptions);
      const viewTasks = await Promise.all(row.viewTasks.map((viewTask) => describeModuleChildTask(viewTask, apiOptions)));
      // The review view summary (and any other module's) the parent row carries, from its module children.
      const fields = await moduleParentRowFields(row.viewTasks);
      if (!fields) return viewTasks.length ? { task, viewTasks } : { task };
      return { task, ...fields, viewTasks } as ConsoleTaskGroupRow;
    }));
    // The parent row counts group rows only; a view task that fell back to a
    // row of its own is still not one (`isTaskGroupRow`).
    const counted = rows.filter((row) => discoversTaskGroup(row.task, filter)).map((row) => row.task);
    const summary = counted.length ? summarizeTaskGroup(groupKey, counted) : null;
    if (summary?.taskCount === 1 && (summary.kind === "mr" || summary.kind === "issue")) {
      summary.expandable = visible.length > 1 || visible.some((row) => row.viewTasks.length > 0);
    }
    return {
      // A batch's progress covers every visible row, whatever the filter shows.
      group: summary && scanBatch ? { ...summary, scanBatch: summarizeScanBatch(all) } : summary,
      rows,
      projectId: all[0]?.project.id,
    };
  }
}

/** Page size when the caller does not ask for one. */
const DEFAULT_TASK_PAGE_SIZE = 50;

/** Ceiling on the page size, so a caller cannot ask for the whole table back. */
const MAX_TASK_PAGE_SIZE = 200;

/**
 * How many store pages one request may read while filling a page.
 *
 * Project ACLs are applied after the read, so a page can come back empty for
 * this caller. Re-reading covers that; the bound stops a user with access to
 * nothing from walking the entire table on every poll.
 */
const MAX_TASK_PAGE_READS = 5;

function scopedProjectId(raw: string | undefined): number | null | undefined {
  if (raw === undefined) return undefined;
  return /^[1-9]\d*$/.test(raw) && Number(raw) <= 2_147_483_647 ? Number(raw) : null;
}

function taskPageLimit(raw: string | undefined): number {
  const parsed = raw === undefined ? Number.NaN : Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    return DEFAULT_TASK_PAGE_SIZE;
  }
  return Math.min(parsed, MAX_TASK_PAGE_SIZE);
}

/**
 * Cursors travel as one opaque `createdAt|id` string.
 *
 * Opaque to the client on purpose: it is a position in an ordering, not a
 * filter, and clients that take it apart pin us to the current ordering.
 * Rejected rather than repaired when malformed — a half-read cursor would
 * silently restart the scroll at the head and duplicate everything.
 */
function parseTaskCursor(raw: string | undefined): TaskPageCursor | undefined {
  if (!raw) {
    return undefined;
  }
  const separator = raw.lastIndexOf("|");
  if (separator <= 0 || separator === raw.length - 1) {
    return undefined;
  }
  const createdAt = raw.slice(0, separator);
  const id = raw.slice(separator + 1);
  return Number.isNaN(Date.parse(createdAt)) ? undefined : { createdAt, id };
}

function encodeTaskCursor(cursor: TaskPageCursor): string {
  return `${cursor.createdAt}|${cursor.id}`;
}

/** Groups are bigger than rows, so a group page is capped below the task page. */
const MAX_TASK_GROUP_PAGE_SIZE = 100;

/** `lastActivityAt|key`, opaque to the client like the task cursor. */
function parseTaskGroupCursor(raw: string | undefined): TaskGroupCursor | undefined {
  if (!raw) {
    return undefined;
  }
  const separator = raw.indexOf("|");
  if (separator <= 0 || separator === raw.length - 1) {
    return undefined;
  }
  const lastActivityAt = raw.slice(0, separator);
  const key = raw.slice(separator + 1);
  return Number.isNaN(Date.parse(lastActivityAt)) || !parseTaskGroupKey(key) ? undefined : { lastActivityAt, key };
}

function encodeTaskGroupCursor(cursor: TaskGroupCursor): string {
  return `${cursor.lastActivityAt}|${cursor.key}`;
}

/**
 * A module task nested under the review that produced it in `/api/task-groups/:key/tasks`: the task itself
 * (operator view) plus the module's own summary (ports/task-handler.ts `ModuleChildTaskSummary`). For the review
 * view: kind "view" | "compare" | "hover" | "diff", the view it generates or explains, comparisonId, the row's
 * status while bound to the task, and the batched run's progress while GENERATING.
 */
export type ModuleChildTask = { task: Task } & ModuleChildTaskSummary;

type ConsoleTaskGroupRow = TaskGroupRow & { viewTasks?: ModuleChildTask[] };

function taskGroupForOperatorApi(group: TaskGroupSummary, options: TaskApiOptions): TaskGroupSummary {
  return { ...group, latestTask: taskForOperatorApi(group.latestTask, options) };
}

function sumTaskStatusCounts(counts: TaskProjectStatusCounts[]): TaskStatusCounts {
  return counts.reduce<TaskStatusCounts>((total, entry) => ({
    all: total.all + entry.all,
    running: total.running + entry.running,
    blocked: total.blocked + entry.blocked,
    failed: total.failed + entry.failed,
    completed: total.completed + entry.completed,
  }), { all: 0, running: 0, blocked: 0, failed: 0, completed: 0 });
}
