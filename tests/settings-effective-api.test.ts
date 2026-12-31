import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";

import { DEFAULT_REVIEW_VIEW_CONFIG } from "../apps/server/src/config.ts";
import { setOauthUser, type AuthenticatedGitLabUser } from "../apps/server/src/http/gitlab-user-auth.ts";
import { reviewViewEffectiveSettings } from "../apps/server/src/modules/review-view/http/settings.ts";
import { PROJECT_PATH_LOOKUP_TIMEOUT_MS, registerSettingsEffectiveRoutes, type SettingsEffectiveRoutesDeps } from "../apps/server/src/http/settings-effective.ts";
import { settingsRegistry } from "../apps/server/src/settings/catalog.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";

/** GET /api/projects/:projectId/settings/effective: access, the fields it may return, and where each value comes from. */

const DEVELOPER = 30;
const REPORTER = 20;
const ACCESS_TOKEN = "oauth-access-token-must-not-leak";

interface Options {
  oauth?: boolean;
  /** null: signed out. */
  user?: Partial<AuthenticatedGitLabUser> | null;
  access?: number | "unavailable";
  managers?: string[];
  store?: InMemoryStore;
  resolveScopeCredential?: (...args: never[]) => Promise<unknown>;
  projectPath?: (...args: never[]) => Promise<string>;
  verifiedPath?: string;
  addonReviewBackend?: SettingsEffectiveRoutesDeps["addonReviewBackend"];
}

async function app(options: Options = {}) {
  const store = options.store ?? new InMemoryStore();
  const oauth = options.oauth ?? true;
  const projectAccessWithPath = vi.fn(async () => ({
    level: options.access ?? DEVELOPER, path: options.verifiedPath ?? "org/team/app",
  }));
  const fastify = Fastify();
  fastify.addHook("preHandler", async (request) => {
    if (oauth && options.user !== null) {
      setOauthUser(request, { id: 42, username: "alice", name: "Alice", accessToken: ACCESS_TOKEN, scopes: ["api"], ...(options.user ?? {}) } as AuthenticatedGitLabUser);
    }
  });
  const config = {
    gitlabUrl: "https://gitlab.example",
    reviewView: { ...DEFAULT_REVIEW_VIEW_CONFIG },
    defaultAgent: "codex" as const,
    agentAuthManagerUsers: options.managers ?? ["root"],
    ...(options.addonReviewBackend ? { codingAgentAddons: [{ id: "addon-ink" as const, displayName: "Ink", login: ["json" as const],
      image: "example.org/ink@sha256:" + "a".repeat(64) }] } : {}),
  };
  registerSettingsEffectiveRoutes(fastify, {
    store,
    config,
    userAuth: { enabled: oauth, projectAccessWithPath },
    moduleSettings: [reviewViewEffectiveSettings({ store, config })],
    addonReviewBackend: options.addonReviewBackend,
    ...(options.resolveScopeCredential ? { resolveScopeCredential: options.resolveScopeCredential as never } : {}),
    ...(options.projectPath ? { projectPath: options.projectPath as never } : {}),
  });
  await fastify.ready();
  return { fastify, store, projectAccessWithPath };
}

const get = (fastify: Awaited<ReturnType<typeof app>>["fastify"], projectId = "7") =>
  fastify.inject({ method: "GET", url: `/api/projects/${projectId}/settings/effective` });

async function seededStore(): Promise<InMemoryStore> {
  const store = new InMemoryStore();
  await store.createTask({ trigger: "MR_ASSIGNED_REVIEW", project: { id: 7, pathWithNamespace: "org/team/app" }, agent: "codex", payload: {} } as never);
  await store.updateGroupSettings("org", { reviewViewMode: "on", promptLanguage: "none" });
  await store.updateSystemSettings({ promptLanguage: "zh-CN" });
  await store.upsertRunPreference({ scopeKind: "project", scopeRef: "7" }, { defaultAgent: "claude" });
  await store.updateProfileSettings({ scopeKind: "project", scopeRef: "7" }, { injectMaxRules: 12 });
  return store;
}

