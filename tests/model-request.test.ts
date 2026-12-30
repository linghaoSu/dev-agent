import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import type { NativeCodexModelAuthorization } from "../apps/server/src/agents/codex/native-oauth-gateway.ts";
import { registerCodexApiKeyGateway, registerSubstrateCodexGateway } from "../apps/server/src/http/gateway-proxy.ts";
import { registerTokenUsageRoute } from "../apps/server/src/http/token-usage.ts";
import { modelRequestEvidence, modelRequestReceipt, modelRequestSummary, usageTaskRef, type ModelRequestReceipt } from "../apps/server/src/model-request.ts";
import { createProxyTaskTokenService } from "../apps/server/src/proxy-task-token.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { responseStream } from "./helpers/codex-responses-fixture.mjs";

describe("bound Codex Responses evidence", () => {
  const request = '{ "input": "fixture", "stream": true }';
  const terminal = responseStream("合成回答", "fixture-model", "generic");
  it.each([
    { label: "missing type", mime: "", total: 15 },
    { label: "plain text", mime: "Text/Plain; charset=utf-8", total: 15 },
    { label: "binary", mime: "application/octet-stream", total: 15 },
    { label: "non-streaming JSON", mime: "application/json", payload: '{"stream":false}', total: 5,
      wire: JSON.stringify({ id: "resp_json", status: "completed", usage: { input_tokens: 3, output_tokens: 2 } }) },
    { label: "session", session: true },
    { label: "non-streaming", payload: '{"stream":false}' },
    { label: "non-boolean flag", payload: '{"stream":"true"}' },
    { label: "malformed request", payload: '{"stream":true,' },
    { label: "unfinished event", wire: terminal.trimEnd() },
  ])("preserves raw Docker OAuth bytes and records only verifiable usage for $label",
    async ({ mime = "text/plain", payload = request, wire = terminal, session, total }) => {
      const app = Fastify();
      const store = new InMemoryStore();
      const credential = await store.createCredential({
        agent: "codex", method: "oauth", label: "fixture", ownerGitlabUserId: 1, ownerUsername: "alice",
      });
      const token = { credentialId: credential.id, taskId: "fixture", sessionId: session ? "terminal" : undefined };
      const fetcher = vi.fn<typeof fetch>(async () => new Response(Buffer.from(wire), {
        headers: mime ? { "content-type": mime } : {},
      }));
      const receipts: ModelRequestReceipt[] = [];
      await registerCodexApiKeyGateway(app, {
        store, config: { credentialsRoot: "/unused" }, modelUpstream: { fetch: fetcher },
        taskTokens: { resolve: async value => value === "fixture-token" ? token : undefined },
        getNativeCodexOAuth: async () => ({ bearer: "synthetic-upstream" }),
        recordModelRequest: async receipt => { receipts.push(receipt); },
      });
      try {
        const result = await app.inject({
          method: "POST", url: `/proxy/openai/${credential.id}/v1/responses`, payload,
          headers: { authorization: "Bearer fixture-token", "content-type": "application/json", accept: "text/event-stream" },
        });
        expect(result.statusCode).toBe(200);
        expect(result.rawPayload).toEqual(Buffer.from(wire));
        expect(fetcher).toHaveBeenCalledOnce();
        expect(fetcher.mock.calls[0]?.[1]?.body).toEqual(new Uint8Array(Buffer.from(payload)));
        expect(receipts).toMatchObject([{ taskId: token.taskId, result: total === undefined ? "usage_missing" : "processed" }]);
        expect(JSON.parse(receipts[0]!.detail)).toMatchObject({ gateway: "task_token", totalTokens: total ?? null });
      } finally { await app.close(); }
    });

  it.each(["docker", "docker-session", "substrate", "substrate-session"] as const)(
    "attributes only authenticated upstream evidence on %s and keeps retries separate", async lane => {
      const store = new InMemoryStore();
      const docker = lane.startsWith("docker");
      const session = lane.endsWith("-session");
      const task = await store.createTask({
        project: { id: 18, pathWithNamespace: "synthetic/project" },
        trigger: session ? "SESSION_OPEN" : "SLASH_REVIEW", agent: "codex", payload: {},
      });
      const app = Fastify();
      registerTokenUsageRoute(app, {
        store, userAuth: { enabled: false }, filterByProjectAccess: async (_request, items) => items,
      });
      const model = "fixture-model";
      const authorization: NativeCodexModelAuthorization = { bearer: "synthetic-upstream" };
      const result = (id: string) => Response.json({
        id, status: "completed", usage: { input_tokens: 8, output_tokens: 3 },
      });
      let next = () => result("resp_private");
      const fetcher = vi.fn<typeof fetch>(async () => next());
      const recordModelRequest = async (receipt: ModelRequestReceipt) => {
        await store.recordModelRequest(receipt);
        await store.recordModelRequest(receipt);
      };
      const common = { modelUpstream: { fetch: fetcher }, recordModelRequest };
      let token = "synthetic.actor.jwt";
      let url: string;
      if (docker) {
        const credential = await store.createCredential({
          agent: "codex", method: "oauth", label: "fixture", ownerGitlabUserId: 1, ownerUsername: "alice",
        });
        const tokens = createProxyTaskTokenService(store);
        const accessTokenExpiresAt = new Date(Date.now() + 60_000).toISOString();
        const opening = session ? await store.createSession(task.id, "codex", undefined, accessTokenExpiresAt) : undefined;
        if (opening) await store.bindSessionUser(task.id, 1, "alice");
        token = (await tokens.issue({
          taskId: task.id, credentialId: credential.id,
          session: opening && { id: opening.id, gitlabUserId: 1, accessTokenExpiresAt },
        })).token;
        await registerCodexApiKeyGateway(app, {
          ...common, store, config: { credentialsRoot: "/unused" }, taskTokens: tokens,
          getNativeCodexOAuth: async () => authorization,
        });
        url = `/proxy/openai/${credential.id}/v1/responses`;
      } else {
        await registerSubstrateCodexGateway(app, {
          ...common, lane: session ? "session" : undefined,
          authorize: async value => value === token ? {
            authorization, model, taskId: task.id, isActive: async () => true,
            ...(!session && { recordUsage: async () => undefined }),
          } : undefined,
        });
        url = session ? "/internal/substrate/session/model/v1/responses" : "/internal/substrate/model/v1/responses";
      }
      const post = (value = token) => app.inject({
        method: "POST", url, headers: { authorization: `Bearer ${value}` },
        payload: { model, stream: true, taskId: "foreign", usage: { input_tokens: 999 }, input: "private-prompt" },
      });
      const read = async () => (await app.inject({ method: "GET", url: `/api/token-usage/tasks/${usageTaskRef(task)}?taskId=${task.id}` })).json();
      try {
        expect((await post("wrong-token")).statusCode).toBe(401);
        expect(fetcher).not.toHaveBeenCalled();
        expect(await store.listAuditEvents({ taskId: task.id })).toEqual([]);
        expect(await read()).toMatchObject({ retryCount: null, expiredAuthorizationCount: null });
        expect((await post()).statusCode).toBe(200);
        expect((await post()).statusCode).toBe(200);
        const limited = new Date(Date.now() + 120_000).toUTCString();
        next = () => Response.json({ error: { message: "private-denial" } }, {
          status: 429, headers: { "retry-after": limited },
        });
        const attemptsBefore = fetcher.mock.calls.length;
        const rejection = await post();
        expect(rejection.statusCode).toBe(429);
        expect(rejection.headers["retry-after"]).toBe(limited);
        expect(fetcher).toHaveBeenCalledTimes(attemptsBefore + 1);
        expect((await store.getTask(task.id))?.processAfter).toBeUndefined();
        next = () => result("resp_retry");
        expect((await post()).statusCode).toBe(200);
        next = () => Response.json({ id: "resp_missing", status: "incomplete" });
        expect((await post()).statusCode).toBe(200);
        expect((await post()).statusCode).toBe(200);
        const prefix = 'data: {"type":"response.in_progress","response":{"id":"resp_partial","usage":null}}\n\n';
        next = () => new Response(prefix, { headers: { "content-type": "text/event-stream" } });
        expect((await post()).body).toBe(prefix);
        const wire = 'data: {"type":"response.in_progress","response":{"id":"resp_partial","usage":{"input_tokens":8,"output_tokens":1}}}\n\n';
        next = () => new Response(wire, { headers: { "content-type": "text/event-stream" } });
        expect((await post()).body).toBe(wire);
        next = () => { throw new Error("synthetic disconnect"); };
        expect((await post()).statusCode).toBe(502);

        const events = await store.listAuditEvents({ taskId: task.id, actions: ["model_request"] });
        expect(JSON.stringify(events)).not.toMatch(/resp_|private-|foreign|synthetic-upstream|fixture-model/);
        const attempts = modelRequestEvidence(task, events);
        expect(attempts).toHaveLength(6);
        expect(attempts.filter(row => "rateLimitRetryAt" in row)).toEqual([
          expect.objectContaining({ outcome: "rejected", rateLimitRetryAt: new Date(limited).toISOString() }),
        ]);
        expect(attempts.every(attempt => attempt.durationMs >= 0 &&
          attempt.gateway === (docker ? "task_token" : "substrate_actor"))).toBe(true);
        expect(attempts.filter(attempt => attempt.outcome === "processed").map(attempt => attempt.totalTokens))
          .toEqual(expect.arrayContaining([11, 9]));
        expect(attempts.filter(attempt => attempt.totalTokens === null).map(attempt => attempt.outcome).sort())
          .toEqual(["rejected", "unconfirmed", "usage_missing"]);
        expect(await store.listTaskUsageSamples(task.project.id, task.id)).toMatchObject(lane === "docker"
          ? [{ inputTokens: 8, outputTokens: 1, totalTokens: 9 }] : []);

        await store.updateTask(task.id, { status: "RUNNING", startedAt: new Date(1_000).toISOString() });
        expect(await read()).toMatchObject({ requestCount: 6, durationMs: null, resources: { queueSlotHeld: true } });
        expect((await read()).requests).toEqual(expect.arrayContaining([
          expect.objectContaining({ outcome: "rejected", rateLimitRetryAt: new Date(limited).toISOString() }),
        ]));
        const before = Date.now();
        next = () => new Response(null, { status: 429, headers: { "retry-after": "5", "retry-after-ms": "6500" } });
        expect((await post()).statusCode).toBe(429);
        const after = Date.now();
        // A numeric secret echoed by an upstream must be excluded from both
        // the forwarded headers and the time persisted on the receipt.
        authorization.bearer = "87231";
        next = () => new Response(null, { status: 429, headers: { "retry-after": "87231", "retry-after-ms": "invalid" } });
        expect((await post()).headers["retry-after"]).toBeUndefined();
        next = () => new Response(null, { status: 403, headers: { "retry-after": "5" } });
        expect((await post()).statusCode).toBe(403);
        const rejected = modelRequestEvidence(task, await store.listAuditEvents({ taskId: task.id }))
          .filter(row => row.outcome === "rejected");
        expect(rejected).toHaveLength(4);
        expect(rejected.filter(row => row.rateLimitRetryAt === null)).toHaveLength(1);
        expect(rejected.filter(row => !("rateLimitRetryAt" in row))).toHaveLength(1);
        expect(rejected.some(row => row.rateLimitRetryAt && Date.parse(row.rateLimitRetryAt) >= before + 6500 &&
          Date.parse(row.rateLimitRetryAt) <= after + 6500)).toBe(true);
        // Neither a second incoming request, a duplicate response, a rate limit
        // nor a bare 401 proves that the gateway retried or a bearer expired.
        next = () => new Response(null, { status: 401 });
        expect((await post()).statusCode).toBe(401);
        expect(await read()).toMatchObject({ requestCount: 10, retryCount: 0, expiredAuthorizationCount: 0 });

        authorization.refreshAfterUnauthorized = async () => ({ bearer: "refreshed", expiresAt: Date.now() + 60_000 });
        fetcher.mockResolvedValueOnce(new Response(null, { status: 401 }));
        next = () => result("resp_private"); // Same response ID, but the second dispatch actually occurred.
        expect((await post()).statusCode).toBe(200);
        expect(await read()).toMatchObject({ requestCount: 11, retryCount: 1, expiredAuthorizationCount: 0 });
        const missing = await store.listAuditEvents({ taskId: task.id, actions: ["model_request"] });
        expect(modelRequestSummary(task, missing)).toMatchObject({ retryCount: null, expiredAuthorizationCount: null });

        authorization.expiresAt = Date.now() - 1;
        const calls = fetcher.mock.calls.length;
        expect((await post()).statusCode).toBe(200);
        expect(fetcher).toHaveBeenCalledTimes(calls + 1);
        expect(await read()).toMatchObject({ retryCount: 1, expiredAuthorizationCount: 1 });

        authorization.expiresAt = Date.now() + 60_000;
        fetcher.mockImplementationOnce(async () => {
          authorization.expiresAt = Date.now() - 1;
          throw new TypeError("timeout", { cause: Object.assign(new Error(), { code: "UND_ERR_CONNECT_TIMEOUT" }) });
        });
        expect((await post()).statusCode).toBe(200);
        expect(fetcher).toHaveBeenCalledTimes(calls + 3);
        expect(await read()).toMatchObject({ requestCount: 12, retryCount: 2, expiredAuthorizationCount: 2 });
        await store.updateTask(task.id, { status: "CANCELLED", completedAt: new Date(1_200).toISOString() });
        expect(await read()).toMatchObject({
          requestCount: 12, durationMs: 200, resources: { queueSlotHeld: false, runnerReceipt: "unconfirmed" },
        });
        const backend = docker ? "docker" : "substrate";
        await store.createAuditEvent({
          taskId: task.id, projectId: task.project.id, source: "system", action: "execution_receipt",
          result: backend, detail: "a".repeat(64),
        });
        expect(await read()).toMatchObject({ backend, resources: { queueSlotHeld: false, runnerReceipt: "observed" } });
        const gateway = docker ? "task_token" : "substrate_actor";
        await store.recordModelRequest(modelRequestReceipt(task.id, gateway, 1, { result: "unconfirmed" }));
        expect(await read()).toMatchObject({ requestCount: 13, retryCount: null, expiredAuthorizationCount: null });
      } finally { await app.close(); }
    },
  );
});
