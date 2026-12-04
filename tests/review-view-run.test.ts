import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { AgentLog, DiffSnapshot, Evidence, NormalizedReviewView, Task } from "../packages/shared/src/index.ts";
import { loadConfig } from "../apps/server/src/config.ts";
import { hostAgentInputWriter } from "../apps/server/src/agent-input-writer.ts";
import type { EvidenceCheck, ReviewViewVerifier } from "../apps/server/src/modules/review-view/normalize.ts";
import {
  collectTicketContext,
  finalizeReviewViewRun,
  prepareReviewViewRun,
  reviewResultOfLogs,
  type PreparedReviewViewRun,
  type ReviewViewGitLabClient,
  writeReviewViewInputs,
} from "../apps/server/src/modules/review-view/run.ts";
import { InMemoryStore, type ReviewViewRecord } from "../apps/server/src/store.ts";

/** review-view-design §2 (prepare / persist), §3.1 (inputs), §4.1 (ticket context), §5.2. */

import { CODE_INDEX_VERSION, CodeIndex } from "../apps/server/src/services/code-index/code-index.ts";

const sample = JSON.parse(
  readFileSync(new URL("../apps/web/src/views/review/fixtures/sample-review-view.json", import.meta.url), "utf8"),
) as { diff: DiffSnapshot; content: NormalizedReviewView };

function assistantLog(text: string, index = 0): AgentLog {
  return {
    id: `log-${index}`,
    taskId: "t",
    stream: "stdout",
    message: JSON.stringify({ type: "item.completed", item: { type: "assistant_message", text } }),
    timestamp: new Date(Date.UTC(2026, 10, 5, 0, 0, index)).toISOString(),
  };
}

function viewTask(patch: Partial<Task> = {}): Task {
  return {
    id: "view-task",
    trigger: "MR_REVIEW_VIEW",
    status: "RUNNING",
    project: { id: 7, pathWithNamespace: "group/app", defaultBranch: "main" },
    mergeRequest: { iid: 3, title: "Retry #12", sourceBranch: "fix-12-retry", targetBranch: "main", webUrl: "https://gitlab.example/mr/3" },
    agent: "codex",
    dedupeKey: "k",
    payload: {},
    createdAt: new Date(0).toISOString(),
    ...patch,
  };
}

describe("reviewResultOfLogs", () => {
  it("reads the findings in writeback order and the change summary", () => {
    const result = reviewResultOfLogs([assistantLog(JSON.stringify({
      changeSummary: "索引写入在繁忙时重试",
      comments: [
        { category: "issue", severity: "high", title: "A", body: "a", path: "x.go", line: 3 },
        { category: "nitpick", severity: "low", title: "B", body: "b" },
      ],
    }))]);
    expect(result.changeSummary).toBe("索引写入在繁忙时重试");
    expect(result.findings.map((finding) => [finding.title, finding.category, finding.severity])).toEqual([
      ["A", "issue", "high"],
      ["B", "nitpick", "low"],
    ]);
    expect(reviewResultOfLogs([])).toEqual({ findings: [] });
  });
});

describe("collectTicketContext (§4.1)", () => {
  it("snapshots closed and referenced issues of this project with their human comments", async () => {
    const asked: number[] = [];
    const client: ReviewViewGitLabClient = {
      getMergeRequest: async () => ({ title: "Retry #12", description: "See #15 and /issues/16.", source_branch: "fix-12-retry", target_branch: "main" }),
      listMergeRequestClosesIssues: async () => [{ iid: 12, project_id: 7 }, { iid: 99, project_id: 8 }],
      getIssue: async (_projectId, iid) => {
        asked.push(iid);
        if (iid === 16) throw new Error("404");
        return { iid, title: `Issue ${iid}`, description: `desc ${iid}` };
      },
      listIssueNotes: async () => [
        { id: 1, body: "验收：繁忙时重试三次" },
        { id: 2, body: "changed the description", system: true },
      ],
    };

    const { ticket, issues, mergeRequest } = await collectTicketContext(viewTask(), client);

    expect(mergeRequest).toEqual({ title: "Retry #12", description: "See #15 and /issues/16.", sourceBranch: "fix-12-retry", targetBranch: "main" });
    // Issue 99 belongs to another project and is never fetched; 16 failed to load.
    expect(asked.sort()).toEqual([12, 15, 16]);
    expect(ticket.closesIssueIids).toEqual([12]);
    expect(issues.map((issue) => [issue.iid, issue.closedByMergeRequest, issue.notes])).toEqual([
      [12, true, ["验收：繁忙时重试三次"]],
      [15, false, ["验收：繁忙时重试三次"]],
    ]);
    expect(ticket.issues.map((issue) => issue.iid)).toEqual([12, 15]);
  });

  it("degrades to the MR reference alone when GitLab is unavailable", async () => {
    const logged: string[] = [];
    const { ticket, issues } = await collectTicketContext(viewTask(), {
      getMergeRequest: async () => { throw new Error("down"); },
      listMergeRequestClosesIssues: async () => { throw new Error("down"); },
    }, async (message) => logged.push(message));
    expect(ticket.mergeRequest).toMatchObject({ title: "Retry #12", description: null, sourceBranch: "fix-12-retry" });
    expect(issues).toEqual([]);
    expect(logged).toHaveLength(2);
  });
});

