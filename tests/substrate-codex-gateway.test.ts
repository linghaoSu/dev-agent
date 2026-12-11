import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { registerSubstrateCodexGateway, SUBSTRATE_CODEX_GATEWAY_BASE_PATH } from "../apps/server/src/http/gateway-proxy.ts";

const model = "fixture-model";
const actorToken = "synthetic.actor.jwt";
const bearer = "synthetic-oauth-bearer";
const accountId = "synthetic-account";

async function gateway(options: { isActive?: () => Promise<boolean>; fetch?: typeof fetch } = {}) {
  const app = Fastify();
  const authorize = vi.fn(async (token: string) => token === actorToken ? {
    model, authorization: { bearer, accountId }, isActive: options.isActive ?? (async () => true),
  } : undefined);
  const upstream = vi.fn<typeof fetch>(options.fetch ?? (async () => new Response("data: completed\n\n", {
    headers: { "content-type": "text/event-stream" },
  })));
  await registerSubstrateCodexGateway(app, { authorize, modelUpstream: { fetch: upstream } });
  const post = (payload: Record<string, unknown>, token = actorToken) => app.inject({
    method: "POST", url: `${SUBSTRATE_CODEX_GATEWAY_BASE_PATH}/responses`,
    headers: { authorization: `Bearer ${token}`, accept: "text/event-stream", "chatgpt-account-id": "injected", "x-api-key": "injected" },
    payload,
  });
  return { app, authorize, post, upstream };
}

describe("Substrate native OAuth Responses route", () => {
  it("forwards only the bound model using server-held credentials on the fixed endpoint", async () => {
    const { app, post, upstream } = await gateway();
    try {
      const result = await post({ model, input: "hello", stream: true, store: true });
      expect(result.statusCode).toBe(200);
      expect(result.body).toBe("data: completed\n\n");
      const [url, request] = upstream.mock.calls[0]!;
      expect(url).toBe("https://chatgpt.com/backend-api/codex/responses");
      expect(request?.redirect).toBe("error");
      expect(request?.headers).toEqual({
        authorization: `Bearer ${bearer}`, "chatgpt-account-id": accountId,
        "content-type": "application/json", accept: "text/event-stream",
      });
      expect(JSON.parse(Buffer.from(request?.body as Uint8Array).toString("utf8"))).toEqual({
        model, input: "hello", stream: true, store: false,
      });
    } finally { await app.close(); }
  });

  it("rejects an invalid Actor, model substitution and revoked lease before forwarding", async () => {
    const { app, post, upstream } = await gateway({ isActive: async () => false });
    try {
      expect((await post({ model }, "synthetic.other.jwt")).statusCode).toBe(401);
      expect((await post({ model: "different" })).statusCode).toBe(403);
      expect((await post({ model })).statusCode).toBe(403);
      expect(upstream).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });

  it("aborts an in-flight upstream call after the Actor loses its lease", async () => {
    const isActive = vi.fn<() => Promise<boolean>>().mockResolvedValueOnce(true).mockResolvedValue(false);
    let observedAbort = false;
    const { app, post, upstream } = await gateway({
      isActive,
      fetch: async (_url, init) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          observedAbort = true;
          reject(init.signal?.reason);
        }, { once: true });
      }),
    });
    try {
      const result = await post({ model, stream: true });
      expect(upstream).toHaveBeenCalledOnce();
      expect(observedAbort).toBe(true);
      expect(result.statusCode).toBe(403);
    } finally { await app.close(); }
  });
});
