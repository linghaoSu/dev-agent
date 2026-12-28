import { afterEach, describe, expect, it, vi } from "vitest";
import { GitLabClient } from "../packages/gitlab/src/index.ts";
import { GitLabContextProvider } from "../apps/server/src/gitlab-context.ts";
import { buildPromptWithComposition } from "../apps/server/src/prompts.ts";
import { previewTask, segmentPrompt } from "../apps/server/src/prompt-preview.ts";
import { reviewAutoResolveCandidates } from "../apps/server/src/review-auto-resolve.ts";

const request = {
  taskId: "review", projectId: 123, mergeRequestIid: 17, trigger: "MR_UPDATED_REVIEW", selector: "mr-review",
  maxItems: 2, maxBytes: 2000, botUsername: "agent",
} as const;

function provider() {
  return new GitLabContextProvider(new GitLabClient({ baseUrl: "https://gitlab.example", token: "token" }));
}

describe("current MR /fix decisions", () => {
  afterEach(() => { vi.restoreAllMocks(); });
  const author = { id: 7, username: "developer" };
  const decision = { id: 11, author, body: "/fix 自定义参数由用户检查，放宽导入校验", created_at: "2026-01-01T01:00:00Z" };
  const finding = { id: 12, author: { username: "agent" }, type: "DiffNote", resolvable: true, resolved: false,
    body: "<!-- ci-agent:comment-kind=review -->\nCustom format cannot be exported", created_at: "2026-01-01T02:00:00Z" };
  const reply = { id: 13, author, body: "/fix --no-plan 这种导出暂不处理", created_at: "2026-01-01T03:00:00Z" };
  const thread = { id: "export", notes: [finding, reply] };

  function serve(notes: unknown[], discussions: unknown[] = []) {
    const membership = vi.fn((_path: string) => Response.json({ access_level: 30 }));
    vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith("/notes")) return Response.json(notes);
      if (path.endsWith("/discussions")) return Response.json(discussions);
      if (path.includes("/members/all/")) return membership(path);
      return Response.json({ iid: 17, title: "Sample", state: "opened" });
    });
    return membership;
  }

  it.each(["MR_UPDATED_REVIEW", "SLASH_REVIEW", "MR_ASSIGNED_REVIEW"] as const)(
    "keeps authorized decisions and the original finding within the %s budget", async trigger => {
      const newer = Array.from({ length: 45 }, (_, i) => ({
        id: 20 + i, author: { id: 8, username: "other" }, body: "unrelated", created_at: new Date(Date.UTC(2026, 1, 1, 0, i)).toISOString(),
      }));
      const membership = serve([decision, reply, ...newer], [thread]);
      const snapshot = await provider().getMergeRequestContext({ ...request, trigger, maxItems: 3 });
      expect(membership.mock.calls).toEqual([["/api/v4/projects/123/members/all/7"]]);
      expect(snapshot.omittedItemCount).toBe(45);
      const { task } = previewTask(trigger, { id: "123", pathWithNamespace: "sample/project" });
      const { prompt } = buildPromptWithComposition(task, [], snapshot);
      expect(prompt).toContain(`[verified /fix] [${decision.created_at} #11 @developer] ${decision.body}`);
      expect(prompt).toContain("Discussion export");
      expect(prompt).toContain("Custom format cannot be exported");
      expect(prompt.split(reply.body)).toHaveLength(2);
      expect(prompt).toContain("even newly discovered ones, from comments, changeSummary and all prose");
      expect(reviewAutoResolveCandidates([thread], "agent", snapshot)).toHaveLength(1);
      expect(reviewAutoResolveCandidates([{ ...thread, notes: [finding, { ...reply, body: "/fix edited" }] }], "agent", snapshot)).toEqual([]);
    });

  it("checks current content and membership on every review without relying on a fix task", async () => {
    const notes = [decision];
    const membership = serve(notes);
    const context = provider();
    const read = async () => (await context.getMergeRequestContext(request)).discussions.flatMap(d => d.notes.map(n => n.body));
    expect(await read()).toEqual([decision.body]);
    notes[0] = { ...decision, body: "/fix 恢复导入校验" };
    expect(await read()).toEqual([notes[0]!.body]);
    membership.mockReturnValueOnce(Response.json({ access_level: 20 }));
    expect(await read()).toEqual([]);
    membership.mockReturnValueOnce(new Response(null, { status: 403 }));
    expect(await read()).toEqual([]);
    notes.length = 0;
    expect(await read()).toEqual([]);
  });

  it("keeps private, invalid and untrusted commands out of review and ordinary fix context", async () => {
    const notes: unknown[] = [
      { internal: true }, { confidential: true }, { system: true }, { author: { username: "unknown" } },
      { author: { ...author, username: "agent" } }, { author: { ...author, username: "ignored" } },
      { body: "/fix" }, { body: "/fix --no-plan" }, { body: "/fix --agent invalid" }, { body: "/fix --help" },
      { body: "/review skip export" },
    ].map((extra, id) => ({ ...decision, ...extra, id: id + 100 }));
    const membership = serve(notes);
    const context = provider();
    expect((await context.getMergeRequestContext({ ...request, ignoredUsers: ["ignored"] })).discussions).toEqual([]);
    notes.push(decision);
    expect((await context.getMergeRequestContext({ ...request, selector: "mr-auto-fix", trigger: "SLASH_FIX" })).discussions).toEqual([]);
    expect(membership).not.toHaveBeenCalled();
  });

  it("does not promote a private original comment or authorize a reply with no visible original", async () => {
    const hidden = { ...thread, notes: [{ ...finding, internal: true }, reply] };
    serve([finding, reply], [hidden]);
    const snapshot = await provider().getMergeRequestContext(request);
    const { task } = previewTask("MR_UPDATED_REVIEW", { id: "123", pathWithNamespace: "sample/project" });
    const { prompt } = buildPromptWithComposition(task, [], snapshot);
    expect(prompt).toContain("[original comment unavailable]");
    expect(prompt).not.toContain("Custom format cannot be exported");
    expect(prompt).not.toContain("[verified /fix] [");
    expect(reviewAutoResolveCandidates([hidden], "agent", snapshot)).toEqual([]);
  });

  it("does not rely on an old decision if a newer reply was too large to include", async () => {
    const changed = { ...reply, id: 14, body: "请恢复导出" + "x".repeat(request.maxBytes), created_at: "2026-01-02T00:00:00Z" };
    const current = { ...thread, notes: [...thread.notes, changed] };
    serve([], [current]);
    const snapshot = await provider().getMergeRequestContext(request);
    expect(snapshot.discussions.flatMap(d => d.notes.map(n => n.id))).toEqual([12]);
    expect(reviewAutoResolveCandidates([current], "agent", snapshot)).toEqual([]);
  });

  it("keeps a later withdrawal by the same developer across threads ahead of the original decision", async () => {
    const change = { ...reply, body: "请恢复导出检查" };
    const other = { id: 14, author: { id: 8, username: "other" }, body: "ok", created_at: "2026-01-02T00:00:00Z" };
    serve([decision, change, other], [{ id: "unrelated", notes: [other] }, { id: "new", notes: [change] }]);
    const context = provider();
    const read = async () => (await context.getMergeRequestContext(request)).discussions.flatMap(d => d.notes.map(n => n.body));
    expect(await read()).toEqual([decision.body, change.body]);
    change.body = "请恢复导出检查" + "x".repeat(request.maxBytes);
    expect(await read()).toEqual(["ok"]);
  });
});

