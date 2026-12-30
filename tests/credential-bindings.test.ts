import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { encryptCustomProviderSecret } from "../apps/server/src/custom-provider.ts";
import { createCredentialResolverCache } from "../apps/server/src/credential-resolver.ts";
import { registerCredentialBindingRoutes } from "../apps/server/src/http/credential-bindings.ts";
import { InMemoryStore, type AgentCredentialRecord } from "../apps/server/src/store.ts";
import { createTaskLaunchGate } from "../apps/server/src/task-launch-request.ts";
import { parseEncryptionKey } from "../apps/server/src/token-cipher.ts";
import { SIGNED_IN_USER_ID, bindingApp } from "./helpers/credential-bindings.ts";
import { config } from "./helpers/gitlab-project-connect.ts";

const MANAGER_CONFIG = { agentAuthManagerUsers: ["alice"] };

async function seedCredential(
  store: InMemoryStore,
  overrides: Partial<AgentCredentialRecord> = {},
): Promise<AgentCredentialRecord> {
  return store.createCredential({
    agent: "codex",
    method: "apikey",
    label: "Alice codex",
    ownerGitlabUserId: SIGNED_IN_USER_ID,
    ownerUsername: "alice",
    storageDir: "/secret/dir",
    fingerprint: "fp-1",
    verifiedOk: true,
    verificationCode: "ok",
    ...overrides,
  } as Parameters<InMemoryStore["createCredential"]>[0]);
}

