import Fastify, { type FastifyInstance } from "fastify";
import { describe, expect, it, vi } from "vitest";

import type { Task } from "../packages/shared/src/index.ts";
import { DEFAULT_REVIEW_VIEW_CONFIG, type ReviewViewConfig } from "../apps/server/src/config.ts";
import { setOauthUser, type AuthenticatedGitLabUser } from "../apps/server/src/http/gitlab-user-auth.ts";
import {
  registerReviewViewSettingsRoutes,
  SYSTEM_MANAGER_AUDIT_DETAIL,
  type ReviewViewSettingsRoutesDeps,
} from "../apps/server/src/modules/review-view/http/settings.ts";
import { REVIEW_VIEW_USAGE_WINDOW_DAYS, summarizeReviewViewOpens, summarizeReviewViewUsage } from "../apps/server/src/modules/review-view/usage.ts";
import { InMemoryStore, type TokenUsageEvent } from "../apps/server/src/store.ts";

/**
 * review-view-design §14.8: the three layers' settings, their access gates,
 * locks and the decision they report; §14.5: the project's 30-day usage.
 */

const DEVELOPER = 30;
const REPORTER = 20;
const NOW = new Date("2026-11-09T12:00:00.000Z");

interface Options {
  oauth?: boolean;
  /** null: signed out. */
  user?: Partial<AuthenticatedGitLabUser> | null;
  access?: number | "unavailable";
  projectPath?: string;
  groupAccess?: number | "unavailable";
  managers?: string[];
  reviewView?: Partial<ReviewViewConfig>;
  store?: ReviewViewSettingsRoutesDeps["store"];
}

async function app(options: Options = {}) {
  const store = options.store ?? new InMemoryStore();
  const oauth = options.oauth ?? true;
  const projectAccessLevel = vi.fn(async () => options.access ?? DEVELOPER);
  const projectAccessWithPath = vi.fn(async (_user: unknown, _projectId: string) => ({
    level: options.access ?? DEVELOPER,
    path: options.projectPath ?? "org/team/app",
  }));
  const groupAccessLevel = vi.fn(async () => options.groupAccess ?? options.access ?? DEVELOPER);
  const fastify: FastifyInstance = Fastify();
  fastify.addHook("preHandler", async (request) => {
    if (oauth && options.user !== null) {
      setOauthUser(request, {
        id: 42,
        username: "alice",
        name: "Alice",
        accessToken: "token",
        scopes: ["api"],
        ...(options.user ?? {}),
      } as AuthenticatedGitLabUser);
    }
  });
  registerReviewViewSettingsRoutes(fastify, {
    store,
    config: {
      gitlabUrl: "https://gitlab.example",
      agentAuthManagerUsers: options.managers ?? ["root"],
      reviewView: { ...DEFAULT_REVIEW_VIEW_CONFIG, ...options.reviewView },
    },
    userAuth: { enabled: oauth, projectAccessLevel, projectAccessWithPath, groupAccessLevel } as never,
    now: () => NOW,
  });
  await fastify.ready();
  return { fastify, store, projectAccessLevel, projectAccessWithPath, groupAccessLevel };
}

/** A system manager: on the list, with a write-scoped token. */
const SYSTEM_MANAGER = { managers: ["alice"], user: { scopes: ["api", "write_repository"] } };

const put = (fastify: FastifyInstance, url: string, mode: unknown) =>
  fastify.inject({ method: "PUT", url, payload: { mode } });

it.each(["/api/groups/org", "/api/projects/7"])("shows the scoped review settings at %s without offering writes to read-only OAuth", async prefix => {
  const store = new InMemoryStore();
  await store.updateSystemSettings({ reviewVisualVerification: true });
  const { fastify } = await app({ store, managers: ["alice"], user: { scopes: ["read_api"] } });
  for (const path of ["review-view", "review-view/ignore-rules", "review-auto-resolve", "review-visual-verification"]) {
    const response = await fastify.inject({ method: "GET", url: prefix + "/" + path });
    expect(response.statusCode).toBe(200);
    expect(response.json().readOnly).toBe(true);
    expect(response.json()).not.toHaveProperty("actingAsSystemManager");
    if (path === "review-visual-verification") {
      expect(response.json().effective).toMatchObject({ enabled: true, source: { layer: "system" } });
    }
  }
  expect(await store.listAuditEvents({})).toEqual([]);
});

