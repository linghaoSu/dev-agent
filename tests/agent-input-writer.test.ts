// Phase 2 2.3-4: agent input files go through the platform's AgentInputWriter. No module is mocked: the host writer runs
// on a real temporary directory (with real `git` for the exclude file), the review view's write functions run as they
// do in production, and the worker's own context builder is the one createEnforceWorker builds.
import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { DiffSnapshot, Task } from "../packages/shared/src/index.ts";
import { hostAgentInputWriter } from "../apps/server/src/agent-input-writer.ts";
import { loadConfig } from "../apps/server/src/config.ts";
import type { AgentInputWriter, AgentTaskContext } from "../apps/server/src/ports/task-handler.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import {
  writeReviewViewCompareInput,
  writeReviewViewGroupInputs,
  writeReviewViewInputs,
  writeReviewViewPlanInputs,
  writeReviewViewPreviousInput,
} from "../apps/server/src/modules/review-view/run.ts";
import { createEnforceWorker } from "./helpers/enforce-worker.ts";

let root: string | undefined;
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});
function workspace(git = true): string {
  root = mkdtempSync(path.join(tmpdir(), "agent-inputs-"));
  const dir = path.join(root, "workspace");
  mkdirSync(dir);
  if (git) execFileSync("git", ["init", "-q"], { cwd: dir });
  return dir;
}
const exclude = (dir: string) => readFileSync(path.join(dir, ".git/info/exclude"), "utf8");
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

describe("hostAgentInputWriter", () => {
  it("writes each file whole with mode 0644 and keeps the top level out of git once", async () => {
    const dir = workspace();
    const writer = hostAgentInputWriter(dir);
    await writer.writeFiles(".ci-agent/review-view/groups/g1", { "a.json": "{\"a\":1}\n", "b.json": "two\n" });
    await writer.writeFiles(".ci-agent/review-view", { "c.json": "three\n" });
    expect(readFileSync(path.join(dir, ".ci-agent/review-view/groups/g1/a.json"), "utf8")).toBe("{\"a\":1}\n");
    expect(readFileSync(path.join(dir, ".ci-agent/review-view/groups/g1/b.json"), "utf8")).toBe("two\n");
    expect(lstatSync(path.join(dir, ".ci-agent/review-view/c.json")).mode & 0o777).toBe(0o644 & ~process.umask());
    expect(exclude(dir).split("\n").filter((line) => line === "/.ci-agent/")).toHaveLength(1);
  });

  it("removes the named files before writing, and leaves the rest", async () => {
    const dir = workspace();
    const writer = hostAgentInputWriter(dir);
    await writer.writeFiles(".ci-agent/review-view", { "diff-manifest.json": "old\n", "keep.json": "keep\n" });
    await writer.writeFiles(".ci-agent/review-view", { "plan-manifest.json": "plan\n" }, ["diff-manifest.json", "absent.json"]);
    expect(() => lstatSync(path.join(dir, ".ci-agent/review-view/diff-manifest.json"))).toThrow();
    expect(readFileSync(path.join(dir, ".ci-agent/review-view/keep.json"), "utf8")).toBe("keep\n");
    expect(readFileSync(path.join(dir, ".ci-agent/review-view/plan-manifest.json"), "utf8")).toBe("plan\n");
  });

  it("ignores the round a caller names (phase 2 2.3-5c): the same files, contents and exclude line", async () => {
    const plain = workspace();
    await hostAgentInputWriter(plain).writeFiles(".ci-agent/review-view", { "x.json": "x\n" });
    const plainExclude = exclude(plain);
    // A second repository under the same temporary root, so afterEach removes both.
    const named = path.join(root!, "named");
    mkdirSync(named);
    execFileSync("git", ["init", "-q"], { cwd: named });
    await hostAgentInputWriter(named).writeFiles(".ci-agent/review-view", { "x.json": "x\n" }, [], "group-g1");
    expect(readFileSync(path.join(named, ".ci-agent/review-view/x.json"), "utf8")).toBe("x\n");
    expect(exclude(named)).toBe(plainExclude);
  });

  it("writes outside a git repository without an exclude file", async () => {
    const dir = workspace(false);
    await hostAgentInputWriter(dir).writeFiles(".ci-agent/review-view", { "x.json": "x\n" });
    expect(readFileSync(path.join(dir, ".ci-agent/review-view/x.json"), "utf8")).toBe("x\n");
  });

  it("refuses a symlinked directory or file, with the original messages", async () => {
    const dir = workspace();
    const outside = path.join(root!, "outside");
    mkdirSync(outside);
    writeFileSync(path.join(outside, "victim.json"), "server\n");
    symlinkSync(outside, path.join(dir, ".ci-agent"));
    await expect(hostAgentInputWriter(dir).writeFiles(".ci-agent/review-view", { "x.json": "x\n" }))
      .rejects.toThrow("Refusing to write review view inputs: .ci-agent in the workspace is not a plain directory");
    rmSync(path.join(dir, ".ci-agent"));
    mkdirSync(path.join(dir, ".ci-agent/review-view"), { recursive: true });
    symlinkSync(path.join(outside, "victim.json"), path.join(dir, ".ci-agent/review-view/victim.json"));
    await expect(hostAgentInputWriter(dir).writeFiles(".ci-agent/review-view", { "victim.json": "x\n" }))
      .rejects.toThrow("Refusing to write review view inputs: victim.json in the workspace is a symlink");
    expect(readFileSync(path.join(outside, "victim.json"), "utf8")).toBe("server\n");
  });
});