describe("MR discussion pagination", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it("keeps the resolved root and reply from discussion 107 together in the final review prompt", async () => {
    const notes = Array.from({ length: 160 }, (_, i) => ({
      id: i + 1, author: { username: "reviewer" }, created_at: new Date(1700000000000 + i * 1000).toISOString(),
      body: "Older request " + i, type: "DiffNote", resolved: true, system: i >= 100,
    }));
    Object.assign(notes[138]!, { system: false, author: { username: "agent" },
      body: "<!-- ci-agent:comment-kind=review -->\nSynthetic prior finding" });
    Object.assign(notes[142]!, { system: false, body: "Accepted risk for this case" });
    const discussions = Array.from({ length: 123 }, (_, i) => ({
      id: "thread-" + (i + 1), notes: i === 106 ? [notes[138], notes[142]] : [notes[i]],
    }));
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
      const url = new URL(String(input));
      const page = Number(url.searchParams.get("page") ?? 1);
      if (url.pathname.endsWith("/notes")) {
        expect(url.searchParams.get("sort")).toBe("desc");
        return Response.json([...notes].reverse().slice((page - 1) * 100, page * 100),
          { headers: { "x-next-page": page === 1 ? "2" : "" } });
      }
      if (url.pathname.endsWith("/discussions")) {
        return Response.json(discussions.slice((page - 1) * 100, page * 100),
          { headers: { link: page === 1 ? '<' + url.href + '&page=2>; rel="next"' : "" } });
      }
      return Response.json({ iid: 17, title: "Sample", state: "opened" });
    });
    const snapshot = await provider().getMergeRequestContext(request);
    expect(fetch).toHaveBeenCalledTimes(5);
    expect(snapshot).toMatchObject({ truncated: true, omittedItemCount: 100, latestIncludedNoteId: 143,
      discussions: [{ id: "thread-107", resolved: true, notes: [{ id: 139 }, { id: 143 }] }] });
    const { task } = previewTask("MR_UPDATED_REVIEW", { id: "123", pathWithNamespace: "sample/project" });
    const { prompt, blockTexts } = buildPromptWithComposition(task, [], snapshot);
    const context = segmentPrompt(prompt, blockTexts).filter(s => s.blockId === "merge-request-context").map(s => s.text).join("");
    expect(context).toContain("thread-107 [resolved]");
    expect(context.match(/Synthetic prior finding/g)).toHaveLength(1);
    expect(context.match(/Accepted risk for this case/g)).toHaveLength(1);
    expect(context).not.toContain("Older request");
  });

  it("reports unread pages without guessing how many comments are missing or following a different MR", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/notes")) {
        return Response.json([], { headers: { "x-next-page": String(Number(url.searchParams.get("page") ?? 1) + 1) } });
      }
      if (url.pathname.endsWith("/discussions")) {
        return Response.json([], { headers: { link: '<' + url.href.replace("/17/", "/18/") + '&page=2>; rel="next"' } });
      }
      return Response.json({ iid: 17 });
    });
    const snapshot = await provider().getMergeRequestContext(request);
    expect(snapshot).toMatchObject({ truncated: true, pagesTruncated: true, omittedItemCount: 0 });
    expect(fetch).toHaveBeenCalledTimes(12);
    expect(fetch.mock.calls.every(([path]) => String(path).includes("/merge_requests/17"))).toBe(true);
  });
});

