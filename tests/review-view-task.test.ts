import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { Task } from "../packages/shared/src/index.ts";
import { DEFAULT_REVIEW_VIEW_CONFIG, loadConfig, type AppConfig } from "../apps/server/src/config.ts";
import { runnerContextReuseFromPayload } from "../apps/server/src/context-reuse.ts";
import {
  REVIEW_TASK_VIEW_ID_KEY,
  REVIEW_VIEW_ENQUEUE_GRACE_MS,
  createReviewViewTask,
  ensureReviewViewEntry,
  measureDiffScale,
  resetReviewViewForRegenerate,
  reviewViewGate,
  reviewViewTaskInput,
  reviewViewPageUrl,
  reviewViewTaskPayloadOf,
  settleStaleGeneratingView,
  startDeferredReviewView,
  supersedeQueuedReviewViews,
  type ReviewViewEntryDependencies,
} from "../apps/server/src/modules/review-view/task.ts";
import { InMemoryStore, type CreateTaskInput } from "../apps/server/src/store.ts";
import { taskEnqueuePort } from "../apps/server/src/module-ports.ts";

const RUNNER_REFUSAL = "AX 运行环境暂不支持生成审查视图。";

/** review-view-design §2.1 (entry rules), §2.4 (link), §4.2 (regenerate), §5.2. */

const PROJECT = { id: 7, pathWithNamespace: "group/app" };
const MR = { iid: 3, title: "Retry index writes", sourceBranch: "fix-12", targetBranch: "main", webUrl: "https://gitlab.example/group/app/-/merge_requests/3" };
const HEAD = "a".repeat(40);
const parsedOutcome = { funnel: { candidateBlocks: 1, parsedBlocks: 1, extractedComments: 2 } };

function config(patch: Partial<AppConfig> = {}): AppConfig {
  return { ...loadConfig({ PUBLIC_BASE_URL: "https://agent.example/" }), ...patch };
}

/** §14: views are opt-in (system default_off), so every seeded review's project turns them on unless a case says otherwise. */
async function seedReview(
  store: InMemoryStore,
  patch: Partial<CreateTaskInput> = {},
  options: { projectOptedIn?: boolean } = {},
): Promise<Task> {
  if (options.projectOptedIn !== false) {
    await store.updateProjectSettings(PROJECT.id, { reviewViewMode: "on", reviewViewTiming: "immediate" });
  }
  const task = await store.createTask({
    trigger: "MR_ASSIGNED_REVIEW",
    project: PROJECT,
    mergeRequest: MR,
    agent: "codex",
    payload: { webhook: true },
    headSha: HEAD,
    generation: 1,
    ...patch,
  });
  await store.upsertMergeRequestLifecycle({
    projectId: PROJECT.id,
    mergeRequestIid: MR.iid,
    generation: 1,
    containerId: "c",
    workspacePath: "/w",
    headSha: HEAD,
    lastReviewedSha: HEAD,
    status: "OPEN",
  });
  return store.updateTask(task.id, { status: "COMPLETED", completedAt: new Date().toISOString(), workspacePath: "/w" });
}

function deps(store: InMemoryStore, patch: Partial<ReviewViewEntryDependencies> = {}): ReviewViewEntryDependencies {
  return {
    store,
    config: config(),
    getMergeRequest: async () => ({ diff_refs: { base_sha: "base", start_sha: "start", head_sha: HEAD }, changes_count: "4" }),
    measureDiff: async () => ({ files: 4, changedLines: 120 }),
    ...patch,
  };
}

