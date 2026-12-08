import { describe, expect, it } from "vitest";

import { taskEnqueuePort } from "../../apps/server/src/module-ports.ts";
import { createReviewViewHoverPrewarmTask, REVIEW_VIEW_HOVER_PAYLOAD_KEY } from "../../apps/server/src/modules/review-view/hover-task.ts";
import type { CreateTaskInput, SaveReviewViewHoverInput, TaskStore } from "../../apps/server/src/store.ts";
import type { DiffSnapshot, ReviewViewHoverFile } from "../../packages/shared/src/index.ts";

/**
 * Hover index persistence (docs/design/review-view-design.md §18.8.3), run
 * against every TaskStore implementation from `defineTaskStoreContract`.
 */
export function defineReviewViewHoverStoreContract(
  withStore: (run: (store: TaskStore) => Promise<void>) => Promise<void>,
): void {
  describe("review view hover index (§18.8.3)", () => {
    const createView = async (store: TaskStore, headSha = "head-a") =>
      (await store.createReviewView({
        projectId: 7,
        mergeRequestIid: 3,
        generation: 1,
        headSha,
        baseSha: "base-a",
        startSha: "start-a",
        reviewTaskId: "review-1",
        status: "GENERATING",
      })).view;

    const fileA: ReviewViewHoverFile = {
      tokens: [{ line: 3, col: 7, len: 5, hover: "const count: Ref<number>", def: { path: "src/a.ts", line: 3, fileId: "f-a" } }],
      diagnostics: [{ line: 4, col: 1, len: 2, severity: "error", code: "TS2345", message: "不能赋值", source: "tsc" }],
    };
    const fileB: ReviewViewHoverFile = { tokens: [], diagnostics: [], truncated: true };

    const summaryInput = (patch: Partial<SaveReviewViewHoverInput["summary"]> = {}): SaveReviewViewHoverInput["summary"] => ({
      status: "ready",
      source: { ts: { tool: "typescript", version: "5.9.3" } },
      headSha: "head-a",
      newDiagnostics: 1,
      newDiagnosticsOutsideDiff: 0,
      diagnostics: [{ ...fileA.diagnostics[0]!, fileId: "f-a", path: "src/a.ts" }],
      outsideDiffDiagnostics: [],
      unindexedFiles: [{ fileId: "f-c", path: "README.md", reason: "不支持的语言" }],
      indexedFileIds: ["f-a", "f-b"],
      ...patch,
    });

    it("reuses a legacy completed dependency prewarm on review retry and allows a new head", async () => {
      await withStore(async (store) => {
        const reviewInput = {
          trigger: "MR_ASSIGNED_REVIEW",
          project: { id: 7, pathWithNamespace: "example/project" },
          mergeRequest: { iid: 3, title: "Example change", sourceBranch: "feature", targetBranch: "main" },
          agent: "codex",
          payload: {},
          headSha: "a".repeat(40),
          generation: 1,
        } satisfies CreateTaskInput;
        const review = await store.createTask(reviewInput);
        const baseSha = "c".repeat(40);
        const startSha = baseSha;
        const legacyPrewarm = await store.createTask({
          ...reviewInput,
          trigger: "MR_REVIEW_VIEW_HOVER",
          payload: { [REVIEW_VIEW_HOVER_PAYLOAD_KEY]: { reviewTaskId: review.id, prewarm: { baseSha, startSha } } },
          lastReviewedSha: review.headSha,
          dedupeSuffix: "prewarm",
        });
        await store.updateTask(legacyPrewarm.id, { status: "COMPLETED", completedAt: new Date().toISOString() });

        const tasks = taskEnqueuePort({ store });
        expect(await createReviewViewHoverPrewarmTask({ tasks, review, baseSha, startSha })).toBeUndefined();

        const nextHead = "b".repeat(40);
        const nextReview = await store.createTask({ ...reviewInput, headSha: nextHead });
        const nextInput = { tasks, review: nextReview, baseSha, startSha };
        const attempts = await Promise.all([
          createReviewViewHoverPrewarmTask(nextInput),
          createReviewViewHoverPrewarmTask(nextInput),
        ]);
        const created = attempts.filter(task => task !== undefined);
        expect(created).toHaveLength(1);
        expect(created[0]).toMatchObject({ headSha: nextHead, status: "PENDING" });
        expect(created[0]?.id).not.toBe(legacyPrewarm.id);

        const prewarms = (await store.listTasks()).filter(task => task.trigger === "MR_REVIEW_VIEW_HOVER");
        expect(prewarms.map(task => task.id).sort()).toEqual([legacyPrewarm.id, created[0]!.id].sort());
      });
    });

    it("has nothing for a view until an index is saved", async () => {
      await withStore(async (store) => {
        const view = await createView(store);
        expect(await store.getReviewViewHoverSummary(view.id)).toBeUndefined();
        expect(await store.getReviewViewHoverFile(view.id, "f-a")).toBeUndefined();
      });
    });

    it("saves the summary and the file slices, read back one file at a time", async () => {
      await withStore(async (store) => {
        const view = await createView(store);
        await store.saveReviewViewHover(view.id, {
          status: "ready",
          summary: summaryInput(),
          files: { "f-a": fileA, "f-b": fileB },
        });
        const summary = await store.getReviewViewHoverSummary(view.id);
        expect(summary).toMatchObject({ ...summaryInput(), status: "ready" });
        expect(Number.isNaN(Date.parse(summary!.updatedAt))).toBe(false);
        expect(await store.getReviewViewHoverFile(view.id, "f-a")).toEqual(fileA);
        expect(await store.getReviewViewHoverFile(view.id, "f-b")).toEqual(fileB);
        expect(await store.getReviewViewHoverFile(view.id, "f-c")).toBeUndefined();
      });
    });

    it("only lets the expected view producer write or remove its index", async () => {
      await withStore(async (store) => {
        const view = await createView(store);
        const old = { status: "partial" as const, summary: summaryInput({ status: "partial" }), files: { "f-a": fileA } };
        expect(await store.saveReviewViewHover(view.id, old, null)).toBe(true);
        await store.deleteReviewViewHover(view.id, null);
        expect(await store.getReviewViewHoverSummary(view.id)).toBeUndefined();
        await store.updateReviewView(view.id, { viewTaskId: "previous-producer" });
        expect(await store.saveReviewViewHover(view.id, old, "previous-producer")).toBe(true);
        await store.updateReviewView(view.id, { viewTaskId: "current-producer" });
        const current = { status: "ready" as const, summary: summaryInput({ indexedFileIds: ["f-b"] }), files: { "f-b": fileB } };
        expect(await store.saveReviewViewHover(view.id, current, "current-producer")).toBe(true);
        expect(await store.saveReviewViewHover(view.id, old, "previous-producer")).toBe(false);
        await store.deleteReviewViewHover(view.id, "previous-producer");
        expect(await store.saveReviewViewHover(view.id, old, null)).toBe(false);
        await store.deleteReviewViewHover(view.id, null);
        expect(await store.getReviewViewHoverSummary(view.id)).toMatchObject({ status: "ready", indexedFileIds: ["f-b"] });
        expect(await store.getReviewViewHoverFile(view.id, "f-a")).toBeUndefined();
        expect(await store.getReviewViewHoverFile(view.id, "f-b")).toEqual(fileB);
        await store.deleteReviewViewHover(view.id, "current-producer");
        expect(await store.getReviewViewHoverSummary(view.id)).toBeUndefined();
      });
    });

    it("replaces the files whole when given and keeps them when not", async () => {
      await withStore(async (store) => {
        const view = await createView(store);
        await store.saveReviewViewHover(view.id, { status: "pending", summary: summaryInput({ status: "pending" }), files: {} });
        expect(await store.getReviewViewHoverSummary(view.id)).toMatchObject({ status: "pending" });

        await store.saveReviewViewHover(view.id, {
          status: "ready",
          summary: summaryInput(),
          files: { "f-a": fileA, "f-b": fileB },
        });
        await store.saveReviewViewHover(view.id, {
          status: "partial",
          summary: summaryInput({ status: "partial", reason: "超时", indexedFileIds: ["f-b"] }),
          files: { "f-b": { ...fileB, truncated: false } },
        });
        expect(await store.getReviewViewHoverSummary(view.id)).toMatchObject({ status: "partial", reason: "超时", indexedFileIds: ["f-b"] });
        expect(await store.getReviewViewHoverFile(view.id, "f-a")).toBeUndefined();
        expect(await store.getReviewViewHoverFile(view.id, "f-b")).toEqual({ ...fileB, truncated: false });

        // Summary-only update: slices stay.
        await store.saveReviewViewHover(view.id, { status: "unavailable", summary: summaryInput({ status: "unavailable", reason: "依赖安装失败" }) });
        expect(await store.getReviewViewHoverSummary(view.id)).toMatchObject({ status: "unavailable", reason: "依赖安装失败" });
        expect(await store.getReviewViewHoverFile(view.id, "f-b")).toEqual({ ...fileB, truncated: false });
      });
    });

    it("§18.8.14 stores the dependency snippets with the slices: read by key, replaced and cleared with them, kept on a summary-only save", async () => {
      await withStore(async (store) => {
        const view = await createView(store);
        const snippet = { start: 12, lines: ["/** Debounces. */", "export declare function debounce<T>(fn: T, wait?: number): T;"] };
        expect(await store.getReviewViewHoverSnippet(view.id, "lodash-es@4.17.21/debounce.d.ts:13")).toBeUndefined();
        await store.saveReviewViewHover(view.id, {
          status: "ready",
          summary: summaryInput(),
          files: { "f-a": fileA },
          snippets: { "lodash-es@4.17.21/debounce.d.ts:13": snippet, "vue@3.5.0/x.d.ts:1": { start: 1, lines: ["type X = 1;"], truncated: true } },
        });
        expect(await store.getReviewViewHoverSnippet(view.id, "lodash-es@4.17.21/debounce.d.ts:13")).toEqual(snippet);
        expect(await store.getReviewViewHoverSnippet(view.id, "vue@3.5.0/x.d.ts:1")).toEqual({ start: 1, lines: ["type X = 1;"], truncated: true });
        expect(await store.getReviewViewHoverSnippet(view.id, "missing")).toBeUndefined();
        expect(await store.getReviewViewHoverSnippet(view.id, "constructor")).toBeUndefined();
        expect(await store.getReviewViewHoverSnippet("other-view", "vue@3.5.0/x.d.ts:1")).toBeUndefined();

        // Summary-only update: snippets stay, like the slices.
        await store.saveReviewViewHover(view.id, { status: "partial", summary: summaryInput({ status: "partial", reason: "x" }) });
        expect(await store.getReviewViewHoverSnippet(view.id, "lodash-es@4.17.21/debounce.d.ts:13")).toEqual(snippet);

        // Slices replaced with new snippets: the old keys are gone.
        await store.saveReviewViewHover(view.id, { status: "ready", summary: summaryInput(), files: { "f-a": fileA }, snippets: { k2: { start: 3, lines: ["b"] } } });
        expect(await store.getReviewViewHoverSnippet(view.id, "lodash-es@4.17.21/debounce.d.ts:13")).toBeUndefined();
        expect(await store.getReviewViewHoverSnippet(view.id, "k2")).toEqual({ start: 3, lines: ["b"] });

        // Slices replaced without snippets: cleared.
        await store.saveReviewViewHover(view.id, { status: "ready", summary: summaryInput(), files: { "f-a": fileA } });
        expect(await store.getReviewViewHoverSnippet(view.id, "k2")).toBeUndefined();

        // They go with the row.
        await store.saveReviewViewHover(view.id, { status: "ready", summary: summaryInput(), files: {}, snippets: { k3: { start: 1, lines: ["c"] } } });
        await store.deleteReviewViewHover(view.id);
        expect(await store.getReviewViewHoverSnippet(view.id, "k3")).toBeUndefined();
      });
    });

    it("keeps each view's index apart", async () => {
      await withStore(async (store) => {
        const a = await createView(store, "head-a");
        const b = await createView(store, "head-b");
        await store.saveReviewViewHover(a.id, { status: "ready", summary: summaryInput(), files: { "f-a": fileA } });
        await store.saveReviewViewHover(b.id, { status: "ready", summary: summaryInput({ headSha: "head-b" }), files: { "f-a": fileB } });
        expect(await store.getReviewViewHoverFile(a.id, "f-a")).toEqual(fileA);
        expect(await store.getReviewViewHoverFile(b.id, "f-a")).toEqual(fileB);
        expect((await store.getReviewViewHoverSummary(b.id))?.headSha).toBe("head-b");
      });
    });

    it("saving for a view that no longer exists stores nothing", async () => {
      await withStore(async (store) => {
        await expect(store.saveReviewViewHover("missing-view", {
          status: "ready",
          summary: summaryInput(),
          files: { "f-a": fileA },
        })).resolves.toBe(false);
        expect(await store.getReviewViewHoverSummary("missing-view")).toBeUndefined();
        expect(await store.getReviewViewHoverFile("missing-view", "f-a")).toBeUndefined();
      });
    });

    it("retention deleting the view drops its index and file slices", async () => {
      await withStore(async (store) => {
        const old = await createView(store, "old");
        await store.closeReviewViews({ projectId: 7, mergeRequestIid: 3, generation: 1, closedAt: "2026-01-01T00:00:00.000Z" });
        const kept = (await store.createReviewView({
          projectId: 7,
          mergeRequestIid: 3,
          generation: 2,
          headSha: "kept",
          baseSha: "base-a",
          startSha: "start-a",
          reviewTaskId: "review-2",
          status: "GENERATING",
        })).view;
        for (const view of [old, kept]) {
          await store.saveReviewViewHover(view.id, { status: "ready", summary: summaryInput(), files: { "f-a": fileA } });
        }

        const result = await store.applyRetention({
          terminalTaskCompletedBefore: "2000-01-01T00:00:00.000Z",
          closedLifecycleClosedBefore: "2000-01-01T00:00:00.000Z",
          closedSessionExpiredBefore: "2000-01-01T00:00:00.000Z",
          promptTextCreatedBefore: "2000-01-01T00:00:00.000Z",
          maxLogsPerTask: 1000,
          closedReviewViewClosedBefore: "2026-06-01T00:00:00.000Z",
        });
        expect(result.reviewViewsDeleted).toBe(1);
        expect(await store.getReviewViewHoverSummary(old.id)).toBeUndefined();
        expect(await store.getReviewViewHoverFile(old.id, "f-a")).toBeUndefined();
        expect(await store.getReviewViewHoverSummary(kept.id)).toBeDefined();
        expect(await store.getReviewViewHoverFile(kept.id, "f-a")).toEqual(fileA);
      });
    });
    describe("serves only the current view", () => {
      const hoverFile = fileA;
      const summary = (status: SaveReviewViewHoverInput["status"]) => summaryInput({ status });
      const input = (patch: { headSha?: string; mergeRequestIid?: number } = {}) => ({
        projectId: 7,
        mergeRequestIid: patch.mergeRequestIid ?? 3,
        generation: 1,
        headSha: patch.headSha ?? "head-a",
        baseSha: "base-a",
        startSha: "start-a",
        reviewTaskId: "review-1",
        status: "GENERATING" as const,
      });
      const diff: DiffSnapshot = { baseSha: "base-a", startSha: "start-a", headSha: "head-a", files: [], truncated: false };
      const save = (store: TaskStore, viewId: string, status: SaveReviewViewHoverInput["status"] = "ready") =>
        store.saveReviewViewHover(viewId, { status, summary: summary(status), files: { f1: hoverFile } });

      it("stores into GENERATING / READY views only; any other view refuses and keeps nothing", async () => {
        await withStore(async (store) => {
          const { view: generating } = await store.createReviewView(input());
          expect(await save(store, generating.id, "pending")).toBe(true);
          expect((await store.getReviewViewHoverSummary(generating.id))?.status).toBe("pending");
          await store.updateReviewView(generating.id, { status: "READY" });
          expect(await save(store, generating.id)).toBe(true);
          expect(await store.getReviewViewHoverFile(generating.id, "f1")).toEqual(hoverFile);

          for (const status of ["SUPERSEDED", "CLOSED", "FAILED", "SKIPPED"] as const) {
            const { view } = await store.createReviewView(input({ headSha: `head-${status}` }));
            await store.updateReviewView(view.id, { status });
            expect(await save(store, view.id), status).toBe(false);
            expect(await store.getReviewViewHoverSummary(view.id), status).toBeUndefined();
          }
          expect(await save(store, "missing-view")).toBe(false);
        });
      });

      it("deletes the index when a view turns SUPERSEDED, by supersede or by its own task, and keeps the rest", async () => {
        await withStore(async (store) => {
          const { view: old } = await store.createReviewView(input());
          await store.updateReviewView(old.id, { status: "READY", diff });
          await save(store, old.id);
          const { view: current } = await store.createReviewView(input({ headSha: "head-b" }));
          await save(store, current.id, "pending");

          await store.supersedeReviewViews({ projectId: 7, mergeRequestIid: 3, generation: 1, currentHeadSha: "head-b", supersededAt: "2026-11-10T00:00:00.000Z" });
          expect(await store.getReviewViewHoverSummary(old.id)).toBeUndefined();
          expect(await store.getReviewViewHoverFile(old.id, "f1")).toBeUndefined();
          // The rest of the view stays until TTL; the current view keeps its index.
          expect(await store.getReviewView(old.id)).toMatchObject({ status: "SUPERSEDED", diff });
          expect((await store.getReviewViewHoverSummary(current.id))?.status).toBe("pending");

          // V9: the view's own run finds it stale and marks it SUPERSEDED.
          await store.updateReviewView(current.id, { status: "SUPERSEDED", supersededAt: "2026-11-10T00:01:00.000Z" });
          expect(await store.getReviewViewHoverSummary(current.id)).toBeUndefined();
        });
      });

      it("deletes the generation's indexes when the lifecycle closes, and leaves other MRs alone", async () => {
        await withStore(async (store) => {
          const { view } = await store.createReviewView(input());
          await store.updateReviewView(view.id, { status: "READY" });
          await save(store, view.id);
          const { view: otherMr } = await store.createReviewView(input({ mergeRequestIid: 4 }));
          await save(store, otherMr.id);
          await store.closeReviewViews({ projectId: 7, mergeRequestIid: 3, generation: 1, closedAt: "2026-11-10T00:00:00.000Z" });
          expect(await store.getReviewViewHoverSummary(view.id)).toBeUndefined();
          expect(await store.getReviewViewHoverFile(view.id, "f1")).toBeUndefined();
          expect(await store.getReviewView(view.id)).toMatchObject({ status: "CLOSED" });
          expect((await store.getReviewViewHoverSummary(otherMr.id))?.status).toBe("ready");
        });
      });

      it("lists the views whose index is still pending", async () => {
        await withStore(async (store) => {
          const { view: pending } = await store.createReviewView(input());
          await save(store, pending.id, "pending");
          const { view: ready } = await store.createReviewView(input({ headSha: "head-b" }));
          await save(store, ready.id);
          expect(await store.listPendingReviewViewHovers()).toEqual([pending.id]);
        });
      });

      it("deleteReviewViewHover removes a row, and is a no-op without one", async () => {
        await withStore(async (store) => {
          const { view } = await store.createReviewView(input());
          await save(store, view.id, "pending");
          await store.deleteReviewViewHover(view.id);
          expect(await store.getReviewViewHoverSummary(view.id)).toBeUndefined();
          await store.deleteReviewViewHover(view.id);
        });
      });
    });
  });
}
