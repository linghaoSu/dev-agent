import { describe, expect, it, vi } from "vitest";

import { createProxyTaskTokenRedactor, createProxyTaskTokenService, PROXY_TASK_TOKEN_PREFIX, PROXY_TASK_TOKEN_TTL_MS } from "../apps/server/src/proxy-task-token.ts";
import { hashToken } from "../apps/server/src/session.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";

function createService(options: { now?: () => Date } = {}) {
  const store = new InMemoryStore();
  const service = createProxyTaskTokenService(store, {
    ...(options.now ? { now: options.now } : {}),
  });
  return { store, service };
}

describe("proxy task token service", () => {
  it("stores only the hash and never the plaintext", async () => {
    const { store, service } = createService();
    const issued = await service.issue({ taskId: "task-1", credentialId: "cred-1", containerId: "container-1" });

    expect(issued.token.startsWith(PROXY_TASK_TOKEN_PREFIX)).toBe(true);
    const row = await store.getProxyTaskToken(issued.tokenHash);
    expect(row).toBeDefined();
    expect(row?.tokenHash).toBe(hashToken(issued.token));
    expect(row?.credentialId).toBe("cred-1");
    expect(row?.containerId).toBe("container-1");
    for (const value of Object.values(row ?? {})) {
      expect(String(value)).not.toContain(issued.token);
    }
  });

  it("rotates: issuing again for the same task revokes the previous token", async () => {
    const { store, service } = createService();
    const first = await service.issue({ taskId: "task-1", credentialId: "cred-1" });
    const second = await service.issue({ taskId: "task-1", credentialId: "cred-1" });

    expect((await store.getProxyTaskToken(first.tokenHash))?.revokedAt).toBeDefined();
    expect((await store.getProxyTaskToken(second.tokenHash))?.revokedAt).toBeUndefined();
    expect(await service.resolve(first.token)).toBeUndefined();
    expect(await service.resolve(second.token)).toEqual({ credentialId: "cred-1", taskId: "task-1" });
  });

  it("resolves nothing for unknown, revoked and expired candidates", async () => {
    let now = new Date("2026-09-11T00:00:00.000Z");
    const { service } = createService({ now: () => now });

    expect(await service.resolve("ci-agent-task-nonexistent")).toBeUndefined();

    const revoked = await service.issue({ taskId: "task-revoked", credentialId: "cred-1" });
    await service.revoke({ taskId: "task-revoked" });
    expect(await service.resolve(revoked.token)).toBeUndefined();

    const expiring = await service.issue({ taskId: "task-expiring", credentialId: "cred-1" });
    expect(await service.resolve(expiring.token)).toBeDefined();
    now = new Date(now.getTime() + PROXY_TASK_TOKEN_TTL_MS + 1);
    expect(await service.resolve(expiring.token)).toBeUndefined();
  });

  it("revokes idempotently and returns the number of rows it actually flipped", async () => {
    const { service } = createService();
    await service.issue({ taskId: "task-1", credentialId: "cred-1" });

    expect(await service.revoke({ taskId: "task-1" })).toBe(1);
    expect(await service.revoke({ taskId: "task-1" })).toBe(0);
  });

  it("revokes every task's token for one credential without touching other credentials", async () => {
    const { service } = createService();
    const a = await service.issue({ taskId: "task-a", credentialId: "cred-1" });
    const b = await service.issue({ taskId: "task-b", credentialId: "cred-1" });
    const other = await service.issue({ taskId: "task-c", credentialId: "cred-2" });

    expect(await service.revoke({ credentialId: "cred-1" })).toBe(2);
    expect(await service.resolve(a.token)).toBeUndefined();
    expect(await service.resolve(b.token)).toBeUndefined();
    expect(await service.resolve(other.token)).toEqual({ credentialId: "cred-2", taskId: "task-c" });
  });

  it("does not hit on a case-variant of the hash: the hash format is fixed lowercase hex", async () => {
    const { service } = createService();
    const issued = await service.issue({ taskId: "task-1", credentialId: "cred-1" });

    expect(await service.resolve(issued.token.toUpperCase())).toBeUndefined();
    expect(await service.resolve(issued.tokenHash)).toBeUndefined();
  });

  it("isolates Session token rotation and revoke from the business Task token", async () => {
    const { store, service } = createService();
    const session = await store.createSession("task-shared", "codex", undefined, new Date(Date.now() + 120_000).toISOString());
    await store.bindSessionUser("task-shared", 7, "alice");
    const scope = { id: session.id, gitlabUserId: 7, accessTokenExpiresAt: new Date(Date.now() + 60_000).toISOString() };
    const business = await service.issue({ taskId: "task-shared", credentialId: "cred-business" });
    const first = await service.issue({ taskId: "task-shared", credentialId: "cred-user", session: scope });
    const second = await service.issue({ taskId: "task-shared", credentialId: "cred-user", session: scope });
    expect(await service.resolve(first.token)).toBeUndefined();
    expect(await service.resolve(second.token)).toEqual({ taskId: "task-shared", credentialId: "cred-user", sessionId: session.id });
    expect(await service.resolve(business.token)).toEqual({ taskId: "task-shared", credentialId: "cred-business" });
    expect(second.expiresAt).toBe(scope.accessTokenExpiresAt);
    expect((await store.getProxyTaskToken(second.tokenHash))?.sessionId).toBe(session.id);
    expect((await store.getProxyTaskToken(second.tokenHash))?.gitlabUserId).toBe(7);
    await service.revoke({ taskId: "task-shared" });
    expect(await service.resolve(second.token)).toBeDefined();
    await service.revoke({ tokenHash: second.tokenHash });
    expect(await service.resolve(second.token)).toBeUndefined();
  });

  it("keeps a concurrent Session startup token when rotation is disabled and revokes only the exact loser", async () => {
    const { store, service } = createService();
    const session = await store.createSession("race-task", "codex", undefined, new Date(Date.now() + 120_000).toISOString());
    await store.bindSessionUser("race-task", 7, "alice");
    const scope = { id: session.id, gitlabUserId: 7, accessTokenExpiresAt: new Date(Date.now() + 60_000).toISOString() };
    const winner = await service.issue({ taskId: "race-task", credentialId: "cred-user", session: scope, rotate: false });
    const loser = await service.issue({ taskId: "race-task", credentialId: "cred-user", session: scope, rotate: false });
    expect(await service.resolve(winner.token)).toEqual({ taskId: "race-task", credentialId: "cred-user", sessionId: session.id });
    expect(await service.revoke({ tokenHash: loser.tokenHash })).toBe(1);
    expect(await service.resolve(loser.token)).toBeUndefined();
    expect(await service.resolve(winner.token)).toEqual({ taskId: "race-task", credentialId: "cred-user", sessionId: session.id });
  });

  it("refuses another user or expired authentication, and rejects closed/rebound Session tokens", async () => {
    const { store, service } = createService();
    const session = await store.createSession("session-task", "codex", undefined, new Date(Date.now() + 120_000).toISOString());
    await store.bindSessionUser("session-task", 7, "alice");
    const scope = { id: session.id, gitlabUserId: 7, accessTokenExpiresAt: new Date(Date.now() + 60_000).toISOString() };
    await expect(service.issue({ taskId: "session-task", credentialId: "cred", session: { ...scope, gitlabUserId: 8 } })).rejects.toThrow("open authenticated Session");
    await expect(service.issue({ taskId: "session-task", credentialId: "cred", session: { ...scope, accessTokenExpiresAt: new Date(0).toISOString() } })).rejects.toThrow("open authenticated Session");
    const issued = await service.issue({ taskId: "session-task", credentialId: "cred", session: scope });
    await store.closeSession("session-task");
    expect(await service.resolve(issued.token)).toBeUndefined();
    vi.spyOn(store, "getSession").mockResolvedValue({ ...session, gitlabUserId: 8 });
    expect(await service.resolve(issued.token)).toBeUndefined();
  });

  it("keeps an authorized AX model token past the original OAuth deadline and denies revoked or stale authorization", async () => {
    let now = new Date();
    const store = new InMemoryStore();
    const session = await store.createSession("scoped-session-task", "codex", undefined, new Date(now.getTime() + 120_000).toISOString());
    await store.bindSessionUser("scoped-session-task", 7, "alice");
    const authorizeAxSession = vi.fn(async () => true);
    const scoped = createProxyTaskTokenService(store, { now: () => now, authorizeAxSession });
    const legacy = createProxyTaskTokenService(store, { now: () => now });
    const scope = { id: session.id, gitlabUserId: 7, accessTokenExpiresAt: new Date(now.getTime() + 30_000).toISOString() };
    const token = await scoped.issue({ taskId: "scoped-session-task", credentialId: "model",
      session: { ...scope, renewableOAuth: true } });
    const oldToken = await scoped.issue({ taskId: "scoped-session-task", credentialId: "model", session: scope, rotate: false });
    expect(token.expiresAt).toBe(session.expiresAt);
    expect(token.renewableOAuth).toBe(true);
    expect(await store.getProxyTaskToken(hashToken(token.token))).toBeUndefined();
    expect(await legacy.resolve(token.token)).toBeUndefined();
    expect(createProxyTaskTokenRedactor().redact(token.token)).toBe("[REDACTED]");
    now = new Date(now.getTime() + 31_000);
    expect(await scoped.resolve(oldToken.token)).toBeUndefined();
    expect(await scoped.resolve(token.token)).toEqual({ taskId: "scoped-session-task", sessionId: session.id, credentialId: "model" });
    expect(authorizeAxSession).toHaveBeenCalledWith({ taskId: "scoped-session-task", sessionId: session.id, gitlabUserId: 7 });
    authorizeAxSession.mockResolvedValueOnce(false);
    expect(await scoped.resolve(token.token)).toBeUndefined();
    authorizeAxSession.mockImplementationOnce(async () => {
      await scoped.revoke({ tokenHash: token.tokenHash });
      return true;
    });
    expect(await scoped.resolve(token.token)).toBeUndefined();
  });

  it("credential revocation includes both business and Session tokens", async () => {
    const { store, service } = createService();
    const session = await store.createSession("same-task", "codex", undefined, new Date(Date.now() + 120_000).toISOString());
    await store.bindSessionUser("same-task", 7, "alice");
    const scope = { id: session.id, gitlabUserId: 7, accessTokenExpiresAt: new Date(Date.now() + 60_000).toISOString() };
    const business = await service.issue({ taskId: "same-task", credentialId: "shared-cred" });
    const user = await service.issue({ taskId: "same-task", credentialId: "shared-cred", session: scope });
    expect(await service.revoke({ credentialId: "shared-cred" })).toBe(2);
    expect(await service.resolve(business.token)).toBeUndefined();
    expect(await service.resolve(user.token)).toBeUndefined();
  });

});
