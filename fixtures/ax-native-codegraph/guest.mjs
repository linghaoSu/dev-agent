import { strict as assert } from "node:assert";
import { execFile, spawn } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { responseStream } from "./codex-responses-fixture.mjs";
import { finalAssistantMessage, parseAgentTranscript } from "./shared/agent-transcript.ts";
import { parseReviewMessage } from "./shared/review-payload.ts";

const exec = promisify(execFile);
const launches = JSON.parse(await readFile("/fixture/launches.json", "utf8"));
const marker = "graph-proof-source-only-44fc";
const wire = new Map();
const key = "synthetic-codegraph-fixture-key";
const openCodeReview = {
  changeSummary: "Reviewed the synthetic graph proof.",
  comments: [{ category: "issue", severity: "High", title: "Missing input guard",
    body: "Handle empty input before reading the graph proof.", path: "proof.ts", line: 1 }],
};

function assertOpenCodeReviewArtifact(stdout) {
  const transcript = parseAgentTranscript([{ stream: "stdout", message: stdout, timestamp: new Date(0).toISOString() }]);
  const answer = finalAssistantMessage(transcript);
  assert(answer, "OpenCode did not emit a final assistant message");
  assert.deepEqual(parseReviewMessage(answer)?.payload, openCodeReview, "OpenCode review artifact changed in transcript parsing");
}

function graphTool(tools) {
  for (const tool of tools ?? []) {
    if (tool.type === "function" && typeof tool.name === "string" && tool.name.endsWith("__codegraph_explore")) {
      return { name: tool.name };
    }
    if (tool.type === "namespace" && typeof tool.name === "string" && tool.name.includes("codegraph")) {
      const entry = tool.tools?.find(candidate => /(^|__)codegraph_explore$/.test(candidate.name));
      if (entry) return { name: entry.name, namespace: tool.name };
    }
  }
}

