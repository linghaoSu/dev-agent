import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { GitLabGroup, GitLabProject } from "../packages/gitlab/src/index.ts";
import {
  registerCredentialTargetRoutes,
  type CredentialTargetsGitLab,
} from "../apps/server/src/http/credential-targets.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { bindingApp } from "./helpers/credential-bindings.ts";

function project(id: number, path: string, projectAccess?: number, groupAccess?: number): GitLabProject {
  return {
    id,
    path_with_namespace: path,
    permissions: {
      ...(projectAccess === undefined ? {} : { project_access: { access_level: projectAccess } }),
      ...(groupAccess === undefined ? {} : { group_access: { access_level: groupAccess } }),
    },
  } as GitLabProject;
}

interface AppOptions {
  enabled?: boolean;
  signedIn?: boolean;
  projects?: GitLabProject[] | (() => Promise<GitLabProject[]>);
  groups?: GitLabGroup[] | (() => Promise<GitLabGroup[]>);
  truncated?: boolean;
  store?: InMemoryStore;
  /** Membership the fake reports for the bound-scopes route, by ref. */
  memberships?: Record<string, number | "throw">;
  /** Projects the bound-scopes route can resolve a label for, by ref. */
  projectsByRef?: Record<string, GitLabProject>;
  /** Replaces individual fake methods, e.g. to observe probe concurrency. */
  gitlabOverrides?: Partial<CredentialTargetsGitLab>;
  /** Fake clock, so the probe budget can be exhausted without waiting for it. */
  now?: () => number;
}

async function targetsApp(options: AppOptions = {}) {
  const truncated = options.truncated ?? false;
  const listMemberProjects = vi.fn(async () => ({
    items: typeof options.projects === "function" ? await options.projects() : options.projects ?? [],
    truncated,
  }));
  const listMemberGroups = vi.fn(async () => ({
    items: typeof options.groups === "function" ? await options.groups() : options.groups ?? [],
    truncated,
  }));
  const member = async (ref: number | string) => {
    const level = options.memberships?.[String(ref)];
    if (level === "throw") throw new Error("gitlab down");
    return level === undefined ? undefined : { access_level: level };
  };
  const getProjectMemberAll = vi.fn(member);
  const getGroupMemberAll = vi.fn(member);
  const getProject = vi.fn(async (ref: number | string) => {
    const found = options.projectsByRef?.[String(ref)];
    if (!found) throw new Error(`no project ${String(ref)}`);
    return found;
  });
  const gitlab: CredentialTargetsGitLab = {
    listMemberProjects,
    listMemberGroups,
    getProject,
    getProjectMemberAll,
    getGroupMemberAll,
    ...options.gitlabOverrides,
  };
  const gitlabUserClientFactory = vi.fn(() => gitlab);
  const app: FastifyInstance = Fastify();
  if (options.signedIn !== false) {
    app.addHook("preHandler", async (request) => {
      (request as { gitlabUser?: unknown }).gitlabUser = {
        id: 42,
        username: "alice",
        scopes: ["api"],
        accessToken: "token",
        accessTokenExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      };
    });
  }
  registerCredentialTargetRoutes(app, {
    userAuth: { enabled: options.enabled ?? true },
    gitlabUserClientFactory,
    store: options.store ?? new InMemoryStore(),
    ...(options.now ? { now: options.now } : {}),
  });
  return { app, listMemberProjects, listMemberGroups, gitlabUserClientFactory };
}