describe("ensureReviewViewEntry (§2.1)", () => {
  it("creates a GENERATING row, links it, and stamps the id on the review task", async () => {
    const store = new InMemoryStore();
    const review = await seedReview(store);

    const entry = await ensureReviewViewEntry(review, parsedOutcome, deps(store));

    expect(entry.kind).toBe("view");
    if (entry.kind !== "view") return;
    expect(entry.created).toBe(true);
    expect(entry.view).toMatchObject({
      projectId: 7,
      mergeRequestIid: 3,
      generation: 1,
      headSha: HEAD,
      baseSha: "base",
      startSha: "start",
      reviewTaskId: review.id,
      status: "GENERATING",
    });
    expect(entry.view.stats?.changedLines).toBe(120);
    expect(entry.url).toBe(`https://agent.example/reviews/${entry.view.id}`);
    expect(((await store.getTask(review.id))?.payload as Record<string, unknown>)[REVIEW_TASK_VIEW_ID_KEY]).toBe(entry.view.id);
  });

  it("returns the same row and link on a report retry, even after the lifecycle moved on", async () => {
    const store = new InMemoryStore();
    const review = await seedReview(store);
    const first = await ensureReviewViewEntry(review, parsedOutcome, deps(store));
    await store.upsertMergeRequestLifecycle({
      projectId: PROJECT.id, mergeRequestIid: MR.iid, generation: 1, containerId: "c", workspacePath: "/w",
      headSha: "b".repeat(40), lastReviewedSha: "b".repeat(40), status: "OPEN",
    });

    const retried = await ensureReviewViewEntry((await store.getTask(review.id))!, parsedOutcome, deps(store, {
      getMergeRequest: async () => { throw new Error("must not be asked again"); },
    }));

    expect(retried).toMatchObject({ kind: "view", created: false, url: first.kind === "view" ? first.url : "" });
  });

  it.each([
    ["the trigger is not a review", { trigger: "SLASH_FIX" as const }],
    ["the review did not complete", { status: "FAILED" as const }],
  ])("creates nothing when %s", async (_label, patch) => {
    const store = new InMemoryStore();
    const review = { ...(await seedReview(store)), ...patch };
    const entry = await ensureReviewViewEntry(review, parsedOutcome, deps(store));
    expect(entry.kind).toBe("none");
    expect(await store.getLatestReviewView(7, 3)).toBeUndefined();
  });

  it("creates nothing when the review JSON did not parse, or parsed with a failure", async () => {
    const store = new InMemoryStore();
    const review = await seedReview(store);
    expect((await ensureReviewViewEntry(review, undefined, deps(store))).kind).toBe("none");
    expect((await ensureReviewViewEntry(review, { funnel: { candidateBlocks: 1, parsedBlocks: 0, extractedComments: 0 } }, deps(store))).kind)
      .toBe("none");
    expect((await ensureReviewViewEntry(review, {
      ...parsedOutcome,
      parseFailure: { kind: "schema", parseErrors: 0, schemaErrors: 1, details: [] } as never,
    }, deps(store))).kind).toBe("none");
  });

  it("still generates for a review with no findings", async () => {
    const store = new InMemoryStore();
    const review = await seedReview(store);
    const entry = await ensureReviewViewEntry(review, { funnel: { candidateBlocks: 1, parsedBlocks: 1, extractedComments: 0 } }, deps(store));
    expect(entry).toMatchObject({ kind: "view", view: { status: "GENERATING" } });
  });

  // §14 decision matrix: deployment switch × operator opt-out × project opt-in.
  // The layered matrix (system × group × project) is in review-view-scope.test.ts.
  it.each([
    { global: true, operatorOff: false, project: true, built: true, reason: undefined },
    {
      global: true, operatorOff: false, project: false, built: false,
      reason: "review view off by default in the system settings and not turned on for this project or its groups",
    },
    { global: true, operatorOff: true, project: true, built: false, reason: "review view disabled for this project by the operator" },
    { global: true, operatorOff: true, project: false, built: false, reason: "review view disabled for this project by the operator" },
    { global: false, operatorOff: false, project: true, built: false, reason: "review view disabled for this deployment" },
    { global: false, operatorOff: false, project: false, built: false, reason: "review view disabled for this deployment" },
    { global: false, operatorOff: true, project: true, built: false, reason: "review view disabled for this deployment" },
    { global: false, operatorOff: true, project: false, built: false, reason: "review view disabled for this deployment" },
  ])("REVIEW_VIEW_ENABLED=$global, operator opt-out=$operatorOff, project opted in=$project → view built: $built", async ({
    global, operatorOff, project, built, reason,
  }) => {
    const store = new InMemoryStore();
    const review = await seedReview(store, {}, { projectOptedIn: project });
    const entry = await ensureReviewViewEntry(review, parsedOutcome, {
      ...deps(store),
      config: config({
        reviewView: { ...DEFAULT_REVIEW_VIEW_CONFIG, enabled: global, disabledProjects: operatorOff ? ["group/app"] : [] },
      }),
    });
    if (built) {
      expect(entry).toMatchObject({ kind: "view", view: { status: "GENERATING" } });
      expect(entry.kind === "view" ? entry.url : undefined).toMatch(/\/reviews\//);
      return;
    }
    expect(entry).toEqual({ kind: "none", reason });
    // No row, and no id stamped on the review, so the note carries no link.
    expect(await store.getLatestReviewView(PROJECT.id, MR.iid)).toBeUndefined();
    expect(((await store.getTask(review.id))?.payload as Record<string, unknown>)[REVIEW_TASK_VIEW_ID_KEY]).toBeUndefined();
  });

  it("matches the operator opt-out by project id as well as by path", async () => {
    const store = new InMemoryStore();
    await store.updateProjectSettings(PROJECT.id, { reviewViewMode: "on", reviewViewTiming: "immediate" });
    const byId = config({ reviewView: { ...DEFAULT_REVIEW_VIEW_CONFIG, disabledProjects: ["7"] } });
    expect(await reviewViewGate({ store, config: byId }, PROJECT)).toEqual({
      enabled: false,
      reason: "review view disabled for this project by the operator",
    });
    expect(await reviewViewGate({ store, config: config() }, PROJECT)).toEqual({ enabled: true });
  });

  it("follows the project's groups up its path_with_namespace (§14.8)", async () => {
    const store = new InMemoryStore();
    const nested = { id: 8, pathWithNamespace: "org/team/sub/app" };
    await store.updateGroupSettings("org", { reviewViewMode: "on", reviewViewTiming: "immediate" });
    expect(await reviewViewGate({ store, config: config() }, nested)).toEqual({ enabled: true });
    await store.updateGroupSettings("org/team", { reviewViewMode: "off" });
    expect(await reviewViewGate({ store, config: config() }, nested)).toEqual({
      enabled: false,
      reason: "review view turned off by group org/team",
    });
    await store.updateProjectSettings(nested.id, { reviewViewMode: "on", reviewViewTiming: "immediate" });
    expect(await reviewViewGate({ store, config: config() }, nested)).toEqual({ enabled: true });
    await store.updateSystemSettings({ reviewViewMode: "disabled" });
    expect(await reviewViewGate({ store, config: config() }, nested)).toEqual({
      enabled: false,
      reason: "review view disabled in the system settings",
    });
  });

  it("reads no setting while a deployment override already decides", async () => {
    let reads = 0;
    const counting = {
      getSystemSettings: async () => { reads += 1; return { reviewViewMode: "default_on" as const, reviewViewIgnoreRules: [], reviewAutoResolveMode: "default_off" as const, reviewVisualVerification: false, reviewViewTiming: "on_open" as const }; },
      getProjectSettings: async (projectId: number) => { reads += 1; return { projectId, reviewViewMode: "on" as const, reviewViewIgnoreRules: [], reviewAutoResolveMode: "inherit" as const, reviewVisualVerification: null, reviewViewTiming: "inherit" as const }; },
      listGroupSettings: async () => { reads += 1; return []; },
    };
    const off = await reviewViewGate({
      store: counting,
      config: config({ reviewView: { ...DEFAULT_REVIEW_VIEW_CONFIG, enabled: false } }),
    }, PROJECT);
    expect(off).toEqual({ enabled: false, reason: "review view disabled for this deployment" });
    const operator = await reviewViewGate({
      store: counting,
      config: config({ reviewView: { ...DEFAULT_REVIEW_VIEW_CONFIG, disabledProjects: ["group/app"] } }),
    }, PROJECT);
    expect(operator.enabled).toBe(false);
    expect(reads).toBe(0);
  });

  it("keeps returning a view recorded before the project opted out (report retry)", async () => {
    const store = new InMemoryStore();
    const review = await seedReview(store);
    const first = await ensureReviewViewEntry(review, parsedOutcome, deps(store));
    await store.updateProjectSettings(PROJECT.id, { reviewViewMode: "off" });
    const retried = await ensureReviewViewEntry((await store.getTask(review.id))!, parsedOutcome, deps(store));
    expect(retried).toMatchObject({ kind: "view", created: false, url: first.kind === "view" ? first.url : "" });
  });

  it("creates nothing when the review is no longer the lifecycle's current one", async () => {
    const store = new InMemoryStore();
    const review = await seedReview(store);
    await store.upsertMergeRequestLifecycle({
      projectId: PROJECT.id, mergeRequestIid: MR.iid, generation: 2, containerId: "c", workspacePath: "/w",
      headSha: HEAD, lastReviewedSha: HEAD, status: "OPEN",
    });
    expect((await ensureReviewViewEntry(review, parsedOutcome, deps(store))).kind).toBe("none");
    await store.closeMergeRequestLifecycle(PROJECT.id, MR.iid);
    expect((await ensureReviewViewEntry(review, parsedOutcome, deps(store))).kind).toBe("none");
  });

  it("creates nothing when GitLab already reports a newer head", async () => {
    const store = new InMemoryStore();
    const review = await seedReview(store);
    const entry = await ensureReviewViewEntry(review, parsedOutcome, deps(store, {
      getMergeRequest: async () => ({ diff_refs: { base_sha: "base", start_sha: "start", head_sha: "c".repeat(40) } }),
    }));
    expect(entry.kind).toBe("none");
  });

  it.each([
    ["many files", { files: 5000, changedLines: 10 }],
    ["many changed lines", { files: 3, changedLines: 400_000 }],
  ])("creates a GENERATING row with a link however large the diff is (%s, §13.1)", async (_label, scale) => {
    const store = new InMemoryStore();
    const review = await seedReview(store);
    const entry = await ensureReviewViewEntry(review, parsedOutcome, deps(store, { measureDiff: async () => scale }));
    expect(entry.kind).toBe("view");
    if (entry.kind !== "view") return;
    expect(entry.url).toBeDefined();
    expect(entry.view.status).toBe("GENERATING");
    expect(entry.view.stats).toMatchObject({ changedLines: scale.changedLines });
  });

  it("ignores GitLab's saturated changes_count and a failed measurement", async () => {
    const store = new InMemoryStore();
    const review = await seedReview(store);
    const entry = await ensureReviewViewEntry(review, parsedOutcome, deps(store, {
      getMergeRequest: async () => ({ diff_refs: { base_sha: "b", start_sha: "s", head_sha: HEAD }, changes_count: "1000+" }),
      measureDiff: async () => { throw new Error("git failed"); },
    }));
    expect(entry).toMatchObject({ kind: "view", view: { status: "GENERATING" } });
    if (entry.kind === "view") expect(entry.view.stats).toBeUndefined();
  });
});

describe("createReviewViewTask", () => {
  it("creates a resumable MR_REVIEW_VIEW task bound to the row", async () => {
    const store = new InMemoryStore();
    const review = await seedReview(store);
    const { view } = await store.createReviewView({
      projectId: 7, mergeRequestIid: 3, generation: 1, headSha: HEAD, baseSha: "b", startSha: "s", reviewTaskId: review.id, status: "GENERATING",
    });

    const created = await createReviewViewTask({ store, tasks: taskEnqueuePort({ store }), view, sourceTask: review, reviewTaskId: review.id, coldStart: false, dedupeNonce: "auto", generationTrigger: "immediate" });

    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.task).toMatchObject({ trigger: "MR_REVIEW_VIEW", status: "PENDING", agent: "codex", headSha: HEAD, generation: 1 });
    expect(reviewViewTaskPayloadOf(created.task.payload)).toEqual({ viewId: view.id, reviewTaskId: review.id, coldStart: false, generationTrigger: "immediate" });
    expect(runnerContextReuseFromPayload(created.task.payload)).toMatchObject({
      inheritContext: true,
      target: "mr_review",
      previous: { source: "task", taskId: review.id, taskTrigger: "MR_ASSIGNED_REVIEW", headSha: HEAD, generation: 1 },
    });
    expect((await store.getReviewView(view.id))?.viewTaskId).toBe(created.task.id);
  });

  it("keeps the review's trigger actor on the view task created through the task enqueue port", async () => {
    const store = new InMemoryStore();
    const actor = { gitlabUserId: 42, username: "dev", name: "Dev" };
    const review = await seedReview(store, { triggerActor: actor });
    const { view } = await store.createReviewView({
      projectId: 7, mergeRequestIid: 3, generation: 1, headSha: HEAD, baseSha: "b", startSha: "s", reviewTaskId: review.id, status: "GENERATING",
    });

    const created = await createReviewViewTask({ store, tasks: taskEnqueuePort({ store }), view, sourceTask: review, reviewTaskId: review.id, coldStart: false, dedupeNonce: "auto", generationTrigger: "immediate" });

    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(review.triggerActor).toEqual(actor);
    expect((await store.getTask(created.task.id))?.triggerActor).toEqual(review.triggerActor);
  });

  it("fails the row at once with the table's reason, creating no task, when the routed runner environment does not support it (phase 2 2.0 E2b-2)", async () => {
    const store = new InMemoryStore();
    const review = await seedReview(store);
    const { view } = await store.createReviewView({
      projectId: 7, mergeRequestIid: 3, generation: 1, headSha: HEAD, baseSha: "b", startSha: "s", reviewTaskId: review.id, status: "GENERATING",
    });
    const tasks = taskEnqueuePort({ store, runnerSupport: async () => ({ status: "rejected", reason: RUNNER_REFUSAL }) });
    const created = await createReviewViewTask({ store, tasks, view, sourceTask: review, reviewTaskId: review.id, coldStart: true, dedupeNonce: "regen:1", generationTrigger: "regenerate" });
    expect(created).toEqual({ ok: false, reason: RUNNER_REFUSAL, refused: true });
    // Not left GENERATING until the enqueue grace period: FAILED now, with the reason the reader sees.
    expect(await store.getReviewView(view.id)).toMatchObject({ status: "FAILED", statusReason: RUNNER_REFUSAL });
    expect((await store.listTasks()).filter((task) => task.trigger === "MR_REVIEW_VIEW")).toEqual([]);
  });

  it("does not resume on a cold start", async () => {
    const store = new InMemoryStore();
    const review = await seedReview(store);
    const { view } = await store.createReviewView({
      projectId: 7, mergeRequestIid: 3, generation: 1, headSha: HEAD, baseSha: "b", startSha: "s", reviewTaskId: review.id, status: "GENERATING",
    });
    const created = await createReviewViewTask({ store, tasks: taskEnqueuePort({ store }), view, sourceTask: review, reviewTaskId: review.id, coldStart: true, dedupeNonce: "regen:1", generationTrigger: "regenerate" });
    expect(created.ok && runnerContextReuseFromPayload(created.task.payload)).toBe(undefined);
  });

  it("cancels its own task when the row already has one", async () => {
    const store = new InMemoryStore();
    const review = await seedReview(store);
    const { view } = await store.createReviewView({
      projectId: 7, mergeRequestIid: 3, generation: 1, headSha: HEAD, baseSha: "b", startSha: "s", reviewTaskId: review.id, status: "GENERATING",
    });
    const first = await createReviewViewTask({ store, tasks: taskEnqueuePort({ store }), view, sourceTask: review, reviewTaskId: review.id, coldStart: false, dedupeNonce: "a", generationTrigger: "immediate" });
    const second = await createReviewViewTask({ store, tasks: taskEnqueuePort({ store }), view, sourceTask: review, reviewTaskId: review.id, coldStart: false, dedupeNonce: "b", generationTrigger: "immediate" });

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(false);
    const tasks = (await store.listTasks()).filter((task) => task.trigger === "MR_REVIEW_VIEW");
    expect(tasks.map((task) => task.status).sort()).toEqual(["CANCELLED", "PENDING"]);
    expect((await store.getReviewView(view.id))?.viewTaskId).toBe(first.ok ? first.task.id : "");
  });
});

