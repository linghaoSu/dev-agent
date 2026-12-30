import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiError, archiveApproval, closeTaskSession, fetchTaskPage, logout, openTaskSession, startInteractiveLogin } from "../apps/web/src/api.ts";

describe("AX task session controls", () => {
  afterEach(() => vi.restoreAllMocks());
  const session = { id: "observed-session", status: "OPEN", expiresAt: "2030-01-01T00:00:00Z", gitlabUsername: "owner" };

  it("opens the existing task with an empty body and leaves identity to OAuth", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ session })));
    expect(await openTaskSession("task/id")).toEqual(session);
    expect(fetch).toHaveBeenCalledWith("/api/tasks/task%2Fid/session/open", {
      method: "POST", credentials: "same-origin",
    });
  });

  it("closes only the session UUID observed by the caller", async () => {
    const closed = { ...session, status: "CLOSED" };
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ session: closed })));
    expect(await closeTaskSession("task/id", session.id)).toEqual(closed);
    expect(fetch).toHaveBeenCalledWith("/api/tasks/task%2Fid/session/close", {
      method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "observed-session" }),
    });
  });

  it("does not replay a mutation after a lost reply", async () => {
    const failure = new TypeError("Failed to fetch");
    const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(failure);
    await expect(openTaskSession("task")).rejects.toBe(failure);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("preserves ownership and stale-session rejections", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ error: "会话身份已变化" }), { status: 409 }));
    await expect(closeTaskSession("task", "old-session")).rejects.toMatchObject({ status: 409, message: "会话身份已变化" });
  });

  it("preserves the cleanup-pending reason instead of treating CLOSED as released", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({
      error: "Session is closed; AX cleanup is pending confirmation", reason: "cleanup_pending",
    }), { status: 409 }));
    await expect(closeTaskSession("task", "current-session")).rejects.toMatchObject({ status: 409, reason: "cleanup_pending" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe("interactive login recovery", () => {
  afterEach(() => vi.restoreAllMocks());
  const session = { sessionId: "same-session", credentialId: "cred", agent: "opencode", status: "running",
    expiresAt: "2030-01-01T00:00:00Z", websocketPath: "/api/credentials/cred/interactive-login/session" };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

  it("reconnects an existing running session without issuing another POST", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(json({ session }));
    expect(await startInteractiveLogin("cred")).toEqual(session);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]?.[1]).not.toHaveProperty("method", "POST");
  });

  it.each(["codex", "addon-agy"])("resumes only the same dismissed %s login", async agent => {
    const current = { ...session, agent };
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(json({ session: current }));
    expect(await startInteractiveLogin("cred", session.sessionId)).toEqual(current);
    expect(fetch.mock.calls).toEqual([["/api/credentials/cred/interactive-login", { credentials: "same-origin" }]]);
  });

  const verified = { ok: true, code: "verified", message: "验证通过", at: "2026-02-01T01:02:03Z" };
  it.each([{ status: "verifying" }, { status: "closed", verified }])(
    "reads the original detached login's %j status without another POST", async patch => {
      const current = { ...session, ...patch };
      const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(json({ session: current }));
      expect(await startInteractiveLogin("cred", session.sessionId)).toEqual(current);
      expect(fetch.mock.calls).toEqual([["/api/credentials/cred/interactive-login", { credentials: "same-origin" }]]);
    });

  it.each([
    {},
    { session: { ...session, status: "closed" } },
    { session: { ...session, status: "closed", verified, sessionId: "other" } },
    { session: { ...session, expiresAt: "2001-01-01T00:00:00Z" } },
    { session: { ...session, sessionId: "other" } },
  ])("does not start or join a replacement when the paused session is unavailable (%j)", async body => {
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(json(body));
    await expect(startInteractiveLogin("cred", session.sessionId)).rejects.toThrow("请再点「交互登录」");
    expect(fetch.mock.calls).toEqual([["/api/credentials/cred/interactive-login", { credentials: "same-origin" }]]);
  });

  it.each([{ expiresAt: "2001-01-01T00:00:00Z" }, { expiresAt: "invalid" }, { status: "starting" }])(
    "does not reopen or replay an interrupted sign-in with %j", async patch => {
      const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(json({ session: { ...session, ...patch } }));
      await expect(startInteractiveLogin("cred")).rejects.toThrow();
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(fetch.mock.calls[0]?.[1]).not.toHaveProperty("method", "POST");
    });

  it("rejects an expired recovery response and does not repeat the write", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(json({}))
      .mockResolvedValueOnce(json({ error: "lost start" }, 504))
      .mockResolvedValueOnce(json({ session: { ...session, expiresAt: "2001-01-01T00:00:00Z" } }));
    await expect(startInteractiveLogin("cred")).rejects.toMatchObject({ status: 504 });
    expect(fetch.mock.calls.filter(([, options]) => options?.method === "POST")).toHaveLength(1);
  });

  it.each([504, 409, "network"])("recovers the same session after %s without replaying POST", async (failure) => {
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(json({}));
    if (failure === "network") fetch.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    else fetch.mockResolvedValueOnce(json({ error: "lost start" }, failure as number));
    fetch.mockResolvedValueOnce(json({ session }));
    expect(await startInteractiveLogin("cred")).toEqual(session);
    expect(fetch.mock.calls.filter(([, options]) => options?.method === "POST")).toHaveLength(1);
  });

  it.each(["starting", "closed"])("does not attach a %s session after a failed POST", async (status) => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(json({}))
      .mockResolvedValueOnce(json({ error: "lost start" }, 504))
      .mockResolvedValueOnce(json({ session: { ...session, status } }));
    await expect(startInteractiveLogin("cred")).rejects.toMatchObject({ status: 504 });
  });

  it("preserves authentication rejection without attempting recovery", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(json({}))
      .mockResolvedValueOnce(json({ error: "expired" }, 401));
    await expect(startInteractiveLogin("cred")).rejects.toMatchObject({ status: 401 });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});