describe("access", () => {
  it("needs a GitLab login when OAuth is on", async () => {
    const { fastify } = await app({ user: null });
    const response = await get(fastify);
    expect(response.statusCode).toBe(401);
    expect(response.json().code).toBe("unauthorized");
  });

  it("needs Developer on the project, asking GitLab about the project in the URL", async () => {
    const { fastify, projectAccessWithPath } = await app({ access: REPORTER });
    const response = await get(fastify);
    expect(response.statusCode).toBe(403);
    expect(response.json().code).toBe("forbidden");
    expect(projectAccessWithPath).toHaveBeenCalledWith(expect.objectContaining({ username: "alice" }), "7");
  });

  it("answers 503 when GitLab cannot say, rather than guessing", async () => {
    const { fastify } = await app({ access: "unavailable" });
    expect((await get(fastify)).statusCode).toBe(503);
  });

  it("lets a Developer read, and a system manager without asking GitLab", async () => {
    expect((await get((await app()).fastify)).statusCode).toBe(200);
    const manager = await app({ access: REPORTER, managers: ["alice"], user: { scopes: ["api", "write_repository"] } });
    expect((await get(manager.fastify)).statusCode).toBe(200);
    expect(manager.projectAccessWithPath).not.toHaveBeenCalled();
  });

  it("is open on a deployment without OAuth, like the other settings routes", async () => {
    const { fastify, projectAccessWithPath } = await app({ oauth: false });
    expect((await get(fastify)).statusCode).toBe(200);
    expect(projectAccessWithPath).not.toHaveBeenCalled();
  });

  it("rejects a project id that is not a positive integer", async () => {
    const { fastify } = await app();
    expect((await get(fastify, "0")).statusCode).toBe(400);
    expect((await get(fastify, "abc")).statusCode).toBe(400);
  });
});

