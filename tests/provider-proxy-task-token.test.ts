import Fastify from "fastify";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";

// The static branch's constant-time comparison is asserted by spying on the
// shared helper: a shape assertion ("uses tokensEqual, not ===") would pass on
// BOTH implementations, since `===` and `tokensEqual` return the same value for
// every input — only the timing differs, and timing is not assertable here.
vi.mock("../apps/server/src/http/operator-auth.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../apps/server/src/http/operator-auth.ts")>();
  return { ...actual, tokensEqual: vi.fn(actual.tokensEqual) };
});

import { registerProviderProxy, type ProviderProxyTokenLookup } from "../apps/server/src/http/provider-proxy.ts";
import { tokensEqual } from "../apps/server/src/http/operator-auth.ts";
import {
  CopilotCredentialUnusableError,
  CopilotUnreachableError,
  type CopilotAuthManager,
} from "../apps/server/src/provider-auth.ts";

const tokensEqualSpy = vi.mocked(tokensEqual);

interface CopilotStub {
  manager: CopilotAuthManager;
  getBearer: ReturnType<typeof vi.fn>;
  getBearerForCredential: ReturnType<typeof vi.fn>;
}

function copilotStub(overrides: { bearerForCredential?: (id: string) => Promise<string> } = {}): CopilotStub {
  const getBearer = vi.fn(async () => "static-bearer");
  const getBearerForCredential = vi.fn(
    overrides.bearerForCredential ?? (async (credentialId: string) => `bearer-for-${credentialId}`),
  );
  return {
    manager: { getBearer, getBearerForCredential } as unknown as CopilotAuthManager,
    getBearer,
    getBearerForCredential,
  };
}

/** Minimal lookup: a plain map from plaintext candidate to its binding. */
function lookupOf(entries: Record<string, { credentialId: string; taskId: string }>): ProviderProxyTokenLookup {
  return { resolve: vi.fn(async (candidate: string) => entries[candidate]) };
}

let closeApp: (() => Promise<void>) | undefined;

afterEach(async () => {
  await closeApp?.();
  closeApp = undefined;
  tokensEqualSpy.mockClear();
});

type RecordCredentialDenied = NonNullable<
  Parameters<typeof registerProviderProxy>[1]["recordCredentialDenied"]
>;

async function createProxy(input: {
  copilot: CopilotAuthManager;
  proxyToken?: string;
  taskTokens?: ProviderProxyTokenLookup;
  upstream?: ReturnType<typeof vi.fn>;
  recordCredentialDenied?: RecordCredentialDenied;
  logLines?: string[];
}) {
  const upstream = input.upstream ?? vi.fn(async () => Response.json({ ok: true }));
  const app = Fastify({ logger: input.logLines
    ? { level: "warn", stream: { write: (line: string) => { input.logLines?.push(line); } } }
    : false });
  await registerProviderProxy(app, {
    copilot: input.copilot,
    ...(input.proxyToken !== undefined ? { proxyToken: input.proxyToken } : {}),
    ...(input.taskTokens ? { taskTokens: input.taskTokens } : {}),
    ...(input.recordCredentialDenied ? { recordCredentialDenied: input.recordCredentialDenied } : {}),
    fetcher: upstream as unknown as typeof fetch,
  });
  await app.ready();
  closeApp = async () => {
    await app.close();
  };
  return { app, upstream };
}

function authorizationOf(upstream: ReturnType<typeof vi.fn>, callIndex = 0): string | null {
  const init = upstream.mock.calls[callIndex]?.[1] as RequestInit | undefined;
  return new Headers(init?.headers).get("authorization");
}