describe("project review view setting", () => {
  it("defaults to inherit from the system's default_off, turns on, and records who did it", async () => {
    const store = new InMemoryStore();
    const { fastify } = await app({ store, user: { scopes: ["api", "write_repository"] } });

    const initial = await fastify.inject({ method: "GET", url: "/api/projects/7/review-view?path=org/app" });
    expect(initial.statusCode).toBe(200);
    expect(initial.json()).toEqual({
      scope: "project",
      projectId: 7,
      mode: "inherit",
      deploymentEnabled: true,
      systemMode: "default_off",
      operatorDisabled: false,
      effective: { enabled: false, source: { layer: "system", mode: "default_off" } },
      inherited: { enabled: false, source: { layer: "system", mode: "default_off" } },
      timing: "inherit",
      systemTiming: "on_open",
      effectiveTiming: { timing: "on_open", source: { layer: "system" } },
      inheritedTiming: { timing: "on_open", source: { layer: "system" } },
      lock: null,
      updatedAt: null,
      updatedByUserId: null,
    });

    const saved = await put(fastify, "/api/projects/7/review-view?path=org/app", "on");
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({
      mode: "on",
      effective: { enabled: true, source: { layer: "project", projectId: 7 } },
      updatedByUserId: 42,
    });
    expect(await store.getProjectSettings(7)).toMatchObject({ reviewViewMode: "on", updatedByUserId: 42 });

    const [audit] = await store.listAuditEvents({ projectId: 7 });
    expect(audit).toMatchObject({ action: "project_setting_update", source: "console", result: "reviewViewMode=on" });
    expect(audit?.actor?.username).toBe("alice");
  });

  it("inherits from the nearest group of its path, and says which", async () => {
    const store = new InMemoryStore();
    await store.updateGroupSettings("org", { reviewViewMode: "on" });
    const { fastify } = await app({ store });
    const read = async () => (await fastify.inject({ method: "GET", url: "/api/projects/7/review-view?path=unrelated/app" })).json();

    expect(await read()).toMatchObject({
      mode: "inherit",
      effective: { enabled: true, source: { layer: "group", groupPath: "org" } },
    });
    await store.updateGroupSettings("org/team", { reviewViewMode: "off" });
    expect(await read()).toMatchObject({ effective: { enabled: false, source: { layer: "group", groupPath: "org/team" } } });
    await store.updateProjectSettings(7, { reviewViewMode: "on" });
    expect(await read()).toMatchObject({
      effective: { enabled: true, source: { layer: "project", projectId: 7 } },
      inherited: { enabled: false, source: { layer: "group", groupPath: "org/team" } },
    });

    // OAuth verifies the current group even for a link containing only the ID.
    expect((await fastify.inject({ method: "GET", url: "/api/projects/7/review-view" })).json().inherited)
      .toMatchObject({ source: { layer: "group", groupPath: "org/team" } });
    const bypass = await app({ store, ...SYSTEM_MANAGER });
    expect((await bypass.fastify.inject({ method: "GET", url: "/api/projects/8/review-view" })).json()).toMatchObject({
      groupPathMissing: true,
      inherited: { source: { layer: "system" } },
    });
  });

  it.each([
    ["signed out", { user: null }, 401],
    ["a Reporter", { access: REPORTER }, 403],
    ["GitLab cannot answer", { access: "unavailable" as const }, 503],
  ])("refuses %s, on read and on write", async (_label, options, status) => {
    const store = new InMemoryStore();
    const { fastify } = await app({ ...options, store });
    expect((await fastify.inject({ method: "GET", url: "/api/projects/7/review-view" })).statusCode).toBe(status);
    expect((await fastify.inject({ method: "GET", url: "/api/projects/7/review-view/usage" })).statusCode).toBe(status);
    expect((await put(fastify, "/api/projects/7/review-view", "on")).statusCode).toBe(status);
    expect(await store.getProjectSettings(7)).toMatchObject({ reviewViewMode: "inherit" });
  });

  it("asks GitLab about the project in the URL, with the run preferences' Developer floor", async () => {
    const { fastify, projectAccessLevel, projectAccessWithPath } = await app({ access: DEVELOPER });
    const write = await put(fastify, "/api/projects/0042/review-view", "off");
    expect(write.statusCode).toBe(200);
    expect(write.json().projectId).toBe(42);
    expect(projectAccessWithPath).toHaveBeenCalledWith(expect.objectContaining({ username: "alice" }), "42");
    expect(projectAccessWithPath).toHaveBeenCalledTimes(1);
    expect(projectAccessLevel).not.toHaveBeenCalled();
  });

  it("is open on a deployment without OAuth, like the rest of its console", async () => {
    const store = new InMemoryStore();
    const { fastify, projectAccessLevel, projectAccessWithPath } = await app({ oauth: false, store });
    const write = await put(fastify, "/api/projects/7/review-view", "on");
    expect(write.statusCode).toBe(200);
    expect(write.json()).toMatchObject({ mode: "on", updatedByUserId: null });
    expect(projectAccessLevel).not.toHaveBeenCalled();
    expect(projectAccessWithPath).not.toHaveBeenCalled();
    const [audit] = await store.listAuditEvents({ projectId: 7 });
    expect(audit?.actor).toBeUndefined();
  });

  it.each([
    [undefined, "请求体必须是对象"],
    [{ mode: "yes" }, "mode 必须是 inherit / on / off 之一"],
    [{ mode: "default_on" }, "mode 必须是 inherit / on / off 之一"],
    [{ enabled: true }, "不支持的字段：enabled"],
    [{ mode: "on", extra: 1 }, "不支持的字段：extra"],
  ])("rejects body %j", async (payload, error) => {
    const { fastify } = await app();
    const response = await fastify.inject({ method: "PUT", url: "/api/projects/7/review-view", ...(payload ? { payload } : {}) });
    expect(response.statusCode).toBe(400);
    expect(response.json().error).toBe(error);
  });

  it("rejects a project id that is not a positive integer", async () => {
    const { fastify } = await app();
    expect((await fastify.inject({ method: "GET", url: "/api/projects/abc/review-view" })).statusCode).toBe(400);
  });

  it("reports the deployment switch and the operator override as locks, and refuses writes under them", async () => {
    const store = new InMemoryStore();
    await store.updateProjectSettings(7, { reviewViewMode: "on" });

    const off = await app({ store, reviewView: { enabled: false } });
    expect((await off.fastify.inject({ method: "GET", url: "/api/projects/7/review-view" })).json())
      .toMatchObject({ mode: "on", deploymentEnabled: false, lock: "deployment", effective: { enabled: false, source: { layer: "deployment" } } });
    const refused = await put(off.fastify, "/api/projects/7/review-view", "off");
    expect(refused.statusCode).toBe(409);
    expect(refused.json().code).toBe("locked_by_deployment");

    const byPath = await app({ store, projectPath: "group/app", reviewView: { disabledProjects: ["group/app"] } });
    expect((await byPath.fastify.inject({ method: "GET", url: "/api/projects/7/review-view?path=group/app" })).json())
      .toMatchObject({ mode: "on", operatorDisabled: true, lock: "operator", effective: { enabled: false, source: { layer: "operator" } } });
    expect((await put(byPath.fastify, "/api/projects/7/review-view?path=group/app", "off")).json().code).toBe("locked_by_operator");
    // Omitting the path cannot hide the operator lock.
    expect((await byPath.fastify.inject({ method: "GET", url: "/api/projects/7/review-view" })).json())
      .toMatchObject({ operatorDisabled: true, lock: "operator", effective: { enabled: false } });

    const byId = await app({ store, reviewView: { disabledProjects: ["7"] } });
    expect((await byId.fastify.inject({ method: "GET", url: "/api/projects/7/review-view" })).json())
      .toMatchObject({ operatorDisabled: true, effective: { enabled: false } });
    expect(await store.getProjectSettings(7)).toMatchObject({ reviewViewMode: "on" });
  });

  it("uses the current GitLab chain for switches and timing despite an older task and stale link", async () => {
    const store = new InMemoryStore();
    await store.createTask({
      trigger: "MR_ASSIGNED_REVIEW", project: { id: 7, pathWithNamespace: "old/app" },
      agent: "codex", payload: {},
    } as never);
    await store.updateGroupSettings("org/team", {
      reviewViewMode: "on", reviewViewTiming: "immediate", reviewAutoResolveMode: "on",
    });
    const { fastify } = await app({ store });
    for (const route of ["review-view", "review-auto-resolve"]) {
      const url = "/api/projects/7/" + route + "?path=unrelated/app";
      for (const response of [await fastify.inject({ method: "GET", url }), await put(fastify, url, "inherit")]) {
        expect(response.statusCode).toBe(200);
        expect(response.json().effective).toMatchObject({ enabled: true, source: { layer: "group", groupPath: "org/team" } });
        if (route === "review-view") expect(response.json().effectiveTiming).toMatchObject({ timing: "immediate" });
      }
    }
    for (const disabled of ["old/app", "org/team/app"]) {
      const locked = await app({ store, reviewView: { disabledProjects: [disabled] } });
      const url = "/api/projects/7/review-view";
      expect((await put(locked.fastify, url + "?path=other/app", "on")).json().code).toBe("locked_by_operator");
      const timing = await locked.fastify.inject({ method: "PUT", url: url + "/timing", payload: { timing: "on_open" } });
      expect(timing.json().code).toBe("locked_by_operator");
    }
  });

  it("locks the project while the system layer is disabled", async () => {
    const store = new InMemoryStore();
    await store.updateSystemSettings({ reviewViewMode: "disabled" });
    const { fastify } = await app({ store });
    expect((await fastify.inject({ method: "GET", url: "/api/projects/7/review-view?path=org/app" })).json()).toMatchObject({
      lock: "system",
      systemMode: "disabled",
      effective: { enabled: false, source: { layer: "system", mode: "disabled" } },
    });
    const refused = await put(fastify, "/api/projects/7/review-view", "on");
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ code: "locked_by_system", error: "系统设置已关闭审查视图，group 和项目不能再开启" });
    expect(await store.getProjectSettings(7)).toMatchObject({ reviewViewMode: "inherit" });
  });
});

