import { afterEach, describe, expect, it, vi } from "vitest";

import { GitLabRequestError, type GitLabTokenScopes } from "../packages/gitlab/src/index.ts";
import {
  connectProjects,
  disconnectProjects,
  parseConnectProjectIds,
  type ProjectConnectSettings,
} from "../apps/server/src/http/gitlab-project-connect.ts";
import { FakeGitLab, project, signedInApp } from "./helpers/gitlab-project-connect.ts";

const settings: ProjectConnectSettings = {
  gitlabUrl: "https://gitlab.example",
  publicBaseUrl: "https://ci.example",
  botUsername: "dev-agent-bot",
  webhookSecret: "hook-secret",
};

const HOOK_URL = "https://ci.example/gitlab/webhook";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("parseConnectProjectIds", () => {
  it("accepts a deduplicated list of positive integers up to the limit", () => {
    expect(parseConnectProjectIds({ projectIds: [3, 1, 2] })).toEqual([3, 1, 2]);
    expect(() => parseConnectProjectIds({ projectIds: [] })).toThrow(/非空/);
    expect(() => parseConnectProjectIds({})).toThrow(/非空/);
    expect(() => parseConnectProjectIds({ projectIds: [1, 1] })).toThrow(/重复/);
    expect(() => parseConnectProjectIds({ projectIds: ["group/*"] })).toThrow(/正整数/);
    expect(() => parseConnectProjectIds({ projectIds: [1.5] })).toThrow(/正整数/);
    expect(() => parseConnectProjectIds({ projectIds: [0] })).toThrow(/正整数/);
    expect(() => parseConnectProjectIds({ projectIds: Array.from({ length: 101 }, (_, index) => index + 1) })).toThrow(/最多接入 100/);
  });
});

