// Only runs inside the gVisor Actor. Egress supplies its signed identity.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import net from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const address = process.argv[2];
const headers = { authorization: "Bearer egress-placeholder", "content-type": "application/json" };
async function report(stage, data = {}) {
  const res = await fetch(address + "/fixture/" + stage, {
    method: "POST", headers, body: JSON.stringify(data), signal: AbortSignal.timeout(15000),
  });
  assert.equal(res.status, 200);
  return res.json();
}
let stage = "ingress";
const t3 = async (...args) => {
  stage = args.slice(0, 2).join("-");
  return (await promisify(execFile)("t3", args, { timeout: 45000 })).stdout;
};
try {
  // The router targets port 80. Only the listener needs privileges.
  const ingress = net.createServer(client => {
    const local = net.connect(3773, "127.0.0.1");
    local.on("error", () => client.destroy());
    client.on("error", () => local.destroy());
    client.pipe(local).pipe(client);
    client.on("close", () => local.destroy());
  });
  await once(ingress.listen(80, "0.0.0.0"), "listening");
  if (!process.getuid()) {
    process.setgroups([]);
    process.setgid(1000);
    process.setuid(1000);
  }
  assert.equal(process.getuid(), 1000);
  process.chdir("/workspace");
  stage = "bootstrap";
  const { model, base, proof, prompts, title, origin } = await report("bootstrap");
  const key = "egress-placeholder";
  stage = "config";
  const home = process.env.HOME;
  const loggedIn = () => existsSync(home + "/.codex/auth.json");
  assert.ok(!loggedIn() && !process.env.OPENAI_API_KEY && !process.env.CODEX_API_KEY);
  mkdirSync(home + "/.codex", { recursive: true });
  mkdirSync(home + "/.t3/userdata", { recursive: true });
  writeFileSync("workspace-proof.txt", proof);
  const codex = { driver: "codex", config: { customModels: [model] } };
  writeFileSync(home + "/.t3/userdata/settings.json", JSON.stringify({ providerInstances: { codex } }));
  writeFileSync(home + "/.codex/config.toml", [
    'model_provider="ci_agent_custom"', 'model=' + JSON.stringify(model), "disable_response_storage=true",
    "[model_providers.ci_agent_custom]", 'name="Project API"', "base_url=" + JSON.stringify(base),
    'wire_api="responses"', 'env_key="CI_AGENT_TOKEN"', "requires_openai_auth=false",
  ].join("\n"));
  stage = "model-policy";
  const probe = async slug => (await fetch(base + "/responses", { method: "POST", headers,
    body: JSON.stringify({ model: slug, input: "negative probe" }), signal: AbortSignal.timeout(10000) })).status;
  assert.equal(await probe("outside-project"), 403);
  await report("policy");
  stage = "serve";
  const server = spawn("t3", ["serve", "--host", "0.0.0.0", "--port", "3773"], {
    env: { ...process.env, CI_AGENT_TOKEN: key }, stdio: "ignore" });
  for (let i = 0; ; i++) {
    if (await fetch("http://127.0.0.1:3773").then(r => r.ok).catch(() => false)) break;
    assert.ok(i < 160 && server.exitCode === null && !server.signalCode, "T3 startup failed");
    await delay(250);
  }
  await report("serving");
  await t3("project", "add", "/workspace");
  const { threadId } = JSON.parse(await t3("thread", "start", "/workspace", prompts[0], "--provider",
    "codex", "--model", model, "--title", title, "--json"));
  const { credential, id } = JSON.parse(await t3("auth", "pairing", "create", "--json", "--ttl", "3m"));
  assert.ok(credential && id);
  await report("pair", { credential });
  for (;;) {
    const { command } = await report("poll");
    if (command === "check") {
      const { messages } = JSON.parse(await t3("thread", "show", threadId, "--json"));
      const active = JSON.parse(await t3("auth", "pairing", "list", "--json"));
      assert.ok(!loggedIn() && !active.some(link => link.id === id));
      assert.ok(messages.some(m => m.creationSource === "web" && m.text === prompts[1]));
      await report("checked");
    } else if (command === "replay") {
      stage = "replay";
      const status = await probe(model);
      assert.equal(status, 401);
      await report("closed", { status });
      break;
    }
    await delay(400);
  }
} catch (error) {
  await report("failed", { stage, code: String(error.code ?? error.name), signal: error.signal }).catch(() => {});
  process.exitCode = 1;
}
