import { describe, expect, it, vi } from "vitest";

import { GitLabRequestError } from "../packages/gitlab/src/index.ts";
import { GitLabContextProvider } from "../apps/server/src/gitlab-context.ts";
import { WORKSPACE_GIT_RETRY_DELAYS_MS, withWorkspaceGitLog } from "../apps/server/src/workspace-git-retry.ts";
import type { IssueContextSnapshot } from "../packages/shared/src/index.ts";

describe("GitLabContextProvider", () => {
  it("selects bounded human issue notes deterministically and emits them chronologically", async () => {
    const provider = new GitLabContextProvider(createContextClient({
      notes: [
        createNote({ id: 1, body: "Older clarification", createdAt: "2026-06-01T00:00:00.000Z" }),
        createNote({ id: 2, body: "Bot status", authorUsername: "labmate", createdAt: "2026-06-01T00:01:00.000Z" }),
        createNote({ id: 3, body: "System event", system: true, createdAt: "2026-06-01T00:02:00.000Z" }),
        createNote({ id: 4, body: "Maintainer clarified scope", createdAt: "2026-06-01T00:03:00.000Z" }),
        createNote({ id: 5, body: "Latest acceptance detail", createdAt: "2026-06-01T00:04:00.000Z" }),
      ],
    }), { now: () => new Date("2026-06-01T00:05:00.000Z") });

    const snapshot = await provider.getIssueContext({
      taskId: "task-1",
      projectId: 123,
      issueIid: 7,
      trigger: "ISSUE_ASSIGNED_PLAN",
      selector: "issue-plan",
      maxItems: 2,
      maxBytes: 1_000,
      botUsername: "labmate",
    });

    expect(snapshot.contextSnapshotId).toBe("task-1:issue-plan:7:2026-06-01T00:05:00.000Z");
    expect(snapshot.issue).toMatchObject({
      iid: 7,
      title: "Plan rollout",
      description: "Need a plan.",
      state: "opened",
    });
    expect(snapshot.notes.map((note) => note.id)).toEqual([4, 5]);
    expect(snapshot.notes.map((note) => note.body)).toEqual([
      "Maintainer clarified scope",
      "Latest acceptance detail",
    ]);
    expect(snapshot.notes.every((note) => note.authorIsBot === false && note.system === false)).toBe(true);
    expect(snapshot.omittedItemCount).toBe(1);
    expect(snapshot.truncated).toBe(true);
    expect(snapshot.latestQueriedNoteId).toBe(5);
    expect(snapshot.latestIncludedNoteId).toBe(5);
    expect(snapshot.notes[0]?.redactedBodyHash).toMatch(/^[a-f0-9]{64}$/);
    expect(snapshot.notes[0]?.redactedBodyHash).not.toBe(snapshot.notes[0]?.body);
  });

  it("stops at the byte budget and records omitted relevant notes", async () => {
    const provider = new GitLabContextProvider(createContextClient({
      notes: [
        createNote({ id: 1, body: "small", createdAt: "2026-06-01T00:01:00.000Z" }),
        createNote({ id: 2, body: "this note is too large for the remaining budget", createdAt: "2026-06-01T00:02:00.000Z" }),
      ],
    }), { now: () => new Date("2026-06-01T00:03:00.000Z") });

    const snapshot = await provider.getIssueContext({
      taskId: "task-2",
      projectId: 123,
      issueIid: 7,
      trigger: "ISSUE_ASSIGNED_PLAN",
      selector: "issue-plan",
      maxItems: 10,
      maxBytes: 10,
      botUsername: "labmate",
    });

    expect(snapshot.notes.map((note) => note.id)).toEqual([1]);
    expect(snapshot.includedBytes).toBeLessThanOrEqual(10);
    expect(snapshot.omittedItemCount).toBe(1);
    expect(snapshot.truncated).toBe(true);
  });

  it.each([
    ["VUE_APP_API_URL=https://frontend.example.test", true],
    ["VUE_APP_auth=lowercase-secret", true],
    ["export BACKEND_TEST_TOKEN='secret-token'", true],
    ["VUE_APP_API_URL=", false],
    ['VUE_APP_AUTH=""', false],
    ['VUE_APP_AUTH="" # unset', false],
    ["The deployment uses VUE_APP_API_URL", false],
    ["VUE_APP_API_URL=...", false],
  ])("detects only explicit non-empty integration assignments in issue descriptions", async (description, detected) => {
    const provider = new GitLabContextProvider(createContextClient({ notes: [], description }), {
      integrationParamPrefixes: ["VUE_APP_", "BACKEND_TEST_"],
    });

    const snapshot = await provider.getIssueContext({
      taskId: "task-description",
      projectId: 123,
      issueIid: 7,
      trigger: "ISSUE_ASSIGNED_PLAN",
      selector: "issue-plan",
      maxItems: 10,
      maxBytes: 1_000,
    });

    expect(snapshot.integrationParametersDetected).toBe(detected);
    if (detected) {
      expect(snapshot.issue.description).toContain("[REDACTED]");
      expect(snapshot.issue.description).not.toContain(description.split("=")[1]);
      expect(snapshot.redaction).toEqual({ applied: true, rules: ["integration-parameter-values"] });
    } else {
      expect(snapshot.issue.description).toBe(description);
    }
  });

  it("detects newer non-system human issue notes after a snapshot", async () => {
    const provider = new GitLabContextProvider(createContextClient({
      notes: [
        createNote({ id: 1, body: "included", createdAt: "2026-06-01T00:01:00.000Z" }),
        createNote({ id: 2, body: "bot update", authorUsername: "labmate", createdAt: "2026-06-01T00:06:00.000Z" }),
        createNote({ id: 3, body: "system update", system: true, createdAt: "2026-06-01T00:07:00.000Z" }),
        createNote({ id: 4, body: "new maintainer decision", createdAt: "2026-06-01T00:08:00.000Z" }),
      ],
    }), { now: () => new Date("2026-06-01T00:09:00.000Z") });

    const snapshot: IssueContextSnapshot = {
      contextSnapshotId: "ctx-stale",
      taskId: "task-3",
      projectId: 123,
      trigger: "ISSUE_ASSIGNED_PLAN",
      selector: "issue-plan",
      contextFetchedAt: "2026-06-01T00:05:00.000Z",
      maxItems: 1,
      maxBytes: 1_000,
      includedBytes: 8,
      truncated: false,
      omittedItemCount: 0,
      latestIncludedNoteId: 1,
      latestQueriedNoteId: 1,
      redaction: { applied: false, rules: [] },
      issue: {
        iid: 7,
        title: "Plan rollout",
        description: "Need a plan.",
        state: "opened",
      },
      notes: [],
    };

    await expect(provider.hasNewerRelevantIssueNote(snapshot)).resolves.toBe(true);
  });

  it("does not treat notes already included in the snapshot as newer when GitLab timestamps are ahead", async () => {
    const provider = new GitLabContextProvider(createContextClient({
      notes: [
        createNote({ id: 10, body: "/plan revise 制定计划", createdAt: "2026-06-01T00:05:00.100Z" }),
      ],
    }));

    const snapshot = createIssueSnapshot({
      contextSnapshotId: "ctx-clock-skew",
      latestIncludedNoteId: 10,
      latestQueriedNoteId: 10,
      notes: [{
        id: 10,
        orderKey: "2026-06-01T00:05:00.100Z:10",
        authorUsername: "maintainer",
        authorIsBot: false,
        system: false,
        createdAt: "2026-06-01T00:05:00.100Z",
        updatedAt: "2026-06-01T00:05:00.100Z",
        body: "/plan revise 制定计划",
        redactedBodyHash: "hash",
        redacted: false,
      }],
    });

    await expect(provider.hasNewerRelevantIssueNote(snapshot)).resolves.toBe(false);
  });

  it("does not treat notes queried by the snapshot as newer when they were omitted from selected context", async () => {
    const provider = new GitLabContextProvider(createContextClient({
      notes: [
        createNote({ id: 9, body: "included", createdAt: "2026-06-01T00:04:00.000Z" }),
        createNote({ id: 10, body: "omitted by budget", createdAt: "2026-06-01T00:05:00.100Z" }),
      ],
    }));

    const snapshot = createIssueSnapshot({
      contextSnapshotId: "ctx-omitted-skew",
      latestIncludedNoteId: 9,
      latestQueriedNoteId: 10,
      truncated: true,
      omittedItemCount: 1,
      notes: [{
        id: 9,
        orderKey: "2026-06-01T00:04:00.000Z:9",
        authorUsername: "maintainer",
        authorIsBot: false,
        system: false,
        createdAt: "2026-06-01T00:04:00.000Z",
        updatedAt: "2026-06-01T00:04:00.000Z",
        body: "included",
        redactedBodyHash: "hash",
        redacted: false,
      }],
    });

    await expect(provider.hasNewerRelevantIssueNote(snapshot)).resolves.toBe(false);
  });

  it("detects newer issue notes by id when their timestamp is not after the snapshot", async () => {
    const provider = new GitLabContextProvider(createContextClient({
      notes: [
        createNote({ id: 11, body: "included", createdAt: "2026-06-01T00:04:00.000Z" }),
        createNote({ id: 12, body: "new maintainer decision", createdAt: "2026-06-01T00:04:59.900Z" }),
      ],
    }));

    const snapshot = createIssueSnapshot({
      contextSnapshotId: "ctx-newer-id",
      latestIncludedNoteId: 11,
      latestQueriedNoteId: 11,
    });

    await expect(provider.hasNewerRelevantIssueNote(snapshot)).resolves.toBe(true);
  });

  it("aggregates relevant MR notes and discussions with discussion metadata preferred", async () => {
    const provider = new GitLabContextProvider({
      ...createContextClient({ notes: [] }),
      getMergeRequest: async (_projectId: number | string, mergeRequestIid: number) => ({
        iid: mergeRequestIid,
        title: "Add feature",
        description: [
          "Design: https://www.sketch.com/s/123e4567-e89b-12d3-a456-426614174000/a/overview",
          "VUE_APP_AUTH=mr-secret-auth",
        ].join("\n"),
        state: "opened",
        web_url: "https://gitlab.example/group/project/-/merge_requests/45",
        source_branch: "feature",
        target_branch: "main",
        sha: "head-sha",
      }),
      listMergeRequestNotes: async () => [
        createMrNote({ id: 1, body: "Top level request", type: "Note", createdAt: "2026-06-01T00:01:00.000Z" }),
        createMrNote({ id: 2, body: "/fix handled separately", type: "Note", createdAt: "2026-06-01T00:02:00.000Z" }),
        createMrNote({ id: 3, body: "Ignored user", type: "Note", authorUsername: "ci-bot", createdAt: "2026-06-01T00:03:00.000Z" }),
        createMrNote({ id: 4, body: "Flat duplicate should not win", type: "DiffNote", createdAt: "2026-06-01T00:04:00.000Z" }),
      ],
      listMergeRequestDiscussions: async () => [
        {
          id: "discussion-1",
          notes: [
            createMrNote({
              id: 4,
              body: "Inline request",
              type: "DiffNote",
              createdAt: "2026-06-01T00:04:00.000Z",
              position: { new_path: "src/app.ts", new_line: 12 },
            }),
          ],
        },
        {
          id: "discussion-2",
          notes: [
            createMrNote({
              id: 5,
              body: "<!-- ci-agent:comment-kind=review -->\nReview finding",
              type: "DiffNote",
              authorUsername: "labmate",
              createdAt: "2026-06-01T00:05:00.000Z",
            }),
            createMrNote({
              id: 6,
              body: "<!-- ci-agent:comment-kind=status -->\n### CI Agent 任务已排队",
              type: "Note",
              authorUsername: "labmate",
              createdAt: "2026-06-01T00:06:00.000Z",
            }),
          ],
        },
      ],
    }, { now: () => new Date("2026-06-01T00:07:00.000Z"), integrationParamPrefixes: ["VUE_APP_"] });

    const snapshot = await provider.getMergeRequestContext({
      taskId: "task-mr",
      projectId: 123,
      mergeRequestIid: 45,
      trigger: "MR_AUTO_FIX",
      selector: "mr-auto-fix",
      maxItems: 10,
      maxBytes: 2_000,
      botUsername: "labmate",
      ignoredUsers: ["ci-bot"],
    });

    expect(snapshot.contextSnapshotId).toBe("task-mr:mr-auto-fix:45:2026-06-01T00:07:00.000Z");
    expect(snapshot.mergeRequest).toMatchObject({
      iid: 45,
      title: "Add feature",
      webUrl: "https://gitlab.example/group/project/-/merge_requests/45",
      headSha: "head-sha",
    });
    expect(snapshot.integrationParametersDetected).toBe(true);
    expect(snapshot.mergeRequest.description).toContain(
      "https://www.sketch.com/s/123e4567-e89b-12d3-a456-426614174000/a/overview",
    );
    expect(snapshot.mergeRequest.description).toContain("VUE_APP_AUTH=[REDACTED]");
    expect(snapshot.redaction).toEqual({
      applied: true,
      rules: ["integration-parameter-values"],
    });
    expect(JSON.stringify(snapshot)).not.toContain("mr-secret-auth");
    expect(snapshot.discussions.map((discussion) => discussion.id)).toEqual(["note:1", "discussion-1", "discussion-2"]);
    expect(snapshot.discussions[0]?.notes.map((note) => note.body)).toEqual(["Top level request"]);
    expect(snapshot.discussions[1]).toMatchObject({
      id: "discussion-1",
      filePath: "src/app.ts",
      line: 12,
    });
    expect(snapshot.discussions[1]?.notes.map((note) => note.body)).toEqual(["Inline request"]);
    expect(snapshot.discussions[2]?.notes[0]).toMatchObject({
      authorUsername: "labmate",
      authorIsBot: true,
    });
    expect(snapshot.discussions.flatMap((discussion) => discussion.notes).map((note) => note.id)).toEqual([1, 4, 5]);
    expect(snapshot.omittedItemCount).toBe(0);
    expect(snapshot.truncated).toBe(false);
  });

  it("keeps priority MR notes even when normal context budgets would omit them", async () => {
    const provider = new GitLabContextProvider({
      ...createContextClient({ notes: [] }),
      getMergeRequest: async (_projectId: number | string, mergeRequestIid: number) => ({
        iid: mergeRequestIid,
        title: "Add feature",
        state: "opened",
        web_url: "https://gitlab.example/group/project/-/merge_requests/45",
        source_branch: "feature",
        target_branch: "main",
        sha: "head-sha",
      }),
      listMergeRequestNotes: async () => [
        createMrNote({ id: 1, body: "Latest non-priority note", type: "Note", createdAt: "2026-06-01T00:06:00.000Z" }),
        createMrNote({ id: 2, body: "Older priority note with enough bytes to exceed budget", type: "DiffNote", createdAt: "2026-06-01T00:01:00.000Z" }),
      ],
      listMergeRequestDiscussions: async () => [],
    }, { now: () => new Date("2026-06-01T00:07:00.000Z") });

    const snapshot = await provider.getMergeRequestContext({
      taskId: "task-mr",
      projectId: 123,
      mergeRequestIid: 45,
      trigger: "MR_AUTO_FIX",
      selector: "mr-auto-fix",
      maxItems: 1,
      maxBytes: 1,
      botUsername: "labmate",
      priorityNoteIds: ["2"],
    });

    expect(snapshot.discussions.flatMap((discussion) => discussion.notes).map((note) => note.id)).toEqual([2]);
    expect(snapshot.includedBytes).toBeGreaterThan(1);
    expect(snapshot.truncated).toBe(true);
    expect(snapshot.omittedItemCount).toBe(1);
  });

  it("fails freshness checks when a snapshot is missing its project id", async () => {
    const provider = new GitLabContextProvider(createContextClient({ notes: [] }));
    const snapshot: IssueContextSnapshot = {
      contextSnapshotId: "ctx-missing-project",
      taskId: "task-4",
      trigger: "ISSUE_ASSIGNED_PLAN",
      selector: "issue-plan",
      contextFetchedAt: "2026-06-01T00:05:00.000Z",
      maxItems: 1,
      maxBytes: 1_000,
      includedBytes: 0,
      truncated: false,
      omittedItemCount: 0,
      redaction: { applied: false, rules: [] },
      issue: {
        iid: 7,
        title: "Plan rollout",
        description: "Need a plan.",
        state: "opened",
      },
      notes: [],
    };

    await expect(provider.hasNewerRelevantIssueNote(snapshot)).rejects.toThrow("missing project id");
  });
});