describe("regenerate and stale rows", () => {
  it("resets a FAILED / READY / SUPERSEDED row and refuses the others", async () => {
    const store = new InMemoryStore();
    const { view } = await store.createReviewView({
      projectId: 7, mergeRequestIid: 3, generation: 1, headSha: HEAD, baseSha: "b", startSha: "s", reviewTaskId: "r", status: "GENERATING",
    });
    expect(await resetReviewViewForRegenerate(store, view.id)).toBeUndefined();
    await store.updateReviewView(view.id, {
      status: "READY",
      viewTaskId: "t1",
      view: { schemaVersion: 1, batch: { title: "t", summary: "s" }, groups: [], units: [], evidence: [] },
      readyAt: new Date().toISOString(),
    });
    const reset = await resetReviewViewForRegenerate(store, view.id);
    expect(reset).toMatchObject({ status: "GENERATING" });
    expect(reset?.viewTaskId).toBeUndefined();
    expect(reset?.view).toBeUndefined();
    expect(reset?.readyAt).toBeUndefined();
  });

  it("settles a GENERATING row whose task already ended as FAILED", async () => {
    const store = new InMemoryStore();
    const review = await seedReview(store);
    const { view } = await store.createReviewView({
      projectId: 7, mergeRequestIid: 3, generation: 1, headSha: HEAD, baseSha: "b", startSha: "s", reviewTaskId: review.id, status: "GENERATING",
    });
    const created = await createReviewViewTask({ store, tasks: taskEnqueuePort({ store }), view, sourceTask: review, reviewTaskId: review.id, coldStart: false, dedupeNonce: "a", generationTrigger: "immediate" });
    if (!created.ok) throw new Error("setup");
    const bound = (await store.getReviewView(view.id))!;
    expect(await settleStaleGeneratingView(store, bound)).toMatchObject({ status: "GENERATING" });

    await store.updateTask(created.task.id, { status: "CANCELLED", errorMessage: "cancelled from console" });
    const settled = await settleStaleGeneratingView(store, bound);
    expect(settled.status).toBe("FAILED");
    expect(settled.statusReason).toContain("CANCELLED");
  });

  it("settles a row that never got a task once the grace period passed", async () => {
    const store = new InMemoryStore();
    const { view } = await store.createReviewView({
      projectId: 7, mergeRequestIid: 3, generation: 1, headSha: HEAD, baseSha: "b", startSha: "s", reviewTaskId: "r", status: "GENERATING",
    });
    const soon = new Date(new Date(view.updatedAt).getTime() + 1000);
    const late = new Date(new Date(view.updatedAt).getTime() + REVIEW_VIEW_ENQUEUE_GRACE_MS + 1000);
    expect((await settleStaleGeneratingView(store, view, soon)).status).toBe("GENERATING");
    expect((await settleStaleGeneratingView(store, view, late)).status).toBe("FAILED");
  });
});

