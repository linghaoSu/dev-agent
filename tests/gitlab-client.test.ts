import { afterEach, describe, expect, it, vi } from "vitest";

import { GitLabClient, type GitLabDiscussionNotePosition } from "../packages/gitlab/src/index.ts";

describe("GitLabClient", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("aborts requests when the configured timeout elapses", async () => {
    vi.useFakeTimers();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const signal = (init as RequestInit | undefined)?.signal;
      return new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener("abort", () => {
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        });
      });
    });
    const client = new GitLabClient({
      baseUrl: "https://gitlab.example",
      token: "token",
      requestTimeoutMs: 10,
    });

    const request = client.createMergeRequestNote({
      projectId: 123,
      mergeRequestIid: 45,
      body: "note",
    });
    const rejection = expect(request).rejects.toThrow(/timed out after 10ms/);
    await vi.advanceTimersByTimeAsync(10);

    await rejection;
    expect(fetchSpy).toHaveBeenCalledWith(
      "https://gitlab.example/api/v4/projects/123/merge_requests/45/notes",
      expect.objectContaining({
        signal: expect.any(AbortSignal),
      }),
    );
  });

  it("keeps the project and pipeline fixed while looking for a second-page Playwright job", async () => {
    const client = new GitLabClient({ baseUrl: "https://gitlab.example", token: "token" });
    const first = () => new Response('[{"id":1}]', { headers: { "x-next-page": "2" } });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(first()).mockResolvedValueOnce(first())
      .mockResolvedValueOnce(new Response('[{"id":2,"name":"browser"}]'));
    await expect(client.listPipelineJobsWithArtifacts(123, 456)).resolves.toEqual([{ id: 1 }]);
    await expect(client.listPipelineJobsWithArtifacts(123, 456, undefined, "all"))
      .resolves.toEqual([{ id: 1 }, { id: 2, name: "browser" }]);
    expect(fetchSpy.mock.calls.at(-1)?.[0]).toBe("https://gitlab.example/api/v4/projects/123/pipelines/456/jobs?per_page=100&page=2");
  });

  it("fetches merge request details", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ sha: "sha-1" }), { status: 200 }),
    );
    const client = new GitLabClient({
      baseUrl: "https://gitlab.example",
      token: "token",
    });

    await expect(client.getMergeRequest(123, 45)).resolves.toEqual({ sha: "sha-1" });
    expect(fetchSpy).toHaveBeenCalledWith(
      "https://gitlab.example/api/v4/projects/123/merge_requests/45",
      expect.objectContaining({
        headers: expect.objectContaining({ "PRIVATE-TOKEN": "token" }),
      }),
    );
  });

  it("uses OAuth Bearer auth without leaking the token into PRIVATE-TOKEN", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ id: 9, username: "alice" }));
    const client = new GitLabClient({ baseUrl: "https://gitlab.example", token: "oauth-token", authType: "bearer" });
    await client.getCurrentUser();
    const headers = new Headers((fetchSpy.mock.calls[0]?.[1] as RequestInit).headers);
    expect(headers.get("authorization")).toBe("Bearer oauth-token");
    expect(headers.has("private-token")).toBe(false);
  });

  it("returns the highest effective project or group access level", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({
        permissions: {
          project_access: { access_level: 20 },
          group_access: { access_level: 30 },
        },
      }))
      .mockResolvedValueOnce(Response.json({ permissions: null }));
    const client = new GitLabClient({
      baseUrl: "https://gitlab.example",
      token: "oauth-token",
      authType: "bearer",
    });

    await expect(client.getProjectAccessLevel(123)).resolves.toBe(30);
    await expect(client.getProjectAccessLevel("group/project")).resolves.toBe(0);
    expect(fetchSpy).toHaveBeenNthCalledWith(
      1,
      "https://gitlab.example/api/v4/projects/123",
      expect.objectContaining({
        headers: expect.objectContaining({ authorization: "Bearer oauth-token" }),
      }),
    );
    expect(fetchSpy).toHaveBeenNthCalledWith(
      2,
      "https://gitlab.example/api/v4/projects/group%2Fproject",
      expect.any(Object),
    );
  });

  it("falls back to membership when GitLab reports null permissions for an inherited member", async () => {
    // Observed on gitlab.com: a Developer inheriting from the parent
    // group gets `permissions: {project_access: null, group_access: null}`
    // from GET /projects/:id while /members/all/:id answers 30.
    const fetchSpy = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ permissions: { project_access: null, group_access: null } }))
      .mockResolvedValueOnce(Response.json({ id: 79, access_level: 30 }));
    const client = new GitLabClient({
      baseUrl: "https://gitlab.example",
      token: "oauth-token",
      authType: "bearer",
    });

    await expect(client.getProjectAccessLevel(3298, 79)).resolves.toBe(30);
    expect(fetchSpy).toHaveBeenNthCalledWith(
      2,
      "https://gitlab.example/api/v4/projects/3298/members/all/79",
      expect.any(Object),
    );
  });

  it("does not pay for the membership probe when permissions already answer, or without a user id", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ permissions: { project_access: { access_level: 40 } } }))
      .mockResolvedValueOnce(Response.json({ permissions: null }));
    const client = new GitLabClient({
      baseUrl: "https://gitlab.example",
      token: "oauth-token",
      authType: "bearer",
    });

    await expect(client.getProjectAccessLevel(1, 79)).resolves.toBe(40);
    await expect(client.getProjectAccessLevel(2)).resolves.toBe(0);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("reads a non-member as level 0 when the membership endpoint 404s", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ permissions: null }))
      .mockResolvedValueOnce(new Response("not found", { status: 404 }));
    const client = new GitLabClient({
      baseUrl: "https://gitlab.example",
      token: "oauth-token",
      authType: "bearer",
    });

    await expect(client.getProjectAccessLevel(5, 79)).resolves.toBe(0);
  });

  it("returns a project member's inherited access level", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({ access_level: 30 }),
    );
    const client = new GitLabClient({
      baseUrl: "https://gitlab.example",
      token: "token",
    });

    await expect(client.getProjectMemberAccessLevel("group/project", 7)).resolves.toBe(30);
    expect(fetchSpy).toHaveBeenCalledWith(
      "https://gitlab.example/api/v4/projects/group%2Fproject/members/all/7",
      expect.any(Object),
    );
  });

  it("fetches the current token user and looks up users by username", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 9, username: "labmate" }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify([{ id: 9, username: "labmate" }]), { status: 200 }));
    const client = new GitLabClient({
      baseUrl: "https://gitlab.example",
      token: "token",
    });

    await expect(client.getCurrentUser()).resolves.toEqual({ id: 9, username: "labmate" });
    await expect(client.getUserByUsername("labmate")).resolves.toEqual({ id: 9, username: "labmate" });

    expect(fetchSpy).toHaveBeenNthCalledWith(
      1,
      "https://gitlab.example/api/v4/user",
      expect.objectContaining({
        headers: expect.objectContaining({ "PRIVATE-TOKEN": "token" }),
      }),
    );
    expect(fetchSpy).toHaveBeenNthCalledWith(
      2,
      "https://gitlab.example/api/v4/users?username=labmate",
      expect.objectContaining({
        headers: expect.objectContaining({ "PRIVATE-TOKEN": "token" }),
      }),
    );
  });

  it("creates and updates merge request notes", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 987 }), { status: 201 }))
      .mockResolvedValueOnce(new Response("", { status: 200 }));
    const client = new GitLabClient({
      baseUrl: "https://gitlab.example",
      token: "token",
    });

    await expect(client.createMergeRequestNote({
      projectId: "group/project",
      mergeRequestIid: 45,
      body: "queued",
    })).resolves.toEqual({ id: 987 });
    await client.updateMergeRequestNote({
      projectId: "group/project",
      mergeRequestIid: 45,
      noteId: 987,
      body: "done",
    });

    expect(fetchSpy).toHaveBeenNthCalledWith(
      1,
      "https://gitlab.example/api/v4/projects/group%2Fproject/merge_requests/45/notes",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ body: "queued" }),
      }),
    );
    expect(fetchSpy).toHaveBeenNthCalledWith(
      2,
      "https://gitlab.example/api/v4/projects/group%2Fproject/merge_requests/45/notes/987",
      expect.objectContaining({
        method: "PUT",
        body: JSON.stringify({ body: "done" }),
      }),
    );
  });

  it("accepts numeric string note ids and rejects unsafe note ids before requesting GitLab", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("", { status: 200 }));
    const client = new GitLabClient({
      baseUrl: "https://gitlab.example",
      token: "token",
    });

    await client.updateMergeRequestNote({
      projectId: "group/project",
      mergeRequestIid: 45,
      noteId: "987654321012",
      body: "done",
    });

    expect(fetchSpy).toHaveBeenCalledWith(
      "https://gitlab.example/api/v4/projects/group%2Fproject/merge_requests/45/notes/987654321012",
      expect.objectContaining({ method: "PUT" }),
    );
    fetchSpy.mockClear();

    await expect(client.updateIssueNote({
      projectId: "group/project",
      issueIid: 7,
      noteId: "12/34",
      body: "done",
    })).rejects.toThrow("Invalid GitLab note id: 12/34");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("lists and deletes MR notes and fetches failed pipeline diagnostics", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify([{ id: 1, body: "note" }]), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify([{ id: "discussion-1", notes: [{ id: 2 }] }]), { status: 200 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(JSON.stringify([{ id: 77, name: "test", status: "failed" }]), { status: 200 }))
      .mockResolvedValueOnce(new Response("test trace", { status: 200 }))
      .mockResolvedValueOnce(new Response("", { status: 201 }));
    const client = new GitLabClient({
      baseUrl: "https://gitlab.example",
      token: "token",
    });

    await expect(client.listMergeRequestNotes("group/project", 45)).resolves.toEqual([{ id: 1, body: "note" }]);
    await expect(client.listMergeRequestDiscussions("group/project", 45)).resolves.toEqual([
      { id: "discussion-1", notes: [{ id: 2 }] },
    ]);
    await client.deleteMergeRequestNote({ projectId: "group/project", mergeRequestIid: 45, noteId: "987" });
    await expect(client.listPipelineJobs("group/project", 111, "failed")).resolves.toEqual([
      { id: 77, name: "test", status: "failed" },
    ]);
    await expect(client.getJobTrace("group/project", 77)).resolves.toBe("test trace");
    await client.retryPipeline("group/project", 111);

    expect(fetchSpy).toHaveBeenNthCalledWith(
      1,
      "https://gitlab.example/api/v4/projects/group%2Fproject/merge_requests/45/notes?per_page=100&sort=asc&order_by=created_at",
      expect.objectContaining({ headers: expect.objectContaining({ "PRIVATE-TOKEN": "token" }) }),
    );
    expect(fetchSpy).toHaveBeenNthCalledWith(
      2,
      "https://gitlab.example/api/v4/projects/group%2Fproject/merge_requests/45/discussions?per_page=100",
      expect.objectContaining({ headers: expect.objectContaining({ "PRIVATE-TOKEN": "token" }) }),
    );
    expect(fetchSpy).toHaveBeenNthCalledWith(
      3,
      "https://gitlab.example/api/v4/projects/group%2Fproject/merge_requests/45/notes/987",
      expect.objectContaining({ method: "DELETE" }),
    );
    expect(fetchSpy).toHaveBeenNthCalledWith(
      4,
      "https://gitlab.example/api/v4/projects/group%2Fproject/pipelines/111/jobs?scope[]=failed&per_page=100",
      expect.objectContaining({ headers: expect.objectContaining({ "PRIVATE-TOKEN": "token" }) }),
    );
    expect(fetchSpy).toHaveBeenNthCalledWith(
      5,
      "https://gitlab.example/api/v4/projects/group%2Fproject/jobs/77/trace",
      expect.objectContaining({ headers: expect.objectContaining({ "PRIVATE-TOKEN": "token" }) }),
    );
    expect(fetchSpy).toHaveBeenNthCalledWith(
      6,
      "https://gitlab.example/api/v4/projects/group%2Fproject/pipelines/111/retry",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("creates merge request discussions with optional diff position", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("", { status: 201 }));
    const client = new GitLabClient({
      baseUrl: "https://gitlab.example",
      token: "token",
    });

    await client.createMergeRequestDiscussion({
      projectId: "group/project",
      mergeRequestIid: 45,
      body: "inline finding",
      position: {
        baseSha: "base-sha",
        startSha: "start-sha",
        headSha: "head-sha",
        oldPath: "Dockerfile",
        newPath: "Dockerfile",
        newLine: 10,
      },
    });

    expect(fetchSpy).toHaveBeenCalledWith(
      "https://gitlab.example/api/v4/projects/group%2Fproject/merge_requests/45/discussions",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          "PRIVATE-TOKEN": "token",
          "content-type": "application/json",
        }),
        body: JSON.stringify({
          body: "inline finding",
          position: {
            position_type: "text",
            base_sha: "base-sha",
            start_sha: "start-sha",
            head_sha: "head-sha",
            old_path: "Dockerfile",
            new_path: "Dockerfile",
            new_line: 10,
          },
        }),
      }),
    );
  });

  it("returns the created discussion so callers can record its id", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ id: "d0c1", notes: [{ id: 901 }] }), { status: 201 }),
    );
    const client = new GitLabClient({ baseUrl: "https://gitlab.example", token: "token" });

    await expect(client.createMergeRequestDiscussion({ projectId: 1, mergeRequestIid: 2, body: "x" }))
      .resolves.toEqual({ id: "d0c1", notes: [{ id: 901 }] });
  });

  it("lists the issues a merge request closes", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify([{ iid: 12, project_id: 1, title: "t", description: "d" }]), { status: 200 }),
    );
    const client = new GitLabClient({ baseUrl: "https://gitlab.example", token: "token" });

    await expect(client.listMergeRequestClosesIssues("group/project", 45))
      .resolves.toEqual([{ iid: 12, project_id: 1, title: "t", description: "d" }]);
    expect(fetchSpy).toHaveBeenCalledWith(
      "https://gitlab.example/api/v4/projects/group%2Fproject/merge_requests/45/closes_issues?per_page=100",
      expect.objectContaining({ headers: expect.objectContaining({ "PRIVATE-TOKEN": "token" }) }),
    );
  });

  it("lists a project's most recently updated merge requests in any state", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify([{ iid: 482, title: "feat", state: "merged" }]), { status: 200 }),
    );
    const client = new GitLabClient({ baseUrl: "https://gitlab.example", token: "token" });

    await expect(client.listRecentMergeRequests(2048, 500)).resolves.toEqual([{ iid: 482, title: "feat", state: "merged" }]);
    expect(fetchSpy).toHaveBeenCalledWith(
      "https://gitlab.example/api/v4/projects/2048/merge_requests?state=all&order_by=updated_at&sort=desc&per_page=100",
      expect.anything(),
    );
  });

  it("replies to existing merge request discussions", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ id: 654 }), { status: 201 }),
    );
    const client = new GitLabClient({
      baseUrl: "https://gitlab.example",
      token: "token",
    });

    await expect(client.createMergeRequestDiscussionNote({
      projectId: "group/project",
      mergeRequestIid: 45,
      discussionId: "abc123",
      body: "已处理该建议。",
    })).resolves.toEqual({ id: 654 });

    expect(fetchSpy).toHaveBeenCalledWith(
      "https://gitlab.example/api/v4/projects/group%2Fproject/merge_requests/45/discussions/abc123/notes",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          "PRIVATE-TOKEN": "token",
          "content-type": "application/json",
        }),
        body: JSON.stringify({ body: "已处理该建议。" }),
      }),
    );
  });

  it("replies to existing issue discussions", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ id: 765 }), { status: 201 }),
    );
    const client = new GitLabClient({
      baseUrl: "https://gitlab.example",
      token: "token",
    });

    await expect(client.createIssueDiscussionNote({
      projectId: "group/project",
      issueIid: 7,
      discussionId: "issue-discussion-1",
      body: "计划已入队。",
    })).resolves.toEqual({ id: 765 });

    expect(fetchSpy).toHaveBeenCalledWith(
      "https://gitlab.example/api/v4/projects/group%2Fproject/issues/7/discussions/issue-discussion-1/notes",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          "PRIVATE-TOKEN": "token",
          "content-type": "application/json",
        }),
        body: JSON.stringify({ body: "计划已入队。" }),
      }),
    );
  });

  it("updates merge request reviewers without dropping existing reviewer ids", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ reviewer_ids: [7, 9] }), { status: 200 }),
    );
    const client = new GitLabClient({
      baseUrl: "https://gitlab.example",
      token: "token",
    });

    await expect(client.updateMergeRequestReviewers({
      projectId: "group/project",
      mergeRequestIid: 45,
      reviewerIds: [7, 9],
    })).resolves.toEqual({ reviewer_ids: [7, 9] });

    expect(fetchSpy).toHaveBeenCalledWith(
      "https://gitlab.example/api/v4/projects/group%2Fproject/merge_requests/45",
      expect.objectContaining({
        method: "PUT",
        headers: expect.objectContaining({
          "PRIVATE-TOKEN": "token",
          "content-type": "application/json",
        }),
        body: JSON.stringify({ reviewer_ids: [7, 9] }),
      }),
    );
  });

  it.each(["match", "label", "label-approved", "empty", "sha", "project", "plan", "approval", "task", "ambiguous"] as const)("reconciles an Issue implementation MR by branch and publication identity (%s)", async mode => {
    const row = { iid: 88, web_url: "https://gitlab.example/group/project/-/merge_requests/88",
      source_branch: "ci-agent/issue-7-task-abcd", target_branch: "main", source_project_id: 7, target_project_id: 7,
      sha: "a".repeat(40), description: "Approved plan: `hash`\nImplementation task: `task-id`" };
    if (mode === "sha") row.sha = "b".repeat(40);
    if (mode === "project") row.source_project_id = 8;
    if (mode === "plan") row.description = "Approved plan: `other`\nImplementation task: `task-id`";
    if (mode === "task") row.description = "Approved plan: `hash`\nImplementation task: `other`";
    if (mode === "label") row.description = "Trigger: `copilot/planned` label\nImplementation task: `task-id`";
    else row.description += mode === "approval" ? "\nApproval note: 1045" : "\nApproval note: 104";
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify(mode === "empty" ? [] : mode === "ambiguous" ? [row, row] : [row]), { status: 200 }));
    const client = new GitLabClient({ baseUrl: "https://gitlab.example", token: "token", authType: "bearer" });
    const result = client.findIssueImplementationMergeRequest({ projectId: 7, sourceBranch: row.source_branch,
      targetBranch: "main", headSha: "a".repeat(40), taskId: "task-id", ...(mode.startsWith("label") ? {} : { planHash: "hash", approvalNoteId: "104" }) });
    if (mode === "match" || mode === "label") await expect(result).resolves.toEqual({ iid: 88, webUrl: row.web_url });
    else if (mode === "empty") await expect(result).resolves.toBeUndefined();
    else await expect(result).rejects.toThrow("does not match its task, plan or pushed commit");
    const [url, options] = fetchSpy.mock.calls[0];
    expect(new URL(String(url)).searchParams.get("state")).toBe("all");
    expect(new URL(String(url)).searchParams.get("source_branch")).toBe(row.source_branch);
    expect(options).toMatchObject({ headers: { authorization: "Bearer token" } });
  });

  it("creates draft merge requests with issue approval metadata", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({
        iid: 88,
        web_url: "https://gitlab.example/group/project/-/merge_requests/88",
      }), { status: 201 }),
    );
    const client = new GitLabClient({
      baseUrl: "https://gitlab.example",
      token: "token",
    });

    await expect(client.createDraftMergeRequest({
      projectId: "group/project",
      sourceBranch: "ci-agent/issue-7-task-abcd1234",
      targetBranch: "main",
      title: "Draft: Resolve issue #7",
      description: "Approved plan: `abc123`",
      removeSourceBranch: true,
    })).resolves.toEqual({
      iid: 88,
      webUrl: "https://gitlab.example/group/project/-/merge_requests/88",
    });

    expect(fetchSpy).toHaveBeenCalledWith(
      "https://gitlab.example/api/v4/projects/group%2Fproject/merge_requests",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          "PRIVATE-TOKEN": "token",
          "content-type": "application/json",
        }),
        body: JSON.stringify({
          source_branch: "ci-agent/issue-7-task-abcd1234",
          target_branch: "main",
          title: "Draft: Resolve issue #7",
          description: "Approved plan: `abc123`",
          remove_source_branch: true,
          draft: true,
        }),
      }),
    );
  });

  it("adds reviewer_ids to a draft merge request only when reviewers are given", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify({ iid: 88 }), { status: 201 }));
    const client = new GitLabClient({ baseUrl: "https://gitlab.example", token: "token" });
    const request = { projectId: 7, sourceBranch: "ci-agent/issue-7", targetBranch: "main", title: "Draft: x", description: "d", removeSourceBranch: true };
    await client.createDraftMergeRequest({ ...request, reviewerIds: [42] });
    await client.createDraftMergeRequest({ ...request, reviewerIds: [] });
    const bodies = fetchSpy.mock.calls.map(([, init]) => JSON.parse(String((init as RequestInit).body)) as Record<string, unknown>);
    expect(bodies[0]).toEqual({ source_branch: "ci-agent/issue-7", target_branch: "main", title: "Draft: x", description: "d",
      remove_source_branch: true, draft: true, reviewer_ids: [42] });
    expect(bodies[1]).not.toHaveProperty("reviewer_ids");
  });
});

