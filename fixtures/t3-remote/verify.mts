import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { EventEmitter } from "node:events";
import { InteractiveProcess } from "../../packages/runner/src/docker-runner.ts";
import { loadConfig } from "../../apps/server/src/config.ts";
import { createCustomCredentialDelivery, createCredentialDeliveryRegistry } from "../../apps/server/src/credential-delivery.ts";
import Fastify from "fastify";
import { createCredentialScopeGateRunner } from "../../apps/server/src/credential-gate.ts";
import { quotaObserver } from "../../apps/server/src/credential-quota.ts";
import { encryptCustomProviderSecret } from "../../apps/server/src/custom-provider.ts";
import { registerGatewayProxy } from "../../apps/server/src/http/gateway-proxy.ts";
import { SessionManager } from "../../apps/server/src/session.ts";
import { createProxyTaskTokenService } from "../../apps/server/src/proxy-task-token.ts";
import { InMemoryStore } from "../../apps/server/src/store.ts";
import { responseStream } from "../../tests/helpers/codex-responses-fixture.mjs";
import { enforceGateDeps } from "../../tests/helpers/enforce-fixture.ts";

const inspect = (field: string) => execFileSync("docker", ["inspect", "-f",
  "{{.NetworkSettings.Networks.poc." + field + "}}", "guest"], { encoding: "utf8" }).trim();
const host = execFileSync("docker", ["network", "inspect", "-f", "{{(index .IPAM.Config 0).Gateway}}", "poc"],
  { encoding: "utf8" }).trim();
assert.ok(host);
const origin = "http://" + inspect("IPAddress") + ":3773";
const store = new InMemoryStore();
const encryptionKey = randomBytes(32);
const apiKey = randomUUID();
const baseUrl = "https://synthetic.example.invalid/v1";
const projectModel = "gpt-5.4-mini";
const { id: credentialId } = await store.createCredential({
  method: "openai_responses", label: "Project API", ownerGitlabUserId: 1, ownerUsername: "user-1",
  encryptedMaterial: encryptCustomProviderSecret({ apiKey, baseUrl }, encryptionKey),
});
const binding = await store.createCredentialBinding({
  credentialId, targetKind: "project", targetRef: "123", boundByUserId: 1,
  runnerAgent: "codex", modelMapping: { model: projectModel },
});
const taskTokens = createProxyTaskTokenService(store);
const prompts = ["Start the project session " + randomUUID(), "Check my project model " + randomUUID()];
const answers = ["Connected to the synthetic workspace " + randomUUID(), "Project model " + projectModel + " confirmed " + randomUUID()];
const overBudget = "Try again " + randomUUID();
const observeQuota = quotaObserver(store);
const gateway = Fastify();
let spent = 0;
let rejectedTurn = false;
let requests = 0;
gateway.addHook("onResponse", async (request, reply) => {
  console.log("Project gateway", request.method, reply.statusCode);
});
await registerGatewayProxy(gateway, {
  store, encryptionKey, taskTokens, observeQuota,
  async fetcher(url, init) {
    requests++;
    assert.ok(String(url) === baseUrl + "/responses");
    assert.ok(new Headers(init?.headers).get("authorization") === "Bearer " + apiKey);
    const { input, model } = await new Response(init?.body).json();
    assert.equal(model, projectModel);
    const text = JSON.stringify(input);
    if (spent === 30) {
      if (text.includes(overBudget)) rejectedTurn = true;
      console.log("Synthetic upstream rejected", text.includes(overBudget) ? "over-budget browser turn" : "additional request");
      return Response.json({ error: { message: "Synthetic quota exhausted" } }, { status: 429 });
    }
    const index = spent / 15;
    assert.ok(text.includes(prompts[index]));
    const sse = responseStream(answers[index], model, randomUUID());
    spent += 15;
    console.log("Synthetic upstream accepted project key, model", model, "spent", spent, "of 30");
    return new Response(sse, { headers: { "content-type": "text/event-stream",
      "x-ratelimit-limit-tokens": "30", "x-ratelimit-remaining-tokens": String(30 - spent) } });
  },
});
const proxyBaseUrl = await gateway.listen({ host, port: 0 });
const docker = promisify(execFile);
const redact = (value: string) => value.replace(/[\w=-]{20,}/g, "[redacted]").slice(0, 1250);
const endpoint = proxyBaseUrl + "/proxy/gateway/" + credentialId + "/v1/responses";
const probe = await docker("docker", ["exec", "guest", "node", "-e",
  'fetch(process.argv[1], { method: "POST" }).then(r => console.log(r.status))', endpoint]);
