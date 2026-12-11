import Fastify, { type FastifyInstance } from "fastify";
import { GitLabRequestError, type GitLabProject } from "../packages/gitlab/src/index.ts";
import { describe, expect, it, vi } from "vitest";

import { setOauthUser, type AuthenticatedGitLabUser } from "../apps/server/src/http/gitlab-user-auth.ts";
import { registerProjectProfileRoutes, type ProjectProfileRoutesDeps } from "../apps/server/src/modules/project-profile/http/project-profile.ts";
import { SYSTEM_MANAGER_AUDIT_DETAIL } from "../apps/server/src/modules/review-view/http/settings.ts";
import { taskEnqueuePort } from "../apps/server/src/module-ports.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";

/** docs/design/project-profile-design.md §2.1 / §6.1: the profile API and its access gates. */

const MAINTAINER = 40;
const DEVELOPER = 30;
const REPORTER = 20;
const GUEST = 10;

interface Options {
  oauth?: boolean;
  user?: Partial<AuthenticatedGitLabUser> | null;
  access?: number | "unavailable";
  managers?: string[];
  store?: InMemoryStore;
  gitlab?: ProjectProfileRoutesDeps["gitlab"];
  viewerGitLab?: ProjectProfileRoutesDeps["viewerGitLab"];
  /** Queues a task; wrapped in the module task port as the module passes it (phase 2 2.0 E2b-1). */
  enqueueTask?: (taskId: string) => Promise<void>;
  now?: () => Date;
}