/** Records every call and writes nothing: shows what the review view hands the writer. */
function recordingWriter(): AgentInputWriter & { calls: Array<[string, Record<string, string>, readonly string[] | undefined]> } {
  const calls: Array<[string, Record<string, string>, readonly string[] | undefined]> = [];
  return { calls, writeFiles: async (directory, files, remove) => { calls.push([directory, { ...files }, remove]); } };
}

describe("the review view writes its inputs through the writer it is given", () => {
  const diff: DiffSnapshot = { baseSha: "b", startSha: "s", headSha: "h", files: [], truncated: false };
  const context = { mergeRequest: { iid: 1, title: "t", description: null, sourceBranch: "s", targetBranch: "main" },
    repository: {}, layout: "units" as const, baseSha: "b", headSha: "h", issues: [], review: { findings: [] } };

  it("names the same directories, files, removals and contents it wrote itself before", async () => {
    const writer = recordingWriter();
    await writeReviewViewInputs(writer, diff, context);
    await writeReviewViewPlanInputs(writer, diff, context, { maxChangedLines: 100, maxFiles: 10 });
    await writeReviewViewGroupInputs(writer, "g2", diff, context);
    await writeReviewViewPreviousInput(writer, { viewId: "v0" } as never);
    await writeReviewViewCompareInput(writer, { comparisonId: "c1" } as never);
    expect(writer.calls.map(([directory, files, remove]) => [directory, Object.keys(files), remove])).toEqual([
      [".ci-agent/review-view", ["diff-manifest.json", "context.json"], []],
      [".ci-agent/review-view", ["plan-manifest.json", "context.json"], ["diff-manifest.json"]],
      [".ci-agent/review-view/groups/g2", ["diff-manifest.json", "context.json"], []],
      [".ci-agent/review-view", ["previous.json"], []],
      [".ci-agent/review-view/compare", ["compare.json"], []],
    ]);
    // Each file is its JSON value pretty-printed with a trailing newline, as before.
    expect(writer.calls[0]![1]["context.json"]).toBe(json(context));
    expect(writer.calls[3]![1]["previous.json"]).toBe(json({ viewId: "v0" }));
    expect(writer.calls[4]![1]["compare.json"]).toBe(json({ comparisonId: "c1" }));
  });

  it("writes byte for byte what it wrote before into the workspace on disk", async () => {
    const dir = workspace();
    await writeReviewViewInputs(hostAgentInputWriter(dir), diff, context);
    expect(readFileSync(path.join(dir, ".ci-agent/review-view/context.json"), "utf8")).toBe(json(context));
    expect(exclude(dir)).toContain("/.ci-agent/\n");
  });
});

describe("the worker's agent task context", () => {
  it("writes the agent's inputs into the task's workspace on disk, and refuses a task without one", async () => {
    const dir = workspace();
    const config = loadConfig({ GITLAB_URL: "https://gitlab.example", GITLAB_FE_PR_TOKEN: "fixture-token" });
    const worker = await createEnforceWorker(new InMemoryStore(), config, {} as never);
    const contextOf = (task: Partial<Task>) => (worker as unknown as {
      agentTaskContext(task: Task, runOwner: string, signal: AbortSignal): AgentTaskContext;
    }).agentTaskContext(task as Task, "owner", new AbortController().signal);
    await contextOf({ id: "t1", workspacePath: dir }).agentInputs.writeFiles(".ci-agent/review-view", { "context.json": "{}\n" });
    expect(readFileSync(path.join(dir, ".ci-agent/review-view/context.json"), "utf8")).toBe("{}\n");
    expect(exclude(dir)).toContain("/.ci-agent/\n");
    await expect(contextOf({ id: "t2" }).agentInputs.writeFiles(".ci-agent/review-view", { "x.json": "x\n" }))
      .rejects.toThrow("An agent task without a workspace has nowhere to write its inputs");
  });
});