function toolStream(item, model) {
  const response = { id: `resp_${item.id}`, object: "response", status: "completed", model, output: [item],
    usage: { input_tokens: 12, output_tokens: 4, total_tokens: 16 } };
  return [
    { type: "response.created", response: { ...response, output: [] } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress" } },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response },
  ].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
}

function callTool(tool, model) {
  return toolStream({ id: "fc_graph", type: "function_call", call_id: "call_graph", ...tool,
    status: "completed", arguments: JSON.stringify({ query: "graphProof" }) }, model);
}

async function openCodeCompletion(request, reply) {
  const receipt = wire.get("opencode");
  if (!receipt || request.headers.authorization !== `Bearer ${key}`) return reply.writeHead(401).end();
  try {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const { model, messages, tools } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const tool = tools?.find(entry => entry.function?.name.endsWith("codegraph_explore"));
    const output = messages.find(message => message.role === "tool" && message.tool_call_id === "call_graph");
    let delta;
    let finishReason = "stop";
    if (output) {
      const evidence = JSON.stringify(output.content);
      assert(evidence.includes("proof.ts") && evidence.includes(marker), "OpenCode did not return the pinned source symbol");
      receipt.sourceProof = true;
      receipt.requests++;
      delta = { content: JSON.stringify(openCodeReview) };
    } else if (tool) {
      assert(!JSON.stringify(messages).includes(marker));
      receipt.advertised = true;
      receipt.requests++;
      delta = { tool_calls: [{ index: 0, id: "call_graph", type: "function",
        function: { name: tool.function.name, arguments: JSON.stringify({ query: "graphProof" }) } }] };
      finishReason = "tool_calls";
    } else {
      // Auxiliary title requests do not count toward the tool-call receipt.
      delta = { content: "CodeGraph fixture" };
    }
    const frame = (delta, reason) => ({
      id: "chatcmpl_graph", object: "chat.completion.chunk", created: 1, model,
      choices: [{ index: 0, delta, finish_reason: reason }],
    });
    const frames = [frame({ role: "assistant", ...delta }, null), frame({}, finishReason)];
    return reply.writeHead(200, { "Content-Type": "text/event-stream" })
      .end(frames.map(item => `data: ${JSON.stringify(item)}\n\n`).join("") + "data: [DONE]\n\n");
  } catch (error) {
    receipt.failure ??= error.message;
    return reply.writeHead(400).end();
  }
}

async function claudeMessage(request, reply) {
  const receipt = wire.get("claude");
  if (!receipt || request.headers["x-api-key"] !== key) return reply.writeHead(401).end();
  try {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const { model, messages, tools, stream } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const tool = tools?.find(entry => entry.name === "mcp__codegraph__codegraph_explore");
    const result = messages.flatMap(message => Array.isArray(message.content) ? message.content : [])
      .find(block => block.type === "tool_result" && block.tool_use_id === "toolu_fixture_graph");
    let block = { type: "text", text: "CodeGraph fixture." };
    if (result) {
      const evidence = JSON.stringify(result.content);
      assert(!result.is_error && evidence.includes("proof.ts") && evidence.includes(marker),
        "Claude did not return the pinned source symbol");
      receipt.sourceProof = true;
      receipt.requests++;
    } else if (tool) {
      assert(!JSON.stringify(messages).includes(marker), "Claude received source before its CodeGraph MCP call");
      receipt.advertised = true;
      receipt.requests++;
      block = { type: "tool_use", id: "toolu_fixture_graph", name: tool.name, input: { query: "graphProof" } };
    }
    const stopReason = block.type === "tool_use" ? "tool_use" : "end_turn";
    const message = { id: "msg_fixture_graph", type: "message", model, role: "assistant",
      content: [block], stop_reason: stopReason, stop_sequence: null, usage: { input_tokens: 12, output_tokens: 4 } };
    if (!stream) return reply.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(message));
    const frames = [
      { type: "message_start", message: { ...message, content: [], stop_reason: null, usage: { ...message.usage, output_tokens: 0 } } },
      { type: "content_block_start", index: 0, content_block: block.type === "tool_use" ? { ...block, input: {} } : { ...block, text: "" } },
      { type: "content_block_delta", index: 0, delta: block.type === "tool_use"
        ? { type: "input_json_delta", partial_json: JSON.stringify(block.input) }
        : { type: "text_delta", text: block.text } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 4 } },
      { type: "message_stop" },
    ];
    return reply.writeHead(200, { "Content-Type": "text/event-stream" })
      .end(frames.map(item => `event: ${item.type}\ndata: ${JSON.stringify(item)}\n\n`).join(""));
  } catch (error) {
    receipt.failure ??= error.message;
    return reply.writeHead(400).end();
  }
}

