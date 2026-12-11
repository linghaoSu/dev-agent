import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { registerSubstrateClaudeGateway } from "../apps/server/src/http/gateway-proxy.ts";

describe("the dedicated Substrate Claude model routes", () => {
  it("uses the Actor lease, frozen model, and fixed Anthropic paths", async () => {
    const app = Fastify();
    let active = true;
    const model = "claude-sonnet-4-6";
    const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response('{"ok":true}', {
      headers: { "content-type": "application/json" },
    }));
    await registerSubstrateClaudeGateway(app, {
      modelUpstream: { fetch },
      authorize: async token => token === "synthetic-actor.jwt" ? { apiKey: "provider-key", model, isActive: async () => active } : undefined,
    });
    const api = "/internal/substrate/claude/v1/messages";
    const send = (url: string, payload: object, token?: string) => app.inject({ method: "POST", url, payload,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "x-api-key": "untrusted-placeholder" } });
    try {
      expect((await send(api, { model }, "other")).statusCode).toBe(401);
      expect((await send(api, { model: "unbound-model" }, "synthetic-actor.jwt")).statusCode).toBe(403);
      expect((await send("/internal/substrate/claude/v1/models", {}, "synthetic-actor.jwt")).statusCode).toBe(404);
      expect(fetch).not.toHaveBeenCalled();

      expect((await send(api + "?beta=true&url=https://untrusted.test", { model }, "synthetic-actor.jwt")).statusCode).toBe(200);
      expect(fetch.mock.calls[0]?.[0]).toBe("https://api.anthropic.com/v1/messages?beta=true");
      const headers = new Headers(fetch.mock.calls[0]?.[1]?.headers);
      expect(headers.get("x-api-key")).toBe("provider-key");
      expect(headers.has("authorization")).toBe(false);
      expect((await send(api + "/count_tokens", { model }, "synthetic-actor.jwt")).statusCode).toBe(200);
      expect(fetch.mock.calls[1]?.[0]).toBe("https://api.anthropic.com/v1/messages/count_tokens");

      active = false;
      expect((await send(api, { model }, "synthetic-actor.jwt")).statusCode).toBe(403);
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally { await app.close(); }
  });
});
