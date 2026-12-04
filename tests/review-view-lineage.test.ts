import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { DiffSnapshot, ReviewViewLineage } from "../packages/shared/src/index.ts";
import { viewerOrCarried } from "../apps/server/src/modules/review-view/http/views.ts";
import { computeDiffSnapshot } from "../apps/server/src/modules/review-view/diff.ts";
import { gitLineMapper } from "../apps/server/src/modules/review-view/incremental.ts";
import { carryViewerState, computeReviewViewLineage, previousReviewViewWithDiff, type LineageLink } from "../apps/server/src/modules/review-view/lineage.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";

/**
 * docs/design/review-view-design.md §19.5.1: a view's lineage against the
 * previous one, and the reader's 已看 carried along the chain once, with the
 * hunks changed since they were seen.
 */

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

const lines = (count: number, prefix: string) => Array.from({ length: count }, (_, index) => `${prefix}${index + 1}`).join("\n") + "\n";

function repo() {
  dir = mkdtempSync(path.join(tmpdir(), "review-view-lineage-"));
  const cwd = dir;
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const commit = (files: Record<string, string>) => {
    for (const [file, text] of Object.entries(files)) writeFileSync(path.join(cwd, file), text);
    git("add", "-A");
    git("commit", "-qm", "c");
    return git("rev-parse", "HEAD");
  };
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  const body = lines(60, "line ");
  const base = commit({ "a.ts": body });
  // v1: changes near the top (line 5) and near the bottom (line 50).
  const v1Text = body.replace("line 5\n", "line 5 changed\n").replace("line 50\n", "line 50 changed\n");
  const v1 = commit({ "a.ts": v1Text });
  // v2: three lines inserted at the very top (everything shifts), the bottom change rewritten.
  const v2 = commit({ "a.ts": "new 1\nnew 2\nnew 3\n" + v1Text.replace("line 50 changed\n", "line 50 changed again\n") });
  return { cwd, base, v1, v2 };
}

async function diffOf(cwd: string, base: string, head: string): Promise<DiffSnapshot> {
  return computeDiffSnapshot({ cwd, baseSha: base, startSha: base, headSha: head });
}

describe("§19.5.1 lineage", () => {
  it("pairs unchanged hunks by content however far they moved, and the rewritten one by overlap", async () => {
    const { cwd, base, v1, v2 } = repo();
    const d1 = await diffOf(cwd, base, v1);
    const d2 = await diffOf(cwd, base, v2);
    const hunks1 = d1.files[0]!.hunks.map((hunk) => hunk.hunkId);
    const hunks2 = d2.files[0]!.hunks;
    expect(hunks1).toEqual(["f1.h1", "f1.h2"]);
    // v2: the inserted top lines and line 5 may share a hunk; find the hunks by content.
    const bottom = hunks2.find((hunk) => hunk.lines!.some((line) => line.text === "line 50 changed again"))!;
    const lineage = computeReviewViewLineage(d2, { viewId: "v1", diff: d1 }, await gitLineMapper(cwd, v1, v2));
    expect(lineage.fromViewId).toBe("v1");
    expect(lineage.fromHeadSha).toBe(v1);
    expect(lineage.heads).toEqual([v1]);
    expect(lineage.changedFrom[bottom.hunkId]).toEqual(["f1.h2"]);
    expect(lineage.same[bottom.hunkId]).toBeUndefined();
    // Without the previous head (force-pushed away), only content pairs are made.
    const contentOnly = computeReviewViewLineage(d2, { viewId: "v1", diff: d1 }, undefined);
    expect(contentOnly.changedFrom).toEqual({});
  });

  it("pairs a hunk that only moved down as the same", async () => {
    const { cwd, base, v1 } = repo();
    const d1 = await diffOf(cwd, base, v1);
    // A copy of v1's diff, every hunk moved 3 lines down: same content.
    const moved: DiffSnapshot = structuredClone(d1);
    for (const hunk of moved.files[0]!.hunks) hunk.newStart += 3;
    const lineage = computeReviewViewLineage(moved, { viewId: "v1", diff: d1 }, undefined);
    expect(lineage.same).toEqual({ "f1.h1": "f1.h1", "f1.h2": "f1.h2" });
  });

  it("finds the previous view with a diff, any status or generation, never itself or its head", async () => {
    const store = new InMemoryStore();
    const create = async (headSha: string, generation: number, diff: boolean) => {
      const { view } = await store.createReviewView({ projectId: 1, mergeRequestIid: 2, generation, headSha, baseSha: "b", startSha: "b", reviewTaskId: "r", status: "GENERATING" });
      if (diff) await store.updateReviewView(view.id, { diff: { baseSha: "b", startSha: "b", headSha, files: [], truncated: false }, status: "FAILED" });
      await new Promise((resolve) => setTimeout(resolve, 3));
      return (await store.getReviewView(view.id))!;
    };
    const first = await create("h1", 1, true);
    await create("h2", 2, false);
    const current = await create("h3", 2, true);
    expect((await previousReviewViewWithDiff(store, current))?.id).toBe(first.id);
    expect(await previousReviewViewWithDiff(store, first)).toBeUndefined();
  });
});