describe("connectProjects", () => {
  it("adds the bot as Developer and creates the hook on an unconfigured project", async () => {
    const gitlab = new FakeGitLab();
    gitlab.projects.set(1, project(1, "fe/alpha"));
    const results = await connectProjects(gitlab, settings, [1]);
    expect(results).toEqual([{
      id: 1,
      pathWithNamespace: "fe/alpha",
      webUrl: "https://gitlab.example/fe/alpha",
      status: "ok",
      member: { action: "added" },
      hook: { action: "created" },
    }]);
    expect(gitlab.writeCalls()).toEqual([
      "addProjectMember:1:77:30",
      `createProjectHook:1:${JSON.stringify({
        push_events: false,
        merge_requests_events: true,
        issues_events: true,
        note_events: true,
        pipeline_events: true,
        url: HOOK_URL,
        enable_ssl_verification: true,
        token: "hook-secret",
      })}`,
    ]);
    // Results never carry the secret.
    expect(JSON.stringify(results)).not.toContain("hook-secret");
  });

  it("skips members at Developer or above and never downgrades", async () => {
    const gitlab = new FakeGitLab();
    gitlab.projects.set(1, project(1, "fe/alpha"));
    gitlab.projects.set(2, project(2, "fe/beta"));
    gitlab.members.set("1:77", { id: 77, access_level: 30 });
    gitlab.members.set("2:77", { id: 77, access_level: 50 });
    gitlab.hooks.set(1, [{ id: 1, url: HOOK_URL, merge_requests_events: true, issues_events: true, note_events: true, enable_ssl_verification: true }]);
    gitlab.hooks.set(2, [{ id: 2, url: HOOK_URL, merge_requests_events: true, issues_events: true, note_events: true, enable_ssl_verification: true }]);
    const results = await connectProjects(gitlab, settings, [1, 2]);
    expect(results.map((item) => [item.id, item.status, item.member.action, item.hook.action])).toEqual([
      [1, "ok", "skipped", "updated"],
      [2, "ok", "skipped", "updated"],
    ]);
    expect(gitlab.writeCalls().filter((call) => /Member/.test(call))).toEqual([]);
  });

  it("raises a lower direct membership to Developer instead of re-adding", async () => {
    const gitlab = new FakeGitLab();
    gitlab.projects.set(1, project(1, "fe/alpha"));
    gitlab.members.set("1:77", { id: 77, access_level: 20 });
    gitlab.directMembers.set("1:77", { id: 77, access_level: 20 });
    const [result] = await connectProjects(gitlab, settings, [1]);
    expect(result!.member).toEqual({ action: "updated" });
    expect(gitlab.writeCalls().filter((call) => /Member/.test(call))).toEqual(["updateProjectMember:1:77:30"]);
  });

  it("repairs an incomplete hook while preserving unrelated flags and other hooks", async () => {
    const gitlab = new FakeGitLab();
    gitlab.projects.set(1, project(1, "fe/alpha"));
    gitlab.members.set("1:77", { id: 77, access_level: 30 });
    gitlab.hooks.set(1, [
      { id: 5, url: "https://elsewhere.example/hook", push_events: true },
      { id: 6, url: HOOK_URL, merge_requests_events: true, issues_events: false, note_events: false, push_events: true, tag_push_events: true, enable_ssl_verification: false },
    ]);
    const [result] = await connectProjects(gitlab, settings, [1]);
    expect(result!.hook).toEqual({ action: "updated" });
    expect(gitlab.writeCalls()).toEqual([
      `updateProjectHook:1:6:${JSON.stringify({
        push_events: true,
        tag_push_events: true,
        merge_requests_events: true,
        issues_events: true,
        note_events: true,
        pipeline_events: true,
        url: HOOK_URL,
        enable_ssl_verification: true,
        token: "hook-secret",
      })}`,
    ]);
    const hooks = gitlab.hooks.get(1)!;
    expect(hooks).toHaveLength(2);
    expect(hooks[0]).toMatchObject({ id: 5, url: "https://elsewhere.example/hook", push_events: true });
    expect(hooks[1]).toMatchObject({ id: 6, push_events: true, tag_push_events: true, issues_events: true, enable_ssl_verification: true });
  });

  it("updates an auto-disabled hook but never fires GitLab's test delivery, which replays real project events", async () => {
    const gitlab = new FakeGitLab();
    gitlab.projects.set(1, project(1, "fe/alpha"));
    gitlab.members.set("1:77", { id: 77, access_level: 30 });
    gitlab.hooks.set(1, [{ id: 6, url: HOOK_URL, merge_requests_events: true, issues_events: false, note_events: true, pipeline_events: true, enable_ssl_verification: true, alert_status: "disabled" }]);
    const [result] = await connectProjects(gitlab, settings, [1]);
    // Config is repaired (issues_events completed, secret rewritten)...
    expect(gitlab.writeCalls().filter((call) => call.startsWith("updateProjectHook:1:6"))).toHaveLength(1);
    expect(gitlab.hooks.get(1)![0]!.issues_events).toBe(true);
    // ...but the step is honest that the hook is still disabled, and no test endpoint was touched.
    expect(result!.status).toBe("partial");
    expect(result!.hook.action).toBe("failed");
    expect(result!.hook.error).toMatch(/仍处于 GitLab 自动禁用状态.*Test 以重新启用.*重放/);
    expect(gitlab.calls.some((call) => /test/i.test(call))).toBe(false);
  });

  it("writes enable_ssl_verification=false for an http PUBLIC_BASE_URL", async () => {
    const gitlab = new FakeGitLab();
    gitlab.projects.set(1, project(1, "fe/alpha"));
    gitlab.members.set("1:77", { id: 77, access_level: 30 });
    await connectProjects(gitlab, { ...settings, publicBaseUrl: "http://ci.example" }, [1]);
    expect(gitlab.writeCalls()[0]).toContain("\"url\":\"http://ci.example/gitlab/webhook\"");
    expect(gitlab.writeCalls()[0]).toContain("\"enable_ssl_verification\":false");
  });

  it("is idempotent: a second run converges without duplicate members or hooks", async () => {
    const gitlab = new FakeGitLab();
    gitlab.projects.set(1, project(1, "fe/alpha"));
    await connectProjects(gitlab, settings, [1]);
    const second = await connectProjects(gitlab, settings, [1]);
    expect(second[0]).toMatchObject({ status: "ok", member: { action: "skipped" }, hook: { action: "updated" } });
    expect(gitlab.hooks.get(1)).toHaveLength(1);
    expect([...gitlab.directMembers.keys()]).toEqual(["1:77"]);
  });

  it("performs no writes when the operator lost Maintainer access or the project vanished after preview", async () => {
    const gitlab = new FakeGitLab();
    gitlab.projects.set(1, project(1, "fe/alpha", { permissions: { project_access: { access_level: 30 } } }));
    const results = await connectProjects(gitlab, settings, [1, 999]);
    expect(results).toEqual([
      {
        id: 1,
        pathWithNamespace: "fe/alpha",
        webUrl: "https://gitlab.example/fe/alpha",
        status: "failed",
        member: { action: "not_run" },
        hook: { action: "not_run" },
        error: "当前账号在该项目缺少 Maintainer 及以上权限",
      },
      {
        id: 999,
        status: "failed",
        member: { action: "not_run" },
        hook: { action: "not_run" },
        error: "项目不存在或当前账号已失去访问权限",
      },
    ]);
    expect(gitlab.writeCalls()).toEqual([]);
  });

  it("handles a project renamed after preview through its stable id", async () => {
    const gitlab = new FakeGitLab();
    gitlab.projects.set(1, project(1, "fe/renamed-later"));
    const [result] = await connectProjects(gitlab, settings, [1]);
    expect(result).toMatchObject({ id: 1, pathWithNamespace: "fe/renamed-later", status: "ok" });
  });

  it("reports the member step as failed when GitLab queues the change for admin approval", async () => {
    const gitlab = new FakeGitLab();
    gitlab.projects.set(1, project(1, "fe/alpha"));
    // 2xx from the write, but the effective level never changes.
    gitlab.addProjectMember = async (projectId, userId, accessLevel) => {
      gitlab.calls.push(`addProjectMember:${projectId}:${userId}:${accessLevel}`);
      return { id: userId, access_level: accessLevel };
    };
    const [result] = await connectProjects(gitlab, settings, [1]);
    expect(result).toMatchObject({
      status: "partial",
      member: { action: "failed", error: expect.stringContaining("管理员审批") },
      hook: { action: "created" },
    });
    expect(gitlab.calls.filter((call) => call.startsWith("getProjectMemberAll:1:77"))).toHaveLength(2);
  });

  it("reports partial failure per project and keeps going for the others", async () => {
    const gitlab = new FakeGitLab();
    gitlab.projects.set(1, project(1, "fe/alpha"));
    gitlab.projects.set(2, project(2, "fe/beta"));
    gitlab.failures.set("addProjectMember:1", new GitLabRequestError(403, "{\"message\":\"Membership approval required\"}"));
    gitlab.failures.set("createProjectHook:2", new GitLabRequestError(429, "Too Many Requests"));
    const results = await connectProjects(gitlab, settings, [1, 2]);
    expect(results[0]).toMatchObject({
      id: 1,
      status: "partial",
      member: { action: "failed", error: expect.stringContaining("403") },
      hook: { action: "created" },
    });
    expect(results[1]).toMatchObject({
      id: 2,
      status: "partial",
      member: { action: "added" },
      hook: { action: "failed", error: "GitLab 请求被限流，请稍后重试" },
    });
  });

  it("re-reads state once after a 409 race instead of retrying the write", async () => {
    const gitlab = new FakeGitLab();
    gitlab.projects.set(1, project(1, "fe/alpha"));
    gitlab.members.set("1:77", { id: 77, access_level: 30 });
    gitlab.failures.set("createProjectHook:1", new GitLabRequestError(409, "{\"message\":\"Hook already exists\"}"));
    // A concurrent connect landed the hook between our list and create.
    const original = gitlab.listProjectHooks.bind(gitlab);
    let listCalls = 0;
    gitlab.listProjectHooks = async (projectId) => {
      listCalls += 1;
      if (listCalls === 2) {
        gitlab.hooks.set(1, [{ id: 9, url: HOOK_URL, merge_requests_events: true, issues_events: true, note_events: true, enable_ssl_verification: true }]);
      }
      return original(projectId);
    };
    const [result] = await connectProjects(gitlab, settings, [1]);
    expect(result!.hook).toEqual({ action: "updated" });
    expect(gitlab.writeCalls().filter((call) => call.startsWith("createProjectHook"))).toHaveLength(1);
    expect(gitlab.writeCalls().filter((call) => call.startsWith("updateProjectHook:1:9"))).toHaveLength(1);
  });

  it("reports whether the audit row was persisted instead of assuming it", async () => {
    const gitlab = new FakeGitLab();
    gitlab.projects.set(1, project(1, "fe/alpha"));
    gitlab.projects.set(2, project(2, "fe/beta"));
    const results = await connectProjects(gitlab, settings, [1, 2], {
      onResult: async (result) => {
        if (result.id === 2) throw new Error("database unavailable");
      },
    });
    expect(results[0]!.audit).toEqual({ recorded: true });
    expect(results[1]!.audit).toEqual({ recorded: false, error: "database unavailable" });
    // GitLab writes still happened and are reported; audit failure is per project.
    expect(results.map((item) => item.status)).toEqual(["ok", "ok"]);
  });

  it("redacts secrets from error summaries", async () => {
    const gitlab = new FakeGitLab();
    gitlab.projects.set(1, project(1, "fe/alpha"));
    gitlab.failures.set("createProjectHook:1", new Error("upstream echoed token hook-secret and user-token"));
    const [result] = await connectProjects(gitlab, settings, [1], { redact: ["user-token"] });
    expect(result!.hook.error).toBe("upstream echoed token [redacted] and [redacted]");
  });
});