describe("GitLabContextProvider transient GitLab failures", () => {
  const request = {
    taskId: "task-1",
    projectId: 123,
    issueIid: 7,
    trigger: "ISSUE_ASSIGNED_PLAN",
    selector: "issue-plan",
    maxItems: 2,
    maxBytes: 1_000,
  } as const;

  it("retries a dropped connection with the workspace clone pauses and then succeeds", async () => {
    const client = createContextClient({ notes: [createNote({ id: 1, body: "Scope", createdAt: "2026-06-01T00:00:00.000Z" })] });
    const getIssue = vi.fn(client.getIssue)
      .mockRejectedValueOnce(Object.assign(new TypeError("fetch failed"), { cause: new Error("connect ECONNRESET https://oauth2:secret@gitlab.example") }))
      .mockRejectedValueOnce(new GitLabRequestError(502, "bad gateway from https://gitlab.example/api/v4?private_token=secret"));
    const listIssueNotes = vi.fn(client.listIssueNotes);
    const sleep = vi.fn(async (_ms: number) => undefined);
    const provider = new GitLabContextProvider({ ...client, getIssue, listIssueNotes }, { sleep });
    const logs: string[] = [];

    const snapshot = await withWorkspaceGitLog((message) => { logs.push(message); }, () => provider.getIssueContext(request));

    expect(snapshot.issue.iid).toBe(7);
    expect(getIssue).toHaveBeenCalledTimes(3);
    // Each concurrent read retries on its own; the one that succeeded is not repeated.
    expect(listIssueNotes).toHaveBeenCalledOnce();
    expect(sleep.mock.calls).toEqual(WORKSPACE_GIT_RETRY_DELAYS_MS.map((ms) => [ms]));
    expect(logs).toEqual([
      "GitLab context read getIssue hit a transient error (fetch failed); retry 1 in 2s",
      "GitLab context read getIssue hit a transient error (HTTP 502); retry 2 in 5s",
    ]);
    expect(logs.join("\n")).not.toContain("secret");
  });

  it("fails with the last error once the retries are used up", async () => {
    const client = createContextClient({ notes: [] });
    const final = new TypeError("fetch failed");
    const listIssueNotes = vi.fn(client.listIssueNotes)
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockRejectedValueOnce(final);
    const sleep = vi.fn(async (_ms: number) => undefined);
    const provider = new GitLabContextProvider({ ...client, listIssueNotes }, { sleep });

    await expect(provider.getIssueContext(request)).rejects.toBe(final);
    expect(listIssueNotes).toHaveBeenCalledTimes(WORKSPACE_GIT_RETRY_DELAYS_MS.length + 1);
    expect(sleep).toHaveBeenCalledTimes(WORKSPACE_GIT_RETRY_DELAYS_MS.length);
  });

  it("does not retry a 4xx answer", async () => {
    const client = createContextClient({ notes: [] });
    const notFound = new GitLabRequestError(404, "not found");
    const getIssue = vi.fn(client.getIssue).mockRejectedValue(notFound);
    const sleep = vi.fn(async (_ms: number) => undefined);
    const provider = new GitLabContextProvider({ ...client, getIssue }, { sleep });

    await expect(provider.getIssueContext(request)).rejects.toBe(notFound);
    expect(getIssue).toHaveBeenCalledOnce();
    expect(sleep).not.toHaveBeenCalled();
  });
});

