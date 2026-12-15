import { afterEach, describe, expect, it, vi } from "vitest";
import { GitLabClient } from "../packages/gitlab/src/index.ts";
import { GitLabContextProvider } from "../apps/server/src/gitlab-context.ts";
import { buildPromptWithComposition } from "../apps/server/src/prompts.ts";
import { previewTask, segmentPrompt } from "../apps/server/src/prompt-preview.ts";

const request = {
  taskId: "review", projectId: 123, mergeRequestIid: 17, trigger: "MR_UPDATED_REVIEW", selector: "mr-review",
  maxItems: 2, maxBytes: 2000, botUsername: "agent",
} as const;

function provider() {
  return new GitLabContextProvider(new GitLabClient({ baseUrl: "https://gitlab.example", token: "token" }));
}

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