describe("bot identity", () => {
  it("grants access to the account the bot token belongs to, not merely the configured name", async () => {
    const gitlab = new FakeGitLab();
    gitlab.projects.set(1, project(1, "fe/alpha"));
    const [result] = await connectProjects(gitlab, {
      ...settings,
      botIdentity: async () => ({ id: 77, username: "dev-agent-bot" }),
    }, [1]);
    expect(result).toMatchObject({ status: "ok", member: { action: "added" } });
    // The username lookup is not needed when the token identity is known.
    expect(gitlab.calls.filter((call) => call.startsWith("getUserByUsername"))).toEqual([]);
    expect(gitlab.writeCalls()[0]).toBe("addProjectMember:1:77:30");
  });

  it("refuses to run when the configured username disagrees with the token's identity", async () => {
    const gitlab = new FakeGitLab();
    gitlab.projects.set(1, project(1, "fe/alpha"));
    await expect(connectProjects(gitlab, {
      ...settings,
      botUsername: "labmate",
      botIdentity: async () => ({ id: 99, username: "dev-agent-bot" }),
    }, [1])).rejects.toMatchObject({ statusCode: 500, code: "bot_identity_mismatch" });
    expect(gitlab.writeCalls()).toEqual([]);
  });

  it("refuses to run when the bot token identity cannot be probed, instead of falling back to the name", async () => {
    const gitlab = new FakeGitLab();
    gitlab.projects.set(1, project(1, "fe/alpha"));
    await expect(connectProjects(gitlab, {
      ...settings,
      botIdentity: async () => { throw new GitLabRequestError(401, "{\"message\":\"401 Unauthorized\"}"); },
    }, [1])).rejects.toMatchObject({ statusCode: 503, code: "bot_identity_unavailable" });
    await expect(connectProjects(gitlab, {
      ...settings,
      botIdentity: async () => ({ username: "dev-agent-bot" }),
    }, [1])).rejects.toMatchObject({ statusCode: 503, code: "bot_identity_unavailable" });
    expect(gitlab.writeCalls()).toEqual([]);
    expect(gitlab.calls.filter((call) => call.startsWith("getUserByUsername"))).toEqual([]);
  });

  it("refuses a bot token whose scopes cannot support later review/clone work, and fails closed on granular PATs", async () => {
    const identity = async () => ({ id: 77, username: "dev-agent-bot" });
    const attempt = async (botTokenScopes: () => Promise<GitLabTokenScopes>) => {
      const gitlab = new FakeGitLab();
      gitlab.projects.set(1, project(1, "fe/alpha"));
      const outcome = await connectProjects(gitlab, { ...settings, botIdentity: identity, botTokenScopes }, [1]).catch((error: unknown) => error);
      return { outcome, writes: gitlab.writeCalls() };
    };
    // Classic token without api: refused, no writes.
    let run = await attempt(async () => ({ kind: "classic", scopes: ["read_user"] }));
    expect(run.outcome).toMatchObject({ statusCode: 500, code: "bot_token_insufficient_scope" });
    expect(run.writes).toEqual([]);
    // Granular PAT (GitLab 19.2+): refused until mapped, no writes.
    run = await attempt(async () => ({ kind: "granular", granularScopes: [{ boundary: "user" }] }));
    expect(run.outcome).toMatchObject({ statusCode: 500, code: "bot_token_granular_unsupported" });
    expect(run.writes).toEqual([]);
    // Probe error (including a 2xx with no recognisable scope field): refused, not treated as legacy.
    run = await attempt(async () => { throw new Error("returned neither scopes nor granular_scopes"); });
    expect(run.outcome).toMatchObject({ statusCode: 503, code: "bot_token_scope_unavailable" });
    expect(run.writes).toEqual([]);
    // Classic with api, or an instance without the endpoint: proceeds.
    for (const scopes of [async (): Promise<GitLabTokenScopes> => ({ kind: "classic", scopes: ["api"] }), async (): Promise<GitLabTokenScopes> => ({ kind: "unsupported" })]) {
      run = await attempt(scopes);
      expect((run.outcome as { status?: string }[])[0]?.status).toBe("ok");
    }
  });

  it("uses the username lookup only when the runtime has no bot client at all", async () => {
    const gitlab = new FakeGitLab();
    gitlab.projects.set(1, project(1, "fe/alpha"));
    const [result] = await connectProjects(gitlab, settings, [1]);
    expect(result).toMatchObject({ status: "ok" });
    expect(gitlab.calls.filter((call) => call.startsWith("getUserByUsername"))).toHaveLength(1);
  });
});