describe("measureDiffScale", () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it("counts files and added + deleted lines, binary files as files only", () => {
    dir = mkdtempSync(path.join(tmpdir(), "review-view-scale-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
    git("init", "-q");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "t");
    writeFileSync(path.join(dir, "a.txt"), "1\n2\n3\n");
    git("add", ".");
    git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD");
    writeFileSync(path.join(dir, "a.txt"), "1\nchanged\n3\n4\n");
    writeFileSync(path.join(dir, "b.bin"), Buffer.from([0, 1, 2, 3, 0, 255]));
    git("add", ".");
    git("commit", "-qm", "head");
    const head = git("rev-parse", "HEAD");

    return expect(measureDiffScale(dir, base, head)).resolves.toEqual({ files: 2, changedLines: 3 });
  });
});

it("builds the console link from PUBLIC_BASE_URL", () => {
  expect(reviewViewPageUrl("https://agent.example/", "v 1")).toBe("https://agent.example/reviews/v%201");
});

describe("§20 generated on its first open", () => {
  const onOpen = async (store: InMemoryStore) => store.updateProjectSettings(PROJECT.id, { reviewViewTiming: "on_open" });

  it("creates a DEFERRED row that still links, and reports it deferred", async () => {
    const store = new InMemoryStore();
    const review = await seedReview(store);
    await onOpen(store);
    const entry = await ensureReviewViewEntry(review, parsedOutcome, deps(store));
    expect(entry).toMatchObject({ kind: "view", created: true, deferred: true, url: expect.stringContaining("/reviews/") });
    if (entry.kind !== "view") return;
    expect(entry.view).toMatchObject({ status: "DEFERRED", deferredAt: expect.any(String) });
    expect(entry.view.viewTaskId).toBeUndefined();
    // A report retry returns the same row, still deferred.
    expect(await ensureReviewViewEntry((await store.getTask(review.id))!, parsedOutcome, deps(store))).toMatchObject({ deferred: true, created: false });
  });

  it("generates at once (§20.11) once anyone opened a view of this round", async () => {
    const store = new InMemoryStore();
    await onOpen(store);
    const earlier = (await store.createReviewView({
      projectId: PROJECT.id, mergeRequestIid: MR.iid, generation: 1, headSha: "b".repeat(40), baseSha: "b", startSha: "s", reviewTaskId: "r0", status: "GENERATING",
    })).view;
    await store.updateReviewView(earlier.id, { viewTaskId: "view-task-r0" });
    await store.markReviewViewOpened(earlier.id, { at: new Date().toISOString() });
    const review = await seedReview(store, {}, { projectOptedIn: false });
    await store.updateProjectSettings(PROJECT.id, { reviewViewMode: "on" });
    const entry = await ensureReviewViewEntry(review, parsedOutcome, deps(store));
    expect(entry).toMatchObject({ kind: "view", deferred: false });
    if (entry.kind === "view") expect(entry.view.status).toBe("GENERATING");
  });

  it("starts on the first open: task first, then the row, once (§20.5)", async () => {
    const store = new InMemoryStore();
    const review = await seedReview(store);
    await onOpen(store);
    const entry = await ensureReviewViewEntry(review, parsedOutcome, deps(store));
    if (entry.kind !== "view") throw new Error("setup");
    const startDeps = { store, config: config(), tasks: taskEnqueuePort({ store }) };

    const [first, second] = await Promise.all([
      startDeferredReviewView(startDeps, entry.view.id, { userId: 5, username: "reader" }),
      startDeferredReviewView(startDeps, entry.view.id, { userId: 6, username: "other" }),
    ]);
    const kinds = [first.kind, second.kind].sort();
    expect(kinds).toEqual(["not_deferred", "started"]);
    const viewTasks = (await store.listTasks()).filter((task) => task.trigger === "MR_REVIEW_VIEW");
    expect(viewTasks.filter((task) => task.status === "PENDING")).toHaveLength(1);
    const view = (await store.getReviewView(entry.view.id))!;
    expect(view).toMatchObject({ status: "GENERATING", generationTrigger: "open", viewTaskId: viewTasks.find((task) => task.status === "PENDING")!.id });
    expect(view.firstOpenedAt).toEqual(expect.any(String));
    const payload = reviewViewTaskPayloadOf(viewTasks.find((task) => task.id === view.viewTaskId)!.payload);
    expect(payload).toMatchObject({ generationTrigger: "open", reviewTaskId: review.id, coldStart: false });
  });

  it("fails a deferred view on its first open when the routed runner environment does not support it (phase 2 2.0 E2b-2)", async () => {
    const store = new InMemoryStore();
    const review = await seedReview(store);
    await onOpen(store);
    const entry = await ensureReviewViewEntry(review, parsedOutcome, deps(store));
    if (entry.kind !== "view") throw new Error("setup");
    const tasks = taskEnqueuePort({ store, runnerSupport: async () => ({ status: "rejected", reason: RUNNER_REFUSAL }) });
    const result = await startDeferredReviewView({ store, config: config(), tasks }, entry.view.id, { userId: 5, username: "reader" });
    expect(result).toMatchObject({ kind: "refused", reason: RUNNER_REFUSAL, view: { status: "FAILED", statusReason: RUNNER_REFUSAL } });
    // An explicit unavailable state, not a view still waiting for an open; it comes back only through regenerate.
    expect(await store.getReviewView(entry.view.id)).toMatchObject({ status: "FAILED", statusReason: RUNNER_REFUSAL });
    expect((await store.listTasks()).filter((task) => task.trigger === "MR_REVIEW_VIEW")).toEqual([]);
  });

  it("re-enters after a crash between the task and the row: the next open binds the same task", async () => {
    const store = new InMemoryStore();
    const review = await seedReview(store);
    await onOpen(store);
    const entry = await ensureReviewViewEntry(review, parsedOutcome, deps(store));
    if (entry.kind !== "view") throw new Error("setup");
    const realUpdate = store.updateReviewView.bind(store);
    let failOnce = true;
    store.updateReviewView = async (...args) => {
      if (failOnce && args[1].status === "GENERATING") {
        failOnce = false;
        throw new Error("process died");
      }
      return realUpdate(...args);
    };
    await expect(startDeferredReviewView({ store, config: config(), tasks: taskEnqueuePort({ store }) }, entry.view.id, {})).rejects.toThrow("process died");
    expect((await store.getReviewView(entry.view.id))?.status).toBe("DEFERRED");
    const again = await startDeferredReviewView({ store, config: config(), tasks: taskEnqueuePort({ store }) }, entry.view.id, {});
    expect(again.kind).toBe("started");
    const viewTasks = (await store.listTasks()).filter((task) => task.trigger === "MR_REVIEW_VIEW");
    expect(viewTasks).toHaveLength(1);
    expect((await store.getReviewView(entry.view.id))?.viewTaskId).toBe(viewTasks[0]!.id);
  });

  it.each([
    ["the switch was turned off since", async (store: InMemoryStore) => store.updateProjectSettings(PROJECT.id, { reviewViewMode: "off" }), "disabled"],
    ["the review task is gone", async (store: InMemoryStore, reviewId: string) => {
      store.getTask = async (id: string) => (id === reviewId ? undefined : InMemoryStore.prototype.getTask.call(store, id));
    }, "review_task_unavailable"],
    ["the head moved on", async (store: InMemoryStore) => store.upsertMergeRequestLifecycle({
      projectId: PROJECT.id, mergeRequestIid: MR.iid, generation: 1, containerId: "c", workspacePath: "/w", headSha: "c".repeat(40), lastReviewedSha: "c".repeat(40), status: "OPEN",
    }), "stale"],
  ] as const)("does not start when %s", async (_label, arrange, block) => {
    const store = new InMemoryStore();
    const review = await seedReview(store);
    await onOpen(store);
    const entry = await ensureReviewViewEntry(review, parsedOutcome, deps(store));
    if (entry.kind !== "view") throw new Error("setup");
    await arrange(store, review.id);
    expect(await startDeferredReviewView({ store, config: config(), tasks: taskEnqueuePort({ store }) }, entry.view.id, {})).toMatchObject({ kind: "blocked", block });
    expect((await store.listTasks()).filter((task) => task.trigger === "MR_REVIEW_VIEW")).toHaveLength(0);
    expect((await store.getReviewView(entry.view.id))?.status).toBe("DEFERRED");
  });

  it("starts afresh when an earlier start's task ended without binding the row", async () => {
    const store = new InMemoryStore();
    const review = await seedReview(store);
    await onOpen(store);
    const entry = await ensureReviewViewEntry(review, parsedOutcome, deps(store));
    if (entry.kind !== "view") throw new Error("setup");
    const stale = await store.tryCreateTask(reviewViewTaskInput({
      view: entry.view, sourceTask: review, reviewTaskId: review.id, coldStart: false, dedupeNonce: `open:${review.id}`, generationTrigger: "open",
    }));
    await store.updateTask(stale.task.id, { status: "FAILED", completedAt: new Date().toISOString() });
    const started = await startDeferredReviewView({ store, config: config(), tasks: taskEnqueuePort({ store }) }, entry.view.id, {});
    expect(started.kind).toBe("started");
    if (started.kind !== "started") return;
    expect(started.task.id).not.toBe(stale.task.id);
    expect((await store.getReviewView(entry.view.id))?.viewTaskId).toBe(started.task.id);
  });

  it("starts afresh after two earlier starts both ended without binding the row", async () => {
    const store = new InMemoryStore();
    const review = await seedReview(store);
    await onOpen(store);
    const entry = await ensureReviewViewEntry(review, parsedOutcome, deps(store));
    if (entry.kind !== "view") throw new Error("setup");
    const failed = async (nonce: string) => {
      const task = await store.tryCreateTask(reviewViewTaskInput({
        view: entry.view, sourceTask: review, reviewTaskId: review.id, coldStart: false, dedupeNonce: nonce, generationTrigger: "open",
      }));
      await store.updateTask(task.task.id, { status: "FAILED", completedAt: new Date().toISOString() });
      return task.task.id;
    };
    const first = await failed(`open:${review.id}`);
    const second = await failed(`open:${review.id}:${first}`);
    const started = await startDeferredReviewView({ store, config: config(), tasks: taskEnqueuePort({ store }) }, entry.view.id, {});
    expect(started.kind).toBe("started");
    if (started.kind !== "started") return;
    expect([first, second]).not.toContain(started.task.id);
    expect((await store.getReviewView(entry.view.id))?.viewTaskId).toBe(started.task.id);
  });

  it("lets a newer review of the same head take over a DEFERRED row (§20.5)", async () => {
    const store = new InMemoryStore();
    const first = await seedReview(store);
    await onOpen(store);
    const entry = await ensureReviewViewEntry(first, parsedOutcome, deps(store));
    if (entry.kind !== "view") throw new Error("setup");
    const again = await store.createTask({
      trigger: "SLASH_REVIEW", project: PROJECT, mergeRequest: MR, agent: "codex", payload: {}, headSha: HEAD, generation: 1,
    });
    const done = await store.updateTask(again.id, { status: "COMPLETED", completedAt: new Date().toISOString(), workspacePath: "/w" });
    const taken = await ensureReviewViewEntry(done, parsedOutcome, deps(store));
    expect(taken).toMatchObject({ kind: "view", created: false, deferred: true });
    expect(await store.getReviewView(entry.view.id)).toMatchObject({ status: "DEFERRED", reviewTaskId: again.id });

    // Switched to immediate meanwhile: the takeover generates at once.
    await store.updateProjectSettings(PROJECT.id, { reviewViewTiming: "immediate" });
    const third = await store.updateTask((await store.createTask({
      trigger: "SLASH_REVIEW", project: PROJECT, mergeRequest: MR, agent: "codex", payload: {}, headSha: HEAD, generation: 1, dedupeSuffix: "third",
    })).id, { status: "COMPLETED", completedAt: new Date().toISOString(), workspacePath: "/w" });
    expect(await ensureReviewViewEntry(third, parsedOutcome, deps(store))).toMatchObject({ deferred: false });
    expect(await store.getReviewView(entry.view.id)).toMatchObject({ status: "GENERATING", reviewTaskId: third.id });
  });

  it("never lets an older review retrying its write-back take a DEFERRED row back, and drops the old discussion links", async () => {
    const store = new InMemoryStore();
    const first = await seedReview(store);
    await onOpen(store);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const later = await store.updateTask((await store.createTask({
      trigger: "SLASH_REVIEW", project: PROJECT, mergeRequest: MR, agent: "codex", payload: {}, headSha: HEAD, generation: 1,
    })).id, { status: "COMPLETED", completedAt: new Date().toISOString(), workspacePath: "/w" });
    // The later review is written back first; the first one's write-back is still retrying.
    const entry = await ensureReviewViewEntry(later, parsedOutcome, deps(store));
    if (entry.kind !== "view") throw new Error("setup");
    await store.updateReviewView(entry.view.id, { findingDiscussions: [{ findingIndex: 0, discussionId: "d-later" }] as never });
    expect(await ensureReviewViewEntry(first, parsedOutcome, deps(store))).toMatchObject({ kind: "view", created: false });
    expect(await store.getReviewView(entry.view.id)).toMatchObject({ status: "DEFERRED", reviewTaskId: later.id });

    // A genuinely newer review takes it over, without the previous review's links.
    await new Promise((resolve) => setTimeout(resolve, 5));
    const newest = await store.updateTask((await store.createTask({
      trigger: "SLASH_REVIEW", project: PROJECT, mergeRequest: MR, agent: "codex", payload: {}, headSha: HEAD, generation: 1, dedupeSuffix: "newest",
    })).id, { status: "COMPLETED", completedAt: new Date().toISOString(), workspacePath: "/w" });
    await ensureReviewViewEntry(newest, parsedOutcome, deps(store));
    const taken = await store.getReviewView(entry.view.id);
    expect(taken).toMatchObject({ status: "DEFERRED", reviewTaskId: newest.id });
    expect(taken?.findingDiscussions ?? null).toBeNull();
  });

  it("binds from the newer review when a same-head re-review takes the row over mid-start (§20.5)", async () => {
    const store = new InMemoryStore();
    const first = await seedReview(store);
    await onOpen(store);
    const entry = await ensureReviewViewEntry(first, parsedOutcome, deps(store));
    if (entry.kind !== "view") throw new Error("setup");
    const again = await store.updateTask((await store.createTask({
      trigger: "SLASH_REVIEW", project: PROJECT, mergeRequest: MR, agent: "codex", payload: {}, headSha: HEAD, generation: 1,
    })).id, { status: "COMPLETED", completedAt: new Date().toISOString(), workspacePath: "/w" });
    const realUpdate = store.updateReviewView.bind(store);
    let takeOver = true;
    store.updateReviewView = async (...args) => {
      if (takeOver && args[1].status === "GENERATING") {
        takeOver = false;
        await ensureReviewViewEntry(again, parsedOutcome, deps(store));
      }
      return realUpdate(...args);
    };

    const started = await startDeferredReviewView({ store, config: config(), tasks: taskEnqueuePort({ store }) }, entry.view.id, {});
    expect(started.kind).toBe("started");
    if (started.kind !== "started") return;
    expect(reviewViewTaskPayloadOf(started.task.payload)).toMatchObject({ reviewTaskId: again.id });
    expect(await store.getReviewView(entry.view.id)).toMatchObject({ status: "GENERATING", reviewTaskId: again.id, viewTaskId: started.task.id });
    const viewTasks = (await store.listTasks()).filter((task) => task.trigger === "MR_REVIEW_VIEW");
    expect(viewTasks.filter((task) => task.status === "PENDING")).toEqual([expect.objectContaining({ id: started.task.id })]);
  });

  it("never starts for the bot", async () => {
    const store = new InMemoryStore();
    const review = await seedReview(store);
    await onOpen(store);
    const entry = await ensureReviewViewEntry(review, parsedOutcome, deps(store));
    if (entry.kind !== "view") throw new Error("setup");
    const bot = config().botUsername;
    expect(await startDeferredReviewView({ store, config: config(), tasks: taskEnqueuePort({ store }) }, entry.view.id, { username: bot })).toMatchObject({ kind: "blocked", block: "bot" });
  });

  it("supersedes an older head's DEFERRED row when a newer one is written back", async () => {
    const store = new InMemoryStore();
    await onOpen(store);
    const older = (await store.createReviewView({
      projectId: PROJECT.id, mergeRequestIid: MR.iid, generation: 1, headSha: "d".repeat(40), baseSha: "b", startSha: "s", reviewTaskId: "r0", status: "DEFERRED",
    })).view;
    const review = await seedReview(store);
    await onOpen(store);
    const entry = await ensureReviewViewEntry(review, parsedOutcome, deps(store));
    if (entry.kind !== "view") throw new Error("setup");
    expect(await supersedeQueuedReviewViews(store, entry.view)).toBe(1);
    expect(await store.getReviewView(older.id)).toMatchObject({ status: "SUPERSEDED", statusReason: expect.stringContaining("未生成") });
    expect((await store.getReviewView(entry.view.id))?.status).toBe("DEFERRED");
  });
  it("closes a DEFERRED row whose MR closed while the write-back ran, after the close scan (§20.4)", async () => {
    const store = new InMemoryStore();
    const review = await seedReview(store);
    await onOpen(store);
    const realCreate = store.createReviewView.bind(store);
    store.createReviewView = async (...args) => {
      // The MR closes, and its close scan finishes, before the row is inserted.
      const closed = await store.closeMergeRequestLifecycle(PROJECT.id, MR.iid);
      await store.closeReviewViews({ projectId: PROJECT.id, mergeRequestIid: MR.iid, generation: 1, closedAt: closed?.closedAt ?? new Date().toISOString() });
      return realCreate(...args);
    };
    const entry = await ensureReviewViewEntry(review, parsedOutcome, deps(store));
    if (entry.kind !== "view") throw new Error("setup");
    expect(await store.getReviewView(entry.view.id)).toMatchObject({ status: "CLOSED", closedAt: expect.any(String) });
  });

  it("leaves the current head's DEFERRED row alone when an older head's row is inserted after it (§20.4)", async () => {
    const store = new InMemoryStore();
    const review = await seedReview(store);
    await onOpen(store);
    const newerHead = "e".repeat(40);
    const newer = (await store.createReviewView({
      projectId: PROJECT.id, mergeRequestIid: MR.iid, generation: 1, headSha: newerHead, baseSha: "b", startSha: "s", reviewTaskId: "r2", status: "DEFERRED",
    })).view;
    await new Promise((resolve) => setTimeout(resolve, 5));
    const entry = await ensureReviewViewEntry(review, parsedOutcome, deps(store));
    if (entry.kind !== "view") throw new Error("setup");
    // The push of the newer head lands on the lifecycle before the older write-back cleans up.
    await store.upsertMergeRequestLifecycle({
      projectId: PROJECT.id, mergeRequestIid: MR.iid, generation: 1, containerId: "c", workspacePath: "/w",
      headSha: newerHead, lastReviewedSha: newerHead, status: "OPEN",
    });
    expect(await supersedeQueuedReviewViews(store, entry.view)).toBe(0);
    expect((await store.getReviewView(newer.id))?.status).toBe("DEFERRED");
  });

  it("leaves a newer head's DEFERRED row alone when an older head's write-back runs late (§20.4)", async () => {
    const store = new InMemoryStore();
    const review = await seedReview(store);
    await onOpen(store);
    const entry = await ensureReviewViewEntry(review, parsedOutcome, deps(store));
    if (entry.kind !== "view") throw new Error("setup");
    await new Promise((resolve) => setTimeout(resolve, 5));
    const newer = (await store.createReviewView({
      projectId: PROJECT.id, mergeRequestIid: MR.iid, generation: 1, headSha: "e".repeat(40), baseSha: "b", startSha: "s", reviewTaskId: "r2", status: "DEFERRED",
    })).view;
    expect(await supersedeQueuedReviewViews(store, entry.view)).toBe(0);
    expect((await store.getReviewView(newer.id))?.status).toBe("DEFERRED");
  });
});
