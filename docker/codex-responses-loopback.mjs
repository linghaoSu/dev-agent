import { spawn } from "node:child_process";
import { once } from "node:events";
import { createConnection, createServer } from "node:net";
import { constants } from "node:os";

const [executable, ...args] = process.argv.slice(2);
const provider = args.findLast((arg, index) => args[index - 1] === "-c" && arg.startsWith("model_provider="));
const baseUrlKey = provider === "model_provider=ci_agent_copilot" ? "model_providers.ci_agent_copilot.base_url" : "openai_base_url";
const endpoint = args.findLastIndex((arg, index) => args[index - 1] === "-c" && arg.startsWith(`${baseUrlKey}=`));
if (!executable || endpoint < 0) throw new Error("Missing Codex gateway command");
const socketPath = "/run/ci-agent-codex-responses.sock";
const clients = new Set();
const server = createServer(client => {
  clients.add(client);
  const host = createConnection(socketPath);
  client.on("error", () => client.destroy());
  host.on("error", () => client.destroy());
  client.once("close", () => { clients.delete(client); host.destroy(); });
  client.pipe(host).pipe(client);
});
server.maxConnections = 8;
let child;
let receivedSignal;
function stop(signal) {
  receivedSignal ??= signal;
  child?.kill(signal);
}
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
try {
  await once(server.listen(0, "127.0.0.1"), "listening");
  args[endpoint] = `${baseUrlKey}=http://127.0.0.1:${server.address().port}/v1`;
  if (!receivedSignal) {
    child = spawn(executable, args, { stdio: "inherit" });
    const [code, signal] = await once(child, "exit");
    process.exitCode = code ?? 128 + constants.signals[signal];
  }
  if (receivedSignal) process.exitCode = 128 + constants.signals[receivedSignal];
} finally {
  for (const client of clients) client.destroy();
  server.close();
}