describe("group review view setting", () => {
  it("defaults to inherit, inherits from its parent group, and saves with an audit", async () => {
    const store = new InMemoryStore();
    await store.updateSystemSettings({ reviewViewMode: "default_on" });
    await store.updateGroupSettings("org", { reviewViewMode: "off" });
    const { fastify, groupAccessLevel } = await app({ store, user: { scopes: ["api", "write_repository"] } });

    const initial = await fastify.inject({ method: "GET", url: `/api/groups/${encodeURIComponent("org/team")}/review-view` });
    expect(initial.statusCode).toBe(200);
    expect(initial.json()).toEqual({
      scope: "group",
      groupPath: "org/team",
      mode: "inherit",
      deploymentEnabled: true,
      systemMode: "default_on",
      effective: { enabled: false, source: { layer: "group", groupPath: "org" } },
      inherited: { enabled: false, source: { layer: "group", groupPath: "org" } },
      timing: "inherit",
      systemTiming: "on_open",
      effectiveTiming: { timing: "on_open", source: { layer: "system" } },
      inheritedTiming: { timing: "on_open", source: { layer: "system" } },
      lock: null,
      updatedAt: null,
      updatedByUserId: null,
    });
    expect(groupAccessLevel).toHaveBeenCalledWith(expect.objectContaining({ username: "alice" }), "org/team");

    const saved = await put(fastify, `/api/groups/${encodeURIComponent("org/team")}/review-view`, "on");
    expect(saved.json()).toMatchObject({
      mode: "on",
      effective: { enabled: true, source: { layer: "group", groupPath: "org/team" } },
      inherited: { enabled: false, source: { layer: "group", groupPath: "org" } },
      updatedByUserId: 42,
    });
    expect((await store.listGroupSettings(["org/team"]))[0]).toMatchObject({ reviewViewMode: "on", updatedByUserId: 42 });
    const [audit] = await store.listAuditEvents({ actions: ["group_setting_update"] });
    expect(audit).toMatchObject({ projectId: 0, result: "group=org/team reviewViewMode=on" });
  });

  it.each([
    ["signed out", { user: null }, 401],
    ["a Reporter", { groupAccess: REPORTER }, 403],
    ["GitLab cannot answer", { groupAccess: "unavailable" as const }, 503],
  ])("refuses %s, on read and on write", async (_label, options, status) => {
    const store = new InMemoryStore();
    const { fastify } = await app({ ...options, store });
    expect((await fastify.inject({ method: "GET", url: "/api/groups/org/review-view" })).statusCode).toBe(status);
    expect((await put(fastify, "/api/groups/org/review-view", "on")).statusCode).toBe(status);
    expect((await store.listGroupSettings(["org"]))[0]?.reviewViewMode).toBe("inherit");
  });

  it("is open without OAuth, rejects a bad path or mode, and locks under a disabled system", async () => {
    const store = new InMemoryStore();
    const { fastify, groupAccessLevel } = await app({ oauth: false, store });
    expect((await put(fastify, "/api/groups/org/review-view", "off")).statusCode).toBe(200);
    expect(groupAccessLevel).not.toHaveBeenCalled();
    expect((await put(fastify, `/api/groups/${encodeURIComponent("org//x")}/review-view`, "on")).statusCode).toBe(400);
    expect((await put(fastify, "/api/groups/org/review-view", "disabled")).statusCode).toBe(400);

    await store.updateSystemSettings({ reviewViewMode: "disabled" });
    expect((await fastify.inject({ method: "GET", url: "/api/groups/org/review-view" })).json()).toMatchObject({ lock: "system", mode: "off" });
    expect((await put(fastify, "/api/groups/org/review-view", "on")).statusCode).toBe(409);
    expect((await store.listGroupSettings(["org"]))[0]?.reviewViewMode).toBe("off");
  });
});

describe("generation timing (§20.2)", () => {
  const putTiming = (fastify: FastifyInstance, url: string, timing: unknown) =>
    fastify.inject({ method: "PUT", url, payload: { timing } });

  it("resolves on its own chain: project, then the nearest group, then the system", async () => {
    const store = new InMemoryStore();
    await store.updateSystemSettings({ reviewViewMode: "default_on", reviewViewTiming: "immediate" });
    await store.updateGroupSettings("org", { reviewViewTiming: "on_open" });
    // The switch comes from the system, the timing from group org: two chains.
    const { fastify } = await app({ store });
    const read = await fastify.inject({ method: "GET", url: "/api/projects/7/review-view?path=org/team/app" });
    expect(read.json()).toMatchObject({
      effective: { enabled: true, source: { layer: "system", mode: "default_on" } },
      timing: "inherit",
      systemTiming: "immediate",
      effectiveTiming: { timing: "on_open", source: { layer: "group", groupPath: "org" } },
      inheritedTiming: { timing: "on_open", source: { layer: "group", groupPath: "org" } },
    });

    const saved = await putTiming(fastify, "/api/projects/7/review-view/timing?path=org/team/app", "immediate");
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({
      timing: "immediate",
      effectiveTiming: { timing: "immediate", source: { layer: "project", projectId: 7 } },
      inheritedTiming: { timing: "on_open", source: { layer: "group", groupPath: "org" } },
      updatedByUserId: 42,
    });
    expect(await store.getProjectSettings(7)).toMatchObject({ reviewViewTiming: "immediate", reviewViewMode: "inherit" });
    const [audit] = await store.listAuditEvents({ projectId: 7 });
    expect(audit).toMatchObject({ action: "project_setting_update", result: "reviewViewTiming=immediate" });

    const team = await putTiming(fastify, `/api/groups/${encodeURIComponent("org/team")}/review-view/timing`, "immediate");
    expect(team.json()).toMatchObject({
      timing: "immediate",
      effectiveTiming: { timing: "immediate", source: { layer: "group", groupPath: "org/team" } },
      inheritedTiming: { timing: "on_open", source: { layer: "group", groupPath: "org" } },
    });
    expect((await store.listAuditEvents({ actions: ["group_setting_update"] }))[0]).toMatchObject({ result: "group=org/team reviewViewTiming=immediate" });
  });

  it("lets only a manager change the system default, and rejects a value of the wrong layer", async () => {
    const store = new InMemoryStore();
    const reader = await app({ store });
    expect((await putTiming(reader.fastify, "/api/system/review-view/timing", "immediate")).statusCode).toBe(403);
    const { fastify } = await app({ store, ...SYSTEM_MANAGER });
    expect((await putTiming(fastify, "/api/system/review-view/timing", "inherit")).statusCode).toBe(400);
    const saved = await putTiming(fastify, "/api/system/review-view/timing", "immediate");
    expect(saved.json()).toMatchObject({ timing: "immediate", systemTiming: "immediate", effectiveTiming: { timing: "immediate", source: { layer: "system" } } });
    expect((await store.listAuditEvents({ actions: ["system_setting_update"] }))[0]).toMatchObject({ result: "reviewViewTiming=immediate" });
    expect((await store.getSystemSettings()).reviewViewMode).toBe("default_off");
  });

  it("follows the switch's gates and lock, and takes only { timing }", async () => {
    const store = new InMemoryStore();
    const reporter = await app({ store, access: REPORTER });
    expect((await putTiming(reporter.fastify, "/api/projects/7/review-view/timing", "on_open")).statusCode).toBe(403);
    const { fastify } = await app({ store });
    expect((await fastify.inject({ method: "PUT", url: "/api/projects/7/review-view/timing", payload: { timing: "on_open", mode: "on" } })).statusCode).toBe(400);
    expect((await putTiming(fastify, "/api/projects/7/review-view/timing", "on")).statusCode).toBe(400);
    await store.updateSystemSettings({ reviewViewMode: "disabled" });
    expect((await putTiming(fastify, "/api/projects/7/review-view/timing", "immediate")).statusCode).toBe(409);
    expect((await putTiming(fastify, "/api/groups/org/review-view/timing", "immediate")).statusCode).toBe(409);
    expect((await store.getProjectSettings(7)).reviewViewTiming).toBe("inherit");
  });

  it("refuses the system default while REVIEW_VIEW_ENABLED=false locks the switch", async () => {
    const store = new InMemoryStore();
    const { fastify } = await app({ store, ...SYSTEM_MANAGER, reviewView: { enabled: false } });
    const refused = await putTiming(fastify, "/api/system/review-view/timing", "immediate");
    expect(refused.statusCode).toBe(409);
    expect(refused.json().code).toBe("locked_by_deployment");
    expect((await store.getSystemSettings()).reviewViewTiming).toBe("on_open");
  });

  it("judges the operator lock and the group chain by the path the project's tasks recorded, not the one sent", async () => {
    const store = new InMemoryStore();
    await store.updateGroupSettings("org", { reviewViewTiming: "immediate" });
    await store.createTask({
      trigger: "MR_ASSIGNED_REVIEW",
      project: { id: 7, pathWithNamespace: "org/app" },
      agent: "codex",
      payload: {},
    } as never);
    const { fastify } = await app({ store, ...SYSTEM_MANAGER, reviewView: { disabledProjects: ["org/app"] } });
    // Opened by id alone, or with another path: still the operator's lock and group org.
    for (const url of ["/api/projects/7/review-view", "/api/projects/7/review-view?path=other/app"]) {
      expect((await fastify.inject({ method: "GET", url })).json()).toMatchObject({
        operatorDisabled: true,
        lock: "operator",
        inheritedTiming: { timing: "immediate", source: { layer: "group", groupPath: "org" } },
      });
    }
    const refused = await putTiming(fastify, "/api/projects/7/review-view/timing", "on_open");
    expect(refused.json().code).toBe("locked_by_operator");
    expect((await put(fastify, "/api/projects/7/review-view", "on")).json().code).toBe("locked_by_operator");
    expect((await store.getProjectSettings(7)).reviewViewTiming).toBe("inherit");
  });
});

