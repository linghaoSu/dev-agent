import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_REVIEW_VIEW_CONFIG, type AppConfig } from "../apps/server/src/config.ts";
import { createCodexNativeOAuthCredentialDelivery, createCredentialDeliveryRegistry } from "../apps/server/src/credential-delivery.ts";
import { createProxyTaskTokenService } from "../apps/server/src/proxy-task-token.ts";
import { GitLabReporter } from "../apps/server/src/reporter.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import type { WorkerPreparationDependencies } from "../apps/server/src/worker.ts";
import { createEnforceWorker } from "./helpers/enforce-worker.ts";
import { enforceCredentialId } from "./helpers/enforce-fixture.ts";
import type { BatchExecutionOptions, DockerAgentRunner, RunnerEvents } from "../packages/runner/src/index.ts";

/**
 * A batched review view through the real Worker (review-view-design §13.2,
 * §17): one MR_REVIEW_VIEW task runs a planning round on the review's codex
 * session (cold-starting when the resume fails), then the group rounds in
 * parallel, each in a fresh session with its own inputs and execution id;
 * every round is logged under its own heading as one block, every round's
 * tokens count, and groups are published as they finish.
 */

const CWD = "/work-123-mr-7";

let dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

/** Three code files in two directories, all changed: over a two-file budget. */
function gitRepo(): { workspace: string; base: string; head: string } {
  const dir = tempDir("review-view-batch-worker-");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  mkdirSync(path.join(dir, "server"));
  mkdirSync(path.join(dir, "web"));
  const write = (version: string) => {
    writeFileSync(path.join(dir, "server/a.go"), `package server\n\nfunc A() string {\n\treturn "${version}"\n}\n`);
    writeFileSync(path.join(dir, "server/b.go"), `package server\n\nfunc B() string {\n\treturn "${version}"\n}\n`);
    writeFileSync(path.join(dir, "web/c.ts"), `export const c = "${version}";\n`);
  };
  write("old");
  git("add", ".");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  write("new");
  git("add", ".");
  git("commit", "-qm", "head");
  return { workspace: dir, base, head: git("rev-parse", "HEAD") };
}

const frame = (value: unknown) => `${JSON.stringify(value)}\n`;
const agentMessage = (text: string) => frame({ type: "item.completed", item: { type: "agent_message", text } });

const reviewAnswer = JSON.stringify({
  changeSummary: "返回值改为 new",
  comments: [{ category: "suggestion", severity: "low", title: "常量可以集中", body: "body", path: "web/c.ts", line: 1 }],
});

const planAnswer = JSON.stringify({
  batch: { title: "返回值统一改为 new", summary: "服务端两个函数与前端常量一起改。" },
  groups: [
    { groupId: "g1", title: "服务端返回值", summary: "A 与 B 改为返回 new。", fileIds: ["f1", "f2"] },
    { groupId: "g2", title: "前端常量", summary: "常量 c 改为 new。", fileIds: ["f3"] },
  ],
});

/** §17.2: the input directory the prompt names for this round; the top directory for a single round. */
function inputDirOf(prompt: string): string {
  return /`(\.ci-agent\/review-view\/groups\/g\d+)\/diff-manifest\.json`/.exec(prompt)?.[1] ?? ".ci-agent/review-view";
}

/** A group answer covering every hunk of the manifest the round was given, citing one source line. */
function groupAnswer(workspace: string, prompt: string): string {
  const manifest = JSON.parse(readFileSync(path.join(workspace, inputDirOf(prompt), "diff-manifest.json"), "utf8")) as {
    files: Array<{ newPath: string; hunks: Array<{ hunkId: string; newStart: number }> }>;
  };
  const first = manifest.files[0]!;
  return JSON.stringify({
    schemaVersion: 1,
    batch: { title: "本组改动", summary: "返回值改为 new。" },
    units: [{
      unitId: "u1",
      title: "返回值改为 new",
      tier: "agentic",
      tierReason: "机械替换",
      hunkIds: manifest.files.flatMap((file) => file.hunks.map((hunk) => hunk.hunkId)),
      narrative: {
        facts: [{ text: "返回值改为 new。", evidenceId: "e1" }],
        briefed: [{ text: "统一返回值。" }],
        explained: [{ text: "所有调用方都会看到新值。" }],
        guided: [{ text: "无需人工决定。" }],
      },
      suggestion: { verdict: "approve", items: [] },
    }],
    evidence: [{ id: "e1", kind: "source", label: "源码", path: first.newPath, startLine: 1 }],
  });
}

