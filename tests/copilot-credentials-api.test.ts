import { stat } from "node:fs/promises";
import path from "node:path";
import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CopilotAuthManager } from "../apps/server/src/provider-auth.ts";
import { createCopilotRouteProbe, createCredentialScopeGateRunner } from "../apps/server/src/credential-gate.ts";
import { createCredentialResolverCache } from "../apps/server/src/credential-resolver.ts";
import { payloadWithRunnerRoute, payloadWithSubstrateReview } from "../apps/server/src/runner-route.ts";
import { registerCopilotCredentialRoutes } from "../apps/server/src/http/copilot-credentials.ts";
import { decrypt } from "../apps/server/src/token-cipher.ts";
import { InMemoryStore, type CredentialUpdateGuard } from "../apps/server/src/store.ts";
import { credentialsApp, expectNoSecrets } from "./helpers/credentials-api.ts";
import { enforceGitLabStub } from "./helpers/enforce-fixture.ts";

type Harness = Awaited<ReturnType<typeof credentialsApp>>;

let harness: Harness | undefined;

afterEach(async () => {
  await harness?.cleanup();
  harness = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const ALICE = { id: 7, username: "alice" };
const BOB = { id: 9, username: "bob" };

const START_URL = "/api/credentials/copilot/device-flow";

/** GitHub responses for the device flow, injected ahead of the GitLab stub. */
function githubHandler(options: { accessToken?: string; deviceCode?: () => Response } = {}) {
  const calls: string[] = [];
  const handler = (url: string) => {
    if (!url.includes("github")) return undefined;
    calls.push(url);
    if (url.endsWith("/login/device/code")) {
      return options.deviceCode?.() ?? Response.json({
        device_code: "dev-1",
        user_code: "ABCD-1234",
        verification_uri: "https://github.com/login/device",
        interval: 5,
        expires_in: 900,
      });
    }
    if (url.endsWith("/login/oauth/access_token")) {
      return Response.json({ access_token: options.accessToken ?? "gh-alice" });
    }
    if (url.endsWith("/copilot_internal/v2/token")) {
      return Response.json({ token: "copilot-bearer", expires_at: Math.floor(Date.now() / 1000) + 1800 });
    }
    if (url.endsWith("/user")) return Response.json({ login: "octocat" });
    return Response.json({}, { status: 404 });
  };
  return { handler, calls };
}

async function connect(app: Harness, headers: Record<string, string>) {
  const start = await app.app.inject({ method: "POST", url: START_URL, headers, payload: {} });
  const body = start.json();
  const poll = await app.app.inject({
    method: "POST",
    url: `/api/credentials/${body.credentialId}/copilot/device-flow/poll`,
    headers,
    payload: { deviceCode: body.deviceCode },
  });
  return { start, body, poll };
}

describe("POST /api/credentials/copilot/device-flow", () => {
  it("cancels and retries only the selected row, preserving its identity, history and binding for both task routes", async () => {
    let attempts = 0;
    const github = githubHandler({ deviceCode: () => Response.json({
      device_code: `dev-${++attempts}`, user_code: "ABCD-1234",
      verification_uri: "https://github.com/login/device", interval: 5, expires_in: 900,
    }) });
    harness = await credentialsApp({ fetchHandler: github.handler });
    const { app, headers, store, config } = harness;
    const start = (payload: Record<string, string>) => app.inject({ method: "POST", url: START_URL, headers, payload });
    const step = (id: string, deviceCode: string, action = "poll") => app.inject({
      method: "POST", url: `/api/credentials/${id}/copilot/device-flow/${action}`, headers, payload: { deviceCode },
    });
    const first = (await start({ label: "first" })).json();
    const second = (await start({ label: "second" })).json();
    const credentialId: string = second.credentialId;
    const binding = await store.createCredentialBinding({
      credentialId, targetKind: "project", targetRef: "123", runnerAgent: "codex", boundByUserId: ALICE.id,
    });
    expect((await start({ credentialId, label: "ambiguous" })).statusCode).toBe(400);
    expect((await step(credentialId, first.deviceCode)).statusCode).toBe(409);
    expect((await step(credentialId, second.deviceCode, "cancel")).statusCode).toBe(204);
    expect((await step(credentialId, second.deviceCode)).statusCode).toBe(409);
    const expired = (await start({ credentialId })).json();
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 16 * 60_000);
    expect((await app.inject({ method: "GET", url: "/api/credentials", headers })).json().credentials)
      .toContainEqual(expect.objectContaining({ id: credentialId, copilotPendingExpired: true }));
    clock.mockRestore();
    const current = (await start({ credentialId })).json();
    expect(current).toMatchObject({ credentialId, deviceCode: "dev-4" });
    expect((await step(credentialId, expired.deviceCode)).statusCode).toBe(409);
    expect((await step(credentialId, expired.deviceCode, "cancel")).statusCode).toBe(409);
    expect((await step(credentialId, current.deviceCode)).json().credential).toMatchObject({
      id: credentialId, label: "second", verifiedOk: true,
    });
    expect((await start({ credentialId })).statusCode).toBe(409);
    expect((await step(credentialId, current.deviceCode)).statusCode).toBe(409);
    expect(attempts).toBe(4);
    expect((await store.getCredential(first.credentialId))?.encryptedMaterial).toBeUndefined();
    expect(await store.listCredentialsByOwner(ALICE.id)).toHaveLength(2);
    expect(await store.listCredentialBindingsByCredential(credentialId)).toContainEqual(binding);
    expect((await store.listAuditEvents({})).filter(event => event.credentialId === credentialId).map(event => event.action))
      .toEqual(expect.arrayContaining(["credential_create", "credential_verify"]));

    // Both routes resolve the same binding. Native Substrate still enforces its own gateway type after this gate.
    const gate = createCredentialScopeGateRunner({
      store, config, gitlab: enforceGitLabStub(), cache: createCredentialResolverCache(), actorless: () => false,
      copilotRoute: createCopilotRouteProbe(new CopilotAuthManager({ dir: undefined, store, encryptionKey: Buffer.alloc(32, 7) })),
    });
    for (const route of ["docker", "substrate"]) {
      const task = await store.createTask({
        trigger: "MR_ASSIGNED_REVIEW", project: { id: 123, pathWithNamespace: "group/project" }, agent: "codex",
        payload: route === "docker" ? payloadWithRunnerRoute({}, "docker") : payloadWithSubstrateReview({}),
        headSha: "a".repeat(40), dedupeSuffix: route,
      });
      expect(await gate({ task, retryCount: 0 })).toMatchObject({
        kind: "allowed", resolution: { credentialId, method: "copilot" },
      });
    }
  });

  it("does not re-enable a credential revoked while GitHub was answering", async () => {
    const github = githubHandler();
    const store = new InMemoryStore();
    harness = await credentialsApp({ store, fetchHandler: github.handler });
    const { app, headers } = harness;
    const { credentialId, deviceCode } = (await app.inject({ method: "POST", url: START_URL, headers, payload: {} })).json();
    const update = store.updateCredential.bind(store);
    vi.spyOn(store, "updateCredential").mockImplementationOnce(async (id, patch, expected?: CredentialUpdateGuard) => {
      await update(id, { disabledReason: "manual" });
      return update(id, patch, expected);
    });
    const late = await app.inject({
      method: "POST", url: `/api/credentials/${credentialId}/copilot/device-flow/poll`, headers, payload: { deviceCode },
    });
    expect(late.statusCode).toBe(409);
    expect((await app.inject({ method: "POST", url: START_URL, headers, payload: { credentialId } })).statusCode).toBe(409);
    const saved = await store.getCredential(credentialId);
    expect(saved?.disabledReason).toBe("manual");
    expect(saved?.encryptedMaterial).toBeUndefined();
  });

  it("keeps a read-only user from starting a fresh flow for an existing row", async () => {
    const github = githubHandler();
    harness = await credentialsApp({ scope: "read_user read_api", fetchHandler: github.handler });
    const row = await harness.store.createCredential({
      method: "copilot", label: "mine", ownerGitlabUserId: ALICE.id, ownerUsername: ALICE.username,
      disabledReason: "copilot_pending",
    });
    const response = await harness.app.inject({
      method: "POST", url: START_URL, headers: harness.headers, payload: { credentialId: row.id },
    });
    expect(response.statusCode).toBe(403);
    expect(github.calls).toEqual([]);
  });

  it("creates a pending row, then stores the encrypted token on it", async () => {
    const github = githubHandler({ accessToken: "gh-alice" });
    harness = await credentialsApp({ fetchHandler: github.handler });

    const started = await harness.app.inject({ method: "POST", url: START_URL, headers: harness.headers, payload: {} });
    expect(started.statusCode).toBe(201);
    expect(started.json()).toMatchObject({
      userCode: "ABCD-1234",
      verificationUri: "https://github.com/login/device",
      intervalSeconds: 5,
    });
    expectNoSecrets(started.payload);

    const pending = (await harness.app.inject({ method: "GET", url: "/api/credentials", headers: harness.headers }))
      .json().credentials[0];
    expect(pending).toMatchObject({ method: "copilot", label: "copilot-alice", copilotPending: true });
    expect(pending.disabledReason).toBe("copilot_pending");
    expect(pending.disabledReasonText).toBe("待完成 GitHub 授权");

    const polled = await harness.app.inject({
      method: "POST",
      url: `/api/credentials/${started.json().credentialId}/copilot/device-flow/poll`,
      headers: harness.headers,
      payload: { deviceCode: started.json().deviceCode },
    });
    expect(polled.statusCode).toBe(200);
    expect(polled.json().credential).toMatchObject({ verifiedOk: true, method: "copilot" });
    expect(polled.json().credential.copilotPending).toBeUndefined();
    expect(polled.json().credential.readOnlyMigrated).toBeUndefined();
    expectNoSecrets(polled.payload);

    const row = (await harness.store.listCredentialsByOwner(ALICE.id))[0]!;
    expect(decrypt(Buffer.from(row.encryptedMaterial!).toString("utf8"), Buffer.alloc(32, 7))).toBe("gh-alice");
    // Never the deployment-wide file.
    await expect(stat(path.join(harness.config.providerAuthDir!, "github-copilot.json")))
      .rejects.toMatchObject({ code: "ENOENT" });
  });

  it("completes on a deployment with no PROVIDER_AUTH_DIR at all", async () => {
    const github = githubHandler();
    harness = await credentialsApp({ fetchHandler: github.handler, providerAuthDir: undefined });

    const { start, poll } = await connect(harness, harness.headers);
    expect(start.statusCode).toBe(201);
    expect(poll.statusCode).toBe(200);
    expect(poll.json().credential.verifiedOk).toBe(true);
  });

  it("relays a pending authorization without touching the row", async () => {
    harness = await credentialsApp({
      fetchHandler: (url) => {
        if (!url.includes("github")) return undefined;
        if (url.endsWith("/login/device/code")) {
          return Response.json({
            device_code: "dev-1",
            user_code: "ABCD-1234",
            verification_uri: "https://github.com/login/device",
            interval: 5,
            expires_in: 900,
          });
        }
        return Response.json({ error: "authorization_pending" });
      },
    });

    const { body, poll } = await connect(harness, harness.headers);
    expect(poll.json()).toEqual({ pending: true, slowDown: false });
    expect((await harness.store.getCredential(body.credentialId))?.encryptedMaterial).toBeUndefined();
  });

  it("leaves no pending row behind when GitHub fails to start the flow", async () => {
    harness = await credentialsApp({
      fetchHandler: githubHandler({ deviceCode: () => Response.json({}, { status: 502 }) }).handler,
    });

    const started = await harness.app.inject({ method: "POST", url: START_URL, headers: harness.headers, payload: {} });
    expect(started.statusCode).toBe(502);
    expect(await harness.store.listCredentialsByOwner(ALICE.id)).toEqual([]);
  });

  it.each([
    ["with an illegal character", "bad label!"],
    ["longer than 32 characters", "a".repeat(33)],
  ])("rejects a label %s without creating a row or calling GitHub", async (_name, label) => {
    const github = githubHandler();
    harness = await credentialsApp({ fetchHandler: github.handler });

    const response = await harness.app.inject({ method: "POST", url: START_URL, headers: harness.headers, payload: { label } });
    expect(response.statusCode).toBe(400);
    expect(response.json().code).toBe("invalid_label");
    expect(await harness.store.listCredentialsByOwner(ALICE.id)).toEqual([]);
    expect(github.calls).toEqual([]);
  });

  it("rejects the label reserved for the startup migration's deployment-level row", async () => {
    const github = githubHandler();
    harness = await credentialsApp({ fetchHandler: github.handler });

    const response = await harness.app.inject({
      method: "POST", url: START_URL, headers: harness.headers, payload: { label: "migrated-copilot" },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().code).toBe("invalid_label");
    expect(response.json().error).toContain("系统迁移保留");
    expect(await harness.store.listCredentialsByOwner(ALICE.id)).toEqual([]);
    expect(github.calls).toEqual([]);
  });

  it("rejects a label already taken by one of the caller's credentials", async () => {
    const github = githubHandler();
    harness = await credentialsApp({ fetchHandler: github.handler });
    await harness.store.createCredential({
      agent: "codex",
      method: "apikey",
      label: "taken",
      ownerGitlabUserId: ALICE.id,
      ownerUsername: ALICE.username,
    } as never);

    const response = await harness.app.inject({
      method: "POST", url: START_URL, headers: harness.headers, payload: { label: "taken" },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().code).toBe("invalid_label");
    expect(github.calls).toEqual([]);
  });

  /**
   * The console's Copilot flow has no name field, so an auto-generated label
   * that collided would make every attempt after the first a dead end the user
   * cannot resolve from the UI.
   */
  it("reuses the abandoned pending row when the same owner starts again", async () => {
    const github = githubHandler();
    harness = await credentialsApp({ fetchHandler: github.handler });

    const first = await harness.app.inject({ method: "POST", url: START_URL, headers: harness.headers, payload: {} });
    const second = await harness.app.inject({ method: "POST", url: START_URL, headers: harness.headers, payload: {} });

    expect(second.statusCode).toBe(201);
    expect(second.json().credentialId).toBe(first.json().credentialId);
    expect(await harness.store.listCredentialsByOwner(ALICE.id)).toHaveLength(1);
  });

  it("mints a distinct default label for a second connection once the first is complete", async () => {
    const github = githubHandler();
    harness = await credentialsApp({ fetchHandler: github.handler });

    await connect(harness, harness.headers);
    const second = await harness.app.inject({ method: "POST", url: START_URL, headers: harness.headers, payload: {} });

    expect(second.statusCode).toBe(201);
    const rows = await harness.store.listCredentialsByOwner(ALICE.id);
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.label).sort()).toEqual(["copilot-alice", "copilot-alice-2"]);
  });

  it.each([
    { method: "POST" as const, url: START_URL },
    { method: "POST" as const, url: "/api/credentials/whatever/copilot/device-flow/poll" },
  ])("refuses $url with 503 when OAuth is off, before any GitHub call", async ({ method, url }) => {
    const github = githubHandler();
    harness = await credentialsApp({ oauth: false, fetchHandler: github.handler });

    const response = await harness.app.inject({ method, url, headers: harness.headers, payload: {} });
    expect(response.statusCode).toBe(503);
    expect(response.json().code).toBe("oauth_required");
    expect(github.calls).toEqual([]);
  });
});

describe("copilot device-flow poll — owner gate", () => {
  it.each([
    ["a stranger", undefined],
    ["a credential manager who is not the owner", ["bob"]],
  ])("answers 404 for %s, not 403", async (_name, managers) => {
    const github = githubHandler();
    harness = await credentialsApp({
      fetchHandler: github.handler,
      ...(managers ? { managers } : {}),
    });
    const started = await harness.app.inject({ method: "POST", url: START_URL, headers: harness.headers, payload: {} });
    const bobCookie = await harness.signInAs(BOB);

    const outsider = { ...harness.headers, cookie: bobCookie };
    const { credentialId, deviceCode } = started.json();
    expect((await harness.app.inject({ method: "POST", url: START_URL, headers: outsider, payload: { credentialId } })).statusCode).toBe(404);
    expect((await harness.app.inject({
      method: "POST", url: `/api/credentials/${credentialId}/copilot/device-flow/cancel`, headers: outsider, payload: { deviceCode },
    })).statusCode).toBe(404);
    expect(github.calls).toHaveLength(1);

    const response = await harness.app.inject({
      method: "POST",
      url: `/api/credentials/${started.json().credentialId}/copilot/device-flow/poll`,
      headers: { ...harness.headers, cookie: bobCookie },
      payload: { deviceCode: started.json().deviceCode },
    });
    expect(response.statusCode).toBe(404);
    // The row is untouched: a 404 that still completed the flow would be worse
    // than a 403.
    expect((await harness.store.getCredential(started.json().credentialId))?.encryptedMaterial).toBeUndefined();
  });
});

describe("copilot credential lifecycle", () => {
  it("lets the owner delete a pending row", async () => {
    const github = githubHandler();
    harness = await credentialsApp({ fetchHandler: github.handler });
    const started = await harness.app.inject({ method: "POST", url: START_URL, headers: harness.headers, payload: {} });
    const id = started.json().credentialId;

    const deleted = await harness.app.inject({ method: "DELETE", url: `/api/credentials/${id}`, headers: harness.headers });
    expect(deleted.statusCode).toBe(204);
    expect(await harness.store.getCredential(id)).toBeUndefined();

    const late = await harness.app.inject({
      method: "POST",
      url: `/api/credentials/${id}/copilot/device-flow/poll`,
      headers: harness.headers,
      payload: { deviceCode: started.json().deviceCode },
    });
    expect(late.statusCode).toBe(404);
  });

  it("marks a pending row as expired after 15 minutes without writing to it", async () => {
    const github = githubHandler();
    harness = await credentialsApp({ fetchHandler: github.handler });
    const started = await harness.app.inject({ method: "POST", url: START_URL, headers: harness.headers, payload: {} });
    const id = started.json().credentialId;
    const before = await harness.store.getCredential(id);

    vi.spyOn(Date, "now").mockReturnValue(Date.parse(before!.createdAt) + 16 * 60_000);
    const listed = (await harness.app.inject({ method: "GET", url: "/api/credentials", headers: harness.headers }))
      .json().credentials[0];

    expect(listed).toMatchObject({ copilotPending: true, copilotPendingExpired: true });
    expect(await harness.store.getCredential(id)).toEqual(before);
  });

  it("keeps a pending row unusable even after an admin clears its disabledReason", async () => {
    const github = githubHandler();
    harness = await credentialsApp({ fetchHandler: github.handler, managers: ["alice"] });
    const started = await harness.app.inject({ method: "POST", url: START_URL, headers: harness.headers, payload: {} });
    const id = started.json().credentialId;
    await harness.store.updateCredential(id, { disabledReason: null });

    const listed = (await harness.app.inject({ method: "GET", url: "/api/credentials", headers: harness.headers }))
      .json().credentials[0];
    expect(listed.copilotPending).toBe(true);
    expect(listed.disabledReason).toBeUndefined();

    const verified = await harness.app.inject({
      method: "POST", url: `/api/credentials/${id}/verify`, headers: harness.headers,
    });
    expect(verified.statusCode).toBe(409);
    expect(verified.json().code).toBe("credential_not_verifiable");
    // The global exchange must not have been consulted on this row's behalf.
    expect(github.calls.filter((url) => url.endsWith("/copilot_internal/v2/token"))).toEqual([]);
  });

  it("verifies a connected copilot row against its own token", async () => {
    const github = githubHandler({ accessToken: "gh-alice" });
    harness = await credentialsApp({ fetchHandler: github.handler });
    const { body } = await connect(harness, harness.headers);

    const verified = await harness.app.inject({
      method: "POST", url: `/api/credentials/${body.credentialId}/verify`, headers: harness.headers,
    });
    expect(verified.statusCode).toBe(200);
    expect(verified.json().verified).toMatchObject({ ok: true, code: "ok" });
    expectNoSecrets(verified.payload);
  });

  it("still refuses method=copilot on the generic create route", async () => {
    harness = await credentialsApp();
    const response = await harness.app.inject({
      method: "POST",
      url: "/api/credentials",
      headers: harness.headers,
      payload: { method: "copilot", label: "x" },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().code).toBe("unsupported_method");
  });

  it("audits start, poll and delete with enum-only results", async () => {
    const github = githubHandler();
    harness = await credentialsApp({ fetchHandler: github.handler });
    const { body } = await connect(harness, harness.headers);
    await harness.app.inject({ method: "DELETE", url: `/api/credentials/${body.credentialId}`, headers: harness.headers });

    const events = (await harness.store.listAuditEvents({}))
      .filter((event) => event.credentialId === body.credentialId);
    expect(events.map((event) => [event.action, event.result])).toEqual(
      expect.arrayContaining([
        ["credential_create", "copilot:copilot_pending"],
        ["credential_verify", "copilot:ok"],
        ["credential_delete", "copilot:copilot"],
      ]),
    );
    // Enforce also stops the credential's retained containers on delete and
    // records that as a system event (credential_containers_invalidated), which
    // carries no actor by design; the user-initiated events must name alice.
    for (const event of events) {
      expect(JSON.stringify(event)).not.toContain("gh-alice");
      if (event.source !== "system") expect(event.actor?.username).toBe(ALICE.username);
    }
  });
});

/**
 * `createServerApp` cannot boot with OAuth on and no encryption key —
 * `GitLabUserAuth`'s constructor rejects a half-configured OAuth block — so the
 * key gate is exercised against the route module directly. It is the gate that
 * keeps `MissingEncryptionKeyError`'s English text (which names the env var)
 * off a Chinese screen if that invariant ever loosens.
 */
describe("encryption key gate", () => {
  it("answers 503 in Chinese before any GitHub call or row creation", async () => {
    const store = new InMemoryStore();
    const app = Fastify();
    const fetcher = vi.fn(async () => Response.json({}));
    registerCopilotCredentialRoutes(app, {
      store,
      config: { gitlabUrl: "https://gitlab.example" },
      userAuth: { enabled: true },
      copilot: new CopilotAuthManager({ dir: undefined, fetcher: fetcher as unknown as typeof fetch, store }),
    });
    app.addHook("preHandler", async (request) => {
      (request as unknown as { gitlabUser: unknown }).gitlabUser = { ...ALICE, scopes: ["api", "write_repository"] };
    });

    const response = await app.inject({ method: "POST", url: START_URL, payload: {} });

    expect(response.statusCode).toBe(503);
    expect(response.json().code).toBe("encryption_key_missing");
    expect(response.json().error).toContain("本部署未配置凭证加密密钥");
    expect(fetcher).not.toHaveBeenCalled();
    expect(await store.listAllCredentials()).toEqual([]);
    await app.close();
  });
});
