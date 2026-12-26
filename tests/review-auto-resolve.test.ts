import { describe, expect, it, vi } from "vitest";

import type { AgentLog, Task } from "../packages/shared/src/index.ts";
import {
  applyReviewAutoResolve,
  AUTO_RESOLVE_REPLY_MARKER,
  decideReviewAutoResolve,
  resolvedDiscussionsOfLogs,
  reviewAutoResolveCandidates,
  reviewAutoResolveMarker,
  reviewAutoResolveMarkerOf,
  reviewAutoResolveStatement,
  type AutoResolveDiscussionLike,
} from "../apps/server/src/review-auto-resolve.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";

const BOT = "dev-agent-bot";
const reviewBody = (title: string) =>
  `<!-- ci-agent:comment-kind=review trigger=MR_ASSIGNED_REVIEW -->\n\n**问题 · 高：${title}**\n\n正文\n\n[完整任务记录](https://ci/tasks/t1)`;

function thread(id: string, overrides: { first?: Partial<NonNullable<AutoResolveDiscussionLike["notes"]>[number]>; replies?: NonNullable<AutoResolveDiscussionLike["notes"]> } = {}): AutoResolveDiscussionLike {
  return {
    id,
    notes: [
      {
        id: `${id}-1`,
        body: reviewBody(`finding ${id}`),
        author: { username: BOT },
        resolvable: true,
        resolved: false,
        position: { new_path: "src/a.ts", new_line: 12 },
        ...overrides.first,
      },
      ...(overrides.replies ?? []),
    ],
  };
}

function finalMessage(message: string): AgentLog[] {
  return [{ id: "l1", taskId: "t", stream: "stdout", timestamp: "2026-11-16T00:00:00Z", message: JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: message } }) } as AgentLog];
}

const task = {
  project: { id: 7, pathWithNamespace: "org/app" },
  mergeRequest: { iid: 3, title: "t", sourceBranch: "f", targetBranch: "main" },
  headSha: "abcdef1234567890",
} as unknown as Task;

describe("reviewAutoResolveCandidates", () => {
  it("keeps only the bot's unresolved review threads, with their replies", () => {
    const candidates = reviewAutoResolveCandidates([
      thread("open", { replies: [{ id: "r1", body: "这里不打算改，是有意为之", author: { username: "alice" } }] }),
      thread("resolved", { first: { resolved: true } }),
      thread("reply-resolved", { replies: [{ id: "r2", body: "ok", author: { username: "alice" }, resolved: true }] }),
      thread("human", { first: { author: { username: "alice" } } }),
      thread("not-review", { first: { body: "<!-- ci-agent:comment-kind=status -->\nstatus" } }),
      thread("not-resolvable", { first: { resolvable: false } }),
      { id: "system-only", notes: [{ id: "s", system: true, body: reviewBody("x"), author: { username: BOT }, resolvable: true }] },
    ], BOT);
    expect(candidates).toEqual([{
      discussionId: "open",
      noteIds: ["open-1", "r1"],
      path: "src/a.ts",
      line: 12,
      finding: "**问题 · 高：finding open**\n\n正文",
      replies: [{ author: "alice", fromBot: false, body: "这里不打算改，是有意为之" }],
    }]);
  });

  it("puts the threads, their replies and the output contract in the prompt", () => {
    const [candidate] = reviewAutoResolveCandidates([thread("d1", { replies: [{ id: "r", body: "won't fix", author: { username: "bob" } }] })], BOT);
    const statement = reviewAutoResolveStatement([candidate!]);
    expect(statement).toContain("discussionId d1 (src/a.ts:12)");
    expect(statement).toContain("reply by bob: won't fix");
    expect(statement).toContain("resolvedDiscussions");
    expect(statement).toContain("file, line and fix in the current checkout");
    expect(statement).toContain("no reply in it says the author will not fix it");
  });

  it("round-trips the marker through the payload", () => {
    const candidates = reviewAutoResolveCandidates([thread("d1")], BOT);
    const payload = { other: 1, reviewAutoResolve: reviewAutoResolveMarker(task, candidates) };
    expect(reviewAutoResolveMarkerOf(payload)).toEqual({ headSha: task.headSha, candidates: [{ discussionId: "d1", noteIds: ["d1-1"] }] });
    expect(reviewAutoResolveMarkerOf({})).toBeUndefined();
  });
});