describe("POST /api/gitlab/projects/connect", () => {
  it("validates the body, acts as the operator, and audits each project without leaking secrets", async () => {
    const gitlab = new FakeGitLab();
    gitlab.projects.set(1, project(1, "fe/alpha"));
    gitlab.projects.set(2, project(2, "fe/beta"));
    gitlab.failures.set("createProjectHook:2", new Error("webhook create failed with hook-secret in body"));
    const { app, store, sessionCookie, fetcher } = await signedInApp(() => gitlab);
    const origin = "https://ci.example";
    try {
      const bad = await app.inject({
        method: "POST",
        url: "/api/gitlab/projects/connect",
        headers: { cookie: sessionCookie, origin },
        payload: { projectIds: ["fe/*"] },
      });
      expect(bad.statusCode).toBe(400);
      expect(bad.json()).toMatchObject({ code: "invalid_project_ids" });
      expect(gitlab.writeCalls()).toEqual([]);

      const response = await app.inject({
        method: "POST",
        url: "/api/gitlab/projects/connect",
        headers: { cookie: sessionCookie, origin },
        payload: { projectIds: [1, 2] },
      });
      expect(response.statusCode).toBe(200);
      const body = response.json<{ results: Array<{ id: number; status: string }> }>();
      expect(body.results.map((item) => [item.id, item.status])).toEqual([[1, "ok"], [2, "partial"]]);
      expect(response.body).not.toContain("hook-secret");
      expect(response.body).not.toContain("plain-access-token");

      expect(body.results.every((item) => (item as { audit?: { recorded: boolean } }).audit?.recorded === true)).toBe(true);
      const events = (await Promise.all([1, 2].map((projectId) => store.listAuditEvents({ projectId })))).flat();
      expect(events).toHaveLength(2);
      expect(events.map((event) => event.action)).toEqual(["repo_connect", "repo_connect"]);
      expect(events.every((event) => event.source === "console" && event.actor?.username === "alice")).toBe(true);
      expect(events.find((event) => event.projectId === 1)?.result).toBe("ok member=added hook=created");
      expect(events.find((event) => event.projectId === 2)?.result).toContain("hook_error=webhook create failed with [redacted] in body");
      expect(JSON.stringify(events)).not.toContain("hook-secret");
      expect(JSON.stringify(events)).not.toContain("plain-access-token");

      await store.createAuditEvent({
        action: "repo_connect", source: "console", result: "ok member=added hook=created", projectId: 9, detail: "other/private",
      });
      const anonymous = await app.inject({ url: "/api/projects/connected" });
      expect(anonymous.statusCode).toBe(401);
      const membershipReads: URL[] = [];
      vi.stubGlobal("fetch", (input: string | URL | Request) => {
        const url = new URL(String(input));
        if (url.pathname === "/api/v4/projects") {
          membershipReads.push(url);
          return Promise.resolve(Response.json([...gitlab.projects.values()]));
        }
        return fetcher(input);
      });
      const callsBeforeDirectory = gitlab.calls.length;
      const directory = await app.inject({ url: "/api/projects/connected", headers: { cookie: sessionCookie } });
      expect(directory.statusCode).toBe(200);
      expect(directory.json()).toEqual({ projects: [{ projectId: 1, path: "fe/alpha" }] });
      expect(gitlab.calls.slice(callsBeforeDirectory)).toEqual([]);
      expect(membershipReads.map((url) => url.searchParams.get("min_access_level"))).toEqual(["20"]);

    } finally {
      await app.close();
    }
  });

  it("rejects cross-origin and unauthenticated writes before touching GitLab", async () => {
    const gitlab = new FakeGitLab();
    gitlab.projects.set(1, project(1, "fe/alpha"));
    const { app, sessionCookie } = await signedInApp(() => gitlab);
    try {
      const anonymous = await app.inject({
        method: "POST",
        url: "/api/gitlab/projects/connect",
        headers: { origin: "https://ci.example" },
        payload: { projectIds: [1] },
      });
      expect(anonymous.statusCode).toBe(401);
      const crossOrigin = await app.inject({
        method: "POST",
        url: "/api/gitlab/projects/connect",
        headers: { cookie: sessionCookie, origin: "https://evil.example" },
        payload: { projectIds: [1] },
      });
      expect(crossOrigin.statusCode).toBe(403);
      expect(gitlab.writeCalls()).toEqual([]);
    } finally {
      await app.close();
    }
  });
});