const upstream = createServer(async (request, reply) => {
  if (request.method === "POST" && request.url?.split("?")[0] === "/claude/v1/messages") return claudeMessage(request, reply);
  if (request.method === "POST" && request.url === "/opencode/v1/chat/completions") return openCodeCompletion(request, reply);
  const mode = /^\/(enabled|disabled|configured-grace|configured-other)\/v1\/responses$/.exec(request.url)?.[1];
  if (!mode) return reply.writeHead(404).end();
  if (request.method !== "POST") return reply.writeHead(426).end();
  const receipt = wire.get(mode);
  if (!receipt || request.headers.authorization !== `Bearer ${key}`) return reply.writeHead(401).end();
  try {
    let body = "";
    for await (const chunk of request) {
      body += chunk;
      if (body.length > 1024 * 1024) return reply.writeHead(413).end();
    }
    const parsed = JSON.parse(body);
    const tool = graphTool(parsed.tools);
    receipt.requests++;
    const responded = stream => reply.writeHead(200, { "Content-Type": "text/event-stream" }).end(stream);
    if (mode.startsWith("configured-")) {
      return responded(responseStream("Preserved the selected configuration.", parsed.model));
    }
    if (receipt.requests === 1) {
      assert(!body.includes(marker));
      receipt.catalog = (parsed.tools ?? []).map(entry =>
        [entry.type, entry.name ?? "", entry.execution ?? ""].filter(Boolean).join("/")).join(",");

      if (!tool && parsed.tools?.some(entry => entry.type === "tool_search" && entry.execution === "client")) {
        receipt.discovered = true;
        receipt.searchAdvertisedCodeGraph = /codegraph/i.test(parsed.tools.find(entry => entry.type === "tool_search")?.description ?? "");
        return responded(toolStream({ type: "tool_search_call", id: "tsc_graph", call_id: "search_graph",
          execution: "client", status: "completed", arguments: { query: "codegraph explore source code symbols definitions and call relationships" } }, parsed.model));
      }
    }
    if (receipt.requests === (receipt.discovered ? 2 : 1)) {
      const discovery = parsed.input?.find(item => item.type === "tool_search_output" && item.call_id === "search_graph");
      if (receipt.discovered) assert(discovery, "Expected Codex tool discovery output");
      const available = tool ?? graphTool(discovery?.tools);
      receipt.advertised = Boolean(available);
      if (mode === "disabled") {
        assert.equal(available, undefined, "CodeGraph was available with install disabled");
        return responded(responseStream("No CodeGraph tool.", parsed.model));
      }
      const describe = entries => (entries ?? []).slice(0, 20).map(entry => ({
        type: entry.type, name: entry.name, tools: entry.tools?.slice(0, 8).map(nested => nested.name),
      }));
      assert(available, `No CodeGraph tool; catalog=${receipt.catalog}; searchAdvertisedCodeGraph=${receipt.searchAdvertisedCodeGraph}; discovered=${JSON.stringify(describe(discovery?.tools))}; initial=${JSON.stringify(describe(parsed.tools)).slice(0, 400)}`);
      return responded(callTool(available, parsed.model));
    }
    const output = parsed.input?.find(item => item.type === "function_call_output" && item.call_id === "call_graph");
    const evidence = JSON.stringify(output ?? {});
    assert(evidence.includes("proof.ts") && evidence.includes(marker), "CodeGraph did not return the pinned source file and its symbol");
    receipt.sourceProof = true;
    return responded(responseStream("Read the fixed graph symbol.", parsed.model));
  } catch (error) {
    receipt.failure ??= error.message.slice(0, 1600);
    return reply.writeHead(400).end();
  }
});
upstream.listen(14189, "127.0.0.1");

async function checkout(workspace) {
  await mkdir(workspace, { recursive: true });
  const git = (...args) => exec("git", args, { cwd: workspace, env: {
    PATH: process.env.PATH, GIT_AUTHOR_DATE: "2020-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2020-01-01T00:00:00Z",
  } });
  await git("init", "-q");
  await writeFile(path.join(workspace, "proof.ts"), `export function graphProof() { return "${marker}"; }\n`);
  await git("add", "proof.ts");
  await git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Pinned fixture");
  const { stdout } = await git("rev-parse", "HEAD");
  const sha = stdout.trim();
  await git("checkout", "--detach", sha);
  return { git, sha };
}

// Diagnostic only: the assertion above still requires Codex itself to discover and call the tool.
async function probeCodeGraphMcp(workspace, home) {
  const child = spawn("codegraph", ["serve", "--mcp"], {
    cwd: workspace,
    env: { ...process.env, HOME: home, CODEX_HOME: path.join(home, ".codex"), CODEGRAPH_TELEMETRY: "0" },
    stdio: ["pipe", "pipe", "ignore"],
  });
  const lines = createInterface({ input: child.stdout });
  const startedAt = performance.now();
  let phase = "initialize";
  let timer;
  const send = value => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\n");
  try {
    return await new Promise(resolve => {
      timer = setTimeout(() => resolve(`${phase}:timeout`), 8000);
      child.once("error", error => resolve(`spawn:${error.code}`));
      child.stdin.once("error", error => resolve(`${phase}:${error.code}`));
      child.once("exit", (code, signal) => resolve(`${phase}:exit:${code ?? signal}`));
      lines.on("line", line => {
        let message;
        try { message = JSON.parse(line); } catch { return; }
        if (message.id === 1 && message.result?.protocolVersion) {
          phase = "tools/list";
          send({ method: "notifications/initialized" });
          send({ id: 2, method: "tools/list", params: {} });
        } else if (message.id === 2 && Array.isArray(message.result?.tools)) {
          resolve(`initialized; elapsedMs=${Math.round(performance.now() - startedAt)}; tools=${message.result.tools.map(tool => tool.name).join(",")}`);
        } else if ((message.id === 1 || message.id === 2) && message.error) {
          resolve(`${phase}:error:${message.error.code}`);
        }
      });
      send({ id: 1, method: "initialize", params: {
        protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "fixture", version: "1" },
      } });
    });
  } finally {
    clearTimeout(timer);
    lines.close();
    child.kill();
  }
}

