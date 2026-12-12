import { afterEach, describe, expect, it, vi } from "vitest";


import { GitLabRequestError, type GitLabProjectHook } from "../packages/gitlab/src/index.ts";
import {
  ProjectConnectError,
  inspectProjectStatus,
  listProjectConnectCandidates,
  parseProjectPattern,
  parseStatusProjectIds,
  wildcardMatcher,
  type ProjectConnectSettings,
} from "../apps/server/src/http/gitlab-project-connect.ts";
import { createEnforceServerApp } from "./helpers/enforce-app.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import type { DockerAgentRunner } from "../packages/runner/src/index.ts";
import { FakeGitLab, config, project, queue, signedInApp } from "./helpers/gitlab-project-connect.ts";

const settings: ProjectConnectSettings = {
  gitlabUrl: "https://gitlab.example",
  publicBaseUrl: "https://ci.example/",
  botUsername: "dev-agent-bot",
  webhookSecret: "hook-secret",
};

const HOOK_URL = "https://ci.example/gitlab/webhook";

afterEach(() => {
  vi.unstubAllGlobals();
});

function completeHook(id = 1, extra: Partial<GitLabProjectHook> = {}): GitLabProjectHook {
  return {
    id,
    url: HOOK_URL,
    merge_requests_events: true,
    issues_events: true,
    note_events: true,
    pipeline_events: true,
    enable_ssl_verification: true,
    ...extra,
  };
}

describe("project pattern parsing", () => {
  const parse = (raw: string) => parseProjectPattern(raw, "https://gitlab.example");

  it("resolves exact ids, full paths and same-instance URLs", () => {
    expect(parse("123")).toEqual({ kind: "id", id: 123, raw: "123" });
    expect(parse("group/sub/project")).toEqual({ kind: "path", path: "group/sub/project", raw: "group/sub/project" });
    expect(parse("https://gitlab.example/group/project")).toMatchObject({ kind: "path", path: "group/project" });
    expect(parse("https://gitlab.example/group/project.git")).toMatchObject({ kind: "path", path: "group/project" });
    expect(parse("https://gitlab.example/group/project/-/merge_requests/3")).toMatchObject({ kind: "path", path: "group/project" });
  });

  it("treats * as the only metacharacter, case-insensitively and across slashes", () => {
    const all = parse("*");
    expect(all.kind).toBe("wildcard");
    if (all.kind !== "wildcard") throw new Error("unreachable");
    expect(all.matches("a/b/c")).toBe(true);

    const group = parse("Group/*");
    if (group.kind !== "wildcard") throw new Error("unreachable");
    expect(group.matches("group/project")).toBe(true);
    expect(group.matches("group/sub/project")).toBe(true);
    expect(group.matches("other/group/project")).toBe(false);

    const literal = parse("g/a.b+c?[x]*");
    if (literal.kind !== "wildcard") throw new Error("unreachable");
    expect(literal.matches("g/a.b+c?[x]-suffix")).toBe(true);
    expect(literal.matches("g/aXb+c?[x]")).toBe(false);
    expect(literal.matches("g/a.bbc?[x]")).toBe(false);
  });

  it("matches in linear time: a pathological alternating pattern cannot stall the event loop", () => {
    const pattern = parse(`g/${"*a".repeat(60)}*b`);
    if (pattern.kind !== "wildcard") throw new Error("unreachable");
    const path = `g/${"a".repeat(2_000)}`;
    const started = performance.now();
    expect(pattern.matches(path)).toBe(false);
    expect(pattern.matches(`${path}b`)).toBe(true);
    expect(performance.now() - started).toBeLessThan(50);
    // Greedy placement handles overlapping literals and empty segments.
    expect(wildcardMatcher("a*ab*")("aab")).toBe(true);
    expect(wildcardMatcher("a*ab*")("ab")).toBe(false);
    expect(wildcardMatcher("**x**")("x")).toBe(true);
    expect(wildcardMatcher("x*x")("x")).toBe(false);
    expect(() => parse("a".repeat(513))).toThrow(/最长 512/);
  });

  it("only accepts URLs under the mount path of a relative-URL GitLab", () => {
    const sub = (raw: string) => parseProjectPattern(raw, "https://gitlab.example/gitlab/");
    expect(sub("https://gitlab.example/gitlab/team/project")).toMatchObject({ kind: "path", path: "team/project" });
    expect(() => sub("https://gitlab.example/gitlabfoo/team/project")).toThrow(/当前 GitLab 实例路径/);
    expect(() => sub("https://gitlab.example/team/project")).toThrow(/当前 GitLab 实例路径/);
  });

  it("rejects other instances, empty input, bare names and wildcard URLs", () => {
    expect(() => parse("")).toThrow(ProjectConnectError);
    expect(() => parse("https://other.example/group/project")).toThrow(/仅支持当前 GitLab 实例/);
    expect(() => parse("project-only")).toThrow(/group\/project/);
    expect(() => parse("https://gitlab.example/group/*")).toThrow(/不能包含通配符/);
    expect(() => parse("0")).toThrow(/项目 ID 无效/);
  });
});


