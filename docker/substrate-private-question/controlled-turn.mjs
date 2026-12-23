import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { privateTurnControl } from "./active-turn.mjs";

const input = text => [{ type: "text", text, text_elements: [] }];
const invalid = () => new Error("private_turn_unavailable");

async function bounded(stream, max = 1024 * 1024) {
  const chunks = [];
  for await (const chunk of stream) {
    max -= chunk.length;
    if (max < 0) throw invalid();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// The native executable has only a private loopback provider. Do not forward
// native headers, transcript, tools, reasoning, or arbitrary model arguments.
export async function runControlledTurn(binding, send, outer, executable = "/usr/local/bin/codex", cwd = "/workspace") {
  if (binding.control !== "steer-v1" || binding.method !== "oauth" || binding.model !== "gpt-6.2-sol") throw invalid();
  outer.throwIfAborted();
  const stop = new AbortController();
  const signal = AbortSignal.any([outer, stop.signal]);
  const { promise: finished, resolve, reject } = Promise.withResolvers();
  void finished.catch(() => {});
  const pending = new Map();
  let child, threadId, turnId, control, answer, nextModel;
  let serial = 0, applied = 0, requested = false, acknowledged = 0;
  const fail = () => {
    reject(invalid());
    for (const waiter of pending.values()) waiter.reject(invalid());
    pending.clear();
    stop.abort();
  };
  const first = Promise.withResolvers();
  const relay = createServer((req, res) => {
    void (async () => {
      if (req.method !== "POST" || req.url !== "/v1/responses" || req.headers["content-encoding"]) throw invalid();
      const body = JSON.parse((await bounded(req)).toString());
      if (body.model !== binding.model || body.stream !== true || body.store !== false ||
          !Array.isArray(body.tools) || body.tools.length || !Array.isArray(body.input)) throw invalid();
      let remote, guided;
      if (!requested) {
        const users = body.input.filter(item => item.role === "user");
        if (users.length !== 1 || users[0].content.length !== 1 ||
            users[0].content[0].text !== binding.prompt) throw invalid();
        requested = true;
        const initial = send("responses", { model: binding.model, input: binding.prompt, store: false }, signal);
        first.resolve();
        remote = await initial;
      } else {
        const next = nextModel;
        nextModel = undefined;
        if (!next || !body.input.some(item => item.role === "user" &&
            item.content?.some(part => part.type === "input_text" && part.text === next.text))) throw invalid();
        await Promise.race([next.ready, finished]);
        signal.throwIfAborted();
        remote = await send("direction", { op: "model", ...next.scope }, signal);
        guided = next.scope.sequence;
      }
      if (remote.status !== 200 || !remote.headers.get("content-type")?.startsWith("text/event-stream")) throw invalid();
      const wire = await bounded(remote.body);
      signal.throwIfAborted();
      if (!wire.length || res.destroyed) throw invalid();
      if (guided) {
        // A delayed agentMessage from the original response can arrive after
        // confirm. Only a new message after this delivery may finish the turn.
        answer = undefined;
        applied = guided;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" }).end(wire);
    })().catch(() => { res.destroy(); fail(); });
  });
  const home = await mkdtemp("/tmp/ci-agent-turn-");
  try {
    signal.addEventListener("abort", fail, { once: true });
    signal.throwIfAborted();
    await once(relay.listen(0, "127.0.0.1"), "listening", { signal });
    const catalog = fileURLToPath(new URL("./model-catalog.json", import.meta.url));
    const provider = "private_evidence";
    await writeFile(home + "/config.toml", [
      "model_catalog_json=" + JSON.stringify(catalog), "model_provider=" + JSON.stringify(provider),
      "check_for_update_on_startup=false", "include_environment_context=false", 'web_search="disabled"',
      "tools.update_plan.enabled=false", "tools.experimental_request_user_input.enabled=false",
      "agents.enabled=false", "features.code_mode=false", "features.goals=false", "features.shell_snapshot=false",
      "[model_providers.private_evidence]", 'name="Private evidence"', 'wire_api="responses"',
      'base_url="http://127.0.0.1:' + relay.address().port + '/v1"', 'env_key="CODEX_API_KEY"',
      "requires_openai_auth=false", "supports_websockets=false", "request_max_retries=0", "stream_max_retries=0",
    ].join("\n"), { mode: 0o600 });
    const disabled = ["multi_agent", "multi_agent_v2", "plugins", "remote_plugin", "apps", "shell_tool",
      "unified_exec", "view_image", "image_generation", "skill_mcp_dependency_install", "in_app_browser"];
    child = spawn(executable, ["app-server", "--stdio", ...disabled.flatMap(name => ["--disable", name])],
      { cwd, signal, killSignal: "SIGKILL", stdio: ["pipe", "pipe", "ignore"],
        env: { HOME: home, CODEX_HOME: home, CODEX_API_KEY: "private-loopback", PATH: "/usr/local/bin:/usr/bin:/bin", LANG: "C.UTF-8" } });
    child.on("error", fail).on("exit", fail);
    child.stdin.on("error", fail);
    const lines = createInterface({ input: child.stdout });
    let budget = 4 * 1024 * 1024;
    lines.on("line", line => {
      try {
        budget -= Buffer.byteLength(line);
        if (budget < 0) throw invalid();
        const frame = JSON.parse(line);
        if (frame.id !== undefined) {
          const waiter = pending.get(frame.id);
          if (!waiter || frame.method || frame.error) throw invalid();
          pending.delete(frame.id);
          return waiter.resolve(frame);
        }
        if (frame.method === "turn/started" && turnId && frame.params.turn.id !== turnId) throw invalid();
        if (frame.method === "item/completed" && frame.params.item.type === "agentMessage") {
          if (frame.params.threadId !== threadId || frame.params.turnId !== turnId) throw invalid();
          answer = frame.params.item.text;
        }
        if (frame.method === "turn/completed") {
          control?.close();
          if (!requested || frame.params.threadId !== threadId || frame.params.turn.id !== turnId ||
              frame.params.turn.status !== "completed" || nextModel || applied !== acknowledged ||
              typeof answer !== "string" || !answer.trim() || answer.length > 24000) throw invalid();
          resolve({ answer: answer.trim(), ...(applied ? { applied } : {}) });
        }
      } catch { fail(); }
    });
    const rpc = (method, params) => {
      signal.throwIfAborted();
      const waiter = Promise.withResolvers();
      pending.set(++serial, waiter);
      child.stdin.write(JSON.stringify({ id: serial, method, params }) + "\n");
      return waiter.promise;
    };
    await rpc("initialize", { clientInfo: { name: "private_actor", version: "1" } });
    child.stdin.write(JSON.stringify({ method: "initialized", params: {} }) + "\n");
    threadId = (await rpc("thread/start", { cwd, model: binding.model, modelProvider: provider,
      approvalPolicy: "never", sandbox: "danger-full-access", ephemeral: true })).result.thread.id;
    turnId = (await rpc("turn/start", { threadId, input: input(binding.prompt) })).result.turn.id;
    control = privateTurnControl({ ...binding, threadId, turnId }, rpc, signal);
    const poll = async () => {
      await Promise.race([first.promise, finished]);
      while (acknowledged < 4) {
        await delay(500, undefined, { signal });
        if (applied !== acknowledged) continue;
        const scope = { inputSha256: binding.inputSha256, sequence: acknowledged + 1 };
        const status = await send("direction", { op: "poll", ...scope }, signal);
        if (status.status === 204 || status.status === 409) continue;
        if (status.status !== 200) throw invalid();
        const { ticket } = JSON.parse((await bounded(status.body, 1024)).toString());
        if (typeof ticket !== "string" || !ticket) throw invalid();
        const claim = { ...scope, ticket };
        const response = await send("direction", { op: "take", ...claim }, signal);
        if (response.status !== 200) throw invalid();
        const command = JSON.parse((await bounded(response.body, 32 * 1024)).toString());
        if (command.kind !== "steer") throw invalid();
        const confirmed = Promise.withResolvers();
        nextModel = { scope: claim, text: command.text, ready: confirmed.promise };
        await control.apply(command);
        const ack = await send("direction", { op: "confirm", ...claim }, signal);
        if (ack.status !== 204) throw invalid();
        acknowledged = scope.sequence;
        answer = undefined;
        confirmed.resolve();
      }
    };
    void poll().catch(fail);
    return await finished;
  } finally {
    control?.close();
    stop.abort();
    relay.close();
    relay.closeAllConnections();
    await rm(home, { recursive: true, force: true });
  }
}
