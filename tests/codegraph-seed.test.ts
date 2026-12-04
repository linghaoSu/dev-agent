import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  CODEGRAPH_READY_MARKER,
  CODEGRAPH_SEEDED_MARKER,
  findCodegraphSeed,
  seedCodegraphIndex,
  snapshotCodegraphIndex,
  trustedSeedMergeRequestsFrom,
} from "../apps/server/src/codegraph-seed.ts";
import { codeGraphPreflightScript } from "../packages/runner/src/docker-runner.ts";
import { readCodegraphFiles, writeCodegraphIndex } from "./helpers/codegraph-index.ts";

/**
 * I3: a new workspace takes a finished CodeGraph index from another workspace
 * of the same project (an SQLite snapshot, never a file copy), so the runner
 * preflight syncs it instead of building one from scratch.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function root(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "codegraph-seed-"));
  dirs.push(dir);
  return dir;
}

function workspace(rootDir: string, name: string): string {
  const dir = path.join(rootDir, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** A workspace whose index finished a CodeGraph step at `at` (seconds). */
async function readyWorkspace(rootDir: string, name: string, files: string[], at: number): Promise<string> {
  const dir = workspace(rootDir, name);
  await writeCodegraphIndex(dir, files);
  writeFileSync(path.join(dir, ".codegraph", ".gitignore"), "*\n");
  const marker = path.join(dir, ".codegraph", CODEGRAPH_READY_MARKER);
  writeFileSync(marker, `${at}\n`);
  utimesSync(marker, at, at);
  return dir;
}

const codegraphFiles = (dir: string) => readdirSync(path.join(dir, ".codegraph")).sort();
/** Every MR counts as the project's own; trust itself is tested below. */
const trustAll = async (_projectId: number, iids: number[]) => new Set(iids);

it("reads the same ready marker the runner preflight writes", () => {
  const script = codeGraphPreflightScript("/work-12-mr-1").join("\n");
  expect(script).toContain(`codegraph_ready="$codegraph_workspace/.codegraph/${CODEGRAPH_READY_MARKER}"`);
});

describe("findCodegraphSeed", () => {
  it("takes the newest ready index of the same project and nothing else", async () => {
    const r = root();
    await readyWorkspace(r, "12-mr-1", ["a.ts"], 1_000);
    const newest = await readyWorkspace(r, "12-mr-2-g2", ["a.ts"], 2_000);
    await readyWorkspace(r, "123-mr-9", ["a.ts"], 9_000); // another project: 123, not 12
    const unmarked = workspace(r, "12-mr-3"); // an interrupted index: no marker
    await writeCodegraphIndex(unmarked, ["a.ts"]);
    const markerOnly = workspace(r, "12-mr-4"); // marker without a database
    mkdirSync(path.join(markerOnly, ".codegraph"));
    writeFileSync(path.join(markerOnly, ".codegraph", CODEGRAPH_READY_MARKER), "");
    const target = workspace(r, "12-mr-5");

    expect(await findCodegraphSeed(r, 12, target, trustAll)).toBe(newest);
    expect(await findCodegraphSeed(r, 99, target, trustAll)).toBeUndefined();
  });

  it("never picks the target itself", async () => {
    const r = root();
    const only = await readyWorkspace(r, "12-mr-1", ["a.ts"], 1_000);
    expect(await findCodegraphSeed(r, 12, only, trustAll)).toBeUndefined();
  });

  it("never takes an issue workspace, whose agent works from anyone's issue text", async () => {
    const r = root();
    await readyWorkspace(r, "12-issue-4-owner", ["a.ts"], 9_000);
    const mine = await readyWorkspace(r, "12-mr-1", ["a.ts"], 1_000);
    expect(await findCodegraphSeed(r, 12, workspace(r, "12-mr-5"), trustAll)).toBe(mine);
  });

  it("asks the trust lookup once, for the ready candidates only", async () => {
    const r = root();
    await readyWorkspace(r, "12-mr-1", ["a.ts"], 1_000);
    await readyWorkspace(r, "12-mr-2", ["a.ts"], 2_000);
    await writeCodegraphIndex(workspace(r, "12-mr-3"), ["a.ts"]);
    const calls: Array<[number, number[]]> = [];
    const lookup = async (projectId: number, iids: number[]) => { calls.push([projectId, [...iids].sort()]); return new Set<number>(); };

    expect(await findCodegraphSeed(r, 12, workspace(r, "12-mr-5"), lookup)).toBeUndefined();
    expect(calls).toEqual([[12, [1, 2]]]);
  });
});

