import { describe, expect, it, vi } from "vitest";

import { createEnforceServerApp } from "./helpers/enforce-app.ts";
import { buildPromptWithComposition } from "../apps/server/src/prompts.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import type { TaskQueueAdapter } from "../apps/server/src/task-queue.ts";
import type { DockerAgentRunner } from "../packages/runner/src/index.ts";
import { createEnforceWorker } from "./helpers/enforce-worker.ts";
import type { GitLabContextSnapshot, IssueContextSnapshot } from "../packages/shared/src/index.ts";

const TOKEN = "glpat-AbCdEf1234567890xyz";

/**
 * Persisting the prompt is the single most sensitive thing this system stores:
 * the assembled text carries the MR diff, the GitLab context, and the runner
 * environment exactly as they were handed to the agent.
 *
 * These cover the three properties that make it safe to store at all — it is
 * redacted before the write, it expires on its own short clock, and reading it
 * needs the same access as the task.
 */
describe("prompt text persistence", () => {
  it("redacts the token before the text is written, and keeps the original hash", async () => {
    const store = new InMemoryStore();
    const task = await createIssueTask(store);
    await runWorker(store, task.id, leakySnapshot(task.id));

    const blocks = await store.getPromptBlocks(task.id);
    expect(blocks.length).toBeGreaterThan(0);

    // Nothing stored may carry the token, in any block.
    const stored = JSON.stringify(blocks);
    expect(stored).not.toContain(TOKEN);
    expect(stored).toContain("[REDACTED]");

    // The hash is of the ORIGINAL text, so it still matches the composition
    // recorded on the task row — the hash proves which prompt ran, the text is
    // only for reading. A hash of the redacted text would prove nothing.
    const composition = (await store.getTask(task.id))?.promptComposition;
    const hashes = new Set(composition?.blocks.map((block) => block.hash));
    for (const block of blocks) {
      expect(hashes.has(block.contentHash)).toBe(true);
    }
  });

  it("keeps the text out of promptCompositionJson, which has no prompt-text TTL", async () => {
    const store = new InMemoryStore();
    const task = await createIssueTask(store);
    await runWorker(store, task.id, leakySnapshot(task.id));

    const composition = (await store.getTask(task.id))?.promptComposition;
    // Only ids and hashes. The composition column is rewritten on every task
    // update and is swept on the task's 30-day TTL, not the prompt's 7-day one,
    // so text landing there would silently outlive its retention.
    for (const block of composition?.blocks ?? []) {
      expect(Object.keys(block).sort()).toEqual(["hash", "id"]);
    }
  });

  it("expires prompt text on its own clock while the task itself survives", async () => {
    const store = new InMemoryStore();
    const task = await createIssueTask(store);
    await runWorker(store, task.id, leakySnapshot(task.id));
    expect(await store.getPromptBlocks(task.id)).not.toHaveLength(0);

    const result = await store.applyRetention({
      // Task TTL far in the past: this task is nowhere near expiry.
      terminalTaskCompletedBefore: new Date(0).toISOString(),
      closedLifecycleClosedBefore: new Date(0).toISOString(),
      closedSessionExpiredBefore: new Date(0).toISOString(),
      // Prompt text TTL in the future: everything written so far has aged out.
      promptTextCreatedBefore: new Date(Date.now() + 60_000).toISOString(),
      maxLogsPerTask: 1000,
    });

    expect(result.promptBlocksDeleted).toBeGreaterThan(0);
    expect(await store.getPromptBlocks(task.id)).toHaveLength(0);
    // The task is untouched — only its prompt text expired.
    expect(await store.getTask(task.id)).toBeDefined();
    expect((await store.getTask(task.id))?.promptComposition?.blocks.length).toBeGreaterThan(0);
  });

  it("serves a block by ordinal and 404s one that has expired", async () => {
    const store = new InMemoryStore();
    const task = await createIssueTask(store);
    // Composition and text together, the way a real run writes them: the
    // endpoint only serves text whose hash the composition still names.
    await store.updateTask(task.id, {
      promptComposition: {
        blocks: [{ id: "header", hash: "a".repeat(64) }, { id: "gitlab-context", hash: "b".repeat(64) }],
        promptHash: "c".repeat(64),
        feSkillsSnapshotHit: false,
      },
    });
    await store.setPromptBlocks(task.id, [
      { ordinal: 0, blockId: "header", contentHash: "a".repeat(64), content: "第一块内容" },
      { ordinal: 1, blockId: "gitlab-context", contentHash: "b".repeat(64), content: "第二块内容" },
    ]);
    const app = await createApp(store);

    try {
      const detail = (await app.inject({ method: "GET", url: `/api/tasks/${task.id}` }))
        .json<{ promptBlocksAvailable: number[] }>();
      // The console needs this to know which rows are clickable; offering a
      // click that 404s is worse than showing none.
      expect(detail.promptBlocksAvailable).toEqual([0, 1]);

      const block = (await app.inject({ method: "GET", url: `/api/tasks/${task.id}/prompt-blocks/1` }))
        .json<{ blockId: string; content: string }>();
      expect(block).toMatchObject({ blockId: "gitlab-context", content: "第二块内容" });

      // Past the end, and the expired case: both are "no text here".
      expect((await app.inject({ method: "GET", url: `/api/tasks/${task.id}/prompt-blocks/9` })).statusCode)
        .toBe(404);
      expect((await app.inject({ method: "GET", url: `/api/tasks/${task.id}/prompt-blocks/abc` })).statusCode)
        .toBe(404);
    } finally {
      await app.close();
    }
  });

  it("serves the whole prompt rebuilt from its blocks as layered segments (slot-prompt-preview-plan Q9)", async () => {
    const store = new InMemoryStore();
    const task = await createIssueTask(store);
    const built = buildPromptWithComposition(task, [], undefined, undefined, undefined);
    await store.updateTask(task.id, { promptComposition: built.composition });
    await store.setPromptBlocks(task.id, built.blockTexts);
    const app = await createApp(store);

    try {
      const response = await app.inject({ method: "GET", url: `/api/tasks/${task.id}/prompt-segments` });
      expect(response.statusCode).toBe(200);
      const body = response.json<{ segments: Array<{ blockId: string | null; layer: string; text: string }>; complete: boolean; fullyTracked: boolean }>();
      expect(body).toMatchObject({ complete: true, fullyTracked: true });
      expect(body.segments.map((segment) => segment.text).join("").replace(/\n{3,}/g, "\n\n")).toBe(built.prompt.replace(/\n{3,}/g, "\n\n"));
      expect(body.segments.find((segment) => segment.blockId === "task-metadata")).toMatchObject({ layer: "context" });
      expect(body.segments.find((segment) => segment.blockId === "contract-precedence")).toMatchObject({ layer: "contract" });

      await store.setPromptBlocks(task.id, []);
      expect((await app.inject({ method: "GET", url: `/api/tasks/${task.id}/prompt-segments` })).statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });

  /**
   * The composition and the block text are written separately, and each
   * swallows its own failure so a transient database error cannot fail a task
   * before the agent runs. That leaves a window where one succeeded and the
   * other did not — and stale text sitting under the new composition's
   * ordinals would be presented as an audit record of a prompt never sent.
   * Matching on hash makes the mismatch invisible instead of misleading.
   */
  it("hides stored text whose hash is not in the task's current composition", async () => {
    const store = new InMemoryStore();
    const task = await createIssueTask(store);
    await runWorker(store, task.id, leakySnapshot(task.id));
    expect((await promptBlocksAvailable(store, task.id)).length).toBeGreaterThan(0);

    // The text write succeeded for a prompt the composition no longer names —
    // exactly what a half-failed rebuild leaves behind.
    await store.setPromptBlocks(task.id, [
      { ordinal: 0, blockId: "header", contentHash: "f".repeat(64), content: "上一次运行的旧内容" },
    ]);

    expect(await promptBlocksAvailable(store, task.id)).toEqual([]);
    const app = await createApp(store);
    try {
      // And the block itself is not readable either, rather than served as if
      // it were the prompt that ran.
      expect((await app.inject({ method: "GET", url: `/api/tasks/${task.id}/prompt-blocks/0` })).statusCode)
        .toBe(404);
    } finally {
      await app.close();
    }
  });

  it("replaces blocks wholesale, so a rebuilt prompt cannot interleave with the old one", async () => {
    const store = new InMemoryStore();
    const task = await createIssueTask(store);
    await store.setPromptBlocks(task.id, [
      { ordinal: 0, blockId: "header", contentHash: "a".repeat(64), content: "旧的第一块" },
      { ordinal: 1, blockId: "context", contentHash: "b".repeat(64), content: "旧的第二块" },
      { ordinal: 2, blockId: "tail", contentHash: "c".repeat(64), content: "旧的第三块" },
    ]);
    // A retry or resumed session rebuilds the prompt, and the new one is
    // shorter. A partial overwrite would leave the old third block behind,
    // showing an operator a prompt that was never sent.
    await store.setPromptBlocks(task.id, [
      { ordinal: 0, blockId: "header", contentHash: "d".repeat(64), content: "新的第一块" },
    ]);

    const blocks = await store.getPromptBlocks(task.id);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.content).toBe("新的第一块");
  });

  /**
   * The runner log path was the one outlet the first redaction pass missed.
   * An agent that runs `printenv`, a script that echoes its credentials, or a
   * repo that talks the agent into dumping its environment would put the bot
   * PAT straight into the log table, the task log API and the console.
   */
  it("scrubs the token out of raw runner output before it is logged", async () => {
    const store = new InMemoryStore();
    const task = await createIssueTask(store);
    const runner = {
      ensurePersistentContainer: vi.fn(),
      executePromptInContainer: vi.fn(async () => 0),
      executePrompt: vi.fn(async (_options: unknown, events: {
        onStdout?: (line: string) => void;
        onStderr?: (line: string) => void;
      }) => {
        events.onStdout?.(`GITLAB_TOKEN=${TOKEN}\n`);
        events.onStderr?.(`fatal: could not read from https://oauth2:${TOKEN}@gitlab.example/g/p.git\n`);
        return 0;
      }),
    } as unknown as DockerAgentRunner;
    const worker = await createEnforceWorker(store, { ...createConfig(), gitlabToken: TOKEN }, runner, undefined, {
      workspaceProvider: {
        prepareMergeRequest: vi.fn(),
        prepareIssue: vi.fn(async () => ({ workspacePath: "/tmp/ci-agent/123-issue-7", headSha: "issue-sha" })),
        isWorkspaceDirty: vi.fn(async () => false),
        discardIssueWorkspace: vi.fn(async () => undefined),
      },
    });

    await worker.processTask(task.id);

    const logs = await store.getLogs(task.id);
    const combined = logs.map((log) => log.message).join("\n");
    expect(combined).not.toContain(TOKEN);
    // The surrounding text has to survive — the log is still what an operator
    // reads to work out what the agent did.
    expect(combined).toContain("GITLAB_TOKEN=[REDACTED]");
    expect(combined).toContain("gitlab.example/g/p.git");
  });
});

function leakySnapshot(taskId: string): IssueContextSnapshot {
  return {
    contextSnapshotId: "ctx-prompt",
    taskId,
    trigger: "ISSUE_ASSIGNED_PLAN",
    selector: "issue-plan",
    contextFetchedAt: "2026-08-27T00:05:00.000Z",
    maxItems: 5,
    maxBytes: 1000,
    includedBytes: 24,
    truncated: false,
    omittedItemCount: 0,
    redaction: { applied: false, rules: [] },
    projectId: 123,
    issue: {
      iid: 7,
      title: "Plan rollout",
      // The token arrives as prose a human pasted, which no key-name rule finds.
      description: `Use ${TOKEN} to run it.`,
      state: "opened",
      webUrl: "https://gitlab.example/group/project/-/issues/7",
      updatedAt: "2026-08-27T00:00:00.000Z",
    },
    notes: [],
  };
}

async function runWorker(store: InMemoryStore, taskId: string, snapshot: GitLabContextSnapshot) {
  const runner = {
    ensurePersistentContainer: vi.fn(),
    executePromptInContainer: vi.fn(async () => 0),
    executePrompt: vi.fn(async () => 0),
  } as unknown as DockerAgentRunner;
  const worker = await createEnforceWorker(store, { ...createConfig(), gitlabToken: TOKEN }, runner, undefined, {
    workspaceProvider: {
      prepareMergeRequest: vi.fn(),
      prepareIssue: vi.fn(async () => ({ workspacePath: "/tmp/ci-agent/123-issue-7", headSha: "issue-sha" })),
      isWorkspaceDirty: vi.fn(async () => false),
      discardIssueWorkspace: vi.fn(async () => undefined),
    },
    contextProvider: {
      getIssueContext: vi.fn(async () => snapshot as IssueContextSnapshot),
      hasNewerRelevantIssueNote: vi.fn(async () => false),
    },
  });
  await worker.processTask(taskId);
}

/** The `promptBlocksAvailable` the detail endpoint would report. */
async function promptBlocksAvailable(store: InMemoryStore, taskId: string): Promise<number[]> {
  const app = await createApp(store);
  try {
    return (await app.inject({ method: "GET", url: `/api/tasks/${taskId}` }))
      .json<{ promptBlocksAvailable: number[] }>().promptBlocksAvailable;
  } finally {
    await app.close();
  }
}

let counter = 0;

async function createIssueTask(store: InMemoryStore) {
  counter += 1;
  return store.createTask({
    trigger: "ISSUE_ASSIGNED_PLAN",
    project: { id: 123, pathWithNamespace: "group/project" },
    issue: { iid: 7, title: "Plan rollout", description: "Need a plan.", state: "opened" },
    agent: "codex",
    payload: { object_kind: "issue" },
    rerunReason: `prompt-${counter}`,
  });
}

async function createApp(store: InMemoryStore) {
  return createEnforceServerApp({
    config: createConfig(),
    store,
    queue: {
      enqueue: vi.fn(async () => undefined),
      enqueueReportRetry: vi.fn(async () => undefined),
      start: vi.fn(),
      close: vi.fn(async () => undefined),
    } satisfies TaskQueueAdapter,
    runner: {
      ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-45"),
      stopPersistentContainer: vi.fn(async () => undefined),
    } as unknown as DockerAgentRunner,
  });
}

function createConfig(): AppConfig {
  return {
    port: 8787,
    publicBaseUrl: "https://ci-agent.example",
    gitlabUrl: "https://gitlab.example",
    gitlabToken: "token",
    botUsername: "labmate",
    agentGitUserName: "dev-agent-bot",
    agentGitUserEmail: "dev-agent@users.noreply.github.com",
    ignoredUsers: [],
    mrAutoFixEnabled: true,
    defaultAgent: "codex",
    runnerImage: "runner:latest",
    workspaceRoot: "/tmp/ci-agent",
    defaultBranch: "main",
    retention: {
      workspaceTtlDays: 30,
      terminalTaskTtlDays: 30,
      closedLifecycleTtlDays: 30,
      closedSessionTtlDays: 7,
      maxLogsPerTask: 1000,
      promptTextTtlDays: 7,
      sweepIntervalMs: 21_600_000,
      browserArtifactTtlDays: 30,
      browserVideoTtlDays: 7,
      workspaceDeletesPerSweep: 5,
      workspaceDeletePauseMs: 5_000,
    },
  } as AppConfig;
}
