import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AgentName } from "../packages/shared/src/index.ts";
import { registerPreferenceRoutes } from "../apps/server/src/http/preferences.ts";
import { createCredentialResolverCache } from "../apps/server/src/credential-resolver.ts";
import { createTaskLaunchGate, type TaskLaunchGate } from "../apps/server/src/task-launch-request.ts";
import { DefaultAgentSelectionError } from "../apps/server/src/default-agent.ts";
import { setOauthUser, type AuthenticatedGitLabUser } from "../apps/server/src/http/gitlab-user-auth.ts";
import { resetMirrorDegradedForTests } from "../apps/server/src/run-preference.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";

const ALICE = 42;

interface Options {
  enabled?: boolean;
  /** Signed-in user; defaults to alice with write scope. */
  user?: Partial<AuthenticatedGitLabUser> | null;
  managers?: string[];
  projectAccess?: () => number | "unavailable";
  groupAccess?: () => number | "unavailable";
  providerAuthDir?: string | undefined;
  withDefaultAgentSelection?: boolean;
  /** Mimics a deployment with no PROVIDER_AUTH_DIR: constructed, but 503 on write. */
  defaultAgentSelectionThrows?: boolean;
  /** The same deployment as the server sees it: `snapshot().writable === false`. */
  unwritableDefaultAgent?: boolean;
  systemOpencodeModelMapped?: boolean;
  resolveScopeCredential?: TaskLaunchGate["resolveScopeCredential"];
  projectPath?: () => Promise<string>;
  store?: InMemoryStore;
}

async function preferenceApp(options: Options = {}) {
  const store = options.store ?? new InMemoryStore();
  const user: AuthenticatedGitLabUser = {
    id: ALICE,
    username: "alice",
    name: "Alice",
    accessToken: "token",
    scopes: ["api", "write_repository"],
    ...(options.user ?? {}),
  } as AuthenticatedGitLabUser;
  const enabled = options.enabled ?? true;
  const projectAccessLevel = vi.fn(async () => options.projectAccess?.() ?? 0);
  const groupAccessLevel = vi.fn(async () => options.groupAccess?.() ?? 0);
  const selected: { agent: AgentName | undefined } = { agent: undefined };
  const set = vi.fn(async (agent: AgentName) => {
    if (options.defaultAgentSelectionThrows) {
      throw new DefaultAgentSelectionError(503, "Default agent selection cannot be persisted");
    }
    selected.agent = agent;
    return snapshot();
  });
  const reset = vi.fn(async () => {
    if (options.defaultAgentSelectionThrows) {
      throw new DefaultAgentSelectionError(503, "Default agent selection cannot be persisted");
    }
    selected.agent = undefined;
    return snapshot();
  });
  const snapshot = () => ({
    agent: selected.agent ?? ("codex" as AgentName),
    source: (selected.agent ? "console" : "deployment") as "console" | "deployment",
    deploymentDefault: "codex" as AgentName,
    writable: !options.unwritableDefaultAgent,
  });
  const defaultAgentSelection = { set, reset, snapshot };
  const providerAuthDir = options.providerAuthDir;
  const providerInput = vi.fn(() => ({
    ...(providerAuthDir !== undefined ? { providerAuthDir } : {}),
    proxyBaseUrl: "https://ci.example",
  }));

  const app: FastifyInstance = Fastify();
  app.addHook("preHandler", async (request) => {
    if (enabled && options.user !== null) setOauthUser(request, user);
  });
  registerPreferenceRoutes(app, {
    store,
    config: {
      gitlabUrl: "https://gitlab.example",
      agentAuthManagerUsers: options.managers ?? ["alice"],
      defaultAgent: "codex",
    },
    userAuth: { enabled, projectAccessLevel, groupAccessLevel } as never,
    ...(options.withDefaultAgentSelection === false ? {} : { defaultAgentSelection }),
    providerInput: providerInput as never,
    systemOpencodeModelMapped: async () => options.systemOpencodeModelMapped ?? false,
    ...(options.resolveScopeCredential ? { resolveScopeCredential: options.resolveScopeCredential } : {}),
    projectPath: options.projectPath ?? (async () => "fe/team/project-7"),
  });
  await app.ready();
  return { app, store, defaultAgentSelection, set, reset, projectAccessLevel, groupAccessLevel, providerInput };
}

async function providerDir(models?: Record<string, unknown>): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "prefs-"));
  if (models) await writeFile(path.join(dir, "models.json"), JSON.stringify(models), "utf8");
  return dir;
}

async function readModels(dir: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(path.join(dir, "models.json"), "utf8"));
}