describe("bot identity probing over HTTP", () => {
  it("re-probes the bot token on every request so a later revocation is noticed", async () => {
    const gitlab = new FakeGitLab();
    gitlab.projects.set(1, project(1, "fe/alpha"));
    let probes = 0;
    let revoked = false;
    const getCurrentUser = vi.fn(async () => {
      probes += 1;
      if (revoked) throw new Error("GitLab request failed 401: {\"message\":\"401 Unauthorized\"}");
      return { id: 77, username: "dev-agent-bot" };
    });
    const { app, sessionCookie } = await signedInApp(() => gitlab, {}, { getCurrentUser });
    try {
      const status = { method: "POST" as const, url: "/api/gitlab/projects/connect-status", headers: { cookie: sessionCookie, origin: "https://ci.example" }, payload: { projectIds: [1] } };
      const first = await app.inject(status);
      expect(first.statusCode).toBe(200);
      revoked = true;
      const second = await app.inject(status);
      expect(second.statusCode).toBe(503);
      expect(second.json()).toMatchObject({ code: "bot_identity_unavailable" });
      expect(probes).toBe(2);
    } finally {
      await app.close();
    }
  });
});

describe("GET /api/gitlab/connect-config", () => {
  it("exposes webhook target, SSL mode, bot and required events without any secret", async () => {
    const { app, sessionCookie } = await signedInApp(vi.fn());
    try {
      const response = await app.inject({ method: "GET", url: "/api/gitlab/connect-config", headers: { cookie: sessionCookie } });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        gitlabUrl: "https://gitlab.example",
        publicBaseUrl: "https://ci.example",
        webhookUrl: "https://ci.example/gitlab/webhook",
        sslVerification: true,
        botUsername: "dev-agent-bot",
        reviewTrigger: "reviewer",
        requiredEvents: ["merge_requests_events", "issues_events", "note_events", "pipeline_events"],
        oauthEnabled: true,
      });
      expect(response.body).not.toContain("hook-secret");
      expect(response.body).not.toContain("bot-token");
    } finally {
      await app.close();
    }
  });

  it("reports an http deployment as not SSL-verified and OAuth off when unconfigured", async () => {
    const app = await createEnforceServerApp({
      config: config({ publicBaseUrl: "http://127.0.0.1:8080", gitlabOAuthClientId: undefined, gitlabOAuthClientSecret: undefined, gitlabUserTokenEncryptionKey: undefined }),
      store: new InMemoryStore(),
      queue: queue(),
      runner: {} as DockerAgentRunner,
    });
    try {
      const response = await app.inject({ method: "GET", url: "/api/gitlab/connect-config" });
      expect(response.json()).toMatchObject({ webhookUrl: "http://127.0.0.1:8080/gitlab/webhook", sslVerification: false, oauthEnabled: false });
    } finally {
      await app.close();
    }
  });
});

function seeded() {
  const gitlab = new FakeGitLab();
  gitlab.projects.set(1, project(1, "fe/alpha"));
  gitlab.projects.set(2, project(2, "fe/beta"));
  gitlab.projects.set(3, project(3, "ops/gamma"));
  gitlab.projects.set(4, project(4, "fe/archived", { archived: true }));
  gitlab.projects.set(5, project(5, "fe/dev-only", { permissions: { project_access: { access_level: 30 } } }));
  // alpha: fully configured. beta: member ok, hook missing issues_events — partial.
  gitlab.members.set("1:77", { id: 77, access_level: 30 });
  gitlab.hooks.set(1, [completeHook(1)]);
  gitlab.members.set("2:77", { id: 77, access_level: 40 });
  gitlab.hooks.set(2, [{ id: 2, url: "https://elsewhere.example/hook", push_events: true }, completeHook(3, { issues_events: false })]);
  // gamma: nothing at all.
  return gitlab;
}