describe("GitLabClient project onboarding (issue #83)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function client(authType?: "bearer") {
    return new GitLabClient({ baseUrl: "https://gitlab.example", token: "token", authType });
  }

  function page(body: unknown, next?: string): Response {
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: next
        ? { link: `<${next}>; rel="next", <https://gitlab.example/api/v4/projects?page=1>; rel="first"` }
        : {},
    });
  }

  it("follows Link rel=next until the last page of member projects", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(page([{ id: 1, path_with_namespace: "g/a" }], "https://gitlab.example/api/v4/projects?membership=true&page=2"))
      .mockResolvedValueOnce(page([{ id: 2, path_with_namespace: "g/b" }], "https://gitlab.example/api/v4/projects?membership=true&page=3"))
      .mockResolvedValueOnce(page([{ id: 3, path_with_namespace: "g/c" }]));

    const projects = await client("bearer").listMemberProjects({ minAccessLevel: 40, archived: false });
    expect(projects.items.map((project) => project.id)).toEqual([1, 2, 3]);
    expect(projects.truncated).toBe(false);
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    const first = new URL(String(fetchSpy.mock.calls[0]![0]));
    expect(first.pathname).toBe("/api/v4/projects");
    expect(first.searchParams.get("membership")).toBe("true");
    expect(first.searchParams.get("min_access_level")).toBe("40");
    expect(first.searchParams.get("archived")).toBe("false");
    expect(first.searchParams.get("per_page")).toBe("100");
    // The bearer header is sent on every page, including the followed ones.
    for (const call of fetchSpy.mock.calls) {
      expect((call[1] as RequestInit).headers).toEqual(expect.objectContaining({ authorization: "Bearer token" }));
    }
  });

  it("lists member groups across pages, scoped to real memberships", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(page([{ id: 1, full_path: "fe/alpha" }], "https://gitlab.example/api/v4/groups?page=2"))
      .mockResolvedValueOnce(page([{ id: 2, full_path: "fe/beta" }]));

    const groups = await client("bearer").listMemberGroups({ minAccessLevel: 40 });
    expect(groups.items.map((group) => group.full_path)).toEqual(["fe/alpha", "fe/beta"]);
    expect(groups.truncated).toBe(false);
    const first = new URL(String(fetchSpy.mock.calls[0]![0]));
    expect(first.pathname).toBe("/api/v4/groups");
    expect(first.searchParams.get("min_access_level")).toBe("40");
    // Without this the endpoint lists every public group on the instance and
    // min_access_level stops filtering them.
    expect(first.searchParams.get("all_available")).toBe("false");
    expect(first.searchParams.get("per_page")).toBe("100");
  });

  it("stops at maxPages for a picker listing and says the list was cut short", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(page([{ id: 1, full_path: "fe/alpha" }], "https://gitlab.example/api/v4/groups?page=2"))
      .mockResolvedValueOnce(page([{ id: 2, full_path: "fe/beta" }], "https://gitlab.example/api/v4/groups?page=3"));

    const groups = await client("bearer").listMemberGroups({ minAccessLevel: 40, maxPages: 2 });
    expect(groups.items.map((group) => group.id)).toEqual([1, 2]);
    // The item count cannot carry this: an instance may cap per_page well below
    // 100, so a truncated list is not necessarily a full one.
    expect(groups.truncated).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("reports a picker listing that ended on its own as not truncated", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(page([{ id: 1, full_path: "fe/alpha" }], "https://gitlab.example/api/v4/groups?page=2"))
      .mockResolvedValueOnce(page([{ id: 2, full_path: "fe/beta" }]));

    const groups = await client("bearer").listMemberGroups({ minAccessLevel: 40, maxPages: 5 });
    expect(groups.truncated).toBe(false);
  });

  it("finds a hook on the second page of project hooks", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(page([{ id: 1, url: "https://other.example/hook" }], "https://gitlab.example/api/v4/projects/7/hooks?page=2"))
      .mockResolvedValueOnce(page([{ id: 2, url: "https://ci.example/gitlab/webhook" }]));
    const hooks = await client().listProjectHooks(7);
    expect(hooks.map((hook) => hook.id)).toEqual([1, 2]);
  });

  it("refuses to follow a Link that leaves the configured API origin", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(page([{ id: 1 }], "https://evil.example/api/v4/projects?page=2"));
    await expect(client("bearer").listMemberProjects({ minAccessLevel: 40 })).rejects.toThrow(/outside the configured API origin/);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls.some((call) => String(call[0]).includes("evil.example"))).toBe(false);
  });

  it("fetches exactly one GitLab page when page is set and does not follow Link rel=next", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(page(
        [{ id: 1, name: "Console", path: "console", path_with_namespace: "ndx/frontend-engineering/console" }],
        "https://gitlab.example/api/v4/projects?membership=true&page=2",
      ));

    const projects = await client("bearer").listMemberProjects({ archived: false, page: 1, search: "frontend-eng" });
    expect(projects.items.map((project) => project.id)).toEqual([1]);
    expect(projects.truncated).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const first = new URL(String(fetchSpy.mock.calls[0]![0]));
    expect(first.searchParams.get("page")).toBe("1");
    expect(first.searchParams.get("membership")).toBe("true");
    expect(first.searchParams.get("archived")).toBe("false");
    expect(first.searchParams.get("per_page")).toBe("100");
    expect(first.searchParams.get("search")).toBe("frontend-eng");
    expect(first.searchParams.get("search_namespaces")).toBe("true");
    expect(first.searchParams.get("order_by")).toBe("similarity");
    expect(first.searchParams.get("sort")).toBe("desc");
    expect(first.searchParams.has("min_access_level")).toBe(false);
  });

  it("omits min_access_level for member groups when the floor is unset", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(page([{ id: 1, full_path: "fe/alpha" }]));

    const groups = await client("bearer").listMemberGroups({ page: 2, perPage: 50, search: "fe alpha" });
    expect(groups.truncated).toBe(false);
    const first = new URL(String(fetchSpy.mock.calls[0]![0]));
    expect(first.searchParams.get("page")).toBe("2");
    expect(first.searchParams.get("per_page")).toBe("50");
    expect(first.searchParams.get("search")).toBe("fe alpha");
    expect(first.searchParams.has("min_access_level")).toBe(false);
    expect(first.searchParams.get("all_available")).toBe("false");
  });

  it("treats an off-origin Link as truncated without following it on a single-page fetch", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(page([{ id: 1 }], "https://evil.example/api/v4/projects?page=2"));
    const projects = await client("bearer").listMemberProjects({ page: 1 });
    expect(projects.truncated).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls.some((call) => String(call[0]).includes("evil.example"))).toBe(false);
  });

  it("encodes project paths and user ids and keeps the private token header", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 9, path_with_namespace: "group/sub/proj.js" }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 5, access_level: 30 }), { status: 200 }))
      .mockResolvedValueOnce(new Response("not found", { status: 404 }));
    const api = client();
    await api.getProject("group/sub/proj.js");
    expect(fetchSpy.mock.calls[0]![0]).toBe("https://gitlab.example/api/v4/projects/group%2Fsub%2Fproj.js");
    expect((fetchSpy.mock.calls[0]![1] as RequestInit).headers).toEqual(expect.objectContaining({ "PRIVATE-TOKEN": "token" }));

    await expect(api.getProjectMemberAll(9, 5)).resolves.toEqual({ id: 5, access_level: 30 });
    expect(fetchSpy.mock.calls[1]![0]).toBe("https://gitlab.example/api/v4/projects/9/members/all/5");

    // Direct membership 404 means "inherited or absent", not an error.
    await expect(api.getProjectDirectMember(9, 5)).resolves.toBeUndefined();
    expect(fetchSpy.mock.calls[2]![0]).toBe("https://gitlab.example/api/v4/projects/9/members/5");
  });

  it("looks a user up by numeric id and maps 404 to undefined", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 7, username: "alice", state: "blocked" }), { status: 200 }))
      .mockResolvedValueOnce(new Response("not found", { status: 404 }))
      .mockResolvedValueOnce(new Response("boom", { status: 500 }));
    const api = client();

    await expect(api.getUser(7)).resolves.toEqual({ id: 7, username: "alice", state: "blocked" });
    expect(fetchSpy.mock.calls[0]![0]).toBe("https://gitlab.example/api/v4/users/7");

    await expect(api.getUser(8)).resolves.toBeUndefined();
    await expect(api.getUser(9)).rejects.toMatchObject({ statusCode: 500 });
  });

  it("encodes group paths for effective group membership and maps 404 to undefined", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 7, access_level: 30 }), { status: 200 }))
      .mockResolvedValueOnce(new Response("not found", { status: 404 }))
      .mockResolvedValueOnce(new Response("boom", { status: 500 }));
    const api = client();

    await expect(api.getGroupMemberAll("a/b", 7)).resolves.toEqual({ id: 7, access_level: 30 });
    expect(fetchSpy.mock.calls[0]![0]).toBe("https://gitlab.example/api/v4/groups/a%2Fb/members/all/7");

    await expect(api.getGroupMemberAll("a/b", 8)).resolves.toBeUndefined();
    await expect(api.getGroupMemberAll(12, 9)).rejects.toMatchObject({ statusCode: 500 });
  });

  it("adds, updates members and creates, updates hooks with JSON bodies", async () => {    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}", { status: 200 }));
    const api = client();
    await api.addProjectMember(9, 5, 30);
    await api.updateProjectMember(9, 5, 30);
    await api.createProjectHook(9, { url: "https://ci.example/gitlab/webhook", token: "s", merge_requests_events: true });
    await api.updateProjectHook(9, 12, { url: "https://ci.example/gitlab/webhook", issues_events: true });
    expect(fetchSpy.mock.calls.map((call) => [call[0], (call[1] as RequestInit).method, (call[1] as RequestInit).body])).toEqual([
      ["https://gitlab.example/api/v4/projects/9/members", "POST", JSON.stringify({ user_id: 5, access_level: 30 })],
      ["https://gitlab.example/api/v4/projects/9/members/5", "PUT", JSON.stringify({ access_level: 30 })],
      ["https://gitlab.example/api/v4/projects/9/hooks", "POST", JSON.stringify({ url: "https://ci.example/gitlab/webhook", token: "s", merge_requests_events: true })],
      ["https://gitlab.example/api/v4/projects/9/hooks/12", "PUT", JSON.stringify({ url: "https://ci.example/gitlab/webhook", issues_events: true })],
    ]);
  });

  it("deletes hooks and direct members with DELETE; 404 resolves false, other errors throw", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response("not found", { status: 404 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response("not found", { status: 404 }))
      .mockResolvedValueOnce(new Response("forbidden", { status: 403 }));
    const api = client();
    await expect(api.deleteProjectHook(9, 12)).resolves.toBe(true);
    await expect(api.deleteProjectHook(9, 13)).resolves.toBe(false);
    await expect(api.removeProjectMember(9, 5)).resolves.toBe(true);
    await expect(api.removeProjectMember(9, 6)).resolves.toBe(false);
    await expect(api.removeProjectMember(9, 7)).rejects.toMatchObject({ statusCode: 403 });
    expect(fetchSpy.mock.calls.map((call) => [call[0], (call[1] as RequestInit).method])).toEqual([
      ["https://gitlab.example/api/v4/projects/9/hooks/12", "DELETE"],
      ["https://gitlab.example/api/v4/projects/9/hooks/13", "DELETE"],
      ["https://gitlab.example/api/v4/projects/9/members/5", "DELETE"],
      ["https://gitlab.example/api/v4/projects/9/members/6", "DELETE"],
      ["https://gitlab.example/api/v4/projects/9/members/7", "DELETE"],
    ]);
  });

  it("classifies the current token's scopes: classic, granular, unsupported, or an error", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ scopes: ["api", "read_user"] }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ granular_scopes: [{ boundary: "user", permissions: ["read_user"] }] }), { status: 200 }))
      .mockResolvedValueOnce(new Response("not found", { status: 404 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 1, name: "token" }), { status: 200 }))
      .mockResolvedValueOnce(new Response("forbidden", { status: 403 }))
      .mockResolvedValueOnce(new Response("nope", { status: 500 }));
    const api = client();
    await expect(api.getCurrentTokenScopes()).resolves.toEqual({ kind: "classic", scopes: ["api", "read_user"] });
    expect(fetchSpy.mock.calls[0]![0]).toBe("https://gitlab.example/api/v4/personal_access_tokens/self");
    await expect(api.getCurrentTokenScopes()).resolves.toEqual({ kind: "granular", granularScopes: [{ boundary: "user", permissions: ["read_user"] }] });
    await expect(api.getCurrentTokenScopes()).resolves.toEqual({ kind: "unsupported" });
    // A 2xx that names no scope field is an error, never "legacy instance".
    await expect(api.getCurrentTokenScopes()).rejects.toThrow(/neither scopes nor granular_scopes/);
    // 403 means the token's permissions are unknown, not that the endpoint is absent.
    await expect(api.getCurrentTokenScopes()).rejects.toThrow(/403/);
    await expect(api.getCurrentTokenScopes()).rejects.toThrow(/500/);
  });

  it("parses the next link out of a multi-relation Link header", async () => {
    const { nextLinkUrl } = await import("../packages/gitlab/src/client.ts");
    expect(nextLinkUrl('<https://g/api/v4/p?page=1>; rel="prev", <https://g/api/v4/p?page=3>; rel="next", <https://g/api/v4/p?page=9>; rel="last"'))
      .toBe("https://g/api/v4/p?page=3");
    expect(nextLinkUrl('<https://g/api/v4/p?page=9>; rel="last"')).toBeUndefined();
    expect(nextLinkUrl(null)).toBeUndefined();
  });
});