async function testLaunch(launch) {
  const { mode, workspace, files, execution } = launch;
  const { git, sha } = await checkout(workspace);
  const receipt = { mode, sha, requests: 0, advertised: false, sourceProof: false };
  wire.set(mode, receipt);
  for (const file of files) {
    await mkdir(path.dirname(file.path), { recursive: true, mode: 0o700 });
    await writeFile(file.path, Buffer.from(file.content, "base64"), { mode: 0o600 });
  }
  try {
    const result = await exec("node", [
      "/opt/ci-agent/ax-execute.mjs", execution.requestPath, execution.directory, execution.requestHash,
    ], { cwd: workspace, timeout: 75_000, maxBuffer: 1024 * 1024 });
    receipt.called = isSecondaryAgent(mode) ? receipt.sourceProof : observedCodeGraphCall(result.stdout);
    const exit = JSON.parse(await readFile(path.join(execution.directory, "result.json"), "utf8"));
    assert.equal(exit.requestHash, execution.requestHash);
    assert.equal(exit.exitCode, 0);
    assert.equal((await git("rev-parse", "HEAD")).stdout.trim(), sha);
    assert.match(result.stderr, /codegraph init completed/);
    if (isSecondaryAgent(mode)) {
      if (mode === "claude") await assertClaudeSettings(path.join(execution.directory, "private"));
      if (mode === "opencode") {
        assertOpenCodeReviewArtifact(await readFile(path.join(execution.directory, "stdout.log"), "utf8"));
        receipt.artifactParsed = true;
      }
      assert.equal(receipt.advertised, true);
      assert.equal(receipt.sourceProof, true);
      assert.equal(receipt.requests, 2);
      return { ...receipt, exitCode: exit.exitCode };
    }
    if (mode.startsWith("configured-")) {
      const home = path.join(execution.directory, "private");
      const config = await readFile(path.join(home, ".codex/config.toml"), "utf8");
      const expected = mode === "configured-grace" ? /^mcp_optional_startup_grace_ms\s*=\s*25$/m
        : /^\[mcp_servers\.fixture_extra\]$/m;
      assert.match(config, expected);
      const decision = await exec("node", ["/opt/ci-agent/ax-native-codegraph-config.mjs", "codex"], {
        cwd: workspace, env: { ...process.env, HOME: home, CODEX_HOME: path.join(home, ".codex") },
        timeout: 6_000,
      });
      assert.equal(decision.stdout, "");
      receipt.preserved = true;
    }
    assert.equal(receipt.advertised, mode === "enabled");
    assert.equal(receipt.called, mode === "enabled");
    assert.equal(receipt.sourceProof, mode === "enabled");
    assert.equal(receipt.requests, (mode === "enabled" ? 2 : 1) + Number(Boolean(receipt.discovered)));
    return { ...receipt, exitCode: exit.exitCode };
  } catch (error) {
    if (isSecondaryAgent(mode)) {
      const stderr = await readFile(path.join(execution.directory, "stderr.log"), "utf8").catch(() => "");
      const diagnostics = stderr.split("\n").filter(line => /error|mcp|codegraph|model/i.test(line))
        .slice(-5).join("\n").replaceAll(key, "[fixture-key]").slice(-1200);
      throw new Error(`AX ${mode}: requests=${receipt.requests}; ${receipt.failure ?? error.code ?? error.message}; ${diagnostics}`);
    }
    const config = await readFile(path.join(execution.directory, "private/.codex/config.toml"), "utf8").catch(() => "");
    const mcpSection = config.includes("[mcp_servers.codegraph]");
    const setup = await readFile(path.join(execution.directory, "stdout.log"), "utf8").catch(() => "");
    const diagnostic = setup.split("\n").filter(line => /mcp|codegraph|warning|error/i.test(line)).slice(-5).join("\n").slice(-900);
    const home = path.join(execution.directory, "private");
    const mcp = await exec("codex", ["mcp", "get", "codegraph", "--json"], {
      cwd: workspace, env: { ...process.env, HOME: home, CODEX_HOME: path.join(home, ".codex") }, timeout: 5000,
    }).then(({ stdout }) => stdout.trim().slice(0, 300), ({ stderr }) => String(stderr).slice(0, 180));
    const stdio = await probeCodeGraphMcp(workspace, home);
    throw new Error(`${mode}: stdio=${stdio}; ${receipt.failure ?? error.message}; configured=${mcpSection}; mcp=${mcp}; ${String(error.stderr ?? "").split("\n").filter(line => /mcp|codegraph/i.test(line)).slice(-14).join("\n").slice(-2400)}; events=${diagnostic}`);
  } finally {
    await rm(execution.directory, { recursive: true, force: true });
    await rm(workspace, { recursive: true, force: true });
  }
}