describe("prepareReviewViewRun", () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it("computes the diff and writes git-ignored inputs for the agent", async () => {
    dir = mkdtempSync(path.join(tmpdir(), "review-view-run-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
    git("init", "-q");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "t");
    writeFileSync(path.join(dir, "index.go"), "package index\n\nfunc Commit() error {\n\treturn nil\n}\n");
    git("add", ".");
    git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD");
    writeFileSync(path.join(dir, "index.go"), "package index\n\nfunc Commit() error {\n\treturn retry(3)\n}\n");
    writeFileSync(path.join(dir, "pnpm-lock.yaml"), "lockfileVersion: 9\n");
    git("add", ".");
    git("commit", "-qm", "head");
    const head = git("rev-parse", "HEAD");
    const view = { id: "v1", baseSha: base, startSha: base, headSha: head } as ReviewViewRecord;

    const prepared = await prepareReviewViewRun({
      task: viewTask({ workspacePath: dir }),
      inputs: hostAgentInputWriter(dir),
      workspacePath: dir,
      view,
      reviewLogs: [assistantLog(JSON.stringify({ changeSummary: "重试", comments: [{ category: "issue", severity: "high", title: "A", body: "a" }] }))],
      config: loadConfig({}),
    });

    expect(prepared.diff.files.map((file) => [file.fileId, file.newPath, file.generated])).toEqual([
      ["f1", "index.go", false],
      ["f2", "pnpm-lock.yaml", true],
    ]);
    const manifest = JSON.parse(readFileSync(path.join(dir, ".ci-agent/review-view/diff-manifest.json"), "utf8"));
    expect(manifest.files[0].hunks[0]).toMatchObject({ hunkId: "f1.h1" });
    expect(JSON.stringify(manifest)).not.toContain("retry(3)");
    const context = JSON.parse(readFileSync(path.join(dir, ".ci-agent/review-view/context.json"), "utf8"));
    expect(context).toMatchObject({
      mergeRequest: { iid: 3, title: "Retry #12", sourceBranch: "fix-12-retry", targetBranch: "main" },
      repository: { defaultBranch: "main" },
      baseSha: base,
      headSha: head,
      // §15.1.1: a one-hunk MR is small, so the agent is told to write side notes.
      layout: "diff",
      review: { changeSummary: "重试", findings: [{ index: 0, title: "A", category: "issue" }] },
    });
    expect(prepared.layout).toBe("diff");
    // The inputs never show up as changes a later fix task could commit.
    expect(git("status", "--porcelain")).toBe("");
  });

  it("reads git in the platform's prepare workspace, not the task's own path (phase 2 2.3-5a)", async () => {
    dir = mkdtempSync(path.join(tmpdir(), "review-view-read-path-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
    git("init", "-q"); git("config", "user.email", "t@example.com"); git("config", "user.name", "t");
    writeFileSync(path.join(dir, "a.txt"), "one\n"); git("add", "."); git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD");
    writeFileSync(path.join(dir, "a.txt"), "two\n"); git("commit", "-qam", "head");
    const head = git("rev-parse", "HEAD");
    // The task names a path that does not exist (on AX: the agent's sandbox path); every git read uses `workspacePath`.
    const prepared = await prepareReviewViewRun({
      task: viewTask({ workspacePath: "/nonexistent-agent-workspace" }),
      inputs: hostAgentInputWriter(dir),
      workspacePath: dir,
      view: { id: "v1", baseSha: base, startSha: base, headSha: head } as ReviewViewRecord,
      reviewLogs: [],
      config: loadConfig({}),
    });
    expect(prepared.workspacePath).toBe(dir);
    expect(prepared.diff.files.map((file) => file.newPath)).toEqual(["a.txt"]);
  });

  it("refuses a missing prepare workspace even when the task names one: no fallback to the task's path", async () => {
    await expect(prepareReviewViewRun({
      task: viewTask({ workspacePath: "/some/task/path" }),
      inputs: hostAgentInputWriter("/nonexistent"),
      workspacePath: undefined,
      view: { id: "v" } as ReviewViewRecord,
      reviewLogs: [],
      config: loadConfig({}),
    })).rejects.toThrow("Review view task has no prepared merge request workspace");
  });

  it("refuses to run without a prepared workspace", async () => {
    await expect(prepareReviewViewRun({
      task: viewTask(),
      inputs: hostAgentInputWriter("/nonexistent"),
      workspacePath: undefined,
      view: { id: "v" } as ReviewViewRecord,
      reviewLogs: [],
      config: loadConfig({}),
    })).rejects.toThrow("no prepared merge request workspace");
  });
});

describe("finalizeReviewViewRun (§4, §5.2)", () => {
  const verifier = (): ReviewViewVerifier => {
    const ok = async (_evidence: Evidence): Promise<EvidenceCheck> => ({ verified: true });
    return { source: ok, doc: ok, history: ok, ticket: ok, graph: ok, finding: ok };
  };

  async function setup() {
    const store = new InMemoryStore();
    await store.upsertMergeRequestLifecycle({
      projectId: 7, mergeRequestIid: 3, generation: 1, containerId: "c", workspacePath: "/w",
      headSha: sample.diff.headSha, status: "OPEN",
    });
    const older = (await store.createReviewView({
      projectId: 7, mergeRequestIid: 3, generation: 1, headSha: "old", baseSha: "b", startSha: "s", reviewTaskId: "r0", status: "GENERATING",
    })).view;
    await store.updateReviewView(older.id, { status: "READY" });
    const { view } = await store.createReviewView({
      projectId: 7, mergeRequestIid: 3, generation: 1, headSha: sample.diff.headSha,
      baseSha: sample.diff.baseSha, startSha: sample.diff.startSha, reviewTaskId: "r1", status: "GENERATING",
    });
    const bound = (await store.updateReviewView(view.id, { viewTaskId: "view-task" }))!;
    const prepared: PreparedReviewViewRun = {
      view: bound,
      workspacePath: "/nonexistent",
      inputs: hostAgentInputWriter("/nonexistent"),
      diff: structuredClone(sample.diff),
      findings: [
        { category: "issue", severity: "medium", body: "" },
        { category: "question", severity: "low", body: "" },
        { category: "issue", severity: "medium", body: "" },
        { category: "suggestion", severity: "low", body: "" },
      ],
      ticket: { closesIssueIids: [], mergeRequest: { title: "", description: null, sourceBranch: "" }, issues: [] },
      context: {} as PreparedReviewViewRun["context"],
      generatedOnly: false,
      batched: false,
      layout: "units",
      budget: { maxChangedLines: 1500, maxFiles: 40 },
    };
    return { store, older, view: bound, prepared };
  }

  it("stores a READY view with its diff and stats, and supersedes the older READY head", async () => {
    const { store, older, view, prepared } = await setup();
    const usage = {
      id: "u", taskId: "t", stream: "stdout" as const, timestamp: new Date(Date.UTC(2026, 10, 5, 0, 0, 9)).toISOString(),
      message: JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 20 } }),
    };

    const result = await finalizeReviewViewRun({
      store,
      task: { id: "view-task", project: { id: 7, pathWithNamespace: "g/a" } },
      prepared,
      logs: [assistantLog(`说明\n${JSON.stringify(sample.content)}`), usage],
      verifier: verifier(),
      now: () => new Date("2026-11-05T03:00:00.000Z"),
    });

    expect(result).toEqual({ status: "READY", applied: true });
    const stored = await store.getReviewView(view.id);
    expect(stored).toMatchObject({ status: "READY", readyAt: "2026-11-05T03:00:00.000Z", diff: sample.diff });
    expect(stored?.statusReason).toBeUndefined();
    expect(stored?.view?.units.length).toBe(sample.content.units.length);
    expect(stored?.stats).toMatchObject({ units: sample.content.units.length, changedLines: 54, tokens: 120 });
    expect(await store.getReviewView(older.id)).toMatchObject({ status: "SUPERSEDED", supersededAt: "2026-11-05T03:00:00.000Z" });
    // §15: whatever made the content, finalize adds the layout prepare chose, the coverage and the order.
    expect(stored?.view).toMatchObject({
      layout: "units",
      coverage: { unassignedFiles: [], truncatedFiles: [] },
      readingOrder: sample.content.readingOrder,
    });
    expect(stored?.view?.linkedIssues).toBeUndefined();
  });

  it("adds the API-change risk entry through the review context port's interfaceChangeImpact (1.2 M5b), and none without it", async () => {
    const calls: unknown[][] = [];
    const interfaceChangeImpact = {
      impactFor: async (...args: unknown[]) => {
        calls.push(args);
        return {
          changeSetId: "cs1",
          items: [{ changeId: "c1", declPath: "src/demo/part-375.ts", declLine: 20, exportName: "revokeLink", change: "removed", effect: "deploy" }],
          totals: () => ({ projects: 2, references: 5, ts: 2, go: 0 }),
        };
      },
    };
    // A finalized view is no longer this task's to write, so each case starts from its own view.
    const riskWith = async (withPort: boolean) => {
      const { store, view, prepared } = await setup();
      await finalizeReviewViewRun({
        store,
        task: { id: "view-task", project: { id: 7, pathWithNamespace: "g/a" } },
        prepared,
        logs: [assistantLog(`说明\n${JSON.stringify(sample.content)}`)],
        verifier: verifier(),
        now: () => new Date("2026-11-05T03:00:00.000Z"),
        ...(withPort ? { interfaceChangeImpact } : {}),
      });
      return (await store.getReviewView(view.id))?.view?.units.find((unit) => unit.unitId === "u1")?.blastRadius[0];
    };

    expect(await riskWith(true)).toMatchObject({
      title: "接口变化影响下游",
      level: "risk",
      detail: "revokeLink（删除）：部署后影响 2 个前端项目，共 5 处引用。",
      upstreamImpact: { changeSetId: "cs1", changeIds: ["c1"] },
    });
    expect(calls).toEqual([[7, sample.diff.baseSha, sample.diff.headSha]]);
    expect((await riskWith(false))?.title).not.toBe("接口变化影响下游");
  });

  it("§18.5 ② takes the units' dependencies from the head's code index when there is one", async () => {
    const { store, view, prepared } = await setup();
    const codeIndex = new CodeIndex({
      version: CODE_INDEX_VERSION,
      files: {
        "src/demo/part-375.ts": { hash: "1", symbols: [{ id: "src/demo/part-375.ts#revokeLink", kind: "function", line: 18, end: 25, nameLine: 20 }], edges: [] },
        "src/demo/views/CatalogPage.tsx": {
          hash: "2",
          symbols: [{ id: "src/demo/views/CatalogPage.tsx#SharePage", kind: "function", line: 5, end: 30, nameLine: 5 }],
          edges: [{ from: "src/demo/views/CatalogPage.tsx#SharePage", to: "src/demo/part-375.ts#revokeLink", kind: "call", line: 10 }],
        },
      },
    }, sample.diff.headSha);
    await finalizeReviewViewRun({
      store,
      task: { id: "view-task", project: { id: 7, pathWithNamespace: "g/a" } },
      prepared,
      logs: [assistantLog(JSON.stringify(sample.content))],
      verifier: verifier(),
      codeIndex,
    });
    const stored = (await store.getReviewView(view.id))?.view;
    expect(stored?.dependencySource).toEqual({ kind: "code-index", headSha: sample.diff.headSha, units: 2, dependencies: 1 });
    // §18.15: the share page (an entry: a page that calls revoke) is read first, revoke is reached from it.
    expect(stored?.readingOrder?.slice(0, 2)).toEqual(["u4", "u1"]);
    expect(stored?.units.find((unit) => unit.unitId === "u1")?.dependsOn).toEqual(["u4"]);
    expect(stored?.units.find((unit) => unit.unitId === "u4")?.dependsOn).toBeUndefined();
    expect(stored?.readingPath).toMatchObject({ direction: "outside-in", source: "code-index", entries: ["u4"] });
    expect((await store.getReviewView(view.id))?.validation?.repairs.map((issue) => issue.rule)).toContain("V23.order");
  });

  it("§18.15 marks the view outside in without a code index, its entries read off the agent's dependencies", async () => {
    const { store, view, prepared } = await setup();
    const answer = {
      ...sample.content,
      units: sample.content.units.map((unit) => (unit.unitId === "u1" ? { ...unit, dependsOn: ["u4"] } : unit)),
      readingOrder: ["u4", "u1", "u2", "u3", "u5", "u6"],
    };
    await finalizeReviewViewRun({
      store,
      task: { id: "view-task", project: { id: 7, pathWithNamespace: "g/a" } },
      prepared,
      logs: [assistantLog(JSON.stringify(answer))],
      verifier: verifier(),
    });
    const stored = (await store.getReviewView(view.id))?.view;
    expect(stored?.readingPath).toEqual({ direction: "outside-in", source: "agent", entries: ["u4"], reordered: 0 });
    expect(stored?.dependencySource).toBeUndefined();
  });

  it("applies V14 with the review's summary and lists the linked issues (§15.2.1, §15.1.4)", async () => {
    const { store, view, prepared } = await setup();
    prepared.context = {
      review: { changeSummary: "撤销分享链接后旧链接立即失效。", findings: [] },
      issues: [1, 2, 3, 4].map((iid) => ({ iid, title: `工单 ${iid}`, description: null, notes: [], closedByMergeRequest: true, webUrl: `https://g/i/${iid}` })),
    } as unknown as PreparedReviewViewRun["context"];
    const answer = { ...sample.content, batch: { title: "撤销链接审查视图", summary: "全部 9 个差异块归入 5 个语义单元。未修改文件或推送。" } };
    await finalizeReviewViewRun({
      store,
      task: { id: "view-task", project: { id: 7, pathWithNamespace: "g/a" } },
      prepared,
      logs: [assistantLog(JSON.stringify(answer))],
      verifier: verifier(),
    });
    const stored = await store.getReviewView(view.id);
    expect(stored?.view?.batch).toEqual({ title: "撤销链接", summary: "撤销分享链接后旧链接立即失效。" });
    expect(stored?.view?.linkedIssues).toEqual([1, 2, 3].map((iid) => ({ iid, title: `工单 ${iid}`, webUrl: `https://g/i/${iid}` })));
    expect(stored?.validation?.repairs.map((issue) => issue.rule)).toEqual(expect.arrayContaining(["V14.title_process", "V14.summary_process"]));
    expect(stored?.validation?.warnings.map((issue) => issue.rule)).toContain("V15.rationale");
  });

  it("stores FAILED with the first fatal reason when the answer is not a view", async () => {
    const { store, older, view, prepared } = await setup();
    const result = await finalizeReviewViewRun({
      store, task: { id: "view-task", project: { id: 7, pathWithNamespace: "g/a" } }, prepared,
      logs: [assistantLog("我没有生成 JSON。")], verifier: verifier(),
    });
    expect(result.status).toBe("FAILED");
    const stored = await store.getReviewView(view.id);
    expect(stored?.status).toBe("FAILED");
    expect(stored?.statusReason).toBeTruthy();
    expect(stored?.validation?.fatal.length).toBeGreaterThan(0);
    expect(stored?.diff).toEqual(sample.diff);
    expect(stored?.view).toBeUndefined();
    expect((await store.getReviewView(older.id))?.status).toBe("READY");
  });

  it("stores SUPERSEDED (V9) when the MR head moved while generating", async () => {
    const { store, view, prepared } = await setup();
    await store.upsertMergeRequestLifecycle({
      projectId: 7, mergeRequestIid: 3, generation: 1, containerId: "c", workspacePath: "/w", headSha: "newer", status: "OPEN",
    });
    const result = await finalizeReviewViewRun({
      store, task: { id: "view-task", project: { id: 7, pathWithNamespace: "g/a" } }, prepared,
      logs: [assistantLog(JSON.stringify(sample.content))], verifier: verifier(),
    });
    expect(result.status).toBe("SUPERSEDED");
    expect(await store.getReviewView(view.id)).toMatchObject({ status: "SUPERSEDED" });
  });

  it("leaves a row it no longer owns alone (closed meanwhile)", async () => {
    const { store, view, prepared } = await setup();
    await store.closeReviewViews({ projectId: 7, mergeRequestIid: 3, generation: 1, closedAt: "2026-11-05T02:00:00.000Z" });
    const result = await finalizeReviewViewRun({
      store, task: { id: "view-task", project: { id: 7, pathWithNamespace: "g/a" } }, prepared,
      logs: [assistantLog(JSON.stringify(sample.content))], verifier: verifier(),
    });
    expect(result.applied).toBe(false);
    const stored = await store.getReviewView(view.id);
    expect(stored?.status).toBe("CLOSED");
    expect(stored?.view).toBeUndefined();
  });
});

