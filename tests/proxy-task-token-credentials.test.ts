import { mkdir, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createProxyTaskTokenService, type ProxyTaskTokenService } from "../apps/server/src/proxy-task-token.ts";
import type { InMemoryStore } from "../apps/server/src/store.ts";
import { bindingApp, SIGNED_IN_USER_ID } from "./helpers/credential-bindings.ts";
import { credentialsApp } from "./helpers/credentials-api.ts";

/**
 * The credential-side revocation paths. These live apart from the cancel-path
 * suite because they must go through the REAL HTTP routes: the wiring is a
 * single optional deps field on each router, so anyone refactoring the deps can
 * drop it without a service-level test ever turning red.
 */

type CredentialsHarness = Awaited<ReturnType<typeof credentialsApp>>;

let harness: CredentialsHarness | undefined;

afterEach(async () => {
  await harness?.cleanup();
  harness = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function tokenServiceStub(onRevoke?: () => void): {
  service: ProxyTaskTokenService;
  revoke: ReturnType<typeof vi.fn>;
} {
  const revoke = vi.fn(async () => {
    onRevoke?.();
    return 0;
  });
  return {
    service: { issue: vi.fn(), resolve: vi.fn(), revoke } as unknown as ProxyTaskTokenService,
    revoke,
  };
}

describe("temporary task grants", () => {
  it("attributes a cancellation without revoking the account or another task's token", async () => {
    harness = await credentialsApp({ projectAccess: () => 40, user: { id: SIGNED_IN_USER_ID, username: "alice" } });
    const { app, store, headers } = harness;
    const account = await store.createCredential({ agent: "codex", method: "apikey", label: "synthetic-label",
      ownerGitlabUserId: 77, ownerUsername: "shared-owner" });
    const binding = await store.createCredentialBinding({ runnerAgent: "codex", credentialId: account.id,
      targetKind: "project", targetRef: "7", boundByUserId: 77 });
    const task = await store.createTask({ trigger: "SESSION_ASK", project: { id: 7, pathWithNamespace: "fe/project-7" },
      agent: "codex", command: { kind: "ask", message: "status" }, payload: {} });
    const grants = createProxyTaskTokenService(store);
    const own = await grants.issue({ taskId: task.id, credentialId: account.id });
    const other = await grants.issue({ taskId: "another-task", credentialId: account.id });
    const cancel = () => app.inject({ method: "POST", url: "/api/tasks/" + task.id + "/cancel", headers });
    expect((await cancel()).json().cancelled).toBe(true);
    expect((await cancel()).json().cancelled).toBe(false);
    expect(await grants.resolve(own.token)).toBeUndefined();
    expect(await grants.resolve(other.token)).toMatchObject({ credentialId: account.id });
    expect(await store.getCredential(account.id)).toEqual(account);
    expect(await store.getCredentialBinding(binding.id)).toEqual(binding);
    const events = await store.listAuditEvents({ taskId: task.id, actions: ["task_token_revoke"] });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ projectId: 7, taskId: task.id, source: "console", result: "ok", detail: "1",
      actor: { gitlabUserId: SIGNED_IN_USER_ID, username: "alice" }, createdAt: expect.any(String) });
    for (const value of [own.token, own.tokenHash, other.token, other.tokenHash, "synthetic-label", "plain-access-token"]) {
      expect(JSON.stringify(events)).not.toContain(value);
    }
  });
});

describe("DELETE /api/credentials/:id revokes the credential's proxy tokens", () => {
  it("revokes exactly once, before the storage directory is removed", async () => {
    // Recorded at revoke time: a container that still holds a token must lose
    // it before the material it points at goes away, never after.
    let dirExistedAtRevoke: boolean | undefined;
    const { service, revoke } = tokenServiceStub();
    harness = await credentialsApp({ proxyTaskTokens: service });
    const store = harness.store as InMemoryStore;
    const credential = await store.createCredential({
      agent: "codex",
      method: "apikey",
      label: "alice-codex",
      ownerGitlabUserId: 7,
      ownerUsername: "alice",
    } as never);
    await store.updateCredential(credential.id, { storageDir: credential.id });
    const dir = path.join(harness.config.credentialsRoot!, credential.id);
    await mkdir(dir, { recursive: true });
    revoke.mockImplementation(async () => {
      dirExistedAtRevoke = await stat(dir).then(() => true, () => false);
      return 0;
    });

    const response = await harness.app.inject({
      method: "DELETE",
      url: `/api/credentials/${credential.id}`,
      headers: harness.headers,
    });

    expect(response.statusCode).toBe(204);
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(revoke).toHaveBeenCalledWith({ credentialId: credential.id });
    expect(dirExistedAtRevoke).toBe(true);
    expect(await store.listAuditEvents({ credentialId: credential.id, actions: ["task_token_revoke"] })).toEqual([]);
    await expect(stat(dir)).rejects.toThrow();
  });

  it("still answers 204 when revocation fails", async () => {
    const { service, revoke } = tokenServiceStub();
    revoke.mockRejectedValue(new Error("synthetic-token-must-not-appear"));
    harness = await credentialsApp({ proxyTaskTokens: service });
    const credential = await harness.store.createCredential({
      agent: "codex",
      method: "apikey",
      label: "alice-codex",
      ownerGitlabUserId: 7,
      ownerUsername: "alice",
    } as never);

    const response = await harness.app.inject({
      method: "DELETE",
      url: `/api/credentials/${credential.id}`,
      headers: harness.headers,
    });

    // The delete is already durable by this point; failing it would leave the
    // caller with a deleted credential and no way to retry the cleanup.
    expect(response.statusCode).toBe(204);
    expect(revoke).toHaveBeenCalledWith({ credentialId: credential.id });
    expect(await harness.store.getCredential(credential.id)).toBeUndefined();
    const events = await harness.store.listAuditEvents({ credentialId: credential.id });
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: "task_token_revoke", result: "failed", actor: expect.objectContaining({ gitlabUserId: 7 }) }),
      expect.objectContaining({ action: "credential_delete", actor: expect.objectContaining({ gitlabUserId: 7 }) }),
    ]));
    expect(JSON.stringify(events)).not.toContain("synthetic-token-must-not-appear");
  });
});

