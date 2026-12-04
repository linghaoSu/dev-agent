// D-17 (docs/design/debt-list.md), second part: a slash command the bot
// ignores because it no longer works on the MR (lifecycle CLOSED, or the MR is
// no longer open) now gets the reason posted on the MR, worked out from
// GitLab's live MR (apps/server/src/http/closed-lifecycle-reply.ts). The HTTP
// answer is unchanged.

import { afterEach, describe, expect, it, vi } from "vitest";

import { createEnforceServerApp } from "./helpers/enforce-app.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import type { TaskQueueAdapter } from "../apps/server/src/task-queue.ts";
import { closedCommandCause, closedCommandNote, explainClosedCommand, isClosedCommandAnswer } from "../apps/server/src/http/closed-lifecycle-reply.ts";
import { REQUEST_PATH_STATUS_NOTE_WRITEBACK_TIMEOUT_MS } from "../apps/server/src/status-note.ts";
import type { DockerAgentRunner } from "../packages/runner/src/index.ts";
import type { GitLabWebhookPayload } from "../packages/shared/src/index.ts";

const PROJECT_ID = 123;
const MR_IID = 45;
const BOT = "labmate";

function createConfig(): AppConfig {
  return {
    port: 8787,
    publicBaseUrl: "http://localhost:8787",
    gitlabUrl: "https://gitlab.example",
    gitlabToken: "token",
    botUsername: BOT,
    agentGitUserName: "dev-agent-bot",
    agentGitUserEmail: "dev-agent@users.noreply.github.com",
    ignoredUsers: [],
    mergeRequestReviewTrigger: "reviewer",
    mrAutoFixEnabled: false,
    defaultAgent: "codex",
    runnerImage: "runner:latest",
    workspaceRoot: "/tmp/ci-agent",
    defaultBranch: "main",
  } as AppConfig;
}

function createQueue(): TaskQueueAdapter {
  return {
    enqueue: vi.fn(async () => undefined),
    enqueueReportRetry: vi.fn(async () => undefined),
    start: vi.fn(),
    close: vi.fn(async () => undefined),
  };
}

function createRunner(): DockerAgentRunner {
  return {
    ensurePersistentContainer: vi.fn(async () => "ci-agent-mr-123-45"),
    stopPersistentContainer: vi.fn(async () => undefined),
    executePromptInContainer: vi.fn(async () => 0),
    executePrompt: vi.fn(async () => 0),
  } as unknown as DockerAgentRunner;
}

function commandNote(note: string, mergeRequestState = "opened"): GitLabWebhookPayload {
  return {
    object_kind: "note",
    // A numeric id: write commands (/fix) check the member's access level by it.
    user: { id: 7, username: "driver" },
    project: {
      id: PROJECT_ID,
      path_with_namespace: "group/project",
      web_url: "https://gitlab.example/group/project",
      default_branch: "main",
    },
    object_attributes: { note, noteable_type: "MergeRequest" },
    merge_request: {
      iid: MR_IID,
      title: "Add feature",
      state: mergeRequestState,
      source_branch: "feature",
      target_branch: "main",
      last_commit: { id: "sha-head" },
    },
  } as GitLabWebhookPayload;
}

/** GitLab's live MR as the stub serves it. */
interface LiveMr {
  state: string;
  reviewers: string[];
  fails?: boolean;
  noteFails?: boolean;
}

async function createHarness(live: LiveMr) {
  const store = new InMemoryStore();
  const createMergeRequestNote = vi.fn(async () => {
    if (live.noteFails) throw new Error("note writeback failed");
    return { id: 1 };
  });
  const app = await createEnforceServerApp({
    config: createConfig(),
    store,
    queue: createQueue(),
    runner: createRunner(),
    gitlabClient: {
      getMergeRequest: vi.fn(async () => {
        if (live.fails) throw new Error("GitLab unavailable");
        return { state: live.state, sha: "sha-head", reviewers: live.reviewers.map((username) => ({ username })) };
      }),
      getProjectMemberAccessLevel: vi.fn(async () => 30),
      createMergeRequestNote,
    } as unknown as NonNullable<Parameters<typeof createEnforceServerApp>[0]["gitlabClient"]>,
  });
  const post = async (payload: GitLabWebhookPayload) => {
    const response = await app.inject({ method: "POST", url: "/gitlab/webhook", payload });
    expect(response.statusCode).toBe(200);
    return response.json<Record<string, unknown>>();
  };
  /** Bodies of the notes posted to say why a command did not run. */
  const reasonNotes = () => createMergeRequestNote.mock.calls
    .map((call) => (call as unknown as [{ body: string }])[0].body)
    .filter((body) => body.includes("未执行"));
  return { store, post, reasonNotes, close: () => app.close() };
}