describe("response", () => {
  it("exposes the selected addon review route only for a known, authorized project", async () => {
    const addonReviewBackend = vi.fn(() => "substrate" as const);
    const store = await seededStore();
    const denied = await app({ store, addonReviewBackend, access: REPORTER });
    expect((await get(denied.fastify)).statusCode).toBe(403);
    const { fastify, projectAccessWithPath } = await app({ store, addonReviewBackend });
    projectAccessWithPath.mockResolvedValueOnce({ level: DEVELOPER, path: "" });
    expect((await get(fastify, "8")).json()).not.toHaveProperty("addonReviewBackend");
    expect(addonReviewBackend).not.toHaveBeenCalled();
    const result = await get(fastify);
    expect(result.json().addonReviewBackend).toBe("substrate");
    expect(addonReviewBackend).toHaveBeenCalledWith({ id: 7, pathWithNamespace: "org/team/app" });
    expect(result.body).not.toContain("sha256:");
  });

  it("returns only the whitelisted fields, no internal setting and no credential material", async () => {
    const { fastify } = await app({ store: await seededStore() });
    const response = await get(fastify);
    const body = response.json();
    expect(Object.keys(body).sort()).toEqual(["projectId", "projectPath", "projectPathSource", "settings", "unresolved"]);
    for (const setting of body.settings) {
      expect(Object.keys(setting).sort()).toEqual(["effect", "key", "owner", "source", "value", "visibility"]);
      expect(["basic", "advanced"]).toContain(setting.visibility);
      expect(settingsRegistry.get(setting.key)?.layer).not.toBe("deployment");
    }
    for (const entry of body.unresolved) expect(Object.keys(entry).sort()).toEqual(["key", "reason"]);
    expect(body.unresolved.map((entry: { key: string }) => entry.key)).toContain("credential.binding");
    expect(body.settings.map((setting: { key: string }) => setting.key)).not.toContain("credential.binding");
    expect(response.body).not.toContain(ACCESS_TOKEN);
  });

  it("lists every project-reaching console setting once, resolved or not", async () => {
    const { fastify } = await app();
    const body = (await get(fastify)).json();
    const listed = [...body.settings, ...body.unresolved].map((entry: { key: string }) => entry.key).sort();
    const expected = settingsRegistry.all
      .filter((setting) => setting.visibility !== "internal" && setting.scopes.includes("project"))
      .map((setting) => setting.key)
      .sort();
    expect(listed).toEqual(expected);
  });

  it("says which layer each value comes from", async () => {
    const { fastify } = await app({ store: await seededStore() });
    const body = (await get(fastify)).json();
    const byKey = new Map(body.settings.map((setting: { key: string }) => [setting.key, setting]));
    expect(body.projectPath).toBe("org/team/app");
    expect(byKey.get("reviewView.mode")).toMatchObject({ value: true, source: { layer: "group", groupPath: "org" } });
    expect(byKey.get("runPreference.defaultAgent")).toMatchObject({ value: "claude", source: { layer: "project" } });
    expect(byKey.get("runPreference.promptLanguage")).toMatchObject({ value: "none", source: { layer: "group", groupPath: "org" } });
    expect(byKey.get("profile.injectMaxRules")).toMatchObject({ value: 12, source: { layer: "project" } });
    expect(byKey.get("profile.harvestEnabled")).toMatchObject({ value: false, source: { layer: "default" } });
  });

  it("resolves browser and language sources independently when overrides are cleared", async () => {
    const { fastify, store } = await app();
    const check = async (language: string, source: string, enabled: boolean, browserSource: string) => {
      const settings = (await get(fastify)).json().settings;
      expect(settings).toEqual(expect.arrayContaining([
        expect.objectContaining({ key: "runPreference.promptLanguage", value: language, source: expect.objectContaining({ layer: source }) }),
        expect.objectContaining({ key: "review.visualVerification", value: enabled, source: expect.objectContaining({ layer: browserSource }) }),
      ]));
    };
    await check("none", "default", false, "system");
    await store.updateSystemSettings({ promptLanguage: "zh-CN", reviewVisualVerification: true });
    await check("zh-CN", "system", true, "system");
    await store.updateGroupSettings("org", { promptLanguage: "en", reviewVisualVerification: false });
    await store.updateProjectSettings(7, { promptLanguage: "none" });
    await check("none", "project", false, "group");
    await store.updateProjectSettings(7, { promptLanguage: null, reviewVisualVerification: true });
    await check("en", "group", true, "project");
    await store.updateProjectSettings(7, { reviewVisualVerification: null });
    await check("en", "group", false, "group");
  });

  it("does not consult group layers without OAuth or a recorded project path", async () => {
    const store = new InMemoryStore();
    await store.updateGroupSettings("org", { reviewViewMode: "on" });
    const { fastify } = await app({ store, oauth: false });
    const body = (await get(fastify)).json();
    expect(body.projectPath).toBeNull();
    expect(body.settings.find((setting: { key: string }) => setting.key === "reviewView.mode")).toMatchObject({
      value: false,
      source: { layer: "system" },
    });
  });

  it("gives model and effort each their own layer when they come from different ones", async () => {
    const store = await seededStore();
    await store.upsertRunPreference({ scopeKind: "system" }, { perAgent: { claude: { model: "claude-model-a" } } });
    await store.upsertRunPreference({ scopeKind: "project", scopeRef: "7" }, { perAgent: { claude: { effort: "high" } } });
    const { fastify } = await app({ store });
    const body = (await get(fastify)).json();
    expect(body.settings.find((setting: { key: string }) => setting.key === "runPreference.perAgent")).toMatchObject({
      value: {
        model: { value: "claude-model-a", source: { layer: "system" } },
        effort: { value: "high", source: { layer: "project" } },
      },
      source: { layer: "project" },
    });
  });

  it("takes the deeper group as the entry's source when model and effort come from two groups", async () => {
    const store = await seededStore();
    await store.upsertRunPreference({ scopeKind: "group", scopeRef: "org" }, { perAgent: { claude: { model: "claude-model-a" } } });
    await store.upsertRunPreference({ scopeKind: "group", scopeRef: "org/team" }, { perAgent: { claude: { effort: "high" } } });
    const { fastify } = await app({ store });
    const body = (await get(fastify)).json();
    expect(body.settings.find((setting: { key: string }) => setting.key === "runPreference.perAgent")).toMatchObject({
      value: {
        model: { source: { layer: "group", groupPath: "org" } },
        effort: { source: { layer: "group", groupPath: "org/team" } },
      },
      source: { layer: "group", groupPath: "org/team" },
    });
  });

  it("names the project as the ignore rules' source when it only cancels an inherited rule", async () => {
    const store = await seededStore();
    const match = { kind: "glob" as const, pattern: "dist/**" };
    await store.updateSystemSettings({ reviewViewIgnoreRules: [{ match, action: "ignore" }] });
    await store.updateProjectSettings(7, { reviewViewIgnoreRules: [{ match, action: "off" }] });
    const { fastify } = await app({ store });
    const body = (await get(fastify)).json();
    expect(body.settings.find((setting: { key: string }) => setting.key === "reviewView.ignoreRules")).toMatchObject({ value: [], source: { layer: "project" } });
  });

  it("reports the generation timing's layer", async () => {
    const store = await seededStore();
    await store.updateGroupSettings("org/team", { reviewViewTiming: "immediate" });
    const { fastify } = await app({ store });
    const body = (await get(fastify)).json();
    expect(body.settings.find((setting: { key: string }) => setting.key === "reviewView.timing")).toMatchObject({
      value: "immediate",
      source: { layer: "group", groupPath: "org/team" },
    });
  });

  it("reads a profile value still at its default as the default, though the project saved another one", async () => {
    const { fastify } = await app({ store: await seededStore() });
    const body = (await get(fastify)).json();
    const byKey = new Map(body.settings.map((setting: { key: string }) => [setting.key, setting]));
    expect(byKey.get("profile.injectMaxRules")).toMatchObject({ source: { layer: "project" } });
    expect(byKey.get("profile.injectTokenBudget")).toMatchObject({ source: { layer: "default" } });
  });
});