describe("the proxy's credential_denied audit row", () => {
  it("is written through the real app wiring with the shape P4-1 parses", async () => {
    // A lookup that resolves, so the request authenticates and the failure is
    // purely "the credential behind this token is unusable".
    const service = {
      issue: vi.fn(),
      revoke: vi.fn(async () => 0),
      resolve: vi.fn(async (candidate: string) =>
        candidate === "task-token" ? { credentialId: "cred-1", taskId: "task-1" } : undefined
      ),
    } as unknown as ProxyTaskTokenService;
    harness = await credentialsApp({ proxyTaskTokens: service });
    const store = harness.store as InMemoryStore;
    const credential = await store.createCredential({
      method: "copilot",
      label: "alice-copilot",
      ownerGitlabUserId: 7,
      ownerUsername: "alice",
    } as never);
    await store.updateCredential(credential.id, { disabledReason: "manual" });
    vi.mocked(service.resolve).mockImplementation(async (candidate: string) =>
      candidate === "task-token" ? { credentialId: credential.id, taskId: "task-1" } : undefined
    );

    const response = await harness.app.inject({
      method: "POST",
      url: "/proxy/copilot/v1/messages",
      headers: { authorization: "Bearer task-token", "content-type": "application/json" },
      payload: {},
    });

    expect(response.statusCode).toBe(503);
    const events = await store.listAuditEvents({ projectId: 0 });
    const denied = events.filter((event) => event.action === "credential_denied");
    expect(denied).toHaveLength(1);
    expect(denied[0]!.source).toBe("system");
    expect(denied[0]!.taskId).toBe("task-1");
    expect(denied[0]!.credentialId).toBe(credential.id);
    // The key set is the contract P4-1 reads; `message` in particular must stay
    // out of it, since an error text can name credential internals.
    const parsed = JSON.parse(denied[0]!.result!) as Record<string, unknown>;
    expect(Object.keys(parsed).sort()).toEqual(["reason", "retryable", "via"]);
    expect(parsed.reason).toBe("credential_unusable");
    expect(parsed.via).toBe("proxy");
    expect(parsed.retryable).toBe(false);
    // Neither the plaintext token nor a hash of it may reach a REPORTER-readable table.
    const serialized = JSON.stringify(denied[0]);
    expect(serialized).not.toContain("task-token");
    expect(serialized).not.toContain(createHash("sha256").update("task-token").digest("hex"));
  });
});

describe("unbinding a credential revokes its proxy tokens", () => {
  it("revokes through the real DELETE credential-bindings route", async () => {
    const { service, revoke } = tokenServiceStub();
    revoke.mockResolvedValue(2);
    const { app, store, headers } = await bindingApp({
      projectAccess: () => 40,
      overrides: { agentAuthManagerUsers: ["alice"] },
      proxyTaskTokens: service,
    });
    const credential = await store.createCredential({
      agent: "codex",
      method: "apikey",
      label: "alice-codex",
      ownerGitlabUserId: SIGNED_IN_USER_ID,
      ownerUsername: "alice",
    } as never);
    const created = await app.inject({
      method: "POST",
      url: "/api/projects/7/credential-bindings",
      headers,
      payload: { credentialId: credential.id },
    });
    expect(created.statusCode).toBe(201);

    const removed = await app.inject({
      method: "DELETE",
      url: `/api/projects/7/credential-bindings/${created.json().id}`,
      headers,
    });

    expect(removed.statusCode).toBe(204);
    // The route fires the hook without awaiting it, so the unbind response can
    // land before revocation runs.
    await vi.waitFor(() => {
      expect(revoke).toHaveBeenCalledWith({ credentialId: credential.id });
    });
    expect(revoke).toHaveBeenCalledTimes(1);
    const response = await app.inject({ method: "GET", headers,
      url: "/api/credentials/" + credential.id + "/audit?action=task_token_revoke" });
    expect(response.json().events).toMatchObject([{ actor: { gitlabUserId: SIGNED_IN_USER_ID },
      action: "task_token_revoke", credentialId: credential.id, projectId: 7, result: "ok" }]);
    expect(await store.getCredential(credential.id)).toBeDefined();
    await app.close();
  });
});
