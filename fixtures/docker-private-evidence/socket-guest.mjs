import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer, request as openRequest } from "node:http";
import { networkInterfaces } from "node:os";

assert(Object.values(networkInterfaces()).flat().every(address => address.internal));
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const input = Buffer.concat(chunks).toString();
const newline = input.indexOf("\n");
const bearer = input.slice(0, newline);
assert(newline > 0 && /^dq1\.[A-Za-z0-9_-]{43}$/.test(bearer), "Missing private relay bearer");
await mkdir(process.env.CODEX_HOME, { recursive: true, mode: 0o700 });
await writeFile(`${process.env.CODEX_HOME}/auth.json`, JSON.stringify({ OPENAI_API_KEY: bearer }), { mode: 0o600 });
// This fixture serves a text-only synthetic provider over the task socket.
await writeFile("/tmp/private-evidence-models.json", JSON.stringify({ models: [{
  slug: "gpt-6.2-sol",
  display_name: "Private evidence fixture",
  supported_reasoning_levels: [],
  shell_type: "disabled",
  visibility: "list",
  supported_in_api: true,
  priority: 0,
  model_messages: { instructions_template: "Answer the question using only the supplied evidence." },
  support_verbosity: false,
  truncation_policy: { mode: "tokens", limit: 10000 },
  experimental_supported_tools: [],
  tool_mode: "direct",
}] }));

function describeRequest(request) {
  let bytes = 0;
  const collected = [];
  request.on("data", chunk => {
    bytes += chunk.length;
    if (bytes <= 1024 * 1024) collected.push(chunk);
  });
  request.on("end", () => {
    try {
      const body = JSON.parse(Buffer.concat(collected).toString());
      const classify = (value, allowed) => allowed.includes(value) ? value : "unknown";
      const describe = item => {
        const type = classify(item?.type ?? "message", ["message", "reasoning", "function_call", "function_call_output",
          "custom_tool_call", "custom_tool_call_output", "item_reference", "additional_tools", "configuration_update",
          "compaction", "context_compaction", "compaction_trigger", "agent_message", "tool_search_output"]);
        const role = classify(item?.role, ["user", "assistant", "developer", "system"]);
        const kinds = Array.isArray(item?.content) ? item.content.map(part =>
          classify(part?.type, ["input_text", "output_text", "refusal", "input_file", "input_image"])).join(":") : typeof item?.content;
        const declarations = Array.isArray(item?.tools) ? item.tools.map(tool =>
          tool?.type === "function" && tool.name === "update_plan" ? "update_plan" :
            classify(tool?.name ?? tool?.type, ["exec", "wait", "node_repl", "request_user_input", "tool_search", "apply_patch", "other"])).join(":") : "-";
        const effort = classify(item?.reasoning?.effort, ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
        return `${type}-${role}-${kinds}-${declarations}-${effort}`;
      };
      const types = Array.isArray(body.input) ? body.input.slice(0, 12).map(describe).join(",") : typeof body.input;
      const tools = Array.isArray(body.tools) ? body.tools.slice(0, 12).map(tool =>
        classify(tool?.name ?? tool?.type, ["update_plan", "apply_patch", "tool_search", "clock", "exec", "wait",
          "list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource", "request_user_input",
          "get_goal", "create_goal", "update_goal"])).join(":") : typeof body.tools;
      process.stderr.write(`socket-fixture shape=${bytes},${body.model === "gpt-6.2-sol"},${Boolean(body.previous_response_id)},${Boolean(body.conversation)},${Boolean(body.prompt)},${body.background === true},${tools},${types}\n`);
    } catch {
      process.stderr.write("socket-fixture shape=invalid_json\n");
    }
  });
}

const relay = createServer((request, response) => {
  if (request.method === "POST") describeRequest(request);
  const outbound = openRequest({
    socketPath: "/fixture/private-responses.sock", path: request.url, method: request.method,
    headers: { authorization: request.headers.authorization ?? "", "content-type": request.headers["content-type"] ?? "" },
  }, upstream => {
    process.stderr.write(`socket-fixture ${request.url === "/v1/responses" ? "responses" : "other"}=${upstream.statusCode ?? 502}\n`);
    response.writeHead(upstream.statusCode ?? 502, {
      "Content-Type": upstream.headers["content-type"] ?? "application/json",
      "Cache-Control": "no-store",
    });
    upstream.on("error", () => response.destroy());
    upstream.pipe(response);
  });
  outbound.on("error", error => {
    process.stderr.write(`socket-fixture transport=${/^[A-Z_]+$/.test(error.code ?? "") ? error.code : "unknown"}\n`);
    response.destroy();
  });
  response.once("close", () => outbound.destroy());
  request.pipe(outbound);
});
try {
  relay.listen(14189, "127.0.0.1");
  await once(relay, "listening");
  const denied = await fetch("http://127.0.0.1:14189/api/tasks");
  assert.equal(denied.status, 404);
  process.stderr.write("socket-fixture private_endpoint=verified\n");
  const [command, ...args] = process.argv.slice(2);
  const child = spawn(command, args, { stdio: ["pipe", "inherit", "inherit"] });
  child.stdin.end(input.slice(newline + 1));
  const [exit] = await once(child, "exit");
  process.stderr.write(`socket-fixture native_exit=${Number.isInteger(exit) ? exit : "signal"}\n`);
  process.exitCode = exit === 0 ? 0 : 1;
} finally {
  relay.closeAllConnections();
  relay.close();
}