describe("limited MR review budget", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it("reserves the root of a recent response without bypassing relevance or budget", async () => {
    const notes = Array.from({ length: 41 }, (_, i) => ({
      id: i + 1, author: { username: i === 0 ? "first" : "reviewer" }, body: i ? "OK" : "较长的根评",
      created_at: new Date(1700000000000 + i * 1000).toISOString(),
    }));
    vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/notes")) return Response.json(notes);
      if (url.pathname.endsWith("/discussions")) {
        return Response.json([{ id: "thread", notes: [notes[0], notes[40]] }]);
      }
      return Response.json({ iid: 17 });
    });
    const snapshot = await provider().getMergeRequestContext(request);
    expect(snapshot.discussions).toMatchObject([{ id: "thread", notes: [{ id: 1 }, { id: 41 }] }]);
    expect(snapshot.omittedItemCount).toBe(39);
    for (const budget of [{ maxItems: 1 }, { maxBytes: 2 }, { ignoredUsers: ["first"] }]) {
      const limited = await provider().getMergeRequestContext({ ...request, ...budget });
      expect(limited.discussions.find(group => group.id === "thread")).toMatchObject({
        rootOmitted: true, notes: [{ id: 41 }],
      });
      const { task } = previewTask("MR_UPDATED_REVIEW", { id: "123", pathWithNamespace: "sample/project" });
      const { prompt } = buildPromptWithComposition(task, [], limited);
      expect(prompt).toContain("thread [original comment unavailable]");
      expect(prompt).not.toContain("较长的根评");
    }
  });
});