describe("Copilot upstream diagnostics", () => {
  it.each([
    ["local deadline", "synthetic-task"],
    ["upstream response", "synthetic-task"],
    ["upstream response", undefined],
  ])("distinguishes a 504 from the %s (task: %s)", async (source, taskId) => {
    const logLines: string[] = [];
    let resolveStarted!: () => void;
    const started = new Promise<void>(resolve => { resolveStarted = resolve; });
    const upstream = vi.fn(async (_url: string, init: RequestInit) => {
      if (source === "upstream response") return Response.json({ error: "synthetic-upstream-body" }, { status: 504 });
      return new Promise<Response>((_resolve, reject) => {
        init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
        resolveStarted();
      });
    });
    const token = "synthetic-proxy-token";
    const auth = taskId
      ? { taskTokens: lookupOf({ [token]: { taskId, credentialId: "synthetic-credential" } }) }
      : { proxyToken: token };
    const { app } = await createProxy({ copilot: copilotStub().manager, upstream, ...auth, logLines });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const reply = app.inject({ method: "POST", url: "/proxy/copilot/v1/messages",
        headers: { authorization: `Bearer ${token}` }, payload: { message: "synthetic-prompt" } }).then(value => value);
      if (source === "local deadline") {
        await started;
        await vi.advanceTimersByTimeAsync(120_000);
      }
      const response = await reply;
      expect(response.statusCode).toBe(504);
      expect(response.headers["x-should-retry"]).toBe(source === "local deadline" ? "false" : undefined);
      if (source === "local deadline") expect(response.json()).toMatchObject({
        type: "error", error: { type: "api_error", message: expect.stringContaining("120 秒内未返回响应头") },
      });
      const diagnostics = logLines.map(value => JSON.parse(value)).filter(value =>
        value.msg === "Copilot upstream response headers timed out" || value.msg === "Copilot upstream returned a server error");
      expect(diagnostics).toHaveLength(1);
      expect(diagnostics[0]).toMatchObject(source === "local deadline"
        ? { msg: "Copilot upstream response headers timed out", transport: "native", timeoutMs: 120_000, elapsedMs: 120_000 }
        : { msg: "Copilot upstream returned a server error", transport: "native", upstreamStatus: 504 });
      if (taskId) expect(diagnostics[0]).toHaveProperty("taskId", taskId);
      else expect(diagnostics[0]).not.toHaveProperty("taskId");
      expect(logLines.join("")).not.toMatch(/synthetic-proxy-token|synthetic-prompt|synthetic-upstream-body|synthetic-credential|static-bearer/);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("provider proxy per-task token branch", () => {
  it("forwards each task token with its own credential's bearer", async () => {
    const copilot = copilotStub();
    const { app, upstream } = await createProxy({
      copilot: copilot.manager,
      taskTokens: lookupOf({
        "token-a": { credentialId: "cred-a", taskId: "task-a" },
        "token-b": { credentialId: "cred-b", taskId: "task-b" },
      }),
    });

    const a = await app.inject({
      method: "POST",
      url: "/proxy/copilot/v1/messages",
      headers: { authorization: "Bearer token-a" },
      payload: {},
    });
    const b = await app.inject({
      method: "POST",
      url: "/proxy/copilot/v1/messages",
      headers: { "x-api-key": "token-b" },
      payload: {},
    });

    expect(a.statusCode).toBe(200);
    expect(b.statusCode).toBe(200);
    expect(authorizationOf(upstream, 0)).toBe("Bearer bearer-for-cred-a");
    expect(authorizationOf(upstream, 1)).toBe("Bearer bearer-for-cred-b");
    expect(copilot.getBearer).not.toHaveBeenCalled();
  });

  it("answers 401 for an unresolvable task token without reaching any credential", async () => {
    const copilot = copilotStub();
    const { app, upstream } = await createProxy({
      copilot: copilot.manager,
      taskTokens: lookupOf({}),
    });

    const response = await app.inject({
      method: "POST",
      url: "/proxy/copilot/v1/messages",
      headers: { authorization: "Bearer revoked-or-expired" },
      payload: {},
    });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ error: "Invalid provider proxy token" });
    // Neither bearer path ran: a rejected token must never fall through onto
    // some other credential.
    expect(copilot.getBearerForCredential).not.toHaveBeenCalled();
    expect(copilot.getBearer).not.toHaveBeenCalled();
    expect(upstream).not.toHaveBeenCalled();
  });

  it("answers 503 in Chinese and audits credential_denied when the credential is unusable", async () => {
    const copilot = copilotStub({
      bearerForCredential: async () => {
        throw new CopilotCredentialUnusableError("该凭证已被停用");
      },
    });
    const recordCredentialDenied = vi.fn(
      async (_input: { taskId: string; credentialId: string; message: string }) => undefined,
    );
    const { app } = await createProxy({
      copilot: copilot.manager,
      taskTokens: lookupOf({ "token-a": { credentialId: "cred-a", taskId: "task-a" } }),
      recordCredentialDenied,
    });

    const response = await app.inject({
      method: "POST",
      url: "/proxy/copilot/v1/messages",
      headers: { authorization: "Bearer token-a" },
      payload: {},
    });

    // 503, not 401: the token authenticated fine; the credential behind it is
    // what is broken, and a 401 would make the runner CLI retry with another key
    // instead of backing off from an unavailable upstream.
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ error: "该凭证已被停用" });

    // Exactly one row, and its identity fields come from the ProxyTaskToken row
    // rather than from anything the caller sent.
    expect(recordCredentialDenied).toHaveBeenCalledTimes(1);
    const audited = recordCredentialDenied.mock.calls[0]![0];
    expect(audited.taskId).toBe("task-a");
    expect(audited.credentialId).toBe("cred-a");
    // Neither the plaintext token nor any hash of it may reach the audit table,
    // which is readable by every project REPORTER.
    const serialized = JSON.stringify(audited);
    expect(serialized).not.toContain("token-a");
    expect(serialized).not.toContain(createHash("sha256").update("token-a").digest("hex"));
  });

  it("writes no audit when the upstream itself is unreachable", async () => {
    const copilot = copilotStub({
      bearerForCredential: async () => {
        throw new CopilotUnreachableError("GitHub 暂时不可达");
      },
    });
    const recordCredentialDenied = vi.fn(async () => undefined);
    const { app } = await createProxy({
      copilot: copilot.manager,
      taskTokens: lookupOf({ "token-a": { credentialId: "cred-a", taskId: "task-a" } }),
      recordCredentialDenied,
    });

    const response = await app.inject({
      method: "POST",
      url: "/proxy/copilot/v1/messages",
      headers: { authorization: "Bearer token-a" },
      payload: {},
    });

    // Same 503 to the caller, but the credential is not at fault — auditing
    // this would write one row per inference call throughout a GitHub incident.
    expect(response.statusCode).toBe(503);
    expect(recordCredentialDenied).not.toHaveBeenCalled();
  });
});