describe("system manager on any group or project", () => {
  const MANAGER = { managers: ["alice"], user: { scopes: ["api", "write_repository"] } };

  it.each([
    ["not a member", 0],
    ["a Reporter", REPORTER],
    ["unknown to GitLab right now", "unavailable" as const],
  ])("reads and changes a group and a project the manager is %s of, without asking GitLab", async (_label, access) => {
    const store = new InMemoryStore();
    const { fastify, projectAccessLevel, projectAccessWithPath, groupAccessLevel } = await app({ ...MANAGER, access, groupAccess: access, store });

    const groupRead = await fastify.inject({ method: "GET", url: "/api/groups/secret%2Fteam/review-view" });
    expect(groupRead.statusCode).toBe(200);
    expect(groupRead.json()).toMatchObject({ mode: "inherit", actingAsSystemManager: true });
    const group = await put(fastify, "/api/groups/secret%2Fteam/review-view", "on");
    expect(group.statusCode).toBe(200);
    expect(group.json()).toMatchObject({ mode: "on", actingAsSystemManager: true, updatedByUserId: 42 });

    const project = await put(fastify, "/api/projects/9/review-view?path=secret/team/app", "off");
    expect(project.statusCode).toBe(200);
    expect(project.json()).toMatchObject({
      mode: "off",
      actingAsSystemManager: true,
      inherited: { enabled: true, source: { layer: "group", groupPath: "secret/team" } },
    });
    expect((await fastify.inject({ method: "GET", url: "/api/projects/9/review-view/usage" })).statusCode).toBe(200);
    expect(projectAccessLevel).not.toHaveBeenCalled();
    expect(projectAccessWithPath).not.toHaveBeenCalled();
    expect(groupAccessLevel).not.toHaveBeenCalled();

    // The audit says a manager went around GitLab.
    const [groupAudit] = await store.listAuditEvents({ actions: ["group_setting_update"] });
    expect(groupAudit).toMatchObject({ result: "group=secret/team reviewViewMode=on", detail: SYSTEM_MANAGER_AUDIT_DETAIL });
    expect(groupAudit?.actor?.username).toBe("alice");
    const [projectAudit] = await store.listAuditEvents({ projectId: 9 });
    expect(projectAudit).toMatchObject({ result: "reviewViewMode=off", detail: SYSTEM_MANAGER_AUDIT_DETAIL });
  });

  it("is still held by a lock", async () => {
    const store = new InMemoryStore();
    await store.updateSystemSettings({ reviewViewMode: "disabled" });
    const { fastify } = await app({ ...MANAGER, access: 0, store });
    expect((await put(fastify, "/api/projects/9/review-view", "on")).statusCode).toBe(409);
  });

  it.each([
    ["a non-manager", { managers: ["root"], user: { scopes: ["api", "write_repository"] } }],
    ["a manager whose token lacks the write scope", { managers: ["alice"] }],
  ])("does not let %s around GitLab", async (_label, options) => {
    const store = new InMemoryStore();
    const { fastify, groupAccessLevel } = await app({ ...options, access: REPORTER, store });
    expect((await put(fastify, "/api/groups/secret/review-view", "on")).statusCode).toBe(403);
    expect((await put(fastify, "/api/projects/9/review-view", "on")).statusCode).toBe(403);
    expect(groupAccessLevel).toHaveBeenCalled();
    expect(await store.listAuditEvents({})).toEqual([]);
  });

  it("does not flag a member who passed GitLab's check", async () => {
    const store = new InMemoryStore();
    const { fastify } = await app({ store });
    const saved = await put(fastify, "/api/projects/7/review-view", "on");
    expect(saved.json().actingAsSystemManager).toBeUndefined();
    const [audit] = await store.listAuditEvents({ projectId: 7 });
    expect(audit?.detail).toBeUndefined();
  });

  it("flags nobody on a deployment without OAuth", async () => {
    const { fastify } = await app({ oauth: false });
    expect((await put(fastify, "/api/groups/org/review-view", "on")).json().actingAsSystemManager).toBeUndefined();
  });
});

describe("system review view setting", () => {
  it("lets any signed-in user read it, read-only unless a manager", async () => {
    const { fastify } = await app();
    const response = await fastify.inject({ method: "GET", url: "/api/system/review-view" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      scope: "system",
      mode: "default_off",
      deploymentEnabled: true,
      systemMode: "default_off",
      effective: { enabled: false, source: { layer: "system", mode: "default_off" } },
      timing: "on_open",
      systemTiming: "on_open",
      effectiveTiming: { timing: "on_open", source: { layer: "system" } },
      lock: null,
      readOnly: true,
      updatedAt: null,
      updatedByUserId: null,
    });
    const signedOut = await app({ user: null });
    expect((await signedOut.fastify.inject({ method: "GET", url: "/api/system/review-view" })).statusCode).toBe(401);
  });

  it.each([
    ["a non-manager", { managers: ["root"], user: { scopes: ["api", "write_repository"] } }, 403],
    ["a manager without a write-scoped token", { managers: ["alice"] }, 403],
    ["signed out", { user: null }, 401],
  ])("refuses a write from %s", async (_label, options, status) => {
    const store = new InMemoryStore();
    const { fastify } = await app({ ...options, store });
    expect((await put(fastify, "/api/system/review-view", "default_on")).statusCode).toBe(status);
    expect(await store.getSystemSettings()).toEqual({ reviewViewMode: "default_off", reviewViewIgnoreRules: [], reviewAutoResolveMode: "default_off", reviewVisualVerification: false, reviewViewTiming: "on_open" });
  });

  it("lets a manager switch it, and audits the change", async () => {
    const store = new InMemoryStore();
    const { fastify } = await app({ store, managers: ["alice"], user: { scopes: ["api", "write_repository"] } });
    const saved = await put(fastify, "/api/system/review-view", "default_on");
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({
      mode: "default_on",
      readOnly: false,
      effective: { enabled: true, source: { layer: "system", mode: "default_on" } },
      updatedByUserId: 42,
    });
    const [audit] = await store.listAuditEvents({ actions: ["system_setting_update"] });
    expect(audit).toMatchObject({ projectId: 0, result: "reviewViewMode=default_on" });
    expect((await put(fastify, "/api/system/review-view", "inherit")).statusCode).toBe(400);
  });

  it("is open without OAuth and still saves under REVIEW_VIEW_ENABLED=false, which it reports as a lock", async () => {
    const store = new InMemoryStore();
    const { fastify } = await app({ oauth: false, store, reviewView: { enabled: false } });
    const saved = await put(fastify, "/api/system/review-view", "default_on");
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({
      mode: "default_on",
      readOnly: false,
      lock: "deployment",
      effective: { enabled: false, source: { layer: "deployment" } },
    });
  });
});

function event(taskId: string, totalTokens: number, cachedInputTokens: number): TokenUsageEvent {
  return {
    id: `${taskId}-${totalTokens}`,
    logId: "log",
    frameIndex: 0,
    taskId,
    projectId: 7,
    projectPath: "group/app",
    timestamp: NOW.toISOString(),
    inputTokens: totalTokens,
    outputTokens: 0,
    cachedInputTokens,
    totalTokens,
  };
}

const TASKS: Pick<Task, "id" | "trigger">[] = [
  { id: "review-1", trigger: "MR_ASSIGNED_REVIEW" },
  { id: "review-2", trigger: "MR_UPDATED_REVIEW" },
  { id: "review-3", trigger: "SLASH_REVIEW" },
  { id: "view-1", trigger: "MR_REVIEW_VIEW" },
  { id: "view-2", trigger: "MR_REVIEW_VIEW" },
  { id: "fix-1", trigger: "SLASH_FIX" },
];