describe("GitLabClient review-view comment calls (§13.5)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const client = () => new GitLabClient({ baseUrl: "https://gitlab.example", token: "oauth", authType: "bearer" });
  const sent = (spy: { mock: { calls: unknown[][] } }, index = 0) => {
    const [url, init] = spy.mock.calls[index] as [string, RequestInit & { duplex?: string }];
    return { url, init, json: typeof init.body === "string" ? JSON.parse(init.body) : undefined };
  };

  it("sends a multi-line position as line_range with line codes", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ id: "d1", notes: [{ id: 5 }] }));
    await client().createMergeRequestDiscussion({
      projectId: 7,
      mergeRequestIid: 3,
      body: "b",
      position: {
        baseSha: "base", startSha: "start", headSha: "head", oldPath: "a.ts", newPath: "a.ts", newLine: 12,
        lineRange: {
          start: { lineCode: "abc_10_10", type: "old", oldLine: 10, newLine: 10 },
          end: { lineCode: "abc_13_12", type: "new", newLine: 12 },
        },
      },
    });
    expect(sent(fetchSpy).json).toEqual({
      body: "b",
      position: {
        position_type: "text", base_sha: "base", start_sha: "start", head_sha: "head", old_path: "a.ts", new_path: "a.ts", new_line: 12,
        line_range: {
          start: { line_code: "abc_10_10", type: "old", old_line: 10, new_line: 10 },
          end: { line_code: "abc_13_12", type: "new", new_line: 12 },
        },
      },
    });
  });

  it("creates drafts (positioned or as replies), edits, deletes and bulk-publishes them", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ id: 9 }));
    const gitlab = client();
    await gitlab.createMergeRequestDraftNote({ projectId: 7, mergeRequestIid: 3, body: "n", inReplyToDiscussionId: "d1" });
    await gitlab.updateMergeRequestDraftNote(7, 3, 9, "m");
    await gitlab.deleteMergeRequestDraftNote(7, 3, 9);
    await gitlab.bulkPublishMergeRequestDraftNotes(7, 3);
    const base = "https://gitlab.example/api/v4/projects/7/merge_requests/3/draft_notes";
    expect(fetchSpy.mock.calls.map(([url, init]) => [url, (init as RequestInit).method])).toEqual([
      [base, "POST"], [`${base}/9`, "PUT"], [`${base}/9`, "DELETE"], [`${base}/bulk_publish`, "POST"],
    ]);
    expect(sent(fetchSpy, 0).json).toEqual({ note: "n", in_reply_to_discussion_id: "d1" });
    expect(sent(fetchSpy, 1).json).toEqual({ note: "m" });
  });

  it("reads one draft and edits it with its own position, as GitLab returned it", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ id: 9 }));
    const gitlab = client();
    await gitlab.getMergeRequestDraftNote(7, 3, 9);
    // GitLab's own shape: nulls for the absent side and extra keys its PUT does not declare.
    const returned = {
      base_sha: "base", start_sha: "start", head_sha: "old-head", position_type: "text", old_path: "a.ts", new_path: "a.ts",
      old_line: null, new_line: 12, ignore_whitespace_change: false,
      line_range: { start: { line_code: "abc_10_10", type: null, old_line: 10, new_line: 10 }, end: { line_code: "abc_13_12", type: "new", old_line: null, new_line: 12 } },
    } as unknown as GitLabDiscussionNotePosition;
    await gitlab.updateMergeRequestDraftNote(7, 3, 9, "m", returned);
    await gitlab.updateMergeRequestDraftNote(7, 3, 9, "m", { ...returned, line_range: null } as unknown as GitLabDiscussionNotePosition);
    await gitlab.updateMergeRequestDraftNote(7, 3, 9, "m", { new_path: "a.ts", new_line: 1 });
    const url = "https://gitlab.example/api/v4/projects/7/merge_requests/3/draft_notes/9";
    expect(fetchSpy.mock.calls.map(([target, init]) => [target, (init as RequestInit | undefined)?.method ?? "GET"])).toEqual([
      [url, "GET"], [url, "PUT"], [url, "PUT"], [url, "PUT"],
    ]);
    const single = { base_sha: "base", start_sha: "start", head_sha: "old-head", position_type: "text", old_path: "a.ts", new_path: "a.ts", new_line: 12 };
    expect(sent(fetchSpy, 1).json).toEqual({
      note: "m",
      position: {
        ...single,
        line_range: { start: { line_code: "abc_10_10", old_line: 10, new_line: 10 }, end: { line_code: "abc_13_12", type: "new", new_line: 12 } },
      },
    });
    expect(sent(fetchSpy, 2).json).toEqual({ note: "m", position: single });
    // Without the shas GitLab would refuse the position; the text alone is all that can go.
    expect(sent(fetchSpy, 3).json).toEqual({ note: "m" });
  });

  it("resolves discussions and manages note award emoji", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({}));
    const gitlab = client();
    await gitlab.resolveMergeRequestDiscussion(7, 3, "abc", true);
    await gitlab.createMergeRequestNoteAwardEmoji(7, 3, 11, "thumbsup");
    await gitlab.deleteMergeRequestNoteAwardEmoji(7, 3, 11, 900);
    expect(fetchSpy.mock.calls.map(([url, init]) => [url, (init as RequestInit).method])).toEqual([
      ["https://gitlab.example/api/v4/projects/7/merge_requests/3/discussions/abc?resolved=true", "PUT"],
      ["https://gitlab.example/api/v4/projects/7/merge_requests/3/notes/11/award_emoji", "POST"],
      ["https://gitlab.example/api/v4/projects/7/merge_requests/3/notes/11/award_emoji/900", "DELETE"],
    ]);
    expect(sent(fetchSpy, 1).json).toEqual({ name: "thumbsup" });
  });

  it("streams uploads half-duplex with the caller's multipart header", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ markdown: "![a](/uploads/x/a.png)", url: "/uploads/x/a.png" }));
    async function* body() {
      yield new TextEncoder().encode("--b\r\n");
    }
    const stream = body();
    await expect(client().uploadProjectFile(7, stream, "multipart/form-data; boundary=b", "5")).resolves.toMatchObject({ url: "/uploads/x/a.png" });
    const { url, init } = sent(fetchSpy);
    expect(url).toBe("https://gitlab.example/api/v4/projects/7/uploads");
    expect(init.body).toBe(stream);
    expect(init.duplex).toBe("half");
    expect(new Headers(init.headers).get("content-type")).toBe("multipart/form-data; boundary=b");
    expect(new Headers(init.headers).get("content-length")).toBe("5");
  });

  it("downloads a project upload from the API, falling back to the web path", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("{\"message\":\"403 Forbidden\"}", { status: 403 }))
      .mockResolvedValueOnce(new Response("PNG", { status: 200, headers: { "content-type": "image/png", "content-length": "3" } }));
    const upload = await client().downloadProjectUpload(7, "abcdef0123", "a b.png");
    expect(upload.contentType).toBe("image/png");
    expect(upload.contentLength).toBe("3");
    expect(await new Response(upload.body).text()).toBe("PNG");
    expect(fetchSpy.mock.calls.map(([url, init]) => [url, (init as RequestInit).redirect])).toEqual([
      ["https://gitlab.example/api/v4/projects/7/uploads/abcdef0123/a%20b.png", "manual"],
      ["https://gitlab.example/-/project/7/uploads/abcdef0123/a%20b.png", "manual"],
    ]);
  });

  it("treats a login page or redirect on the web path as refused, keeping the API's error", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("{\"message\":\"403 Forbidden\"}", { status: 403 }))
      .mockResolvedValueOnce(new Response("<html>sign in</html>", { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }));
    await expect(client().downloadProjectUpload(7, "abcdef0123", "a.png")).rejects.toMatchObject({ statusCode: 403 });

    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("", { status: 404 }))
      .mockResolvedValueOnce(new Response("", { status: 302, headers: { location: "/users/sign_in" } }));
    await expect(client().downloadProjectUpload(7, "abcdef0123", "a.png")).rejects.toMatchObject({ statusCode: 404 });
  });

  it("renders Markdown in a project's context", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ html: "<p>x</p>" }));
    await expect(client().renderMarkdown("x", "group/app")).resolves.toBe("<p>x</p>");
    expect(sent(fetchSpy).url).toBe("https://gitlab.example/api/v4/markdown");
    expect(sent(fetchSpy).json).toEqual({ text: "x", gfm: true, project: "group/app" });
  });

  it("reads note HTML, URLs and award emoji from GraphQL across pages", async () => {
    const page = (nodes: unknown[], hasNextPage: boolean, endCursor: string | null) => Response.json({
      data: { project: { mergeRequest: { discussions: { pageInfo: { hasNextPage, endCursor }, nodes } } } },
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(page([{ notes: { nodes: [{
        id: "gid://gitlab/DiffNote/11", bodyHtml: "<p>a</p>", url: "https://gitlab.example/mr/3#note_11",
        awardEmoji: { nodes: [{ name: "thumbsup", user: { username: "dev" } }] },
      }] } }], true, "c1"))
      .mockResolvedValueOnce(page([{ notes: { nodes: [{ id: "gid://gitlab/Note/12", bodyHtml: null, url: null, awardEmoji: { nodes: [] } }] } }], false, null));

    await expect(client().listMergeRequestNoteRenderings("group/app", 3)).resolves.toEqual([
      { noteId: "11", bodyHtml: "<p>a</p>", url: "https://gitlab.example/mr/3#note_11", awards: [{ name: "thumbsup", username: "dev" }] },
      { noteId: "12", bodyHtml: "", awards: [] },
    ]);
    expect(sent(fetchSpy, 0).url).toBe("https://gitlab.example/api/graphql");
    expect(sent(fetchSpy, 0).json.variables).toEqual({ project: "group/app", iid: "3", after: null });
    expect(sent(fetchSpy, 1).json.variables).toEqual({ project: "group/app", iid: "3", after: "c1" });
  });

  it("fails a GraphQL response that carries errors", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ errors: [{ message: "Field 'x' doesn't exist" }] }));
    await expect(client().listMergeRequestNoteRenderings("group/app", 3)).rejects.toThrow(/Field 'x' doesn't exist/);
  });

  it("keeps GitLab's response text on request errors", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response('{"message":"413 Request Entity Too Large"}', { status: 413 }));
    await expect(client().renderMarkdown("x", "g/a")).rejects.toMatchObject({
      statusCode: 413, responseText: '{"message":"413 Request Entity Too Large"}',
    });
  });
});

