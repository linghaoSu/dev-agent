import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import Fastify from "fastify";
import { createCredentialScopeGateRunner } from "../../apps/server/src/credential-gate.ts";
import { quotaObserver } from "../../apps/server/src/credential-quota.ts";
import { encryptCustomProviderSecret, loadCustomProvider } from "../../apps/server/src/custom-provider.ts";
import { registerGatewayProxy } from "../../apps/server/src/http/gateway-proxy.ts";
import { providerLaunchForResolved } from "../../apps/server/src/provider-config.ts";
import { createProxyTaskTokenService } from "../../apps/server/src/proxy-task-token.ts";
import { InMemoryStore } from "../../apps/server/src/store.ts";
import { responseStream } from "../../tests/helpers/codex-responses-fixture.mjs";
import { enforceGateDeps } from "../../tests/helpers/enforce-fixture.ts";

const inspect = (field: string) => execFileSync("docker", ["inspect", "-f",
  "{{.NetworkSettings.Networks.poc." + field + "}}", "guest"], { encoding: "utf8" }).trim();
const host = inspect("Gateway");
const origin = "http://" + inspect("IPAddress") + ":3773";
const store = new InMemoryStore();
const encryptionKey = randomBytes(32);
const apiKey = randomUUID();
const baseUrl = "https://synthetic.example.invalid/v1";
const projectModel = "gpt-5.5";
const { id: credentialId } = await store.createCredential({
  method: "openai_responses", label: "Project API", ownerGitlabUserId: 1, ownerUsername: "user-1",
  encryptedMaterial: encryptCustomProviderSecret({ apiKey, baseUrl }, encryptionKey),
});
const binding = await store.createCredentialBinding({
  credentialId, targetKind: "project", targetRef: "123", boundByUserId: 1,
  runnerAgent: "codex", modelMapping: { model: projectModel },
});
const task = await store.createTask({
  trigger: "SLASH_REVIEW", agent: "codex", project: { id: 123, pathWithNamespace: "test/remote" },
  mergeRequest: { iid: 1, title: "Synthetic", sourceBranch: "feature", targetBranch: "main" },
  triggerActor: { gitlabUserId: 7, username: "user-7" }, headSha: "a".repeat(40), payload: {},
});
const gate = createCredentialScopeGateRunner(enforceGateDeps(store, { publicBaseUrl: origin }));
const outcome = await gate({ task, retryCount: 0 });
assert.equal(outcome.kind, "allowed", JSON.stringify(outcome));
const route = outcome.resolution;
assert.equal(route.credentialId, binding.credentialId);
assert.equal(route.modelMapping?.model, projectModel);
console.log("Project 123 resolved", route.method, route.modelMapping.model, "owner 1, session user 7");

const taskTokens = createProxyTaskTokenService(store);
const expires = new Date(Date.now() + 300_000).toISOString();
const session = await store.createSession(task.id, "codex", undefined, expires);
await store.bindSessionUser(task.id, 7, "user-7");
const { token } = await taskTokens.issue({ taskId: task.id, credentialId,
  session: { id: session.id, gitlabUserId: 7, accessTokenExpiresAt: expires } });

const prompts = ["First-" + randomUUID(), "Browser-" + randomUUID()];
const answers = ["Connected-" + randomUUID(), "Confirmed-" + randomUUID()];
const observeQuota = quotaObserver(store);
const gateway = Fastify();
let spent = 0;
let denied = 0;
gateway.addHook("onResponse", async (request, reply) => {
  console.log("Project gateway", request.method, reply.statusCode);
});
await registerGatewayProxy(gateway, {
  store, encryptionKey, taskTokens, observeQuota,
  async fetcher(url, init) {
    assert.ok(String(url) === baseUrl + "/responses");
    assert.ok(new Headers(init?.headers).get("authorization") === "Bearer " + apiKey);
    const { input, model } = await new Response(init?.body).json();
    assert.equal(model, projectModel);
    if (spent === 30) {
      denied++;
      return Response.json({ error: { message: "Synthetic quota exhausted" } }, { status: 429 });
    }
    const index = spent / 15;
    assert.ok(JSON.stringify(input).includes(prompts[index]));
    const sse = responseStream(answers[index], model, randomUUID());
    spent += 15;
    console.log("Synthetic upstream accepted project key, model", model, "spent", spent, "of 30");
    return new Response(sse, { headers: { "content-type": "text/event-stream",
      "x-ratelimit-limit-tokens": "30", "x-ratelimit-remaining-tokens": String(30 - spent) } });
  },
});
const proxyBaseUrl = await gateway.listen({ host, port: 0 });
const { injection, model } = await providerLaunchForResolved({
  proxyBaseUrl, taskProxyToken: token, loadCustomProvider: id => loadCustomProvider(store, id, encryptionKey),
}, { ...route, agent: "codex" });
assert.ok(!JSON.stringify(injection).includes(apiKey) && injection.env.OPENAI_API_KEY === token);
assert.equal(model, projectModel);