describe("GET /api/credential-targets", () => {
  it("returns bindable projects with the caller's effective access level", async () => {
    const { app, listMemberProjects } = await targetsApp({
      projects: [project(7, "fe/alpha", 30, 50)],
    });
    const response = await app.inject({ method: "GET", url: "/api/credential-targets?kind=project" });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      targets: [{ kind: "project", ref: "7", label: "fe/alpha", accessLevel: 50, bindingCount: 0 }],
      truncated: false,
    });
    expect(listMemberProjects).toHaveBeenCalledWith({ minAccessLevel: 30, archived: false, page: 1 });
  });

  it("returns group paths verbatim and reports no access level for them", async () => {
    const { app, listMemberGroups } = await targetsApp({
      groups: [{ id: 3, full_path: "fe/Alpha" }],
    });
    const response = await app.inject({ method: "GET", url: "/api/credential-targets?kind=group" });

    expect(response.statusCode).toBe(200);
    const body = response.json() as { targets: Array<Record<string, unknown>> };
    // Case is the binding key; folding it here would bind a scope that never
    // resolves at run time.
    expect(body.targets).toEqual([{ kind: "group", ref: "fe/Alpha", label: "fe/Alpha", bindingCount: 0 }]);
    expect(body.targets[0]).not.toHaveProperty("accessLevel");
    expect(listMemberGroups).toHaveBeenCalledWith({ minAccessLevel: 30, page: 1 });
  });

  it("counts existing bindings per scope, only for scopes the caller can see", async () => {
    const store = new InMemoryStore();
    const credential = await store.createCredential({
      agent: "codex",
      method: "apikey",
      label: "c",
      ownerGitlabUserId: 42,
      ownerUsername: "alice",
      storageDir: "/secret",
    } as Parameters<InMemoryStore["createCredential"]>[0]);
    const other = await store.createCredential({
      agent: "claude",
      method: "apikey",
      label: "d",
      ownerGitlabUserId: 42,
      ownerUsername: "alice",
      storageDir: "/secret2",
    } as Parameters<InMemoryStore["createCredential"]>[0]);
    for (const [credentialId, targetRef] of [[credential.id, "fe/alpha"], [other.id, "fe/alpha"], [credential.id, "hidden/grp"]]) {
      await store.createCredentialBinding({ credentialId, targetKind: "group", targetRef, boundByUserId: 42 });
    }
    await store.createCredentialBinding({ credentialId: credential.id, targetKind: "project", targetRef: "7", boundByUserId: 42 });

    const { app } = await targetsApp({
      store,
      groups: [{ id: 1, full_path: "fe/alpha" }, { id: 2, full_path: "fe/beta" }],
      projects: [project(7, "fe/alpha/x", 40)],
    });
    const groups = (await app.inject({ method: "GET", url: "/api/credential-targets?kind=group" })).json() as {
      targets: Array<{ ref: string; bindingCount: number }>;
    };
    expect(groups.targets.map((t) => [t.ref, t.bindingCount])).toEqual([["fe/alpha", 2], ["fe/beta", 0]]);
    const projects = (await app.inject({ method: "GET", url: "/api/credential-targets?kind=project" })).json() as {
      targets: Array<{ ref: string; bindingCount: number }>;
    };
    expect(projects.targets.map((t) => [t.ref, t.bindingCount])).toEqual([["7", 1]]);
  });

  it("rejects a missing or unsupported kind without calling GitLab", async () => {
    for (const url of [
      "/api/credential-targets",
      "/api/credential-targets?kind=system",
      "/api/credential-targets?kind=xx",
    ]) {
      const { app, gitlabUserClientFactory } = await targetsApp();
      const response = await app.inject({ method: "GET", url });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ code: "invalid_request" });
      expect(gitlabUserClientFactory).not.toHaveBeenCalled();
    }
  });

  it("refuses a deployment without OAuth for every kind", async () => {
    for (const url of [
      "/api/credential-targets?kind=project",
      "/api/credential-targets?kind=group",
      "/api/credential-targets?kind=system",
    ]) {
      const { app, gitlabUserClientFactory } = await targetsApp({ enabled: false });
      const response = await app.inject({ method: "GET", url });
      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({ code: "oauth_required" });
      expect(gitlabUserClientFactory).not.toHaveBeenCalled();
    }
  });

  it("requires a signed-in user", async () => {
    const { app } = await targetsApp({ signedIn: false });
    const response = await app.inject({ method: "GET", url: "/api/credential-targets?kind=project" });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ code: "unauthorized" });
  });

  it("reports a GitLab outage as unavailable rather than a server error", async () => {
    const { app } = await targetsApp({
      projects: async () => {
        throw new Error("GitLab request failed with 502");
      },
    });
    const response = await app.inject({ method: "GET", url: "/api/credential-targets?kind=project" });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({ code: "access_check_unavailable" });
  });

  it("preserves GitLab listing order instead of sorting by label", async () => {
    const { app } = await targetsApp({
      projects: [project(1, "fe/zeta", 40), project(2, "fe/alpha", 40), project(3, "fe/mid", 40)],
    });
    const response = await app.inject({ method: "GET", url: "/api/credential-targets?kind=project" });
    expect((response.json() as { targets: Array<{ label: string }> }).targets.map((item) => item.label))
      .toEqual(["fe/zeta", "fe/alpha", "fe/mid"]);
  });

  it("passes the client's own truncation flag through and names the next page", async () => {
    // A short list can still be truncated: an instance may cap per_page well
    // below the 100 the client asks for, so counting items would under-report.
    const { app } = await targetsApp({ groups: [{ id: 1, full_path: "g/one" }], truncated: true });
    const response = await app.inject({ method: "GET", url: "/api/credential-targets?kind=group" });
    expect(response.json()).toMatchObject({ truncated: true, nextPage: 2 });

    const { app: complete } = await targetsApp({
      groups: Array.from({ length: 1000 }, (_unused, index) =>
        ({ id: index + 1, full_path: `g/${String(index).padStart(4, "0")}` })),
    });
    const completeResponse = await complete.inject({ method: "GET", url: "/api/credential-targets?kind=group" });
    expect((completeResponse.json() as { truncated: boolean; nextPage?: number }).truncated).toBe(false);
    expect(completeResponse.json()).not.toHaveProperty("nextPage");
  });

  it("forwards page= to GitLab and rejects an invalid page without calling it", async () => {
    const { app, listMemberProjects } = await targetsApp({
      projects: [project(8, "fe/beta", 20)],
      truncated: true,
    });
    const paged = await app.inject({ method: "GET", url: "/api/credential-targets?kind=project&page=2" });
    expect(paged.statusCode).toBe(200);
    expect(paged.json()).toMatchObject({ truncated: true, nextPage: 3 });
    expect(listMemberProjects).toHaveBeenCalledWith({ minAccessLevel: 30, archived: false, page: 2 });

    for (const url of [
      "/api/credential-targets?kind=project&page=0",
      "/api/credential-targets?kind=project&page=abc",
      "/api/credential-targets?kind=project&page=-1",
    ]) {
      const { app: invalid, gitlabUserClientFactory } = await targetsApp();
      const response = await invalid.inject({ method: "GET", url });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ code: "invalid_request" });
      expect(gitlabUserClientFactory).not.toHaveBeenCalled();
    }
  });

  it("forwards a trimmed search to GitLab for projects and groups", async () => {
    const projects = await targetsApp();
    const projectResponse = await projects.app.inject({
      method: "GET",
      url: "/api/credential-targets?kind=project&search=%20fe%2Falpha%20",
    });
    expect(projectResponse.statusCode).toBe(200);
    expect(projects.listMemberProjects).toHaveBeenCalledWith({
      minAccessLevel: 30,
      archived: false,
      page: 1,
      search: "fe/alpha",
    });

    const groups = await targetsApp();
    const groupResponse = await groups.app.inject({
      method: "GET",
      url: "/api/credential-targets?kind=group&search=frontend",
    });
    expect(groupResponse.statusCode).toBe(200);
    expect(groups.listMemberGroups).toHaveBeenCalledWith({
      minAccessLevel: 30,
      page: 1,
      search: "frontend",
    });
  });

  it("rejects an oversized search before calling GitLab", async () => {
    const { app, gitlabUserClientFactory } = await targetsApp();
    const response = await app.inject({
      method: "GET",
      url: `/api/credential-targets?kind=project&search=${"x".repeat(256)}`,
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: "invalid_request" });
    expect(gitlabUserClientFactory).not.toHaveBeenCalled();
  });
});

