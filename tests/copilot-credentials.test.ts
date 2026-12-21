import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  CopilotAuthManager,
  CopilotCredentialUnusableError,
  ProviderAuthError,
  copilotTokenFingerprint,
} from "../apps/server/src/provider-auth.ts";
import { decrypt, encrypt } from "../apps/server/src/token-cipher.ts";
import { registerProviderProxy } from "../apps/server/src/http/provider-proxy.ts";
import { createProviderAssembly } from "../apps/server/src/http/provider-assembly.ts";
import { loadConfig } from "../apps/server/src/config.ts";
import { createCopilotCredentialDelivery } from "../apps/server/src/credential-delivery.ts";
import { createProxyTaskTokenService } from "../apps/server/src/proxy-task-token.ts";
import { InMemoryStore, type AgentCredentialRecord } from "../apps/server/src/store.ts";

let workDir: string;

const KEY = Buffer.alloc(32, 7);

beforeEach(async () => {
  workDir = await mkdtemp(path.join(tmpdir(), "copilot-cred-"));
});

afterEach(async () => {
  await rm(workDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function providerDir(): string {
  return path.join(workDir, "providers");
}

/**
 * GitHub stub. `token` is the access_token handed out by the device flow, so a
 * test can tell "the exchange used credential A's token" from "…B's" by
 * inspecting the authorization header the exchange sent.
 */
function githubFetcher(options: { token?: string; overrides?: Record<string, () => Response> } = {}) {
  return vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    const custom = Object.entries(options.overrides ?? {}).find(([suffix]) => url.includes(suffix));
    if (custom) return custom[1]();
    if (url.endsWith("/login/device/code")) {
      return Response.json({
        device_code: "dev-1",
        user_code: "ABCD-1234",
        verification_uri: "https://github.com/login/device",
        interval: 5,
        expires_in: 900,
      });
    }
    if (url.endsWith("/login/oauth/access_token")) {
      return Response.json({ access_token: options.token ?? "gh-token", token_type: "bearer" });
    }
    if (url.endsWith("/copilot_internal/v2/token")) {
      const sent = String((init.headers as Record<string, string> | undefined)?.authorization ?? "");
      return Response.json({
        token: `bearer-for-${sent.replace("token ", "")}`,
        expires_at: Math.floor(Date.now() / 1000) + 1800,
      });
    }
    if (url.endsWith("/user")) {
      return Response.json({ login: "octocat" });
    }
    throw new Error(`unexpected request: ${url}`);
  }) as unknown as typeof fetch;
}

/** The `authorization` header of every bearer exchange, in order. */
function exchangeCalls(fetcher: typeof fetch): string[] {
  return (fetcher as unknown as ReturnType<typeof vi.fn>).mock.calls
    .filter((call) => String(call[0]).endsWith("/copilot_internal/v2/token"))
    .map((call) => ((call[1] as RequestInit).headers as Record<string, string>).authorization);
}

async function seedCopilotRow(
  store: InMemoryStore,
  patch: Partial<AgentCredentialRecord> = {},
): Promise<AgentCredentialRecord> {
  return store.createCredential({
    method: "copilot",
    label: patch.label ?? "copilot-alice",
    ownerGitlabUserId: patch.ownerGitlabUserId ?? 7,
    ownerUsername: patch.ownerUsername ?? "alice",
    ...(patch.encryptedMaterial ? { encryptedMaterial: patch.encryptedMaterial } : {}),
    ...(patch.disabledReason ? { disabledReason: patch.disabledReason } : {}),
  } as never);
}

function manager(store: InMemoryStore, options: Partial<{
  fetcher: typeof fetch;
  dir: string | undefined;
  encryptionKey: Buffer | undefined;
}> = {}) {
  return new CopilotAuthManager({
    dir: "dir" in options ? options.dir : providerDir(),
    fetcher: options.fetcher ?? githubFetcher(),
    store,
    ...("encryptionKey" in options
      ? (options.encryptionKey ? { encryptionKey: options.encryptionKey } : {})
      : { encryptionKey: KEY }),
  });
}

describe("CopilotAuthManager — per-credential device flow", () => {
  it("stores each owner's token encrypted on their own row and writes no shared file", async () => {
    const store = new InMemoryStore();
    const alice = await seedCopilotRow(store, { label: "alice-copilot", ownerGitlabUserId: 7, ownerUsername: "alice" });
    const bob = await seedCopilotRow(store, { label: "bob-copilot", ownerGitlabUserId: 9, ownerUsername: "bob" });

    await manager(store, { fetcher: githubFetcher({ token: "gh-alice" }) })
      .pollDeviceFlowForCredential(alice.id, "dev-1");
    await manager(store, { fetcher: githubFetcher({ token: "gh-bob" }) })
      .pollDeviceFlowForCredential(bob.id, "dev-1");

    const storedA = await store.getCredential(alice.id);
    const storedB = await store.getCredential(bob.id);
    expect(storedA?.encryptedMaterial).toBeDefined();
    expect(storedB?.encryptedMaterial).toBeDefined();
    expect(Buffer.from(storedA!.encryptedMaterial!).toString("utf8"))
      .not.toBe(Buffer.from(storedB!.encryptedMaterial!).toString("utf8"));
    // The deployment-level credential file is what this whole task exists to
    // avoid touching.
    await expect(stat(path.join(providerDir(), "github-copilot.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("round-trips the GitHub token through the shared cipher and records its fingerprint", async () => {
    const store = new InMemoryStore();
    const row = await seedCopilotRow(store);

    const result = await manager(store, { fetcher: githubFetcher({ token: "gh-alice" }) })
      .pollDeviceFlowForCredential(row.id, "dev-1");

    const stored = await store.getCredential(row.id);
    expect(decrypt(Buffer.from(stored!.encryptedMaterial!).toString("utf8"), KEY)).toBe("gh-alice");
    expect(result).toMatchObject({ pending: false, login: "octocat", fingerprint: copilotTokenFingerprint("gh-alice") });
    expect(stored).toMatchObject({ verifiedOk: true, verificationCode: "ok" });
    expect(stored?.disabledReason).toBeUndefined();
  });

  it("relays a pending poll without writing anything", async () => {
    const store = new InMemoryStore();
    const row = await seedCopilotRow(store);
    const auth = manager(store, {
      fetcher: githubFetcher({ overrides: { "/login/oauth/access_token": () => Response.json({ error: "slow_down" }) } }),
    });

    await expect(auth.pollDeviceFlowForCredential(row.id, "dev-1")).resolves.toEqual({ pending: true, slowDown: true });
    expect((await store.getCredential(row.id))?.encryptedMaterial).toBeUndefined();
  });

  it("refuses to write back when the credential was deleted mid-flight", async () => {
    const store = new InMemoryStore();
    const row = await seedCopilotRow(store);
    const auth = manager(store, {
      fetcher: githubFetcher({
        overrides: {
          "/login/oauth/access_token": () => {
            // The delete lands while the authorization is in flight.
            auth.forgetCredential(row.id);
            return Response.json({ access_token: "gh-late" });
          },
        },
      }),
    });

    await expect(auth.pollDeviceFlowForCredential(row.id, "dev-1")).rejects.toBeInstanceOf(ProviderAuthError);
    expect((await store.getCredential(row.id))?.encryptedMaterial).toBeUndefined();
  });

  it.each([
    ["access_denied", "你在 GitHub 上取消了本次授权，请重新发起连接"],
    ["expired_token", "授权码已过期，请重新发起连接"],
    ["incorrect_device_code", "授权码无效，请重新发起连接"],
    ["unsupported_grant_type", "GitHub 授权失败，请重新发起连接"],
  ])("renders GitHub's %s in Chinese rather than relaying the OAuth code", async (code, message) => {
    const store = new InMemoryStore();
    const row = await seedCopilotRow(store);
    const auth = manager(store, {
      fetcher: githubFetcher({
        overrides: { "/login/oauth/access_token": () => Response.json({ error: code }) },
      }),
    });

    const error = await auth.pollDeviceFlowForCredential(row.id, "dev-1").catch((caught: unknown) => caught);
    expect((error as Error).message).toBe(message);
    expect((error as Error).message).not.toContain(code);
  });

  it("does not let a forgotten id inherit the old epoch or bearer", async () => {
    const store = new InMemoryStore();
    const row = await seedCopilotRow(store);
    const fetcher = githubFetcher({ token: "gh-alice" });
    const auth = manager(store, { fetcher });

    await auth.pollDeviceFlowForCredential(row.id, "dev-1");
    await auth.getBearerForCredential(row.id);
    auth.forgetCredential(row.id);
    // Same id re-created (the store lets the caller name one).
    await store.deleteCredential(row.id);
    await store.createCredential({
      id: row.id,
      method: "copilot",
      label: "again",
      ownerGitlabUserId: 7,
      ownerUsername: "alice",
    } as never);

    await auth.pollDeviceFlowForCredential(row.id, "dev-1");
    expect((await store.getCredential(row.id))?.encryptedMaterial).toBeDefined();
    await expect(auth.getBearerForCredential(row.id)).resolves.toBe("bearer-for-gh-alice");
  });
});

describe("CopilotAuthManager — getBearerForCredential", () => {
  async function connected(store: InMemoryStore, token: string, label = "c"): Promise<AgentCredentialRecord> {
    return seedCopilotRow(store, {
      label,
      encryptedMaterial: Buffer.from(encrypt(token, KEY), "utf8"),
    });
  }

  it("keeps each credential's bearer separate and does not exchange twice for a cache hit", async () => {
    const store = new InMemoryStore();
    const a = await connected(store, "gh-a", "a");
    const b = await connected(store, "gh-b", "b");
    const fetcher = githubFetcher();
    const auth = manager(store, { fetcher });

    expect(await auth.getBearerForCredential(a.id)).toBe("bearer-for-gh-a");
    expect(await auth.getBearerForCredential(b.id)).toBe("bearer-for-gh-b");
    expect(await auth.getBearerForCredential(a.id)).toBe("bearer-for-gh-a");
    expect(exchangeCalls(fetcher)).toEqual(["token gh-a", "token gh-b"]);
  });

  it.each([
    ["a row with no ciphertext", async (store: InMemoryStore) => seedCopilotRow(store)],
    [
      "a disabled row",
      async (store: InMemoryStore) =>
        seedCopilotRow(store, {
          encryptedMaterial: Buffer.from(encrypt("gh-x", KEY), "utf8"),
          disabledReason: "manual",
        }),
    ],
  ])("fails closed on %s without calling GitHub", async (_name, seed) => {
    const store = new InMemoryStore();
    const row = await seed(store);
    const fetcher = githubFetcher();
    const auth = manager(store, { fetcher });

    await expect(auth.getBearerForCredential(row.id)).rejects.toBeInstanceOf(CopilotCredentialUnusableError);
    expect(exchangeCalls(fetcher)).toEqual([]);
  });

  it("reports a missing encryption key in Chinese, as a credential fault rather than a ProviderAuthError", async () => {
    const store = new InMemoryStore();
    const row = await connected(store, "gh-a");
    const fetcher = githubFetcher();
    const auth = manager(store, { fetcher, encryptionKey: undefined });

    const error = await auth.getBearerForCredential(row.id).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(CopilotCredentialUnusableError);
    expect(error).not.toBeInstanceOf(ProviderAuthError);
    expect((error as Error).message).toBe("本部署未配置凭证加密密钥，无法使用该凭证");
    // The cipher's own message names the env var in English; it must not leak.
    expect((error as Error).message).not.toContain("token encryption key");
    expect(exchangeCalls(fetcher)).toEqual([]);
  });

  it("treats tampered ciphertext as a permanent per-credential fault", async () => {
    const store = new InMemoryStore();
    const [iv, tag, ciphertext] = encrypt("gh-a", KEY).split(".");
    const bytes = Buffer.from(ciphertext!, "base64url");
    bytes[0] = bytes[0]! ^ 1;
    const broken = [iv, tag, bytes.toString("base64url")].join(".");
    const row = await seedCopilotRow(store, { encryptedMaterial: Buffer.from(broken, "utf8") });
    const fetcher = githubFetcher();
    const auth = manager(store, { fetcher });

    await expect(auth.getBearerForCredential(row.id)).rejects.toBeInstanceOf(CopilotCredentialUnusableError);
    expect(exchangeCalls(fetcher)).toEqual([]);
  });

  it("stops serving a cached bearer as soon as the row is disabled", async () => {
    const store = new InMemoryStore();
    const row = await connected(store, "gh-a");
    const fetcher = githubFetcher();
    const auth = manager(store, { fetcher });

    expect(await auth.getBearerForCredential(row.id)).toBe("bearer-for-gh-a");
    await store.updateCredential(row.id, { disabledReason: "owner_blocked" });

    await expect(auth.getBearerForCredential(row.id)).rejects.toBeInstanceOf(CopilotCredentialUnusableError);
    // Still one exchange: the refusal came from the row, not from a retry.
    expect(exchangeCalls(fetcher)).toEqual(["token gh-a"]);
  });

  it("leaves the deployment-level verification facts untouched", async () => {
    const store = new InMemoryStore();
    const row = await connected(store, "gh-a");
    const auth = manager(store);

    const before = await auth.status();
    await auth.getBearerForCredential(row.id);

    expect(auth.lastBearerAt()).toBeNull();
    expect(await auth.status()).toEqual(before);
  });
});

describe("CopilotAuthManager — no-argument getBearer fallback order", () => {
  async function connectLegacyFile(): Promise<void> {
    await mkdir(providerDir(), { recursive: true });
    await writeFile(
      path.join(providerDir(), "github-copilot.json"),
      JSON.stringify({ githubToken: "gh-legacy", login: "octocat", connectedAt: new Date().toISOString() }),
      "utf8",
    );
  }

  async function bindSystemCopilot(
    store: InMemoryStore,
    patch: Partial<AgentCredentialRecord> = {},
  ): Promise<AgentCredentialRecord> {
    const row = await seedCopilotRow(store, patch);
    await store.createCredentialBinding({ credentialId: row.id, targetKind: "system", boundByUserId: 1 });
    return row;
  }

  it("prefers the legacy file even under enforce with a system-bound row", async () => {
    const store = new InMemoryStore();
    await connectLegacyFile();
    await bindSystemCopilot(store, { encryptedMaterial: Buffer.from(encrypt("gh-new", KEY), "utf8") });
    const fetcher = githubFetcher();

    await expect(manager(store, { fetcher }).getBearer()).resolves.toBe("bearer-for-gh-legacy");
    expect(exchangeCalls(fetcher)).toEqual(["token gh-legacy"]);
  });

  it("under enforce with no legacy file, exchanges with the system-bound row's own material", async () => {
    const store = new InMemoryStore();
    await bindSystemCopilot(store, { encryptedMaterial: Buffer.from(encrypt("gh-new", KEY), "utf8") });
    const fetcher = githubFetcher();

    await expect(manager(store, { fetcher }).getBearer()).resolves.toBe("bearer-for-gh-new");
  });

  it("skips a disabled system-bound row", async () => {
    const store = new InMemoryStore();
    await bindSystemCopilot(store, {
      encryptedMaterial: Buffer.from(encrypt("gh-new", KEY), "utf8"),
      disabledReason: "manual",
    });
    const fetcher = githubFetcher();

    await expect(manager(store, { fetcher }).getBearer()).rejects.toMatchObject({ statusCode: 503 });
    expect(exchangeCalls(fetcher)).toEqual([]);
  });

  /**
   * The barrier around a pending row is structural, not `disabledReason`:
   * P2-11 lets an admin clear that column, and a pending row falling through to
   * the deployment-level token would serve somebody else's Copilot seat.
   */
  it("skips a system-bound row whose disabledReason was cleared but has no material", async () => {
    const store = new InMemoryStore();
    const row = await bindSystemCopilot(store, { disabledReason: "copilot_pending" });
    await store.updateCredential(row.id, { disabledReason: null });
    const fetcher = githubFetcher();

    await expect(manager(store, { fetcher }).getBearer()).rejects.toMatchObject({ statusCode: 503 });
    expect(exchangeCalls(fetcher)).toEqual([]);
  });

  it("rechecks the system binding on each fallback so a replaced credential cannot be reused", async () => {
    const store = new InMemoryStore();
    const row = await bindSystemCopilot(store, { encryptedMaterial: Buffer.from(encrypt("gh-new", KEY), "utf8") });
    const listed = vi.spyOn(store, "listCredentialBindingsByTarget");
    const auth = manager(store);

    await auth.getBearer();
    await auth.getBearer({ forceRefresh: true });
    expect(listed).toHaveBeenCalledTimes(2);

    auth.forgetCredential(row.id);
    await auth.getBearer();
    expect(listed).toHaveBeenCalledTimes(3);
  });
});

describe("CopilotAuthManager — directory independence", () => {
  it("runs the whole database-backed flow without PROVIDER_AUTH_DIR, while the file path still refuses", async () => {
    const store = new InMemoryStore();
    const row = await seedCopilotRow(store);
    const auth = manager(store, { dir: undefined, fetcher: githubFetcher({ token: "gh-alice" }) });

    await expect(auth.startDeviceFlow()).resolves.toMatchObject({ userCode: "ABCD-1234" });
    await expect(auth.pollDeviceFlowForCredential(row.id, "dev-1")).resolves.toMatchObject({ pending: false });
    await expect(auth.getBearerForCredential(row.id)).resolves.toBe("bearer-for-gh-alice");
    // The legacy poll writes a file, so it is the one that must still 503.
    await expect(auth.pollDeviceFlow("dev-1")).rejects.toMatchObject({ statusCode: 503 });
  });
});

describe("/proxy/copilot with a per-credential bearer", () => {
  /**
   * A bad credential is still "Copilot unavailable", i.e. 503.
   * `CopilotCredentialUnusableError` is deliberately not a `ProviderAuthError`,
   * so the proxy must match on the status field or Fastify's default handler
   * turns the failure into a 500 the runner CLIs retry differently.
   */
  it("answers 503, not 500, when the system-bound row's ciphertext will not decrypt", async () => {
    const store = new InMemoryStore();
    const row = await seedCopilotRow(store, {
      encryptedMaterial: Buffer.from(encrypt("gh-new", KEY), "utf8"),
    });
    await store.createCredentialBinding({ credentialId: row.id, targetKind: "system", boundByUserId: 1 });
    const fetcher = githubFetcher();
    // The key rotated out from under the stored ciphertext.
    const auth = manager(store, { fetcher, encryptionKey: Buffer.alloc(32, 9) });

    const app = Fastify();
    await registerProviderProxy(app, { copilot: auth, proxyToken: "tok", fetcher });
    try {
      const response = await app.inject({
        method: "POST",
        url: "/proxy/copilot/v1/messages",
        headers: { "x-api-key": "tok" },
        payload: {},
      });
      expect(response.statusCode).toBe(503);
      expect(response.json()).toEqual({ error: "该凭证的密文无法解密，请删除后重新连接" });
      expect(exchangeCalls(fetcher)).toEqual([]);
    } finally {
      await app.close();
    }
  });
});

describe("CopilotAuthManager — secret hygiene", () => {
  it("keeps the GitHub token out of the row's readable fields and out of the fingerprint", async () => {
    const store = new InMemoryStore();
    const row = await seedCopilotRow(store);
    const auth = manager(store, { fetcher: githubFetcher({ token: "gh-secret-token" }) });

    await auth.pollDeviceFlowForCredential(row.id, "dev-1");
    await auth.getBearerForCredential(row.id);

    const stored = await store.getCredential(row.id);
    const { encryptedMaterial, ...readable } = stored!;
    expect(encryptedMaterial).toBeDefined();
    expect(JSON.stringify(readable)).not.toContain("gh-secret-token");
    expect(stored?.fingerprint).not.toContain("gh-secret-token");
  });
});

describe("provider proxy — transitional static token (P3-5)", () => {
  /** Captures the Fastify/pino log lines so the warn-once claim is testable. */
  function loggingApp() {
    const lines: Array<Record<string, unknown>> = [];
    const app = Fastify({
      logger: {
        level: "warn",
        stream: {
          write(chunk: string) {
            lines.push(JSON.parse(chunk) as Record<string, unknown>);
          },
        },
      },
    });
    return { app, lines, deprecations: () => lines.filter((line) => line.deprecation === "provider_proxy_static_token") };
  }

  /** Only `getBearer` is on the proxy's path; a stub keeps GitHub out of it. */
  function bearerStub() {
    const getBearer = vi.fn(async () => "bearer-1");
    return { getBearer, manager: { getBearer } as unknown as CopilotAuthManager };
  }

  function upstreamFetcher() {
    return vi.fn(async () => Response.json({ ok: true })) as unknown as typeof fetch;
  }

  it.each(["fresh installation", "existing deployment"] as const)(
    "starts the scoped proxy with legacy auth off on a %s",
    async (installation) => {
      const app = Fastify();
      const config = loadConfig({ PROVIDER_AUTH_DIR: providerDir(), PROVIDER_PROXY_LEGACY_TOKEN: "off" });
      const legacyToken = "synthetic-deployment-token";
      const tokenFile = path.join(providerDir(), "proxy-token");
      if (installation === "existing deployment") {
        await mkdir(providerDir(), { recursive: true });
        await writeFile(tokenFile, legacyToken);
        config.providerProxyToken = legacyToken;
      }
      const store = new InMemoryStore();
      const credential = await seedCopilotRow(store);
      const tokens = createProxyTaskTokenService(store);
      const issued = await tokens.issue({ taskId: "scoped-proxy-startup", credentialId: credential.id });
      const getBearerForCredential = vi.fn(async () => "scoped-bearer");
      const { getBearer } = bearerStub();
      try {
        await createProviderAssembly({ fastify: app, config, store,
          credentialDelivery: createCopilotCredentialDelivery({ tokens, config }),
          injectedCopilotAuth: { getBearer, getBearerForCredential } as unknown as CopilotAuthManager,
          modelUpstream: { fetch: upstreamFetcher(), redactionSecrets: [] },
        });

        if (installation === "existing deployment") {
          expect(await readFile(tokenFile, "utf8")).toBe(legacyToken);
        } else {
          await expect(stat(tokenFile)).rejects.toMatchObject({ code: "ENOENT" });
        }
        const legacy = await app.inject({ method: "POST", url: "/proxy/copilot/v1/responses",
          headers: { authorization: `Bearer ${legacyToken}` }, payload: {} });
        expect(legacy.statusCode).toBe(401);
        expect(getBearerForCredential).not.toHaveBeenCalled();
        expect(getBearer).not.toHaveBeenCalled();
        const response = await app.inject({ method: "POST", url: "/proxy/copilot/v1/responses",
          headers: { authorization: `Bearer ${issued.token}` }, payload: {} });
        expect(response.statusCode).toBe(200);
        expect(getBearerForCredential).toHaveBeenCalledWith(credential.id);
        expect(getBearer).not.toHaveBeenCalled();
      } finally {
        await app.close();
      }
    },
  );

  it("keeps accepting the static token by default and warns exactly once per process", async () => {
    const { app, deprecations } = loggingApp();
    const { getBearer, manager: copilot } = bearerStub();
    await registerProviderProxy(app, { copilot, proxyToken: "tok", fetcher: upstreamFetcher() });
    try {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const response = await app.inject({
          method: "POST",
          url: "/proxy/copilot/v1/messages",
          headers: { "x-api-key": "tok" },
          payload: {},
        });
        expect(response.statusCode).toBe(200);
      }
      expect(getBearer).toHaveBeenCalledTimes(3);
      expect(deprecations()).toHaveLength(1);
      expect(String(deprecations()[0]!.msg)).toContain("PROVIDER_PROXY_LEGACY_TOKEN");
    } finally {
      await app.close();
    }
  });

  it("401s the static token when the deployment withheld it, without touching the bearer exchange", async () => {
    const { app, deprecations } = loggingApp();
    const { getBearer, manager: copilot } = bearerStub();
    // What app.ts does under PROVIDER_PROXY_LEGACY_TOKEN=false: no token at all.
    await registerProviderProxy(app, { copilot, fetcher: upstreamFetcher() });
    try {
      for (const key of ["tok", "wrong"]) {
        const response = await app.inject({
          method: "POST",
          url: "/proxy/copilot/v1/messages",
          headers: { "x-api-key": key },
          payload: {},
        });
        expect(response.statusCode).toBe(401);
        expect(response.json()).toEqual({ error: "Invalid provider proxy token" });
      }
      expect(getBearer).not.toHaveBeenCalled();
      expect(deprecations()).toHaveLength(0);
    } finally {
      await app.close();
    }
  });
});