describe("resolvedDiscussionsOfLogs", () => {
  it("reads the verdicts from the review payload after prose", () => {
    const message = `已复核。\n${JSON.stringify({ changeSummary: "s", comments: [], resolvedDiscussions: [{ discussionId: "d1", evidence: "a.ts:12 已加空值判断" }, { discussionId: "d2", evidence: "  " }] })}`;
    expect(resolvedDiscussionsOfLogs(finalMessage(message))).toEqual([{ discussionId: "d1", evidence: "a.ts:12 已加空值判断" }]);
  });

  it("reads them from a fenced block, and is empty without any", () => {
    const fenced = "结论\n```json\n" + JSON.stringify({ comments: [], resolved_discussions: [{ discussion_id: 5, reason: "修了" }] }) + "\n```";
    expect(resolvedDiscussionsOfLogs(finalMessage(fenced))).toEqual([{ discussionId: "5", evidence: "修了" }]);
    expect(resolvedDiscussionsOfLogs(finalMessage(JSON.stringify({ comments: [] })))).toEqual([]);
    expect(resolvedDiscussionsOfLogs([])).toEqual([]);
  });
});

describe("applyReviewAutoResolve", () => {
  function client(discussions: AutoResolveDiscussionLike[]) {
    return {
      listAllMergeRequestDiscussions: vi.fn(async () => discussions),
      createMergeRequestDiscussionNote: vi.fn(async (_request: { discussionId: string; body: string }) => ({ id: "n" })),
      resolveMergeRequestDiscussion: vi.fn(async () => undefined),
    };
  }

  it("replies with the evidence and resolves a verified thread nobody touched since", async () => {
    const gitlab = client([thread("d1")]);
    const outcome = await applyReviewAutoResolve({
      client: gitlab,
      task,
      marker: { headSha: task.headSha!, candidates: [{ discussionId: "d1", noteIds: ["d1-1"] }] },
      verdicts: [{ discussionId: "d1", evidence: "src/a.ts:12 改为先判空" }],
      taskUrl: "https://ci/tasks/t2",
    });
    expect(outcome).toEqual({ resolved: ["d1"], skipped: [] });
    const body = (gitlab.createMergeRequestDiscussionNote.mock.calls[0] as unknown as [{ body: string }])[0].body;
    expect(body).toContain(AUTO_RESOLVE_REPLY_MARKER);
    expect(body).toContain("`abcdef12`");
    expect(body).toContain("src/a.ts:12 改为先判空");
    expect(gitlab.resolveMergeRequestDiscussion).toHaveBeenCalledWith(7, 3, "d1", true);
  });

  it("leaves alone a thread resolved, replied to, deleted, or never handed to the agent", async () => {
    const gitlab = client([
      thread("resolved", { first: { resolved: true } }),
      thread("replied", { replies: [{ id: "late", body: "先别关", author: { username: "alice" } }] }),
    ]);
    const outcome = await applyReviewAutoResolve({
      client: gitlab,
      task,
      marker: {
        candidates: [
          { discussionId: "resolved", noteIds: ["resolved-1"] },
          { discussionId: "replied", noteIds: ["replied-1"] },
          { discussionId: "gone", noteIds: ["gone-1"] },
        ],
      },
      verdicts: [
        { discussionId: "resolved", evidence: "x" },
        { discussionId: "replied", evidence: "x" },
        { discussionId: "gone", evidence: "x" },
        { discussionId: "stranger", evidence: "x" },
      ],
      taskUrl: "u",
    });
    expect(outcome.resolved).toEqual([]);
    expect(outcome.skipped.map((entry) => entry.discussionId).sort()).toEqual(["gone", "replied", "resolved", "stranger"]);
    expect(gitlab.createMergeRequestDiscussionNote).not.toHaveBeenCalled();
    expect(gitlab.resolveMergeRequestDiscussion).not.toHaveBeenCalled();
  });

  it("does not read GitLab when the agent verified nothing", async () => {
    const gitlab = client([thread("d1")]);
    await applyReviewAutoResolve({ client: gitlab, task, marker: { candidates: [{ discussionId: "d1", noteIds: ["d1-1"] }] }, verdicts: [], taskUrl: "u" });
    expect(gitlab.listAllMergeRequestDiscussions).not.toHaveBeenCalled();
  });
});

describe("decideReviewAutoResolve", () => {
  it("is off by default, and follows the nearest explicit layer", async () => {
    const store = new InMemoryStore();
    const project = { id: 7, pathWithNamespace: "org/team/app" };
    expect(await decideReviewAutoResolve(store, project)).toMatchObject({ enabled: false, source: { layer: "system" } });
    await store.updateGroupSettings("org", { reviewAutoResolveMode: "on" });
    expect(await decideReviewAutoResolve(store, project)).toMatchObject({ enabled: true, source: { layer: "group", groupPath: "org" } });
    await store.updateProjectSettings(7, { reviewAutoResolveMode: "off" });
    expect(await decideReviewAutoResolve(store, project)).toMatchObject({ enabled: false, source: { layer: "project" } });
    await store.updateProjectSettings(7, { reviewAutoResolveMode: "on" });
    await store.updateSystemSettings({ reviewAutoResolveMode: "disabled" });
    expect(await decideReviewAutoResolve(store, project)).toMatchObject({ enabled: false, source: { layer: "system", mode: "disabled" } });
  });
});
