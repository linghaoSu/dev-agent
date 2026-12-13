import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { buildCodexEvidenceCommand } from "./codex-evidence.mjs";

const wireLimit = 1024 * 1024;
const workspace = "/workspace";

export async function readBounded(stream, limit = wireLimit) {
  if (!stream) throw new Error();
  const chunks = [];
  let bytes = 0;
  for await (const chunk of stream) {
    bytes += chunk.length;
    if (bytes > limit) throw new Error();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, bytes);
}

export function answerText(value) {
  if (typeof value !== "string") throw new Error();
  const answer = value.trim();
  if (!answer || answer.length > 24_000) throw new Error();
  return answer;
}

function evidenceRequest(body, binding) {
  if (body?.model !== binding.model || body.stream !== true || body.store !== false ||
      !Array.isArray(body.tools) || body.tools.length !== 0 || !Array.isArray(body.input) ||
      ["background", "conversation", "previous_response_id", "prompt", "prompt_id"].some(field => body[field] != null)) return false;
  let user = 0;
  for (const item of body.input) {
    if (item?.type !== "message" || !Array.isArray(item.content) ||
        !item.content.every(part => part?.type === "input_text" && typeof part.text === "string")) return false;
    if (item.role === "user") {
      if (++user !== 1 || item.content.length !== 1 || item.content[0].text !== binding.prompt) return false;
    } else if (item.role !== "developer" && item.role !== "system") {
      return false;
    }
  }
  return user === 1;
}

function readCliResult(bytes) {
  let complete = false;
  let answer;
  for (const line of bytes.toString("utf8").split("\n")) {
    if (!line.trim()) continue;
    const event = JSON.parse(line);
    if (event.type === "turn.failed" || event.type === "error") throw new Error();
    if (event.type === "turn.completed") {
      if (complete) throw new Error();
      complete = true;
    }
    if (event.type === "item.completed") {
      if (event.item?.type === "agent_message" || event.item?.type === "assistant_message") {
        if (complete) throw new Error();
        answer = event.item.text;
      } else if (event.item?.type !== "reasoning") {
        throw new Error();
      }
    }
  }
  if (!complete) throw new Error();
  return answerText(answer);
}

export async function runEvidenceCli(binding, send, signal) {
  let requested = false;
  const relay = createServer((request, response) => {
    void (async () => {
      if (requested || request.method !== "POST" || request.url !== "/v1/responses" ||
          request.headers["content-encoding"]) throw new Error();
      const body = JSON.parse((await readBounded(request)).toString("utf8"));
      if (requested || !evidenceRequest(body, binding)) throw new Error();
      requested = true;
      const remote = await send();
      if (remote.status !== 200) {
        await remote.body?.cancel();
        throw new Error();
      }
      const wire = await readBounded(remote.body);
      response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" }).end(wire);
    })().catch(() => { if (!response.destroyed) response.writeHead(400).end(); });
  });
  const home = await mkdtemp("/tmp/ci-agent-private-question-");
  let child;
  try {
    await once(relay.listen(0, "127.0.0.1"), "listening", { signal });
    const provider = "ci_agent_private_question";
    const settings = "model_providers." + provider + ".";
    const url = "http://127.0.0.1:" + relay.address().port + "/v1";
    const [executable, ...args] = buildCodexEvidenceCommand({
      executable: "/usr/local/bin/codex", workspace,
      gatewayOverrides: [
        // The bundled Sol catalog equips the CLI with built-in tools even when the runtime flags disable shell and MCP.
        'model_catalog_json="/opt/ci-agent/private-question/model-catalog.json"',
        "model_provider=" + JSON.stringify(provider), settings + 'name="Private evidence"',
        settings + "base_url=" + JSON.stringify(url), settings + 'wire_api="responses"',
        settings + 'env_key="CODEX_API_KEY"', settings + "requires_openai_auth=false",
        settings + "supports_websockets=false", settings + "request_max_retries=0", settings + "stream_max_retries=0",
        "tools.update_plan.enabled=false", "tools.experimental_request_user_input.enabled=false",
        "features.code_mode=false", "features.goals=false", "features.shell_snapshot=false", "include_environment_context=false",
      ],
    });
    child = spawn(executable, args, { cwd: workspace, signal, killSignal: "SIGKILL",
      stdio: ["pipe", "pipe", "ignore"], env: {
        PATH: "/usr/local/bin:/usr/bin:/bin", LANG: "C.UTF-8", HOME: home, CODEX_HOME: home,
        CODEX_API_KEY: "private-question-loopback",
      } });
    const exited = once(child, "close");
    child.stdin.on("error", () => { /* The unsuccessful child cannot produce a result. */ });
    child.stdin.end(binding.prompt);
    const [stdout, [status]] = await Promise.all([readBounded(child.stdout), exited]);
    if (!requested || status !== 0) throw new Error();
    return readCliResult(stdout);
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    relay.close();
    relay.closeAllConnections();
    await rm(home, { recursive: true, force: true });
  }
}