describe("review view usage (§14)", () => {
  const window = { since: "2026-10-10T12:00:00.000Z", until: NOW.toISOString(), days: 30 };

  it("splits the window's tokens into views and the reviews they follow", () => {
    const summary = summarizeReviewViewUsage([
      event("review-1", 1_000, 600),
      event("review-1", 500, 100),
      event("review-2", 2_000, 1_800),
      event("review-3", 500, 0),
      event("view-1", 3_000, 2_400),
      event("view-2", 1_000, 900),
      // Not a review, and a task retention already removed: both left out.
      event("fix-1", 9_999, 0),
      event("gone", 9_999, 0),
    ], TASKS, window);

    expect(summary).toEqual({
      windowDays: 30,
      since: window.since,
      until: window.until,
      review: { taskCount: 3, totalTokens: 4_000, uncachedTokens: 1_500 },
      view: { taskCount: 2, totalTokens: 4_000, uncachedTokens: 700 },
      viewParts: {
        generate: { taskCount: 2, totalTokens: 4_000, uncachedTokens: 700 },
        autoCompare: { taskCount: 0, totalTokens: 0, uncachedTokens: 0 },
        manualCompare: { taskCount: 0, totalTokens: 0, uncachedTokens: 0 },
      },
      ratio: { total: 1, uncached: 700 / 1_500 },
    });
  });

  it("splits the view side into building views, their comparison round and explanations asked for (§15.4)", () => {
    const tasks: Pick<Task, "id" | "trigger">[] = [...TASKS, { id: "compare-1", trigger: "MR_REVIEW_VIEW_COMPARE" }];
    const summary = summarizeReviewViewUsage([
      event("review-1", 4_000, 0),
      event("view-1", 3_000, 2_000),
      { ...event("view-1", 500, 100), phase: "review_view_compare" },
      event("view-2", 1_000, 1_000),
      event("compare-1", 1_500, 500),
    ], tasks, window);

    expect(summary.viewParts).toEqual({
      generate: { taskCount: 2, totalTokens: 4_000, uncachedTokens: 1_000 },
      autoCompare: { taskCount: 1, totalTokens: 500, uncachedTokens: 400 },
      manualCompare: { taskCount: 1, totalTokens: 1_500, uncachedTokens: 1_000 },
    });
    // The view side is all three together; the ratio is read against it.
    expect(summary.view).toEqual({ taskCount: 3, totalTokens: 6_000, uncachedTokens: 2_400 });
    expect(summary.ratio.total).toBe(6_000 / 4_000);
  });

  it("has no ratio while a side is empty", () => {
    const noViews = summarizeReviewViewUsage([event("review-1", 1_000, 0)], TASKS, window);
    expect(noViews.view).toEqual({ taskCount: 0, totalTokens: 0, uncachedTokens: 0 });
    expect(noViews.ratio).toEqual({ total: null, uncached: null });
    expect(summarizeReviewViewUsage([event("view-1", 1_000, 1_000)], TASKS, window).ratio).toEqual({ total: null, uncached: null });
  });

  it("§20.8 counts tracked views and the tokens of those that ended unopened", () => {
    const viewTask = (id: string, viewId: string, generationTrigger: string | null = "immediate") => ({
      id, trigger: "MR_REVIEW_VIEW" as const,
      payload: { reviewView: { viewId, reviewTaskId: "r", coldStart: false, ...(generationTrigger ? { generationTrigger } : {}) } },
    });
    // t5's row is gone altogether (its lifecycle was deleted): nothing is known about its opens.
    // t6 ran before the upgrade on the row a same-head re-review later reused: its tokens never count.
    const tasks = [
      viewTask("t1", "v-open"), viewTask("t2", "v-unopened"), viewTask("t3", "v-live"), viewTask("t4", "v-legacy", null),
      viewTask("t5", "v-gone"), viewTask("t6", "v-unopened", null),
    ];
    const opens = summarizeReviewViewOpens(
      [event("t1", 100, 0), event("t2", 200, 50), event("t2", 300, 0), event("t3", 400, 0), event("t4", 500, 0), event("t5", 600, 0), event("t6", 700, 0)],
      tasks,
      [
        { id: "v-open", status: "CLOSED", firstOpenedAt: "2026-11-18T00:00:00.000Z", generationTrigger: "immediate" },
        { id: "v-unopened", status: "EXPIRED", generationTrigger: "immediate" },
        // Not ended yet: someone may still open it.
        { id: "v-live", status: "READY", generationTrigger: "immediate" },
        // Before tracking: never counted.
        { id: "v-legacy", status: "CLOSED" },
      ],
    );
    expect(opens).toEqual({ generatedViews: 3, neverOpenedViews: 1, neverOpenedTokens: 500, neverOpenedUncachedTokens: 450 });
  });

  it("reads the trailing 30 days of this project only", async () => {
    const listTokenUsageEvents = vi.fn(async () => [event("review-1", 1_000, 200), event("view-1", 1_500, 1_000)]);
    const listTasksByIds = vi.fn(async (ids: readonly string[]) =>
      TASKS.filter((task) => ids.includes(task.id)) as Task[]);
    const listReviewViewOpenStates = vi.fn(async () => []);
    const listDeferredReviewViews = vi.fn(async () => [
      { id: "d1", projectId: 7, reviewTaskId: "r1", status: "DEFERRED" as const, deferredAt: NOW.toISOString() },
      { id: "d2", projectId: 7, reviewTaskId: "r2", status: "CLOSED" as const, deferredAt: NOW.toISOString() },
      { id: "d3", projectId: 7, reviewTaskId: "r3", status: "CLOSED" as const, viewTaskId: "t3", deferredAt: NOW.toISOString() },
    ]);
    const { fastify } = await app({
      store: { ...new InMemoryStore(), listTokenUsageEvents, listTasksByIds, listReviewViewOpenStates, listDeferredReviewViews } as unknown as ReviewViewSettingsRoutesDeps["store"],
    });

    const response = await fastify.inject({ method: "GET", url: "/api/projects/7/review-view/usage" });

    expect(response.statusCode).toBe(200);
    expect(listTokenUsageEvents).toHaveBeenCalledWith(
      new Date(NOW.getTime() - REVIEW_VIEW_USAGE_WINDOW_DAYS * 86_400_000).toISOString(),
      NOW.toISOString(),
      { projectId: 7 },
    );
    expect(listTasksByIds).toHaveBeenCalledWith(["review-1", "view-1"]);
    expect(response.json()).toMatchObject({
      windowDays: 30,
      review: { taskCount: 1, totalTokens: 1_000, uncachedTokens: 800 },
      view: { taskCount: 1, totalTokens: 1_500, uncachedTokens: 500 },
      ratio: { total: 1.5, uncached: 0.625 },
      // §20.8: the view task's payload names no view, so there is nothing to look up.
      opens: { generatedViews: 0, neverOpenedViews: 0, neverOpenedTokens: 0, neverOpenedUncachedTokens: 0, waitingViews: 1, notGeneratedViews: 1 },
    });
  });
});

// ---------------------------------------------------------------------------
// §18.2.5 ignore rules
// ---------------------------------------------------------------------------

const putRules = (fastify: FastifyInstance, url: string, rules: unknown) =>
  fastify.inject({ method: "PUT", url, payload: { rules } });