describe("seed trust (fork MRs never seed)", () => {
  const store = (sources: Record<number, Array<number | null>>) => ({
    listMergeRequestSourceProjectIds: async (_projectId: number, iids: number[]) =>
      new Map(iids.filter((iid) => iid in sources).map((iid) => [iid, sources[iid]!] as const)),
  });

  it("trusts an MR only when every recorded task names the project itself as the source", async () => {
    const trust = trustedSeedMergeRequestsFrom(store({ 1: [12], 2: [99], 3: [12, 99], 4: [null], 5: [12, null] }));
    expect([...await trust(12, [1, 2, 3, 4, 5, 6])]).toEqual([1]);
  });

  it("passes over a fork MR's ready index even when it is the newest", async () => {
    const r = root();
    const own = await readyWorkspace(r, "12-mr-1", ["a.ts"], 1_000);
    await readyWorkspace(r, "12-mr-2", ["evil.ts"], 9_000); // fork: source project 99
    await readyWorkspace(r, "12-mr-3", ["a.ts"], 8_000); // no recorded tasks
    const target = workspace(r, "12-mr-5");
    const trustedMergeRequests = trustedSeedMergeRequestsFrom(store({ 1: [12], 2: [99] }));

    expect(await findCodegraphSeed(r, 12, target, trustedMergeRequests)).toBe(own);
    const outcome = await seedCodegraphIndex({ workspaceRoot: r, projectId: 12, workspacePath: target, trustedMergeRequests });
    expect(outcome).toEqual({ status: "seeded", from: own, replacedPartial: false });
    expect(await readCodegraphFiles(path.join(target, ".codegraph", "codegraph.db"))).toEqual(["a.ts"]);
  });

  it("seeds nothing when only fork or unknown MRs have ready indexes", async () => {
    const r = root();
    await readyWorkspace(r, "12-mr-2", ["evil.ts"], 9_000);
    await readyWorkspace(r, "12-mr-3", ["a.ts"], 8_000);
    const target = workspace(r, "12-mr-5");
    const outcome = await seedCodegraphIndex({
      workspaceRoot: r, projectId: 12, workspacePath: target,
      trustedMergeRequests: trustedSeedMergeRequestsFrom(store({ 2: [99], 3: [null] })),
    });
    expect(outcome.status).toBe("skipped");
    expect(existsSync(path.join(target, ".codegraph", "codegraph.db"))).toBe(false);
  });
});