describe("credential source (credential.binding)", () => {
  const winning = {
    ok: true,
    credentialId: "cred-group",
    bindingId: "bind-group",
    ownerGitlabUserId: 9,
    ownerUsername: "owner-name-must-not-leak",
    label: "label-must-not-leak",
    method: "api_key",
    source: "group",
    layerRef: "org",
    exclusions: [{ bindingId: "bind-project", credentialId: "cred-project", targetKind: "project", targetRef: "7", reason: "owner_lost_access" }],
  };
  const binding = (body: { settings: Array<{ key: string }> }) => body.settings.find((setting) => setting.key === "credential.binding");

  it("resolves through the console's routing preview for the agent the next task uses", async () => {
    const resolveScopeCredential = vi.fn(async () => winning);
    const { fastify } = await app({ store: await seededStore(), resolveScopeCredential });
    const response = await get(fastify);
    const body = response.json();
    expect(resolveScopeCredential).toHaveBeenCalledWith("claude", { targetKind: "project", targetRef: "7" }, "org/team/app");
    expect(binding(body)).toEqual({
      key: "credential.binding",
      owner: "kernel.credential",
      visibility: "basic",
      effect: expect.any(String),
      value: {
        agent: "claude",
        status: "resolved",
        credentialId: "cred-group",
        bindingId: "bind-group",
        method: "api_key",
        skipped: [{ bindingId: "bind-project", credentialId: "cred-project", layer: "project", reason: "owner_lost_access" }],
      },
      source: { layer: "group", groupPath: "org" },
    });
    expect(body.unresolved.map((entry: { key: string }) => entry.key)).not.toContain("credential.binding");
    expect(response.body).not.toContain("owner-name-must-not-leak");
    expect(response.body).not.toContain("label-must-not-leak");
  });

  it("says why there is none, and that a failed check is not an answer", async () => {
    const none = await app({ store: await seededStore(), resolveScopeCredential: async () => ({ ok: false, reason: "no_binding", retryable: false, exclusions: [] }) });
    expect(binding((await get(none.fastify)).json())).toMatchObject({ value: { status: "none", reason: "no_binding" }, source: { layer: "default" } });
    const failing = await app({ store: await seededStore(), resolveScopeCredential: async () => { throw new Error("gitlab down"); } });
    expect(binding((await get(failing.fastify)).json())).toMatchObject({ value: { status: "unavailable", reason: "access_check_unavailable" } });
  });

  it("stays unresolved without OAuth or a recorded project path", async () => {
    const resolveScopeCredential = vi.fn(async () => winning);
    const { fastify } = await app({ resolveScopeCredential, oauth: false });
    const body = (await get(fastify)).json();
    expect(resolveScopeCredential).not.toHaveBeenCalled();
    expect(body.unresolved).toContainEqual({ key: "credential.binding", reason: "取不到项目路径（没有任务记录过，也没能向 GitLab 查到），群组层无从判断" });
  });
});