describe("GitLabClient MR diffs (review view V3)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function page(body: unknown, next?: string): Response {
    return new Response(JSON.stringify(body), { status: 200, headers: next ? { link: `<${next}>; rel="next"` } : {} });
  }

  it("pins code search and raw diff reads to the authorized project", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(page([{ path: "lib/use.ts", startline: 7, data: "untrusted result text" }]))
      .mockResolvedValueOnce(new Response("raw patch"));
    const client = new GitLabClient({ baseUrl: "https://gitlab.example", token: "token" });
    const signal = new AbortController().signal;
    const sha = "b".repeat(40);
    expect(await client.searchReviewCode(3, sha, "x&ref=main", 2, signal)).toEqual([{ path: "lib/use.ts", start: 7 }]);
    const url = new URL(String(fetchSpy.mock.calls[0]![0]));
    expect(url.pathname).toBe("/api/v4/projects/3/search");
    expect(Object.fromEntries(url.searchParams)).toEqual({ scope: "blobs", search: "x&ref=main", ref: sha, per_page: "10", page: "2" });
    expect(await new Response(await client.downloadMergeRequestRawDiff(3, 2, signal)).text()).toBe("raw patch");
    expect(String(fetchSpy.mock.calls[1]![0])).toBe("https://gitlab.example/api/v4/projects/3/merge_requests/2/raw_diffs");
  });

  it("walks every page of /merge_requests/:iid/diffs", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(page([{ old_path: "a.pb.go", new_path: "a.pb.go", generated_file: true }], "https://gitlab.example/api/v4/projects/3536/merge_requests/86/diffs?per_page=100&page=2"))
      .mockResolvedValueOnce(page([{ old_path: "b.ts", new_path: "b.ts", generated_file: false }]));
    const client = new GitLabClient({ baseUrl: "https://gitlab.example", token: "token" });
    const diffs = await client.listMergeRequestDiffs(3536, 86);
    expect(diffs).toEqual({
      items: [
        { old_path: "a.pb.go", new_path: "a.pb.go", generated_file: true },
        { old_path: "b.ts", new_path: "b.ts", generated_file: false },
      ],
      truncated: false,
    });
    const first = new URL(String(fetchSpy.mock.calls[0]![0]));
    expect(first.pathname).toBe("/api/v4/projects/3536/merge_requests/86/diffs");
    expect(first.searchParams.get("per_page")).toBe("100");
  });

  it("reports a list cut short by the page budget instead of failing", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      page([{ old_path: "a", new_path: "a" }], "https://gitlab.example/api/v4/projects/1/merge_requests/2/diffs?page=2"),
    );
    const client = new GitLabClient({ baseUrl: "https://gitlab.example", token: "token" });
    expect(await client.listMergeRequestDiffs(1, 2, { maxPages: 1 })).toEqual({ items: [{ old_path: "a", new_path: "a" }], truncated: true });
  });
});