describe("seedCodegraphIndex", () => {
  it("snapshots a ready index into a workspace that has none, without the daemon's or lock files", async () => {
    const r = root();
    const seed = await readyWorkspace(r, "12-mr-1", ["a.ts", "b.ts"], 1_000);
    // A live daemon and an indexing run on the source must not travel with the copy.
    writeFileSync(path.join(seed, ".codegraph", "daemon.pid"), "{}");
    writeFileSync(path.join(seed, ".codegraph", "codegraph.lock"), "1");
    const target = workspace(r, "12-mr-2");

    const outcome = await seedCodegraphIndex({ workspaceRoot: r, projectId: 12, workspacePath: target, trustedMergeRequests: trustAll });

    expect(outcome).toEqual({ status: "seeded", from: seed, replacedPartial: false });
    expect(await readCodegraphFiles(path.join(target, ".codegraph", "codegraph.db"))).toEqual(["a.ts", "b.ts"]);
    // Only the database and .gitignore: no daemon.pid, lock, WAL or ready marker
    // (the marker is earned by the preflight's own sync).
    expect(codegraphFiles(target)).toEqual([".gitignore", CODEGRAPH_SEEDED_MARKER, "codegraph.db"].sort());
    expect(existsSync(path.join(seed, ".codegraph", "daemon.pid"))).toBe(true);
  });

  it("replaces a partial index (no marker, no daemon) and clears its stale lock and WAL", async () => {
    const r = root();
    const seed = await readyWorkspace(r, "12-mr-1", ["a.ts", "b.ts"], 1_000);
    const target = workspace(r, "12-mr-2");
    await writeCodegraphIndex(target, ["half.ts"]);
    writeFileSync(path.join(target, ".codegraph", "codegraph.lock"), "1");
    writeFileSync(path.join(target, ".codegraph", "codegraph.db-wal"), "stale");
    writeFileSync(path.join(target, ".codegraph", "codegraph.db-shm"), "stale");

    const outcome = await seedCodegraphIndex({ workspaceRoot: r, projectId: 12, workspacePath: target, trustedMergeRequests: trustAll });

    expect(outcome).toEqual({ status: "seeded", from: seed, replacedPartial: true });
    expect(await readCodegraphFiles(path.join(target, ".codegraph", "codegraph.db"))).toEqual(["a.ts", "b.ts"]);
    expect(codegraphFiles(target)).toEqual([".gitignore", CODEGRAPH_SEEDED_MARKER, "codegraph.db"].sort());
  });

  it.each([
    ["a ready index", CODEGRAPH_READY_MARKER, "index is ready"],
    ["an index a live daemon owns", "daemon.pid", "a CodeGraph daemon owns the index"],
  ])("leaves %s alone", async (_case, file, reason) => {
    const r = root();
    await readyWorkspace(r, "12-mr-1", ["a.ts"], 1_000);
    const target = workspace(r, "12-mr-2");
    await writeCodegraphIndex(target, ["mine.ts"]);
    writeFileSync(path.join(target, ".codegraph", file), "");

    expect(await seedCodegraphIndex({ workspaceRoot: r, projectId: 12, workspacePath: target, trustedMergeRequests: trustAll }))
      .toEqual({ status: "skipped", reason });
    expect(await readCodegraphFiles(path.join(target, ".codegraph", "codegraph.db"))).toEqual(["mine.ts"]);
  });

  it("does not re-seed a seeded index whose sync has not finished yet", async () => {
    const r = root();
    await readyWorkspace(r, "12-mr-1", ["a.ts"], 1_000);
    const target = workspace(r, "12-mr-2");
    const trust = { workspaceRoot: r, projectId: 12, workspacePath: target, trustedMergeRequests: trustAll };
    expect((await seedCodegraphIndex(trust)).status).toBe("seeded");
    // The preflight's sync onto this workspace then timed out: no ready marker,
    // but the index is complete and half-synced. A newer seed appears meanwhile.
    await writeCodegraphIndex(target, ["a.ts", "synced-here.ts"]);
    await readyWorkspace(r, "12-mr-3", ["newer.ts"], 2_000);

    expect(await seedCodegraphIndex(trust)).toEqual({ status: "skipped", reason: "index was seeded; the preflight syncs it" });
    expect(await readCodegraphFiles(path.join(target, ".codegraph", "codegraph.db"))).toEqual(["a.ts", "synced-here.ts"]);
  });

  it("leaves a partial index as it is when no seed exists", async () => {
    const r = root();
    const target = workspace(r, "12-mr-2");
    await writeCodegraphIndex(target, ["half.ts"]);
    writeFileSync(path.join(target, ".codegraph", "codegraph.lock"), "1");

    expect((await seedCodegraphIndex({ workspaceRoot: r, projectId: 12, workspacePath: target, trustedMergeRequests: trustAll })).status).toBe("skipped");
    expect(await readCodegraphFiles(path.join(target, ".codegraph", "codegraph.db"))).toEqual(["half.ts"]);
    expect(existsSync(path.join(target, ".codegraph", "codegraph.lock"))).toBe(true);
  });

  it("falls back to the target as it was when the seed is corrupt", async () => {
    const r = root();
    const seed = await readyWorkspace(r, "12-mr-1", ["a.ts"], 1_000);
    writeFileSync(path.join(seed, ".codegraph", "codegraph.db"), "not a database");
    rmSync(path.join(seed, ".codegraph", "codegraph.db-wal"), { force: true });
    rmSync(path.join(seed, ".codegraph", "codegraph.db-shm"), { force: true });
    const target = workspace(r, "12-mr-2");
    await writeCodegraphIndex(target, ["half.ts"]);

    const outcome = await seedCodegraphIndex({ workspaceRoot: r, projectId: 12, workspacePath: target, trustedMergeRequests: trustAll });

    expect(outcome.status).toBe("failed");
    expect(await readCodegraphFiles(path.join(target, ".codegraph", "codegraph.db"))).toEqual(["half.ts"]);
    expect(codegraphFiles(target).filter((name) => name.includes(".seed-"))).toEqual([]);
  });
});