function createContextClient(options: { notes: Array<ReturnType<typeof createNote>>; description?: string }) {
  return {
    getIssue: async (_projectId: number | string, issueIid: number) => ({
      iid: issueIid,
      title: "Plan rollout",
      description: options.description ?? "Need a plan.",
      state: "opened",
      web_url: "https://gitlab.example/group/project/-/issues/7",
      updated_at: "2026-06-01T00:00:00.000Z",
    }),
    listIssueNotes: async (_projectId: number | string, _issueIid: number) => options.notes,
  };
}

function createIssueSnapshot(patch: Partial<IssueContextSnapshot> = {}): IssueContextSnapshot {
  const base: IssueContextSnapshot = {
    contextSnapshotId: "ctx",
    taskId: "task",
    projectId: 123,
    trigger: "ISSUE_ASSIGNED_PLAN",
    selector: "issue-plan",
    contextFetchedAt: "2026-06-01T00:05:00.000Z",
    maxItems: 5,
    maxBytes: 1_000,
    includedBytes: 0,
    truncated: false,
    omittedItemCount: 0,
    redaction: { applied: false, rules: [] },
    issue: {
      iid: 7,
      title: "Plan rollout",
      description: "Need a plan.",
      state: "opened",
    },
    notes: [],
  };
  return {
    ...base,
    ...patch,
    issue: {
      ...base.issue,
      ...patch.issue,
    },
    notes: patch.notes ?? base.notes,
  };
}

function createMrNote(options: {
  id: number;
  body: string;
  type?: string;
  authorUsername?: string;
  system?: boolean;
  resolved?: boolean;
  createdAt: string;
  position?: {
    old_path?: string;
    new_path?: string;
    old_line?: number;
    new_line?: number;
  };
}) {
  return {
    ...createNote(options),
    type: options.type,
    resolved: options.resolved ?? false,
    position: options.position,
  };
}

function createNote(options: {
  id: number;
  body: string;
  authorUsername?: string;
  system?: boolean;
  createdAt: string;
}) {
  return {
    id: options.id,
    body: options.body,
    note: options.body,
    system: options.system ?? false,
    author: {
      username: options.authorUsername ?? "maintainer",
    },
    created_at: options.createdAt,
    updated_at: options.createdAt,
  };
}
