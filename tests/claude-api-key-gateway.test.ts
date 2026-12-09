import Fastify from "fastify";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { writeCredentialMaterial } from "../apps/server/src/credential-storage.ts";
import { registerGatewayProxy } from "../apps/server/src/http/gateway-proxy.ts";
import { createProxyTaskTokenService } from "../apps/server/src/proxy-task-token.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";

it("forwards native Claude Messages and token counts with two independently revocable task tokens", async () => {
  const credentialsRoot = await mkdtemp(path.join(tmpdir(), "claude-api-key-gateway-"));
  const app = Fastify();
  try {
    const store = new InMemoryStore();
    const credential = await store.createCredential({
      agent: "claude", method: "apikey", label: "synthetic Claude key", ownerGitlabUserId: 1, ownerUsername: "owner",
    });
    const upstreamKey = "synthetic-server-claude-key";
    const dir = path.join(credentialsRoot, credential.id);
    await writeCredentialMaterial(dir, "claude", "apiKey", upstreamKey);
    const delivery = createProxyTaskTokenService(store);
    const [first, second] = await Promise.all(["review-one", "review-two"].map((taskId) =>
      delivery.issue({ taskId, credentialId: credential.id })));
    const events = [
      'event: message_start\ndata: {"message":{"usage":{"input_tokens":20,"cache_read_input_tokens":10}}}\n\n',
      'event: content_block_start\ndata: {"content_block":{"type":"tool_use","id":"tool_mock","name":"fixture_tool","input":{}}}\n\n',
      'event: message_delta\ndata: {"usage":{"output_tokens":3}}\n\n',
    ].join("");
    const modelUpstream = vi.fn<typeof fetch>(async url => String(url).includes("/count_tokens")
      ? Response.json({ input_tokens: 20 })
      : new Response(events, { headers: { "content-type": "text/event-stream" } }));
    await registerGatewayProxy(app, {
      store, encryptionKey: undefined, taskTokens: delivery, nativeClaude: { config: { credentialsRoot }, modelUpstream: { fetch: modelUpstream } },
    });
    const payload = '{ "model": "fixture-model", "stream": true, "tools": [{"name":"fixture_tool"}], "messages": [{"role":"user","content":[{"type":"text","text":"hello","cache_control":{"type":"ephemeral"}}]}] }';
    const post = (token: string, suffix = "?beta=true&ignored=1", id = credential.id) => app.inject({
      method: "POST", url: `/proxy/gateway/${id}/claude/v1/messages${suffix}`, payload,
      headers: { "x-api-key": token, "content-type": "application/json", "anthropic-beta": "fixture-beta", authorization: "Bearer wrong-lane" },
    });

    expect((await post(upstreamKey)).statusCode).toBe(401);
    expect((await post(first!.token, "", "different-credential")).statusCode).toBe(401);
    expect(modelUpstream).not.toHaveBeenCalled();

    const results = await Promise.all([post(first!.token), post(second!.token)]);
    for (const response of results) {
      expect(response.statusCode).toBe(200);
      expect(response.headers["content-type"]).toContain("text/event-stream");
      expect(response.body).toBe(events);
    }
    expect(first!.token).not.toBe(second!.token);
    expect(modelUpstream).toHaveBeenCalledTimes(2);
    for (const [url, init] of modelUpstream.mock.calls) {
      expect(url).toBe("https://api.anthropic.com/v1/messages?beta=true");
      expect(init?.redirect).toBe("error");
      expect(init?.headers).toEqual({
        "x-api-key": upstreamKey, "content-type": "application/json", "anthropic-version": "2023-06-01", "anthropic-beta": "fixture-beta",
      });
      expect(Buffer.from(init!.body as Uint8Array).toString("utf8")).toBe(payload);
    }

    await delivery.revoke({ taskId: "review-one" });
    expect((await post(first!.token)).statusCode).toBe(401);
    expect((await post(second!.token, "/count_tokens")).json()).toEqual({ input_tokens: 20 });
    expect(modelUpstream.mock.calls.at(-1)?.[0]).toBe("https://api.anthropic.com/v1/messages/count_tokens");

    await store.updateCredential(credential.id, { disabledReason: "disabled for test" });
    expect((await post(second!.token)).statusCode).toBe(401);
    expect(modelUpstream).toHaveBeenCalledTimes(3);
    await store.updateCredential(credential.id, { disabledReason: null });

    await writeFile(path.join(dir, "settings.json"), JSON.stringify({
      env: { ANTHROPIC_API_KEY: upstreamKey, ANTHROPIC_BASE_URL: "https://different.example/v1" },
    }));
    expect((await post(second!.token)).statusCode).toBe(401);
    expect(modelUpstream).toHaveBeenCalledTimes(3);
  } finally {
    await app.close();
    await rm(credentialsRoot, { recursive: true, force: true });
  }
});
