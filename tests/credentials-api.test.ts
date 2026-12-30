import { authorizeSubstrateClaudeReview } from "../apps/server/src/runtime/substrate/review-claude-binding.ts";
import { resolveCredentialInjection } from "../apps/server/src/credential-injection.ts";
import { enforceLaunchGate } from "./helpers/enforce-fixture.ts";
import { EventEmitter } from "node:events";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { registerCredentialRoutes } from "../apps/server/src/http/credentials.ts";
import { readAddonAuth } from "../apps/server/src/credential-storage.ts";
import { decryptCustomProviderSecret } from "../apps/server/src/custom-provider.ts";
import { parseEncryptionKey } from "../apps/server/src/token-cipher.ts";
import { credentialsApp, expectNoSecrets } from "./helpers/credentials-api.ts";
import { systemFallbackCandidateIds } from "../apps/server/src/credential-system-fallback.ts";

type Harness = Awaited<ReturnType<typeof credentialsApp>>;

let harness: Harness | undefined;

afterEach(async () => {
  await harness?.cleanup();
  harness = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const ALICE = { id: 7, username: "alice" };

/**
 * Typed task factory for the runners-filtering case. Keeping the literal
 * behind `CreateTaskInput` means a new required column on the store contract
 * breaks the build here instead of silently changing what the case asserts.
 */
type CreateTaskInput = Parameters<Harness["store"]["createTask"]>[0];
async function seedTask(store: Harness["store"], projectId: number, agent: CreateTaskInput["agent"]) {
  const input: CreateTaskInput = {
    trigger: "MR_ASSIGNED_REVIEW",
    project: {
      id: projectId,
      pathWithNamespace: `fe/p-${projectId}`,
      webUrl: `https://gitlab.example/fe/p-${projectId}`,
      defaultBranch: "main",
    },
    mergeRequest: {
      iid: projectId,
      title: "t",
      sourceBranch: "feature",
      targetBranch: "main",
      webUrl: `https://gitlab.example/fe/p-${projectId}/-/merge_requests/${projectId}`,
    },
    agent,
    payload: { object_kind: "merge_request" },
    headSha: `sha-${projectId}`,
    containerId: `ci-agent-mr-${projectId}`,
  };
  return store.createTask(input);
}

async function seed(store: Harness["store"], patch: Record<string, unknown> = {}) {
  return store.createCredential({
    agent: "codex",
    method: "apikey",
    label: "seed",
    ownerGitlabUserId: ALICE.id,
    ownerUsername: ALICE.username,
    ...patch,
  } as never);
}

describe("credential routes — gating", () => {
  const cases = [
    { method: "GET" as const, url: "/api/credentials" },
    { method: "POST" as const, url: "/api/credentials" },
    { method: "PATCH" as const, url: "/api/credentials/whatever" },
    { method: "DELETE" as const, url: "/api/credentials/whatever" },
    { method: "GET" as const, url: "/api/admin/credentials" },
    { method: "DELETE" as const, url: "/api/admin/credentials/whatever" },
    { method: "PATCH" as const, url: "/api/admin/credentials/whatever" },
  ];

  it.each(cases)("refuses $method $url with 503 when OAuth is off", async ({ method, url }) => {
    harness = await credentialsApp({ oauth: false });
    const response = await harness.app.inject({ method, url, headers: harness.headers, payload: {} });
    expect(response.statusCode).toBe(503);
    expect(response.json().code).toBe("oauth_required");
  });

  it.each(cases)("refuses $method $url with 401 without a session", async ({ method, url }) => {
    harness = await credentialsApp();
    const response = await harness.app.inject({
      method,
      url,
      headers: { origin: harness.headers.origin },
      payload: {},
    });
    // The app-wide preHandler answers first; the route's own 401 only shows up
    // when a session exists but carries no user.
    expect(response.statusCode).toBe(401);
  });
});

describe("GET /api/credentials", () => {
  it("returns only the caller's own rows, oldest first", async () => {
    harness = await credentialsApp();
    await seed(harness.store, { label: "mine-a" });
    await seed(harness.store, { label: "mine-b" });
    const theirs = await seed(harness.store, { label: "theirs", ownerGitlabUserId: 99, ownerUsername: "bob" });
    const response = await harness.app.inject({ method: "GET", url: "/api/credentials", headers: harness.headers });
    expect(response.statusCode).toBe(200);
    const rows = response.json().credentials as Array<{ id: string; createdAt: string }>;
    expect(rows.map((row) => row.id)).not.toContain(theirs.id);
    expect(rows.map((row) => row.id))
      .toEqual((await harness.store.listCredentialsByOwner(ALICE.id)).map((row) => row.id));
    expect([...rows].sort((a, b) => a.createdAt.localeCompare(b.createdAt))).toEqual(rows);
  });

  it("shows quota snapshots only on the owner's personal list", async () => {
    harness = await credentialsApp();
    const row = await seed(harness.store);
    const quota = { source: "codex" as const, observedAt: Date.now(), windows: [{ unit: "percent" as const, remaining: 57 }] };
    await harness.store.updateCredential(row.id, { quota });
    const response = await harness.app.inject({ method: "GET", url: "/api/credentials", headers: harness.headers });
    expect(response.json().credentials).toContainEqual(expect.objectContaining({ id: row.id, quota }));
    expect((await harness.store.listAllCredentialSummaries()).find(item => item.id === row.id)).not.toHaveProperty("quota");
    await harness.store.updateCredential(row.id, { ownerGitlabUserId: 99, ownerUsername: "bob" });
    expect((await harness.store.getCredential(row.id))?.quota).toBeUndefined();
  });

  it("ignores stray query parameters such as the withdrawn ?all=1", async () => {
    harness = await credentialsApp();
    await seed(harness.store);
    await seed(harness.store, { label: "theirs", ownerGitlabUserId: 99, ownerUsername: "bob" });
    const plain = await harness.app.inject({ method: "GET", url: "/api/credentials", headers: harness.headers });
    const withAll = await harness.app.inject({ method: "GET", url: "/api/credentials?all=1", headers: harness.headers });
    expect(withAll.statusCode).toBe(200);
    expect(withAll.body).toBe(plain.body);
  });

  it("never serialises storage or secret fields", async () => {
    harness = await credentialsApp();
    await seed(harness.store, {
      storageDir: "abc",
      fingerprint: "fp",
      verificationCode: "ok",
      verifiedOk: true,
      verifiedAt: "2024-05-05T00:00:00.000Z",
    });
    const response = await harness.app.inject({ method: "GET", url: "/api/credentials", headers: harness.headers });
    expectNoSecrets(response.body);
    expect(response.json().credentials[0].verificationText).toBe("验证通过");
  });

  it("reports the binding count per row", async () => {
    harness = await credentialsApp();
    const credential = await seed(harness.store);
    await harness.store.createCredentialBinding({
      credentialId: credential.id,
      targetKind: "project",
      targetRef: "10",
      boundByUserId: ALICE.id,
    });
    await harness.store.createCredentialBinding({
      credentialId: credential.id,
      targetKind: "group",
      targetRef: "fe",
      boundByUserId: ALICE.id,
    });
    const response = await harness.app.inject({ method: "GET", url: "/api/credentials", headers: harness.headers });
    expect(response.json().credentials[0].bindingCount).toBe(2);
  });

  /**
   * A copilot row without ciphertext is a half-finished personal device flow,
   * not migration output (its label is not the reserved one), so it renders
   * through `copilotPending` and `readOnlyMigrated` stays absent.
   */
  it("marks a copilot row with no material of its own as pending, not read-only", async () => {
    harness = await credentialsApp();
    await seed(harness.store, { agent: undefined, method: "copilot", label: "migrated" });
    const response = await harness.app.inject({ method: "GET", url: "/api/credentials", headers: harness.headers });
    const row = response.json().credentials[0];
    expect(row.method).toBe("copilot");
    expect(row.copilotPending).toBe(true);
    expect(row.readOnlyMigrated).toBeUndefined();
  });

  it("keeps the deployment-level migration row verifiable — it carries its own ciphertext", async () => {
    harness = await credentialsApp();
    await seed(harness.store, {
      agent: undefined,
      method: "copilot",
      label: "migrated-copilot",
      encryptedMaterial: new Uint8Array([1, 2, 3]),
      disabledReason: "migration_pending_cutover",
    });
    const response = await harness.app.inject({ method: "GET", url: "/api/credentials", headers: harness.headers });
    const row = response.json().credentials[0];
    // No「只读（不可验证）」badge: the verify button must stay usable, it is the
    // only way to learn whether the deployment's GitHub token still works.
    expect(row.readOnlyMigrated).toBeUndefined();
    expect(row.copilotPending).toBeUndefined();
    expect(row.verifiedOk).toBeUndefined();
    expect(row.disabledReasonText).toBe("已登记，待启用");
  });

  it("marks a material-less deployment-level row as read-only", async () => {
    harness = await credentialsApp();
    await seed(harness.store, { agent: undefined, method: "copilot", label: "migrated-copilot" });
    const response = await harness.app.inject({ method: "GET", url: "/api/credentials", headers: harness.headers });
    const row = response.json().credentials[0];
    expect(row.readOnlyMigrated).toBe(true);
    expect(row.copilotPending).toBeUndefined();
  });

  it("leaves a connected copilot row verifiable", async () => {
    harness = await credentialsApp();
    await seed(harness.store, {
      agent: undefined,
      method: "copilot",
      label: "mine",
      encryptedMaterial: new Uint8Array([1, 2, 3]),
    });
    const response = await harness.app.inject({ method: "GET", url: "/api/credentials", headers: harness.headers });
    const row = response.json().credentials[0];
    expect(row.copilotPending).toBeUndefined();
    expect(row.readOnlyMigrated).toBeUndefined();
    expectNoSecrets(response.payload);
  });
});

describe("POST /api/credentials", () => {
  it("creates an api-key credential, writes its directory and records the fingerprint", async () => {
    harness = await credentialsApp();
    const response = await harness.app.inject({
      method: "POST",
      url: "/api/credentials",
      headers: harness.headers,
      payload: { agent: "codex", method: "apikey", label: "my-codex", value: "sk-live-1" },
    });
    expect(response.statusCode).toBe(201);
    expectNoSecrets(response.body);
    const view = response.json();
    const row = (await harness.store.getCredential(view.id))!;
    expect(row.storageDir).toBe(row.id);
    expect(row.fingerprint).toBeTruthy();
    expect(row.verifiedOk).toBeUndefined();
    const dir = path.join(harness.config.credentialsRoot!, row.id);
    expect(JSON.parse(await readFile(path.join(dir, "auth.json"), "utf8"))).toEqual({ OPENAI_API_KEY: "sk-live-1" });
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
  });

  it("creates an oauth credential from pasted JSON", async () => {
    harness = await credentialsApp();
    const response = await harness.app.inject({
      method: "POST",
      url: "/api/credentials",
      headers: harness.headers,
      payload: {
        agent: "claude",
        method: "oauth",
        label: "my-claude",
        value: JSON.stringify({ claudeAiOauth: { accessToken: "token-value" } }),
      },
    });
    expect(response.statusCode).toBe(201);
    const row = (await harness.store.getCredential(response.json().id))!;
    expect(row.storageDir).toBe(row.id);
    expect(row.fingerprint).toBeTruthy();
  });

  it("refuses method=copilot without touching the store or the disk", async () => {
    harness = await credentialsApp();
    const response = await harness.app.inject({
      method: "POST",
      url: "/api/credentials",
      headers: harness.headers,
      payload: { agent: "codex", method: "copilot", label: "nope", value: "x" },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().code).toBe("unsupported_method");
    expect(await harness.store.listAllCredentials()).toHaveLength(0);
  });

  it.each([
    { label: "has space", why: "spaces" },
    { label: "x".repeat(33), why: "too long" },
    { label: "  ", why: "blank" },
  ])("rejects a $why label", async ({ label }) => {
    harness = await credentialsApp();
    const response = await harness.app.inject({
      method: "POST",
      url: "/api/credentials",
      headers: harness.headers,
      payload: { agent: "codex", method: "apikey", label, value: "sk-1" },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().code).toBe("invalid_label");
  });

  it("refuses the label reserved for the startup migration's deployment-level row", async () => {
    harness = await credentialsApp();
    const created = await harness.app.inject({
      method: "POST",
      url: "/api/credentials",
      headers: harness.headers,
      payload: { agent: "codex", method: "apikey", label: "migrated-copilot", value: "sk-1" },
    });
    expect(created.statusCode).toBe(400);
    expect(created.json()).toMatchObject({ code: "invalid_label" });
    expect(created.json().error).toContain("系统迁移保留");

    // Renaming is the privilege-escalation path the create gate alone misses:
    // mint `copilot-alice`, rename it, and the next startup migration writes
    // the deployment's GitHub token into this personal row.
    const mine = await seed(harness.store, { label: "copilot-alice" });
    const renamed = await harness.app.inject({
      method: "PATCH",
      url: `/api/credentials/${mine.id}`,
      headers: harness.headers,
      payload: { label: "migrated-copilot" },
    });
    expect(renamed.statusCode).toBe(400);
    expect(renamed.json()).toMatchObject({ code: "invalid_label" });
    expect(renamed.json().error).toContain("系统迁移保留");
    expect((await harness.store.getCredential(mine.id))?.label).toBe("copilot-alice");
  });

  it("reserves the native migration labels too, on both create and rename", async () => {
    harness = await credentialsApp();
    for (const label of ["migrated-codex", "migrated-claude", "migrated-opencode"]) {
      const created = await harness.app.inject({
        method: "POST",
        url: "/api/credentials",
        headers: harness.headers,
        payload: { agent: "codex", method: "apikey", label, value: "sk-1" },
      });
      expect(created.statusCode, label).toBe(400);
      expect(created.json()).toMatchObject({ code: "invalid_label" });
      expect(created.json().error).toContain("系统迁移保留");
    }

    // 抢占 migrated-claude 后，下一次启动迁移会仅凭 label 认领它，把部署级
    // 凭证写进这条个人行——改名口子必须和新建一起堵。
    const mine = await seed(harness.store, { label: "my-claude" });
    const renamed = await harness.app.inject({
      method: "PATCH",
      url: `/api/credentials/${mine.id}`,
      headers: harness.headers,
      payload: { label: "migrated-claude" },
    });
    expect(renamed.statusCode).toBe(400);
    expect(renamed.json()).toMatchObject({ code: "invalid_label" });
    expect((await harness.store.getCredential(mine.id))?.label).toBe("my-claude");
  });

  it("rejects a duplicate label for the same owner but allows it across owners", async () => {
    harness = await credentialsApp();
    await seed(harness.store, { label: "shared" });
    const mine = await harness.app.inject({
      method: "POST",
      url: "/api/credentials",
      headers: harness.headers,
      payload: { agent: "codex", method: "apikey", label: "shared", value: "sk-1" },
    });
    expect(mine.statusCode).toBe(400);
    expect(mine.json().code).toBe("invalid_label");
    // Another owner's identical label is untouched by the check.
    await expect(seed(harness.store, { label: "shared", ownerGitlabUserId: 99, ownerUsername: "bob" }))
      .resolves.toBeTruthy();
  });

  it("rejects an unknown agent and a blank value", async () => {
    harness = await credentialsApp();
    for (const agent of ["gemini", "cursor"]) {
      const badAgent = await harness.app.inject({
        method: "POST",
        url: "/api/credentials",
        headers: harness.headers,
        payload: { agent, method: "apikey", label: "ok", value: "sk-1" },
      });
      expect(badAgent.statusCode).toBe(400);
      expect(badAgent.json().code).toBe("invalid_agent");
    }
    const badValue = await harness.app.inject({
      method: "POST",
      url: "/api/credentials",
      headers: harness.headers,
      payload: { agent: "codex", method: "apikey", label: "ok", value: "   " },
    });
    expect(badValue.json().code).toBe("invalid_value");
  });

  it("accepts only the login capabilities of installed addons and keeps their secrets off the wire", async () => {
    harness = await credentialsApp();
    const { app, headers, config } = harness;
    const agent = "addon-ink";
    config.codingAgentAddons = [{ id: agent, displayName: "Ink", image: "example.org/ink@sha256:" + "a".repeat(64), login: ["json"] }];
    const create = (body: Record<string, string>) => app.inject({
      method: "POST", url: "/api/credentials", headers,
      payload: { agent, method: "oauth", label: "Ink", value: '{"ticket":"synthetic-opaque"}', ...body },
    });
    const me = await app.inject({ url: "/api/auth/gitlab/me", headers });
    expect(me.json().codingAgentAddons).toEqual([{ id: agent, displayName: "Ink", login: ["json"],
      capabilities: { docker: ["review", "implementation", "session"], substrate: [] } }]);
    expect((await create({ agent: "addon-unknown" })).json().code).toBe("invalid_agent");
    expect((await create({ value: '{"ticket":{}}' })).json().code).toBe("invalid_value");
    expect((await create({ method: "apikey" })).json().code).toBe("unsupported_method");
    expect((await create({ source: "interactive" })).json().code).toBe("unsupported_method");
    const created = await create({});
    expect(created.statusCode).toBe(201);
    expect(created.json().agent).toBe(agent);
    expect(created.body).not.toContain("synthetic-opaque");
    const file = path.join(config.credentialsRoot!, created.json().id, "auth.json");
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ ticket: "synthetic-opaque" });
  });

  it("preserves the owner's binding across image upgrade and rollback, but requires reauthorization for a new service", async () => {
    const checkAuth = vi.fn(async () => 0);
    harness = await credentialsApp({ managers: [ALICE.username], runner: { checkAuth } });
    const { app, headers, config, store } = harness;
    const agent = "addon-ink";
    const install = (version: string, serviceId?: string) => {
      config.codingAgentAddons = [{ id: agent, displayName: version === "a" ? "Ink" : "Renamed", serviceId, login: ["json", "interactive"],
        image: "example.org/ink@sha256:" + version.repeat(64), substrateAnthropicImage: "example.org/review@sha256:" + version.repeat(64) }];
    };
    install("a", "ink-public");
    const create = (label: string) => app.inject({ method: "POST", url: "/api/credentials", headers,
      payload: { agent, method: "oauth", label, value: '{"apiKey":"synthetic-ink-key"}',
        serviceId: "client-supplied", addonLoginMethod: "interactive" } });
    const created = await create("ink-one");
    expect(created.statusCode).toBe(201);
    const credentialId = created.json().id;
    const bind = (id: string) => app.inject({ method: "POST", url: "/api/system/credential-bindings", headers,
      payload: { runnerAgent: agent, credentialId: id } });
    expect(await store.getCredential(credentialId)).toMatchObject({ addonServiceId: "ink-public", addonLoginMethod: "json" });
    expect(created.json().interactiveLoginBlocked).toBe(true);
    const bound = await bind(credentialId);
    expect(bound.statusCode, bound.body).toBe(201);
    expect(created.body + bound.body).not.toMatch(/ink-public|synthetic-ink-key/);
    for (const url of ["/api/credentials", "/api/admin/credentials", "/api/system/credential-bindings"]) {
      const response = await app.inject({ method: "GET", url, headers });
      expect(response.statusCode).toBe(200);
      expect(response.body).toContain(credentialId);
      expect(response.body).not.toMatch(/addonServiceId|addonLoginMethod|ink-public|synthetic-ink-key/);
    }
    const gate = enforceLaunchGate(store, config);
    const docker = () => resolveCredentialInjection({ config, agent, credentialId, getCredential: id => store.getCredential(id) });
    const authorize = authorizeSubstrateClaudeReview({
      config, store, project: { id: 17, pathWithNamespace: "sample/project" },
      verify: async () => ({ atespace: "ci", name: "actor", uid: "fixture" }),
      receipts: { modelBinding: async () => ({ taskId: "task", runId: "run", agentAddon: agent, credentialId, model: "ink" }) },
    });
    for (const version of ["a", "b", "a"]) {
      install(version, "ink-public");
      expect(await gate.resolveSystemCredential!(agent)).toMatchObject({ ok: true, credentialId, bindingId: bound.json().id,
        ownerGitlabUserId: ALICE.id, source: "system" });
      expect((await docker())?.hostDir).toBe("/host/credentials/" + credentialId);
      expect((await authorize("synthetic-actor"))?.apiKey).toBe("synthetic-ink-key");
    }
    config.agentAuthManagerUsers = ["other-manager"];
    expect(await gate.resolveSystemCredential!(agent)).toMatchObject({ ok: false, reason: "owner_not_manager" });
    config.agentAuthManagerUsers = [ALICE.username];
    const previous = await authorize("synthetic-actor");
    expect(await previous?.isActive()).toBe(true);
    const renew = () => app.inject({ method: "POST", url: "/api/credentials/" + credentialId + "/interactive-login", headers });
    expect((await renew()).json().code).toBe("method_not_supported");
    const installed = config.codingAgentAddons![0]!;
    installed.login = ["interactive", "apikey", "json"];
    expect(await gate.resolveSystemCredential!(agent)).toMatchObject({ ok: true, bindingId: bound.json().id });
    installed.login = ["interactive", "apikey"];
    expect(await previous?.isActive()).toBe(false);
    expect(await authorize("synthetic-actor")).toBeUndefined();
    expect(await docker()).toBeUndefined();
    expect(await gate.resolveSystemCredential!(agent)).toMatchObject({ ok: false });
    for (const response of [await bind(credentialId), await renew(),
      await app.inject({ method: "POST", url: "/api/credentials/" + credentialId + "/verify", headers })]) {
      expect(response.statusCode).toBe(409);
      expect(response.json().code).toBe("addon_login_changed");
      expect(response.json().error).toContain("重新授权");
    }
    for (const url of ["/api/credentials", "/api/admin/credentials", "/api/system/credential-bindings"]) {
      const response = await app.inject({ method: "GET", url, headers });
      expect(response.body).toContain("addon_login_changed");
      expect(response.body).not.toMatch(/addonLoginMethod|ink-public|synthetic-ink-key/);
    }
    expect((await store.getCredential(credentialId))?.disabledReason).toBeUndefined();
    installed.login = ["json"];
    expect(await gate.resolveSystemCredential!(agent)).toMatchObject({ ok: true, bindingId: bound.json().id });
    expect(await docker()).toBeDefined();
    expect(await authorize("synthetic-actor")).toBeDefined();
    for (const serviceId of [undefined, "ink-private"]) {
      install("b", serviceId);
      expect(await previous?.isActive()).toBe(false);
      expect(await gate.resolveSystemCredential!(agent)).toMatchObject({ ok: false });
      expect(await docker()).toBeUndefined();
      expect(await authorize("synthetic-actor")).toBeUndefined();
    }
    for (const action of ["verify", "interactive-login"]) {
      const denied = await app.inject({ method: "POST", url: "/api/credentials/" + credentialId + "/" + action, headers });
      expect(denied.json()).toMatchObject({ code: "addon_service_changed" });
    }
    expect(checkAuth).not.toHaveBeenCalled();
    expect((await bind(credentialId)).json().code).toBe("addon_service_changed");
    const replacement = (await create("ink-two")).json().id;
    expect((await bind(replacement)).statusCode).toBe(201);
    expect(await gate.resolveSystemCredential!(agent)).toMatchObject({ ok: true, credentialId: replacement });
  });

  it.each(["addon-ink", "addon-agy"] as const)("isolates %s login attempts and preserves the verified account and system binding on every failed retry", async agent => {
    const agy = agent === "addon-agy";
    const material = (key: string) => JSON.stringify(agy
      ? { agyOAuth: Buffer.from(JSON.stringify({ auth_method: "consumer", token: {
        access_token: key, refresh_token: "synthetic-refresh", token_type: "Bearer", expiry: "2030-01-01T00:00:00Z",
      } })).toString("base64") }
      : { apiKey: key, accountId: "synthetic-claimed-id" });
    const original = material("synthetic-one"), other = material("synthetic-two");
    let candidate = original, probeExit = 0, mount = "";
    const probes: string[] = [];
    harness = await credentialsApp({ managers: [ALICE.username], runner: {
      async startInteractiveLogin({ volumeMounts }) {
        expect(volumeMounts).toHaveLength(1);
        mount = volumeMounts![0]!.source;
        expect(await readdir(mount)).toEqual([]);
        await writeFile(path.join(mount, "auth.json"), candidate, { mode: 0o600 });
        return Object.assign(new EventEmitter(), { terminate: async () => undefined }) as never;
      },
      async checkAuth({ volumeMounts }) {
        probes.push(volumeMounts![0]!.source);
        return probeExit;
      },
    } });
    const { app, headers, config, store } = harness;
    config.credentialsRootHost = config.credentialsRoot;
    const native = "example.org/native@sha256:" + "b".repeat(64);
    const serviceId = agy ? "gemini" : "ink";
    config.codingAgentAddons = [{ id: agent, displayName: agy ? "AGY" : "Ink", login: ["interactive"], serviceId,
      image: "example.org/" + agent + "@sha256:" + "a".repeat(64),
      ...(agy ? { substrateGeminiImage: native } : { substrateAnthropicImage: native }) }];
    if (agy) {
      const pasted = await app.inject({ method: "POST", url: "/api/credentials", headers,
        payload: { agent, method: "oauth", label: "Trial", value: original } });
      expect(pasted.statusCode).toBe(400);
      expect(pasted.json().code).toBe("unsupported_method");
    }
    const created = await app.inject({ method: "POST", url: "/api/credentials", headers,
      payload: { agent, method: "oauth", label: "Trial", source: "interactive" } });
    expect(created.statusCode).toBe(201);
    const credentialId = created.json().id as string;
    const live = path.join(config.credentialsRoot!, credentialId);
    const account = path.join(live, "auth.json");
    const url = `/api/credentials/${credentialId}/interactive-login`;
    const attempt = async (action: "finish" | "cancel" | "timeout", expected: string) => {
      config.interactiveLoginTimeoutMs = action === "timeout" ? 0 : 60_000;
      const started = await app.inject({ method: "POST", url, headers });
      expect(started.statusCode).toBe(201);
      expect(mount).not.toBe(live);
      const end = await app.inject({ method: "DELETE", headers,
        url: url + "?sessionId=" + started.json().sessionId + (action === "cancel" ? "&abandon=1" : "") });
      expect(end.statusCode).toBe(204);
      await vi.waitFor(async () => {
        const result = await app.inject({ url, headers });
        expect(result.json().session).toMatchObject({ status: "closed", verified: { code: expected } });
        expect(result.body).not.toMatch(/synthetic-(one|two|claimed-id)|login-[a-zA-Z0-9]{6}/);
      });
      await expect(stat(mount)).rejects.toMatchObject({ code: "ENOENT" });
    };
    if (agy) {
      candidate = JSON.stringify({ apiKey: "synthetic-key" });
      await attempt("finish", "exit_nonzero");
      expect(probes).toHaveLength(0);
      candidate = original;
    }
    probeExit = 1;
    await attempt("finish", "exit_nonzero");
    await expect(stat(account)).rejects.toMatchObject({ code: "ENOENT" });
    probeExit = 0;
    const update = store.updateCredential.bind(store);
    let concurrent: unknown;
    const publication = vi.spyOn(store, "updateCredential").mockImplementationOnce(async (id, patch, guard?: Parameters<typeof update>[2]) => {
      // The file is linked, but this login has not yet committed its fingerprint.
      expect(await readFile(account, "utf8")).toBe(original);
      const verify = await app.inject({ method: "POST", url: `/api/credentials/${credentialId}/verify`, headers });
      concurrent = verify.json().verified;
      return update(id, patch, guard);
    });
    try {
      await attempt("finish", "ok");
    } finally {
      publication.mockRestore();
    }
    expect(concurrent).toMatchObject({ ok: false, code: "credential_changed" });
    expect(probes.at(-1)).toBe(mount);
    expect((await stat(account)).mode & 0o777).toBe(0o600);
    const bound = await app.inject({ method: "POST", url: "/api/system/credential-bindings", headers,
      payload: { runnerAgent: agent, credentialId } });
    expect(bound.statusCode).toBe(201);
    const bindingId = bound.json().id, binding = await store.getCredentialBinding(bindingId);
    const before = await store.getCredential(credentialId);
    expect(before).toMatchObject({ verifiedOk: true, method: "oauth", addonLoginMethod: "interactive", addonServiceId: serviceId });
    expect(await readAddonAuth(live)).toEqual(JSON.parse(original));
    const gate = enforceLaunchGate(store, config);
    const unchanged = async () => {
      expect(await readFile(account, "utf8")).toBe(original);
      expect(await store.getCredential(credentialId)).toEqual(before);
      expect(await store.getCredentialBinding(bindingId)).toEqual(binding);
      expect(await gate.resolveSystemCredential!(agent)).toMatchObject({ ok: true, credentialId, bindingId });
    };
    candidate = other; // Even an identical, self-asserted accountId cannot authorize replacement.
    await attempt("cancel", "login_abandoned");
    await unchanged();
    await attempt("timeout", "login_expired");
    await unchanged();
    await attempt("finish", "addon_identity_unconfirmed");
    await unchanged();
    expect(probes).toHaveLength(2);
    candidate = original;
    probeExit = 1;
    await attempt("finish", "exit_nonzero");
    await unchanged();
    probeExit = 0;
    await attempt("finish", "ok");
    expect(probes).toHaveLength(4);
    expect(await readFile(account, "utf8")).toBe(original);
    expect(await store.getCredentialBinding(bindingId)).toEqual(binding);
  });

  it("keeps unclassified legacy OAuth on either OAuth login path and enforces newly selected paths", async () => {
    harness = await credentialsApp();
    const { app, headers, config, store } = harness;
    const agent = "addon-ink";
    config.codingAgentAddons = [{ id: agent, displayName: "Ink", login: ["interactive", "apikey"],
      image: "example.org/ink@sha256:" + "a".repeat(64) }];
    const create = async (payload: object) => {
      const response = await app.inject({ method: "POST", url: "/api/credentials", headers, payload: { agent, ...payload } });
      expect(response.statusCode).toBe(201);
      return response.json().id as string;
    };
    const interactive = await create({ method: "oauth", source: "interactive", label: "Browser" });
    expect((await store.getCredential(interactive))?.addonLoginMethod).toBe("interactive");
    const key = await create({ method: "apikey", value: "synthetic-addon-key", label: "Key" });
    const old = await store.createCredential({ agent, method: "oauth", label: "Existing",
      ownerGitlabUserId: ALICE.id, ownerUsername: ALICE.username });
    const eligible = async (credentialId: string) => Boolean(await resolveCredentialInjection({
      config, agent, credentialId, getCredential: id => store.getCredential(id),
    }));
    for (const [method, expected] of [
      ["interactive", [true, true, false]], ["json", [true, false, false]], ["apikey", [false, false, true]],
    ] as const) {
      config.codingAgentAddons[0]!.login = [method];
      expect(await Promise.all([old.id, interactive, key].map(eligible))).toEqual(expected);
    }
  });

  it("identifies an absent addon executable without overwriting the previous verification verdict", async () => {
    harness = await credentialsApp({ runner: { checkAuth: vi.fn(async () => 127) } });
    const { app, headers, config, store } = harness;
    const agent = "addon-ink";
    config.codingAgentAddons = [{ id: agent, displayName: "Ink", login: ["apikey"], image: "example.org/ink@sha256:" + "a".repeat(64) }];
    const created = await app.inject({ method: "POST", url: "/api/credentials", headers,
      payload: { agent, method: "apikey", label: "Ink", value: "synthetic-api-key" } });
    const credentialId = created.json().id;
    await store.updateCredential(credentialId, { verifiedOk: true });
    const response = await app.inject({ method: "POST", url: "/api/credentials/" + credentialId + "/verify", headers });
    expect(response.statusCode).toBe(503);
    expect(response.json().error).toContain("/usr/local/bin/dev-agent-addon");
    expect((await store.getCredential(credentialId))?.verifiedOk).toBe(true);
  });

  it("uses only the registered addon key for the matching Substrate actor lease", async () => {
    harness = await credentialsApp();
    const { app, headers, config, store } = harness;
    const agent = "addon-ink";
    config.codingAgentAddons = [{ id: agent, displayName: "Ink", login: ["apikey"],
      image: "example.org/ink@sha256:" + "a".repeat(64), substrateAnthropicImage: "example.org/review@sha256:" + "b".repeat(64) }];
    const created = await app.inject({
      method: "POST", url: "/api/credentials", headers,
      payload: { agent, method: "apikey", label: "Ink", value: "synthetic-api-key" },
    });
    expect(created.statusCode).toBe(201);
    const binding = { taskId: "task", runId: "run", agentAddon: agent, credentialId: created.json().id, model: "ink" };
    const authorize = authorizeSubstrateClaudeReview({
      config, store, project: { id: 17, pathWithNamespace: "sample/project" },
      verify: async () => ({ atespace: "ci", name: "actor", uid: "fixture" }),
      receipts: { modelBinding: async () => ({ ...binding }) },
    });
    const lease = await authorize("synthetic-actor");
    expect(lease?.apiKey).toBe("synthetic-api-key");
    for (const field of ["taskId", "runId", "model", "credentialId"] as const) {
      const value = binding[field];
      binding[field] = "different";
      expect(await lease?.isActive()).toBe(false);
      binding[field] = value;
    }
    binding.agentAddon = "addon-pen";
    expect(await lease?.isActive()).toBe(false);
    expect(await authorize("synthetic-actor")).toBeUndefined();
    binding.agentAddon = agent;
    config.codingAgentAddons[0]!.operations = ["session"];
    expect(await lease?.isActive()).toBe(false);
    expect(await authorize("synthetic-actor")).toBeUndefined();
    config.codingAgentAddons = [];
    expect(await authorize("synthetic-actor")).toBeUndefined();
  });

  it("creates an empty oauth row for interactive login, and refuses that for apikey", async () => {
    harness = await credentialsApp();
    const created = await harness.app.inject({
      method: "POST",
      url: "/api/credentials",
      headers: harness.headers,
      payload: { agent: "codex", method: "oauth", label: "via-login", value: "", source: "interactive" },
    });
    expect(created.statusCode).toBe(201);
    const row = await harness.store.getCredential(created.json().id);
    expect(row?.storageDir).toBe(row?.id);
    // Directory exists for the container to bind-mount; no auth file yet.
    const dir = path.join(harness.config.credentialsRoot!, row!.id);
    expect((await stat(dir)).isDirectory()).toBe(true);
    await expect(stat(path.join(dir, "auth.json"))).rejects.toThrow();
    const audit = (await harness.store.listAuditEvents({ credentialId: row!.id })).find((e) => e.action === "credential_create");
    expect(audit?.result).toBe("oauth:codex:interactive");

    const apikey = await harness.app.inject({
      method: "POST",
      url: "/api/credentials",
      headers: harness.headers,
      payload: { agent: "codex", method: "apikey", label: "nope", value: "", source: "interactive" },
    });
    expect(apikey.statusCode).toBe(400);
    expect(apikey.json().code).toBe("unsupported_method");
    // setup-token writes no file: an empty Claude row could never be filled.
    const claude = await harness.app.inject({
      method: "POST",
      url: "/api/credentials",
      headers: harness.headers,
      payload: { agent: "claude", method: "oauth", label: "nope2", value: "", source: "interactive" },
    });
    expect(claude.statusCode).toBe(400);
    expect(claude.json().code).toBe("unsupported_method");
  });

  it("rolls the row back when the material cannot be written", async () => {
    harness = await credentialsApp();
    const { store, config } = harness;
    // Routes can only be registered before boot, so the write seam is driven
    // against a minimal fastify double instead of a second live app.
    const routes = new Map<string, (request: unknown, reply: unknown) => Promise<unknown>>();
    registerCredentialRoutes(
      {
        get: () => undefined,
        post: (url: string, handler: never) => routes.set(`POST ${url}`, handler),
        patch: () => undefined,
        delete: () => undefined,
      } as never,
      {
        store,
        config,
        userAuth: { enabled: true },
        filterByProjectAccess: async (_request, items) => items,
        writeMaterial: async () => { throw new Error("disk full"); },
      },
    );
    const sent: { code?: number; body?: unknown } = {};
    const reply = {
      code(value: number) { sent.code = value; return this; },
      send(body: unknown) { sent.body = body; return this; },
    };
    await routes.get("POST /api/credentials")!(
      {
        body: { agent: "codex", method: "apikey", label: "boom", value: "sk-1" },
        log: { error: () => undefined, warn: () => undefined },
        gitlabUser: { id: ALICE.id, username: ALICE.username, scopes: ["api"], accessToken: "at" },
      },
      reply,
    );
    expect(sent.code).toBe(500);
    expect((sent.body as { code: string }).code).toBe("storage_write_failed");
    expect(await store.listAllCredentials()).toHaveLength(0);
    const audits = await store.listAuditEvents({});
    expect(audits.some((event) => event.action === "credential_delete" && event.result === "rollback")).toBe(true);
  });

  it("audits the creation with enum segments only", async () => {
    harness = await credentialsApp();
    const response = await harness.app.inject({
      method: "POST",
      url: "/api/credentials",
      headers: harness.headers,
      payload: { agent: "codex", method: "apikey", label: "audit-me", value: "sk-1" },
    });
    const audits = await harness.store.listAuditEvents({});
    const created = audits.find((event) => event.action === "credential_create")!;
    expect(created.projectId).toBe(0);
    expect(created.credentialId).toBe(response.json().id);
    expect(created.result).toBe("apikey:codex");
    expect(created.result).not.toContain("audit-me");
  });

  it("creates an encrypted custom provider without a runner-native directory", async () => {
    harness = await credentialsApp();
    const response = await harness.app.inject({
      method: "POST",
      url: "/api/credentials",
      headers: harness.headers,
      payload: {
        method: "openai_chat",
        label: "gateway",
        baseUrl: "https://gateway.example/v1/",
        apiKey: "provider-secret",
      },
    });
    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({ method: "openai_chat", label: "gateway" });
    expect(response.json()).not.toHaveProperty("agent");
    const row = await harness.store.getCredential(response.json().id);
    expect(row?.storageDir).toBeUndefined();
    expect(decryptCustomProviderSecret(
      row!,
      parseEncryptionKey(harness.config.gitlabUserTokenEncryptionKey),
    )).toEqual({ baseUrl: "https://gateway.example/v1", apiKey: "provider-secret" });
  });
});

describe("POST /api/provider-models", () => {
  it("returns a Claude-compatible connection without persisting the key", async () => {
    harness = await credentialsApp({
      fetchHandler: (url) => {
        if (url === "https://gateway.example/anthropic/v1/models") {
          return Response.json({ data: [{ id: "claude-sonnet-4" }] });
        }
        return undefined;
      },
    });
    const before = await harness.store.listCredentialsByOwner(ALICE.id);
    const response = await harness.app.inject({
      method: "POST",
      url: "/api/provider-models",
      headers: harness.headers,
      payload: {
        method: "anthropic_messages",
        baseUrl: "https://gateway.example/anthropic/v1",
        apiKey: "unsaved-secret",
      },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      models: [{ id: "claude-sonnet-4" }],
      connection: {
        provider: "custom",
        method: "anthropic_messages",
        profile: "claude_compatible",
      },
    });
    expect(response.json()).not.toHaveProperty("connection.model");
    expectNoSecrets(response.body);
    expect(await harness.store.listCredentialsByOwner(ALICE.id)).toEqual(before);
  });

  it("returns an OpenAI-compatible connection for chat completions", async () => {
    harness = await credentialsApp({
      fetchHandler: (url) => {
        if (url === "https://gateway.example/v1/models") {
          return Response.json({ data: [{ id: "gpt-4.1" }] });
        }
        return undefined;
      },
    });
    const response = await harness.app.inject({
      method: "POST",
      url: "/api/provider-models",
      headers: harness.headers,
      payload: {
        method: "openai_chat",
        baseUrl: "https://gateway.example/v1",
        apiKey: "unsaved-secret",
      },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().connection).toEqual({
      provider: "custom",
      method: "openai_chat",
      profile: "openai_compatible",
    });
  });
});

describe("PATCH / DELETE /api/credentials/:id", () => {
  it("renames without clearing the verification columns", async () => {
    harness = await credentialsApp();
    const credential = await seed(harness.store, {
      label: "old",
      verifiedOk: true,
      verifiedAt: "2024-05-05T00:00:00.000Z",
      verificationCode: "ok",
    });
    const response = await harness.app.inject({
      method: "PATCH",
      url: `/api/credentials/${credential.id}`,
      headers: harness.headers,
      payload: { label: "new-name" },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().label).toBe("new-name");
    const row = (await harness.store.getCredential(credential.id))!;
    expect(row.verifiedOk).toBe(true);
    expect(row.verifiedAt).toBe("2024-05-05T00:00:00.000Z");
    expect(row.verificationCode).toBe("ok");
  });

  it("rejects an invalid new label", async () => {
    harness = await credentialsApp();
    const credential = await seed(harness.store);
    const response = await harness.app.inject({
      method: "PATCH",
      url: `/api/credentials/${credential.id}`,
      headers: harness.headers,
      payload: { label: "no spaces allowed" },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().code).toBe("invalid_label");
  });

  it("answers 404 for somebody else's row, identically to a missing one", async () => {
    harness = await credentialsApp();
    const theirs = await seed(harness.store, { ownerGitlabUserId: 99, ownerUsername: "bob" });
    const missing = await harness.app.inject({
      method: "DELETE",
      url: "/api/credentials/does-not-exist",
      headers: harness.headers,
    });
    const foreign = await harness.app.inject({
      method: "DELETE",
      url: `/api/credentials/${theirs.id}`,
      headers: harness.headers,
    });
    expect(foreign.statusCode).toBe(404);
    expect(foreign.body).toBe(missing.body);
    const patched = await harness.app.inject({
      method: "PATCH",
      url: `/api/credentials/${theirs.id}`,
      headers: harness.headers,
      payload: { label: "hijack" },
    });
    expect(patched.statusCode).toBe(404);
    expect(await harness.store.getCredential(theirs.id)).toBeTruthy();
  });

  it("still answers 404 when a manager targets somebody else's row", async () => {
    harness = await credentialsApp({ managers: ["alice"] });
    const theirs = await seed(harness.store, { ownerGitlabUserId: 99, ownerUsername: "bob" });
    const response = await harness.app.inject({
      method: "DELETE",
      url: `/api/credentials/${theirs.id}`,
      headers: harness.headers,
    });
    expect(response.statusCode).toBe(404);
    expect(await harness.store.getCredential(theirs.id)).toBeTruthy();
  });

  it("deletes the row, its bindings, its directory and audits it", async () => {
    harness = await credentialsApp();
    const created = await harness.app.inject({
      method: "POST",
      url: "/api/credentials",
      headers: harness.headers,
      payload: { agent: "codex", method: "apikey", label: "doomed", value: "sk-1" },
    });
    const id = created.json().id;
    await harness.store.createCredentialBinding({
      credentialId: id,
      targetKind: "project",
      targetRef: "10",
      boundByUserId: ALICE.id,
    });
    const response = await harness.app.inject({
      method: "DELETE",
      url: `/api/credentials/${id}`,
      headers: harness.headers,
    });
    expect(response.statusCode).toBe(204);
    expect(response.body).toBe("");
    expect(await harness.store.getCredential(id)).toBeUndefined();
    expect(await harness.store.listCredentialBindingsByCredential(id)).toHaveLength(0);
    await expect(stat(path.join(harness.config.credentialsRoot!, id))).rejects.toThrow();
    const audits = await harness.store.listAuditEvents({});
    const deleted = audits.find((event) => event.action === "credential_delete")!;
    expect(deleted.credentialId).toBe(id);
    expect(deleted.result).toBe("apikey:codex");
  });

  it("stops the credential's retained containers under enforce, before the directory goes", async () => {
    const calls: string[] = [];
    harness = await credentialsApp({
      launchGate: { preflight: async () => ({ decision: "allow" }) } as never,
      runner: {
        stopPersistentContainer: async (name: string) => {
          calls.push(`stop:${name}`);
        },
      } as never,
    });
    const credential = await seed(harness.store);
    await mkdir(path.join(harness.config.credentialsRoot!, credential.id), { recursive: true });
    await harness.store.upsertMergeRequestLifecycle({
      projectId: 900,
      mergeRequestIid: 4,
      containerId: "ci-agent-mr-900-4",
      workspacePath: "/ws/900-4",
      status: "OPEN",
      credentialId: credential.id,
    });

    const response = await harness.app.inject({
      method: "DELETE",
      url: `/api/credentials/${credential.id}`,
      headers: harness.headers,
    });

    expect(response.statusCode).toBe(204);
    // The snapshot has to be taken before the row is deleted: the reverse
    // lookup is by lifecycle row, which no longer resolves afterwards.
    expect(calls).toEqual(["stop:ci-agent-mr-900-4"]);
    expect(await harness.store.getCredential(credential.id)).toBeUndefined();
    await expect(stat(path.join(harness.config.credentialsRoot!, credential.id))).rejects.toThrow();
    const invalidation = (await harness.store.listAuditEvents({}))
      .filter((event) => event.action === "credential_containers_invalidated")
      .map((event) => JSON.parse(event.result) as Record<string, unknown>);
    expect(invalidation).toHaveLength(1);
    expect(invalidation[0]).toMatchObject({ trigger: "delete", stopped: 1 });
  });

  it("still deletes when stopping a container fails", async () => {
    harness = await credentialsApp({
      launchGate: { preflight: async () => ({ decision: "allow" }) } as never,
      runner: {
        stopPersistentContainer: async () => {
          throw new Error("docker down");
        },
      } as never,
    });
    const credential = await seed(harness.store);
    await mkdir(path.join(harness.config.credentialsRoot!, credential.id), { recursive: true });
    await harness.store.upsertMergeRequestLifecycle({
      projectId: 901,
      mergeRequestIid: 1,
      containerId: "ci-agent-mr-901-1",
      workspacePath: "/ws/901-1",
      status: "OPEN",
      credentialId: credential.id,
    });

    const response = await harness.app.inject({
      method: "DELETE",
      url: `/api/credentials/${credential.id}`,
      headers: harness.headers,
    });

    expect(response.statusCode).toBe(204);
    expect(await harness.store.getCredential(credential.id)).toBeUndefined();
    await expect(stat(path.join(harness.config.credentialsRoot!, credential.id))).rejects.toThrow();
  });

  it("still answers 204 when the directory cannot be removed", async () => {
    harness = await credentialsApp();
    // A storageDir the path validator rejects makes removal throw without
    // depending on filesystem permissions.
    const credential = await seed(harness.store, { storageDir: "../escape" });
    const response = await harness.app.inject({
      method: "DELETE",
      url: `/api/credentials/${credential.id}`,
      headers: harness.headers,
    });
    expect(response.statusCode).toBe(204);
    expect(await harness.store.getCredential(credential.id)).toBeUndefined();
  });
});

describe("DELETE /api/projects/:id/credential-bindings/:bindingId (container invalidation)", () => {
  it("stops the credential's retained containers under enforce without delaying the 204", async () => {
    const calls: string[] = [];
    harness = await credentialsApp({
      launchGate: { preflight: async () => ({ decision: "allow" }) } as never,
      projectAccess: () => 40,
      runner: {
        stopPersistentContainer: async (name: string) => {
          calls.push(`stop:${name}`);
        },
      } as never,
    });
    const credential = await seed(harness.store);
    const binding = await harness.store.createCredentialBinding({
      credentialId: credential.id,
      targetKind: "project",
      targetRef: "7",
      boundByUserId: ALICE.id,
    });
    await harness.store.upsertMergeRequestLifecycle({
      projectId: 903,
      mergeRequestIid: 2,
      containerId: "ci-agent-mr-903-2",
      workspacePath: "/ws/903-2",
      status: "OPEN",
      credentialId: credential.id,
    });

    const response = await harness.app.inject({
      method: "DELETE",
      url: `/api/projects/7/credential-bindings/${binding.id}`,
      headers: harness.headers,
    });
    expect(response.statusCode).toBe(204);
    // 钩子是 fire-and-forget：204 先返回，副作用在随后的微任务里跑完。
    await vi.waitFor(() => expect(calls).toEqual(["stop:ci-agent-mr-903-2"]));
  });

  it("still answers 204 when stopping the container throws", async () => {
    harness = await credentialsApp({
      launchGate: { preflight: async () => ({ decision: "allow" }) } as never,
      projectAccess: () => 40,
      runner: {
        stopPersistentContainer: async () => {
          throw new Error("docker down");
        },
      } as never,
    });
    const credential = await seed(harness.store);
    const binding = await harness.store.createCredentialBinding({
      credentialId: credential.id,
      targetKind: "project",
      targetRef: "7",
      boundByUserId: ALICE.id,
    });
    await harness.store.upsertMergeRequestLifecycle({
      projectId: 904,
      mergeRequestIid: 1,
      containerId: "ci-agent-mr-904-1",
      workspacePath: "/ws/904-1",
      status: "OPEN",
      credentialId: credential.id,
    });

    const response = await harness.app.inject({
      method: "DELETE",
      url: `/api/projects/7/credential-bindings/${binding.id}`,
      headers: harness.headers,
    });
    expect(response.statusCode).toBe(204);
    expect(await harness.store.getCredentialBinding(binding.id)).toBeUndefined();
  });
});

describe("GET /api/admin/credentials", () => {
  it("lists every owner's rows without binding counts", async () => {
    harness = await credentialsApp({ managers: ["alice"] });
    await seed(harness.store, { label: "mine" });
    const theirs = await seed(harness.store, {
      label: "theirs",
      ownerGitlabUserId: 99,
      ownerUsername: "bob",
      verifiedOk: false,
      verificationCode: "exit_nonzero",
    });
    const response = await harness.app.inject({
      method: "GET",
      url: "/api/admin/credentials",
      headers: harness.headers,
    });
    expect(response.statusCode).toBe(200);
    expectNoSecrets(response.body);
    const rows = response.json().credentials as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => !("bindingCount" in row))).toBe(true);
    expect(rows.find((row) => row.id === theirs.id)!.verificationText).toBe("验证失败：凭证被上游拒绝");
  });

  it("refuses a caller outside the manager allowlist", async () => {
    harness = await credentialsApp({ managers: ["carol"] });
    const response = await harness.app.inject({
      method: "GET",
      url: "/api/admin/credentials",
      headers: harness.headers,
    });
    expect(response.statusCode).toBe(403);
    expect(response.json().code).toBe("forbidden");
  });

  it("refuses an allowlisted caller whose token has no write scope", async () => {
    harness = await credentialsApp({ managers: ["alice"], scope: "api" });
    const response = await harness.app.inject({
      method: "GET",
      url: "/api/admin/credentials",
      headers: harness.headers,
    });
    // GET skips the app-wide write-scope preHandler, so the route's own gate is
    // the only responder — the single path on which its scope half is testable.
    expect(response.statusCode).toBe(403);
    expect(response.json().code).toBe("forbidden");
  });
});

describe("DELETE /api/admin/credentials/:id", () => {
  it("refuses a caller outside the manager allowlist and keeps the row", async () => {
    harness = await credentialsApp({ managers: ["carol"] });
    const theirs = await seed(harness.store, { ownerGitlabUserId: 99, ownerUsername: "bob" });
    const response = await harness.app.inject({
      method: "DELETE",
      url: `/api/admin/credentials/${theirs.id}`,
      headers: harness.headers,
    });
    expect(response.statusCode).toBe(403);
    expect(response.json().code).toBe("forbidden");
    expect(await harness.store.getCredential(theirs.id)).toBeTruthy();
  });

  it("refuses an allowlisted caller whose token has no write scope", async () => {
    harness = await credentialsApp({ managers: ["alice"], scope: "api" });
    const theirs = await seed(harness.store, { ownerGitlabUserId: 99, ownerUsername: "bob" });
    const response = await harness.app.inject({
      method: "DELETE",
      url: `/api/admin/credentials/${theirs.id}`,
      headers: harness.headers,
    });
    expect(response.statusCode).toBe(403);
    // The app-wide write-scope preHandler answers first here; the route's own
    // `forbidden` body only shows for an in-scope caller off the allowlist.
    expect(await harness.store.getCredential(theirs.id)).toBeTruthy();
  });

  it("deletes somebody else's row, its bindings and its directory, audited as the manager", async () => {
    harness = await credentialsApp({ managers: ["alice"] });
    const theirs = await seed(harness.store, {
      ownerGitlabUserId: 99,
      ownerUsername: "bob",
      method: "oauth",
    });
    await harness.store.updateCredential(theirs.id, { storageDir: theirs.id });
    await mkdir(path.join(harness.config.credentialsRoot!, theirs.id), { recursive: true });
    await harness.store.createCredentialBinding({
      credentialId: theirs.id,
      targetKind: "project",
      targetRef: "10",
      boundByUserId: 99,
    });
    const response = await harness.app.inject({
      method: "DELETE",
      url: `/api/admin/credentials/${theirs.id}`,
      headers: harness.headers,
    });
    expect(response.statusCode).toBe(204);
    expect(await harness.store.getCredential(theirs.id)).toBeUndefined();
    expect(await harness.store.listCredentialBindingsByCredential(theirs.id)).toHaveLength(0);
    await expect(stat(path.join(harness.config.credentialsRoot!, theirs.id))).rejects.toThrow();
    const deleted = (await harness.store.listAuditEvents({}))
      .find((event) => event.action === "credential_delete")!;
    expect(deleted.credentialId).toBe(theirs.id);
    expect(deleted.result).toBe("admin:oauth:codex");
    // The actor is the manager who clicked, never the row's owner.
    expect(JSON.stringify(deleted.actor)).toContain("alice");
  });

  it("answers 204 without auditing when the id does not exist", async () => {
    harness = await credentialsApp({ managers: ["alice"] });
    const response = await harness.app.inject({
      method: "DELETE",
      url: "/api/admin/credentials/nope",
      headers: harness.headers,
    });
    expect(response.statusCode).toBe(204);
    expect((await harness.store.listAuditEvents({})).filter((e) => e.action === "credential_delete")).toHaveLength(0);
  });

  it("removes only CREDENTIALS_ROOT/<id>, never the legacy global directory a migrated row came from", async () => {
    harness = await credentialsApp({ managers: ["alice"] });
    // A row shaped exactly like the startup migration's output (P1-4): label
    // `migrated-<agent>`, storageDir === id.
    const migrated = await seed(harness.store, {
      label: "migrated-codex",
      ownerGitlabUserId: 99,
      ownerUsername: "bob",
    });
    await harness.store.updateCredential(migrated.id, { storageDir: migrated.id });
    await mkdir(path.join(harness.config.credentialsRoot!, migrated.id), { recursive: true });
    await writeFile(path.join(harness.config.credentialsRoot!, migrated.id, "auth.json"), "{}");
    // The legacy CODEX_HOME the migration copied FROM. It lives outside
    // CREDENTIALS_ROOT and must survive: legacy mode still reads it until P4-3.
    const legacyHome = path.join(harness.workDir, "legacy-codex-home");
    await mkdir(legacyHome, { recursive: true });
    await writeFile(path.join(legacyHome, "auth.json"), "legacy-sentinel");

    const response = await harness.app.inject({
      method: "DELETE",
      url: `/api/admin/credentials/${migrated.id}`,
      headers: harness.headers,
    });
    expect(response.statusCode).toBe(204);
    await expect(stat(path.join(harness.config.credentialsRoot!, migrated.id))).rejects.toThrow();
    expect(await readFile(path.join(legacyHome, "auth.json"), "utf8")).toBe("legacy-sentinel");
  });

  it("leaves every directory outside the credentials root untouched", async () => {
    harness = await credentialsApp({ managers: ["alice"] });
    const credential = await seed(harness.store, { ownerGitlabUserId: 99, ownerUsername: "bob" });
    // storageDir deliberately differs from the id: the delete must follow the
    // column, and still stay inside the root.
    await harness.store.updateCredential(credential.id, { storageDir: "elsewhere" });
    await mkdir(path.join(harness.config.credentialsRoot!, "elsewhere"), { recursive: true });
    await mkdir(path.join(harness.config.credentialsRoot!, credential.id), { recursive: true });
    const before = (await readdir(harness.workDir)).sort();

    const response = await harness.app.inject({
      method: "DELETE",
      url: `/api/admin/credentials/${credential.id}`,
      headers: harness.headers,
    });
    expect(response.statusCode).toBe(204);
    await expect(stat(path.join(harness.config.credentialsRoot!, "elsewhere"))).rejects.toThrow();
    // The id-named directory is NOT the one the column pointed at.
    expect(await stat(path.join(harness.config.credentialsRoot!, credential.id))).toBeTruthy();
    expect((await readdir(harness.workDir)).sort()).toEqual(before);
  });

  it("still answers 204 when the directory cannot be removed", async () => {
    harness = await credentialsApp({ managers: ["alice"] });
    const credential = await seed(harness.store, {
      ownerGitlabUserId: 99,
      ownerUsername: "bob",
      storageDir: "../escape",
    });
    const response = await harness.app.inject({
      method: "DELETE",
      url: `/api/admin/credentials/${credential.id}`,
      headers: harness.headers,
    });
    expect(response.statusCode).toBe(204);
    expect(await harness.store.getCredential(credential.id)).toBeUndefined();
  });

  it("offers no endpoint that reassigns a credential's owner", async () => {
    // Text guard: every current and future endpoint has to be covered, so the
    // source is scanned (docs/development/testing.md "只能读文本的守护", group 1).
    const httpDir = new URL("../apps/server/src/http/", import.meta.url);
    for (const file of (await readdir(httpDir)).filter((name) => name.endsWith(".ts"))) {
      // Name-insensitive: the request body is `body` in POST and `raw` in
      // PATCH, so asserting on one spelling guards neither. Reading
      // `credential.ownerGitlabUserId` for a gate is fine; reading it off any
      // request payload is not.
      expect(await readFile(new URL(file, httpDir), "utf8"))
        .not.toMatch(/\b(body|raw|payload|input|params|query)\s*(\.|\[")ownerGitlabUserId/);
    }
    harness = await credentialsApp({ managers: ["alice"] });
    const theirs = await seed(harness.store, { ownerGitlabUserId: 99, ownerUsername: "bob" });
    const response = await harness.app.inject({
      method: "PATCH",
      url: `/api/credentials/${theirs.id}`,
      headers: harness.headers,
      payload: { label: "hijack", ownerGitlabUserId: ALICE.id },
    });
    expect(response.statusCode).toBe(404);
    expect((await harness.store.getCredential(theirs.id))!.ownerGitlabUserId).toBe(99);
  });

  it("ignores ownerGitlabUserId when the owner patches their own credential", async () => {
    harness = await credentialsApp({ managers: ["alice"] });
    const mine = await seed(harness.store, { label: "mine" });
    const response = await harness.app.inject({
      method: "PATCH",
      url: `/api/credentials/${mine.id}`,
      headers: harness.headers,
      payload: { label: "renamed", ownerGitlabUserId: 99, ownerUsername: "bob" },
    });
    expect(response.statusCode).toBe(200);
    const after = (await harness.store.getCredential(mine.id))!;
    expect(after.label).toBe("renamed");
    expect(after.ownerGitlabUserId).toBe(ALICE.id);
    expect(after.ownerUsername).toBe(ALICE.username);
  });
});

describe("GET /api/admin/credentials — system fallback flag", () => {
  it("marks the system-bound row with one binding query for the whole page", async () => {
    harness = await credentialsApp({ managers: ["alice"] });
    const fallback = await seed(harness.store, { label: "fallback" });
    const plain = await seed(harness.store, { label: "plain" });
    await harness.store.createCredentialBinding({
      credentialId: fallback.id,
      targetKind: "system",
      boundByUserId: ALICE.id,
    });
    const spy = vi.spyOn(harness.store, "listCredentialBindingsByTarget");
    const response = await harness.app.inject({
      method: "GET",
      url: "/api/admin/credentials",
      headers: harness.headers,
    });
    const rows = response.json().credentials as Array<{ id: string; systemBound: boolean }>;
    expect(rows.find((row) => row.id === fallback.id)!.systemBound).toBe(true);
    expect(rows.find((row) => row.id === plain.id)!.systemBound).toBe(false);
    // One query, not a per-row fan-out.
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("serialises exactly the agreed key set", async () => {
    harness = await credentialsApp({ managers: ["alice"] });
    await seed(harness.store, {
      storageDir: "abc",
      fingerprint: "fp",
      verificationCode: "ok",
      verifiedOk: true,
      verifiedAt: "2024-05-05T00:00:00.000Z",
      disabledReason: "owner_blocked",
    });
    const response = await harness.app.inject({
      method: "GET",
      url: "/api/admin/credentials",
      headers: harness.headers,
    });
    expectNoSecrets(response.body);
    expect(Object.keys(response.json().credentials[0]).sort()).toEqual([
      "agent",
      "createdAt",
      "disabledReason",
      "disabledReasonText",
      "id",
      "label",
      "method",
      "ownerGitlabUserId",
      "ownerUsername",
      "systemBound",
      "updatedAt",
      "verificationText",
      "verifiedAt",
      "verifiedOk",
    ]);
  });

  it("marks every row a task could still resolve to, not just the display winner", async () => {
    harness = await credentialsApp({ managers: ["alice"] });
    const disabled = await seed(harness.store, { label: "disabled", disabledReason: "migration_owner_missing" });
    // A copilot row is a system candidate for every agent in the resolver, so
    // deleting it does remove the fallback and must carry the warning.
    const copilot = await seed(harness.store, { label: "copilot-row", method: "copilot", agent: undefined });
    const older = await seed(harness.store, { label: "older" });
    const newer = await seed(harness.store, { label: "newer" });
    // boundAt is explicit: the ordering must not ride on insertion order.
    const boundAt: Record<string, string> = {
      [disabled.id]: "2024-01-01T00:00:00.000Z",
      [copilot.id]: "2024-01-01T00:00:00.000Z",
      [older.id]: "2024-01-02T00:00:00.000Z",
      [newer.id]: "2024-01-03T00:00:00.000Z",
    };
    for (const id of [disabled.id, copilot.id, older.id, newer.id]) {
      await harness.store.createCredentialBinding({
        credentialId: id,
        targetKind: "system",
        boundByUserId: ALICE.id,
        boundAt: boundAt[id],
      });
    }
    const response = await harness.app.inject({
      method: "GET",
      url: "/api/admin/credentials",
      headers: harness.headers,
    });
    const flag = (id: string) =>
      (response.json().credentials as Array<{ id: string; systemBound: boolean }>).find((row) => row.id === id)!.systemBound;
    // Disabled rows are excluded by the resolver too, so they are not a loss.
    expect(flag(disabled.id)).toBe(false);
    expect(flag(copilot.id)).toBe(true);
    // Same agent, two system bindings: the older one is still reached when the
    // newest is excluded at evaluation time, so it is a fallback source as well.
    expect(flag(newer.id)).toBe(true);
    expect(flag(older.id)).toBe(true);
    // The flag is the shared candidate rule applied to the system bindings,
    // the same function the resolver's filter is aligned with.
    const shared = systemFallbackCandidateIds(await harness.store.listCredentialBindingsByTarget("system"));
    for (const row of response.json().credentials as Array<{ id: string; systemBound: boolean }>) {
      expect(row.systemBound, row.id).toBe(shared.has(row.id));
    }
  });

  it("resolves disabledReason to operator text, passing unknown values through", async () => {
    harness = await credentialsApp({ managers: ["alice"] });
    await seed(harness.store, { label: "known", disabledReason: "migration_owner_missing" });
    await seed(harness.store, { label: "unknown", disabledReason: "some_future_reason" });
    const response = await harness.app.inject({
      method: "GET",
      url: "/api/admin/credentials",
      headers: harness.headers,
    });
    const rows = response.json().credentials as Array<{ label: string; disabledReasonText: string }>;
    expect(rows.find((row) => row.label === "known")!.disabledReasonText).toBe("迁移时未能确定所有者");
    expect(rows.find((row) => row.label === "unknown")!.disabledReasonText).toBe("some_future_reason");
  });
});

/**
 * One running deployment, two real GitLab logins. The single-verb versions of
 * the ownership checks already exist (`credentials-api.test.ts` "answers 404
 * for somebody else's row…" / "still answers 404 when a manager…",
 * `credentials-verify-api.test.ts` "answers 404 to a non-owner…"); these cases
 * are not here to cover a new branch but to lock owner isolation as a single
 * invariant across all three verbs, with both accounts genuinely signed in on
 * the same app rather than one of them faked by an owner id in the store.
 */
describe("two callers on one deployment", () => {
  const BOB = { id: 99, username: "bob" };

  async function twoAccounts(options: Parameters<typeof credentialsApp>[0] = {}) {
    harness = await credentialsApp(options);
    const bob = await harness.signInAs(BOB);
    return { alice: harness.headers, bob: { cookie: bob, origin: harness.headers.origin } };
  }

  it("hands each caller a disjoint credential list", async () => {
    const { alice, bob } = await twoAccounts();
    const mine = await seed(harness!.store, { label: "alice-only" });
    const theirs = await seed(harness!.store, {
      label: "bob-only",
      ownerGitlabUserId: BOB.id,
      ownerUsername: BOB.username,
    });
    const ids = async (headers: Record<string, string>) => {
      const response = await harness!.app.inject({ method: "GET", url: "/api/credentials", headers });
      expect(response.statusCode).toBe(200);
      return { body: response.body, ids: (response.json().credentials as Array<{ id: string }>).map((row) => row.id) };
    };
    const forAlice = await ids(alice);
    const forBob = await ids(bob);
    expect(forAlice.ids).toEqual([mine.id]);
    expect(forBob.ids).toEqual([theirs.id]);
    expect(forAlice.body).not.toContain("bob-only");
    expect(forBob.body).not.toContain("alice-only");
  });

  it("answers every cross-account verb exactly as it answers an unknown id", async () => {
    const { alice } = await twoAccounts();
    const theirs = await seed(harness!.store, {
      label: "bob-only",
      ownerGitlabUserId: BOB.id,
      ownerUsername: BOB.username,
    });
    const verbs = [
      { method: "PATCH" as const, suffix: "", payload: { label: "hijacked" } },
      { method: "DELETE" as const, suffix: "", payload: undefined },
      { method: "POST" as const, suffix: "/verify", payload: {} },
    ];
    for (const { method, suffix, payload } of verbs) {
      const foreign = await harness!.app.inject({
        method,
        url: `/api/credentials/${theirs.id}${suffix}`,
        headers: alice,
        ...(payload ? { payload } : {}),
      });
      const missing = await harness!.app.inject({
        method,
        url: `/api/credentials/does-not-exist${suffix}`,
        headers: alice,
        ...(payload ? { payload } : {}),
      });
      expect(foreign.statusCode).toBe(404);
      // Byte-identical: the response cannot be used to probe whether an id
      // exists under another account.
      expect(foreign.body).toBe(missing.body);
    }
    expect(await harness!.store.getCredential(theirs.id)).toMatchObject({ label: "bob-only" });
  });

  it("serves both non-managers the same deployment-level auth source aggregate", async () => {
    // GET /api/auth-sources is a SYSTEM-scope view of the deployment's own
    // provider credentials, deliberately NOT filtered by owner. Only the
    // manager gate (readOnly + operator detail) differs per caller. Asserted
    // explicitly so a later reader does not mistake this for a missing test.
    const { alice, bob } = await twoAccounts({ managers: ["carol"] });
    const forAlice = await harness!.app.inject({ method: "GET", url: "/api/auth-sources", headers: alice });
    const forBob = await harness!.app.inject({ method: "GET", url: "/api/auth-sources", headers: bob });
    expect(forAlice.statusCode).toBe(200);
    expect(forAlice.json()).toMatchObject({ readOnly: true });
    expect(forBob.body).toBe(forAlice.body);
  });

  it("filters GET /api/runners by project membership", async () => {
    // alice may read project 10, bob project 20; each runs one in-flight task.
    const { alice, bob } = await twoAccounts({
      projectAccess: (userId, projectId) =>
        (userId === 7 && projectId === "10") || (userId === BOB.id && projectId === "20") ? 40 : 0,
    });
    for (const [projectId, agent] of [[10, "codex"], [20, "claude"]] as const) {
      await seedTask(harness!.store, projectId, agent);
    }
    // Guard the precondition: the assertions below only mean "filtered by
    // membership" if both tasks really landed on distinct agents.
    expect((await harness!.store.listTasks()).map((task) => task.agent).sort())
      .toEqual(["claude", "codex"]);
    const counts = async (headers: Record<string, string>) => {
      const response = await harness!.app.inject({ method: "GET", url: "/api/runners", headers });
      expect(response.statusCode).toBe(200);
      return Object.fromEntries((response.json().runners as Array<{ id: string; activeTaskCount: number }>)
        .map((runner) => [runner.id, runner.activeTaskCount]));
    };
    expect(await counts(alice)).toMatchObject({ codex: 1, claude: 0 });
    expect(await counts(bob)).toMatchObject({ codex: 0, claude: 1 });
  });
});

describe("PATCH /api/admin/credentials/:id — re-enable", () => {
  it("refuses a caller outside the manager allowlist", async () => {
    harness = await credentialsApp({ managers: ["carol"] });
    const theirs = await seed(harness.store, { ownerGitlabUserId: 99, ownerUsername: "bob" });
    await harness.store.updateCredential(theirs.id, { disabledReason: "owner_blocked" });
    const response = await harness.app.inject({
      method: "PATCH",
      url: `/api/admin/credentials/${theirs.id}`,
      headers: harness.headers,
      payload: { disabledReason: null },
    });
    expect(response.statusCode).toBe(403);
    expect((await harness.store.getCredential(theirs.id))?.disabledReason).toBe("owner_blocked");
  });

  it("answers 404 for an unknown id", async () => {
    harness = await credentialsApp({ managers: ["alice"] });
    const response = await harness.app.inject({
      method: "PATCH",
      url: "/api/admin/credentials/nope",
      headers: harness.headers,
      payload: { disabledReason: null },
    });
    expect(response.statusCode).toBe(404);
  });

  // Only clearing is allowed: this route is the recovery exit from an automatic
  // disable, not a manual-disable surface.
  it.each([{ disabledReason: "manual" }, { label: "x" }, {}])("rejects the body %o with 400", async (payload) => {
    harness = await credentialsApp({ managers: ["alice"] });
    const credential = await seed(harness.store);
    await harness.store.updateCredential(credential.id, { disabledReason: "owner_blocked" });
    const response = await harness.app.inject({
      method: "PATCH",
      url: `/api/admin/credentials/${credential.id}`,
      headers: harness.headers,
      payload,
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().code).toBe("invalid_patch");
    expect((await harness.store.getCredential(credential.id))?.disabledReason).toBe("owner_blocked");
  });

  it("clears the column, audits the manager and invalidates the owner cache", async () => {
    const credentialCache = { invalidateOwner: vi.fn() };
    harness = await credentialsApp({ managers: ["alice"], credentialCache });
    const theirs = await seed(harness.store, { ownerGitlabUserId: 99, ownerUsername: "bob" });
    await harness.store.updateCredential(theirs.id, { disabledReason: "owner_blocked" });

    const response = await harness.app.inject({
      method: "PATCH",
      url: `/api/admin/credentials/${theirs.id}`,
      headers: harness.headers,
      payload: { disabledReason: null },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().disabledReason).toBeUndefined();
    expectNoSecrets(response.payload);
    expect((await harness.store.getCredential(theirs.id))?.disabledReason).toBeUndefined();
    expect(credentialCache.invalidateOwner.mock.calls).toEqual([[99]]);
    const updated = (await harness.store.listAuditEvents({}))
      .filter((event) => event.action === "credential_update");
    expect(updated).toHaveLength(1);
    expect(updated[0]).toMatchObject({ result: "reenable", source: "console", credentialId: theirs.id });
    expect(JSON.stringify(updated[0]!.actor)).toContain("alice");
  });

  /**
   * A migration row carries ownerGitlabUserId=0, so clearing its reason makes
   * the console call it 可用 while every resolution still fails owner lookup.
   */
  it.each(["migration_owner_missing", "manual"])("refuses to clear %s", async (disabledReason) => {
    harness = await credentialsApp({ managers: ["alice"] });
    const credential = await seed(harness.store, { ownerGitlabUserId: 0, ownerUsername: "unknown" });
    await harness.store.updateCredential(credential.id, { disabledReason });

    const response = await harness.app.inject({
      method: "PATCH",
      url: `/api/admin/credentials/${credential.id}`,
      headers: harness.headers,
      payload: { disabledReason: null },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().code).toBe("not_reenablable");
    // Nothing heals migration rows since the startup migration was retired.
    if (disabledReason === "migration_owner_missing") {
      expect(response.json().error).toContain("请删除后重新录入");
      expect(response.json().error).not.toContain("系统自动恢复");
    }
    expect((await harness.store.getCredential(credential.id))?.disabledReason).toBe(disabledReason);
    expect((await harness.store.listAuditEvents({})).filter((e) => e.action === "credential_update")).toHaveLength(0);
  });

  it("is idempotent on a row that was never disabled", async () => {    const credentialCache = { invalidateOwner: vi.fn() };
    harness = await credentialsApp({ managers: ["alice"], credentialCache });
    const credential = await seed(harness.store);

    const response = await harness.app.inject({
      method: "PATCH",
      url: `/api/admin/credentials/${credential.id}`,
      headers: harness.headers,
      payload: { disabledReason: null },
    });

    expect(response.statusCode).toBe(200);
    expect((await harness.store.listAuditEvents({})).filter((e) => e.action === "credential_update")).toHaveLength(0);
    expect(credentialCache.invalidateOwner).not.toHaveBeenCalled();
  });
});

describe("PATCH /api/credentials/:id reserveQuotaPercent", () => {
  it("sets and clears reserveQuotaPercent for Codex OAuth and rejects unsupported or out-of-range values", async () => {
    harness = await credentialsApp();
    const oauth = await seed(harness.store, { agent: "codex", method: "oauth", label: "my-oauth" });
    const apiKey = await seed(harness.store, { agent: "codex", method: "apikey", label: "my-key" });

    const setRes = await harness.app.inject({
      method: "PATCH",
      url: `/api/credentials/${oauth.id}`,
      headers: harness.headers,
      payload: { reserveQuotaPercent: 25, reserveQuotaWeeklyPercent: 15 },
    });
    expect(setRes.statusCode).toBe(200);
    expect(setRes.json().reserveQuotaPercent).toBe(25);
    expect(setRes.json().reserveQuotaWeeklyPercent).toBe(15);
    expect((await harness.store.getCredential(oauth.id))?.reserveQuotaPercent).toBe(25);
    expect((await harness.store.getCredential(oauth.id))?.reserveQuotaWeeklyPercent).toBe(15);

    const clearRes = await harness.app.inject({
      method: "PATCH",
      url: `/api/credentials/${oauth.id}`,
      headers: harness.headers,
      payload: { reserveQuotaPercent: null, reserveQuotaWeeklyPercent: null },
    });
    expect(clearRes.statusCode).toBe(200);
    expect(clearRes.json().reserveQuotaPercent).toBeUndefined();
    expect(clearRes.json().reserveQuotaWeeklyPercent).toBeUndefined();
    expect((await harness.store.getCredential(oauth.id))?.reserveQuotaPercent).toBeUndefined();
    expect((await harness.store.getCredential(oauth.id))?.reserveQuotaWeeklyPercent).toBeUndefined();

    const outOfRange = await harness.app.inject({
      method: "PATCH",
      url: `/api/credentials/${oauth.id}`,
      headers: harness.headers,
      payload: { reserveQuotaPercent: 100 },
    });
    expect(outOfRange.statusCode).toBe(400);
    expect(outOfRange.json().code).toBe("invalid_reserve_quota");

    const unsupported = await harness.app.inject({
      method: "PATCH",
      url: `/api/credentials/${apiKey.id}`,
      headers: harness.headers,
      payload: { reserveQuotaPercent: 20 },
    });
    expect(unsupported.statusCode).toBe(400);
    expect(unsupported.json().code).toBe("invalid_reserve_quota");
  });
});
