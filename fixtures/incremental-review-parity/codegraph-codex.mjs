#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { responseStream } from "./codex-responses-fixture.mjs";

const codex = "/usr/local/bin/codex";
const args = process.argv.slice(2);
if (args[0] === "login" && args[1] === "status") {
  console.log("Synthetic fixture is authenticated");
  process.exit(0);
}
if (!args.includes("exec")) {
  const child = spawn(codex, args, { stdio: "inherit" });
  const [code] = await once(child, "exit");
  process.exit(code ?? 1);
}

const cwd = process.cwd();
const head = execFileSync("git", ["-c", `safe.directory=${cwd}`, "rev-parse", "HEAD"], {
  encoding: "utf8", timeout: 5_000,
}).trim();
assert.match(head, /^[a-f0-9]{40}$/);
await access(join(cwd, ".codegraph/ci-agent-ready")).catch(() => {
  assert.fail("CodeGraph startup did not produce the index-ready marker");
});
const sourcePath = "src/receipt.ts";
const source = (await readFile(join(cwd, sourcePath), "utf8")).split("\n");
const line = source.findIndex(text => text.includes("makeReceipt")) + 1;
assert.equal(line, 2);
const home = process.env.CODEX_HOME ?? join(process.env.HOME, ".codex");
const key = "synthetic-codegraph-worker-key";
await mkdir(home, { recursive: true, mode: 0o700 });
await writeFile(join(home, "auth.json"), JSON.stringify({ OPENAI_API_KEY: key }), { mode: 0o600 });

function graphTool(tools) {
  for (const tool of tools ?? []) {
    if (tool.type === "function" && tool.name?.endsWith("__codegraph_explore")) return { name: tool.name };
    if (tool.type !== "namespace" || !tool.name?.includes("codegraph")) continue;
    const entry = tool.tools?.find(candidate => /(^|__)codegraph_explore$/.test(candidate.name));
    if (entry) return { name: entry.name, namespace: tool.name };
  }
}

function toolResponse(item, model) {
  const response = { id: `resp_${item.id}`, object: "response", status: "completed", model, output: [item],
    usage: { input_tokens: 12, output_tokens: 4, total_tokens: 16 } };
  return [
    { type: "response.created", response: { ...response, output: [] } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress" } },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response },
  ].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
}

let receipt;
let failure;
let catalog;
const upstream = createServer(async (request, reply) => {
  if (request.url !== "/v1/responses") return reply.writeHead(404).end();
  if (request.method !== "POST") return reply.writeHead(426).end();
  if (request.headers.authorization !== `Bearer ${key}`) return reply.writeHead(401).end();
  try {
    let body = "";
    for await (const chunk of request) {
      body += chunk;
      assert(body.length <= 1024 * 1024);
    }
    const { input, model, tools } = JSON.parse(body);
    const result = input?.find(item => item.type === "function_call_output" && item.call_id === "call_graph");
    const send = stream => reply.writeHead(200, { "Content-Type": "text/event-stream" }).end(stream);
    if (result) {
      const evidence = JSON.stringify(result.output);
      assert(evidence.includes(sourcePath) && evidence.includes(source[line - 1]),
        "CodeGraph did not return the unchanged caller source");
      receipt = { head, path: sourcePath, line, symbol: "makeReceipt" };
      return send(responseStream(JSON.stringify({ changeSummary: "Verified the indexed caller.", comments: [] }), model));
    }
    assert(!body.includes("calculate(4)"), "The model received the caller before querying CodeGraph");
    const discovery = input?.find(item => item.type === "tool_search_output" && item.call_id === "search_graph");
    const available = graphTool(tools) ?? graphTool(discovery?.tools);
    const shape = entries => (entries ?? []).slice(0, 15).map(({ type, name, execution }) => ({ type, name, execution }));
    catalog = { model, offered: shape(tools), discovered: shape(discovery?.tools) };
    if (!available && !discovery && tools?.some(entry => entry.type === "tool_search" && entry.execution === "client")) {
      return send(toolResponse({ type: "tool_search_call", id: "tsc_graph", call_id: "search_graph", execution: "client",
        status: "completed", arguments: { query: "codegraph explore source code symbols and callers" } }, model));
    }
    assert(available, "The ordinary Codex review did not expose codegraph_explore");
    return send(toolResponse({ id: "fc_graph", type: "function_call", call_id: "call_graph", ...available,
      status: "completed", arguments: JSON.stringify({ query: "makeReceipt definition in src/receipt.ts" }) }, model));
  } catch (error) {
    failure ??= error.message;
    return reply.writeHead(400).end();
  }
});
upstream.listen(0, "127.0.0.1");
await once(upstream, "listening");
try {
  const child = spawn(codex, ["-c", `openai_base_url=http://127.0.0.1:${upstream.address().port}/v1`,
    "-c", "cli_auth_credentials_store=file", ...args], { stdio: "inherit" });
  const [code] = await once(child, "exit");
  if (code !== 0 || !receipt) {
    const configured = spawnSync(codex, ["mcp", "get", "codegraph", "--json"], { timeout: 5_000 }).status === 0;
    console.error(`Ordinary CodeGraph MCP registered=${configured}; startupWait=${args.includes("mcp_optional_startup_grace_ms=0")}`);
    if (catalog) console.error("Ordinary CodeGraph tool catalog " + JSON.stringify(catalog));
  }
  assert.equal(code, 0, failure);
  assert(receipt, failure ?? "Missing native CodeGraph result");
  console.error("ORDINARY_CODEGRAPH_RECEIPT " + JSON.stringify(receipt));
} finally {
  upstream.close();
}