describe("a slash command on an MR the bot no longer works on (D-17)", () => {
  it.each([
    ["the bot is not a reviewer", { state: "opened", reviewers: [] }, "机器人当前不是这个 MR 的评审人（Reviewer）"],
    ["the bot is still a reviewer (stopped, e.g. by /cancel)", { state: "opened", reviewers: [BOT] }, "工作已停止（例如发过 `/cancel`）"],
    ["the MR is merged", { state: "merged", reviewers: [BOT] }, "这个 MR 已合并"],
    ["GitLab cannot be read", { state: "opened", reviewers: [], fails: true }, "可能是 MR 已关闭或合并"],
  ] satisfies Array<[string, LiveMr, string]>)("on a CLOSED lifecycle posts why /review did not run when %s", async (_name, live, reason) => {
    const harness = await createHarness(live);
    try {
      await harness.store.closeMergeRequestLifecycle(PROJECT_ID, MR_IID);

      const answer = await harness.post(commandNote("/review please"));

      expect(answer).toMatchObject({ status: "ignored", reason: "merge_request_lifecycle_closed" });
      expect(await harness.store.listTasks()).toEqual([]);
      const notes = harness.reasonNotes();
      expect(notes).toHaveLength(1);
      expect(notes[0]).toContain("`/review` 未执行");
      expect(notes[0]).toContain(reason);
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("posts why /fix did not run on an MR GitLab has closed", async () => {
    const harness = await createHarness({ state: "closed", reviewers: [BOT] });
    try {
      const answer = await harness.post(commandNote("/fix --no-plan implement it", "closed"));

      expect(answer).toMatchObject({ status: "ignored", reason: "merge_request_not_open" });
      expect(harness.reasonNotes()).toEqual([expect.stringContaining("`/fix` 未执行：这个 MR 已关闭")]);
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("answers as before when the reason cannot be posted", async () => {
    const harness = await createHarness({ state: "opened", reviewers: [], noteFails: true });
    try {
      await harness.store.closeMergeRequestLifecycle(PROJECT_ID, MR_IID);
      expect(await harness.post(commandNote("/review"))).toMatchObject({ status: "ignored", reason: "merge_request_lifecycle_closed" });
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("posts no reason for a command that runs", async () => {
    const harness = await createHarness({ state: "opened", reviewers: [BOT] });
    try {
      const answer = await harness.post(commandNote("/review"));
      expect(answer.reason).not.toBe("merge_request_lifecycle_closed");
      expect(harness.reasonNotes()).toEqual([]);
    } finally {
      await harness.close();
    }
  }, 30_000);
});

describe("explainClosedCommand", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const config = { botUsername: BOT, mergeRequestReviewTrigger: "reviewer" as const };

  it("gives up when posting the note hangs, so the webhook still answers in time", async () => {
    vi.useFakeTimers();
    const log = { warn: vi.fn() };
    const createMergeRequestNote = vi.fn(() => new Promise<never>(() => undefined));
    let settled = false;
    const explaining = explainClosedCommand({
      payload: commandNote("/review"),
      config,
      gitlabClient: { getMergeRequest: vi.fn(async () => ({ state: "opened", reviewers: [] })), createMergeRequestNote } as never,
      log,
    }).then(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(REQUEST_PATH_STATUS_NOTE_WRITEBACK_TIMEOUT_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await explaining;
    expect(settled).toBe(true);
    expect(createMergeRequestNote).toHaveBeenCalledOnce();
    expect(log.warn).toHaveBeenCalledWith({}, expect.stringContaining("timed out, answering without it"));
  });

  it("still answers within the cap when the GitLab read hangs", async () => {
    vi.useFakeTimers();
    const log = { warn: vi.fn() };
    let settled = false;
    const explaining = explainClosedCommand({
      payload: commandNote("/review"),
      config,
      // The live read never answers; its own timeout equals the whole step's.
      gitlabClient: { getMergeRequest: vi.fn(() => new Promise<never>(() => undefined)), createMergeRequestNote: vi.fn() } as never,
      log,
    }).then(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(REQUEST_PATH_STATUS_NOTE_WRITEBACK_TIMEOUT_MS);
    await explaining;
    expect(settled).toBe(true);
  });

  it("logs a note that fails, without throwing", async () => {
    const log = { warn: vi.fn() };
    await expect(explainClosedCommand({
      payload: commandNote("/review"),
      config,
      gitlabClient: {
        getMergeRequest: vi.fn(async () => ({ state: "opened", reviewers: [] })),
        createMergeRequestNote: vi.fn(async () => { throw new Error("boom"); }),
      } as never,
      log,
    })).resolves.toBeUndefined();
    expect(log.warn).toHaveBeenCalledWith(expect.objectContaining({ err: expect.any(Error) }), expect.stringContaining("could not post the reason"));
  });
});

describe("closedCommandCause", () => {
  const config = { botUsername: BOT, mergeRequestReviewTrigger: "reviewer" as const };
  const cause = (live: LiveMr | undefined, payloadState = "opened") => closedCommandCause({
    payload: commandNote("/review", payloadState),
    config,
    gitlabClient: live
      ? {
        getMergeRequest: vi.fn(async () => {
          if (live.fails) throw new Error("GitLab unavailable");
          return { state: live.state, reviewers: live.reviewers.map((username) => ({ username })) };
        }),
      } as never
      : undefined,
  });

  it("reads GitLab's live MR", async () => {
    expect(await cause({ state: "merged", reviewers: [BOT] })).toBe("merged");
    expect(await cause({ state: "closed", reviewers: [BOT] })).toBe("closed");
    expect(await cause({ state: "locked", reviewers: [BOT] })).toBe("closed");
    expect(await cause({ state: "opened", reviewers: [] })).toBe("bot_not_assigned");
    expect(await cause({ state: "opened", reviewers: [BOT] })).toBe("stopped");
  });

  it("falls back to the note payload's MR state when GitLab cannot be read", async () => {
    expect(await cause({ state: "opened", reviewers: [], fails: true }, "merged")).toBe("merged");
    expect(await cause(undefined, "closed")).toBe("closed");
    expect(await cause(undefined, "opened")).toBe("unknown");
  });
});

describe("closedCommandNote", () => {
  it("names the command and says what to do, in the deployment's trigger field", () => {
    expect(closedCommandNote("/ask", "bot_not_assigned", "reviewer")).toBe(
      "`/ask` 未执行：机器人当前不是这个 MR 的评审人（Reviewer）。把机器人加为评审人（Reviewer）后会自动评审，之后也可以再发命令。",
    );
    expect(closedCommandNote("/ask", "bot_not_assigned", "assignee")).toContain("指派人（Assignee）");
    expect(closedCommandNote("/review", "closed", "reviewer")).toContain("重新打开 MR 后，若机器人仍是评审人（Reviewer）会恢复");
    expect(closedCommandNote("/review", "stopped", "reviewer")).toContain("「重新请求评审」");
    // GitLab has no "Re-request review" for assignees.
    expect(closedCommandNote("/review", "stopped", "assignee")).not.toContain("重新请求评审");
    expect(closedCommandNote("/review", "stopped", "assignee")).toContain("重新加为指派人（Assignee）");
  });
});

describe("isClosedCommandAnswer", () => {
  it("matches only an ignored answer for an MR the bot no longer works on", () => {
    expect(isClosedCommandAnswer({ status: "ignored", reason: "merge_request_lifecycle_closed" })).toBe(true);
    expect(isClosedCommandAnswer({ status: "ignored", reason: "merge_request_not_open" })).toBe(true);
    expect(isClosedCommandAnswer({ status: "ignored", reason: "developer_access_required" })).toBe(false);
    expect(isClosedCommandAnswer({ status: "queued", reason: "merge_request_lifecycle_closed" })).toBe(false);
    expect(isClosedCommandAnswer(undefined)).toBe(false);
  });
});