describe("listProjectConnectCandidates", () => {
  it("matches only: lists Maintainer+, non-archived projects sorted, without probing anything", async () => {
    const gitlab = seeded();
    const candidates = await listProjectConnectCandidates(gitlab, settings, "*");
    expect(candidates).toEqual({
      pattern: "*",
      botUsername: "dev-agent-bot",
      webhookUrl: HOOK_URL,
      sslVerification: true,
      requiredEvents: ["merge_requests_events", "issues_events", "note_events", "pipeline_events"],
      truncated: false,
      projects: [
        { id: 1, pathWithNamespace: "fe/alpha", webUrl: "https://gitlab.example/fe/alpha" },
        { id: 2, pathWithNamespace: "fe/beta", webUrl: "https://gitlab.example/fe/beta" },
        { id: 3, pathWithNamespace: "ops/gamma", webUrl: "https://gitlab.example/ops/gamma" },
      ],
    });
    // Bounded walk, no bot lookup, no per-project reads.
    expect(gitlab.calls).toEqual(["listMemberProjects:40:false:20"]);
  });

  it("matches wildcards server-side and no longer caps the match count", async () => {
    const gitlab = seeded();
    expect((await listProjectConnectCandidates(gitlab, settings, "FE/*")).projects.map((item) => item.pathWithNamespace)).toEqual(["fe/alpha", "fe/beta"]);
    expect((await listProjectConnectCandidates(gitlab, settings, "nothing/*")).projects).toEqual([]);
    const big = new FakeGitLab();
    for (let index = 1; index <= 250; index += 1) big.projects.set(index, project(index, `big/p${index}`));
    const all = await listProjectConnectCandidates(big, settings, "big/*");
    expect(all.projects).toHaveLength(250);
    expect(all.truncated).toBe(false);
  });

  it("reports a listing cut short at the page cap as truncated", async () => {
    const gitlab = seeded();
    gitlab.truncateListing = true;
    const candidates = await listProjectConnectCandidates(gitlab, settings, "*");
    expect(candidates.truncated).toBe(true);
    expect(candidates.projects).toHaveLength(3);
  });

  it("resolves exact id, path and URL, and enforces the single-project gate", async () => {
    const gitlab = seeded();
    for (const input of ["3", "ops/gamma", "https://gitlab.example/ops/gamma"]) {
      const candidates = await listProjectConnectCandidates(gitlab, settings, input);
      expect(candidates.projects.map((item) => item.id)).toEqual([3]);
      expect(candidates.truncated).toBe(false);
    }
    await expect(listProjectConnectCandidates(gitlab, settings, "5")).rejects.toMatchObject({ statusCode: 403, code: "insufficient_permission" });
    await expect(listProjectConnectCandidates(gitlab, settings, "4")).rejects.toMatchObject({ statusCode: 400, code: "project_archived" });
    await expect(listProjectConnectCandidates(gitlab, settings, "999")).rejects.toMatchObject({ statusCode: 404, code: "project_not_found" });
    expect(gitlab.writeCalls()).toEqual([]);
  });
});

describe("parseStatusProjectIds", () => {
  it("accepts up to 20 deduplicated positive ids and rejects more with too_many_ids", () => {
    expect(parseStatusProjectIds({ projectIds: [3, 1, 2] })).toEqual([3, 1, 2]);
    expect(parseStatusProjectIds({ projectIds: Array.from({ length: 20 }, (_, index) => index + 1) })).toHaveLength(20);
    expect(() => parseStatusProjectIds({ projectIds: [] })).toThrow(/非空/);
    expect(() => parseStatusProjectIds({ projectIds: [1, 1] })).toThrow(/重复/);
    expect(() => parseStatusProjectIds({ projectIds: ["1"] })).toThrow(/正整数/);
    let error: unknown;
    try {
      parseStatusProjectIds({ projectIds: Array.from({ length: 21 }, (_, index) => index + 1) });
    } catch (caught) {
      error = caught;
    }
    expect(error).toMatchObject({ statusCode: 400, code: "too_many_ids", extra: { limit: 20 } });
  });
});

