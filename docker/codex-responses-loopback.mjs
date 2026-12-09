import { spawn } from "node:child_process";
import { once } from "node:events";
import { createConnection, createServer } from "node:net";
import { constants } from "node:os";

const oauthConnect = process.argv[2] === "--oauth-connect";
const [executable, ...args] = process.argv.slice(oauthConnect ? 3 : 2);
const provider = args.findLast((arg, index) => args[index - 1] === "-c" && arg.startsWith("model_provider="))?.slice("model_provider=".length);
const baseUrlKey = provider === "ci_agent_copilot" || provider === "ci_agent_chatgpt_oauth"
  ? `model_providers.${provider}.base_url` : "openai_base_url";
const endpoint = args.findLastIndex((arg, index) => args[index - 1] === "-c" && arg.startsWith(`${baseUrlKey}=`));
if (!executable || (!oauthConnect && endpoint < 0)) throw new Error("Missing Codex gateway command");
const socketPath = oauthConnect ? "/run/ci-agent-codex-oauth.sock" : "/run/ci-agent-codex-responses.sock";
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
  const loopback = `http://127.0.0.1:${server.address().port}`;
  const env = { ...process.env };
  if (oauthConnect) {
    for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) env[key] = loopback;
    env.NO_PROXY = env.no_proxy = "127.0.0.1,localhost";
  } else {
    args[endpoint] = `${baseUrlKey}=${loopback}/v1`;
  }
  if (!receivedSignal) {
    child = spawn(executable, args, { env, stdio: "inherit" });
    const [code, signal] = await once(child, "exit");
    process.exitCode = code ?? 128 + constants.signals[signal];
  }
  if (receivedSignal) process.exitCode = 128 + constants.signals[receivedSignal];
} finally {
  for (const client of clients) client.destroy();
  server.close();
}