describe("slot skills (skills.roles / skills.extra)", () => {
  it("gives each slot the layer that decided it, and extras the nearest layer that wrote one", async () => {
    const store = await seededStore();
    await store.putSkillBinding({ scopeKind: "system" }, {
      roles: { review: { skill: "pkg:system-review" }, fix: { skill: "pkg:fix", incarnation: "incarnation-must-not-leak" } },
      extraSkills: [{ skill: "pkg:extra" }],
    });
    await store.putSkillBinding({ scopeKind: "group", scopeRef: "org" }, { roles: { review: { text: "org methodology" } }, extraSkills: [] });
    await store.putSkillBinding({ scopeKind: "project", scopeRef: "7" }, { roles: {}, extraSkills: [{ remove: "pkg:extra" }] });
    const { fastify } = await app({ store });
    const response = await get(fastify);
    const byKey = new Map(response.json().settings.map((setting: { key: string }) => [setting.key, setting]));
    expect(byKey.get("skills.roles")).toMatchObject({
      value: {
        review: { value: { text: "org methodology" }, source: { layer: "group", groupPath: "org" } },
        fix: { value: { skill: "pkg:fix" }, source: { layer: "system" } },
      },
      source: { layer: "group", groupPath: "org" },
    });
    expect(byKey.get("skills.extra")).toMatchObject({ value: [], source: { layer: "project" } });
    expect(response.body).not.toContain("incarnation-must-not-leak");
    expect(response.json().unresolved.map((entry: { key: string }) => entry.key)).not.toContain("skills.roles");
  });

  it("falls back to the default with no binding anywhere", async () => {
    const { fastify } = await app({ store: await seededStore() });
    const byKey = new Map((await get(fastify)).json().settings.map((setting: { key: string }) => [setting.key, setting]));
    expect(byKey.get("skills.roles")).toMatchObject({ value: {}, source: { layer: "default" } });
    expect(byKey.get("skills.extra")).toMatchObject({ value: [], source: { layer: "default" } });
  });

  it("lists a slot a nearer layer set to null with that layer, since it cut the inheritance", async () => {
    const store = await seededStore();
    await store.putSkillBinding({ scopeKind: "system" }, { roles: { review: { skill: "pkg:system-review" } }, extraSkills: [] });
    await store.putSkillBinding({ scopeKind: "project", scopeRef: "7" }, { roles: { review: null }, extraSkills: [] });
    const { fastify } = await app({ store });
    const byKey = new Map((await get(fastify)).json().settings.map((setting: { key: string }) => [setting.key, setting]));
    expect(byKey.get("skills.roles")).toMatchObject({
      value: { review: { value: null, source: { layer: "project" } } },
      source: { layer: "project" },
    });
  });

  it("marks a bound skill whose package is delisted, missing or never synced as unavailable, as the task resolver would skip it", async () => {
    const store = await seededStore();
    await store.createSkillSource({ name: "live", owner: "alice", kind: "git", location: "https://example.test/live.git" } as never);
    await store.updateSkillSource("live", { currentSha: "a".repeat(40) } as never);
    await store.createSkillSource({ name: "gone", owner: "alice", kind: "git", location: "https://example.test/gone.git" } as never);
    await store.updateSkillSource("gone", { status: "delisted", currentSha: "b".repeat(40) } as never);
    await store.createSkillSource({ name: "fresh", owner: "alice", kind: "git", location: "https://example.test/fresh.git" } as never);
    await store.putSkillBinding({ scopeKind: "system" }, {
      roles: { review: { skill: "live:review" }, fix: { skill: "gone:fix" }, plan: { skill: "nowhere:plan" } },
      extraSkills: [{ skill: "fresh:extra" }],
    });
    const { fastify } = await app({ store });
    const byKey = new Map((await get(fastify)).json().settings.map((setting: { key: string }) => [setting.key, setting]));
    expect(byKey.get("skills.roles")).toMatchObject({
      value: {
        review: { value: { skill: "live:review", status: "ok" } },
        fix: { value: { skill: "gone:fix", status: "unavailable", problem: "技能包已被管理员下架" } },
        plan: { value: { skill: "nowhere:plan", status: "unavailable", problem: "技能包不存在或已删除" } },
      },
    });
    expect(byKey.get("skills.extra")).toMatchObject({ value: [{ skill: "fresh:extra", status: "unavailable", problem: "技能包还没有同步过" }] });
  });
});

