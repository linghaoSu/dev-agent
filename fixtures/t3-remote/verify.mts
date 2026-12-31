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
const proof = randomUUID();
execFileSync("docker", ["exec", "-i", "guest", "sh", "-ec", "cat > workspace-proof.txt"], { input: proof });
const prompts = ["Start the project session " + randomUUID(), "Read workspace-proof.txt " + randomUUID()];
const answers = ["Connected to the synthetic workspace " + randomUUID(), "Remote file contained " + proof];
const overBudget = "Try again " + randomUUID();
const budget = 45;
function requestFile() {
  const item = { type: "function_call", id: "fc_read", name: "exec_command", call_id: "call_read",
    arguments: JSON.stringify({ cmd: "cat workspace-proof.txt" }), status: "completed" };
  const response = { id: "resp_read", object: "response", status: "completed", model: projectModel, output: [item],
    usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } };
  return [
    { type: "response.created", response: { ...response, output: [] } },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response },
  ].map(event => "event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n").join("");
}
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
    if (spent === budget) {
      if (text.includes(overBudget)) rejectedTurn = true;
      console.log("Synthetic upstream rejected", text.includes(overBudget) ? "over-budget browser turn" : "additional request");
      return Response.json({ error: { message: "Synthetic quota exhausted" } }, { status: 429 });
    }
    if (spent === 30) {
      const output = input.find(item => item.type === "function_call_output" && item.call_id === "call_read");
      assert.ok(output && JSON.stringify(output.output).includes(proof), "Missing remote file result");
      console.log("PASS Codex exec_command returned the random value from the guest workspace");
    } else {
      assert.ok(text.includes(prompts[spent / 15]));
    }
    const sse = spent === 15 ? requestFile() : responseStream(answers[spent === 0 ? 0 : 1], model, randomUUID());
    spent += 15;
    console.log("Synthetic upstream accepted project key, model", model, "spent", spent, "of", budget);
    return new Response(sse, { headers: { "content-type": "text/event-stream",
      "x-ratelimit-limit-tokens": String(budget), "x-ratelimit-remaining-tokens": String(budget - spent) } });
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
const t3 = async (...args: string[]) => {
  console.log("T3", ...args.slice(0, 2));
  try {
    return (await docker("docker", ["exec", "guest", "t3", ...args], { timeout: 25_000 })).stdout;
  } catch (error) {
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
    // The CLI rejects a project model absent from T3's provider catalog before Codex can contact the gateway.
    const codex = { driver: "codex", config: { customModels: [model] } };
    execFileSync("docker", ["exec", "-i", "guest", "sh", "-ec",
      "mkdir -p ~/.t3/userdata; cat > ~/.t3/userdata/settings.json"],
      { input: JSON.stringify({ providerInstances: { codex } }) });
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
  assert.ok(i < 60, "T3 server unavailable");
  await sleep(500);
}
console.log("T3 ready on isolated guest, blank Codex home");
await t3("project", "add", "/workspace");
const title = "RemoteFixture";
const { threadId } = JSON.parse(await t3("thread", "start", "/workspace", prompts[0], "--provider", "codex",
  "--model", model, "--title", title, "--json"));
const { pairUrl, id: pairId } = JSON.parse(await t3("auth", "pairing", "create", "--json", "--base-url", origin));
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
  const active = JSON.parse(await t3("auth", "pairing", "list", "--json"));
  assert.ok(pairId && !active.some(link => link.id === pairId));
  console.log("PASS single-use T3 pairing, initial reply, creationSource=web and matching new response");
  await page.screenshot({ path: "t3-remote.png" });
  await send(overBudget);
  for (let i = 0; !rejectedTurn; i++) {
    assert.ok(i < 80, "No over-budget browser turn reached the gateway");
    await sleep(250);
  }
} catch (error) {
  const visible = await page.locator("body").innerText();
  console.log(redact(visible));
  throw new Error(redact(String(error).split("\n")[0]));
} finally {
  await browser.close();
}
assert.equal(spent, budget);
await observeQuota.flush(credentialId);
const quota = (await store.getCredential(credentialId))?.quota;
assert.equal(quota?.source, "api");
assert.deepEqual(quota.windows, [{ unit: "tokens", remaining: 0, limit: budget }]);
const post = () => gateway.inject({ method: "POST", url: "/proxy/gateway/" + credentialId + "/v1/responses",
  headers: { authorization: "Bearer " + token }, payload: { model, input: "probe" } });
assert.equal((await post()).statusCode, 429);
await docker("docker", ["exec", "guest", "sh", "-ec", "test ! -f ~/.codex/auth.json"]);
await sessions.close(task.id);
const beforeReplay = requests;
assert.equal((await post()).statusCode, 401);
assert.equal(requests, beforeReplay);
console.log("PASS project credential quota observed 0/45, exhausted 429, closed session 401, no Codex auth.json");
await gateway.close();