describe("inspectProjectStatus", () => {
  it("classifies configured / partial / unconfigured for vetted ids and issues only reads", async () => {
    const gitlab = seeded();
    const items = await inspectProjectStatus(gitlab, settings, [3, 1, 2]);
    expect(items).toEqual([
      { id: 3, pathWithNamespace: "ops/gamma", webUrl: "https://gitlab.example/ops/gamma", status: "unconfigured", missing: ["bot_access", "webhook"], botAccessLevel: 0 },
      { id: 1, pathWithNamespace: "fe/alpha", webUrl: "https://gitlab.example/fe/alpha", status: "configured", missing: [], botAccessLevel: 30 },
      { id: 2, pathWithNamespace: "fe/beta", webUrl: "https://gitlab.example/fe/beta", status: "partial", missing: ["issue_event"], botAccessLevel: 40 },
    ]);
    expect(gitlab.writeCalls()).toEqual([]);
  });

  it("marks a gate failure as unknown with its code and keeps probing the rest", async () => {
    const gitlab = seeded();
    const items = await inspectProjectStatus(gitlab, settings, [5, 4, 999, 1]);
    expect(items.map((item) => [item.id, item.status, item.code])).toEqual([
      [5, "unknown", "insufficient_permission"],
      [4, "unknown", "project_archived"],
      [999, "unknown", "project_not_found"],
      [1, "configured", undefined],
    ]);
    expect(items[0]!.error).toMatch(/Maintainer/);
    // Nothing was probed for the rejected ids.
    expect(gitlab.calls.filter((call) => /^listProjectHooks:(5|4|999)$/.test(call))).toEqual([]);
  });

  it("turns a probe failure into unknown for that row only", async () => {
    const gitlab = seeded();
    const original = gitlab.listProjectHooks.bind(gitlab);
    gitlab.listProjectHooks = async (projectId) => {
      if (Number(projectId) === 2) throw new GitLabRequestError(429, "Too Many Requests");
      return original(projectId);
    };
    const items = await inspectProjectStatus(gitlab, settings, [1, 2, 3]);
    expect(items.map((item) => [item.id, item.status])).toEqual([[1, "configured"], [2, "unknown"], [3, "unconfigured"]]);
    expect(items[1]).toMatchObject({ pathWithNamespace: "fe/beta", error: "GitLab 请求被限流，请稍后重试", missing: [] });
    expect(items[1]!.code).toBeUndefined();
  });

  it("always requires pipeline events so CI failures stay observable", async () => {
    const gitlab = seeded();
    gitlab.hooks.set(1, [completeHook(1, { pipeline_events: false })]);
    const [item] = await inspectProjectStatus(gitlab, settings, [1]);
    expect(item).toMatchObject({ status: "partial", missing: ["pipeline_event"] });
  });

  it("does not call a hook configured when GitLab has auto-disabled it", async () => {
    const gitlab = seeded();
    gitlab.hooks.set(1, [completeHook(1, { alert_status: "disabled" })]);
    expect((await inspectProjectStatus(gitlab, settings, [1]))[0]).toMatchObject({ status: "partial", missing: ["hook_disabled"] });
    gitlab.hooks.set(1, [completeHook(1, { alert_status: "executable", disabled_until: new Date(Date.now() + 60_000).toISOString() })]);
    expect((await inspectProjectStatus(gitlab, settings, [1]))[0]!.missing).toEqual(["hook_disabled"]);
    gitlab.hooks.set(1, [completeHook(1, { alert_status: "executable", disabled_until: new Date(Date.now() - 60_000).toISOString() })]);
    expect((await inspectProjectStatus(gitlab, settings, [1]))[0]).toMatchObject({ status: "configured", missing: [] });
  });

  it("flags a disabled SSL verification only when PUBLIC_BASE_URL is https", async () => {
    const gitlab = seeded();
    gitlab.hooks.set(1, [completeHook(1, { enable_ssl_verification: false })]);
    expect((await inspectProjectStatus(gitlab, settings, [1]))[0]).toMatchObject({ status: "partial", missing: ["ssl_verification"] });
    const httpGitlab = seeded();
    httpGitlab.hooks.set(1, [completeHook(1, { url: "http://ci.example/gitlab/webhook", enable_ssl_verification: false })]);
    expect((await inspectProjectStatus(httpGitlab, { ...settings, publicBaseUrl: "http://ci.example" }, [1]))[0]).toMatchObject({ status: "configured", missing: [] });
  });

  it("checks project status with bounded concurrency", async () => {
    const gitlab = new FakeGitLab();
    for (let index = 1; index <= 20; index += 1) gitlab.projects.set(index, project(index, `c/p${index}`));
    let inFlight = 0;
    let peak = 0;
    const original = gitlab.listProjectHooks.bind(gitlab);
    gitlab.listProjectHooks = async (projectId) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 2));
      inFlight -= 1;
      return original(projectId);
    };
    await inspectProjectStatus(gitlab, settings, Array.from({ length: 20 }, (_, index) => index + 1));
    expect(peak).toBeLessThanOrEqual(5);
    expect(peak).toBeGreaterThan(1);
  });

  it("fails the whole request when the bot account does not exist", async () => {
    const gitlab = seeded();
    await expect(inspectProjectStatus(gitlab, { ...settings, botUsername: "ghost" }, [1]))
      .rejects.toMatchObject({ statusCode: 502, code: "bot_user_not_found" });
  });
});