describe("§19.5.1 carrying 已看 along the chain", () => {
  // v1 ← v2 ← v3. v2.h1 = v1.h1; v2.h2 rewrote v1.h2; v3.h1 = v2.h1; v3.h2 = v2.h2; v3.h3 rewrote v2.h1's neighbour v1.h3.
  const l2: ReviewViewLineage = { fromViewId: "v1", fromHeadSha: "s1", same: { "f1.h1": "f1.h1", "f1.h3": "f1.h3" }, changedFrom: { "f1.h2": ["f1.h2"] }, heads: ["s1"] };
  const l3: ReviewViewLineage = { fromViewId: "v2", fromHeadSha: "s2", same: { "f1.h1": "f1.h1", "f1.h2": "f1.h2" }, changedFrom: { "f2.h1": ["f1.h3"] }, heads: ["s2", "s1"] };
  const chain: LineageLink[] = [
    { viewId: "v3", headSha: "s3", lineage: l3 },
    { viewId: "v2", headSha: "s2", lineage: l2 },
    { viewId: "v1", headSha: "s1" },
  ];

  it("keeps 已看 on hunks that are the same content all the way, and flags the ones changed since", () => {
    const carried = carryViewerState(chain, { viewId: "v1", state: { viewedHunkIds: ["f1.h1", "f1.h2", "f1.h3"], seenLines: {} } })!;
    expect(carried.state.viewedHunkIds).toEqual(["f1.h1"]);
    // f1.h2 is v2's rewrite of v1.h2 (seen), carried through v3 unchanged; f2.h1 rewrote v1.h3 (seen) in v3.
    expect(carried.carry).toEqual({ fromViewId: "v1", fromHeadSha: "s1", changedSinceSeen: ["f1.h2", "f2.h1"], carried: 1 });
  });

  it("carries lines seen in part, and flags nothing the reader had not seen", () => {
    const carried = carryViewerState(chain, { viewId: "v1", state: { viewedHunkIds: [], seenLines: { "f1.h1": [0, 2] } } })!;
    expect(carried.state).toEqual({ viewedHunkIds: [], seenLines: { "f1.h1": [0, 2] } });
    expect(carried.carry.changedSinceSeen).toEqual([]);
  });

  it("keeps the「看过后有改动」the reader has not ticked through the next version, and the version it was seen at (!252 review)", () => {
    // The reader opened v2 (carried from v1: f1.h2 flagged) and went on to v3 without ticking it.
    const onV2 = { viewedHunkIds: ["f1.h1"], seenLines: {}, carry: { fromViewId: "v1", fromHeadSha: "s1", changedSinceSeen: ["f1.h2"], carried: 1 } };
    const carried = carryViewerState(chain, { viewId: "v2", state: onV2 })!;
    expect(carried.state.viewedHunkIds).toEqual(["f1.h1"]);
    // f1.h2 is unchanged in v3: still flagged; the start stays v1, where it was seen.
    expect(carried.carry).toEqual({ fromViewId: "v1", fromHeadSha: "s1", changedSinceSeen: ["f1.h2"], carried: 1 });
    // Once ticked on v2, the next version starts from v2.
    const ticked = carryViewerState(chain, { viewId: "v2", state: { ...onV2, viewedHunkIds: ["f1.h1", "f1.h2"] } })!;
    expect(ticked.carry).toEqual({ fromViewId: "v2", fromHeadSha: "s2", changedSinceSeen: [], carried: 2 });
  });

  it("starts from the version the state is on, and refuses a chain that does not reach it", () => {
    const fromV2 = carryViewerState(chain, { viewId: "v2", state: { viewedHunkIds: ["f1.h2"], seenLines: {} } })!;
    expect(fromV2.state.viewedHunkIds).toEqual(["f1.h2"]);
    expect(fromV2.carry.fromHeadSha).toBe("s2");
    expect(carryViewerState(chain, { viewId: "v9", state: { viewedHunkIds: ["f1.h1"], seenLines: {} } })).toBeUndefined();
    expect(carryViewerState(chain, { viewId: "v3", state: { viewedHunkIds: ["f1.h1"], seenLines: {} } })).toBeUndefined();
  });
});

describe("§19.5.1 the first visit to a newer version", () => {
  it("carries the reader's latest state once, then leaves this view's own alone", async () => {
    const store = new InMemoryStore();
    const make = async (headSha: string, lineage?: ReviewViewLineage) => {
      const { view } = await store.createReviewView({ projectId: 1, mergeRequestIid: 2, generation: 1, headSha, baseSha: "b", startSha: "b", reviewTaskId: "r", status: "GENERATING" });
      await store.updateReviewView(view.id, { diff: { baseSha: "b", startSha: "b", headSha, files: [], truncated: false, ...(lineage ? { lineage } : {}) } });
      return (await store.getReviewView(view.id))!;
    };
    const v1 = await make("s1");
    const v2 = await make("s2", { fromViewId: v1.id, fromHeadSha: "s1", same: { "f1.h1": "f1.h1" }, changedFrom: { "f1.h2": ["f1.h2"] }, heads: ["s1"] });
    await store.saveReviewViewViewerState(v1.id, 7, { viewedHunkIds: ["f1.h1", "f1.h2"] });

    const first = await viewerOrCarried(store, v2, 7);
    expect(first.viewer).toMatchObject({ viewedHunkIds: ["f1.h1"], carry: { fromViewId: v1.id, fromHeadSha: "s1", changedSinceSeen: ["f1.h2"], carried: 1 } });
    // Another reader has nothing to carry.
    expect(await viewerOrCarried(store, v2, 8)).toEqual({});
    // From now on the reader's state on v2 is its own.
    await store.saveReviewViewViewerState(v2.id, 7, { viewedHunkIds: [] });
    await store.saveReviewViewViewerState(v1.id, 7, { viewedHunkIds: ["f1.h1", "f1.h2", "f9.h1"] });
    expect((await viewerOrCarried(store, v2, 7)).viewer?.viewedHunkIds).toEqual([]);
  });
});