function observedCodeGraphCall(stdout) {
  return stdout.split("\n").some(line => {
    try {
      const event = JSON.parse(line);
      const item = event.item;
      return event.type === "item.completed" && item?.type === "mcp_tool_call" &&
        item.server === "codegraph" && item.tool === "codegraph_explore" && item.status === "completed";
    } catch { return false; }
  });
}

function isSecondaryAgent(mode) {
  return mode === "opencode" || mode === "claude";
}

async function assertClaudeSettings(home) {
  const settings = JSON.parse(await readFile(path.join(home, ".claude/settings.json"), "utf8"));
  assert.equal(settings.env.CODEGRAPH_FIXTURE_SETTINGS, "preserved");
}

async function testDockerLaunch(launch) {
  const { mode, workspace, dockerCommand, prompt } = launch;
  const { git, sha } = await checkout(workspace);
  const receipt = { mode, sha, requests: 0, advertised: false, sourceProof: false };
  wire.set(mode, receipt);
  const home = path.join("/tmp", `docker-codegraph-${mode}`);
  const codexHome = path.join(home, ".codex");
  const promptFile = path.join(home, "prompt.txt");
  await mkdir(codexHome, { recursive: true, mode: 0o700 });
  await writeFile(path.join(codexHome, "auth.json"), JSON.stringify({ OPENAI_API_KEY: key }), { mode: 0o600 });
  if (isSecondaryAgent(mode)) {
    const configPath = path.join(home, launch.configPath);
    await mkdir(path.dirname(configPath), { recursive: true });
    await writeFile(configPath, launch.config);
  }
  await writeFile(promptFile, prompt, { mode: 0o600 });
  try {
    const { stdout } = await exec("/bin/sh", ["-c", 'exec "$@" < "$CODEGRAPH_FIXTURE_PROMPT_FILE"', "fixture",
      "/opt/ci-agent/runner-entrypoint.sh", ...dockerCommand], {
      cwd: workspace, timeout: 75_000, maxBuffer: 1024 * 1024,
      env: { ...process.env, HOME: home, CODEX_HOME: codexHome, CODEGRAPH_FIXTURE_PROMPT_FILE: promptFile,
        ...launch.env, XDG_CONFIG_HOME: path.join(home, ".config"),
        XDG_DATA_HOME: path.join(home, ".local/share"), XDG_CACHE_HOME: path.join(home, ".cache"),
        ...(mode === "claude" ? { CLAUDE_CONFIG_DIR: path.join(home, ".claude") } : {}),
        CI_AGENT_RUNNER_AGENT: isSecondaryAgent(mode) ? mode : "codex", RTK_INIT_ENABLED: "0", CODEGRAPH_INIT_ENABLED: "1",
        CODEGRAPH_INSTALL_ENABLED: mode === "disabled" ? "0" : "1", CODEGRAPH_TELEMETRY: "0" },
    });
    assert.equal((await git("rev-parse", "HEAD")).stdout.trim(), sha);
    if (isSecondaryAgent(mode)) {
      if (mode === "claude") await assertClaudeSettings(home);
      if (mode === "opencode") assertOpenCodeReviewArtifact(stdout);
      assert.equal(receipt.advertised, true);
      assert.equal(receipt.sourceProof, true);
      assert.equal(receipt.requests, 2);
      return sha;
    }
    assert.equal(receipt.advertised, mode === "enabled");
    assert.equal(observedCodeGraphCall(stdout), mode === "enabled");
    assert.equal(receipt.sourceProof, mode === "enabled");
    assert.equal(receipt.requests, (mode === "enabled" ? 2 : 1) + Number(Boolean(receipt.discovered)));
    return sha;
  } catch (error) {
    if (isSecondaryAgent(mode)) throw new Error(`Docker ${mode}: ${receipt.failure ?? error.message.replaceAll(key, "[fixture-key]")}`);
    const config = await readFile(path.join(codexHome, "config.toml"), "utf8").catch(() => "");
    const configured = /^\[mcp_servers\.codegraph\]$/m.test(config);
    const setup = String(error.stderr ?? "");
    const install = setup.includes("codegraph install failed") ? "failed"
      : setup.includes("codegraph is not installed") ? "missing-executable" : "no-install-error";
    const stdio = await probeCodeGraphMcp(workspace, home);
    throw new Error(`Docker ${mode}: configured=${configured}; install=${install}; stdio=${stdio}; ${receipt.failure ?? error.message}`);
  } finally {
    await rm(home, { recursive: true, force: true });
    await rm(workspace, { recursive: true, force: true });
  }
}