describe("GET /api/credential-targets/bound", () => {
  /** Two group bindings and one project binding, against a store with credentials. */
  async function storeWithBindings() {
    const store = new InMemoryStore();
    const credential = await store.createCredential({
      agent: "codex",
      method: "apikey",
      label: "c",
      ownerGitlabUserId: 42,
      ownerUsername: "alice",
      storageDir: "/secret",
    } as Parameters<InMemoryStore["createCredential"]>[0]);
    const other = await store.createCredential({
      agent: "claude",
      method: "apikey",
      label: "d",
      ownerGitlabUserId: 42,
      ownerUsername: "alice",
      storageDir: "/secret2",
    } as Parameters<InMemoryStore["createCredential"]>[0]);
    await store.createCredentialBinding({ credentialId: credential.id, targetKind: "group", targetRef: "fe/alpha", boundByUserId: 42 });
    await store.createCredentialBinding({ credentialId: other.id, targetKind: "group", targetRef: "fe/alpha", boundByUserId: 42 });
    await store.createCredentialBinding({ credentialId: credential.id, targetKind: "group", targetRef: "hidden/grp", boundByUserId: 42 });
    await store.createCredentialBinding({ credentialId: credential.id, targetKind: "project", targetRef: "7", boundByUserId: 42 });
    return store;
  }

  it("lists bound scopes the caller is a Developer of, regardless of listing pages", async () => {
    const store = await storeWithBindings();
    const { app, listMemberProjects, listMemberGroups } = await targetsApp({
      store,
      memberships: { "7": 30, "fe/alpha": 40, "hidden/grp": 0 },
      projectsByRef: { "7": project(7, "fe/beta", 30) },
    });

    const response = await app.inject({ method: "GET", url: "/api/credential-targets/bound" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      degraded: false,
      targets: [
        { kind: "project", ref: "7", label: "fe/beta", accessLevel: 30, bindingCount: 1 },
        { kind: "group", ref: "fe/alpha", label: "fe/alpha", bindingCount: 2 },
      ],
    });
    // The point of the route: it never walks the membership listings, so a
    // scope bound beyond the picker's first page is still reported.
    expect(listMemberProjects).not.toHaveBeenCalled();
    expect(listMemberGroups).not.toHaveBeenCalled();
  });

  it("flags a degraded read rather than silently dropping a scope GitLab could not answer for", async () => {
    const store = await storeWithBindings();
    const { app } = await targetsApp({
      store,
      memberships: { "7": "throw", "fe/alpha": 40, "hidden/grp": 0 },
    });

    const response = await app.inject({ method: "GET", url: "/api/credential-targets/bound" });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { targets: Array<{ ref: string }>; degraded: boolean };
    expect(body.degraded).toBe(true);
    expect(body.targets.map((target) => target.ref)).toEqual(["fe/alpha"]);
  });

  it("refuses an anonymous caller and a deployment without OAuth", async () => {
    const anonymous = await targetsApp({ signedIn: false });
    expect((await anonymous.app.inject({ method: "GET", url: "/api/credential-targets/bound" })).statusCode).toBe(401);
    const disabled = await targetsApp({ enabled: false });
    expect((await disabled.app.inject({ method: "GET", url: "/api/credential-targets/bound" })).statusCode).toBe(503);
  });

  it("caps how many membership probes run at once", async () => {
    const store = new InMemoryStore();
    const credential = await store.createCredential({
      agent: "codex",
      method: "apikey",
      label: "c",
      ownerGitlabUserId: 42,
      ownerUsername: "alice",
      storageDir: "/secret",
    } as Parameters<InMemoryStore["createCredential"]>[0]);
    const refs = Array.from({ length: 40 }, (_, index) => `grp/${String(index).padStart(3, "0")}`);
    for (const targetRef of refs) {
      await store.createCredentialBinding({ credentialId: credential.id, targetKind: "group", targetRef, boundByUserId: 42 });
    }

    // Each probe parks until released, so the peak is the pool size itself
    // rather than a timing artefact: without a cap all 40 would be in flight.
    let inFlight = 0;
    let peak = 0;
    const parked: Array<() => void> = [];
    const { app } = await targetsApp({
      store,
      gitlabOverrides: {
        getGroupMemberAll: async () => {
          inFlight += 1;
          peak = Math.max(peak, inFlight);
          await new Promise<void>((resolve) => parked.push(resolve));
          inFlight -= 1;
          return { access_level: 40 };
        },
      },
    });

    const pending = app.inject({ method: "GET", url: "/api/credential-targets/bound" });
    // Release in waves. 40 entries at a pool of 8 is 5 waves; the extra
    // iterations are harmless and cover a larger pool without rewriting this.
    for (let wave = 0; wave < 60; wave += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      for (const release of parked.splice(0)) release();
    }
    const body = (await pending).json() as { targets: Array<{ ref: string }>; degraded: boolean };

    expect(peak).toBeLessThanOrEqual(8);
    expect(peak).toBeGreaterThan(1);
    expect(body.degraded).toBe(false);
    // Order is restored after the pool finishes out of order.
    expect(body.targets.map((target) => target.ref)).toEqual(refs);
  });

  it("marks the list degraded rather than probing an unbounded number of scopes", async () => {
    const store = new InMemoryStore();
    const credential = await store.createCredential({
      agent: "codex",
      method: "apikey",
      label: "c",
      ownerGitlabUserId: 42,
      ownerUsername: "alice",
      storageDir: "/secret",
    } as Parameters<InMemoryStore["createCredential"]>[0]);
    for (let index = 0; index < 402; index += 1) {
      await store.createCredentialBinding({
        credentialId: credential.id,
        targetKind: "group",
        targetRef: `grp/${String(index).padStart(4, "0")}`,
        boundByUserId: 42,
      });
    }
    const getGroupMemberAll = vi.fn(async () => ({ access_level: 40 }));
    const { app } = await targetsApp({ store, gitlabOverrides: { getGroupMemberAll } });

    const body = (await app.inject({ method: "GET", url: "/api/credential-targets/bound" }))
      .json() as { targets: unknown[]; degraded: boolean };
    expect(body.targets).toHaveLength(400);
    expect(body.degraded).toBe(true);
    expect(getGroupMemberAll).toHaveBeenCalledTimes(400);
  });

  it("abandons the remaining scopes once the time budget is spent", async () => {
    const store = new InMemoryStore();
    const credential = await store.createCredential({
      agent: "codex",
      method: "apikey",
      label: "c",
      ownerGitlabUserId: 42,
      ownerUsername: "alice",
      storageDir: "/secret",
    } as Parameters<InMemoryStore["createCredential"]>[0]);
    for (let index = 0; index < 60; index += 1) {
      await store.createCredentialBinding({
        credentialId: credential.id,
        targetKind: "group",
        targetRef: `grp/${String(index).padStart(3, "0")}`,
        boundByUserId: 42,
      });
    }
    // A clock that jumps 4s per read: the deadline is read once up front and
    // once per probe, so the 10s budget is spent a few probes in.
    let clock = 0;
    const getGroupMemberAll = vi.fn(async () => ({ access_level: 40 }));
    const { app } = await targetsApp({
      store,
      gitlabOverrides: { getGroupMemberAll },
      now: () => (clock += 4_000),
    });

    const body = (await app.inject({ method: "GET", url: "/api/credential-targets/bound" }))
      .json() as { targets: unknown[]; degraded: boolean };
    expect(body.degraded).toBe(true);
    // Far short of the 60 bound scopes, and the request still returned.
    expect(getGroupMemberAll.mock.calls.length).toBeLessThan(20);
    expect(body.targets.length).toBe(getGroupMemberAll.mock.calls.length);
  });

  it("aborts probes that have already started rather than waiting them out", async () => {
    const store = new InMemoryStore();
    const credential = await store.createCredential({
      agent: "codex",
      method: "apikey",
      label: "c",
      ownerGitlabUserId: 42,
      ownerUsername: "alice",
      storageDir: "/secret",
    } as Parameters<InMemoryStore["createCredential"]>[0]);
    for (let index = 0; index < 16; index += 1) {
      await store.createCredentialBinding({
        credentialId: credential.id,
        targetKind: "group",
        targetRef: `grp/${String(index).padStart(3, "0")}`,
        boundByUserId: 42,
      });
    }
    // A GitLab that never answers: only honouring the signal can end this.
    // Checking the clock between scopes cannot, because the first eight probes
    // have already started and would run out the client's own 45s timeout.
    const aborted: string[] = [];
    const getGroupMemberAll = vi.fn(
      (ref: number | string, _userId: number, signal?: AbortSignal) =>
        new Promise<{ access_level?: number }>((_resolve, reject) => {
          signal?.addEventListener("abort", () => {
            aborted.push(String(ref));
            reject(new DOMException("aborted", "AbortError"));
          });
        }),
    );
    const { app } = await targetsApp({ store, gitlabOverrides: { getGroupMemberAll } });

    vi.useFakeTimers();
    try {
      const pending = app.inject({ method: "GET", url: "/api/credential-targets/bound" });
      await vi.advanceTimersByTimeAsync(10_000);
      const body = (await pending).json() as { targets: unknown[]; degraded: boolean };
      expect(body.degraded).toBe(true);
      expect(body.targets).toEqual([]);
      // Exactly the pool's worth were in flight, and every one was cut short.
      expect(aborted).toHaveLength(8);
      expect(getGroupMemberAll).toHaveBeenCalledTimes(8);
    } finally {
      vi.useRealTimers();
    }
  });
});

