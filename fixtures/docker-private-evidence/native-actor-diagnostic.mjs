import childProcess from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";

const report = data => console.log("synthetic launcher:", data);
const status = readFileSync("/proc/self/status", "utf8");
report(JSON.stringify({ uid: process.getuid(), gid: process.getgid(), noNewPrivs: /^NoNewPrivs:\s+1$/m.test(status),
  noCaps: /^CapEff:\s+0+$/m.test(status), empty: readdirSync("/workspace").length === 0,
  readOnly: readFileSync("/proc/self/mountinfo", "utf8").split("\n").some(row => {
    const [, , , , mount, flags] = row.split(" ");
    return mount === "/workspace" && flags.split(",").includes("ro");
  }) }));
const fetchOriginal = globalThis.fetch;
globalThis.fetch = async (url, options) => {
  const path = url.pathname.split("/").at(-1);
  try {
    const response = await fetchOriginal(url, options);
    report(`${path} ${response.status}`);
    return response;
  } catch (error) {
    const code = error.cause?.code;
    report(`${path} fetch ${typeof code === "string" && /^[A-Z_0-9]+$/.test(code) ? code : "failed"}`);
    throw error;
  }
};
const createServer = http.createServer;
http.createServer = callback => createServer((request, response) => {
  const chunks = [];
  request.on("data", chunk => chunks.push(chunk));
  request.on("end", () => {
    try {
      const body = JSON.parse(Buffer.concat(chunks));
      const known = ["exec_command", "write_stdin", "shell", "apply_patch", "web_search", "update_plan", "request_user_input",
        "request_permissions", "list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource", "search", "tool_search",
        "wait_for_environment", "current_time", "clock", "sleep", "new_context_window", "get_context_remaining", "node_repl",
        "send_message_to_user_async", "request_user_input_async", "literature_search_query", "js", "tool_list", "model_selector"];
      const toolNames = Array.isArray(body.tools) && body.tools.map(tool => known.includes(tool.name) ? tool.name :
        known.includes(tool.type) ? tool.type : "other");
      report(JSON.stringify({ relay: request.url === "/v1/responses", stream: body.stream === true, storeFalse: body.store === false, toolNames,
        tools: Array.isArray(body.tools) ? body.tools.length : -1,
        input: Array.isArray(body.input) ? body.input.map(({ role, type, content }) => [role === "user" ? "user" : role === "developer" ? "developer" : role === "system" ? "system" : "other", type === "message", content?.length]) : [],
        userMatches: body.input?.some(i => i.role === "user" && i.content?.[0]?.text === "Standalone synthetic evidence. Characters remain literal: `$HOME` ; &&") }));
    } catch { report("relay received invalid JSON"); }
  });
  callback(request, response);
});
const spawn = childProcess.spawn;
childProcess.spawn = (program, args, options) => {
  report("CLI launched");
  const child = spawn(program, args, { ...options, stdio: ["pipe", "pipe", "pipe"] });
  const stderr = [];
  child.stderr.on("data", chunk => { if (stderr.length < 32) stderr.push(chunk); });
  child.on("close", (code, signal) => {
    const diagnostic = Buffer.concat(stderr).toString("utf8");
    report(JSON.stringify({ cli: code, killed: !!signal, config: /config|unknown field/i.test(diagnostic),
      refused: /sandbox|operation not permitted/i.test(diagnostic), models: /model|provider/i.test(diagnostic),
      permissions: /permissions?|read.only/i.test(diagnostic) }));
  });
  return child;
};
syncBuiltinESMExports();