async function app(options: Options = {}) {
  const store = options.store ?? new InMemoryStore();
  const oauth = options.oauth ?? true;
  const projectAccessLevel = vi.fn(async () => options.access ?? MAINTAINER);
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
  registerProjectProfileRoutes(fastify, {
    store,
    config: { gitlabUrl: "https://gitlab.example", agentAuthManagerUsers: options.managers ?? ["root"], defaultAgent: "codex" },
    userAuth: { enabled: oauth, projectAccessLevel } as never,
    ...(options.gitlab ? { gitlab: options.gitlab } : {}),
    ...(options.viewerGitLab ? { viewerGitLab: options.viewerGitLab } : {}),
    ...(options.enqueueTask ? { tasks: taskEnqueuePort({ store, enqueue: options.enqueueTask }) } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
  await fastify.ready();
  return { fastify, store, projectAccessLevel };
}

describe("repository conventions", () => {
  const url = "/api/projects/7/profile/repository-conventions";
  const sha = "a".repeat(40);
  const asText = (text: string) => ({
    body: new Response(text).body, contentType: "text/plain",
  });

  it("reads standard files on one default-branch commit as the Reporter", async () => {
    const getProject = vi.fn(async () => ({ id: 7, default_branch: "develop" }) as GitLabProject);
    const getBranchHeadSha = vi.fn(async () => sha);
    const downloadProjectFileRaw = vi.fn(async (_project: number | string, path: string, _commit: string) => {
      if (path === "CLAUDE.md") throw new GitLabRequestError(404, "File not found");
      return asText("# 项目约定");
    });
    const viewerGitLab = vi.fn(() => ({ getProject, getBranchHeadSha, downloadProjectFileRaw }));
    const { fastify, store } = await app({ viewerGitLab, access: REPORTER });
    try {
      const response = await fastify.inject({ method: "GET", url });
      expect(response.statusCode).toBe(200);
      expect(response.headers["cache-control"]).toBe("private, no-store");
      expect(viewerGitLab).toHaveBeenCalledWith(expect.objectContaining({ username: "alice" }));
      expect(getBranchHeadSha).toHaveBeenCalledWith("7", "develop");
      expect(downloadProjectFileRaw.mock.calls).toEqual([["7", "AGENTS.md", sha], ["7", "CLAUDE.md", sha]]);
      expect(response.json()).toEqual({
        branch: "develop", commit: sha, files: [
          { path: "AGENTS.md", state: "available", text: "# 项目约定" },
          { path: "CLAUDE.md", state: "missing" },
        ],
      });
      expect((await fastify.inject({ method: "PUT", url, payload: { text: "changed" } })).statusCode).toBe(404);
      expect(await store.listAuditEvents({ projectId: 7 })).toEqual([]);
    } finally {
      await fastify.close();
    }
  });

  it("blocks a Guest before reading and reports invalid and unavailable files separately", async () => {
    const viewerGitLab = vi.fn(() => ({
      getProject: async () => ({ id: 7, default_branch: "main" }) as GitLabProject,
      getBranchHeadSha: async () => sha,
      downloadProjectFileRaw: async (_project: number | string, path: string) => {
        if (path === "CLAUDE.md") throw new GitLabRequestError(503, "Private upstream error");
        return { body: new Response(Uint8Array.of(0xc3, 0x28)).body, contentType: "application/octet-stream" };
      },
    }));
    const denied = await app({ viewerGitLab, access: GUEST });
    const allowed = await app({ viewerGitLab, access: MAINTAINER });
    try {
      expect((await denied.fastify.inject({ method: "GET", url })).statusCode).toBe(403);
      expect(viewerGitLab).not.toHaveBeenCalled();
      const response = await allowed.fastify.inject({ method: "GET", url });
      expect(response.json().files).toEqual([
        { path: "AGENTS.md", state: "invalid" },
        { path: "CLAUDE.md", state: "unavailable" },
      ]);
      expect(response.body).not.toContain("Private upstream error");
    } finally {
      await Promise.all([denied.fastify.close(), allowed.fastify.close()]);
    }
  });
});

const RULE = {
  title: "金额字段一律用 Decimal 字符串传输",
  body: "接口层表示金额的字段必须是 string。",
  category: "correctness",
  strength: "must",
  pathGlobs: ["src/api/**"],
  languages: ["ts"],
  examples: { bad: "amount: number" },
};

const create = (fastify: FastifyInstance, payload: unknown = RULE) =>
  fastify.inject({ method: "POST", url: "/api/projects/7/profile/rules", payload: payload as object });

describe("project profile API", () => {
  it("only exposes retained successful review writeback to project readers", async () => {
    const allowed = await app({ access: REPORTER });
    const { fastify, store } = allowed;
    const denied = await app({ access: GUEST, store });
    const profile = "/api/projects/7/profile";
    const seed = (projectId: number, iid: number) => store.createTask({
      trigger: "MR_ASSIGNED_REVIEW",
      project: { id: projectId, pathWithNamespace: `sample/project-${projectId}` },
      mergeRequest: { iid, title: "Review", sourceBranch: "feature", targetBranch: "main" },
      agent: "codex", payload: {},
    });
    try {
      const successfulElsewhere = await seed(8, 41);
      const failedHere = await seed(7, 42);
      const readyHere = await seed(7, 43);
      await store.updateTask(successfulElsewhere.id, { status: "COMPLETED", reportStatus: "REPORTED" });
      await store.updateTask(failedHere.id, { status: "FAILED", reportStatus: "REPORTED" });
      await store.updateTask(readyHere.id, { status: "COMPLETED", reportStatus: "PENDING" });
      expect((await fastify.inject(profile)).json()).toMatchObject({ hasRetainedReportedReview: false });

      await store.updateTask(readyHere.id, { status: "COMPLETED", reportStatus: "REPORTED" });
      const published = await fastify.inject(profile);
      expect(published.statusCode).toBe(200);
      expect(published.json()).toMatchObject({ hasRetainedReportedReview: true });
      expect(published.body).not.toContain(readyHere.id);
      expect((await denied.fastify.inject(profile)).statusCode).toBe(403);
    } finally {
      await Promise.all([fastify.close(), denied.fastify.close()]);
    }
  });

  it("lets a Maintainer create an active rule, reads it back with the caller's role, and audits it", async () => {
    const { fastify, store } = await app();
    const created = await create(fastify);
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({
      seq: 1,
      status: "active",
      origin: "manual",
      createdByUsername: "alice",
      confirmedByUsername: "alice",
      triggers: ["review", "fix"],
    });

    const profile = await fastify.inject({ method: "GET", url: "/api/projects/7/profile" });
    expect(profile.statusCode).toBe(200);
    expect(profile.json()).toMatchObject({
      scopeKind: "project",
      scopeRef: "7",
      projectId: 7,
      role: "maintainer",
      settings: { injectTokenBudget: 1500, injectMaxRules: 20, citeFooter: true },
      rules: [{ seq: 1, title: RULE.title }],
    });
    const [audit] = await store.listAuditEvents({ projectId: 7 });
    expect(audit).toMatchObject({ action: "profile_rule_create", source: "console", result: "P-1 active", detail: RULE.title });
  });

  it("turns a Developer's new rule into a candidate a Maintainer confirms", async () => {
    const store = new InMemoryStore();
    const developer = await app({ store, access: DEVELOPER, user: { username: "wang.lei" } });
    const proposed = await create(developer.fastify);
    expect(proposed.statusCode).toBe(201);
    expect(proposed.json()).toMatchObject({ status: "candidate", createdByUsername: "wang.lei" });
    expect(proposed.json().confirmedAt).toBeUndefined();
    expect((await developer.fastify.inject({ method: "GET", url: "/api/projects/7/profile" })).json().role).toBe("developer");

    const denied = await developer.fastify.inject({ method: "POST", url: "/api/projects/7/profile/rules/1/actions", payload: { action: "confirm", version: 1 } });
    expect(denied.statusCode).toBe(403);
    expect(denied.json().error).toBe("需要该项目的 Maintainer 及以上权限");

    const maintainer = await app({ store });
    const confirmed = await maintainer.fastify.inject({ method: "POST", url: "/api/projects/7/profile/rules/1/actions", payload: { action: "confirm", version: 1 } });
    expect(confirmed.statusCode).toBe(200);
    expect(confirmed.json()).toMatchObject({ status: "active", confirmedByUsername: "alice", createdByUsername: "wang.lei" });
    const again = await maintainer.fastify.inject({ method: "POST", url: "/api/projects/7/profile/rules/1/actions", payload: { action: "confirm", version: 1 } });
    expect(again.statusCode).toBe(409);
  });

  it("lets a Reporter read but not propose; refuses a guest and a signed-out caller", async () => {
    const store = new InMemoryStore();
    await create((await app({ store })).fastify);
    const reporter = await app({ store, access: REPORTER });
    expect((await reporter.fastify.inject({ method: "GET", url: "/api/projects/7/profile" })).json()).toMatchObject({ role: "reporter", rules: [{ seq: 1 }] });
    const proposal = await create(reporter.fastify);
    expect(proposal.statusCode).toBe(403);
    expect(proposal.json().error).toBe("需要该项目的 Developer 及以上权限");

    expect((await (await app({ store, access: GUEST })).fastify.inject({ method: "GET", url: "/api/projects/7/profile" })).statusCode).toBe(403);
    expect((await (await app({ store, user: null })).fastify.inject({ method: "GET", url: "/api/projects/7/profile" })).statusCode).toBe(401);
    expect((await (await app({ store, access: "unavailable" })).fastify.inject({ method: "GET", url: "/api/projects/7/profile" })).statusCode).toBe(503);
  });

  it("lets a system manager act on any project, flagged and audited", async () => {
    const { fastify, store, projectAccessLevel } = await app({ managers: ["alice"], user: { scopes: ["api", "write_repository"] }, access: GUEST });
    expect((await create(fastify)).json().status).toBe("active");
    expect((await fastify.inject({ method: "GET", url: "/api/projects/7/profile" })).json()).toMatchObject({ role: "maintainer", actingAsSystemManager: true });
    expect(projectAccessLevel).not.toHaveBeenCalled();
    expect((await store.listAuditEvents({ projectId: 7 }))[0]?.detail).toBe(SYSTEM_MANAGER_AUDIT_DETAIL);
  });

  it("runs open without OAuth", async () => {
    const { fastify } = await app({ oauth: false });
    expect((await create(fastify)).json().status).toBe("active");
  });

  it("edits a rule with the version it was read at, and refuses a stale one", async () => {
    const { fastify } = await app();
    await create(fastify);
    const edited = await fastify.inject({ method: "PUT", url: "/api/projects/7/profile/rules/1", payload: { ...RULE, body: "新的正文", version: 1 } });
    expect(edited.statusCode).toBe(200);
    expect(edited.json()).toMatchObject({ version: 2, body: "新的正文", status: "active" });

    const stale = await fastify.inject({ method: "PUT", url: "/api/projects/7/profile/rules/1", payload: { ...RULE, body: "再改", version: 1 } });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({ code: "conflict", rule: { version: 2, body: "新的正文" } });

    const missing = await fastify.inject({ method: "PUT", url: "/api/projects/7/profile/rules/9", payload: { ...RULE, version: 1 } });
    expect(missing.statusCode).toBe(404);
  });

  it("edits and confirms a candidate in one step", async () => {
    const store = new InMemoryStore();
    await create((await app({ store, access: DEVELOPER })).fastify);
    const { fastify } = await app({ store });
    const confirmed = await fastify.inject({ method: "PUT", url: "/api/projects/7/profile/rules/1", payload: { ...RULE, title: "改过的标题", version: 1, confirm: true } });
    expect(confirmed.json()).toMatchObject({ status: "active", title: "改过的标题", version: 2, confirmedByUsername: "alice" });
    expect((await store.listAuditEvents({ projectId: 7 })).map((event) => event.action)).toEqual(["profile_rule_create", "profile_rule_confirm"]);
  });

  it("validates bodies", async () => {
    const { fastify } = await app();
    const bad = await create(fastify, { ...RULE, category: "vibes" });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toContain("类别");
    expect((await create(fastify, { ...RULE, pathGlobs: ["src/"] })).statusCode).toBe(400);
    expect((await create(fastify, { ...RULE, extra: 1 })).statusCode).toBe(400);
    expect((await fastify.inject({ method: "PUT", url: "/api/projects/7/profile/rules/1", payload: { ...RULE } })).json().error).toBe("version 必须是正整数");
    expect((await fastify.inject({ method: "POST", url: "/api/projects/7/profile/rules/1/actions", payload: { action: "explode" } })).statusCode).toBe(400);
    expect((await fastify.inject({ method: "GET", url: "/api/projects/abc/profile" })).statusCode).toBe(400);
  });

  it("disables, enables, rejects with a note, restores and merges", async () => {
    const store = new InMemoryStore();
    const { fastify } = await app({ store });
    await create(fastify);
    const developer = (await app({ store, access: DEVELOPER })).fastify;
    await create(developer, { ...RULE, title: "金额不要用 number" });
    await create(developer, { ...RULE, title: "只适用于那个 MR" });
    const act = (seq: number, payload: object) => fastify.inject({ method: "POST", url: `/api/projects/7/profile/rules/${seq}/actions`, payload });

    expect((await act(1, { action: "disable", note: "已迁移 dayjs" })).json()).toMatchObject({ status: "disabled", statusNote: "已迁移 dayjs" });
    expect((await act(1, { action: "disable" })).statusCode).toBe(409);
    expect((await act(1, { action: "enable" })).json()).toMatchObject({ status: "active" });
    expect((await act(1, { action: "enable" })).json().statusNote).toBeUndefined();

    expect((await act(3, { action: "reject", note: "只适用于那个 MR" })).json()).toMatchObject({ status: "rejected", statusNote: "只适用于那个 MR" });
    expect((await act(3, { action: "restore" })).json()).toMatchObject({ status: "candidate" });

    const merged = await act(2, { action: "merge", intoSeq: 1 });
    expect(merged.statusCode).toBe(200);
    expect(merged.json()).toMatchObject({ from: { status: "rejected", mergedIntoSeq: 1 }, into: { seq: 1, status: "active" } });
    expect((await act(2, { action: "merge", intoSeq: 1 })).statusCode).toBe(409);
    expect((await act(3, { action: "merge", intoSeq: 3 })).statusCode).toBe(400);
    expect((await act(3, { action: "merge", intoSeq: 99 })).statusCode).toBe(404);
    expect((await store.listAuditEvents({ projectId: 7 })).map((event) => event.action)).toEqual(expect.arrayContaining([
      "profile_rule_disable", "profile_rule_enable", "profile_rule_reject", "profile_rule_restore", "profile_rule_merge",
    ]));
  });

  it("changes settings as a Maintainer only, within limits", async () => {
    const store = new InMemoryStore();
    const { fastify } = await app({ store });
    const saved = await fastify.inject({ method: "PUT", url: "/api/projects/7/profile/settings", payload: { injectTokenBudget: 800, citeFooter: false } });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({ injectTokenBudget: 800, injectMaxRules: 20, citeFooter: false });
    expect((await fastify.inject({ method: "PUT", url: "/api/projects/7/profile/settings", payload: { injectTokenBudget: 1 } })).statusCode).toBe(400);
    const developer = (await app({ store, access: DEVELOPER })).fastify;
    expect((await developer.inject({ method: "PUT", url: "/api/projects/7/profile/settings", payload: { citeFooter: true } })).statusCode).toBe(403);
    expect((await developer.inject({ method: "PUT", url: "/api/projects/7/profile/settings", payload: { promotionPolicy: "auto" } })).statusCode).toBe(403);
    expect((await developer.inject({ method: "PUT", url: "/api/projects/7/profile/settings", payload: { negativeAutoDisable: false } })).statusCode).toBe(403);
    expect((await fastify.inject({ method: "PUT", url: "/api/projects/7/profile/settings", payload: { negativeDisableRate: 0.3 } })).statusCode).toBe(400);
    const negative = await fastify.inject({ method: "PUT", url: "/api/projects/7/profile/settings", payload: { negativeAutoDisable: false, negativeDisableThreshold: 8, negativeDisableRate: 0.8 } });
    expect(negative.json()).toMatchObject({ negativeAutoDisable: false, negativeDisableThreshold: 8, negativeDisableRate: 0.8 });
    const policy = await fastify.inject({ method: "PUT", url: "/api/projects/7/profile/settings", payload: { promotionPolicy: "threshold", promotionThreshold: 4, promotionDelayDays: 7 } });
    expect(policy.json()).toMatchObject({ promotionPolicy: "threshold", promotionThreshold: 4, promotionDelayDays: 7 });
    const audits = await store.listAuditEvents({ projectId: 7 });
    // Two saves can share a millisecond, so the order of their audit rows is not fixed: find it by content.
    expect(audits).toContainEqual(expect.objectContaining({ action: "profile_setting_update", result: JSON.stringify({ promotionPolicy: "threshold", promotionThreshold: 4, promotionDelayDays: 7 }) }));
  });

  it("previews the whole prompt a task would get with these paths, block in place", async () => {
    const { fastify } = await app({ access: REPORTER, store: await (async () => {
      const store = new InMemoryStore();
      await create((await app({ store })).fastify);
      return store;
    })() });
    const preview = await fastify.inject({ method: "POST", url: "/api/projects/7/profile/preview", payload: { paths: ["src/api/invoice.ts"], trigger: "review" } });
    expect(preview.statusCode).toBe(200);
    const body = preview.json();
    expect(body).toMatchObject({ trigger: "review", sampleTrigger: "MR_ASSIGNED_REVIEW", injectedSeqs: [1], budget: 1500 });
    const ids = (body.segments as Array<{ blockId: string | null }>).map((segment) => segment.blockId).filter(Boolean);
    expect(ids).toContain("project-profile");
    expect(ids.indexOf("project-profile")).toBeGreaterThan(ids.indexOf("review-methodology"));
    expect(ids.at(-1)).toBe("contract-precedence");
    const block = (body.segments as Array<{ blockId: string | null; text: string; layer: string }>).find((segment) => segment.blockId === "project-profile");
    expect(block).toMatchObject({ layer: "context" });
    expect(block?.text).toContain("[P-1][MUST][src/api/**]");

    const miss = (await fastify.inject({ method: "POST", url: "/api/projects/7/profile/preview", payload: { paths: ["docs/a.md"], trigger: "fix" } })).json();
    expect(miss).toMatchObject({ sampleTrigger: "SLASH_FIX", injectedSeqs: [], usedTokens: 0 });
    expect((miss.segments as Array<{ blockId: string | null }>).some((segment) => segment.blockId === "project-profile")).toBe(false);
    expect((await fastify.inject({ method: "POST", url: "/api/projects/7/profile/preview", payload: { paths: "x", trigger: "review" } })).statusCode).toBe(400);
    expect((await fastify.inject({ method: "POST", url: "/api/projects/7/profile/preview", payload: { paths: [], trigger: "review", budget: 5 } })).statusCode).toBe(400);
  });

  it("lists recent merge requests and a merge request's changed paths through the bot's client", async () => {
    const gitlab = {
      listRecentMergeRequests: vi.fn(async () => [
        { iid: 482, title: "feat(invoice): 批量导出", state: "opened", updated_at: "2026-11-15T00:00:00Z", web_url: "https://gitlab.example/acme/web/-/merge_requests/482" },
        { title: "no iid" },
      ]),
      listMergeRequestDiffs: vi.fn(async () => ({
        items: [
          { old_path: "src/api/invoice.ts", new_path: "src/api/invoice.ts" },
          { old_path: "src/old.ts", new_path: "src/old.ts", deleted_file: true },
          { old_path: "src/a.ts", new_path: "src/b.ts", renamed_file: true },
        ],
        truncated: false,
      })),
    };
    const { fastify } = await app({ access: REPORTER, gitlab });
    const list = await fastify.inject({ method: "GET", url: "/api/projects/7/profile/merge-requests" });
    expect(list.json()).toEqual([{ iid: 482, title: "feat(invoice): 批量导出", state: "opened", updatedAt: "2026-11-15T00:00:00Z", webUrl: "https://gitlab.example/acme/web/-/merge_requests/482" }]);
    expect(gitlab.listRecentMergeRequests).toHaveBeenCalledWith("7", 10);
    const paths = await fastify.inject({ method: "GET", url: "/api/projects/7/profile/merge-requests/482/paths" });
    expect(paths.json()).toEqual({ iid: 482, paths: ["src/api/invoice.ts", "src/old.ts", "src/b.ts"], truncated: false });

    gitlab.listMergeRequestDiffs.mockRejectedValueOnce(new Error("404"));
    expect((await fastify.inject({ method: "GET", url: "/api/projects/7/profile/merge-requests/9/paths" })).statusCode).toBe(404);
    expect((await (await app({ access: GUEST, gitlab })).fastify.inject({ method: "GET", url: "/api/projects/7/profile/merge-requests" })).statusCode).toBe(403);
  });
});

/** project-profile-design §2.2.2, §2.2.4, §2.2.9: the harvest card's API. */
describe("project profile harvest API", () => {
  const NOW = new Date("2026-11-17T03:00:00.000Z");
  const HOUR = 60 * 60 * 1000;
  const harvestGitLab = () => ({
    getProject: vi.fn(async () => ({ id: 7, path_with_namespace: "fe/app", web_url: "https://gitlab.example/fe/app", default_branch: "main" })),
  });

  it("reads the state, the recent runs and the 90-day outcome counts as a Reporter", async () => {
    const store = new InMemoryStore();
    await store.updateProfileHarvestState(7, { enabled: true, monthTokens: 1200, monthKey: "2026-11" });
    const { task } = await store.tryCreateTask({
      trigger: "PROFILE_HARVEST", project: { id: 7, pathWithNamespace: "fe/app" }, agent: "codex",
      payload: { profileHarvest: { manual: true }, profileHarvestResult: { mergeRequests: 2, outcomes: 3, candidatesCreated: 1, evidenceAdded: 0, revived: 0, activated: 0, disabled: 0, agentRan: true, tokens: 1200 } },
      dedupeSuffix: "2026-11-17",
    });
    await store.updateTask(task.id, { status: "COMPLETED" });
    await store.recordFindingOutcomes([
      { projectId: 7, mergeRequestIid: 1, reviewTaskId: "r", findingIndex: 0, outcome: "rejected", signal: "resolved_unchanged", decidedAt: new Date(NOW.getTime() - HOUR).toISOString() },
      { projectId: 7, mergeRequestIid: 1, reviewTaskId: "r", findingIndex: 1, outcome: "accepted", signal: "fixed", decidedAt: new Date(NOW.getTime() - 100 * 24 * HOUR).toISOString() },
    ]);
    const { fastify } = await app({ store, access: REPORTER, now: () => NOW });

    const response = await fastify.inject({ method: "GET", url: "/api/projects/7/profile/harvest" });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      projectId: 7,
      role: "reporter",
      schedulerEnabled: true,
      state: { enabled: true, monthTokens: 1200 },
      runs: [{ taskId: task.id, status: "COMPLETED", manual: true, result: { mergeRequests: 2, candidatesCreated: 1, tokens: 1200 } }],
      outcomeCounts: { accepted: 0, rejected: 1, ignored: 0 },
    });
  });

  it("lets only a Maintainer change the harvest settings, validates them, schedules the next window and audits", async () => {
    const developer = await app({ access: DEVELOPER, now: () => NOW });
    expect((await developer.fastify.inject({ method: "PUT", url: "/api/projects/7/profile/harvest", payload: { enabled: true } })).statusCode).toBe(403);

    const { fastify, store } = await app({ now: () => NOW });
    expect((await fastify.inject({ method: "PUT", url: "/api/projects/7/profile/harvest", payload: { monthlyTokenCap: 5 } })).statusCode).toBe(400);
    expect((await fastify.inject({ method: "PUT", url: "/api/projects/7/profile/harvest", payload: { cursorAt: "x" } })).statusCode).toBe(400);
    expect((await fastify.inject({ method: "PUT", url: "/api/projects/7/profile/harvest", payload: { modelOverride: { agent: "gpt" } } })).statusCode).toBe(400);

    const saved = await fastify.inject({
      method: "PUT",
      url: "/api/projects/7/profile/harvest",
      payload: { enabled: true, monthlyTokenCap: 800_000, runInputTokenCap: 40_000, modelOverride: { agent: "claude", model: "claude-haiku" } },
    });
    expect(saved.statusCode).toBe(200);
    const state = await store.getProfileHarvestState(7);
    expect(state).toMatchObject({ enabled: true, monthlyTokenCap: 800_000, runInputTokenCap: 40_000, modelOverride: { agent: "claude", model: "claude-haiku" }, updatedByUserId: 42 });
    expect(new Date(state.nextRunAt!).getTime()).toBeGreaterThan(NOW.getTime());
    const audits = await store.listAuditEvents({ projectId: 7, actions: ["profile_setting_update"] });
    expect(audits.at(-1)).toMatchObject({ result: expect.stringContaining("\"harvest\"") });

    await fastify.inject({ method: "PUT", url: "/api/projects/7/profile/harvest", payload: { modelOverride: null } });
    expect((await store.getProfileHarvestState(7)).modelOverride).toBeUndefined();
  });

  it("「立即收集」: Maintainer only, refused while harvesting is off, once an hour per project", async () => {
    const enqueueTask = vi.fn(async () => undefined);
    const gitlab = harvestGitLab();
    let now = NOW;
    const { fastify, store } = await app({ gitlab, enqueueTask, now: () => now });

    const disabled = await fastify.inject({ method: "POST", url: "/api/projects/7/profile/harvest/run", payload: {} });
    expect(disabled.statusCode).toBe(409);
    expect(disabled.json()).toMatchObject({ code: "harvest_disabled" });

    await store.updateProfileHarvestState(7, { enabled: true });
    const developer = await app({ store, access: DEVELOPER, gitlab, enqueueTask, now: () => now });
    expect((await developer.fastify.inject({ method: "POST", url: "/api/projects/7/profile/harvest/run", payload: {} })).statusCode).toBe(403);

    const run = await fastify.inject({ method: "POST", url: "/api/projects/7/profile/harvest/run", payload: {} });
    expect(run.statusCode).toBe(202);
    const { taskId } = run.json() as { taskId: string };
    expect(enqueueTask).toHaveBeenCalledWith(taskId);
    expect(await store.getTask(taskId)).toMatchObject({
      trigger: "PROFILE_HARVEST",
      project: { id: 7, pathWithNamespace: "fe/app" },
      triggerActor: { username: "alice" },
      payload: { profileHarvest: { manual: true } },
    });
    expect((await store.getProfileHarvestState(7)).lastManualAt).toBe(NOW.toISOString());

    now = new Date(NOW.getTime() + 30 * 60 * 1000);
    const again = await fastify.inject({ method: "POST", url: "/api/projects/7/profile/harvest/run", payload: {} });
    expect(again.statusCode).toBe(429);
    expect(again.json()).toMatchObject({ code: "harvest_rate_limited", retryAt: new Date(NOW.getTime() + HOUR).toISOString() });

    // An hour later, but the first run is still pending: one harvest per project at a time.
    now = new Date(NOW.getTime() + HOUR + 1000);
    const busy = await fastify.inject({ method: "POST", url: "/api/projects/7/profile/harvest/run", payload: {} });
    expect(busy.statusCode).toBe(409);
    expect(busy.json()).toEqual({ error: "已有收集任务在运行", code: "harvest_running", taskId });

    await store.updateTask(taskId, { status: "COMPLETED" });
    expect((await fastify.inject({ method: "POST", url: "/api/projects/7/profile/harvest/run", payload: {} })).statusCode).toBe(202);
    expect(await store.listTasks()).toHaveLength(2);
  });

  it("asks for a second confirmation once the month's tokens are used up (acceptance 5)", async () => {
    const enqueueTask = vi.fn(async () => undefined);
    const store = new InMemoryStore();
    await store.updateProfileHarvestState(7, { enabled: true, monthKey: "2026-11", monthTokens: 1_520_000, pausedReason: "monthly_cap" });
    const { fastify } = await app({ store, gitlab: harvestGitLab(), enqueueTask, now: () => NOW });

    const refused = await fastify.inject({ method: "POST", url: "/api/projects/7/profile/harvest/run", payload: {} });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toEqual({ error: "本月额度已用完", code: "monthly_cap", used: 1_520_000, cap: 1_500_000 });
    expect(enqueueTask).not.toHaveBeenCalled();

    const confirmed = await fastify.inject({ method: "POST", url: "/api/projects/7/profile/harvest/run", payload: { confirmOverCap: true } });
    expect(confirmed.statusCode).toBe(202);
    const task = await store.getTask((confirmed.json() as { taskId: string }).taskId);
    expect(task?.payload).toMatchObject({ profileHarvest: { manual: true, overCap: true } });
  });

  it("resumes a paused project: clears the pause and the failure count", async () => {
    const store = new InMemoryStore();
    await store.updateProfileHarvestState(7, { enabled: true, pausedReason: "consecutive_failures", consecutiveFailures: 3, lastError: "boom" });
    const reporter = await app({ store, access: REPORTER, now: () => NOW });
    expect((await reporter.fastify.inject({ method: "POST", url: "/api/projects/7/profile/harvest/resume" })).statusCode).toBe(403);

    const { fastify } = await app({ store, now: () => NOW });
    const resumed = await fastify.inject({ method: "POST", url: "/api/projects/7/profile/harvest/resume" });
    expect(resumed.statusCode).toBe(200);
    const state = await store.getProfileHarvestState(7);
    expect(state).toMatchObject({ consecutiveFailures: 0 });
    expect(state.pausedReason).toBeUndefined();
    expect(state.lastError).toBeUndefined();
    expect(new Date(state.nextRunAt!).getTime()).toBeGreaterThan(NOW.getTime());
  });

  it("serves the false-positive groups and the cited rules' accept rates to a Reporter", async () => {
    const store = new InMemoryStore();
    const rule = await store.createProfileRule({ scopeKind: "project", scopeRef: "7" }, {
      title: "t", body: "b", category: "style", strength: "should", pathGlobs: [], languages: [], triggers: ["review"], examples: {}, pinned: false,
      status: "active", origin: "manual",
    });
    await store.updateProfileRuleStats({ scopeKind: "project", scopeRef: "7" }, [{ seq: rule.seq, acceptCount: 3, rejectCount: 1, staleSince: null }]);
    await store.recordFindingOutcomes(Array.from({ length: 10 }, (_, index) => ({
      projectId: 7, mergeRequestIid: index, reviewTaskId: `r${index}`, findingIndex: 0, category: "style", severity: "low",
      outcome: index < 7 ? "rejected" as const : "accepted" as const, signal: "resolved_unchanged" as const,
      decidedAt: new Date(NOW.getTime() - HOUR).toISOString(),
    })));
    const { fastify } = await app({ store, access: REPORTER, now: () => NOW });

    const response = await fastify.inject({ method: "GET", url: "/api/projects/7/profile/outcomes/stats" });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      projectId: 7,
      groups: [{ category: "style", severity: "low", accepted: 3, rejected: 7, rate: 0.7 }],
      rules: [{ seq: rule.seq, status: "active", acceptCount: 3, rejectCount: 1, acceptRate: 0.75 }],
    });
    expect((await (await app({ store, access: GUEST })).fastify.inject({ method: "GET", url: "/api/projects/7/profile/outcomes/stats" })).statusCode).toBe(403);
  });
});