/**
 * The tests above register the route on a bare Fastify instance. These two go
 * through `createServerApp`, because the route's only authentication is the
 * OAuth preHandler the app installs by prefix: were the registration dropped in
 * a merge, or the protected-prefix rule changed, everything above would still
 * pass while the endpoint served anonymous callers.
 */
describe("credential targets wiring", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("serves the route to a signed-in user and refuses an anonymous one", async () => {
    const gitlab = {
      getProject: async (projectId: number | string) => ({
        id: Number(projectId),
        path_with_namespace: `fe/project-${projectId}`,
      }),
      listMemberProjects: async () => ({ items: [project(7, "fe/alpha", 40)], truncated: false }),
      listMemberGroups: async () => ({ items: [], truncated: false }),
    };
    const { app, headers } = await bindingApp({ gitlab: gitlab as never });

    const signedIn = await app.inject({
      method: "GET",
      url: "/api/credential-targets?kind=project",
      headers,
    });
    expect(signedIn.statusCode).toBe(200);
    expect((signedIn.json() as { targets: Array<{ ref: string }> }).targets).toEqual([
      { kind: "project", ref: "7", label: "fe/alpha", accessLevel: 40, bindingCount: 0 },
    ]);

    const anonymous = await app.inject({ method: "GET", url: "/api/credential-targets?kind=project" });
    expect(anonymous.statusCode).toBe(401);
  });
});