describe("ignore rule settings (§18.2.5)", () => {
  const glob = (pattern: string, action = "ignore", note?: string) => ({ match: { kind: "glob", pattern }, action, ...(note ? { note } : {}) });
  const ids = (rules: Array<{ id: string; source: { layer: string } }>) => rules.map((rule) => `${rule.id}@${rule.source.layer}`);

  it("system: empty until a manager saves rules; a manager saves, anyone signed in reads", async () => {
    const store = new InMemoryStore();
    const { fastify: reader } = await app({ store });
    expect((await reader.inject({ method: "GET", url: "/api/system/review-view/ignore-rules" })).json()).toEqual({
      scope: { layer: "system" }, rules: [], inherited: [], effective: [], readOnly: true, updatedAt: null, updatedByUserId: null,
    });
    expect((await putRules(reader, "/api/system/review-view/ignore-rules", [])).statusCode).toBe(403);

    const { fastify } = await app({ store, ...SYSTEM_MANAGER });
    const saved = await putRules(fastify, "/api/system/review-view/ignore-rules", [glob("dist/**", "ignore", "构建产物")]);
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({ readOnly: false, rules: [glob("dist/**", "ignore", "构建产物")], updatedByUserId: 42 });
    expect(ids(saved.json().effective)).toEqual(["glob:dist/**@system"]);
    expect((await putRules(fastify, "/api/system/review-view/ignore-rules", null)).json().rules).toEqual([]);
    expect((await store.listAuditEvents({ projectId: 0 })).map((event) => event.result)).toEqual(
      expect.arrayContaining(["reviewViewIgnoreRules=1", "reviewViewIgnoreRules=0"]),
    );
  });

  it("system: a manager's token without the write scope cannot save, and off is refused", async () => {
    const { fastify: scoped } = await app({ managers: ["alice"] });
    expect((await putRules(scoped, "/api/system/review-view/ignore-rules", [])).statusCode).toBe(403);
    const { fastify } = await app({ ...SYSTEM_MANAGER });
    const off = await putRules(fastify, "/api/system/review-view/ignore-rules", [glob("a", "off")]);
    expect(off.statusCode).toBe(400);
    expect(off.json()).toMatchObject({ code: "invalid_ignore_rules" });
  });

  it("group: merges over its parent groups and the system, nearest first, with what it inherits", async () => {
    const store = new InMemoryStore();
    await store.updateSystemSettings({ reviewViewIgnoreRules: [glob("dist/**"), glob("gen/**")] as never });
    await store.updateGroupSettings("org", { reviewViewIgnoreRules: [glob("api/gen/**")] as never });
    const { fastify } = await app({ store });
    const saved = await putRules(fastify, "/api/groups/org%2Fteam/review-view/ignore-rules", [glob("dist/**", "off"), glob("ui/gen/**", "ignore", "界面生成")]);
    expect(saved.statusCode).toBe(200);
    const body = saved.json();
    expect(body.scope).toEqual({ layer: "group", groupPath: "org/team" });
    expect(body.rules).toEqual([glob("dist/**", "off"), glob("ui/gen/**", "ignore", "界面生成")]);
    expect(ids(body.inherited)).toEqual(["glob:api/gen/**@group", "glob:dist/**@system", "glob:gen/**@system"]);
    expect(ids(body.effective)).toEqual(["glob:ui/gen/**@group", "glob:api/gen/**@group", "glob:gen/**@system"]);
    expect(body.effective[1].source).toEqual({ layer: "group", groupPath: "org" });
    const [audit] = await store.listAuditEvents({ projectId: 0 });
    expect(audit).toMatchObject({ action: "group_setting_update", result: "group=org/team reviewViewIgnoreRules=2" });
  });

  const projectTask = (store: InMemoryStore, id: number, pathWithNamespace: string) => store.createTask({
    trigger: "MR_ASSIGNED_REVIEW",
    project: { id, pathWithNamespace },
    agent: "codex",
    payload: {},
  } as never);

  it("project: merges over its groups by path; without a path it says so and skips them", async () => {
    const store = new InMemoryStore();
    await store.updateGroupSettings("org", { reviewViewIgnoreRules: [glob("docs/api/**")] as never });
    await projectTask(store, 7, "org/app");
    const { fastify } = await app({ store, projectPath: "org/app" });
    const saved = await putRules(fastify, "/api/projects/7/review-view/ignore-rules?path=org/app", [glob("mock/**")]);
    expect(saved.statusCode).toBe(200);
    expect(saved.json().scope).toEqual({ layer: "project", projectId: 7, path: "org/app" });
    expect(ids(saved.json().effective)).toEqual(["glob:mock/**@project", "glob:docs/api/**@group"]);
    expect(ids(saved.json().inherited)).toEqual(["glob:docs/api/**@group"]);
    const [audit] = await store.listAuditEvents({ projectId: 7 });
    expect(audit).toMatchObject({ action: "project_setting_update", result: "reviewViewIgnoreRules=1" });

    // The verified path is independent of the request's query string.
    const pathless = (await fastify.inject({ method: "GET", url: "/api/projects/7/review-view/ignore-rules" })).json();
    expect(pathless.scope).toEqual({ layer: "project", projectId: 7, path: "org/app" });

    const open = await app({ store, oauth: false });
    const unknown = (await open.fastify.inject({ method: "GET", url: "/api/projects/8/review-view/ignore-rules" })).json();
    expect(unknown.groupPathMissing).toBe(true);
    expect(unknown.inherited).toEqual([]);
  });

  it("project: a claimed path never reads another group's rules for a project member", async () => {
    const store = new InMemoryStore();
    await store.updateGroupSettings("secret/team", { reviewViewIgnoreRules: [glob("internal/**", "ignore", "内部说明")] as never });
    await projectTask(store, 7, "org/app");
    const { fastify } = await app({ store, projectPath: "org/app" });
    const spoofed = (await fastify.inject({ method: "GET", url: "/api/projects/7/review-view/ignore-rules?path=secret/team/app" })).json();
    expect(spoofed.scope.path).toBe("org/app");
    expect(JSON.stringify(spoofed)).not.toContain("内部说明");
    // A member still gets the verified group even with no recorded task.
    const unknown = (await fastify.inject({ method: "GET", url: "/api/projects/8/review-view/ignore-rules?path=secret/team/app" })).json();
    expect(unknown.scope.path).toBe("org/app");
    expect(JSON.stringify(unknown)).not.toContain("内部说明");
    // A system manager who may read every group gets the claimed path.
    const { fastify: manager } = await app({ store, ...SYSTEM_MANAGER });
    const managed = (await manager.inject({ method: "GET", url: "/api/projects/8/review-view/ignore-rules?path=secret/team/app" })).json();
    expect(managed.inherited.map((rule: { id: string }) => rule.id)).toEqual(["glob:internal/**"]);
  });

  it("rejects bad tables with the reason, and keeps the stored one", async () => {
    const store = new InMemoryStore();
    const { fastify } = await app({ store });
    for (const [rules, text] of [
      [[glob("gen/")], "以 / 结尾"],
      [[glob("a"), glob("a", "off")], "重复"],
      [[{ match: { kind: "glob", pattern: "a" }, tier: "human" }], "不支持的字段：tier"],
      [[glob("[z-a]")], "无法解析"],
      ["x", "数组"],
    ] as const) {
      const response = await putRules(fastify, "/api/projects/7/review-view/ignore-rules", rules);
      expect(response.statusCode).toBe(400);
      expect(response.json().error).toContain(text);
    }
    expect((await fastify.inject({ method: "PUT", url: "/api/projects/7/review-view/ignore-rules", payload: { rules: [], mode: "on" } })).statusCode).toBe(400);
    expect((await store.getProjectSettings(7)).reviewViewIgnoreRules).toEqual([]);
  });

  it("is not held by the switch's lock: rules only act when a view is built", async () => {
    const store = new InMemoryStore();
    await store.updateSystemSettings({ reviewViewMode: "disabled" });
    const { fastify } = await app({ store });
    expect((await putRules(fastify, "/api/groups/org/review-view/ignore-rules", [glob("gen/**")])).statusCode).toBe(200);
  });

  it("follows the scope gates: Developer on the group / project, or a system manager without asking GitLab", async () => {
    const { fastify } = await app({ access: REPORTER });
    expect((await fastify.inject({ method: "GET", url: "/api/projects/7/review-view/ignore-rules" })).statusCode).toBe(403);
    expect((await putRules(fastify, "/api/groups/org/review-view/ignore-rules", [])).statusCode).toBe(403);
    const { fastify: manager, groupAccessLevel } = await app({ access: REPORTER, ...SYSTEM_MANAGER });
    const response = await putRules(manager, "/api/groups/org/review-view/ignore-rules", []);
    expect(response.statusCode).toBe(200);
    expect(response.json().actingAsSystemManager).toBe(true);
    expect(groupAccessLevel).not.toHaveBeenCalled();
    const { fastify: signedOut } = await app({ user: null });
    expect((await signedOut.inject({ method: "GET", url: "/api/system/review-view/ignore-rules" })).statusCode).toBe(401);
  });
});

