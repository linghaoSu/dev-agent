import Fastify from "fastify";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { writeCredentialMaterial } from "../apps/server/src/credential-storage.ts";
import { registerGatewayProxy, registerSubstrateClaudeGateway } from "../apps/server/src/http/gateway-proxy.ts";
import { createProxyTaskTokenService } from "../apps/server/src/proxy-task-token.ts";
import { authorizeSubstrateClaudeReview } from "../apps/server/src/runtime/substrate/review-claude-binding.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";

it("isolates native Claude Messages across Docker tasks, owners and a Substrate Actor lease", async () => {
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
    const other = await store.createCredential({
      agent: "claude", method: "apikey", label: "other key", ownerGitlabUserId: 2, ownerUsername: "other",
    });
    const foreign = await delivery.issue({ taskId: "other-review", credentialId: other.id });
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
    const actor = "synthetic.review.actor";
    const otherActor = "synthetic.other.actor";
    let active = true;
    await registerSubstrateClaudeGateway(app, {
      modelUpstream: { fetch: modelUpstream },
      authorize: authorizeSubstrateClaudeReview({
        config: { credentialsRoot }, store, project: { id: 17, pathWithNamespace: "example/project" },
        verify: async token => token === actor || token === otherActor ? { atespace: "ci", name: "review", uid: token === actor ? "one" : "two" } : undefined,
        receipts: { modelBinding: async (identity, _project, gateway) => active && identity.uid === "one" && gateway === "claude-apikey"
          ? { runId: "run", taskId: "review-three", credentialId: credential.id, model: "fixture-model" } : undefined },
      }),
    });
    const payload = '{ "model": "fixture-model", "stream": true, "tools": [{"name":"fixture_tool"}], "messages": [{"role":"user","content":[{"type":"text","text":"hello","cache_control":{"type":"ephemeral"}}]}] }';
    const post = (token: string, suffix = "?beta=true&ignored=1", id = credential.id) => app.inject({
      method: "POST", url: `/proxy/gateway/${id}/claude/v1/messages${suffix}`, payload,
      headers: { "x-api-key": token, "content-type": "application/json", "anthropic-beta": "fixture-beta", authorization: "Bearer wrong-lane" },
    });

    const substrate = (token: string) => app.inject({ method: "POST", url: "/internal/substrate/claude/v1/messages", payload,
      headers: { authorization: "Bearer " + token, "content-type": "application/json" } });
    expect((await post(upstreamKey)).statusCode).toBe(401);
    expect((await post(first!.token, "", other.id)).statusCode).toBe(401);
    expect((await post(foreign.token)).statusCode).toBe(401);
    expect((await post(actor)).statusCode).toBe(401);
    expect((await substrate(first!.token)).statusCode).toBe(401);
    expect((await substrate(otherActor)).statusCode).toBe(401);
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
    const review = await substrate(actor);
    expect(review.body).toBe(events);
    expect(new Headers(modelUpstream.mock.calls.at(-1)?.[1]?.headers).get("x-api-key")).toBe(upstreamKey);
    active = false;
    expect((await substrate(actor)).statusCode).toBe(401);
    expect((await post(second!.token, "/count_tokens")).json()).toEqual({ input_tokens: 20 });
    expect(modelUpstream.mock.calls.at(-1)?.[0]).toBe("https://api.anthropic.com/v1/messages/count_tokens");

    await store.updateCredential(credential.id, { disabledReason: "disabled for test" });
    expect((await post(second!.token)).statusCode).toBe(401);
    expect(modelUpstream).toHaveBeenCalledTimes(4);
    await store.updateCredential(credential.id, { disabledReason: null });

    await writeFile(path.join(dir, "settings.json"), JSON.stringify({
      env: { ANTHROPIC_API_KEY: upstreamKey, ANTHROPIC_BASE_URL: "https://different.example/v1" },
    }));
    expect((await post(second!.token)).statusCode).toBe(401);
    expect(modelUpstream).toHaveBeenCalledTimes(4);
  } finally {
    await app.close();
    await rm(credentialsRoot, { recursive: true, force: true });
  }
});
