import assert from "node:assert/strict";
import { createServer } from "node:https";

const model = "gemini-3.8-flash-high";
export const plan = "# Sum plan\n\nInspect sum.js and change the subtraction to addition.";

// Only the Google endpoints are simulated here. The Actor has its own credential intake.
export function googleFixture(tls, claim) {
  const state = { refreshes: 0, rejectRefresh: false, denied: 0, claims: 0, reads: 0 };
  const server = createServer(tls, async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const path = req.url.split("?")[0];
    let reply = {};
    if (path === "/internal/substrate/claude/agy/auth") {
      assert.equal(req.headers.host, "gateway.example.test");
      assert.equal(req.headers.authorization, "Bearer substrate-egress-placeholder");
      state.claims++;
      reply = claim();
    } else if (path === "/token") {
      if (new URLSearchParams(body).get("refresh_token") === "fixture-refresh") state.refreshes++;
      if (state.rejectRefresh) state.denied++;
      res.statusCode = state.rejectRefresh ? 400 : 200;
      reply = state.rejectRefresh ? { error: "invalid_grant" } : {
        access_token: "fixture-access", refresh_token: "fixture-refresh", token_type: "Bearer", expires_in: 3600,
      };
    } else if (path.endsWith("/userinfo")) {
      reply = { id: "12345", sub: "12345", email: "agy@example.test", verified_email: true };
    } else if (path.endsWith(":loadCodeAssist")) {
      reply = { cloudaicompanionProject: "example-project", currentTier: { id: "free-tier", name: "Free" },
        paidTier: { id: "premium", name: "Standard" }, isGcpTos: true };
    } else if (path.endsWith(":fetchAvailableModels")) {
      reply = { models: { [model]: { displayName: "Gemini 3.8 Flash", model: 1 } }, defaultAgentModelId: model,
        agentModelSorts: [{ displayName: "Models", groups: [{ displayName: "Default", modelIds: [model] }] }] };
    } else if (path.endsWith(":streamGenerateContent")) {
      if (state.rejectRefresh) {
        state.denied++;
        res.writeHead(401, { "content-type": "application/json" });
        return res.end(JSON.stringify({ error: { code: 401, status: "UNAUTHENTICATED", message: "fixture-access" } }));
      }
      assert.equal(req.headers.host, "daily-cloudcode-pa.googleapis.com");
      assert.equal(req.headers.authorization, "Bearer fixture-access");
      const payload = JSON.parse(body);
      assert.equal(payload.model, model);
      const read = payload.request.contents.flatMap(turn => turn.parts).findLast(part => part.functionResponse)?.functionResponse;
      if (read) {
        assert.equal(read.name, "read_file");
        assert.ifError(read.response.error);
        assert.match(JSON.stringify(read.response), /a - b/);
        state.reads++;
      }
      const part = read ? { text: plan } : { functionCall: { name: "read_file", args: { Path: "/workspace/sum.js" } } };
      const usageMetadata = read
        ? { promptTokenCount: 151, cachedContentTokenCount: 17, candidatesTokenCount: 29, thoughtsTokenCount: 11, totalTokenCount: 191 }
        : { promptTokenCount: 101, cachedContentTokenCount: 7, candidatesTokenCount: 13, thoughtsTokenCount: 5, totalTokenCount: 119 };
      const response = { candidates: [{ content: { role: "model", parts: [part] }, finishReason: "STOP", index: 0 }], usageMetadata };
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end("data: " + JSON.stringify({ response }) + "\n\n");
      return;
    }
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(reply));
  });
  return { server, state };
}