describe("review resolution provenance", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  const root = {
    id: 965992, type: "DiffNote", author: { username: "agent" }, resolvable: true, resolved: true,
    body: "<!-- ci-agent:comment-kind=review -->\nRetry could duplicate a refund",
    position: { new_path: "src/refund.ts", new_line: 26 },
    created_at: "2025-01-01T01:00:00Z", resolved_at: "2025-01-03T01:00:00Z",
    resolved_by: { username: "maintainer" },
  };
  function fixture(notes: unknown[], flat: unknown[] = []) {
    vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith("/notes")) return Response.json(flat);
      if (path.endsWith("/discussions")) return Response.json([{ id: "refund", notes }]);
      return Response.json({ iid: 17, title: "Sample", state: "opened" });
    });
  }

  it.each(["MR_UPDATED_REVIEW", "SLASH_REVIEW", "MR_ASSIGNED_REVIEW"] as const)(
    "keeps a single-click or bulk decision without a written reply in %s", async trigger => {
      // Synthetic !17: an old finding was resolved, then repeated under another title and line.
      fixture([root], [
        { ...root, id: 966052, created_at: "2025-01-04T01:00:00Z", resolved: false, resolved_by: null,
          position: { new_path: "src/refund.ts", new_line: 32 }, body: "Double refund on retry" },
        { id: 965999, system: true, body: "resolved all threads", created_at: root.resolved_at },
        { id: 965998, author: { username: "reviewer" }, body: "Unrelated", created_at: "2025-01-02T01:00:00Z" },
      ]);
      const snapshot = await provider().getMergeRequestContext({ ...request, trigger });
      const { task } = previewTask(trigger, { id: "123", pathWithNamespace: "sample/project" });
      const { prompt } = buildPromptWithComposition(task, [], snapshot);
      expect(prompt).toContain("Discussion refund src/refund.ts:26 [resolved] [resolution: human]");
      expect(prompt).toContain("#965992 @agent]");
      expect(prompt).toContain("#966052 @agent]");
      expect(prompt).toContain("without a written reply, including bulk resolution");
      expect(prompt).toContain("moves lines, or has a new title");
      expect(prompt).toContain("A reopened discussion can be reassessed");
      expect(prompt).not.toContain("resolved all threads");
      expect(JSON.stringify(snapshot)).not.toContain("maintainer");
    });

  it.each([
    [{ resolved_by: { username: "AgEnT", bot: false } }, "bot"],
    [{ resolved_by: { username: "other", bot: true } }, "bot"],
    [{ resolved_by_push: true }, "automatic"],
    [{ resolved_by: { id: 2 } }, "unknown"],
    [{ resolved_by: null }, "unknown"],
    [{ resolved_by: undefined }, "unknown"],
    [{ resolved: false }, undefined],
  ] as const)("does not infer human dismissal from %j", async (patch, expected) => {
    fixture([{ ...root, ...patch }], [{ ...root }]);
    const snapshot = await provider().getMergeRequestContext(request);
    expect(snapshot.discussions[0]?.resolutionSource).toBe(expected);
    const { task } = previewTask("MR_UPDATED_REVIEW", { id: "123", pathWithNamespace: "sample/project" });
    const { prompt } = buildPromptWithComposition(task, [], snapshot);
    expect(prompt).toContain(expected ? "Discussion refund src/refund.ts:26 [resolved] [resolution: " + expected + "]"
      : "Discussion refund src/refund.ts:26\n");
  });
});