describe("project ancestry", () => {
  const manager = { managers: ["alice"], user: { scopes: ["api", "write_repository"] } };
  const groupOn = async () => {
    const store = new InMemoryStore();
    await store.updateGroupSettings("org", { reviewViewMode: "on" });
    return store;
  };
  const reviewView = (body: { settings: Array<{ key: string }> }) => body.settings.find((setting) => setting.key === "reviewView.mode");

  it("asks GitLab with the caller's token, and consults the group layers it names", async () => {
    const projectPath = vi.fn(async () => "org/team/app");
    const { fastify } = await app({ store: await groupOn(), projectPath, ...manager });
    const body = (await get(fastify)).json();
    expect(projectPath).toHaveBeenCalledWith(expect.objectContaining({ username: "alice", accessToken: ACCESS_TOKEN }), "7", expect.any(AbortSignal));
    expect(body).toMatchObject({ projectPath: "org/team/app", projectPathSource: "gitlab" });
    expect(reviewView(body)).toMatchObject({ value: true, source: { layer: "group", groupPath: "org" } });
  });

  it("reads member settings and credential routing through the current group after a transfer", async () => {
    const store = await seededStore();
    await store.updateGroupSettings("org/team", { reviewViewIgnoreRules: [
      { match: { kind: "glob", pattern: "dist/**" }, action: "ignore", note: "Old group note" },
    ] });
    const resolveScopeCredential = vi.fn(async () => ({ ok: false, reason: "no_binding", retryable: false, exclusions: [] }));
    const member = await app({ store, verifiedPath: "elsewhere/app", resolveScopeCredential });
    const response = await get(member.fastify);
    expect(response.json()).toMatchObject({ projectPath: "elsewhere/app", projectPathSource: "gitlab" });
    expect(response.body).not.toContain("Old group note");
    expect(resolveScopeCredential).toHaveBeenCalledWith("claude", { targetKind: "project", targetRef: "7" }, "elsewhere/app");
    expect(member.projectAccessWithPath).toHaveBeenCalledTimes(1);
    member.projectAccessWithPath.mockResolvedValueOnce({ level: "unavailable", path: "" });
    expect((await get(member.fastify)).statusCode).toBe(503);
    expect(resolveScopeCredential).toHaveBeenCalledTimes(1);
  });

  it("still lets a manager use the recorded path without a GitLab membership check", async () => {
    const projectPath = vi.fn(async () => "elsewhere/app");
    const { fastify } = await app({ store: await seededStore(), projectPath, ...manager });
    expect((await get(fastify)).json()).toMatchObject({ projectPath: "org/team/app", projectPathSource: "task" });
    expect(projectPath).not.toHaveBeenCalled();
  });

  it("answers without the group layers when GitLab fails, or is too slow", async () => {
    const failing = await app({ store: await groupOn(), projectPath: async () => { throw new Error("gitlab down"); }, ...manager });
    const failed = (await get(failing.fastify)).json();
    expect(failed).toMatchObject({ projectPath: null, projectPathSource: null });
    expect(reviewView(failed)).toMatchObject({ value: false, source: { layer: "system" } });

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let signal: AbortSignal | undefined;
      const slow = await app({
        ...manager,
        store: await groupOn(),
        projectPath: ((_user: unknown, _projectId: string, given: AbortSignal) => { signal = given; return new Promise<string>(() => undefined); }) as never,
      });
      const pending = get(slow.fastify);
      await vi.advanceTimersByTimeAsync(PROJECT_PATH_LOOKUP_TIMEOUT_MS);
      expect((await pending).json()).toMatchObject({ projectPath: null, projectPathSource: null });
      // The GitLab request itself is cancelled, not left to the client's own timeout.
      expect(signal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not ask GitLab on a deployment without OAuth, which has no caller token", async () => {
    const projectPath = vi.fn(async () => "org/team/app");
    const { fastify } = await app({ oauth: false, projectPath });
    expect((await get(fastify)).json()).toMatchObject({ projectPath: null, projectPathSource: null });
    expect(projectPath).not.toHaveBeenCalled();
  });
});