describe("credential binding API", () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    ["oauth", "exit_nonzero", true],
    ["oauth", "upstream_unconfirmed", undefined],
    ["apikey", "exit_nonzero", undefined],
  ] as const)("only flags a rejected Codex login for %s with %s", async (method, verificationCode, expected) => {
    const { app, store, headers } = await bindingApp({ projectAccess: () => 40 });
    const credential = await seedCredential(store, { method, verifiedOk: false, verificationCode });
    await store.createCredentialBinding({ credentialId: credential.id, runnerAgent: "codex",
      targetKind: "project", targetRef: "7", boundByUserId: SIGNED_IN_USER_ID });
    const response = await app.inject({ method: "GET", url: "/api/projects/7/credential-bindings", headers });
    const [binding] = response.json().bindings;
    expect(binding.loginRejected).toBe(expected);
    expect(binding).not.toHaveProperty("verificationCode");
  });

  it("projects a binding without any secret material", async () => {
    const { app, store, headers } = await bindingApp({ projectAccess: () => 40 });
    const credential = await seedCredential(store);
    const created = await app.inject({
      method: "POST",
      url: "/api/projects/7/credential-bindings",
      headers,
      payload: { credentialId: credential.id },
    });

    expect(created.statusCode).toBe(201);
    const view = created.json();
    for (const key of ["storageDir", "encryptedMaterial", "verificationCode", "fingerprint", "credential"]) {
      expect(view).not.toHaveProperty(key);
    }
    expect(view).toMatchObject({
      credentialId: credential.id,
      label: "Alice codex",
      ownerUsername: "alice",
      targetKind: "project",
      targetRef: "7",
      targetLabel: "fe/project-7",
      boundByUserId: SIGNED_IN_USER_ID,
      method: "apikey",
      agent: "codex",
      runnerAgent: "codex",
      verifiedOk: true,
    });

    const listed = await app.inject({ method: "GET", url: "/api/projects/7/credential-bindings", headers });
    expect(listed.statusCode).toBe(200);
    expect(listed.json().bindings).toHaveLength(1);
    expect(listed.json().canUnbindOthers).toBe(true);
    expect(listed.json().bindings[0]).not.toHaveProperty("storageDir");
  });

  it.each(["project", "group"] as const)("lets Developers contribute independently without replacing another member's primary (%s)", async (targetKind) => {
    const { app, store, headers } = await bindingApp({ projectAccess: () => 30, groupAccess: () => 30 });
    const targetRef = targetKind === "project" ? "7" : "fe/alpha";
    const url = targetKind === "project" ? "/api/projects/7/credential-bindings" : "/api/groups/fe%2Falpha/credential-bindings";
    const otherQuota = { source: "codex" as const, observedAt: Date.now(), windows: [{ unit: "percent" as const, minutes: 300, remaining: 58 }] };
    const other = await seedCredential(store, { ownerGitlabUserId: 99, ownerUsername: "bob", quota: otherQuota });
    const main = await store.createCredentialBinding({ credentialId: other.id, runnerAgent: "codex",
      targetKind, targetRef, boundByUserId: 99 });
    const otherFallbackCred = await seedCredential(store, { ownerGitlabUserId: 100, ownerUsername: "carol", label: "Carol" });
    const otherFallback = await store.createCredentialBinding({ credentialId: otherFallbackCred.id, runnerAgent: "codex",
      targetKind, targetRef, boundByUserId: 100, projectFallback: true, suspendedFor: ["codex"] });
    const add = (credentialId: string) => app.inject({ method: "POST", url, headers,
      payload: { credentialId, runnerAgent: "codex", projectFallback: true, asFallback: true } });
    expect((await add(other.id)).statusCode).toBe(403);
    const mine = await seedCredential(store);
    const response = await add(mine.id);
    expect(response.statusCode).toBe(201);
    const id = response.json().id;
    // Developer cannot promote another member's fallback
    expect((await app.inject({ method: "PUT", url: url + "/" + otherFallback.id + "/priority", headers })).statusCode).toBe(403);
    expect(await store.getCredentialBinding(main.id)).toEqual(main);
    const list = async () => (await app.inject({ method: "GET", headers, url })).json();
    expect((await list()).bindings).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: main.id, effective: true, quota: otherQuota }),
      expect.objectContaining({ id, effective: false, projectFallback: true }),
    ]));
    // Developer CAN promote their own fallback, moving the previous primary into the shared fallback queue
    expect((await app.inject({ method: "PUT", url: url + "/" + id + "/priority", headers })).statusCode).toBe(200);
    expect(await store.getCredentialBinding(main.id)).toMatchObject({ projectFallback: true, suspendedFor: ["codex"] });
    expect((await list()).bindings).toEqual(expect.arrayContaining([
      expect.objectContaining({ id, effective: true }),
      expect.objectContaining({ id: main.id, effective: false, projectFallback: true }),
    ]));
    expect((await app.inject({ method: "DELETE", headers, url: url + "/" + id })).statusCode).toBe(204);
    await store.updateCredential(other.id, { disabledReason: "manual" });
    expect(await list()).toMatchObject({
      projectFallbackAgents: ["codex"],
      bindings: expect.arrayContaining([expect.objectContaining({ id: otherFallback.id, effective: true })]),
    });
  });

  it.each(["project", "group"] as const)("lets a system admin with Developer access promote another member's fallback (%s)", async (targetKind) => {
    const { app, store, headers } = await bindingApp({ overrides: MANAGER_CONFIG, projectAccess: () => 30, groupAccess: () => 30 });
    const targetRef = targetKind === "project" ? "7" : "fe/alpha";
    const url = targetKind === "project" ? "/api/projects/7/credential-bindings" : "/api/groups/fe%2Falpha/credential-bindings";
    const bob = await seedCredential(store, { ownerGitlabUserId: 99, ownerUsername: "bob", label: "Bob" });
    const carol = await seedCredential(store, { ownerGitlabUserId: 100, ownerUsername: "carol", label: "Carol" });
    const main = await store.createCredentialBinding({ credentialId: bob.id, runnerAgent: "codex", targetKind, targetRef, boundByUserId: 99 });
    const fallback = await store.createCredentialBinding({ credentialId: carol.id, runnerAgent: "codex", targetKind, targetRef, boundByUserId: 100, projectFallback: true, suspendedFor: ["codex"] });
    const listed = await app.inject({ method: "GET", headers, url });
    expect(listed.json()).toMatchObject({ canPrioritize: true, canUnbindOthers: true });
    expect((await app.inject({ method: "PUT", headers, url: `${url}/${fallback.id}/priority` })).statusCode).toBe(200);
    expect(await store.getCredentialBinding(main.id)).toMatchObject({ projectFallback: true, suspendedFor: ["codex"] });
  });

  it.each(["project", "group"] as const)("lets only the owner rejoin a paused exact binding without replacing the current primary (%s)", async (targetKind) => {
    const { app, store, headers } = await bindingApp({ projectAccess: () => 30, groupAccess: () => 30 });
    const targetRef = targetKind === "project" ? "7" : "fe/alpha";
    const url = targetKind === "project" ? "/api/projects/7/credential-bindings" : "/api/groups/fe%2Falpha/credential-bindings";
    const other = await seedCredential(store, { ownerGitlabUserId: 99, ownerUsername: "bob" });
    const mine = await seedCredential(store);
    const scope = { targetKind, targetRef, runnerAgent: "codex" } as const;
    const primary = await store.createCredentialBinding({ ...scope, credentialId: other.id, boundByUserId: 99 });
    const paused = await store.createCredentialBinding({ ...scope, credentialId: mine.id, boundByUserId: SIGNED_IN_USER_ID,
      suspendedFor: ["codex"], modelMapping: { model: "example" } });
    const post = (credentialId: string, resumeId: string) => app.inject({ method: "POST", headers, url,
      payload: { credentialId, resumeId, runnerAgent: "codex" } });
    expect((await post(other.id, primary.id)).statusCode).toBe(403);
    expect((await post(mine.id, primary.id)).statusCode).toBe(409);
    const result = await post(mine.id, paused.id);
    expect(result.statusCode).toBe(201);
    expect(await store.getCredentialBinding(paused.id)).toMatchObject({ projectFallback: true, modelMapping: { model: "example" } });
    expect((await post(mine.id, paused.id)).statusCode).toBe(409);
    expect(await store.getCredentialBinding(primary.id)).toEqual(primary);
  });

  it("binds one Copilot credential independently to Codex and Claude, then switches priority", async () => {
    const { app, store, headers } = await bindingApp({ projectAccess: () => 40 });
    const credential = await seedCredential(store, { agent: undefined, method: "copilot", storageDir: undefined });

    const codex = await app.inject({
      method: "POST",
      url: "/api/projects/7/credential-bindings",
      headers,
      payload: { credentialId: credential.id, runnerAgent: "codex" },
    });
    const claude = await app.inject({
      method: "POST",
      url: "/api/projects/7/credential-bindings",
      headers,
      payload: { credentialId: credential.id, runnerAgent: "claude" },
    });
    expect(codex.statusCode).toBe(201);
    expect(claude.statusCode).toBe(201);
    expect([codex.json().runnerAgent, claude.json().runnerAgent]).toEqual(["codex", "claude"]);

    const selected = await app.inject({
      method: "PUT",
      url: `/api/projects/7/credential-bindings/${codex.json().id}/priority`,
      headers,
    });
    expect(selected.statusCode).toBe(200);
    expect(selected.json().runnerAgent).toBe("codex");
    expect((await store.listCredentialBindingsByTarget("project", "7"))[0]?.id).toBe(codex.json().id);

    const invalid = await app.inject({
      method: "POST",
      url: "/api/projects/7/credential-bindings",
      headers,
      payload: { credentialId: credential.id, runnerAgent: "opencode" },
    });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().code).toBe("invalid_request");
  });

  it("rotates a private ordered chain and rejects a stale or foreign fallback", async () => {
    const { app, store, headers } = await bindingApp({ projectAccess: () => 40 });
    const url = "/api/projects/7/credential-bindings";
    const bind = async (label: string, asFallback = false) => {
      const credential = await seedCredential(store, { label });
      const response = await app.inject({ method: "POST", url, headers, payload: { credentialId: credential.id, asFallback } });
      expect(response.statusCode).toBe(201);
      return response.json().id as string;
    };
    const a = await bind("A"), b = await bind("B", true), c = await bind("C", true);
    const primary = async () => (await app.inject({ method: "GET", url, headers })).json().bindings
      .find((row: { primary?: boolean }) => row.primary);
    const put = async (revision: string, ids: string[]) => (await app.inject({
      method: "PUT", headers, url: url + "/" + a + "/fallbacks", payload: { revision, ids },
    })).statusCode;
    const { revision } = await primary();
    expect(await put(revision, [a])).toBe(400);
    expect(await put(revision, [b, b])).toBe(400);
    const other = await seedCredential(store, { ownerGitlabUserId: 99, ownerUsername: "bob", label: "D" });
    const foreign = await store.createCredentialBinding({ credentialId: other.id, targetKind: "project", targetRef: "7",
      boundByUserId: 99, runnerAgent: "codex", suspendedFor: ["codex"] });
    expect(await put(revision, [foreign.id])).toBe(400);
    expect(await put(revision, [b, c])).toBe(200);
    expect(await put(revision, [c])).toBe(409);
    expect(await put((await primary()).revision, [c, b])).toBe(200);
    expect((await app.inject({ method: "PUT", headers, url: url + "/" + b + "/priority" })).statusCode).toBe(200);
    expect(await primary()).toMatchObject({ id: b, fallbackIds: [a, c] });
    const current = await store.getCredentialBinding(b);
    await store.updateCredential(current!.credentialId, { disabledReason: "manual" });
    const list = await app.inject({ method: "GET", url, headers });
    expect(list.json().bindings.find((row: { effective: boolean }) => row.effective)?.id).toBe(a);
  });

  it.each(["project", "group"] as const)("lets a Maintainer promote another member’s fallback and keeps the old primary usable (%s)", async (targetKind) => {
    const store = new InMemoryStore();
    const alice = await seedCredential(store);
    const bobQuota = { source: "codex" as const, observedAt: Date.now(), windows: [{ unit: "percent" as const, minutes: 300, remaining: 42 }] };
    const bob = await seedCredential(store, { ownerGitlabUserId: 99, ownerUsername: "bob", label: "Bob", quota: bobQuota });
    const gate = createTaskLaunchGate({
      config: {}, store, cache: createCredentialResolverCache(), memoTtlMs: 0,
      gitlab: {
        getUser: async (id) => ({ id, username: id === 99 ? "bob" : "alice", state: "active" }),
        getProjectMemberAll: async () => ({ access_level: 40 }),
        getGroupMemberAll: async () => ({ access_level: 40 }),
      },
    });
    const app = Fastify();
    let viewer = alice;
    app.addHook("preHandler", async (request) => {
      (request as { gitlabUser?: unknown }).gitlabUser = {
        id: viewer.ownerGitlabUserId, username: viewer.ownerUsername, scopes: ["api", "write_repository"],
        accessToken: "token", accessTokenExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      };
    });
    registerCredentialBindingRoutes(app, {
      store, config: { gitlabUrl: "https://gitlab.example", agentAuthManagerUsers: [] },
      userAuth: { enabled: true, projectAccessLevel: async () => 40, groupAccessLevel: async () => 40,
        projectAccessWithPath: async () => ({ level: 40, path: "fe/x" }) },
      gitlabUserClientFactory: () => ({ getProject: async () => ({ id: 7, path_with_namespace: "fe/x" }) }),
      resolveTargetCredential: gate.resolveTargetCredential,
    });
    const url = targetKind === "project" ? "/api/projects/7/credential-bindings" : "/api/groups/fe%2Falpha/credential-bindings";
    const list = async () => (await app.inject({ method: "GET", url })).json().bindings;
    const bind = async () => (await app.inject({ method: "POST", url, payload: { credentialId: viewer.id } })).json().id;
    try {
      const first = await bind();
      viewer = bob;
      expect(await list()).toMatchObject([{ id: first, effective: true }]);
      const second = await bind();
      expect(await list()).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: second, projectFallback: true, effective: false }),
        expect.objectContaining({ id: first, effective: true }),
      ]));
      viewer = alice;
      const shared = (await list()).find((row: {id: string}) => row.id === second);
      expect(shared).toMatchObject({ ownerUsername: "bob", projectFallback: true, quota: bobQuota });
      expect(shared).not.toHaveProperty("revision");
      for (const [method, suffix] of [["PUT", "model-mapping"], ["GET", "models"]] as const) {
        expect((await app.inject({ method, url: `${url}/${second}/${suffix}` })).statusCode).toBe(403);
      }
      expect((await app.inject({ method: "PUT", url: `${url}/${second}/priority` })).statusCode).toBe(200);
      expect(await list()).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: second, effective: true }),
        expect.objectContaining({ id: first, projectFallback: true, effective: false }),
      ]));
      expect((await app.inject({ method: "DELETE", url: `${url}/${second}` })).statusCode).toBe(204);
      expect(await list()).toMatchObject([{ id: first, effective: true }]);
    } finally {
      await app.close();
    }
  });

  it("marks the eligible fallback effective and rejects prioritizing an owner who lost project access", async () => {
    const store = new InMemoryStore();
    const validCredential = await seedCredential(store);
    const invalidCredential = await seedCredential(store, {
      label: "Bob codex",
      ownerGitlabUserId: 99,
      ownerUsername: "bob",
    });
    const fallback = await store.createCredentialBinding({
      credentialId: validCredential.id,
      runnerAgent: "codex",
      targetKind: "project",
      targetRef: "7",
      boundByUserId: SIGNED_IN_USER_ID,
      boundAt: "2026-09-17T10:00:00.000Z",
    });
    const invalid = await store.createCredentialBinding({
      credentialId: invalidCredential.id,
      runnerAgent: "codex",
      targetKind: "project",
      targetRef: "7",
      boundByUserId: 99,
      boundAt: "2026-09-17T11:00:00.000Z",
    });
    const gate = createTaskLaunchGate({
      config: {},
      store,
      gitlab: {
        getUser: async (id) => ({ id, username: id === 99 ? "bob" : "alice", state: "active" }),
        getProjectMemberAll: async (_projectId, userId) => ({ access_level: userId === 99 ? 0 : 30 }),
        getGroupMemberAll: async () => ({ access_level: 0 }),
      },
      cache: createCredentialResolverCache(),
      memoTtlMs: 0,
    });
    const app = Fastify();
    app.addHook("preHandler", async (request) => {
      (request as { gitlabUser?: unknown }).gitlabUser = {
        id: SIGNED_IN_USER_ID,
        username: "alice",
        scopes: ["api", "write_repository"],
        accessToken: "token",
        accessTokenExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      };
    });
    registerCredentialBindingRoutes(app, {
      store,
      config: { gitlabUrl: "https://gitlab.example", agentAuthManagerUsers: [] },
      userAuth: { enabled: true, projectAccessLevel: async () => 40, groupAccessLevel: async () => 40,
        projectAccessWithPath: async () => ({ level: 40, path: "fe/x" }) } as never,
      gitlabUserClientFactory: () => ({ getProject: async () => ({ id: 7, path_with_namespace: "fe/x" }) }),
      resolveTargetCredential: gate.resolveTargetCredential,
    });

    const listed = await app.inject({ method: "GET", url: "/api/projects/7/credential-bindings" });
    expect(listed.statusCode).toBe(200);
    expect(listed.json().bindings.find((binding: { id: string }) => binding.id === fallback.id)?.effective).toBe(true);
    expect(listed.json().bindings).toHaveLength(1);

    const selected = await app.inject({
      method: "PUT",
      url: `/api/projects/7/credential-bindings/${invalid.id}/priority`,
    });
    expect(selected.statusCode).toBe(403);
    expect(selected.json().code).toBe("not_credential_owner");
  });

  it("reports which runner a legacy Copilot wildcard wins when an exact binding wins the other", async () => {
    const store = new InMemoryStore();
    const native = await seedCredential(store);
    const copilot = await seedCredential(store, { agent: undefined, method: "copilot", storageDir: undefined });
    const exact = await store.createCredentialBinding({
      credentialId: native.id, runnerAgent: "codex", targetKind: "project", targetRef: "7",
      boundByUserId: SIGNED_IN_USER_ID, boundAt: "2026-09-17T10:00:00.000Z",
    });
    const wildcard = await store.createCredentialBinding({
      credentialId: copilot.id, targetKind: "project", targetRef: "7",
      boundByUserId: SIGNED_IN_USER_ID, boundAt: "2026-09-17T11:00:00.000Z",
    });
    const gate = createTaskLaunchGate({
      config: {}, store, cache: createCredentialResolverCache(),
      gitlab: {
        getUser: async (id) => ({ id, username: "alice", state: "active" }),
        getProjectMemberAll: async () => ({ access_level: 40 }),
        getGroupMemberAll: async () => ({ access_level: 40 }),
      },
    });
    const app = Fastify();
    app.addHook("preHandler", async (request) => {
      (request as { gitlabUser?: unknown }).gitlabUser = {
        id: SIGNED_IN_USER_ID, username: "alice", scopes: ["api", "write_repository"], accessToken: "token",
        accessTokenExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      };
    });
    registerCredentialBindingRoutes(app, {
      store, config: { gitlabUrl: "https://gitlab.example", agentAuthManagerUsers: [] },
      userAuth: { enabled: true, projectAccessLevel: async () => 40, groupAccessLevel: async () => 40,
        projectAccessWithPath: async () => ({ level: 40, path: "fe/x" }) },
      gitlabUserClientFactory: () => ({ getProject: async () => ({ id: 7, path_with_namespace: "fe/x" }) }),
      resolveTargetCredential: gate.resolveTargetCredential,
    });
    try {
      const listed = await app.inject({ method: "GET", url: "/api/projects/7/credential-bindings" });
      expect(listed.statusCode).toBe(200);
      expect(listed.json().bindings).toMatchObject([
        { id: wildcard.id, effective: true, effectiveForAgents: ["claude"] },
        { id: exact.id, effective: true, effectiveForAgents: ["codex"] },
      ]);
    } finally {
      await app.close();
    }
  });

  it.each([
    ["project", "owner"], ["project", "membership"],
    ["group", "owner"], ["group", "membership"],
  ] as const)("reports unavailable %s bindings when the credential %s lookup fails", async (targetKind, failedLookup) => {
    const store = new InMemoryStore();
    const ownerId = 99;
    const credential = await seedCredential(store, { ownerGitlabUserId: ownerId, ownerUsername: "bob" });
    const cache = createCredentialResolverCache();
    let unavailable = true;
    let accessLevel = 30;
    const member = async () => {
      if (unavailable && failedLookup === "membership") throw new Error("GitLab unavailable");
      return { access_level: accessLevel };
    };
    const gate = createTaskLaunchGate({
      config: {}, store, cache, memoTtlMs: 0,
      gitlab: {
        getUser: async (id) => {
          if (unavailable && failedLookup === "owner") throw new Error("GitLab unavailable");
          return { id, username: "bob", state: "active" };
        },
        getProjectMemberAll: member,
        getGroupMemberAll: member,
      },
    });
    const app = Fastify();
    app.addHook("preHandler", async (request) => {
      (request as { gitlabUser?: unknown }).gitlabUser = {
        id: SIGNED_IN_USER_ID, username: "alice", scopes: ["api", "write_repository"], accessToken: "token",
        accessTokenExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      };
    });
    registerCredentialBindingRoutes(app, {
      store,
      config: { gitlabUrl: "https://gitlab.example", agentAuthManagerUsers: [] },
      // The caller is authorized; only the credential owner's lookup fails.
      userAuth: { enabled: true, projectAccessLevel: async () => 40, groupAccessLevel: async () => 40,
        projectAccessWithPath: async () => ({ level: 40, path: "fe/x" }) },
      gitlabUserClientFactory: () => ({ getProject: async () => ({ id: 7, path_with_namespace: "fe/x" }) }),
      resolveTargetCredential: gate.resolveTargetCredential,
    });
    const targetRef = targetKind === "project" ? "7" : "fe/alpha";
    const url = targetKind === "project" ? "/api/projects/7/credential-bindings" : "/api/groups/fe%2Falpha/credential-bindings";
    try {
      const empty = await app.inject({ method: "GET", url });
      expect(empty.statusCode).toBe(200);
      expect(empty.json().bindings).toEqual([]);
      const binding = await store.createCredentialBinding({
        credentialId: credential.id, runnerAgent: "codex", targetKind, targetRef, boundByUserId: ownerId,
      });
      const failed = await app.inject({ method: "GET", url });
      expect(failed.statusCode).toBe(503);
      expect(failed.json()).toMatchObject({ code: "access_check_unavailable" });
      expect(failed.json()).not.toHaveProperty("bindings");
      expect(await store.getCredentialBinding(binding.id)).toEqual(binding);

      unavailable = false;
      const recovered = await app.inject({ method: "GET", url });
      expect(recovered.statusCode).toBe(200);
      expect(recovered.json().bindings).toMatchObject([{ id: binding.id, effective: true }]);

      await store.updateCredential(credential.id, { quota: { source: "codex", observedAt: Date.now(),
        windows: [{ unit: "percent", remaining: 0, minutes: 300, resetsAt: Date.now() + 60000 }] } });
      const depleted = await app.inject({ method: "GET", url });
      expect(depleted.json()).toEqual({ bindings: [], exhaustedAgents: ["codex"], canUnbindOthers: true, canPrioritize: true });

      accessLevel = 0;
      cache.invalidateOwner(ownerId);
      const denied = await app.inject({ method: "GET", url });
      expect(denied.statusCode).toBe(200);
      expect(denied.json().bindings).toEqual([]);
      expect(denied.json()).not.toHaveProperty("exhaustedAgents");
    } finally {
      await app.close();
    }
  });

  it("stores and serves a Copilot model mapping on one runner binding", async () => {
    const listModelsForCredential = vi.fn(async () => ({
      models: [{ id: "gpt-5.1", name: "GPT 5.1" }],
      fetchedAt: "2026-09-17T12:00:00.000Z",
    }));
    const { app, store, headers } = await bindingApp({
      projectAccess: () => 40,
      copilotAuth: { listModelsForCredential } as never,
    });
    const credential = await seedCredential(store, { agent: undefined, method: "copilot", storageDir: undefined });
    const created = await app.inject({
      method: "POST",
      url: "/api/projects/7/credential-bindings",
      headers,
      payload: { credentialId: credential.id, runnerAgent: "codex" },
    });

    const saved = await app.inject({
      method: "PUT",
      url: `/api/projects/7/credential-bindings/${created.json().id}/model-mapping`,
      headers,
      payload: { models: { model: "gpt-5.1" } },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({
      runnerAgent: "codex",
      modelMapping: { model: "gpt-5.1" },
      modelSlots: [{ key: "model", model: "gpt-5.1" }],
    });
    expect((await store.getCredentialBinding(created.json().id))?.modelMapping).toEqual({ model: "gpt-5.1" });

    const models = await app.inject({
      method: "GET",
      url: `/api/projects/7/credential-bindings/${created.json().id}/models?refresh=1`,
      headers,
    });
    expect(models.statusCode).toBe(200);
    expect(models.json().models).toEqual([{ id: "gpt-5.1", name: "GPT 5.1" }]);
    expect(listModelsForCredential).toHaveBeenCalledWith(credential.id, { forceRefresh: true });

    const invalid = await app.inject({
      method: "PUT",
      url: `/api/projects/7/credential-bindings/${created.json().id}/model-mapping`,
      headers,
      payload: { models: { unknown: "gpt-5.1" } },
    });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().code).toBe("invalid_request");
  });

  it("binds a custom provider only to compatible runners, requires its model and reuses the mapping", async () => {
    const { app, store, headers } = await bindingApp({ projectAccess: () => 40, groupAccess: () => 40 });
    const credential = await seedCredential(store, {
      agent: undefined,
      method: "anthropic_messages",
      storageDir: undefined,
      encryptedMaterial: encryptCustomProviderSecret(
        { baseUrl: "https://provider.example/v1", apiKey: "secret-key" },
        parseEncryptionKey(config().gitlabUserTokenEncryptionKey),
      ),
    });
    const rejected = await app.inject({
      method: "POST",
      url: "/api/projects/7/credential-bindings",
      headers,
      payload: { credentialId: credential.id, runnerAgent: "codex" },
    });
    expect(rejected.statusCode).toBe(400);

    const created = await app.inject({
      method: "POST",
      url: "/api/projects/7/credential-bindings",
      headers,
      payload: { credentialId: credential.id, runnerAgent: "opencode" },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json().modelSlots).toEqual([
      { key: "model", label: "模型", defaultModel: "", required: true },
    ]);

    const missing = await app.inject({
      method: "PUT",
      url: `/api/projects/7/credential-bindings/${created.json().id}/model-mapping`,
      headers,
      payload: { models: {} },
    });
    expect(missing.statusCode).toBe(400);

    const saved = await app.inject({
      method: "PUT",
      url: `/api/projects/7/credential-bindings/${created.json().id}/model-mapping`,
      headers,
      payload: { models: { model: "claude-sonnet-5" } },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().modelMapping).toEqual({ model: "claude-sonnet-5" });

    const reused = await app.inject({
      method: "POST",
      url: "/api/groups/fe%2Falpha/credential-bindings",
      headers,
      payload: { credentialId: credential.id, runnerAgent: "opencode" },
    });
    expect(reused.statusCode).toBe(201);
    expect(reused.json().modelMapping).toEqual({ model: "claude-sonnet-5" });
  });

  it.each([0, 20, 29])("refuses the project scope below Developer (level %i)", async (level) => {
    const { app, store, headers, projectAccessLevel } = await bindingApp({ projectAccess: () => level });
    const credential = await seedCredential(store);
    expect((await app.inject({ method: "GET", url: "/api/projects/7/credential-bindings", headers })).statusCode).toBe(403);
    const created = await app.inject({
      method: "POST",
      url: "/api/projects/7/credential-bindings",
      headers,
      payload: { credentialId: credential.id },
    });
    expect(created.statusCode).toBe(403);
    expect(created.json().code).toBe("forbidden");
    expect(projectAccessLevel).toHaveBeenCalled();
  });

  it.each(["project", "group"] as const)("allows an administrator to remove only an active %s binding", async targetKind => {
    const { app, store, headers } = await bindingApp({
      overrides: MANAGER_CONFIG, projectAccess: () => 30, groupAccess: () => 30,
    });
    const targetRef = targetKind === "project" ? "7" : "fe/alpha";
    const url = "/api/" + targetKind + "s/" + encodeURIComponent(targetRef) + "/credential-bindings";
    const add = async (label: string, suspendedFor: "codex"[]) => {
      const row = await seedCredential(store, { label, ownerGitlabUserId: 99, ownerUsername: "bob" });
      return store.createCredentialBinding({ targetKind, targetRef, credentialId: row.id,
        boundByUserId: 99, runnerAgent: "codex", suspendedFor });
    };
    const current = await add("active", []);
    const hidden = await add("inactive", ["codex"]);
    const list = (await app.inject({ method: "GET", url, headers })).json();
    expect(list.canUnbindOthers).toBe(true);
    expect(list.bindings.map((row: { id: string }) => row.id)).toEqual([current.id]);
    expect((await app.inject({ method: "DELETE", url: url + "/" + hidden.id, headers })).statusCode).toBe(404);
    expect((await app.inject({ method: "DELETE", url: url + "/" + current.id, headers })).statusCode).toBe(204);
    expect(await store.getCredentialBinding(hidden.id)).toBeDefined();
  });

  it.each([30, 39])("refuses unbinding someone else's project row below Maintainer (level %i)", async (level) => {
    const { app, store, headers, projectAccessLevel } = await bindingApp({ projectAccess: () => level });
    const credential = await seedCredential(store, { ownerGitlabUserId: 99, ownerUsername: "bob" });
    const foreign = await store.createCredentialBinding({
      credentialId: credential.id,
      targetKind: "project",
      targetRef: "7",
      boundByUserId: 99,
    });
    const listed = await app.inject({ method: "GET", url: "/api/projects/7/credential-bindings", headers });
    expect(listed.json().canUnbindOthers).toBe(false);
    expect((await app.inject({
      method: "PUT",
      url: `/api/projects/7/credential-bindings/${foreign.id}/priority`,
      headers,
    })).statusCode).toBe(403);
    expect((await store.getCredentialBinding(foreign.id))?.boundByUserId).toBe(99);
    const removed = await app.inject({
      method: "DELETE",
      url: `/api/projects/7/credential-bindings/${foreign.id}`,
      headers,
    });
    expect(removed.statusCode).toBe(403);
    expect(removed.json()).toMatchObject({ code: "not_binding_owner", error: "只能解绑自己的绑定" });
    expect(await store.getCredentialBinding(foreign.id)).toBeDefined();
    expect(projectAccessLevel).toHaveBeenCalled();
  });

  it.each([40, 50])("lets a project Maintainer unbind someone else's row (level %i)", async (level) => {
    const { app, store, headers, projectAccessLevel } = await bindingApp({ projectAccess: () => level });
    const credential = await seedCredential(store);
    const foreign = await store.createCredentialBinding({
      credentialId: credential.id,
      targetKind: "project",
      targetRef: "7",
      boundByUserId: 99,
    });

    expect((await app.inject({ method: "GET", url: "/api/projects/7/credential-bindings", headers })).statusCode).toBe(200);
    expect(projectAccessLevel).toHaveBeenCalled();
    const removed = await app.inject({
      method: "DELETE",
      url: `/api/projects/7/credential-bindings/${foreign.id}`,
      headers,
    });
    expect(removed.statusCode).toBe(204);
    expect(await store.getCredentialBinding(foreign.id)).toBeUndefined();
    expect(projectAccessLevel).toHaveBeenCalled();
  });

  it("answers 503 when GitLab cannot confirm Developer access before an unbind", async () => {
    const { app, store, headers } = await bindingApp({ projectAccess: () => "unavailable" });
    const credential = await seedCredential(store);
    const foreign = await store.createCredentialBinding({
      credentialId: credential.id,
      targetKind: "project",
      targetRef: "7",
      boundByUserId: 99,
    });
    const removed = await app.inject({
      method: "DELETE",
      url: `/api/projects/7/credential-bindings/${foreign.id}`,
      headers,
    });
    expect(removed.statusCode).toBe(503);
    expect(removed.json().code).toBe("access_check_unavailable");
    expect(await store.getCredentialBinding(foreign.id)).toBeDefined();
  });

  it.each([30, 39])("refuses unbinding someone else's group row below Maintainer (level %i)", async (level) => {
    const { app, store, headers, groupAccessLevel } = await bindingApp({ groupAccess: () => level });
    const credential = await seedCredential(store);
    const foreign = await store.createCredentialBinding({
      credentialId: credential.id,
      targetKind: "group",
      targetRef: "fe/alpha",
      boundByUserId: 99,
    });
    const listed = await app.inject({ method: "GET", url: "/api/groups/fe%2Falpha/credential-bindings", headers });
    expect(listed.json().canUnbindOthers).toBe(false);
    const removed = await app.inject({
      method: "DELETE",
      url: `/api/groups/fe%2Falpha/credential-bindings/${foreign.id}`,
      headers,
    });
    expect(removed.statusCode).toBe(403);
    expect(removed.json().code).toBe("not_binding_owner");
    expect(await store.getCredentialBinding(foreign.id)).toBeDefined();
    expect(groupAccessLevel).toHaveBeenCalled();
  });

  it.each([40, 50])("lets a group Maintainer unbind someone else's row (level %i)", async (level) => {
    const { app, store, headers, groupAccessLevel } = await bindingApp({ groupAccess: () => level });
    const credential = await seedCredential(store);
    const foreign = await store.createCredentialBinding({
      credentialId: credential.id,
      targetKind: "group",
      targetRef: "fe/alpha",
      boundByUserId: 99,
    });
    const listed = await app.inject({ method: "GET", url: "/api/groups/fe%2Falpha/credential-bindings", headers });
    expect(listed.json().canUnbindOthers).toBe(true);
    const removed = await app.inject({
      method: "DELETE",
      url: `/api/groups/fe%2Falpha/credential-bindings/${foreign.id}`,
      headers,
    });
    expect(removed.statusCode).toBe(204);
    expect(await store.getCredentialBinding(foreign.id)).toBeUndefined();
    expect(groupAccessLevel).toHaveBeenCalled();
  });

  it("answers 503 when GitLab cannot confirm Developer access before a group unbind", async () => {
    const { app, store, headers } = await bindingApp({ groupAccess: () => "unavailable" });
    const credential = await seedCredential(store);
    const foreign = await store.createCredentialBinding({
      credentialId: credential.id,
      targetKind: "group",
      targetRef: "fe/alpha",
      boundByUserId: 99,
    });
    const removed = await app.inject({
      method: "DELETE",
      url: `/api/groups/fe%2Falpha/credential-bindings/${foreign.id}`,
      headers,
    });
    expect(removed.statusCode).toBe(503);
    expect(removed.json().code).toBe("access_check_unavailable");
    expect(await store.getCredentialBinding(foreign.id)).toBeDefined();
  });

  it.each([0, 20, 29])("refuses the group scope below Developer (level %i)", async (level) => {
    const { app, headers, groupAccessLevel } = await bindingApp({ groupAccess: () => level });
    const response = await app.inject({
      method: "GET",
      url: "/api/groups/fe%2Falpha/credential-bindings",
      headers,
    });
    expect(response.statusCode).toBe(403);
    expect(response.json().code).toBe("forbidden");
    expect(groupAccessLevel).toHaveBeenCalled();
  });

  it.each([30, 40, 50])("allows the group scope at Developer and above (level %i)", async (level) => {
    const { app, store, headers, groupAccessLevel } = await bindingApp({ groupAccess: () => level });
    const credential = await seedCredential(store);
    const created = await app.inject({
      method: "POST",
      url: "/api/groups/fe%2Falpha%2Fsub/credential-bindings",
      headers,
      payload: { credentialId: credential.id },
    });

    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({
      targetKind: "group",
      targetRef: "fe/alpha/sub",
      targetLabel: "fe/alpha/sub",
    });
    expect(groupAccessLevel).toHaveBeenCalled();
  });

  it("checks the deployment binding revision before deleting and keeps the credential", async () => {
    const { app, store, headers } = await bindingApp({ overrides: MANAGER_CONFIG });
    const credential = await seedCredential(store);
    const url = "/api/system/credential-bindings";
    const binding = await store.createCredentialBinding({
      credentialId: credential.id, targetKind: "system", boundByUserId: SIGNED_IN_USER_ID, runnerAgent: "codex",
    });
    const snapshot = async () => (await app.inject({ method: "GET", url, headers })).json().bindings[0].revision;
    const remove = (revision: string) => app.inject({ method: "DELETE", url: url + "/" + binding.id,
      headers: { ...headers, "if-match": JSON.stringify(revision) } });
    const initial = await snapshot();
    expect(initial).toMatch(/^[a-f0-9]{64}$/);
    await store.prioritizeCredentialBinding(binding.id, "2099-01-01T00:00:00Z");
    expect((await remove(initial)).statusCode).toBe(412);
    expect(await store.getCredentialBinding(binding.id)).toBeDefined();
    expect((await remove(await snapshot())).statusCode).toBe(204);
    expect(await store.getCredential(credential.id)).toBeDefined();
  });

  it("gates the system scope on the agent auth manager allowlist", async () => {
    const denied = await bindingApp({ overrides: { agentAuthManagerUsers: ["bob"] } });
    expect((await denied.app.inject({ method: "GET", url: "/api/system/credential-bindings", headers: denied.headers })).statusCode).toBe(403);

    const { app, store, headers } = await bindingApp({ overrides: MANAGER_CONFIG });
    const mine = await seedCredential(store);
    const theirs = await seedCredential(store, { ownerGitlabUserId: 99, ownerUsername: "bob", label: "Bob codex" });
    const created = await app.inject({
      method: "POST",
      url: "/api/system/credential-bindings",
      headers,
      payload: { credentialId: mine.id },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ targetKind: "system" });
    expect(created.json()).not.toHaveProperty("targetRef");

    const foreignBind = await app.inject({
      method: "POST",
      url: "/api/system/credential-bindings",
      headers,
      payload: { credentialId: theirs.id },
    });
    expect(foreignBind.statusCode).toBe(403);
    expect(foreignBind.json().code).toBe("not_credential_owner");

    const othersBinding = await store.createCredentialBinding({
      credentialId: theirs.id,
      targetKind: "system",
      runnerAgent: "codex",
      suspendedFor: ["codex"],
      boundByUserId: 99,
    });
    const removed = await app.inject({
      method: "DELETE",
      url: `/api/system/credential-bindings/${othersBinding.id}`,
      headers,
    });
    expect(removed.statusCode).toBe(404);
    expect(await store.getCredentialBinding(othersBinding.id)).toBeDefined();
  });

  it("validates credential ownership and state before binding", async () => {
    const { app, store, headers } = await bindingApp({ projectAccess: () => 40 });
    const mine = await seedCredential(store);
    const theirs = await seedCredential(store, { ownerGitlabUserId: 99, ownerUsername: "bob" });
    const disabled = await seedCredential(store, { disabledReason: "manual" });
    const post = (credentialId: unknown) => app.inject({
      method: "POST",
      url: "/api/projects/7/credential-bindings",
      headers,
      payload: { credentialId },
    });

    expect((await post(theirs.id)).json().code).toBe("not_credential_owner");
    expect((await post(theirs.id)).statusCode).toBe(403);
    expect((await post(disabled.id)).statusCode).toBe(409);
    expect((await post(disabled.id)).json().code).toBe("credential_disabled");
    expect((await post("no-such-credential")).statusCode).toBe(404);
    expect((await post("no-such-credential")).json().code).toBe("credential_not_found");

    expect((await post(mine.id)).statusCode).toBe(201);
    const duplicate = await post(mine.id);
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.json().code).toBe("binding_exists");
  });

  it("answers 503 when GitLab cannot confirm membership for list or bind", async () => {
    const { app, store, headers } = await bindingApp({
      projectAccess: () => "unavailable",
      groupAccess: () => "unavailable",
    });
    const credential = await seedCredential(store);

    const listed = await app.inject({ method: "GET", url: "/api/projects/7/credential-bindings", headers });
    expect(listed.statusCode).toBe(503);
    expect(listed.json().code).toBe("access_check_unavailable");
    const post = await app.inject({
      method: "POST",
      url: "/api/projects/7/credential-bindings",
      headers,
      payload: { credentialId: credential.id },
    });
    expect(post.statusCode).toBe(503);
    expect(post.json().code).toBe("access_check_unavailable");
    expect((await app.inject({ method: "GET", url: "/api/groups/fe%2Falpha/credential-bindings", headers })).statusCode).toBe(503);
  });

  it("refuses every binding endpoint on a deployment without OAuth", async () => {
    const { app, store, headers, gitlabUserClientFactory } = await bindingApp({
      overrides: {
        gitlabOAuthClientId: undefined,
        gitlabOAuthClientSecret: undefined,
        gitlabUserTokenEncryptionKey: undefined,
      },
      projectAccess: () => 40,
      groupAccess: () => 40,
    });
    const createSpy = vi.spyOn(store, "createCredentialBinding");
    const deleteSpy = vi.spyOn(store, "deleteCredentialBinding");

    const urls = [
      "/api/projects/7/credential-bindings",
      "/api/groups/fe%2Falpha/credential-bindings",
      "/api/system/credential-bindings",
    ];
    for (const url of urls) {
      for (const injection of [
        { method: "GET" as const, url },
        { method: "POST" as const, url, payload: { credentialId: "c1" } },
        { method: "DELETE" as const, url: `${url}/b1` },
      ]) {
        const response = await app.inject({ ...injection, headers });
        expect(response.statusCode).toBe(503);
        expect(response.json().code).toBe("oauth_required");
      }
    }
    expect(gitlabUserClientFactory).not.toHaveBeenCalled();
    expect(createSpy).not.toHaveBeenCalled();
    expect(deleteSpy).not.toHaveBeenCalled();
  });

  it("audits binds and unbinds with the scope and the binding's original author", async () => {
    const { app, store, headers } = await bindingApp({
      overrides: MANAGER_CONFIG,
      projectAccess: () => 40,
      groupAccess: () => 40,
    });
    const credential = await seedCredential(store);
    await app.inject({
      method: "POST",
      url: "/api/projects/7/credential-bindings",
      headers,
      payload: { credentialId: credential.id },
    });
    await app.inject({
      method: "POST",
      url: "/api/groups/fe%2Falpha/credential-bindings",
      headers,
      payload: { credentialId: credential.id },
    });
    await app.inject({
      method: "POST",
      url: "/api/system/credential-bindings",
      headers,
      payload: { credentialId: credential.id },
    });
    const listed = await app.inject({ method: "GET", url: "/api/projects/7/credential-bindings", headers });
    const ownId = (listed.json().bindings as Array<{ id: string }>)[0]!.id;
    await app.inject({ method: "DELETE", url: `/api/projects/7/credential-bindings/${ownId}`, headers });

    const events = (await store.listAuditEvents({})).filter((event) => event.action.startsWith("credential_"));
    const binds = events.filter((event) => event.action === "credential_bind");
    expect(binds.map((event) => event.result).sort()).toEqual([
      "group:fe/alpha:by=42",
      "project:7:by=42",
      "system:by=42",
    ]);
    expect(binds.every((event) => event.credentialId === credential.id)).toBe(true);
    expect(binds.find((event) => event.result.startsWith("project"))!.projectId).toBe(7);
    expect(binds.filter((event) => !event.result.startsWith("project")).every((event) => event.projectId === 0)).toBe(true);

    const unbind = events.find((event) => event.action === "credential_unbind")!;
    expect(unbind.result).toBe("project:7:by=42");
    expect(unbind.actor?.gitlabUserId).toBe(SIGNED_IN_USER_ID);
  });

  it("responds without waiting for the removal hook, and survives its failure", async () => {
    const store = new InMemoryStore();
    const credential = await seedCredential(store);
    const binding = await store.createCredentialBinding({
      credentialId: credential.id,
      targetKind: "group",
      targetRef: "fe/alpha",
      boundByUserId: SIGNED_IN_USER_ID,
    });
    let releaseHook: () => void = () => undefined;
    const hookStarted = new Promise<void>((resolve) => {
      releaseHook = resolve;
    });
    const onCredentialBindingRemoved = vi.fn(async () => {
      // Stands in for P2-7's container teardown: the 204 must not wait on it.
      await hookStarted;
      throw new Error("hook exploded");
    });
    const app = Fastify();
    app.addHook("preHandler", async (request) => {
      (request as { gitlabUser?: unknown }).gitlabUser = {
        id: SIGNED_IN_USER_ID,
        username: "alice",
        scopes: ["api", "write_repository"],
        accessToken: "token",
        accessTokenExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      };
    });
    registerCredentialBindingRoutes(app, {
      store,
      config: { gitlabUrl: "https://gitlab.example", agentAuthManagerUsers: [] },
      userAuth: { enabled: true, projectAccessLevel: async () => 40, groupAccessLevel: async () => 40,
        projectAccessWithPath: async () => ({ level: 40, path: "fe/x" }) } as never,
      gitlabUserClientFactory: () => ({ getProject: async () => ({ id: 7, path_with_namespace: "fe/x" }) }),
      onCredentialBindingRemoved,
    });

    const response = await app.inject({
      method: "DELETE",
      url: `/api/groups/fe%2Falpha/credential-bindings/${binding.id}`,
    });
    expect(response.statusCode).toBe(204);
    expect(onCredentialBindingRemoved).toHaveBeenCalledWith({
      actor: expect.objectContaining({ gitlabUserId: SIGNED_IN_USER_ID }),
      projectId: 0,
      credentialId: credential.id,
      bindingId: binding.id,
      targetKind: "group",
      targetRef: "fe/alpha",
    });
    expect(await store.getCredentialBinding(binding.id)).toBeUndefined();
    releaseHook();
    await new Promise((resolve) => setImmediate(resolve));
  });

  it("hides bindings that belong to another target from DELETE", async () => {
    const { app, store, headers } = await bindingApp({ projectAccess: () => 40 });
    const credential = await seedCredential(store);
    const binding = await store.createCredentialBinding({
      credentialId: credential.id,
      targetKind: "project",
      targetRef: "7",
      boundByUserId: SIGNED_IN_USER_ID,
    });
    const deleteSpy = vi.spyOn(store, "deleteCredentialBinding");

    const response = await app.inject({
      method: "DELETE",
      url: `/api/projects/9/credential-bindings/${binding.id}`,
      headers,
    });
    expect(response.statusCode).toBe(404);
    expect(response.json().code).toBe("binding_not_found");
    expect(deleteSpy).not.toHaveBeenCalled();
  });

  it("rejects malformed parameters before touching the store", async () => {
    const { app, store, headers } = await bindingApp({ projectAccess: () => 40, groupAccess: () => 40 });
    const credential = await seedCredential(store);

    for (const payload of [{}, { credentialId: "   " }, { credentialId: 7 }]) {
      const response = await app.inject({
        method: "POST",
        url: "/api/projects/7/credential-bindings",
        headers,
        payload,
      });
      expect(response.statusCode).toBe(400);
      expect(response.json().code).toBe("invalid_request");
    }
    for (const projectId of ["abc", "0", "-1", "1.5"]) {
      const response = await app.inject({
        method: "GET",
        url: `/api/projects/${projectId}/credential-bindings`,
        headers,
      });
      expect(response.statusCode).toBe(400);
    }
    for (const groupPath of ["", "%20%20", "a%2F%2Fb", "a%5Cb"]) {
      const response = await app.inject({
        method: "POST",
        url: `/api/groups/${groupPath}/credential-bindings`,
        headers,
        payload: { credentialId: credential.id },
      });
      expect(response.statusCode).toBe(400);
    }
  });

  it("normalizes the project id so a padded path still resolves the same target", async () => {
    const { app, store, headers } = await bindingApp({ projectAccess: () => 40 });
    const credential = await seedCredential(store);
    const other = await store.createCredentialBinding({
      credentialId: credential.id,
      targetKind: "group",
      targetRef: "fe/alpha",
      boundByUserId: SIGNED_IN_USER_ID,
    });

    const created = await app.inject({
      method: "POST",
      url: "/api/projects/007/credential-bindings",
      headers,
      payload: { credentialId: credential.id },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json().targetRef).toBe("7");

    const listed = await app.inject({ method: "GET", url: "/api/projects/7/credential-bindings", headers });
    expect(listed.json().bindings.map((item: { id: string }) => item.id)).toEqual([created.json().id]);
    expect(listed.json().bindings.map((item: { id: string }) => item.id)).not.toContain(other.id);

    const removed = await app.inject({
      method: "DELETE",
      url: `/api/projects/007/credential-bindings/${created.json().id}`,
      headers,
    });
    expect(removed.statusCode).toBe(204);
  });

  it("trims a group path to the exact string P2-1 derives from path_with_namespace", async () => {
    const { app, store, headers } = await bindingApp({ groupAccess: () => 40 });
    const credential = await seedCredential(store);
    const created = await app.inject({
      method: "POST",
      url: "/api/groups/%20fe%2Falpha%2F%20/credential-bindings",
      headers,
      payload: { credentialId: credential.id },
    });

    expect(created.statusCode).toBe(201);
    // P2-1 walks `fe/alpha/web` up one level to `fe/alpha` (design/P2-1.md:216);
    // resolution compares by exact string equality, so these must match verbatim.
    expect(created.json().targetRef).toBe("fe/alpha");

    const cased = await bindingApp({ groupAccess: () => 40 });
    const casedCredential = await seedCredential(cased.store);
    const casedBinding = await cased.app.inject({
      method: "POST",
      url: "/api/groups/fe%2FAlpha/credential-bindings",
      headers: cased.headers,
      payload: { credentialId: casedCredential.id },
    });
    expect(casedBinding.json().targetRef).toBe("fe/Alpha");
  });

  it("keeps the same caller's group grants separate across a transfer and revocation", async () => {
    const roles = new Map([["first", 40], ["second", 30]]);
    let group = "first";
    const { app, store, headers } = await bindingApp({
      projectAccess: () => roles.get(group) ?? 0,
      groupAccess: (_id, ref) => roles.get(String(ref)) ?? 0,
      gitlab: { getProject: async () => ({ id: 7, path_with_namespace: `${group}/app` }) },
    });
    await store.createTask({ trigger: "MR_ASSIGNED_REVIEW", project: { id: 7, pathWithNamespace: "first/app" },
      agent: "codex", payload: {} } as never);
    for (const name of roles.keys()) {
      const credential = await seedCredential(store, { label: `${name} private label` });
      const response = await app.inject({ method: "POST", url: `/api/groups/${name}/credential-bindings`,
        headers, payload: { credentialId: credential.id } });
      expect(response.statusCode).toBe(201);
    }
    const changeDistribution = (name: string) => app.inject({ method: "PUT",
      url: `/api/groups/${name}/credential-distribution`, headers,
      payload: { runnerAgent: "codex", mode: "weighted_quota" } });
    const list = () => app.inject({ method: "GET", url: "/api/projects/7/credential-bindings", headers });
    expect((await changeDistribution("first")).statusCode).toBe(200);
    expect((await changeDistribution("second")).statusCode).toBe(403);
    expect((await list()).json().inheritedFallbacks.codex[0].layerRef).toBe("first");
    group = "second";
    const moved = await list();
    expect(moved.json().inheritedFallbacks.codex).toEqual([expect.objectContaining({ layerRef: "second" })]);
    expect(moved.body).not.toContain("first private label");
    roles.delete("second");
    expect((await list()).statusCode).toBe(403);
    expect((await app.inject({ method: "GET", url: "/api/groups/second/credential-bindings", headers })).statusCode).toBe(403);
    expect((await changeDistribution("first")).statusCode).toBe(200);
  });

  it("manages per-runner load distribution (Maintainer+ only) and surfaces inherited parent-group fallbacks", async () => {
    const dev = await bindingApp({ projectAccess: () => 30 });
    expect((await dev.app.inject({
      method: "PUT",
      url: "/api/projects/7/credential-distribution",
      headers: dev.headers,
      payload: { runnerAgent: "codex", mode: "weighted_quota" },
    })).statusCode).toBe(403);

    const maint = await bindingApp({ projectAccess: () => 40, groupAccess: () => 40 });
    const put = await maint.app.inject({
      method: "PUT",
      url: "/api/projects/7/credential-distribution",
      headers: maint.headers,
      payload: { runnerAgent: "codex", mode: "weighted_quota" },
    });
    expect(put.statusCode).toBe(200);
    expect(put.json().distributionModes).toEqual({ codex: "weighted_quota" });

    const groupCred = await seedCredential(maint.store, { agent: "codex", method: "oauth", label: "GroupCodex" });
    await maint.store.createCredentialBinding({
      credentialId: groupCred.id,
      runnerAgent: "codex",
      targetKind: "group",
      targetRef: "fe",
      boundByUserId: SIGNED_IN_USER_ID,
    }, true);

    const listedGroup = await maint.app.inject({
      method: "GET",
      url: "/api/groups/fe%2Falpha/credential-bindings",
      headers: maint.headers,
    });
    expect(listedGroup.statusCode).toBe(200);
    expect(listedGroup.json().inheritedFallbacks?.codex?.[0]).toMatchObject({
      source: "group",
      layerRef: "fe",
      activeFallback: true,
      availableCount: 1,
      totalCount: 1,
    });

    // Under weighted_quota, another member's active primary binding (projectFallback=false)
    // must remain visible even when a shared fallback wins resolution.
    const otherPrimaryCred = await seedCredential(maint.store, {
      agent: "codex", method: "oauth", label: "HenryPrimary", ownerGitlabUserId: 99, ownerUsername: "henry",
    });
    const otherPrimary = await maint.store.createCredentialBinding({
      credentialId: otherPrimaryCred.id,
      runnerAgent: "codex",
      targetKind: "project",
      targetRef: "7",
      boundByUserId: 99,
    }, true);
    const sharedFallbackCred = await seedCredential(maint.store, {
      agent: "codex", method: "oauth", label: "RubyFallback", ownerGitlabUserId: 88, ownerUsername: "ruby",
    });
    const sharedFallback = await maint.store.createCredentialBinding({
      credentialId: sharedFallbackCred.id,
      runnerAgent: "codex",
      targetKind: "project",
      targetRef: "7",
      boundByUserId: 88,
    }, "append");
    const listedProject = await maint.app.inject({
      method: "GET",
      url: "/api/projects/7/credential-bindings",
      headers: maint.headers,
    });
    expect(listedProject.statusCode).toBe(200);
    expect(listedProject.json().bindings.map((row: { id: string }) => row.id)).toEqual(
      expect.arrayContaining([otherPrimary.id, sharedFallback.id]),
    );
  });
});