describe("snapshotCodegraphIndex", () => {
  it("rejects a snapshot with no indexed files", async () => {
    const r = root();
    const source = workspace(r, "12-mr-1");
    await writeCodegraphIndex(source, []);
    const target = workspace(r, "12-review");

    const outcome = await snapshotCodegraphIndex(source, target);

    expect(outcome).toEqual({ status: "failed", reason: expect.stringContaining("no indexed files") });
    expect(existsSync(path.join(target, ".codegraph", "codegraph.db"))).toBe(false);
  });

  it("keeps the target untouched when quick_check fails or the snapshot hangs", async () => {
    const r = root();
    const source = workspace(r, "12-mr-1");
    await writeCodegraphIndex(source, ["a.ts"]);
    const target = workspace(r, "12-review");
    await writeCodegraphIndex(target, ["old.ts"]);
    const bin = workspace(r, "bin");
    // Stand-ins for the snapshot child: one that writes a file and reports a
    // failed integrity check, one that never finishes.
    const failing = path.join(bin, "node-quick-check");
    writeFileSync(failing, '#!/bin/sh\neval "target=\\${$#}"\n: > "$target"\necho "Error: quick_check: row 3 missing from index" >&2\nexit 1\n');
    const hanging = path.join(bin, "node-hang");
    writeFileSync(hanging, "#!/bin/sh\nexec sleep 30\n");
    chmodSync(failing, 0o755); chmodSync(hanging, 0o755);

    expect(await snapshotCodegraphIndex(source, target, { nodeExecutable: failing }))
      .toEqual({ status: "failed", reason: "Error: quick_check: row 3 missing from index" });
    expect(await snapshotCodegraphIndex(source, target, { nodeExecutable: hanging, timeoutMs: 300 }))
      .toEqual({ status: "failed", reason: "snapshot timed out after 300 ms" });

    expect(await readCodegraphFiles(path.join(target, ".codegraph", "codegraph.db"))).toEqual(["old.ts"]);
    expect(codegraphFiles(target).filter((name) => name.includes(".seed-"))).toEqual([]);
  });

  it("skips a workspace without an index", async () => {
    const r = root();
    expect(await snapshotCodegraphIndex(workspace(r, "12-mr-1"), workspace(r, "12-review")))
      .toEqual({ status: "skipped", reason: "source has no CodeGraph index" });
  });

  it("copies the .gitignore only when the target has none", async () => {
    const r = root();
    const source = await readyWorkspace(r, "12-mr-1", ["a.ts"], 1_000);
    const target = workspace(r, "12-review");
    mkdirSync(path.join(target, ".codegraph"));
    writeFileSync(path.join(target, ".codegraph", ".gitignore"), "mine\n");

    expect((await snapshotCodegraphIndex(source, target)).status).toBe("copied");
    expect(readFileSync(path.join(target, ".codegraph", ".gitignore"), "utf8")).toBe("mine\n");
  });
});
