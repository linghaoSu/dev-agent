import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

import { startCodexResponsesRelay } from "../apps/server/src/runtime/docker/codex-responses-relay.ts";

it.each([undefined, "fixture-scoped-session-token"])("preserves the gateway's retry advice using upstream token %s", async upstreamToken => {
  const root = await mkdtemp(path.join(tmpdir(), "relay-"));
  const authorization = "Bearer fixture-relay-token";
  const errorBody = '{"error":{"message":"Synthetic rate limit"}}';
  const gateway = createServer((incoming, reply) => {
    incoming.resume();
    if (incoming.url !== "/proxy/openai/fixture/v1/responses" || incoming.headers.authorization !== (upstreamToken ? `Bearer ${upstreamToken}` : authorization)) {
      reply.writeHead(404).end();
      return;
    }
    reply.writeHead(429, {
      "Content-Type": "application/json",
      "Retry-After": "7",
      "retry-after-ms": "7250",
      "Cache-Control": "max-age=30",
      "X-Fixture-Upstream-Only": "private",
    }).end(errorBody);
  });
  let relay: Awaited<ReturnType<typeof startCodexResponsesRelay>> | undefined;
  const gatewayStatuses: number[] = [];
  try {
    await once(gateway.listen(0, "127.0.0.1"), "listening");
    const address = gateway.address();
    if (!address || typeof address === "string") throw new Error("Cannot bind the synthetic model gateway");
    relay = await startCodexResponsesRelay({
      root, port: address.port, target: { kind: "api-key", credentialId: "fixture" }, token: "fixture-relay-token", upstreamToken,
      onGatewayResponse: status => { gatewayStatuses.push(status); }, stillCurrent: async () => true,
    });
    const { socketPath } = relay;
    const response = await new Promise<{ status: number | undefined; headers: IncomingHttpHeaders; body: string }>((resolve, reject) => {
      const client = request({ socketPath, path: "/v1/responses", method: "POST", headers: { authorization } }, incoming => {
        let body = "";
        incoming.setEncoding("utf8");
        incoming.on("data", chunk => { body += chunk; });
        incoming.on("error", reject);
        incoming.on("end", () => resolve({ status: incoming.statusCode, headers: incoming.headers, body }));
      });
      client.on("error", reject);
      client.end('{"input":"synthetic"}');
    });

    expect(response.status).toBe(429);
    expect(gatewayStatuses).toEqual([429]);
    expect(response.body).toBe(errorBody);
    expect(response.headers).toMatchObject({
      "content-type": "application/json", "retry-after": "7", "retry-after-ms": "7250", "cache-control": "no-store",
    });
    expect(response.headers["x-fixture-upstream-only"]).toBeUndefined();
  } finally {
    await relay?.close();
    const closed = new Promise<void>(resolve => gateway.close(() => resolve()));
    gateway.closeAllConnections();
    await closed;
    await rm(root, { recursive: true, force: true });
  }
});