// T3 starts codex app-server itself. Use its dedicated provider env key without a ChatGPT login.
const config = injection.codexConfigOverrides.map(line => {
  const [key, value] = line.split("=");
  if (key.endsWith(".requires_openai_auth")) return key.replace("requires_openai_auth", "env_key") + '="CI_AGENT_TOKEN"';
  return key + "=" + (value === "true" ? value : JSON.stringify(value));
}).join("\n");
execFileSync("docker", ["exec", "-i", "guest", "sh", "-ec",
  'umask 077; mkdir -p ~/.codex; read -r key; echo "$key" > ~/.session; cat > ~/.codex/config.toml; test ! -f ~/.codex/auth.json'],
  { input: token + "\n" + config });
const docker = promisify(execFile);
const redact = (value: string) => value.replace(/[\w=-]{20,}/g, "[redacted]").slice(0, 1250);
const t3 = async (...args: string[]) => {
  console.log("T3", ...args.slice(0, 2));
  try {
    return (await docker("docker", ["exec", "guest", "t3", ...args], { timeout: 70_000 })).stdout;
  } catch (error) {
    throw new Error(redact(error.stderr + error.stdout));
  }
};
await docker("docker", ["exec", "-d", "guest", "sh", "-c",
  'export CI_AGENT_TOKEN=$(cat ~/.session); rm ~/.session; exec t3 serve --host 0.0.0.0 --port 3773 > /tmp/t3.log 2>&1']);
for (let i = 0; ; i++) {
  if (await fetch(origin).then(r => r.ok).catch(() => false)) break;
  if (i === 60) throw new Error("T3 server unavailable " + redact((await docker("docker",
    ["exec", "guest", "tail", "-20", "/tmp/t3.log"])).stdout));
  await sleep(500);
}
console.log("T3 ready on isolated guest, blank Codex home");
await t3("project", "add", "/workspace");
const title = "RemoteFixture";
const result = await t3("thread", "start", "/workspace", prompts[0], "--provider", "codex", "--model", model,
  "--title", title, "--wait", "--json");
assert.ok(result.includes(answers[0]), "Missing first response");
const { pairUrl } = JSON.parse(await t3("auth", "pairing", "create", "--json", "--base-url", origin));
assert.ok(pairUrl.startsWith(origin + "/pair#token="));
const { chromium } = await import(process.env.RUNNER_TEMP + "/browser/node_modules/playwright-core/index.mjs");
const browser = await chromium.launch({ executablePath: "/usr/bin/google-chrome",
  args: ["--unsafely-treat-insecure-origin-as-secure=" + origin] });
const page = await browser.newPage();
page.setDefaultTimeout(20_000);
try {
  await page.goto(pairUrl);
  await page.getByText(title, { exact: true }).first().click();
  await page.getByText(answers[0], { exact: true }).first().waitFor();
  const editor = page.locator('[contenteditable="true"]:visible').last();
  await editor.click();
  await page.keyboard.insertText(prompts[1]);
  await page.keyboard.press("Enter");
  await page.getByText(answers[1], { exact: true }).first().waitFor();
  console.log("PASS fresh T3 Web paired, read first reply, sent its own nonce and received the second reply");
} catch (error) {
  const visible = await page.locator("body").innerText();
  console.log(visible.replace(/[\w=-]{20,}/g, "[redacted]").slice(0, 900));
  throw new Error(String(error).split("\n")[0].replace(/[\w=-]{20,}/g, "[redacted]"));
} finally {
  await browser.close();
}
assert.equal(spent, 30);
await observeQuota.flush(credentialId);
const quota = (await store.getCredential(credentialId))?.quota;
assert.equal(quota?.source, "api");
assert.deepEqual(quota.windows, [{ unit: "tokens", remaining: 0, limit: 30 }]);
const post = () => gateway.inject({ method: "POST", url: "/proxy/gateway/" + credentialId + "/v1/responses",
  headers: { authorization: "Bearer " + token }, payload: { model, input: "probe" } });
assert.equal((await post()).statusCode, 429);
await store.closeSession(task.id);
assert.equal((await post()).statusCode, 401);
assert.equal(denied, 1);
await docker("docker", ["exec", "guest", "sh", "-ec", "test ! -f ~/.codex/auth.json"]);
console.log("PASS project credential quota observed 0/30, exhausted 429, closed session 401, no Codex auth.json");
await gateway.close();