describe("provider proxy static token branch", () => {
  it("takes the parameterless getBearer and never looks up a credential", async () => {
    const copilot = copilotStub();
    const { app, upstream } = await createProxy({
      copilot: copilot.manager,
      proxyToken: "static-token",
      taskTokens: lookupOf({}),
    });

    const response = await app.inject({
      method: "POST",
      url: "/proxy/copilot/v1/messages",
      headers: { authorization: "Bearer static-token" },
      payload: {},
    });

    expect(response.statusCode).toBe(200);
    expect(authorizationOf(upstream)).toBe("Bearer static-bearer");
    expect(copilot.getBearer).toHaveBeenCalledWith();
    expect(copilot.getBearerForCredential).not.toHaveBeenCalled();
  });

  it("compares the static token in constant time", async () => {
    const copilot = copilotStub();
    const { app } = await createProxy({ copilot: copilot.manager, proxyToken: "static-token" });

    await app.inject({
      method: "POST",
      url: "/proxy/copilot/v1/messages",
      headers: { authorization: "Bearer static-token" },
      payload: {},
    });

    expect(tokensEqualSpy).toHaveBeenCalledWith("static-token", "static-token");
  });

  // Reads source text on purpose: a timing-safe comparison cannot be observed in a
  // unit test, so only the code shape is constrained (docs/development/testing.md "只能读文本的守护", group 1).
  it("has no plain equality comparison against the static token left in the source", async () => {
    const source = await readFile(
      new URL("../apps/server/src/http/provider-proxy.ts", import.meta.url),
      "utf8",
    );
    expect(source).not.toContain("=== proxyToken");
    expect(source).not.toContain("=== input.proxyToken");
  });

  it("answers 401 when no static token is configured and no task token matches", async () => {
    const copilot = copilotStub();
    const { app } = await createProxy({ copilot: copilot.manager, taskTokens: lookupOf({}) });

    const response = await app.inject({
      method: "POST",
      url: "/proxy/copilot/v1/messages",
      headers: { authorization: "Bearer anything" },
      payload: {},
    });

    expect(response.statusCode).toBe(401);
  });

  it("falls through to the static token when the task-token lookup throws", async () => {
    const copilot = copilotStub();
    const failing: ProviderProxyTokenLookup = {
      resolve: vi.fn(async () => {
        throw new Error("connection pool exhausted");
      }),
    };
    const { app, upstream } = await createProxy({
      copilot: copilot.manager,
      proxyToken: "static-token",
      taskTokens: failing,
    });

    const response = await app.inject({
      method: "POST",
      url: "/proxy/copilot/v1/messages",
      headers: { authorization: "Bearer static-token" },
      payload: {},
    });

    // A database wobble (or the deploy-before-migrate window, where the table
    // does not exist yet) must not take down the containers that carry the
    // static token — the static branch sits after the task branch, so an
    // uncaught throw here would 500 every legacy-shaped request.
    expect(response.statusCode).toBe(200);
    expect(authorizationOf(upstream)).toBe("Bearer static-bearer");
  });

  it("answers 401, not 500, when the lookup throws and no static token is configured", async () => {
    const copilot = copilotStub();
    const { app } = await createProxy({
      copilot: copilot.manager,
      taskTokens: {
        resolve: vi.fn(async () => {
          throw new Error("table does not exist");
        }),
      },
    });

    const response = await app.inject({
      method: "POST",
      url: "/proxy/copilot/v1/messages",
      headers: { authorization: "Bearer token-a" },
      payload: {},
    });

    // Enforce stays fail-closed; the degradation only turns a 500 into a 401.
    expect(response.statusCode).toBe(401);
  });

  it("still works with no task-token lookup at all — today's pure static mode", async () => {
    const copilot = copilotStub();
    const { app, upstream } = await createProxy({ copilot: copilot.manager, proxyToken: "static-token" });

    const wrong = await app.inject({
      method: "POST",
      url: "/proxy/copilot/v1/messages",
      headers: { authorization: "Bearer nope" },
      payload: {},
    });
    const right = await app.inject({
      method: "POST",
      url: "/proxy/copilot/v1/messages",
      headers: { "x-api-key": "static-token" },
      payload: {},
    });

    expect(wrong.statusCode).toBe(401);
    expect(right.statusCode).toBe(200);
    expect(authorizationOf(upstream)).toBe("Bearer static-bearer");
  });
});