describe("web API errors", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([401, 403, 429, 503])("preserves HTTP %i and the server error message", async (status) => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(
      JSON.stringify({ error: `request failed with ${status}` }),
      { status, headers: { "content-type": "application/json" } },
    ));

    await expect(fetchTaskPage()).rejects.toEqual(
      expect.objectContaining<ApiError>({
        name: "ApiError",
        status,
        message: `request failed with ${status}`,
      }),
    );
  });

  it("uses the endpoint fallback when the error body is not JSON", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("unavailable", { status: 503 }));

    await expect(fetchTaskPage()).rejects.toMatchObject({
      status: 503,
      message: "Failed to load tasks",
    });
  });

  it("asks the server for the page it wants, and omits the default filter", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      new Response(
        JSON.stringify({ tasks: [], statusCounts: { all: 0, running: 0, blocked: 0, failed: 0, completed: 0 } }),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    );

    await fetchTaskPage();
    // "all" is the server's default, so sending it would only make the URL
    // (and the browser cache key) differ for no reason.
    expect(fetchMock).toHaveBeenCalledWith("/api/tasks", { credentials: "same-origin" });

    await fetchTaskPage({ filter: "running", cursor: "2026-08-27T07:02:31.861Z|abc", limit: 25 });
    const url = fetchMock.mock.calls.at(-1)?.[0] as string;
    const params = new URLSearchParams(url.split("?")[1]);
    expect(params.get("filter")).toBe("running");
    // The cursor is opaque and must survive the round trip byte for byte —
    // its `|`, `:` and `.` all need encoding to come back intact.
    expect(params.get("cursor")).toBe("2026-08-27T07:02:31.861Z|abc");
    expect(params.get("limit")).toBe("25");
  });

  it("rejects logout when the server fails so the UI does not show a false logged-out state", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(
      JSON.stringify({ error: "credential deletion failed" }),
      { status: 500, headers: { "content-type": "application/json" } },
    ));

    await expect(logout()).rejects.toMatchObject({
      name: "ApiError",
      status: 500,
      message: "credential deletion failed",
    });
  });

  it("resolves logout on 204", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));

    await expect(logout()).resolves.toBeUndefined();
  });

  it("archives approval artifacts through the expected endpoint", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));

    await expect(archiveApproval("artifact/id")).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledWith("/api/approvals/artifact%2Fid/archive", {
      method: "POST",
      credentials: "same-origin",
    });
  });
});
