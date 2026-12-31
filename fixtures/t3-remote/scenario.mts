import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import Fastify from "fastify";
import { quotaObserver } from "../../apps/server/src/credential-quota.ts";
import { encryptCustomProviderSecret } from "../../apps/server/src/custom-provider.ts";
import { registerGatewayProxy } from "../../apps/server/src/http/gateway-proxy.ts";
import { createProxyTaskTokenService } from "../../apps/server/src/proxy-task-token.ts";
import { InMemoryStore } from "../../apps/server/src/store.ts";
import { observeReviewModelUsage } from "../../apps/server/src/runtime/substrate/review-usage.ts";
import { responseStream } from "../../tests/helpers/codex-responses-fixture.mjs";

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
const usage = new Map<string, number>();
gateway.addHook("onResponse", async (request, reply) => {
  console.log("Project gateway", request.method, reply.statusCode);
});
export async function registerModels(resolve: typeof taskTokens.resolve) {
  await registerGatewayProxy(gateway, {
    store, encryptionKey, taskTokens: { resolve }, observeQuota,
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
      const observed = new Response(sse).body!.pipeThrough(observeReviewModelUsage("strict-sse", async entry => {
        usage.set(entry.responseId, entry.totalTokens);
      }));
      return new Response(observed, { headers: { "content-type": "text/event-stream",
        "x-ratelimit-limit-tokens": String(budget), "x-ratelimit-remaining-tokens": String(budget - spent) } });
    },
  });
}
export { store, encryptionKey, apiKey, projectModel, credentialId, binding, taskTokens, proof,
  prompts, gateway, requests, redact, title };

const redact = (value: string) => value.replace(/[\w=-]{20,}/g, "[redacted]").slice(0, 1250);
const title = "RemoteFixture";

export async function browserScenario(origin: string, pairUrl: string, path: string,
  check: () => Promise<void>, access?: string) {
  assert.ok(pairUrl.startsWith(origin + "/pair#token="));
  const { chromium } = await import(process.env.RUNNER_TEMP + "/browser/node_modules/playwright-core/index.mjs");
  const browser = await chromium.launch({ executablePath: "/usr/bin/google-chrome",
    args: ["--unsafely-treat-insecure-origin-as-secure=" + origin] });
  const page = await browser.newPage();
  page.setDefaultTimeout(45_000);
  if (access) await page.context().addCookies([{ name: "fixture", value: access, url: origin, httpOnly: true }]);
  try {
    await page.goto(pairUrl);
    console.log("T3 browser opened pairing URL");
    await page.getByText(title, { exact: true }).first().click();
    console.log("T3 browser opened project thread");
    await page.getByText(answers[0], { exact: true }).first().waitFor();
    await page.reload();
    await page.getByText(answers[0], { exact: true }).first().waitFor();
    console.log("PASS browser reconnected to existing T3 thread");
    const editor = page.locator('[contenteditable="true"]:visible').last();
    async function send(message: string) {
      await editor.click();
      await page.keyboard.insertText(message);
      await page.keyboard.press("Enter");
    }
    await send(prompts[1]);
    await page.getByText(answers[1], { exact: true }).first().waitFor();
    await check();
    console.log("PASS single-use T3 pairing, initial reply, creationSource=web and matching new response");
    await page.screenshot({ path });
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
  assert.deepEqual([...usage.values()], [15, 15, 15]);
  console.log("PASS Responses usage decoded for three distinct responses, total 45 synthetic tokens");
  await observeQuota.flush(credentialId);
  const quota = (await store.getCredential(credentialId))?.quota;
  assert.equal(quota?.source, "api");
  assert.deepEqual(quota.windows, [{ unit: "tokens", remaining: 0, limit: budget }]);
  console.log("PASS project quota 0/45 after authenticated browser turns");
}