assert.equal(probe.stdout.trim(), "401");
console.log("Guest can reach the project gateway. No credential returns 401");
async function diagnostics() {
  const { stdout } = await docker("docker", ["exec", "guest", "sh", "-c",
    "ps -eo comm | sort | uniq -c; tail -10 /tmp/t3.log; tail -4 ~/.codex/log/codex-tui.log || true"]);
  console.log(redact(stdout.slice(-1800)));
}
const t3 = async (...args: string[]) => {
  console.log("T3", ...args.slice(0, 2));
  try {
    return (await docker("docker", ["exec", "guest", "t3", ...args], { timeout: 25_000 })).stdout;
  } catch (error) {
    await diagnostics();
    throw new Error(redact([error.code, error.signal, error.stderr, error.stdout].join(" ")));
  }
};
const config = loadConfig({
  PUBLIC_BASE_URL: proxyBaseUrl, GITLAB_URL: "https://gitlab.example.invalid",
  GITLAB_OAUTH_CLIENT_ID: "fixture", GITLAB_OAUTH_CLIENT_SECRET: randomUUID(),
  GITLAB_USER_TOKEN_ENCRYPTION_KEY: encryptionKey.toString("base64"),
});
const gate = createCredentialScopeGateRunner(enforceGateDeps(store, config));
const delivery = createCustomCredentialDelivery({ tokens: taskTokens, config });
const user = { id: 7, username: "user-7", scopes: ["api", "write_repository"],
  accessToken: randomUUID(), accessTokenExpiresAt: new Date(Date.now() + 300_000).toISOString() };
const model = binding.modelMapping!.model!;
let token = "";
const sessions = new SessionManager(store, config, {
  startInteractive({ command, env }) {
    assert.ok(command && env?.OPENAI_API_KEY && !JSON.stringify([env, command]).includes(apiKey));
    token = env.OPENAI_API_KEY;
    const overrides = command.filter((_, i) => command[i - 1] === "-c");
    assert.ok(overrides.includes("model=" + model));
    // T3 owns app-server startup. Give Codex a dedicated provider env key instead of a user login.
    const toml = overrides.map(line => {
      const [key, value] = line.split("=");
      if (key.endsWith(".requires_openai_auth")) return key.replace("requires_openai_auth", "env_key") + '="CI_AGENT_TOKEN"';
      return key + "=" + (value === "true" ? value : JSON.stringify(value));
    }).join("\n");
    execFileSync("docker", ["exec", "-i", "guest", "sh", "-ec",
      'umask 077; mkdir -p ~/.codex; test ! -f ~/.codex/auth.json; cat > ~/.codex/config.toml'], { input: toml });
    const server = spawn("docker", ["exec", "-i", "guest", "sh", "-ec",
      'read -r CI_AGENT_TOKEN; export CI_AGENT_TOKEN; exec t3 serve --host 0.0.0.0 --port 3773 > /tmp/t3.log 2>&1']);
    server.stdin.write(token + "\n");
    return new InteractiveProcess(server, async () => { await docker("docker", ["kill", "guest"]); });
  },
}, undefined, undefined, gate, delivery, createCredentialDeliveryRegistry([delivery]));

let checkedSubstrate = false;
sessions.installSubstrateSessions({
  acceptsProject: id => id === 123, acceptsTask: () => true, close: async () => {},
  async start(_task, _opening, _user, _signal, grant) {
    checkedSubstrate = true;
    await grant();
    throw new Error("Substrate accepted custom credentials. Exercise the guest before declaring support.");
  },
});