describe("writeReviewViewInputs", () => {
  // The workspace is the MR author's checkout: any part of the input path may
  // be a committed symlink pointing at a server file.
  const diff: DiffSnapshot = { baseSha: "b", startSha: "s", headSha: "h", files: [], truncated: false };
  const context = {
    mergeRequest: { iid: 1, title: "t", description: null, sourceBranch: "s", targetBranch: "main" },
    repository: {},
    layout: "units" as const,
    baseSha: "b",
    headSha: "h",
    issues: [],
    review: { findings: [] },
  };
  let root: string | undefined;
  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
    root = undefined;
  });

  function setup() {
    root = mkdtempSync(path.join(tmpdir(), "review-view-inputs-"));
    const workspace = path.join(root, "workspace");
    const outside = path.join(root, "outside");
    mkdirSync(workspace);
    mkdirSync(outside);
    const victim = path.join(outside, "config.json");
    writeFileSync(victim, "server config\n");
    return { workspace, outside, victim };
  }

  it("writes both inputs into a fresh directory", async () => {
    const { workspace } = setup();
    await writeReviewViewInputs(hostAgentInputWriter(workspace), diff, context);
    expect(JSON.parse(readFileSync(path.join(workspace, ".ci-agent/review-view/context.json"), "utf8")).headSha).toBe("h");
    expect(existsSync(path.join(workspace, ".ci-agent/review-view/diff-manifest.json"))).toBe(true);
  });

  it("refuses a .ci-agent directory committed as a symlink", async () => {
    const { workspace, outside } = setup();
    symlinkSync(outside, path.join(workspace, ".ci-agent"));
    await expect(writeReviewViewInputs(hostAgentInputWriter(workspace), diff, context)).rejects.toThrow(/\.ci-agent .*not a plain directory/);
    expect(existsSync(path.join(outside, "review-view"))).toBe(false);
  });

  it("refuses a review-view directory committed as a symlink", async () => {
    const { workspace, outside } = setup();
    mkdirSync(path.join(workspace, ".ci-agent"));
    symlinkSync(outside, path.join(workspace, ".ci-agent/review-view"));
    await expect(writeReviewViewInputs(hostAgentInputWriter(workspace), diff, context)).rejects.toThrow(/not a plain directory/);
    expect(existsSync(path.join(outside, "context.json"))).toBe(false);
  });

  it("refuses context.json committed as a symlink and leaves its target untouched", async () => {
    const { workspace, victim } = setup();
    mkdirSync(path.join(workspace, ".ci-agent/review-view"), { recursive: true });
    symlinkSync(victim, path.join(workspace, ".ci-agent/review-view/context.json"));
    await expect(writeReviewViewInputs(hostAgentInputWriter(workspace), diff, context)).rejects.toThrow(/context\.json in the workspace is a symlink/);
    expect(readFileSync(victim, "utf8")).toBe("server config\n");
  });
});