describe("disconnectProjects", () => {
  function connected() {
    const gitlab = new FakeGitLab();
    gitlab.projects.set(1, project(1, "fe/alpha"));
    gitlab.members.set("1:77", { id: 77, access_level: 30 });
    gitlab.directMembers.set("1:77", { id: 77, access_level: 30 });
    gitlab.hooks.set(1, [
      { id: 5, url: "https://elsewhere.example/hook", push_events: true },
      { id: 6, url: HOOK_URL, merge_requests_events: true, issues_events: true, note_events: true, pipeline_events: true, enable_ssl_verification: true },
    ]);
    return gitlab;
  }

  it("deletes only this deployment's hook and the bot's direct membership", async () => {
    const gitlab = connected();
    const results = await disconnectProjects(gitlab, settings, [1]);
    expect(results).toEqual([{
      id: 1,
      pathWithNamespace: "fe/alpha",
      webUrl: "https://gitlab.example/fe/alpha",
      status: "ok",
      hook: { action: "removed" },
      member: { action: "removed" },
    }]);
    expect(gitlab.writeCalls()).toEqual(["deleteProjectHook:1:6", "removeProjectMember:1:77"]);
    expect(gitlab.hooks.get(1)!.map((hook) => hook.id)).toEqual([5]);
    expect(gitlab.directMembers.has("1:77")).toBe(false);
  });

  it("still disconnects when the bot PAT is dead: the bot is resolved by username through the caller", async () => {
    const gitlab = connected();
    const deadPat = {
      ...settings,
      botIdentity: async () => { throw new GitLabRequestError(401, "{\"message\":\"401 Unauthorized\"}"); },
      botTokenScopes: async () => { throw new GitLabRequestError(401, "{\"message\":\"401 Unauthorized\"}"); },
    };
    const [result] = await disconnectProjects(gitlab, deadPat, [1]);
    expect(result!.status).toBe("ok");
    expect(gitlab.writeCalls()).toEqual(["deleteProjectHook:1:6", "removeProjectMember:1:77"]);
  });

  it("reports not_found when there is nothing to remove and skips inherited access", async () => {
    const gitlab = new FakeGitLab();
    gitlab.projects.set(1, project(1, "fe/alpha"));
    gitlab.projects.set(2, project(2, "fe/beta"));
    // beta: bot access comes from the group, hook absent.
    gitlab.members.set("2:77", { id: 77, access_level: 30 });
    const results = await disconnectProjects(gitlab, settings, [1, 2]);
    expect(results.map((item) => [item.id, item.status, item.hook.action, item.member.action])).toEqual([
      [1, "ok", "not_found", "not_found"],
      [2, "ok", "not_found", "inherited_skipped"],
    ]);
    expect(gitlab.writeCalls()).toEqual([]);
    // Inherited membership is untouched.
    expect(gitlab.members.get("2:77")).toEqual({ id: 77, access_level: 30 });
  });

  it("performs no writes when the operator lacks Maintainer access or the project vanished", async () => {
    const gitlab = connected();
    gitlab.projects.set(2, project(2, "fe/dev-only", { permissions: { project_access: { access_level: 30 } } }));
    const results = await disconnectProjects(gitlab, settings, [2, 999]);
    expect(results).toEqual([
      { id: 2, status: "failed", hook: { action: "not_run" }, member: { action: "not_run" }, error: "当前账号在该项目缺少 Maintainer 及以上权限" },
      { id: 999, status: "failed", hook: { action: "not_run" }, member: { action: "not_run" }, error: "项目不存在或当前账号已失去访问权限" },
    ]);
    expect(gitlab.writeCalls()).toEqual([]);
  });

  it("reports per-step failures as partial / failed and redacts secrets", async () => {
    const gitlab = connected();
    gitlab.failures.set("deleteProjectHook:1", new GitLabRequestError(403, "{\"message\":\"403 Forbidden\"}"));
    const [partial] = await disconnectProjects(gitlab, settings, [1]);
    expect(partial).toMatchObject({ status: "partial", hook: { action: "failed", error: expect.stringContaining("403") }, member: { action: "removed" } });

    const both = connected();
    both.failures.set("deleteProjectHook:1", new Error("echo hook-secret"));
    both.failures.set("removeProjectMember:1", new Error("echo user-token"));
    const [failed] = await disconnectProjects(both, settings, [1], { redact: ["user-token"] });
    expect(failed).toMatchObject({ status: "failed", hook: { error: "echo [redacted]" }, member: { error: "echo [redacted]" } });
  });

  it("reports whether the audit row was persisted", async () => {
    const gitlab = connected();
    const [result] = await disconnectProjects(gitlab, settings, [1], { onResult: async () => { throw new Error("database unavailable"); } });
    expect(result!.audit).toEqual({ recorded: false, error: "database unavailable" });
  });
});