function config(codexHome: string, patch: Partial<AppConfig> = {}): AppConfig {
  return {
    port: 8787,
    publicBaseUrl: "https://agent.example",
    gitlabUrl: "https://gitlab.example",
    gitlabToken: "token",
    botUsername: "labmate",
    agentGitUserName: "bot",
    agentGitUserEmail: "bot@example.com",
    ignoredUsers: [],
    mrAutoFixEnabled: false,
    defaultAgent: "codex",
    runnerImage: "runner:latest",
    workspaceRoot: "/tmp/ci-agent",
    defaultBranch: "main",
    codexHome,
    reviewView: { ...DEFAULT_REVIEW_VIEW_CONFIG, batchMaxFiles: 2 },
    ...patch,
  };
}

interface Run {
  kind: "review" | "plan" | "group";
  prompt: string;
  resumed?: string;
  forked?: string;
  executionId?: string;
  signal?: AbortSignal;
}

type Behaviour = (run: Run, index: number) => { exitCode?: number; message?: string; before?: () => Promise<void> } | undefined;

async function setup(behaviour: Behaviour = () => undefined, configPatch: Partial<AppConfig> = {}) {
  const { workspace, base, head } = gitRepo();
  const credentialsRoot = tempDir("review-view-batch-credentials-");
  const codexHome = path.join(credentialsRoot, "gateway-history");
  const sessions = path.join(codexHome, "sessions", "2026", "11", "05");
  mkdirSync(sessions, { recursive: true });
  const store = new InMemoryStore();
  const workerConfig = config(codexHome, { credentialsRoot, credentialsRootHost: credentialsRoot, ...configPatch });
  const tokens = createProxyTaskTokenService(store);
  const delivery = createCodexNativeOAuthCredentialDelivery({ config: workerConfig, tokens });
  // §14: views are opt-in per project.
  await store.updateProjectSettings(123, { reviewViewMode: "on", reviewViewTiming: "immediate" });
  const gitlab = {
    createMergeRequestNote: vi.fn(async () => ({ id: 501 })),
    createIssueNote: vi.fn(async () => undefined),
    updateMergeRequestNote: vi.fn(async () => undefined),
    createMergeRequestDiscussion: vi.fn(async () => ({ id: "disc-1", notes: [{ id: 901 }] })),
    getMergeRequest: vi.fn(async () => ({
      title: "Return new",
      description: "",
      source_branch: "feature",
      target_branch: "main",
      diff_refs: { base_sha: base, start_sha: base, head_sha: head },
      changes_count: "3",
    })),
    listMergeRequestClosesIssues: vi.fn(async () => []),
    getIssue: vi.fn(async () => { throw new Error("unexpected"); }),
    listIssueNotes: vi.fn(async () => []),
    createDraftMergeRequest: vi.fn(async () => { throw new Error("unexpected"); }),
  };
  const reporter = new GitLabReporter(gitlab as never, "https://agent.example");
  const runs: Run[] = [];
  let sessionCount = 0;
  const usage = new Map<string, { input: number; output: number }>();
  const runner = {
    ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-7"),
    checkAuth: vi.fn(async () => 0),
    executePromptInContainer: vi.fn(async (options: BatchExecutionOptions, events: RunnerEvents) => {
      const resume = options.continuation?.kind === "resume" ? options.continuation.id : undefined;
      const fork = options.continuation?.kind === "fork" ? options.continuation.id : undefined;
      const kind: Run["kind"] = options.prompt.includes("Review view plan contract:")
        ? "plan"
        : options.prompt.includes("Review view result contract:") ? "group" : "review";
      const run: Run = {
        kind,
        prompt: options.prompt,
        ...(resume ? { resumed: resume } : {}),
        ...(fork ? { forked: fork } : {}),
        ...(options.executionId ? { executionId: options.executionId } : {}),
        ...(options.abortSignal ? { signal: options.abortSignal } : {}),
      };
      runs.push(run);
      const plan = behaviour(run, runs.length - 1);
      await plan?.before?.();
      if (plan?.exitCode) {
        return plan.exitCode;
      }
      // A cold or forked run leaves a new Codex exec session behind, as the real CLI does.
      let thread = resume;
      if (!thread) {
        sessionCount += 1;
        thread = `sess-${sessionCount}`;
        writeFileSync(
          path.join(sessions, `rollout-${sessionCount}.jsonl`),
          frame({ type: "session_meta", payload: { id: thread, cwd: CWD, originator: "codex_exec", source: "exec" } }),
        );
      }
      // Usage is cumulative per session, and a fork starts from its parent's (as codex 0.167 reports it).
      const before = usage.get(resume ?? fork ?? "") ?? { input: 0, output: 0 };
      const after = { input: before.input + 100, output: before.output + 10 };
      usage.set(thread, after);
      events.onStdout?.(frame({ type: "thread.started", thread_id: thread }));
      events.onStdout?.(agentMessage(plan?.message ?? (kind === "review" ? reviewAnswer : kind === "plan" ? planAnswer : groupAnswer(options.workspaceHostPath ?? workspace, options.prompt))));
      events.onStdout?.(frame({ type: "turn.completed", usage: { input_tokens: after.input, cached_input_tokens: 0, output_tokens: after.output } }));
      return 0;
    }),
  } as unknown as DockerAgentRunner;
  // §17.2: a review view runs in a disposable container (executePrompt); everything else in the MR's.
  (runner as unknown as { executePrompt: unknown }).executePrompt = (runner as unknown as { executePromptInContainer: unknown }).executePromptInContainer;
  const deps: WorkerPreparationDependencies = {
    credentialDelivery: delivery,
    credentialDeliveries: createCredentialDeliveryRegistry([delivery]),
    codexGatewayHistory: {
      prepare: async () => ({
        home: codexHome,
        sessionsHostPath: path.join(codexHome, "sessions"),
        release: async () => undefined,
      }),
    },
    ownDockerDisposableCredential: async () => { throw new Error("Unexpected native credential reservation"); },
    workspaceProvider: {
      prepareMergeRequest: vi.fn(async () => ({ workspacePath: workspace, headSha: head })),
      prepareIssue: vi.fn(async () => { throw new Error("unexpected"); }),
      isWorkspaceDirty: vi.fn(async () => false),
      discardIssueWorkspace: vi.fn(async () => undefined),
    },
    gitlabClient: gitlab as never,
    enqueueTask: async () => undefined,
  };
  const worker = await createEnforceWorker(store, workerConfig, runner, reporter, deps);
  const reservation = await store.reserveMergeRequestReviewTask({
    trigger: "MR_ASSIGNED_REVIEW",
    project: { id: 123, pathWithNamespace: "group/project", defaultBranch: "main" },
    mergeRequest: { iid: 7, title: "Return new", sourceBranch: "feature", targetBranch: "main", webUrl: "https://gitlab.example/group/project/-/merge_requests/7" },
    agent: "codex",
    payload: { object_kind: "merge_request" },
    headSha: head,
  });
  const reviewTaskId = reservation.enqueueTaskId ?? reservation.task!.id;
  await worker.processTask(reviewTaskId);
  const generating = (await store.getLatestReviewView(123, 7))!;
  const runView = async () => {
    await worker.processTask(generating.viewTaskId!);
    return {
      task: (await store.getTask(generating.viewTaskId!))!,
      view: (await store.getReviewView(generating.id))!,
      logs: await store.getLogs(generating.viewTaskId!),
      viewRuns: runs.slice(1),
    };
  };
  return { store, runs, runView, head, workspace, runner, credentialsRoot, tokens };
}