describe("ignore rule preview (§18.2.5)", () => {
  const glob = (pattern: string, action = "ignore") => ({ match: { kind: "glob", pattern }, action });

  async function seed() {
    const store = new InMemoryStore();
    const add = async (projectId: number, path: string, iid: number, files: string[], headSha = `h${iid}`) => {
      const review = await store.createTask({
        trigger: "MR_ASSIGNED_REVIEW",
        project: { id: projectId, pathWithNamespace: path },
        mergeRequest: { iid, title: `MR ${iid}`, sourceBranch: "b", targetBranch: "main" },
        agent: "codex",
        payload: {},
        headSha,
        generation: 1,
      } as never);
      const { view } = await store.createReviewView({
        projectId, mergeRequestIid: iid, generation: 1, headSha, baseSha: "base", startSha: "base", reviewTaskId: review.id, status: "GENERATING",
      });
      await store.updateReviewView(view.id, {
        status: "READY",
        diff: {
          baseSha: "base", startSha: "base", headSha, truncated: false,
          files: files.map((filePath, index) => ({
            fileId: `f${index + 1}`, oldPath: filePath, newPath: filePath, change: "modified", binary: false,
            generated: filePath.endsWith(".lock") || filePath.startsWith("old-gen/"),
            // Ignored by a rule when the view was built.
            ...(filePath.startsWith("old-gen/") ? { ignoredBy: { rule: "glob:old-gen/**", source: { layer: "project" as const, projectId } } } : {}),
            additions: 3, deletions: 1, hunks: [], truncated: false, oldLineCount: 1, newLineCount: 2,
          })),
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 3));
      return view.id;
    };
    const older = await add(7, "org/app", 1, ["src/a.ts"], "old");
    const viewId = await add(7, "org/app", 1, ["src/gen/api.ts", "src/b.ts", "yarn.lock", "old-gen/x.ts"]);
    const other = await add(8, "org/team/web", 2, ["web/x.ts"]);
    const outside = await add(9, "elsewhere/app", 3, ["y.ts"]);
    return { store, viewId, older, other, outside };
  }

  it("lists each scope's MRs by their newest view, newest first; the system scope is for managers only", async () => {
    const { store, viewId, other, outside } = await seed();
    const { fastify } = await app({ store, projectPath: "org/app" });
    const list = async (query: string) => (await fastify.inject({ method: "GET", url: `/api/review-view/ignore-rules/preview-targets?${query}` }));
    expect((await list("layer=project&projectId=7")).json()).toEqual([
      expect.objectContaining({ viewId, projectId: 7, projectPath: "org/app", mergeRequestIid: 1, title: "MR 1", headSha: "h1" }),
    ]);
    expect((await list("layer=group&groupPath=org")).json().map((target: { viewId: string }) => target.viewId)).toEqual([other, viewId]);
    expect((await list("layer=system")).statusCode).toBe(403);
    const { fastify: manager } = await app({ store, ...SYSTEM_MANAGER });
    const all = await manager.inject({ method: "GET", url: "/api/review-view/ignore-rules/preview-targets?layer=system" });
    expect(all.json().map((target: { viewId: string }) => target.viewId)).toEqual([outside, other, viewId]);
  });

  it("matches the view's files against the unsaved rules of the layer being edited, merged with the saved others", async () => {
    const { store, viewId } = await seed();
    await store.updateGroupSettings("org", { reviewViewIgnoreRules: [glob("src/gen/**")] as never });
    const { fastify } = await app({ store, projectPath: "org/app" });
    const preview = await fastify.inject({
      method: "POST",
      url: "/api/review-view/ignore-rules/preview",
      payload: { viewId, scope: { layer: "project", projectId: 7 }, rules: [glob("src/b.ts")] },
    });
    expect(preview.statusCode).toBe(200);
    const body = preview.json();
    expect(body.target).toMatchObject({ viewId, projectPath: "org/app", mergeRequestIid: 1 });
    expect(body.files.map((item: { path: string; ignoredBy: { rule: string; source: { layer: string } } | null; generatedByV3: boolean }) =>
      [item.path, item.ignoredBy ? `${item.ignoredBy.rule}@${item.ignoredBy.source.layer}` : null, item.generatedByV3])).toEqual([
      ["src/gen/api.ts", "glob:src/gen/**@group", false],
      ["src/b.ts", "glob:src/b.ts@project", false],
      ["yarn.lock", null, true],
      // Generated only by an earlier rule the draft no longer has: back to the agent.
      ["old-gen/x.ts", null, false],
    ]);
    expect(body.counts).toEqual({ ignored: 2, generatedByV3: 1, reviewed: 1 });
    expect((await store.getProjectSettings(7)).reviewViewIgnoreRules).toEqual([]);
  });

  it("rechecks both list and direct preview after a transfer, including the project's inherited notes", async () => {
    const { store, viewId, other } = await seed();
    await store.updateGroupSettings("org", { reviewViewIgnoreRules: [
      { match: { kind: "glob", pattern: "src/**" }, action: "ignore", note: "Old group note" },
    ] });
    const { fastify, projectAccessWithPath } = await app({ store });
    let level = DEVELOPER;
    projectAccessWithPath.mockImplementation(async (_user, id) => id === "7"
      ? { level, path: "new/app" }
      : { level: DEVELOPER, path: "org/team/web" });
    const list = await fastify.inject({ method: "GET", url: "/api/review-view/ignore-rules/preview-targets?layer=group&groupPath=org" });
    expect(list.json().map((row: { viewId: string }) => row.viewId)).toEqual([other]);
    const preview = (scope: object) => fastify.inject({ method: "POST", url: "/api/review-view/ignore-rules/preview",
      payload: { viewId, scope, rules: [] } });
    const old = await preview({ layer: "group", groupPath: "org" });
    expect(old.statusCode).toBe(404);
    expect(old.body).not.toContain("src/b.ts");
    const moved = await preview({ layer: "project", projectId: 7, path: "org/app" });
    expect(moved.json().target.projectPath).toBe("new/app");
    expect(moved.body).not.toContain("Old group note");
    const url = "/api/projects/7/review-view/ignore-rules?path=org/app";
    for (const response of [await fastify.inject({ method: "GET", url }), await putRules(fastify, url, [])]) {
      expect(response.json().scope.path).toBe("new/app");
      expect(response.body).not.toContain("Old group note");
    }
    level = 20;
    expect((await preview({ layer: "project", projectId: 7 })).statusCode).toBe(403);
    expect((await putRules(fastify, url, [])).statusCode).toBe(403);
  });

  it("previews a group's draft on a view of a project under it; refuses a view outside the scope", async () => {
    const { store, viewId, outside } = await seed();
    const { fastify } = await app({ store });
    const post = (payload: Record<string, unknown>) => fastify.inject({ method: "POST", url: "/api/review-view/ignore-rules/preview", payload });
    const draft = await post({ viewId, scope: { layer: "group", groupPath: "org" }, rules: [glob("*.ts")] });
    expect(draft.statusCode).toBe(200);
    expect(draft.json().files.find((item: { path: string }) => item.path === "src/b.ts").ignoredBy).toMatchObject({ source: { layer: "group", groupPath: "org" } });
    expect((await post({ viewId: outside, scope: { layer: "group", groupPath: "org" }, rules: [] })).statusCode).toBe(404);
    expect((await post({ viewId: outside, scope: { layer: "project", projectId: 7 }, rules: [] })).statusCode).toBe(404);
    expect((await post({ viewId: "missing", scope: { layer: "project", projectId: 7 }, rules: [] })).statusCode).toBe(404);
    expect((await post({ viewId, scope: { layer: "project", projectId: 7 }, rules: [glob("a/")] })).statusCode).toBe(400);
    expect((await post({ viewId, scope: { layer: "system" }, rules: null })).statusCode).toBe(403);
  });
});

describe("review auto-resolve settings", () => {
  it("defaults off at the system, layers group over system and project over group, apart from the review view", async () => {
    const store = new InMemoryStore();
    const { fastify } = await app({ store, ...SYSTEM_MANAGER });

    const system = await fastify.inject({ method: "GET", url: "/api/system/review-auto-resolve" });
    expect(system.statusCode).toBe(200);
    expect(system.json()).toMatchObject({ scope: "system", mode: "default_off", lock: null, readOnly: false, effective: { enabled: false } });

    expect((await put(fastify, "/api/groups/org/review-auto-resolve", "on")).statusCode).toBe(200);
    const project = await fastify.inject({ method: "GET", url: "/api/projects/7/review-auto-resolve?path=org/app" });
    expect(project.json()).toMatchObject({
      scope: "project",
      mode: "inherit",
      effective: { enabled: true, source: { layer: "group", groupPath: "org" } },
      inherited: { enabled: true, source: { layer: "group", groupPath: "org" } },
    });

    const off = await put(fastify, "/api/projects/7/review-auto-resolve?path=org/app", "off");
    expect(off.json()).toMatchObject({ mode: "off", effective: { enabled: false, source: { layer: "project", projectId: 7 } } });
    // The review view switch is a different column.
    expect(await store.getProjectSettings(7)).toMatchObject({ reviewAutoResolveMode: "off", reviewViewMode: "inherit" });
    expect((await fastify.inject({ method: "GET", url: "/api/projects/7/review-view?path=org/app" })).json()).toMatchObject({ mode: "inherit" });
  });

  it("only a manager changes the system layer; a disabled system locks groups and projects", async () => {
    const { fastify: member } = await app();
    expect((await member.inject({ method: "GET", url: "/api/system/review-auto-resolve" })).json()).toMatchObject({ readOnly: true });
    expect((await put(member, "/api/system/review-auto-resolve", "default_on")).statusCode).toBe(403);

    const store = new InMemoryStore();
    const { fastify } = await app({ store, ...SYSTEM_MANAGER });
    expect((await put(fastify, "/api/system/review-auto-resolve", "bogus")).statusCode).toBe(400);
    expect((await put(fastify, "/api/system/review-auto-resolve", "disabled")).statusCode).toBe(200);
    const group = await fastify.inject({ method: "GET", url: "/api/groups/org/review-auto-resolve" });
    expect(group.json()).toMatchObject({ lock: "system", effective: { enabled: false } });
    const refused = await put(fastify, "/api/projects/7/review-auto-resolve", "on");
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ code: "locked_by_system" });
    expect((await store.getProjectSettings(7)).reviewAutoResolveMode).toBe("inherit");
  });

  it("checks GitLab access on a project like the review view switch", async () => {
    const { fastify } = await app({ access: REPORTER });
    expect((await fastify.inject({ method: "GET", url: "/api/projects/7/review-auto-resolve" })).statusCode).toBe(403);
  });
});