describe("POST /api/gitlab/projects/disconnect", () => {
  it("validates the body, acts as the operator, and writes repo_disconnect audits", async () => {
    const gitlab = new FakeGitLab();
    gitlab.projects.set(1, project(1, "fe/alpha"));
    gitlab.directMembers.set("1:77", { id: 77, access_level: 30 });
    gitlab.members.set("1:77", { id: 77, access_level: 30 });
    gitlab.hooks.set(1, [{ id: 6, url: HOOK_URL }]);
    const { app, store, sessionCookie } = await signedInApp(() => gitlab);
    const headers = { cookie: sessionCookie, origin: "https://ci.example" };
    try {
      const bad = await app.inject({ method: "POST", url: "/api/gitlab/projects/disconnect", headers, payload: { projectIds: [] } });
      expect(bad.statusCode).toBe(400);
      expect(bad.json()).toMatchObject({ code: "invalid_project_ids" });

      const anonymous = await app.inject({ method: "POST", url: "/api/gitlab/projects/disconnect", headers: { origin: "https://ci.example" }, payload: { projectIds: [1] } });
      expect(anonymous.statusCode).toBe(401);
      const crossOrigin = await app.inject({ method: "POST", url: "/api/gitlab/projects/disconnect", headers: { cookie: sessionCookie, origin: "https://evil.example" }, payload: { projectIds: [1] } });
      expect(crossOrigin.statusCode).toBe(403);
      expect(gitlab.writeCalls()).toEqual([]);

      const response = await app.inject({ method: "POST", url: "/api/gitlab/projects/disconnect", headers, payload: { projectIds: [1] } });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        results: [{ id: 1, pathWithNamespace: "fe/alpha", webUrl: "https://gitlab.example/fe/alpha", status: "ok", hook: { action: "removed" }, member: { action: "removed" }, audit: { recorded: true } }],
      });
      const events = await store.listAuditEvents({ projectId: 1 });
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ action: "repo_disconnect", source: "console", result: "ok member=removed hook=removed" });
      expect(events[0]!.actor?.username).toBe("alice");
    } finally {
      await app.close();
    }
  });
});

