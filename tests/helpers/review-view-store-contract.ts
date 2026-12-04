import { describe, expect, it } from "vitest";

import { DEFERRED_CLOSED_REASON, type CreateReviewViewInput, type TaskStore } from "../../apps/server/src/store.ts";
import type { DiffSnapshot, NormalizedReviewView, ValidationReport } from "../../packages/shared/src/index.ts";

/**
 * ReviewView persistence (docs/design/review-view-design.md §5), run against
 * every TaskStore implementation from `defineTaskStoreContract`.
 */
export function defineReviewViewStoreContract(
  withStore: (run: (store: TaskStore) => Promise<void>) => Promise<void>,
): void {
  describe("review views (§5)", () => {
    const input = (patch: Partial<CreateReviewViewInput> = {}): CreateReviewViewInput => ({
      projectId: 7,
      mergeRequestIid: 3,
      generation: 1,
      headSha: "head-a",
      baseSha: "base-a",
      startSha: "start-a",
      reviewTaskId: "review-1",
      status: "GENERATING",
      ...patch,
    });
    const diff: DiffSnapshot = { baseSha: "base-a", startSha: "start-a", headSha: "head-a", files: [], truncated: false };
    const content: NormalizedReviewView = {
      schemaVersion: 1,
      batch: { title: "标题", summary: "摘要" },
      groups: [],
      units: [],
      evidence: [],
    };
    const validation: ValidationReport = { fatal: [], repairs: [], warnings: [] };

    it("§19.3.2 keeps one comparison diff per (view, key): claimed once, written over, gone with the view", async () => {
      await withStore(async (store) => {
        const view = (await store.createReviewView(input())).view;
        const ends = { viewId: view.id, key: "range:a..b", fromSha: "a", toSha: "b" };
        expect(await store.getReviewViewDiff(view.id, ends.key)).toBeUndefined();
        const claimed = (await store.claimReviewViewDiff(ends))!;
        expect(claimed.created).toBe(true);
        expect(claimed.record).toMatchObject({ ...ends, status: "PENDING", error: null, diff: null, map: null });
        const again = (await store.claimReviewViewDiff(ends))!;
        expect(again.created).toBe(false);
        expect(again.record.status).toBe("PENDING");
        const map = { "f1.h1": [{ hunkId: "f1.h2", index: 0 }, null] };
        const ready = (await store.saveReviewViewDiff({ ...ends, status: "READY", diff, map }))!;
        expect(ready).toMatchObject({ status: "READY", diff, map, error: null });
        expect(await store.getReviewViewDiff(view.id, ends.key)).toMatchObject({ status: "READY", diff, map });
        const failed = (await store.saveReviewViewDiff({ ...ends, status: "FAILED", error: "boom" }))!;
        expect(failed).toMatchObject({ status: "FAILED", error: "boom", diff: null, map: null });
        await store.deleteReviewViewDiff(view.id, ends.key);
        expect(await store.getReviewViewDiff(view.id, ends.key)).toBeUndefined();
        // No view, no row.
        expect(await store.claimReviewViewDiff({ ...ends, viewId: "missing" })).toBeUndefined();
        expect(await store.saveReviewViewDiff({ ...ends, viewId: "missing", status: "PENDING" })).toBeUndefined();
      });
    });

    it("§19.3.4 keeps the viewer's partly seen hunks beside the rest of the state", async () => {
      await withStore(async (store) => {
        const view = (await store.createReviewView(input())).view;
        expect(await store.saveReviewViewViewerState(view.id, 42, { seenLines: { "f1.h1": [0, 2] } }))
          .toEqual({ viewedHunkIds: [], decidedUnitIds: [], fold: {}, seenLines: { "f1.h1": [0, 2] } });
        await store.saveReviewViewViewerState(view.id, 42, { viewedHunkIds: ["f2.h1"] });
        expect(await store.getReviewViewViewerState(view.id, 42))
          .toEqual({ viewedHunkIds: ["f2.h1"], decidedUnitIds: [], fold: {}, seenLines: { "f1.h1": [0, 2] } });
      });
    });

    it("§19.5.1 keeps the carry beside the state, and finds the user's latest state among views", async () => {
      await withStore(async (store) => {
        const v1 = (await store.createReviewView(input({ headSha: "h1" }))).view;
        const v2 = (await store.createReviewView(input({ headSha: "h2" }))).view;
        const carry = { fromViewId: v1.id, fromHeadSha: "h1", changedSinceSeen: ["f1.h2"], carried: 3 };
        expect((await store.saveReviewViewViewerState(v2.id, 42, { viewedHunkIds: ["f1.h1"], carry })).carry).toEqual(carry);
        // A later write without `carry` keeps it.
        await store.saveReviewViewViewerState(v2.id, 42, { viewedHunkIds: [] });
        expect((await store.getReviewViewViewerState(v2.id, 42))?.carry).toEqual(carry);
        expect(await store.latestReviewViewViewerState([v1.id], 42)).toBeUndefined();
        await new Promise((resolve) => setTimeout(resolve, 5));
        await store.saveReviewViewViewerState(v1.id, 42, { viewedHunkIds: ["f9.h9"] });
        await store.saveReviewViewViewerState(v1.id, 7, { viewedHunkIds: ["other"] });
        const latest = (await store.latestReviewViewViewerState([v1.id, v2.id], 42))!;
        expect(latest.viewId).toBe(v1.id);
        expect(latest.state.viewedHunkIds).toEqual(["f9.h9"]);
        expect(typeof latest.updatedAt).toBe("string");
        expect(await store.latestReviewViewViewerState([], 42)).toBeUndefined();
      });
    });

    it("creates once per (project, MR, generation, head) and returns the existing row afterwards", async () => {
      await withStore(async (store) => {
        const first = await store.createReviewView(input());
        expect(first.created).toBe(true);
        expect(first.view).toMatchObject({
          projectId: 7,
          mergeRequestIid: 3,
          generation: 1,
          headSha: "head-a",
          baseSha: "base-a",
          startSha: "start-a",
          reviewTaskId: "review-1",
          status: "GENERATING",
          schemaVersion: 1,
        });
        expect(first.view.viewTaskId).toBeUndefined();
        expect(first.view.diff).toBeUndefined();

        const again = await store.createReviewView(input({ reviewTaskId: "review-2", status: "SKIPPED" }));
        expect(again.created).toBe(false);
        expect(again.view.id).toBe(first.view.id);
        expect(again.view.reviewTaskId).toBe("review-1");
        expect(again.view.status).toBe("GENERATING");

        const otherHead = await store.createReviewView(input({ headSha: "head-b" }));
        const otherGeneration = await store.createReviewView(input({ generation: 2 }));
        expect(otherHead.created).toBe(true);
        expect(otherGeneration.created).toBe(true);
        expect(new Set([first.view.id, otherHead.view.id, otherGeneration.view.id]).size).toBe(3);
      });
    });

    it("stores a SKIPPED row with its reason and stats", async () => {
      await withStore(async (store) => {
        const stats = { units: 0, humanUnits: 0, hunks: 0, changedLines: 4000, evidence: 0, unverified: 0 };
        const { view } = await store.createReviewView(input({ status: "SKIPPED", statusReason: "too big", stats }));
        expect(await store.getReviewView(view.id)).toMatchObject({ status: "SKIPPED", statusReason: "too big", stats });
      });
    });

    it("round-trips JSON columns and clears them with null", async () => {
      await withStore(async (store) => {
        const { view } = await store.createReviewView(input());
        const findingDiscussions = [{ findingIndex: 0, discussionId: "d1", noteUrl: "https://gitlab/x#note_1" }];
        const updated = await store.updateReviewView(view.id, {
          status: "READY",
          viewTaskId: "view-task-1",
          diff,
          view: content,
          validation,
          findingDiscussions,
          stats: { units: 0, humanUnits: 0, hunks: 0, changedLines: 0, evidence: 0, unverified: 0, tokens: 12 },
          readyAt: "2026-11-05T00:00:00.000Z",
        });
        expect(updated).toMatchObject({ status: "READY", viewTaskId: "view-task-1", diff, view: content, validation, findingDiscussions });
        expect(updated?.readyAt).toBe("2026-11-05T00:00:00.000Z");
        expect(await store.getReviewView(view.id)).toMatchObject({ diff, view: content, validation, findingDiscussions });

        const cleared = await store.updateReviewView(view.id, {
          status: "GENERATING",
          view: null,
          validation: null,
          readyAt: null,
          statusReason: null,
        });
        expect(cleared?.view).toBeUndefined();
        expect(cleared?.validation).toBeUndefined();
        expect(cleared?.readyAt).toBeUndefined();
        expect(cleared?.diff).toEqual(diff);
      });
    });

    it("stores the §13.2 batch progress and clears it with null", async () => {
      await withStore(async (store) => {
        const { view } = await store.createReviewView(input());
        const progress = { phase: "units" as const, groupsDone: 3, groupsTotal: 8 };
        expect(await store.updateReviewView(view.id, { progress })).toMatchObject({ progress });
        expect((await store.getReviewView(view.id))?.progress).toEqual(progress);
        expect((await store.updateReviewView(view.id, { progress: null }))?.progress).toBeUndefined();
        expect((await store.getReviewView(view.id))?.progress).toBeUndefined();
      });
    });

    it("applies a patch only when the guard holds", async () => {
      await withStore(async (store) => {
        const { view } = await store.createReviewView(input());
        expect(await store.updateReviewView(view.id, { viewTaskId: "t1" }, { statuses: ["GENERATING"], viewTaskId: null }))
          .toMatchObject({ viewTaskId: "t1" });
        // A second attach loses: the row already has a view task.
        expect(await store.updateReviewView(view.id, { viewTaskId: "t2" }, { viewTaskId: null })).toBeUndefined();
        // Completion by a task that no longer owns the row is ignored.
        expect(await store.updateReviewView(view.id, { status: "READY" }, { statuses: ["GENERATING"], viewTaskId: "t2" }))
          .toBeUndefined();
        expect(await store.updateReviewView(view.id, { status: "READY" }, { statuses: ["GENERATING"], viewTaskId: "t1" }))
          .toMatchObject({ status: "READY" });
        expect(await store.updateReviewView(view.id, { status: "FAILED" }, { statuses: ["GENERATING"] })).toBeUndefined();
        expect((await store.getReviewView(view.id))?.status).toBe("READY");
        expect(await store.updateReviewView("missing", { status: "READY" })).toBeUndefined();
      });
    });

    it("returns the newest view of an MR, optionally within one generation", async () => {
      await withStore(async (store) => {
        const older = await store.createReviewView(input({ headSha: "h1" }));
        await new Promise((resolve) => setTimeout(resolve, 5));
        const newer = await store.createReviewView(input({ headSha: "h2" }));
        await new Promise((resolve) => setTimeout(resolve, 5));
        const nextGeneration = await store.createReviewView(input({ headSha: "h3", generation: 2 }));
        await store.createReviewView(input({ mergeRequestIid: 99, headSha: "h9" }));

        expect((await store.getLatestReviewView(7, 3, 1))?.id).toBe(newer.view.id);
        expect((await store.getLatestReviewView(7, 3))?.id).toBe(nextGeneration.view.id);
        expect((await store.getLatestReviewView(7, 3, 5))).toBeUndefined();
        expect(older.view.id).not.toBe(newer.view.id);
      });
    });

    it("stores the §16 baseline view id and clears it with null", async () => {
      await withStore(async (store) => {
        const { view } = await store.createReviewView(input());
        expect(view.baselineViewId).toBeUndefined();
        expect((await store.updateReviewView(view.id, { baselineViewId: "view-0" }))?.baselineViewId).toBe("view-0");
        expect((await store.getReviewView(view.id))?.baselineViewId).toBe("view-0");
        expect((await store.updateReviewView(view.id, { baselineViewId: null }))?.baselineViewId).toBeUndefined();
      });
    });

    it("stamps the first open once and lists open states without content (§20.8)", async () => {
      await withStore(async (store) => {
        const { view } = await store.createReviewView(input());
        const other = (await store.createReviewView(input({ headSha: "h-other" }))).view;
        expect(view.firstOpenedAt).toBeUndefined();
        expect(await store.markReviewViewOpened(view.id, { at: "2026-11-18T01:00:00.000Z", userId: 42 })).toBe(true);
        expect(await store.markReviewViewOpened(view.id, { at: "2026-11-18T02:00:00.000Z", userId: 43 })).toBe(false);
        expect(await store.markReviewViewOpened("missing", { at: "2026-11-18T02:00:00.000Z" })).toBe(false);
        const stamped = await store.getReviewView(view.id);
        expect(stamped?.firstOpenedAt).toBe("2026-11-18T01:00:00.000Z");
        expect(stamped?.firstOpenedByUserId).toBe(42);

        expect((await store.updateReviewView(other.id, { generationTrigger: "immediate", status: "SUPERSEDED" }))?.generationTrigger).toBe("immediate");
        const states = await store.listReviewViewOpenStates([view.id, other.id, other.id, "missing"]);
        expect(states.sort((a, b) => a.id.localeCompare(b.id))).toEqual(
          [
            { id: view.id, status: "GENERATING", firstOpenedAt: "2026-11-18T01:00:00.000Z" },
            { id: other.id, status: "SUPERSEDED", generationTrigger: "immediate" },
          ].sort((a, b) => a.id.localeCompare(b.id)),
        );
        expect(await store.listReviewViewOpenStates([])).toEqual([]);
      });
    });

    it("records the first open without touching updatedAt (§20.8: the enqueue grace period counts from it)", async () => {
      await withStore(async (store) => {
        const { view } = await store.createReviewView(input({ headSha: "grace" }));
        const before = (await store.getReviewView(view.id))!.updatedAt;
        await new Promise((resolve) => setTimeout(resolve, 5));
        expect(await store.markReviewViewOpened(view.id, { at: new Date().toISOString() })).toBe(true);
        expect((await store.getReviewView(view.id))?.updatedAt).toBe(before);
      });
    });

    it("keeps a tombstone with its open record while the MR's lifecycle exists, also in the same round (§20.8)", async () => {
      await withStore(async (store) => {
        await store.upsertMergeRequestLifecycle({ projectId: 7, mergeRequestIid: 3, containerId: "c", workspacePath: "/w", status: "OPEN", generation: 1 });
        const { view } = await store.createReviewView(input({ headSha: "closed-once" }));
        await store.updateReviewView(view.id, { status: "READY", view: content, generationTrigger: "immediate", viewTaskId: "t-1" });
        await store.markReviewViewOpened(view.id, { at: "2026-01-01T12:00:00.000Z", userId: 9 });
        await store.closeReviewViews({ projectId: 7, mergeRequestIid: 3, generation: 1, closedAt: "2026-01-02T00:00:00.000Z" });
        await store.closeMergeRequestLifecycle(7, 3);
        const cutoffs = {
          terminalTaskCompletedBefore: "2000-01-01T00:00:00.000Z",
          closedLifecycleClosedBefore: "2000-01-01T00:00:00.000Z",
          closedSessionExpiredBefore: "2000-01-01T00:00:00.000Z",
          promptTextCreatedBefore: "2000-01-01T00:00:00.000Z",
          maxLogsPerTask: 1000,
          closedReviewViewClosedBefore: "2026-06-01T00:00:00.000Z",
        };
        expect((await store.applyRetention(cutoffs)).reviewViewsExpired).toBe(1);
        expect(await store.listReviewViewOpenStates([view.id])).toEqual([
          { id: view.id, status: "EXPIRED", firstOpenedAt: "2026-01-01T12:00:00.000Z", generationTrigger: "immediate" },
        ]);
        // Gone with the lifecycle.
        await store.applyRetention({ ...cutoffs, closedLifecycleClosedBefore: "2100-01-01T00:00:00.000Z" });
        expect(await store.getReviewView(view.id)).toBeUndefined();
      });
    });

    it("lists a lifecycle's views newest first, by status and without one head (§16)", async () => {
      await withStore(async (store) => {
        const h1 = (await store.createReviewView(input({ headSha: "h1" }))).view;
        await store.updateReviewView(h1.id, { status: "READY" });
        await new Promise((resolve) => setTimeout(resolve, 5));
        const h2 = (await store.createReviewView(input({ headSha: "h2" }))).view;
        await new Promise((resolve) => setTimeout(resolve, 5));
        const h3 = (await store.createReviewView(input({ headSha: "h3" }))).view;
        await store.createReviewView(input({ headSha: "h4", generation: 2 }));
        await store.createReviewView(input({ headSha: "h5", mergeRequestIid: 99 }));

        const lifecycle = { projectId: 7, mergeRequestIid: 3, generation: 1 };
        expect((await store.listReviewViews(lifecycle)).map((view) => view.id)).toEqual([h3.id, h2.id, h1.id]);
        expect((await store.listReviewViews({ ...lifecycle, statuses: ["READY"] })).map((view) => view.id)).toEqual([h1.id]);
        expect((await store.listReviewViews({ ...lifecycle, statuses: ["GENERATING"], excludeHeadSha: "h3" })).map((view) => view.id))
          .toEqual([h2.id]);
        expect(await store.listReviewViews({ ...lifecycle, generation: 9 })).toEqual([]);
      });
    });

    it("supersedes READY views of other heads in the same generation only", async () => {
      await withStore(async (store) => {
        const oldReady = (await store.createReviewView(input({ headSha: "h1" }))).view;
        await store.updateReviewView(oldReady.id, { status: "READY" });
        const oldFailed = (await store.createReviewView(input({ headSha: "h2" }))).view;
        await store.updateReviewView(oldFailed.id, { status: "FAILED" });
        const otherGeneration = (await store.createReviewView(input({ headSha: "h1", generation: 2 }))).view;
        await store.updateReviewView(otherGeneration.id, { status: "READY" });
        const current = (await store.createReviewView(input({ headSha: "h3" }))).view;
        await store.updateReviewView(current.id, { status: "READY" });

        const changed = await store.supersedeReviewViews({
          projectId: 7,
          mergeRequestIid: 3,
          generation: 1,
          currentHeadSha: "h3",
          supersededAt: "2026-11-05T01:00:00.000Z",
        });
        expect(changed).toBe(1);
        expect(await store.getReviewView(oldReady.id)).toMatchObject({
          status: "SUPERSEDED",
          supersededAt: "2026-11-05T01:00:00.000Z",
        });
        expect((await store.getReviewView(oldFailed.id))?.status).toBe("FAILED");
        expect((await store.getReviewView(otherGeneration.id))?.status).toBe("READY");
        expect((await store.getReviewView(current.id))?.status).toBe("READY");
      });
    });

    it("closes every unfinished view of the generation and keeps content; SKIPPED only gets closedAt", async () => {
      await withStore(async (store) => {
        const statuses = ["GENERATING", "READY", "FAILED", "SUPERSEDED"] as const;
        const ids: string[] = [];
        for (const [index, status] of statuses.entries()) {
          const { view } = await store.createReviewView(input({ headSha: `h${index}` }));
          await store.updateReviewView(view.id, { status, view: content });
          ids.push(view.id);
        }
        const skipped = (await store.createReviewView(input({ headSha: "skip", status: "SKIPPED", statusReason: "big" }))).view;
        const otherGeneration = (await store.createReviewView(input({ headSha: "h0", generation: 2 }))).view;

        const closedAt = "2026-11-05T02:00:00.000Z";
        expect(await store.closeReviewViews({ projectId: 7, mergeRequestIid: 3, generation: 1, closedAt })).toBe(4);
        for (const id of ids) {
          expect(await store.getReviewView(id)).toMatchObject({ status: "CLOSED", closedAt, view: content });
        }
        expect(await store.getReviewView(skipped.id)).toMatchObject({ status: "SKIPPED", statusReason: "big", closedAt });
        expect(await store.getReviewView(otherGeneration.id)).toMatchObject({ status: "GENERATING" });
        expect((await store.getReviewView(otherGeneration.id))?.closedAt).toBeUndefined();
        // Idempotent.
        expect(await store.closeReviewViews({ projectId: 7, mergeRequestIid: 3, generation: 1, closedAt })).toBe(0);
      });
    });

    it("creates a DEFERRED row with deferredAt, closes it with its reason, and lists deferred rows (§20.4, §20.8)", async () => {
      await withStore(async (store) => {
        const { view } = await store.createReviewView(input({ headSha: "d1", status: "DEFERRED" }));
        expect(view).toMatchObject({ status: "DEFERRED", deferredAt: expect.any(String) });
        const other = (await store.createReviewView(input({ headSha: "d2", projectId: 8, status: "DEFERRED" }))).view;
        const plain = (await store.createReviewView(input({ headSha: "g1" }))).view;
        expect(plain.deferredAt).toBeUndefined();

        const all = await store.listDeferredReviewViews({ since: "2000-01-01T00:00:00.000Z" });
        expect(all.map((row) => row.id).sort()).toEqual([view.id, other.id].sort());
        expect(await store.listDeferredReviewViews({ since: "2000-01-01T00:00:00.000Z", projectId: 7 })).toEqual([
          { id: view.id, projectId: 7, reviewTaskId: view.reviewTaskId, status: "DEFERRED", deferredAt: view.deferredAt },
        ]);
        expect(await store.listDeferredReviewViews({ since: "2999-01-01T00:00:00.000Z" })).toEqual([]);

        expect(await store.closeReviewViews({ projectId: 7, mergeRequestIid: 3, generation: 1, closedAt: "2026-11-18T00:00:00.000Z" })).toBe(2);
        expect(await store.getReviewView(view.id)).toMatchObject({ status: "CLOSED", statusReason: DEFERRED_CLOSED_REASON, deferredAt: view.deferredAt });
        expect((await store.getReviewView(plain.id))?.statusReason).toBeUndefined();
      });
    });

    it("tells whether any view of a lifecycle round was opened (§20.11)", async () => {
      await withStore(async (store) => {
        const round = { projectId: 7, mergeRequestIid: 3, generation: 1 };
        const { view } = await store.createReviewView(input({ headSha: "o1" }));
        await store.updateReviewView(view.id, { viewTaskId: "view-task-o1" });
        await store.createReviewView(input({ headSha: "o2", generation: 2 }));
        // Opened, but never generated (the link only said 「已关闭」): not an open that counts.
        const { view: notGenerated } = await store.createReviewView(input({ headSha: "o3", status: "DEFERRED" }));
        await store.markReviewViewOpened(notGenerated.id, { at: "2026-11-18T00:00:00.000Z" });
        expect(await store.anyReviewViewOpened(round)).toBe(false);
        await store.markReviewViewOpened(view.id, { at: "2026-11-18T00:00:00.000Z" });
        expect(await store.anyReviewViewOpened(round)).toBe(true);
        expect(await store.anyReviewViewOpened({ ...round, generation: 2 })).toBe(false);
      });
    });

    it("retention keeps a review task while a DEFERRED or GENERATING view still needs it (§20.5)", async () => {
      await withStore(async (store) => {
        const project = { id: 7, pathWithNamespace: "g/p" };
        const mergeRequest = { iid: 3, sourceBranch: "f", targetBranch: "main" };
        const held = await store.createTask({ trigger: "MR_ASSIGNED_REVIEW", project, mergeRequest, agent: "codex", payload: {}, headSha: "h-held" });
        const free = await store.createTask({ trigger: "MR_ASSIGNED_REVIEW", project, mergeRequest, agent: "codex", payload: {}, headSha: "h-free" });
        for (const task of [held, free]) {
          await store.updateTask(task.id, { status: "COMPLETED", completedAt: "2026-01-01T00:00:00.000Z" });
        }
        const generating = await store.createTask({ trigger: "MR_ASSIGNED_REVIEW", project, mergeRequest, agent: "codex", payload: {}, headSha: "h-gen" });
        await store.updateTask(generating.id, { status: "COMPLETED", completedAt: "2026-01-01T00:00:00.000Z" });
        await store.createReviewView(input({ headSha: "h-held", reviewTaskId: held.id, status: "DEFERRED" }));
        await store.createReviewView(input({ headSha: "h-gen", reviewTaskId: generating.id }));
        const freeView = (await store.createReviewView(input({ headSha: "h-free", reviewTaskId: free.id }))).view;
        await store.updateReviewView(freeView.id, { status: "READY" });
        await store.applyRetention({
          terminalTaskCompletedBefore: "2026-06-01T00:00:00.000Z",
          closedLifecycleClosedBefore: "2000-01-01T00:00:00.000Z",
          closedSessionExpiredBefore: "2000-01-01T00:00:00.000Z",
          promptTextCreatedBefore: "2000-01-01T00:00:00.000Z",
          maxLogsPerTask: 1000,
        });
        expect(await store.getTask(held.id)).toBeDefined();
        expect(await store.getTask(generating.id)).toBeDefined();
        expect(await store.getTask(free.id)).toBeUndefined();
      });
    });

    it("retention deletes CLOSED and SKIPPED rows whose closedAt aged out", async () => {
      await withStore(async (store) => {
        const old = (await store.createReviewView(input({ headSha: "old" }))).view;
        const skipped = (await store.createReviewView(input({ headSha: "skip", status: "SKIPPED" }))).view;
        await store.closeReviewViews({ projectId: 7, mergeRequestIid: 3, generation: 1, closedAt: "2026-01-01T00:00:00.000Z" });
        const recent = (await store.createReviewView(input({ headSha: "recent", generation: 2 }))).view;
        await store.closeReviewViews({ projectId: 7, mergeRequestIid: 3, generation: 2, closedAt: "2026-11-01T00:00:00.000Z" });
        const open = (await store.createReviewView(input({ headSha: "open", generation: 3 }))).view;

        const cutoffs = {
          terminalTaskCompletedBefore: "2000-01-01T00:00:00.000Z",
          closedLifecycleClosedBefore: "2000-01-01T00:00:00.000Z",
          closedSessionExpiredBefore: "2000-01-01T00:00:00.000Z",
          promptTextCreatedBefore: "2000-01-01T00:00:00.000Z",
          maxLogsPerTask: 1000,
        };
        const withoutCutoff = await store.applyRetention(cutoffs);
        expect(withoutCutoff.reviewViewsDeleted ?? 0).toBe(0);
        expect(await store.getReviewView(old.id)).toBeDefined();

        const result = await store.applyRetention({ ...cutoffs, closedReviewViewClosedBefore: "2026-06-01T00:00:00.000Z" });
        expect(result.reviewViewsDeleted).toBe(2);
        expect(await store.getReviewView(old.id)).toBeUndefined();
        expect(await store.getReviewView(skipped.id)).toBeUndefined();
        expect(await store.getReviewView(recent.id)).toBeDefined();
        expect(await store.getReviewView(open.id)).toBeDefined();
      });
    });

    it("retention leaves a tombstone for aged-out views of an older generation (§18.3.1)", async () => {
      await withStore(async (store) => {
        const cutoffs = {
          terminalTaskCompletedBefore: "2000-01-01T00:00:00.000Z",
          closedLifecycleClosedBefore: "2000-01-01T00:00:00.000Z",
          closedSessionExpiredBefore: "2000-01-01T00:00:00.000Z",
          promptTextCreatedBefore: "2000-01-01T00:00:00.000Z",
          maxLogsPerTask: 1000,
          closedReviewViewClosedBefore: "2026-06-01T00:00:00.000Z",
        };
        const v1 = (await store.createReviewView(input({ headSha: "g1-a" }))).view;
        await store.updateReviewView(v1.id, { status: "READY", diff, view: content, validation, stats: { units: 4, humanUnits: 1, hunks: 3, changedLines: 9, evidence: 2, unverified: 0, tokens: 100 }, readyAt: "2026-01-01T00:00:00.000Z" });
        const v2 = (await store.createReviewView(input({ headSha: "g1-b" }))).view;
        await store.updateReviewView(v2.id, { status: "READY", diff, view: content, validation });
        await store.saveReviewViewViewerState(v1.id, 42, { viewedHunkIds: ["h1"] });
        await store.saveReviewViewDiff({ viewId: v1.id, key: "range:a..b", fromSha: "a", toSha: "b", status: "READY", diff, map: {} });
        const comparison = (await store.createReviewViewComparison({ projectId: 7, mergeRequestIid: 3, fromViewId: v1.id, toViewId: v2.id, kind: "manual", status: "GENERATING" })).comparison;
        await store.closeReviewViews({ projectId: 7, mergeRequestIid: 3, generation: 1, closedAt: "2026-01-02T00:00:00.000Z" });
        // The MR was reopened: its lifecycle is on generation 2 now.
        await store.upsertMergeRequestLifecycle({ projectId: 7, mergeRequestIid: 3, containerId: "c", workspacePath: "/w", status: "OPEN", generation: 2 });
        const current = (await store.createReviewView(input({ headSha: "g2-a", generation: 2 }))).view;
        // Another MR without a lifecycle: deleted as before.
        const other = (await store.createReviewView(input({ mergeRequestIid: 4, headSha: "x" }))).view;
        await store.closeReviewViews({ projectId: 7, mergeRequestIid: 4, generation: 1, closedAt: "2026-01-02T00:00:00.000Z" });

        const result = await store.applyRetention(cutoffs);
        expect(result.reviewViewsExpired).toBe(2);
        expect(result.reviewViewsDeleted).toBe(1);
        const tomb = await store.getReviewView(v1.id);
        expect(tomb).toMatchObject({ status: "EXPIRED", generation: 1, headSha: "g1-a", readyAt: "2026-01-01T00:00:00.000Z", closedAt: "2026-01-02T00:00:00.000Z" });
        expect(tomb?.stats?.units).toBe(4);
        expect(tomb?.diff).toBeUndefined();
        expect(tomb?.view).toBeUndefined();
        expect(tomb?.validation).toBeUndefined();
        expect(await store.getReviewViewViewerState(v1.id, 42)).toBeUndefined();
        // §19.3.2: a tombstone keeps no comparison diffs.
        expect(await store.getReviewViewDiff(v1.id, "range:a..b")).toBeUndefined();
        expect(await store.getReviewViewComparison(comparison.id)).toBeUndefined();
        expect((await store.getReviewView(v2.id))?.status).toBe("EXPIRED");
        expect(await store.getReviewView(current.id)).toBeDefined();
        expect(await store.getReviewView(other.id)).toBeUndefined();
        const all = await store.listReviewViews({ projectId: 7, mergeRequestIid: 3, generation: "all" });
        expect(all.map((view) => view.id).sort()).toEqual([v1.id, v2.id, current.id].sort());

        // A second sweep leaves the tombstones alone…
        const again = await store.applyRetention(cutoffs);
        expect(again.reviewViewsExpired ?? 0).toBe(0);
        expect(again.reviewViewsDeleted ?? 0).toBe(0);
        // …until the lifecycle itself is gone.
        await store.closeMergeRequestLifecycle(7, 3);
        const gone = await store.applyRetention({ ...cutoffs, closedLifecycleClosedBefore: "2100-01-01T00:00:00.000Z" });
        expect(gone.closedLifecyclesDeleted).toBe(1);
        expect(await store.getReviewView(v1.id)).toBeUndefined();
        expect(await store.getReviewView(v2.id)).toBeUndefined();
        expect(await store.getReviewView(current.id)).toBeDefined();
      });
    });

    describe("comparisons (§15.3)", () => {
      const comparisonOf = (fromViewId: string, toViewId: string, kind: "auto" | "manual" = "manual") => ({
        projectId: 7,
        mergeRequestIid: 3,
        fromViewId,
        toViewId,
        kind,
        status: "GENERATING" as const,
      });

      it("creates once per (from, to, kind), then returns the existing row", async () => {
        await withStore(async (store) => {
          const from = (await store.createReviewView(input({ headSha: "v1" }))).view;
          const to = (await store.createReviewView(input({ headSha: "v2" }))).view;
          const first = await store.createReviewViewComparison({ ...comparisonOf(from.id, to.id), triggeredByUserId: 42 });
          expect(first.created).toBe(true);
          expect(first.comparison).toMatchObject({
            projectId: 7,
            mergeRequestIid: 3,
            fromViewId: from.id,
            toViewId: to.id,
            kind: "manual",
            status: "GENERATING",
            triggeredByUserId: 42,
          });
          expect(first.comparison.taskId).toBeUndefined();
          expect(first.comparison.tokens).toBeUndefined();

          const again = await store.createReviewViewComparison({ ...comparisonOf(from.id, to.id), triggeredByUserId: 43 });
          expect(again.created).toBe(false);
          expect(again.comparison.id).toBe(first.comparison.id);
          expect(again.comparison.triggeredByUserId).toBe(42);
          // The other kind of the same pair is a row of its own.
          const auto = await store.createReviewViewComparison(comparisonOf(from.id, to.id, "auto"));
          expect(auto.created).toBe(true);
          expect(await store.findReviewViewComparison(from.id, to.id, "auto")).toMatchObject({ id: auto.comparison.id });
          expect(await store.findReviewViewComparison(to.id, from.id, "manual")).toBeUndefined();
        });
      });

      it("updates under a status / task guard and round-trips JSON, clearing it with null", async () => {
        await withStore(async (store) => {
          const from = (await store.createReviewView(input({ headSha: "v1" }))).view;
          const to = (await store.createReviewView(input({ headSha: "v2" }))).view;
          const { comparison } = await store.createReviewViewComparison(comparisonOf(from.id, to.id));
          expect(await store.updateReviewViewComparison(comparison.id, { taskId: "t1" }, { taskId: "other" })).toBeUndefined();
          const bound = await store.updateReviewViewComparison(comparison.id, { taskId: "t1" }, { statuses: ["GENERATING"], taskId: null });
          expect(bound?.taskId).toBe("t1");
          const content = { summary: "说明", items: [], evidence: [] };
          const ready = await store.updateReviewViewComparison(comparison.id, {
            status: "READY",
            tokens: 1234,
            content,
            validation,
            readyAt: "2026-11-10T00:00:00.000Z",
          }, { statuses: ["GENERATING"], taskId: "t1" });
          expect(ready).toMatchObject({ status: "READY", tokens: 1234, content, validation, readyAt: "2026-11-10T00:00:00.000Z" });
          const cleared = await store.updateReviewViewComparison(comparison.id, {
            status: "GENERATING",
            tokens: null,
            content: null,
            validation: null,
            readyAt: null,
            taskId: null,
          });
          expect(cleared?.content).toBeUndefined();
          expect(cleared?.tokens).toBeUndefined();
          expect(cleared?.readyAt).toBeUndefined();
          expect(cleared?.taskId).toBeUndefined();
        });
      });

      it("lists newest first, filtered, with tokens only when asked", async () => {
        await withStore(async (store) => {
          const v1 = (await store.createReviewView(input({ headSha: "v1" }))).view;
          const v2 = (await store.createReviewView(input({ headSha: "v2" }))).view;
          const v3 = (await store.createReviewView(input({ headSha: "v3" }))).view;
          const a = (await store.createReviewViewComparison(comparisonOf(v1.id, v2.id))).comparison;
          await new Promise((resolve) => setTimeout(resolve, 5));
          const b = (await store.createReviewViewComparison(comparisonOf(v1.id, v3.id))).comparison;
          await new Promise((resolve) => setTimeout(resolve, 5));
          const c = (await store.createReviewViewComparison(comparisonOf(v2.id, v3.id, "auto"))).comparison;
          await store.updateReviewViewComparison(a.id, { status: "READY", tokens: 10 });
          await store.updateReviewViewComparison(b.id, { status: "READY" });

          expect((await store.listReviewViewComparisons({ projectId: 7 })).map((row) => row.id)).toEqual([c.id, b.id, a.id]);
          expect((await store.listReviewViewComparisons({ projectId: 7, kind: "manual", withTokens: true })).map((row) => row.id)).toEqual([a.id]);
          expect((await store.listReviewViewComparisons({ toViewId: v3.id, kind: "auto", limit: 1 })).map((row) => row.id)).toEqual([c.id]);
          expect((await store.listReviewViewComparisons({ projectId: 7, statuses: ["READY"], limit: 1 })).map((row) => row.id)).toEqual([b.id]);
          expect(await store.listReviewViewComparisons({ projectId: 8 })).toEqual([]);
        });
      });

      it("closes with the newer view's generation and is deleted with either view", async () => {
        await withStore(async (store) => {
          const v1 = (await store.createReviewView(input({ headSha: "v1" }))).view;
          const v2 = (await store.createReviewView(input({ headSha: "v2" }))).view;
          const next = (await store.createReviewView(input({ headSha: "n1", generation: 2 }))).view;
          const next2 = (await store.createReviewView(input({ headSha: "n2", generation: 2 }))).view;
          const closing = (await store.createReviewViewComparison(comparisonOf(v1.id, v2.id))).comparison;
          const other = (await store.createReviewViewComparison(comparisonOf(next.id, next2.id))).comparison;
          const closedAt = "2026-01-01T00:00:00.000Z";
          await store.closeReviewViews({ projectId: 7, mergeRequestIid: 3, generation: 1, closedAt });
          expect(await store.getReviewViewComparison(closing.id)).toMatchObject({ status: "CLOSED", closedAt });
          expect((await store.getReviewViewComparison(other.id))?.status).toBe("GENERATING");

          await store.applyRetention({
            terminalTaskCompletedBefore: "2000-01-01T00:00:00.000Z",
            closedLifecycleClosedBefore: "2000-01-01T00:00:00.000Z",
            closedSessionExpiredBefore: "2000-01-01T00:00:00.000Z",
            promptTextCreatedBefore: "2000-01-01T00:00:00.000Z",
            maxLogsPerTask: 1000,
            closedReviewViewClosedBefore: "2026-06-01T00:00:00.000Z",
          });
          expect(await store.getReviewView(v1.id)).toBeUndefined();
          expect(await store.getReviewViewComparison(closing.id)).toBeUndefined();
          expect(await store.getReviewViewComparison(other.id)).toBeDefined();
        });
      });
    });

    it("has no viewer state until one is written", async () => {
      await withStore(async (store) => {
        const { view } = await store.createReviewView(input());
        expect(await store.getReviewViewViewerState(view.id, 42)).toBeUndefined();
      });
    });
  });
}
