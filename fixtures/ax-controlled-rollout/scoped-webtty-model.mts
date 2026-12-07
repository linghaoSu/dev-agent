import assert from "node:assert/strict";
import { COPILOT_API_BASE } from "../../apps/server/src/provider-auth.ts";
import { copilotModelsForAgent } from "../../apps/server/src/provider-config.ts";
import { fixtureToolStream, stream } from "./native-wire.mjs";

export const rotatedModelRequest = "WEBTTY_SCOPED_OAUTH_REQUEST";
export const rotatedModelReply = "WEBTTY_SCOPED_OAUTH_REPLY";
export const syntheticGithubIdentity = "fixture-webtty-github-scope";
const bearer = "fixture-webtty-copilot-bearer";
const gitCall = "call_fixture_oauth_git";
const gitOutput = "AX_GIT_OPERATION_COMPLETED";

export function scopedWebttyModel() {
  let requests = 0, completed = 0;
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const auth = new Headers(init?.headers).get("authorization");
    if (url.href === "https://api.github.com/copilot_internal/v2/token") {
      assert(auth === `token ${syntheticGithubIdentity}`, "Fixture received a different GitHub identity");
      return Response.json({ token: bearer, expires_at: Math.floor(Date.now() / 1000) + 1800 });
    }
    assert.equal(url.origin, COPILOT_API_BASE);
    assert(auth === `Bearer ${bearer}`, "Fixture received a different upstream Copilot bearer");
    if (url.pathname === "/models") return Response.json({ data: copilotModelsForAgent("codex")
      .map(id => ({ id, supported_endpoints: ["/responses"] })) });
    assert(["/responses", "/v1/responses"].includes(url.pathname) && init?.method === "POST");
    const text = await new Response(init.body).text();
    const decoded = JSON.parse(text);
    assert(typeof decoded.model === "string");
    requests++;
    if (text.includes(gitCall) && text.includes(gitOutput)) {
      completed++;
      return new Response(stream(rotatedModelReply, decoded.model), { headers: { "content-type": "text/event-stream" } });
    }
    assert(text.includes(rotatedModelRequest), "Unrelated request reached the hosted synthetic model");
    const command = "git fetch origin HEAD && git push origin HEAD:refs/heads/session-oauth-proof && printf 'AX_GIT_OPERATION_COMPLETED\\n'";
    return new Response(fixtureToolStream(command, gitCall, decoded.model), { headers: { "content-type": "text/event-stream" } });
  };
  return { fetcher, counts: () => ({ requests, completed }) };
}