describe("visual verification settings", () => {
  const system = "/api/system/review-visual-verification";
  const group = "/api/groups/org/review-visual-verification";
  const project = "/api/projects/7/review-visual-verification?path=org/sub/app";
  it("inherits the closest boolean and restores inheritance with null", async () => {
    const store = new InMemoryStore();
    const { fastify } = await app({ store, ...SYSTEM_MANAGER });
    const change = (url: string, mode: boolean | null | string) => fastify.inject({ method: "PUT", url, payload: { mode } });
    expect((await fastify.inject({ method: "GET", url: system })).json()).toMatchObject({ mode: false, readOnly: false });
    expect((await change(system, null)).statusCode).toBe(400);
    expect((await change(group, "false")).statusCode).toBe(400);
    expect((await change(group, true)).statusCode).toBe(200);
    const inherited = { enabled: true, source: { layer: "group", groupPath: "org" } };
    expect((await change(project, false)).json()).toMatchObject({ mode: false, inherited,
      effective: { enabled: false, source: { layer: "project", projectId: 7 } } });
    expect((await change(project, null)).json()).toMatchObject({ mode: null, effective: inherited });
    const { decideReviewVisualVerification } = await import("../apps/server/src/review-visual-verification.ts");
    const decide = () => decideReviewVisualVerification(store, { id: 7, pathWithNamespace: "org/sub/app" });
    expect(await decide()).toMatchObject(inherited);
    await store.updateGroupSettings("org/sub", { reviewVisualVerification: false });
    expect(await decide()).toMatchObject({ enabled: false, source: { layer: "group", groupPath: "org/sub" } });
    await store.updateGroupSettings("org/sub", { reviewVisualVerification: null });
    await change(group, null);
    await change(system, true);
    expect(await decide()).toMatchObject({ enabled: true, source: { layer: "system" } });
  });

  it("checks scope access before writes", async () => {
    const { fastify } = await app({ access: REPORTER });
    for (const url of [system, group, project]) {
      expect((await fastify.inject({ method: "PUT", url, payload: { mode: true } })).statusCode).toBe(403);
    }
  });
});

it("inherits the entire trigger set and matches plain strings and whole labels", async () => {
  const store = new InMemoryStore();
  const { fastify } = await app({ store, ...SYSTEM_MANAGER });
  const { matchVisualVerification, decideReviewVisualVerification } = await import("../apps/server/src/review-visual-verification.ts");
  const decide = () => decideReviewVisualVerification(store, { id: 7, pathWithNamespace: "org/app" });
  const empty = (await decide()).rules;
  expect(matchVisualVerification(empty, { isMergeRequest: true, prompt: "browser" })).toBeUndefined();
  const rules = { all: false, promptKeywords: ["a.*"], mrKeywords: ["button"], mrLabels: ["UI"], issueLabels: ["UX"] };
  const group = "/api/groups/org/review-visual-verification";
  const project = "/api/projects/7/review-visual-verification?path=org/app";
  const change = (url: string, mode: boolean | null, custom?: unknown) =>
    fastify.inject({ method: "PUT", url, payload: { mode, rules: custom } });
  expect((await change(group, true, { ...rules, mrLabels: [" "] })).statusCode).toBe(400);
  expect((await change(group, true, rules)).statusCode).toBe(200);
  expect((await decide()).rules).toEqual(rules);
  expect((await change(project, false, empty)).json()).toMatchObject({ effectiveRules: empty, inheritedRules: rules });
  expect((await change(project, null)).json()).toMatchObject({ mode: null, rules: null, effectiveRules: rules });
  expect(matchVisualVerification(rules, { isMergeRequest: true, prompt: "abc", mrLabels: ["build-ui"] })).toBeUndefined();
  expect(matchVisualVerification(rules, { isMergeRequest: true, prompt: "test A.*" })).toBe("promptKeywords");
  expect(matchVisualVerification(rules, { isMergeRequest: true, mrDescription: "Buttons" })).toBe("mrKeywords");
  expect(matchVisualVerification(rules, { isMergeRequest: true, mrLabels: ["ui"] })).toBe("mrLabels");
  expect(matchVisualVerification(rules, { isMergeRequest: true, issueLabels: ["ux"] })).toBe("issueLabels");
  expect(matchVisualVerification({ ...empty, all: true }, { isMergeRequest: true })).toBe("all");
  expect(matchVisualVerification({ ...rules, all: true }, { isMergeRequest: false })).toBeUndefined();
  expect(matchVisualVerification({ ...rules, all: true }, { isMergeRequest: false, issueLabels: ["UX"] })).toBe("issueLabels");
});
