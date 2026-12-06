import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";

// Ask Codex for its effective configuration (including workspace layers).
// Only a constant marker leaves this process; never print the reply or errors.
const [executable] = process.argv.slice(2);
const home = process.env.HOME;
const codexHome = process.env.CODEX_HOME;
if (!executable || !home || !codexHome ||
    /^(0|false|no|off)$/i.test(process.env.CODEGRAPH_INSTALL_ENABLED ?? "1")) process.exit(0);

// Docker links the default home to its credential mount. AX uses the
// default path directly. Inspect either spelling of the same directory.
const defaultCodexHome = `${home}/.codex`;
if (codexHome !== defaultCodexHome) {
  try {
    if (realpathSync(codexHome) !== realpathSync(defaultCodexHome)) process.exit(0);
  } catch {
    process.exit(0);
  }
}

const child = spawn(executable, ["app-server", "--listen", "stdio://"], {
  detached: true, stdio: ["pipe", "pipe", "ignore"],
});
function closeProbe() {
  child.stdin.destroy();
  child.stdout.destroy();
  if (!child.pid) return;
  // The npm CLI launcher can own a separate native child. End only the
  // process group this configuration probe just created.
  try { process.kill(-child.pid, "SIGKILL"); }
  catch { /* The group may have already exited. */ }
  child.unref();
}
process.once("SIGTERM", () => {
  closeProbe();
  process.exit(1);
});
const send = message => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const result = await new Promise(resolve => {
  const timer = setTimeout(() => settle(false), 3500);
  function settle(value) {
    clearTimeout(timer);
    resolve(value);
  }
  child.once("error", () => settle(false));
  child.once("exit", () => settle(false));
  child.stdin.on("error", () => settle(false));
  let pending = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", chunk => {
    pending += chunk;
    if (pending.length > 128 * 1024) return settle(false);
    while (pending.includes("\n")) {
      const end = pending.indexOf("\n");
      const line = pending.slice(0, end);
      pending = pending.slice(end + 1);
      let reply;
      try { reply = JSON.parse(line); } catch { return settle(false); }
      if (reply.id === 1 && reply.result) {
        send({ method: "initialized" });
        send({ id: 2, method: "config/read", params: { cwd: process.cwd() } });
      } else if (reply.id === 2) {
        const config = reply.result?.config;
        const servers = config?.mcp_servers;
        const graph = servers?.codegraph;
        const enabled = Object.keys(servers ?? {}).filter(name => servers[name]?.enabled !== false);
        return settle(config?.mcp_optional_startup_grace_ms == null &&
          enabled.length === 1 && enabled[0] === "codegraph" &&
          graph?.command === "codegraph" && JSON.stringify(graph.args) === JSON.stringify(["serve", "--mcp"]) &&
          graph.required !== true && graph.startup_timeout_sec == null && graph.startup_timeout_ms == null);
      } else if (reply.error) return settle(false);
    }
  });
  send({ id: 1, method: "initialize", params: { clientInfo: { name: "dev-agent-codegraph", version: "1" } } });
});
closeProbe();
if (result) process.stdout.write("codegraph-only");