async function attach(substrate: boolean) {
  const workspace = { workspacePath: "/workspace", containerId: "guest" };
  const source = await store.createTask({
    trigger: "SLASH_REVIEW", agent: "codex", project: { id: 123, pathWithNamespace: "test/remote" },
    mergeRequest: { iid: 1, title: "Synthetic", sourceBranch: "feature", targetBranch: "main" },
    headSha: "a".repeat(40), ...(substrate ? {} : workspace),
    payload: { ...(substrate ? { runnerSubstrateReview: true } : { runnerRoute: "docker" }),
      providerResolved: { actual: "custom", model, credentialId } },
  });
  const task = await store.updateTask(source.id, { status: "COMPLETED", startedAt: new Date().toISOString() });
  if (!substrate) await store.upsertMergeRequestLifecycle({ projectId: 123, mergeRequestIid: 1,
    status: "OPEN", generation: 1, headSha: task.headSha, ...workspace });
  const closed: unknown[][] = [];
  const socket = Object.assign(new EventEmitter(), {
    send() {}, close(code?: number, reason?: string) { closed.push([code, reason]); },
  });
  await sessions.open(task, user);
  await sessions.attach(task.id, user, socket);
  if (substrate) {
    assert.ok(checkedSubstrate);
    assert.deepEqual(closed, [[4409, "custom_gateway_token_issue_failed"]]);
    await sessions.close(task.id);
    console.log("Substrate SessionManager rejected project Responses grant (4409), no guest boot");
  } else {
    assert.deepEqual(closed, []);
    const session = await store.getSession(task.id);
    assert.equal(session?.gitlabUserId, user.id);
    assert.deepEqual(await taskTokens.resolve(token), { credentialId, taskId: task.id, sessionId: session.id });
    console.log("Docker SessionManager issued session token for project 123, owner 1, user 7, model", model);
  }
  return task;
}
await attach(true);
const task = await attach(false);
for (let i = 0; ; i++) {
  if (await fetch(origin).then(r => r.ok).catch(() => false)) break;
  if (i === 60) throw new Error("T3 server unavailable " + redact((await docker("docker",
    ["exec", "guest", "tail", "-20", "/tmp/t3.log"])).stdout));
  await sleep(500);
}
console.log("T3 ready on isolated guest, blank Codex home");
await t3("project", "add", "/workspace");
const title = "RemoteFixture";
const { threadId } = JSON.parse(await t3("thread", "start", "/workspace", prompts[0], "--provider", "codex",
  "--model", model, "--title", title, "--json"));
const { pairUrl } = JSON.parse(await t3("auth", "pairing", "create", "--json", "--base-url", origin));
assert.ok(pairUrl.startsWith(origin + "/pair#token="));
const { chromium } = await import(process.env.RUNNER_TEMP + "/browser/node_modules/playwright-core/index.mjs");
const browser = await chromium.launch({ executablePath: "/usr/bin/google-chrome",
  args: ["--unsafely-treat-insecure-origin-as-secure=" + origin] });
const page = await browser.newPage();
page.setDefaultTimeout(20_000);
try {
  await page.goto(pairUrl);
  console.log("T3 browser opened pairing URL");
  await page.getByText(title, { exact: true }).first().click();
  console.log("T3 browser opened project thread");
  await page.getByText(answers[0], { exact: true }).first().waitFor();
  const editor = page.locator('[contenteditable="true"]:visible').last();
  async function send(message: string) {
    await editor.click();
    await page.keyboard.insertText(message);
    await page.keyboard.press("Enter");
  }
  await send(prompts[1]);
  await page.getByText(answers[1], { exact: true }).first().waitFor();
  const { messages } = JSON.parse(await t3("thread", "show", threadId, "--json"));
  assert.ok(messages.some(m => m.creationSource === "web" && m.text === prompts[1]));
  assert.deepEqual(JSON.parse(await t3("auth", "pairing", "list", "--json")), []);
  console.log("PASS single-use T3 pairing, initial reply, creationSource=web and matching new response");
  await page.screenshot({ path: "t3-remote.png" });
  await send(overBudget);
  for (let i = 0; !rejectedTurn; i++) {
    assert.ok(i < 80, "No over-budget browser turn reached the gateway");
    await sleep(250);
  }
} catch (error) {
  await diagnostics();
  const visible = await page.locator("body").innerText();
  console.log(redact(visible));
  throw new Error(redact(String(error).split("\n")[0]));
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
await docker("docker", ["exec", "guest", "sh", "-ec", "test ! -f ~/.codex/auth.json"]);
await sessions.close(task.id);
const beforeReplay = requests;
assert.equal((await post()).statusCode, 401);
assert.equal(requests, beforeReplay);
console.log("PASS project credential quota observed 0/30, exhausted 429, closed session 401, no Codex auth.json");
await gateway.close();
