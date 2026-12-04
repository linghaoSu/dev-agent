// consolidation-plan-2026-11「1.6 的 MR 拆分」C1: the credential delivery interface and its Copilot implementation.
// Pins that the implementation is the existing pieces behind one name, field for field: the same token service calls and
// results (proxy-task-token.ts), the same env / file decisions and token file (proxy-token-file.ts), and the same
// credential_denied audit row app.ts writes today. No caller uses it yet (C2–C4).
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import {
  createCopilotCredentialDelivery,
  createCredentialDeliveryAudit,
  createCredentialDeliveryRegistry,
} from "../apps/server/src/credential-delivery.ts";
import { createProxyTaskTokenService, PROXY_TASK_TOKEN_PREFIX, type ProxyTaskTokenService } from "../apps/server/src/proxy-task-token.ts";
import { deliveryCapability, proxyTokenDeliveryFor, PROXY_TOKEN_DIR } from "../apps/server/src/proxy-token-file.ts";
import { hashToken } from "../apps/server/src/session.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";

const config = { credentialsRoot: "/unused", credentialsRootHost: "/unused-host" };

describe("the Copilot credential delivery (1.6 C1)", () => {
  it("passes every token call through to the token service unchanged, results included", async () => {
    const issued = { token: "t", tokenHash: "h", expiresAt: "2026-11-27T00:00:00.000Z" };
    const resolved = { credentialId: "cred-1", taskId: "task-1" };
    const tokens: ProxyTaskTokenService = {
      issue: vi.fn(async () => issued),
      revoke: vi.fn(async () => 3),
      resolve: vi.fn(async () => resolved),
    };
    const delivery = createCopilotCredentialDelivery({ tokens, config });
    expect(delivery.method).toBe("copilot");

    const input = {
      taskId: "task-1",
      credentialId: "cred-1",
      containerId: "ci-agent-mr-7-482",
      session: { id: "s1", gitlabUserId: 42, accessTokenExpiresAt: "2026-11-27T00:00:00.000Z" },
      rotate: false,
    };
    expect(await delivery.issue(input)).toBe(issued);
    expect(tokens.issue).toHaveBeenCalledWith(input);
    for (const filter of [{ taskId: "task-1" }, { taskId: "task-1", sessionId: "s1" }, { credentialId: "cred-1" }, { tokenHash: "h" }]) {
      expect(await delivery.revoke(filter)).toBe(3);
      expect(tokens.revoke).toHaveBeenLastCalledWith(filter);
    }
    expect(await delivery.resolve("candidate")).toBe(resolved);
    expect(tokens.resolve).toHaveBeenCalledWith("candidate");
  });

  it("issues, resolves and revokes the same rows as the real token service", async () => {
    const store = new InMemoryStore();
    const now = new Date("2026-11-26T08:00:00.000Z");
    const tokens = createProxyTaskTokenService(store, { now: () => now });
    const delivery = createCopilotCredentialDelivery({ tokens, config });

    const first = await delivery.issue({ taskId: "task-1", credentialId: "cred-1", now });
    expect(first.token.startsWith(PROXY_TASK_TOKEN_PREFIX)).toBe(true);
    expect(first.tokenHash).toBe(hashToken(first.token));
    expect(first.expiresAt).toBe("2026-11-27T08:00:00.000Z");
    // Read back by either side: the same row.
    expect(await delivery.resolve(first.token)).toEqual({ credentialId: "cred-1", taskId: "task-1" });
    expect(await tokens.resolve(first.token)).toEqual({ credentialId: "cred-1", taskId: "task-1" });

    // Issuing again rotates the task's older token, as the service does.
    const second = await delivery.issue({ taskId: "task-1", credentialId: "cred-1", now });
    expect(await tokens.resolve(first.token)).toBeUndefined();
    expect(await delivery.resolve(second.token)).toEqual({ credentialId: "cred-1", taskId: "task-1" });
    expect(await delivery.revoke({ taskId: "task-1" })).toBe(1);
    expect(await tokens.resolve(second.token)).toBeUndefined();
    expect(await delivery.resolve("")).toBeUndefined();
  });

  it("decides env or file exactly as proxy-token-file.ts does, for every combination", () => {
    const delivery = createCopilotCredentialDelivery({ tokens: {} as ProxyTaskTokenService, config });
    for (const retained of [false, true]) {
      for (const imageSupportsTokenFile of [false, true]) {
        for (const hostRootConfigured of [false, true]) {
          const capability = { retained, imageSupportsTokenFile, hostRootConfigured };
          expect(delivery.capability(capability)).toBe(deliveryCapability(capability));
          for (const tokenAvailable of [false, true]) {
            const upper = deliveryCapability(capability);
            expect(delivery.deliveryFor({ capability: upper, tokenAvailable }))
              .toBe(proxyTokenDeliveryFor({ capability: upper, provider: "copilot", tokenAvailable }));
          }
        }
      }
    }
  });

  it("writes the same token file the worker writes today, and cleans it up", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "credential-delivery-"));
    try {
      const delivery = createCopilotCredentialDelivery({
        tokens: {} as ProxyTaskTokenService,
        config: { credentialsRoot: root, credentialsRootHost: "/host/credentials" },
      });
      const handle = await delivery.writeTokenFile("task_1", "ci-agent-task-abc");
      expect(handle.hostPath).toBe(`/host/credentials/${PROXY_TOKEN_DIR}/task_1/proxy-token`);
      const local = path.join(root, PROXY_TOKEN_DIR, "task_1", "proxy-token");
      // No trailing newline: the entrypoint reads it with $(cat).
      expect(await readFile(local, "utf8")).toBe("ci-agent-task-abc");
      expect((await stat(local)).mode & 0o777).toBe(0o600);
      await handle.cleanup();
      await expect(stat(path.join(root, PROXY_TOKEN_DIR, "task_1"))).rejects.toThrow();
      // The same refusals: an unsafe task id, and no host root to bind from.
      await expect(delivery.writeTokenFile("../x", "t")).rejects.toThrow("invalid task id");
      const unbound = createCopilotCredentialDelivery({ tokens: {} as ProxyTaskTokenService, config: { credentialsRoot: root } });
      await expect(unbound.writeTokenFile("task_2", "t")).rejects.toThrow("CREDENTIALS_ROOT_HOST is not configured");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("the credential delivery audit (1.6 C1)", () => {
  it("writes the very credential_denied row app.ts / provider-assembly.ts wrote themselves before C4, field for field", async () => {
    const createAuditEvent = vi.fn(async () => ({}) as never);
    await createCredentialDeliveryAudit({ createAuditEvent }).denied({ taskId: "task-1", credentialId: "cred-1" });
    // The row app.ts (later http/provider-assembly.ts) wrote itself before C4; since C4 it is written through here.
    expect(createAuditEvent).toHaveBeenCalledTimes(1);
    expect(createAuditEvent).toHaveBeenCalledWith({
      action: "credential_denied",
      source: "system",
      result: JSON.stringify({ reason: "credential_unusable", retryable: false, via: "proxy" }),
      taskId: "task-1",
      credentialId: "cred-1",
      projectId: 0,
    });
    const [row] = createAuditEvent.mock.calls[0] as unknown as [Record<string, unknown>];
    // Neither the token nor its hash is ever part of the row.
    expect(Object.keys(row).sort()).toEqual(["action", "credentialId", "projectId", "result", "source", "taskId"]);
    expect(Object.keys(JSON.parse(row.result as string)).sort()).toEqual(["reason", "retryable", "via"]);
  });
});

describe("the credential delivery registry (1.6 C1)", () => {
  it("finds a delivery by method, knows nothing of the others, and refuses two of one method", () => {
    const copilot = createCopilotCredentialDelivery({ tokens: {} as ProxyTaskTokenService, config });
    const registry = createCredentialDeliveryRegistry([copilot]);
    expect(registry.forMethod("copilot")).toBe(copilot);
    expect(registry.forMethod("api_key")).toBeUndefined();
    expect(() => createCredentialDeliveryRegistry([copilot, copilot])).toThrow("Duplicate credential delivery for copilot");
  });
});