describe("connected project display paths", () => {
  it.each([true, false])("joins a slow viewer listing beyond two foreground budgets, settles=%s", async (settles) => {
    const { app, store, sessionCookie, fetcher } = await signedInApp(() => new FakeGitLab(), {
      agentAuthManagerUsers: ["alice"],
    });
    let finish!: (response: Response) => void;
    const listing = new Promise<Response>(resolve => { finish = resolve; });
    try {
      for (const projectId of [1, 2]) {
        await store.createAuditEvent({ action: "repo_connect", source: "console", result: "ok member=added hook=created", projectId });
      }
      let scans = 0;
      vi.stubGlobal("fetch", (input: string | URL | Request) => {
        if (new URL(String(input)).pathname !== "/api/v4/projects") return fetcher(input);
        scans++;
        return listing;
      });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const directory = (query = "") => app.inject({
        url: "/api/projects/connected" + query, headers: { cookie: sessionCookie },
      }).then(response => response.json());
      const projects = [{ projectId: 1 }, { projectId: 2 }];
      const first = directory();
      await vi.advanceTimersByTimeAsync(1_500);
      expect(await first).toEqual({ projects, pathsPending: true });
      const followup = directory("?followup=paths");
      // A second foreground load still returns promptly, even as the follow-up waits.
      const foreground = directory();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await foreground).toEqual({ projects, pathsPending: true });
      if (settles) {
        finish(Response.json([project(1, "team/app")]));
        expect(await followup).toEqual({ projects: [{ projectId: 1, path: "team/app" }, { projectId: 2 }] });
      } else {
        await vi.advanceTimersByTimeAsync(18_000);
        expect(await followup).toEqual({ projects });
      }
      expect(scans).toBe(1);
    } finally {
      vi.useRealTimers();
      finish(Response.json([]));
      await app.close();
    }
  });


  it.each([true, false])("fills legacy rows from one viewer listing, manager=%s", async (manager) => {
    const { app, store, sessionCookie, fetcher } = await signedInApp(() => new FakeGitLab(), {
      agentAuthManagerUsers: manager ? ["alice"] : [],
    });
    try {
      for (const projectId of [1, 2, 3, 4]) {
        await store.createAuditEvent({
          action: "repo_connect", source: "console", result: "ok member=added hook=created", projectId,
          ...(projectId === 2 ? { detail: "saved/path" } : {}),
        });
      }
      const reads: URL[] = [];
      vi.stubGlobal("fetch", (input: string | URL | Request) => {
        const url = new URL(String(input));
        if (url.pathname !== "/api/v4/projects") return fetcher(input);
        reads.push(url);
        return Promise.resolve(Response.json([
          project(1, "team/subgroup/repo"), project(2, "other/path"), project(3, "../invalid"), project(5, "not/connected"),
        ]));
      });
      const headers = { cookie: sessionCookie };
      const directory = () => app.inject({ url: "/api/projects/connected", headers });
      for (const result of await Promise.all([directory(), directory()])) {
        expect(result.statusCode).toBe(200);
        expect(result.json().projects).toEqual([
          { projectId: 1, path: "team/subgroup/repo" }, { projectId: 2, path: "saved/path" },
          { projectId: 3 }, ...(manager ? [{ projectId: 4 }] : []),
        ]);
      }
      if (manager) {
        const detail = await app.inject({ url: "/api/projects/1/profile", headers });
        expect(detail.json()).toMatchObject({ projectPath: "team/subgroup/repo" });
        const unlisted = await app.inject({ url: "/api/projects/4/profile", headers });
        expect(unlisted.statusCode).toBe(200);
        expect(unlisted.json()).not.toHaveProperty("projectPath");
      }
      expect(reads).toHaveLength(1);
      expect(reads[0]?.searchParams.get("min_access_level")).toBe("20");
      expect(reads[0]?.searchParams.get("membership")).toBe("true");
      expect(await store.listConnectedProjects()).toContainEqual({ projectId: 1 });
    } finally {
      await app.close();
    }
  });

  it.each([
    [true, ""], [false, ""], [true, "?followup=paths"], [false, "?followup=paths"],
  ] as const)("never borrows another viewer's names or widens access, manager=%s, query=%s", async (manager, query) => {
    const { app, store, sessionCookie, fetcher } = await signedInApp(() => new FakeGitLab(), {
      agentAuthManagerUsers: manager ? ["alice"] : [],
    });
    try {
      await store.createAuditEvent({ action: "repo_connect", source: "console", result: "ok member=added hook=created", projectId: 1 });
      // The request first authenticates the session. Only the later identity
      // check accompanying the membership listing should see a different user.
      let identityChecks = 0;
      vi.stubGlobal("fetch", async (input: string | URL | Request) => {
        const url = new URL(String(input));
        if (url.pathname === "/api/v4/user" && ++identityChecks > 1) return Response.json({ id: 999 });
        if (url.pathname === "/api/v4/projects") return Response.json([project(1, "hidden/path")]);
        return fetcher(input);
      });
      const response = await app.inject({ url: "/api/projects/connected" + query, headers: { cookie: sessionCookie } });
      expect(identityChecks).toBe(2);
      expect(response.statusCode).toBe(manager ? 200 : 503);
      expect(response.body).not.toContain("hidden/path");
      if (manager) expect(response.json()).toEqual({ projects: [{ projectId: 1 }] });
    } finally {
      await app.close();
    }
  });
});