describe("batched review view through the worker (§13.2, §17)", () => {
  it("plans on the review's session, organizes the groups in parallel forks of it, and publishes the merged view", async () => {
    const { runs, runView, runner, credentialsRoot, tokens } = await setup();
    expect(runs.map((run) => run.kind)).toEqual(["review"]);

    const issue = vi.spyOn(tokens, "issue");
    const { task, view, logs, viewRuns } = await runView();

    expect(task.status).toBe("COMPLETED");
    expect(task.payload).toMatchObject({
      providerResolved: { actual: "custom", gateway: "codex-native-oauth", credentialId: enforceCredentialId("codex") },
    });
    expect(issue).toHaveBeenCalledOnce();
    expect(issue).toHaveBeenCalledWith(expect.objectContaining({ taskId: task.id }));
    const { token } = await issue.mock.results[0]!.value;
    const launches = vi.mocked(runner.executePrompt).mock.calls.slice(1);
    expect(launches).toHaveLength(3);
    for (const [launch] of launches) {
      expect(launch.env?.CODEX_API_KEY).toBe(token);
      expect(launch.commandConfig?.overrides).toContain("model_provider=ci_agent_chatgpt_oauth");
      expect(launch.volumeMounts?.map((mount) => mount.source)).toContain(path.join(credentialsRoot, "gateway-history", "sessions"));
      expect(launch.volumeMounts?.map((mount) => mount.source)).not.toContain(path.join(credentialsRoot, enforceCredentialId("codex")));
      expect(launch.reserveDisposableCredential).toBeUndefined();
    }
    expect(await tokens.resolve(token)).toBeUndefined();
    expect(viewRuns.map((run) => run.kind)).toEqual(["plan", "group", "group"]);
    // The plan continues the review's session; every group forks the session the plan left.
    expect(viewRuns.map((run) => run.resumed ?? (run.forked ? `fork ${run.forked}` : "cold"))).toEqual(["sess-1", "fork sess-1", "fork sess-1"]);
    // Parallel rounds start in either order.
    expect(viewRuns[0]!.executionId).toBeUndefined();
    expect(viewRuns.slice(1).map((run) => run.executionId).sort()).toEqual([`${task.id}-g1`, `${task.id}-g2`]);
    expect(viewRuns[0]!.prompt).toContain(".ci-agent/review-view/plan-manifest.json");
    expect(viewRuns[0]!.prompt).not.toContain("Review view result contract:");
    const groupPrompts = viewRuns.slice(1).map((run) => run.prompt).sort();
    expect(groupPrompts[0]).toContain("Review view group round 1 of 2:");
    expect(groupPrompts[0]).toContain("`.ci-agent/review-view/groups/g1/diff-manifest.json` lists only this group's hunks");
    expect(groupPrompts[0]).toContain("This round continues a copy of the planning conversation");
    expect(groupPrompts[1]).toContain("Review view group round 2 of 2:");
    expect(groupPrompts[1]).toContain("`.ci-agent/review-view/groups/g2/diff-manifest.json`");

    expect(view.status).toBe("READY");
    expect(view.progress ?? null).toBeNull();
    const content = view.view!;
    expect(content.batch).toEqual({ title: "返回值统一改为 new", summary: "服务端两个函数与前端常量一起改。" });
    expect(content.groups.map((group) => [group.groupId, group.title, group.unitIds, group.status])).toEqual([
      ["g1", "服务端返回值", ["g1.u1"], "ok"],
      ["g2", "前端常量", ["g2.u1"], "ok"],
    ]);
    expect(content.units.map((unit) => [unit.unitId, unit.hunkIds])).toEqual([["g1.u1", ["f1.h1", "f2.h1"]], ["g2.u1", ["f3.h1"]]]);
    expect(content.units.some((unit) => unit.placeholder)).toBe(false);
    expect(content.evidence.map((item) => [item.id, item.verification, item.anchor])).toEqual([
      // Anchors keep the snapshot's own hunk ids, whichever group cites them.
      ["g1.e1", "verified", { hunkId: "f1.h1", newLine: 1 }],
      ["g2.e1", "verified", { hunkId: "f3.h1", newLine: 1 }],
    ]);
    expect(content.units[1]!.narrative.facts[0]!.evidenceId).toBe("g2.e1");
    // Three rounds of 110 tokens each, all on this task: a fork's usage counts on from its parent's.
    expect(view.stats).toMatchObject({ units: 2, hunks: 3, tokens: 330 });
    const forkFrames = logs.filter((log) => log.message.includes('"type":"thread.forked"'));
    expect(forkFrames.map((log) => JSON.parse(log.message))).toEqual([
      { type: "thread.forked", thread_id: expect.stringMatching(/^sess-/), forked_from: "sess-1" },
      { type: "thread.forked", thread_id: expect.stringMatching(/^sess-/), forked_from: "sess-1" },
    ]);

    const system = logs.filter((log) => log.stream === "system").map((log) => log.message);
    const at = (text: string) => system.findIndex((message) => message.includes(text));
    expect(at("审查视图 · 规划")).toBeGreaterThanOrEqual(0);
    expect(at("审查视图 · 规划")).toBeLessThan(at("Review view plan: 2 groups"));
    expect(at("Review view plan: 2 groups")).toBeLessThan(at("审查视图 · 第 1/2 组「服务端返回值」"));
    expect(at("Review view plan: 2 groups")).toBeLessThan(at("审查视图 · 第 2/2 组「前端常量」"));
    expect(at("审查视图 · 第 1/2 组「服务端返回值」")).toBeLessThan(at("Review view group 1/2 organized: 1 units"));
    expect(at("审查视图 · 第 2/2 组「前端常量」")).toBeLessThan(at("Review view group 2/2 organized"));
    expect(system.at(-1)).toBe("Task completed");
  });

  it("writes each parallel round's output as one block, so sessions never interleave and every token counts", async () => {
    // Both group rounds are held until the other has started, so they truly overlap.
    let started = 0;
    let release!: () => void;
    const bothStarted = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { store, runView } = await setup((run) => (run.kind === "group"
      ? {
          before: async () => {
            started += 1;
            if (started === 2) release();
            await bothStarted;
          },
        }
      : undefined));

    const { task, view, logs } = await runView();

    expect(task.status).toBe("COMPLETED");
    expect(view.status).toBe("READY");
    const stdout = logs.filter((log) => log.stream === "stdout").map((log) => JSON.parse(log.message) as { type: string; thread_id?: string });
    // Per session: thread.started, the message and turn.completed sit next to each other.
    const threads = stdout.flatMap((frame, index) => (frame.type === "thread.started" ? [index] : []));
    for (const start of threads) {
      expect(stdout.slice(start, start + 3).map((frame) => frame.type)).toEqual(["thread.started", "item.completed", "turn.completed"]);
    }
    expect(view.stats?.tokens).toBe(330);
    const events = await store.listTokenUsageEvents("2000-01-01T00:00:00.000Z", "2100-01-01T00:00:00.000Z", { projectId: 123 });
    const viewEvents = events.filter((event) => event.taskId === task.id);
    expect(viewEvents.map((event) => event.totalTokens)).toEqual([110, 110, 110]);
    expect(new Set(viewEvents.map((event) => event.source)).size).toBe(3);
  });

  it("runs the groups one after another with REVIEW_VIEW_GROUP_CONCURRENCY=1", async () => {
    let running = 0;
    let peak = 0;
    const { runView } = await setup(
      (run) => (run.kind === "group"
        ? {
            before: async () => {
              running += 1;
              peak = Math.max(peak, running);
              await new Promise((resolve) => setTimeout(resolve, 20));
              running -= 1;
            },
          }
        : undefined),
      { reviewView: { ...DEFAULT_REVIEW_VIEW_CONFIG, batchMaxFiles: 2, groupConcurrency: 1 } },
    );
    const { view } = await runView();
    expect(view.status).toBe("READY");
    expect(peak).toBe(1);
  });

  it("cold-starts a planning round whose resume fails", async () => {
    const { runView } = await setup((run) => (run.kind === "plan" && run.resumed ? { exitCode: 1 } : undefined));

    const { task, view, viewRuns, logs } = await runView();

    expect(task.status).toBe("COMPLETED");
    // The cold plan opens sess-2; the groups fork that one.
    expect(viewRuns.map((run) => [run.kind, run.resumed ?? run.forked ?? "cold"])).toEqual([
      ["plan", "sess-1"],
      ["plan", "cold"],
      ["group", "sess-2"],
      ["group", "sess-2"],
    ]);
    expect(view.status).toBe("READY");
    expect(view.view!.groups.every((group) => group.status === "ok")).toBe(true);
    expect(logs.some((log) => log.message.includes("Native resume failed; fallback used: codex exec resume sess-1 exited with code 1"))).toBe(true);
  });

  it("starts a group cold when its fork fails, as with a CLI that has no `exec fork`", async () => {
    const { runView } = await setup((run) => (run.forked ? { exitCode: 2 } : undefined));

    const { task, view, viewRuns, logs } = await runView();

    expect(task.status).toBe("COMPLETED");
    expect(viewRuns.map((run) => [run.kind, run.resumed ?? (run.forked ? "fork" : "cold")]).sort()).toEqual([
      ["group", "cold"], ["group", "cold"], ["group", "fork"], ["group", "fork"], ["plan", "sess-1"],
    ]);
    const coldPrompts = viewRuns.filter((run) => run.kind === "group" && !run.forked).map((run) => run.prompt);
    expect(coldPrompts.every((prompt) => prompt.includes("This round starts a fresh session."))).toBe(true);
    expect(logs.filter((log) => log.message.includes("fork of sess-1 failed (Runner exited with code 2); starting cold"))).toHaveLength(2);
    expect(view.status).toBe("READY");
    expect(view.view!.groups.every((group) => group.status === "ok")).toBe(true);
    // The failed forks used nothing; plan + two cold rounds.
    expect(view.stats?.tokens).toBe(330);
  });

  it("covers a group whose round fails and keeps the task and the view going", async () => {
    const { runView } = await setup((run) => (run.kind === "group" && run.prompt.includes("group round 2 of 2") ? { exitCode: 3 } : undefined));

    const { task, view } = await runView();

    expect(task.status).toBe("COMPLETED");
    expect(view.status).toBe("READY");
    expect(view.view!.groups.map((group) => [group.title, group.status])).toEqual([["服务端返回值", "ok"], ["前端常量", "failed"]]);
    expect(view.view!.units.at(-1)).toMatchObject({ unitId: "g2.u1", title: "未整理：前端常量", tier: "human", synthetic: true, hunkIds: ["f3.h1"] });
    expect(view.validation!.repairs.find((issue) => issue.rule === "V11.group_failed")!.message).toContain("Runner exited with code 3");
  });

  it("falls back to directory groups when the plan answer is unusable", async () => {
    const { runView } = await setup((run) => (run.kind === "plan" ? { message: "我不知道怎么分" } : undefined));

    const { view } = await runView();

    expect(view.status).toBe("READY");
    expect(view.view!.groups.map((group) => [group.title, group.synthetic])).toEqual([["server/", true], ["web/", true]]);
    expect(view.view!.batch.title).toBe("Return new");
    expect(view.validation!.repairs[0]).toMatchObject({ rule: "V11.plan_failed", path: "plan" });
  });

  it("stops at the next group once the MR has a new head, and the view is SUPERSEDED", async () => {
    let store!: InMemoryStore;
    const context = await setup((run) => (run.kind === "group" && run.prompt.includes("group round 1 of 2")
      ? {
          before: async () => {
            const lifecycle = (await store.getMergeRequestLifecycle(123, 7))!;
            await store.upsertMergeRequestLifecycle({ ...lifecycle, headSha: "f".repeat(40) });
          },
        }
      : undefined), { reviewView: { ...DEFAULT_REVIEW_VIEW_CONFIG, batchMaxFiles: 2, groupConcurrency: 1 } });
    store = context.store;

    const { task, view, viewRuns } = await context.runView();

    expect(task.status).toBe("COMPLETED");
    expect(viewRuns.map((run) => run.kind)).toEqual(["plan", "group"]);
    expect(view.status).toBe("SUPERSEDED");
    // Nothing was finished: no content is kept.
    expect(view.view ?? null).toBeNull();
    expect(view.validation!.fatal[0]).toMatchObject({ rule: "V9.stale" });
  });

  it("keeps the groups already published when a new head arrives, and aborts the rounds still running", async () => {
    let store!: InMemoryStore;
    const signals: AbortSignal[] = [];
    const context = await setup((run) => {
      if (run.kind !== "group" || !run.prompt.includes("group round 2 of 2")) {
        return undefined;
      }
      return {
        exitCode: 143,
        before: async () => {
          // Group 1 is published while group 2 runs; then the new head lands and group 2 is killed.
          for (let i = 0; i < 200 && (await store.getReviewView((await store.getLatestReviewView(123, 7))!.id))!.view?.groups[0]?.status !== "ok"; i += 1) {
            await new Promise((resolve) => setTimeout(resolve, 5));
          }
          const lifecycle = (await store.getMergeRequestLifecycle(123, 7))!;
          await store.upsertMergeRequestLifecycle({ ...lifecycle, headSha: "f".repeat(40) });
          signals.push(run.signal!);
          await new Promise<void>((resolve) => (run.signal!.aborted ? resolve() : run.signal!.addEventListener("abort", () => resolve(), { once: true })));
        },
      };
    });
    store = context.store;
    vi.useFakeTimers({ toFake: ["setInterval"] });
    try {
      const pending = context.runView();
      // The stale check runs on a timer while rounds are out.
      for (let i = 0; i < 400 && signals.length === 0; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      vi.advanceTimersByTime(30_000);
      const { task, view } = await pending;
      expect(signals[0]!.aborted).toBe(true);
      expect(task.status).toBe("COMPLETED");
      expect(view.status).toBe("SUPERSEDED");
      expect(view.view!.groups.map((group) => [group.title, group.status])).toEqual([["服务端返回值", "ok"], ["前端常量", "failed"]]);
      expect(view.view!.units.map((unit) => unit.unitId)).toEqual(["g1.u1", "g2.u1"]);
      expect(view.view!.units[1]!.narrative.facts[0]!.text).toContain("生成在完成前停止");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a small MR in a single round with the unchanged prompt", async () => {
    const { runView } = await setup(() => undefined, { reviewView: { ...DEFAULT_REVIEW_VIEW_CONFIG } });

    const { view, viewRuns } = await runView();

    expect(viewRuns.map((run) => run.kind)).toEqual(["group"]);
    expect(viewRuns[0]!.prompt).not.toContain("Review view group round");
    expect(view.status).toBe("READY");
    expect(view.view!.groups.map((group) => group.groupId)).toEqual(["g1"]);
    expect(view.view!.units.map((unit) => unit.unitId)).toEqual(["u1"]);
  });
});