beforeEach(() => {
  resetMirrorDegradedForTests();
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("preference API — scoped round trips", () => {
  it("returns an all-null view when no row exists and round-trips a write", async () => {
    const { app } = await preferenceApp({ projectAccess: () => 40 });
    const empty = await app.inject({ method: "GET", url: "/api/preferences/project/7" });
    expect(empty.statusCode).toBe(200);
    expect(empty.json()).toMatchObject({
      scopeKind: "project",
      scopeRef: "7",
      defaultAgent: null,
      perAgent: null,
      updatedAt: null,
      updatedByUserId: null,
    });

    const written = await app.inject({
      method: "PUT",
      url: "/api/preferences/project/7",
      payload: { defaultAgent: "claude", perAgent: { codex: { model: "gpt-5", effort: "high" } } },
    });
    expect(written.statusCode).toBe(200);
    expect(written.json()).toMatchObject({
      defaultAgent: "claude",
      perAgent: { codex: { model: "gpt-5", effort: "high" } },
      updatedByUserId: ALICE,
    });
    const read = await app.inject({ method: "GET", url: "/api/preferences/project/7" });
    expect(read.json()).toEqual(written.json());
  });

  it("replaces the whole scope, down to individual choice fields", async () => {
    const { app } = await preferenceApp({ projectAccess: () => 40 });
    await app.inject({
      method: "PUT",
      url: "/api/preferences/project/7",
      payload: { defaultAgent: "claude", perAgent: { codex: { model: "m1" } } },
    });
    const second = await app.inject({
      method: "PUT",
      url: "/api/preferences/project/7",
      payload: { perAgent: { claude: { model: "m2" } } },
    });
    expect(second.json()).toMatchObject({ defaultAgent: null, perAgent: { claude: { model: "m2" } } });
    expect(second.json().perAgent).not.toHaveProperty("codex");

    await app.inject({
      method: "PUT",
      url: "/api/preferences/project/7",
      payload: { perAgent: { codex: { model: "gpt-5", effort: "high" } } },
    });
    const cleared = await app.inject({
      method: "PUT",
      url: "/api/preferences/project/7",
      payload: { perAgent: { codex: { model: "gpt-5" } } },
    });
    expect(cleared.json().perAgent.codex).toEqual({ model: "gpt-5", effort: null });
  });

  it.each(["/api/preferences/project/7", "/api/preferences/group/fe%2Fteam"])(
    "changes or restores one field on %s",
    async (url) => {
      const { app } = await preferenceApp({ projectAccess: () => 40, groupAccess: () => 40 });
      const patch = (payload: Record<string, unknown>) => app.inject({ method: "PATCH", url, payload });
      const writes = await Promise.all([
        patch({ field: "defaultAgent", value: "claude" }),
        patch({ agent: "codex", field: "model", value: "gpt-5" }),
        patch({ agent: "codex", field: "effort", value: "high" }),
      ]);
      expect(writes.map(({ statusCode }) => statusCode)).toEqual([200, 200, 200]);
      expect((await patch({ agent: "codex", field: "model", extra: true, value: "ignored" })).statusCode).toBe(400);
      expect((await app.inject({ method: "GET", url })).json())
        .toMatchObject({ defaultAgent: "claude", perAgent: { codex: { model: "gpt-5", effort: "high" } } });
      expect((await patch({ agent: "codex", field: "model", value: null })).json())
        .toMatchObject({ defaultAgent: "claude", perAgent: { codex: { model: null, effort: "high" } } });
    },
  );

  it.each([
    { projectAccess: () => 20 },
    { projectAccess: () => 40, user: { scopes: ["read_api"] } },
  ])("rejects a field update without project and OAuth write permissions", async (options) => {
    const { app } = await preferenceApp(options);
    expect((await app.inject({
      method: "PATCH", url: "/api/preferences/project/7", payload: { field: "defaultAgent", value: "claude" },
    })).statusCode).toBe(403);
  });

  it("does not expose the removed user preference API", async () => {
    const store = new InMemoryStore();
    const { app } = await preferenceApp({ store });
    const written = await app.inject({
      method: "PUT",
      url: "/api/preferences/user",
      payload: { defaultAgent: "claude" },
    });
    expect(written.statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/api/preferences/user" })).statusCode).toBe(404);
    expect(await store.listRunPreferences([{ scopeKind: "user", scopeRef: String(ALICE) }])).toEqual([]);
  });
});

describe("preference API — scope gates", () => {
  it.each([20, 0])("refuses the project scope below Developer (level %i)", async (level) => {
    const { app, store } = await preferenceApp({ projectAccess: () => level });
    for (const injection of [
      { method: "GET" as const, url: "/api/preferences/project/7" },
      { method: "PUT" as const, url: "/api/preferences/project/7", payload: { defaultAgent: "claude" } },
    ]) {
      const response = await app.inject(injection);
      expect(response.statusCode).toBe(403);
      expect(response.json().code).toBe("forbidden");
    }
    expect(await store.getRunPreference({ scopeKind: "project", scopeRef: "7" })).toBeUndefined();
  });

  it("fails closed when GitLab cannot answer the membership probe", async () => {
    const { app, store } = await preferenceApp({ projectAccess: () => "unavailable", groupAccess: () => "unavailable" });
    for (const url of ["/api/preferences/project/7", "/api/preferences/group/fe%2Falpha"]) {
      const response = await app.inject({ method: "PUT", url, payload: { defaultAgent: "claude" } });
      expect(response.statusCode).toBe(503);
      expect(response.json().code).toBe("access_check_unavailable");
    }
    expect(await store.listRunPreferences([
      { scopeKind: "project", scopeRef: "7" },
      { scopeKind: "group", scopeRef: "fe/alpha" },
    ])).toEqual([]);
  });

  it("allows the group scope at Maintainer and keeps the path byte-identical", async () => {
    const { app, groupAccessLevel } = await preferenceApp({ groupAccess: () => 40 });
    const upper = await app.inject({
      method: "PUT",
      url: "/api/preferences/group/fe%2FAlpha",
      payload: { defaultAgent: "claude" },
    });
    expect(upper.statusCode).toBe(200);
    expect(upper.json().scopeRef).toBe("fe/Alpha");
    expect(groupAccessLevel).toHaveBeenCalledWith(expect.objectContaining({ id: ALICE }), "fe/Alpha");
    // Case differences are two distinct groups, exactly as GitLab reports them.
    const lower = await app.inject({ method: "GET", url: "/api/preferences/group/fe%2Falpha" });
    expect(lower.json().defaultAgent).toBeNull();
  });

  it.each(["fe%2F%2Falpha", "fe%5Calpha", "%20%2F%20"])("rejects the malformed group path %s", async (raw) => {
    const { app } = await preferenceApp({ groupAccess: () => 40 });
    const response = await app.inject({ method: "GET", url: `/api/preferences/group/${raw}` });
    expect(response.statusCode).toBe(400);
    expect(response.json().code).toBe("invalid_request");
  });

  it("refuses project/group without OAuth but leaves the system scope open", async () => {
    const { app } = await preferenceApp({ enabled: false });
    for (const url of ["/api/preferences/project/7", "/api/preferences/group/fe%2Falpha"]) {
      const response = await app.inject({ method: "GET", url });
      expect(response.statusCode).toBe(503);
      expect(response.json().code).toBe("oauth_required");
    }
    expect((await app.inject({ method: "GET", url: "/api/preferences/system" })).statusCode).toBe(200);
    const written = await app.inject({
      method: "PUT",
      url: "/api/preferences/system",
      payload: { defaultAgent: "claude" },
    });
    expect(written.statusCode).toBe(200);
  });

  it("opens the system read to any signed-in user while gating the write", async () => {
    const { app } = await preferenceApp({ user: { username: "mallory" }, managers: ["alice"] });
    expect((await app.inject({ method: "GET", url: "/api/preferences/system" })).statusCode).toBe(200);
    const write = await app.inject({ method: "PUT", url: "/api/preferences/system", payload: { defaultAgent: null } });
    expect(write.statusCode).toBe(403);
    expect(write.json().code).toBe("forbidden");
  });

  it("refuses a manager whose session lacks the write scope", async () => {
    const { app } = await preferenceApp({ user: { scopes: ["read_api"] } as never });
    expect((await app.inject({
      method: "PUT",
      url: "/api/preferences/system",
      payload: { defaultAgent: null },
    })).statusCode).toBe(403);
  });
});

describe("preference API — system dual write", () => {
  it("mirrors defaultAgent into the selection and perAgent into models.json", async () => {
    const dir = await providerDir({ opencode: { model: "stale" } });
    const { app, store, set, reset } = await preferenceApp({ providerAuthDir: dir });

    const written = await app.inject({
      method: "PUT",
      url: "/api/preferences/system",
      payload: { defaultAgent: "claude", perAgent: { codex: { model: "gpt-5", effort: "high" } } },
    });
    expect(written.statusCode).toBe(200);
    expect(set).toHaveBeenCalledWith("claude");
    // An agent omitted from the body is removed from the file, or it would keep
    // being injected after the console showed it as deleted.
    expect(await readModels(dir)).toEqual({ codex: { model: "gpt-5", effort: "high" } });
    expect(await store.getRunPreference({ scopeKind: "system" })).toMatchObject({
      defaultAgent: "claude",
      perAgent: { codex: { model: "gpt-5", effort: "high" } },
    });
    expect(written.json().updatedAt).not.toBeNull();
    expect(written.json()).not.toHaveProperty("legacyMirrorSkipped");

    const cleared = await app.inject({
      method: "PUT",
      url: "/api/preferences/system",
      payload: { defaultAgent: null },
    });
    expect(reset).toHaveBeenCalled();
    expect(await readModels(dir)).toEqual({});
    expect(cleared.json().defaultAgent).toBeNull();
  });

  it("keeps the native opencode fallback when a Provider route saves only effort", async () => {
    const dir = await providerDir({ opencode: { model: "native/fallback", effort: "low" } });
    const { app, store } = await preferenceApp({
      providerAuthDir: dir,
      systemOpencodeModelMapped: true,
    });

    const response = await app.inject({
      method: "PUT",
      url: "/api/preferences/system",
      payload: { defaultAgent: "opencode", perAgent: { opencode: { effort: "high" } } },
    });

    expect(response.statusCode).toBe(200);
    expect(await readModels(dir)).toEqual({ opencode: { model: "native/fallback", effort: "high" } });
    expect(await store.getRunPreference({ scopeKind: "system" })).toMatchObject({
      perAgent: { opencode: { model: "native/fallback", effort: "high" } },
    });
  });

  it("validates the whole body before touching any file", async () => {
    const dir = await providerDir({ codex: { model: "keep" } });
    const { app, set } = await preferenceApp({ providerAuthDir: dir });
    const response = await app.inject({
      method: "PUT",
      url: "/api/preferences/system",
      payload: { defaultAgent: "claude", perAgent: { codex: { model: "ok" }, claude: { effort: "insane" } } },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error).toContain("perAgent.claude");
    expect(await readModels(dir)).toEqual({ codex: { model: "keep" } });
    expect(set).not.toHaveBeenCalled();
  });

  it("keeps the 200 and flags the caller when the row write fails", async () => {
    const dir = await providerDir();
    const store = new InMemoryStore();
    vi.spyOn(store, "upsertRunPreference").mockRejectedValue(new Error("db down"));
    const { app, set } = await preferenceApp({ providerAuthDir: dir, store });
    const response = await app.inject({
      method: "PUT",
      url: "/api/preferences/system",
      payload: { defaultAgent: "claude" },
    });
    expect(response.statusCode).toBe(200);
    expect(set).toHaveBeenCalledWith("claude");
    expect(response.json()).toMatchObject({ preferenceMirrorFailed: true, updatedAt: null, updatedByUserId: null });
  });

  it("degrades to a row-only write when the deployment has no provider directory", async () => {
    const { app, store, reset } = await preferenceApp({ providerAuthDir: undefined });
    const response = await app.inject({
      method: "PUT",
      url: "/api/preferences/system",
      payload: { defaultAgent: null, perAgent: { codex: { model: "m" } } },
    });
    expect(response.statusCode).toBe(200);
    // Only the models half is skipped: the selection is injected and did run.
    expect(response.json().legacyMirrorSkipped).toEqual({ models: true });
    expect(reset).toHaveBeenCalled();
    expect(await store.getRunPreference({ scopeKind: "system" })).toMatchObject({ perAgent: { codex: { model: "m" } } });
  });

  it("degrades the same way when no default agent selection is injected", async () => {
    const dir = await providerDir();
    const { app, store } = await preferenceApp({ providerAuthDir: dir, withDefaultAgentSelection: false });
    const response = await app.inject({
      method: "PUT",
      url: "/api/preferences/system",
      payload: { defaultAgent: "claude" },
    });
    expect(response.statusCode).toBe(200);
    // The provider directory exists, so models.json is still written; only the
    // default-agent half has nowhere to go.
    expect(response.json().legacyMirrorSkipped).toEqual({ defaultAgent: true });
    expect(await readModels(dir)).toEqual({});
    expect(await store.getRunPreference({ scopeKind: "system" })).toMatchObject({ defaultAgent: "claude" });
  });
});

describe("preference API — system dual read", () => {
  it("shows the legacy files when the row is missing", async () => {
    const dir = await providerDir({ codex: { model: "from-file" } });
    const { app, set } = await preferenceApp({ providerAuthDir: dir });
    await set("claude");
    const view = (await app.inject({ method: "GET", url: "/api/preferences/system" })).json();
    expect(view).toMatchObject({
      defaultAgent: "claude",
      perAgent: { codex: { model: "from-file", effort: null } },
    });
    expect(view.effectiveSource).toMatchObject({
      defaultAgent: "legacyFile",
      perAgent: { codex: "legacyFile", claude: "unset" },
    });
  });

  it("does not pass the deployment baseline off as a configured value", async () => {
    const { app } = await preferenceApp({ providerAuthDir: await providerDir() });
    const view = (await app.inject({ method: "GET", url: "/api/preferences/system" })).json();
    expect(view.defaultAgent).toBeNull();
    expect(view.effectiveSource.defaultAgent).toBe("unset");
  });

  it("surfaces a corrupt models.json as 503 instead of an empty selection", async () => {
    const dir = await providerDir();
    await writeFile(path.join(dir, "models.json"), "{not json", "utf8");
    const { app } = await preferenceApp({ providerAuthDir: dir });
    const read = await app.inject({ method: "GET", url: "/api/preferences/system" });
    expect(read.statusCode).toBe(503);
    expect(read.json().code).toBe("legacy_file_unavailable");
    const write = await app.inject({
      method: "PUT",
      url: "/api/preferences/system",
      payload: { defaultAgent: null, perAgent: { codex: { model: "m" } } },
    });
    // The whole-file replace does not need to read the corrupt file, so the
    // write succeeds and repairs it — but it must never 500.
    expect([200, 503]).toContain(write.statusCode);
  });

  it("prefers the row under enforce, and falls back to files once the mirror is degraded", async () => {
    const dir = await providerDir({ codex: { model: "from-file" } });
    const store = new InMemoryStore();
    await store.upsertRunPreference({ scopeKind: "system" }, { perAgent: { codex: { model: "from-row" } } });
    const { app } = await preferenceApp({ providerAuthDir: dir, store });
    let view = (await app.inject({ method: "GET", url: "/api/preferences/system" })).json();
    expect(view.perAgent.codex.model).toBe("from-row");
    expect(view.effectiveSource.perAgent.codex).toBe("row");

    // A failed dual write degrades this process to file-first for good.
    const failing = new InMemoryStore();
    vi.spyOn(failing, "upsertRunPreference").mockRejectedValue(new Error("db down"));
    // Its own directory: the shared `models.json` must survive to be read back.
    const degrader = await preferenceApp({
      providerAuthDir: await providerDir(),
      store: failing,
    });
    await degrader.app.inject({
      method: "PUT",
      url: "/api/preferences/system",
      payload: { defaultAgent: null },
    });

    view = (await app.inject({ method: "GET", url: "/api/preferences/system" })).json();
    expect(view.perAgent.codex.model).toBe("from-file");
    expect(view.effectiveSource.perAgent.codex).toBe("legacyFile");
  });
});

describe("preference API — validation and audit", () => {
  it.each([
    { payload: { nope: 1 }, hint: "nope" },
    { payload: { defaultAgent: "gemini" }, hint: "defaultAgent" },
    { payload: { perAgent: { gemini: {} } }, hint: "gemini" },
    { payload: { perAgent: { claude: { reasoningEffort: "high" } } }, hint: "reasoningEffort" },
    { payload: { perAgent: { codex: { model: "a b" } } }, hint: "perAgent.codex" },
    { payload: { perAgent: { codex: { model: "x".repeat(129) } } }, hint: "perAgent.codex" },
    { payload: { perAgent: { codex: { effort: "insane" } } }, hint: "perAgent.codex" },
  ])("rejects $payload with a field path", async ({ payload, hint }) => {
    const { app } = await preferenceApp({ projectAccess: () => 40 });
    const response = await app.inject({ method: "PUT", url: "/api/preferences/project/7", payload });
    expect(response.statusCode).toBe(400);
    expect(response.json().code).toBe("invalid_request");
    expect(response.json().error).toContain(hint);
  });

  it("allows scoped opencode effort to inherit its model", async () => {
    const { app } = await preferenceApp({ projectAccess: () => 40 });
    const response = await app.inject({
      method: "PUT",
      url: "/api/preferences/project/7",
      payload: { perAgent: { opencode: { effort: "high" } } },
    });
    expect(response.statusCode).toBe(200);
  });

  it("writes exactly one audit event per successful PUT, with the scope's project id", async () => {
    const { app, store } = await preferenceApp({ projectAccess: () => 40, groupAccess: () => 40 });
    await app.inject({ method: "PUT", url: "/api/preferences/project/7", payload: { defaultAgent: "claude" } });
    await app.inject({ method: "PUT", url: "/api/preferences/group/fe%2Falpha", payload: {} });
    const events = await store.listAuditEvents({});
    expect(events.filter((event) => event.action === "preference_update")).toHaveLength(2);
    const project = events.find((event) => event.result?.startsWith("project:"));
    expect(project).toMatchObject({ projectId: 7, source: "console" });
    expect(events.find((event) => event.result?.startsWith("group:"))?.projectId).toBe(0);
  });

  it("audits a system write even when the deployment has no OAuth actor", async () => {
    const { app, store } = await preferenceApp({ enabled: false, providerAuthDir: await providerDir() });
    const response = await app.inject({
      method: "PUT",
      url: "/api/preferences/system",
      payload: { defaultAgent: "claude" },
    });
    expect(response.statusCode).toBe(200);
    const events = (await store.listAuditEvents({})).filter((event) => event.action === "preference_update");
    expect(events).toHaveLength(1);
    expect(events[0]?.actor).toBeUndefined();
  });

  it("requires the system scope to spell out defaultAgent", async () => {
    const { app } = await preferenceApp({ providerAuthDir: await providerDir() });
    const response = await app.inject({
      method: "PUT",
      url: "/api/preferences/system",
      payload: { perAgent: { codex: { model: "m" } } },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error).toContain("defaultAgent");
  });

  it("requires the system opencode preference to include a model", async () => {
    const { app } = await preferenceApp({ providerAuthDir: await providerDir() });
    const response = await app.inject({
      method: "PUT",
      url: "/api/preferences/system",
      payload: { defaultAgent: "codex", perAgent: { opencode: { effort: "high" } } },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error).toContain("perAgent.opencode.model");
  });

  it("keeps the 2xx when the audit write fails", async () => {
    const store = new InMemoryStore();
    vi.spyOn(store, "createAuditEvent").mockRejectedValue(new Error("audit down"));
    const { app } = await preferenceApp({ projectAccess: () => 40, store });
    const response = await app.inject({ method: "PUT", url: "/api/preferences/project/7", payload: {} });
    expect(response.statusCode).toBe(200);
  });
});

describe("preference API — effective view", () => {
  it("attributes each field to the nearest layer that set it", async () => {
    const store = new InMemoryStore();
    await store.upsertRunPreference({ scopeKind: "project", scopeRef: "7" }, { perAgent: { codex: { model: "p" } } });
    await store.upsertRunPreference({ scopeKind: "group", scopeRef: "fe/alpha" }, { perAgent: { codex: { effort: "high" } } });
    await store.upsertRunPreference({ scopeKind: "user", scopeRef: String(ALICE) }, { defaultAgent: "claude" });
    const { app } = await preferenceApp({
      store, projectAccess: () => 40, groupAccess: () => 40, projectPath: async () => "fe/alpha/project-7",
    });

    const view = (await app.inject({
      method: "GET",
      url: "/api/preferences/effective?projectId=7&groupPath=fe%2Falpha",
    })).json();
    expect(view.perAgent.codex.model).toMatchObject({ value: "p", source: { scopeKind: "project", scopeRef: "7" } });
    expect(view.perAgent.codex.effort).toMatchObject({ value: "high", source: { scopeKind: "group", scopeRef: "fe/alpha" } });
    expect(view.defaultAgent).toEqual({ value: "codex", source: { scopeKind: "default", scopeRef: null } });
    expect(view.chain).not.toContainEqual(expect.objectContaining({ scopeKind: "user" }));
    expect(view).not.toHaveProperty("groupPathMissing");
  });

  it("walks the group chain outwards to an ancestor", async () => {
    const store = new InMemoryStore();
    await store.upsertRunPreference({ scopeKind: "group", scopeRef: "fe" }, { defaultAgent: "opencode" });
    const { app } = await preferenceApp({ store, groupAccess: () => 40 });
    const view = (await app.inject({
      method: "GET",
      url: "/api/preferences/effective?groupPath=fe%2Falpha%2Fbeta",
    })).json();
    expect(view.defaultAgent).toMatchObject({ value: "opencode", source: { scopeKind: "group", scopeRef: "fe" } });
    expect(view.chain.map((layer: { scopeRef: string | null }) => layer.scopeRef))
      .toEqual(["fe/alpha/beta", "fe/alpha", "fe", null]);
  });

  it("falls back to the deployment default when no layer configured anything", async () => {
    const { app } = await preferenceApp({});
    const view = (await app.inject({ method: "GET", url: "/api/preferences/effective" })).json();
    expect(view.defaultAgent).toEqual({ value: "codex", source: { scopeKind: "default", scopeRef: null } });
    expect(view.perAgent).toEqual({});
  });

  it("flags a project lookup that could not include the group layer", async () => {
    const { app } = await preferenceApp({
      projectAccess: () => 40,
      projectPath: async () => { throw new Error("GitLab unavailable"); },
    });
    const view = (await app.inject({ method: "GET", url: "/api/preferences/effective?projectId=7" })).json();
    expect(view.groupPathMissing).toBe(true);
    expect(view.inherited).toBeUndefined();
    expect(view.chain.some((layer: { scopeKind: string }) => layer.scopeKind === "group")).toBe(false);
  });

  it("inherits the verified project's parent and restores it without opening group settings", async () => {
    let groupLevel = 30;
    const { app, groupAccessLevel } = await preferenceApp({
      projectAccess: () => 40, groupAccess: () => groupLevel, projectPath: async () => "fe/team/project-7",
    });
    const group = "/api/preferences/group/fe%2Fteam";
    const project = "/api/preferences/project/7";
    const effective = async () => (await app.inject({ method: "GET", url: "/api/preferences/effective?projectId=7" })).json();
    const write = (url: string, defaultAgent: "codex" | "claude" | null) =>
      app.inject({ method: "PUT", url, payload: { defaultAgent, perAgent: {} } });

    expect((await write(group, "claude")).statusCode).toBe(200);
    groupLevel = 0;
    groupAccessLevel.mockClear();
    expect((await effective()).defaultAgent).toEqual({ value: "claude", source: { scopeKind: "group", scopeRef: "fe/team" } });
    expect(groupAccessLevel).not.toHaveBeenCalled();
    const namedParent = await app.inject({ method: "GET", url: "/api/preferences/effective?projectId=7&groupPath=fe%2Fteam" });
    expect(namedParent.statusCode).toBe(200);
    expect(namedParent.json().defaultAgent.value).toBe("claude");
    expect(groupAccessLevel).not.toHaveBeenCalled();
    expect((await app.inject({ method: "GET", url: group })).statusCode).toBe(403);
    expect((await write(group, "codex")).statusCode).toBe(403);

    expect((await write(project, "codex")).statusCode).toBe(200);
    const overridden = await effective();
    expect(overridden.defaultAgent).toMatchObject({ value: "codex", source: { scopeKind: "project" } });
    expect(overridden.inherited.defaultAgent).toEqual({ value: "claude", source: { scopeKind: "group", scopeRef: "fe/team" } });
    expect((await write(project, null)).statusCode).toBe(200);
    expect((await effective()).defaultAgent).toMatchObject({ value: "claude", source: { scopeKind: "group" } });
  });

  it("serves the system and default layers without OAuth, and refuses scoped parameters", async () => {
    const dir = await providerDir({ codex: { model: "from-file" } });
    const { app } = await preferenceApp({ enabled: false, providerAuthDir: dir });
    const view = (await app.inject({ method: "GET", url: "/api/preferences/effective" })).json();
    expect(view.chain).toEqual([{ scopeKind: "system", scopeRef: null }]);
    expect(view.perAgent.codex.model).toMatchObject({ value: "from-file", source: { scopeKind: "system" } });

    for (const query of ["projectId=7", "groupPath=fe%2Falpha"]) {
      const refused = await app.inject({ method: "GET", url: `/api/preferences/effective?${query}` });
      expect(refused.statusCode).toBe(400);
      expect(refused.json().code).toBe("oauth_required_for_scope");
    }
  });

  it("applies the scope gate of every layer requested, not just the nearest", async () => {
    const { app } = await preferenceApp({ projectAccess: () => 20, groupAccess: () => 20 });
    expect((await app.inject({ method: "GET", url: "/api/preferences/effective?projectId=7" })).statusCode).toBe(403);
    expect((await app.inject({ method: "GET", url: "/api/preferences/effective?groupPath=fe%2Falpha" })).statusCode).toBe(403);
    expect((await app.inject({ method: "GET", url: "/api/preferences/effective" })).statusCode).toBe(200);

    // A user with rights on both resources cannot combine unrelated layers
    // into an effective project configuration.
    const mixed = await preferenceApp({ projectAccess: () => 40, groupAccess: () => 30 });
    const response = await mixed.app.inject({
      method: "GET",
      url: "/api/preferences/effective?projectId=7&groupPath=other%2Fsecret",
    });
    expect(response.statusCode).toBe(403);
  });
});

describe("preference API — layered-preference flags (P1b-5 D8/D13)", () => {
  it("reports it effective under enforce", async () => {
    const { app } = await preferenceApp({ projectAccess: () => 40 });
    const written = await app.inject({
      method: "PUT",
      url: "/api/preferences/project/7",
      payload: { defaultAgent: "claude", perAgent: {} },
    });
    expect(written.json()).toMatchObject({ layeredPreferenceEffective: true });
    expect(written.json().preferenceMirrorDegraded).toBeUndefined();
    const effective = (await app.inject({ method: "GET", url: "/api/preferences/effective?projectId=7" })).json();
    expect(effective.layeredPreferenceEffective).toBe(true);
  });

  it("separates an in-process mirror degradation from a legacy deployment", async () => {
    const failing = new InMemoryStore();
    vi.spyOn(failing, "upsertRunPreference").mockRejectedValue(new Error("db down"));
    const degrader = await preferenceApp({
      providerAuthDir: await providerDir(),
      store: failing,
    });
    await degrader.app.inject({ method: "PUT", url: "/api/preferences/system", payload: { defaultAgent: null } });

    // The flag is process-wide, so a healthy app in the same process sees it.
    const { app } = await preferenceApp({ projectAccess: () => 40 });
    const view = (await app.inject({ method: "GET", url: "/api/preferences/project/7" })).json();
    expect(view.layeredPreferenceEffective).toBe(false);
    expect(view.preferenceMirrorDegraded).toBe(true);
  });

  it("answers 503 default_agent_unavailable, not 500, when the selection cannot persist", async () => {
    const { app } = await preferenceApp({
      providerAuthDir: await providerDir(),
      defaultAgentSelectionThrows: true,
    });
    const response = await app.inject({
      method: "PUT",
      url: "/api/preferences/system",
      payload: { defaultAgent: "claude" },
    });
    expect(response.statusCode).toBe(503);
    expect(response.json().code).toBe("default_agent_unavailable");
  });

  it("still records the system row when the deployment has nowhere to persist a default agent", async () => {
    // Without PROVIDER_AUTH_DIR the selection object still EXISTS (only
    // `writable: false`), and refusing the whole save there left such a
    // deployment unable to record any system preference at all — including the
    // models, whose only home under enforce is the row.
    const { app, store, set, reset } = await preferenceApp({
      unwritableDefaultAgent: true,
    });
    const response = await app.inject({
      method: "PUT",
      url: "/api/preferences/system",
      payload: { defaultAgent: null, perAgent: { codex: { model: "m1" } } },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().legacyMirrorSkipped).toEqual({ models: true, defaultAgent: true });
    expect(set).not.toHaveBeenCalled();
    expect(reset).not.toHaveBeenCalled();
    expect(await store.getRunPreference({ scopeKind: "system" })).toMatchObject({
      perAgent: { codex: { model: "m1" } },
    });
  });
});

describe("scoped preference credential routes", () => {
  async function routedApp(projectPath?: () => Promise<string>) {
    const store = new InMemoryStore();
    const cache = createCredentialResolverCache();
    const gitlab = {
      getUser: vi.fn(async (id: number) => ({ id, username: "alice", state: "active" })),
      getProjectMemberAll: vi.fn(async () => ({ access_level: 40 })),
      getGroupMemberAll: vi.fn(async () => ({ access_level: 40 })),
    };
    const gate = createTaskLaunchGate({ store, cache, gitlab, config: {} });
    const resolveScopeCredential = vi.fn(gate.resolveScopeCredential!);
    const harness = await preferenceApp({
      store, projectAccess: () => 40, groupAccess: () => 40,
      resolveScopeCredential, ...(projectPath ? { projectPath } : {}),
    });
    const bind = async (targetKind: "project" | "group" | "system", targetRef?: string, native = false, mapped = true) => {
      const credential = await store.createCredential({
        ...(native ? { agent: "opencode" as const } : {}),
        method: native ? "apikey" : "openai_chat", label: "provider", ownerGitlabUserId: ALICE, ownerUsername: "alice",
      });
      return store.createCredentialBinding({
        credentialId: credential.id, runnerAgent: "opencode", targetKind,
        ...(targetRef ? { targetRef } : {}),
        ...(!native && mapped ? { modelMapping: { model: "mapped-model" } } : {}), boundByUserId: ALICE,
      });
    };
    return { ...harness, gitlab, cache, resolveScopeCredential, bind };
  }

  it.each([
    ["project", "project", "7"], ["group", "group", "fe/team"],
    ["project", "group", "fe/team"], ["group", "group", "fe"],
    ["project", "system", undefined], ["group", "system", undefined],
  ] as const)("reports the %s preference's provider inherited from %s/%s", async (scope, kind, ref) => {
    const { app, bind } = await routedApp();
    try {
      await bind(kind, ref);
      const url = `/api/preferences/${scope}/${scope === "project" ? "7" : "fe%2Fteam"}`;
      const read = await app.inject({ method: "GET", url });
      expect(read.statusCode).toBe(200);
      expect(read.json().providerRoutedAgents).toEqual(["opencode"]);
      const saved = await app.inject({ method: "PUT", url, payload: { perAgent: { opencode: { effort: "high" } } } });
      expect(saved.statusCode).toBe(200);
      expect(saved.json()).toMatchObject({ providerRoutedAgents: ["opencode"], perAgent: { opencode: { model: null, effort: "high" } } });
      // Never disclose the parent credential's owner, id or encrypted material.
      expect(JSON.stringify(read.json())).not.toContain("credentialId");
    } finally { await app.close(); }
  });

  it.each(["project", "group"] as const)("refreshes %s routes across native override, unbind and mapping edits", async (scope) => {
    const { app, store, bind } = await routedApp();
    try {
      await bind("system");
      const ref = scope === "project" ? "7" : "fe/team";
      const url = `/api/preferences/${scope}/${encodeURIComponent(ref)}`;
      const current = async () => (await app.inject({ method: "GET", url })).json().providerRoutedAgents;
      expect(await current()).toEqual(["opencode"]);
      const native = await bind(scope, ref, true);
      expect(await current()).toEqual([]);
      const custom = await bind(scope, ref, false, false);
      // An incomplete Provider binding is not an effective route.
      expect(await current()).toEqual([]);
      await store.updateCredentialBindingModelMapping(custom.id, { model: "new-model" });
      await store.prioritizeCredentialBinding(custom.id, "2030-01-01T00:00:00.000Z");
      expect(await current()).toEqual(["opencode"]);
      await store.deleteCredentialBinding(custom.id);
      expect(await current()).toEqual([]);
      await store.deleteCredentialBinding(native.id);
      expect(await current()).toEqual(["opencode"]);
    } finally { await app.close(); }
  });

  it("keeps an unavailable inherited route distinct from a native route and refuses a partial save", async () => {
    const { app, store, bind, gitlab, cache } = await routedApp();
    try {
      await bind("group", "fe/team");
      gitlab.getUser.mockRejectedValue(new Error("GitLab unavailable"));
      const url = "/api/preferences/project/7";
      const read = await app.inject({ method: "GET", url });
      expect(read.statusCode).toBe(503);
      expect(read.json().code).toBe("access_check_unavailable");
      expect((await app.inject({ method: "PUT", url, payload: { defaultAgent: "opencode" } })).statusCode).toBe(503);
      expect(await store.getRunPreference({ scopeKind: "project", scopeRef: "7" })).toBeUndefined();
      gitlab.getUser.mockResolvedValue({ id: ALICE, username: "alice", state: "active" });
      expect((await app.inject({ method: "GET", url })).json().providerRoutedAgents).toEqual(["opencode"]);
      cache.invalidateAll();
      gitlab.getGroupMemberAll.mockResolvedValue({ access_level: 0 });
      expect((await app.inject({ method: "GET", url })).json().providerRoutedAgents).toEqual([]);
    } finally { await app.close(); }
  });

  it("does not guess the project's parent route when namespace lookup fails", async () => {
    const { app, bind, resolveScopeCredential } = await routedApp(async () => { throw new Error("unavailable"); });
    try {
      await bind("system");
      expect((await app.inject({ method: "GET", url: "/api/preferences/project/7" })).statusCode).toBe(503);
      expect(resolveScopeCredential).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });
});