describe("GET /api/gitlab/projects/connect-candidates", () => {
  it("returns 503 when OAuth is not configured and never touches GitLab", async () => {
    const factory = vi.fn();
    const app = await createEnforceServerApp({
      config: config({ gitlabOAuthClientId: undefined, gitlabOAuthClientSecret: undefined, gitlabUserTokenEncryptionKey: undefined }),
      store: new InMemoryStore(),
      queue: queue(),
      runner: {} as DockerAgentRunner,
      gitlabUserClientFactory: factory as never,
    });
    try {
      const response = await app.inject({ method: "GET", url: "/api/gitlab/projects/connect-candidates?pattern=*" });
      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({ code: "oauth_required" });
      expect(factory).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it("acts with the signed-in user's token, matches only, and rejects bad patterns", async () => {
    const gitlab = new FakeGitLab();
    gitlab.projects.set(1, project(1, "fe/alpha"));
    const factory = vi.fn(() => gitlab);
    const { app, sessionCookie } = await signedInApp(factory);
    try {
      const response = await app.inject({ method: "GET", url: "/api/gitlab/projects/connect-candidates?pattern=fe%2F*", headers: { cookie: sessionCookie } });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        pattern: "fe/*",
        botUsername: "dev-agent-bot",
        webhookUrl: HOOK_URL,
        sslVerification: true,
        requiredEvents: ["merge_requests_events", "issues_events", "note_events", "pipeline_events"],
        truncated: false,
        projects: [{ id: 1, pathWithNamespace: "fe/alpha", webUrl: "https://gitlab.example/fe/alpha" }],
      });
      expect(factory).toHaveBeenCalledWith("plain-access-token");
      expect(gitlab.calls).toEqual(["listMemberProjects:40:false:20"]);
      expect(response.body).not.toContain("plain-access-token");
      expect(response.body).not.toContain("hook-secret");

      const invalid = await app.inject({ method: "GET", url: "/api/gitlab/projects/connect-candidates?pattern=https%3A%2F%2Fother.example%2Fg%2Fp", headers: { cookie: sessionCookie } });
      expect(invalid.statusCode).toBe(400);
      expect(invalid.json()).toMatchObject({ code: "invalid_pattern" });
    } finally {
      await app.close();
    }
  });

  it("searches only the requested GitLab page with the signed-in token and ranks exact names", async () => {
    const gitlab = new FakeGitLab();
    gitlab.projects.set(12, project(12, "fe/alpha"));
    const list = vi.spyOn(gitlab, "listMemberProjects").mockResolvedValueOnce({
      items: [project(10, "fe/alpha-test"), project(12, "fe/alpha"), project(13, "fe/alpha-old", { archived: true })],
      truncated: true,
    }).mockResolvedValueOnce({ items: [project(18, "fe/alpha-two")], truncated: false });
    const factory = vi.fn(() => gitlab);
    const { app, sessionCookie } = await signedInApp(factory);
    const headers = { cookie: sessionCookie };
    try {
      const first = await app.inject({ url: "/api/gitlab/projects/connect-candidates?pattern=ALPHA&page=1", headers });
      expect(first.statusCode).toBe(200);
      expect(first.json()).toMatchObject({ nextPage: 2, projects: [{ id: 12, matchRank: 1 }, { id: 10, matchRank: 2 }] });
      expect(list).toHaveBeenNthCalledWith(1, { minAccessLevel: 40, archived: false, page: 1, perPage: 20, search: "ALPHA" });
      expect(factory).toHaveBeenCalledWith("plain-access-token");

      const second = await app.inject({ url: "/api/gitlab/projects/connect-candidates?pattern=ALPHA&page=2", headers });
      expect(second.json()).toMatchObject({ projects: [{ id: 18 }] });
      expect(second.json()).not.toHaveProperty("nextPage");
      expect(list).toHaveBeenNthCalledWith(2, { minAccessLevel: 40, archived: false, page: 2, perPage: 20, search: "ALPHA" });

      const exact = await app.inject({ url: "/api/gitlab/projects/connect-candidates?pattern=12&page=1", headers });
      expect(exact.json()).toMatchObject({ projects: [{ id: 12 }] });
      expect(gitlab.calls).toContain("getProject:12");
      expect(list).toHaveBeenCalledTimes(2);

      list.mockRejectedValueOnce(new GitLabRequestError(429, "upstream error", "2"));
      const limited = await app.inject({ url: "/api/gitlab/projects/connect-candidates?pattern=ALPHA&page=3", headers });
      expect(limited.statusCode).toBe(429);
      expect(limited.json()).toMatchObject({ code: "gitlab_rate_limited", retryAfterSeconds: 2 });
      expect(limited.body).not.toContain("upstream error");
    } finally {
      await app.close();
    }
  });

  it("searches ancestor namespace keywords and keeps exact path lookup before slash search", async () => {
    const gitlab = new FakeGitLab();
    const candidate = project(22, "ndx/frontend-engineering/console");
    gitlab.projects.set(22, candidate);
    const list = vi.spyOn(gitlab, "listMemberProjects").mockResolvedValue({ items: [candidate], truncated: false });
    const { app, sessionCookie } = await signedInApp(() => gitlab);
    const search = (pattern: string) => app.inject({
      url: `/api/gitlab/projects/connect-candidates?pattern=${encodeURIComponent(pattern)}&page=1`,
      headers: { cookie: sessionCookie },
    });
    try {
      expect((await search("ndx/frontend-engineering/console")).json()).toMatchObject({ projects: [{ id: 22 }] });
      expect(list).not.toHaveBeenCalled();
      expect((await search("frontend-eng")).json()).toMatchObject({ projects: [{ id: 22 }] });
      expect((await search("ndx/frontend-engineering/*")).json()).toMatchObject({ projects: [{ id: 22 }] });
      expect((await search("frontend-eng/con")).json()).toMatchObject({ projects: [{ id: 22 }] });
      expect(list.mock.calls.map(([options]) => options?.search)).toEqual(["frontend-eng", "frontend-engineering", "frontend-eng con"]);
      expect(gitlab.calls).toContain("getProject:frontend-eng/con");
    } finally {
      await app.close();
    }
  });

  it("requires a session and no longer serves the old preview route", async () => {
    const { app, sessionCookie } = await signedInApp(vi.fn());
    try {
      expect((await app.inject({ method: "GET", url: "/api/gitlab/projects/connect-candidates" })).statusCode).toBe(401);
      expect((await app.inject({ method: "GET", url: "/api/gitlab/projects/connect-preview?pattern=*", headers: { cookie: sessionCookie } })).statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });
});

describe("POST /api/gitlab/projects/connect-status", () => {
  it("probes at most 20 ids per call and returns unknown rows instead of failing the batch", async () => {
    const gitlab = seeded();
    const { app, sessionCookie } = await signedInApp(() => gitlab);
    const headers = { cookie: sessionCookie, origin: "https://ci.example" };
    try {
      const tooMany = await app.inject({ method: "POST", url: "/api/gitlab/projects/connect-status", headers, payload: { projectIds: Array.from({ length: 21 }, (_, index) => index + 1) } });
      expect(tooMany.statusCode).toBe(400);
      expect(tooMany.json()).toMatchObject({ code: "too_many_ids", limit: 20 });

      const response = await app.inject({ method: "POST", url: "/api/gitlab/projects/connect-status", headers, payload: { projectIds: [1, 5, 3] } });
      expect(response.statusCode).toBe(200);
      const body = response.json<{ projects: Array<{ id: number; status: string; code?: string }> }>();
      expect(body.projects.map((item) => [item.id, item.status, item.code])).toEqual([
        [1, "configured", undefined],
        [5, "unknown", "insufficient_permission"],
        [3, "unconfigured", undefined],
      ]);
      expect(gitlab.writeCalls()).toEqual([]);
      expect(response.body).not.toContain("hook-secret");
      expect(response.body).not.toContain("plain-access-token");

      const anonymous = await app.inject({ method: "POST", url: "/api/gitlab/projects/connect-status", headers: { origin: "https://ci.example" }, payload: { projectIds: [1] } });
      expect(anonymous.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });
});