if (process.argv[2] === "--docker") {
  try {
    const [enabled, disabled] = launches;
    const sha = await testDockerLaunch(enabled);
    assert.equal(await testDockerLaunch(disabled), sha);
    for (const launch of launches.filter(launch => isSecondaryAgent(launch.mode))) {
      assert.equal(await testDockerLaunch(launch), sha);
    }
    process.stdout.write(`${sha}\n`);
  } finally {
    upstream.close();
  }
} else {
  const inFlight = new Map();
  const groups = new Map([
    ["codegraph", launches.filter(launch => !isSecondaryAgent(launch.mode))],
    ["opencode", launches.filter(launch => launch.mode === "opencode")],
    ["claude", launches.filter(launch => launch.mode === "claude")],
  ]);
  createServer((request, response) => {
    if (request.method === "GET" && request.url === "/readyz") return response.writeHead(200).end();
    const mode = request.url?.slice(1);
    const group = groups.get(mode);
    if (!group || !["POST", "GET"].includes(request.method)) return response.writeHead(404).end();
    // The Router limits each request, independently of the agent runs.
    if (request.method === "POST" && !inFlight.has(mode)) {
      inFlight.set(mode, { status: 202, body: "" });
      console.log(`${mode}-fixture-start`);
      void (async () => {
        const receipts = [];
        for (const launch of group) receipts.push(await testLaunch(launch));
        return receipts;
      })().then(receipts => {
        inFlight.set(mode, { status: 200, body: JSON.stringify(receipts) });
        console.log(`${mode}-fixture-finished`);
      }, error => {
        inFlight.set(mode, { status: 502, body: error.message });
        console.log(`${mode}-fixture-error`);
      });
    }
    const result = inFlight.get(mode);
    return response.writeHead(result?.status ?? 404).end(result?.body);
  }).listen(80, "0.0.0.0");
}
