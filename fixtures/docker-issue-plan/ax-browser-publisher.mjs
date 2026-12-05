import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { createInterface } from "node:readline";

const url = "http://browser-publisher-fixture.invalid/";
const proxy = createServer((request, reply) => {
  if (request.url !== url || request.headers.authorization || request.headers.cookie) {
    reply.writeHead(403).end();
    return;
  }
  reply.setHeader("Content-Type", "text/html");
  reply.end("<title>Independent AX browser</title><h1>Publisher frame</h1>");
});
const listening = once(proxy, "listening");
proxy.listen(0, "127.0.0.1");
await listening;

const owner = spawn(process.execPath, ["/opt/ci-agent/playwright-task-owner.mjs", JSON.stringify({
  taskId: "ax-preview-publisher",
  artifactRoot: "/workspace/browser-artifacts",
  chromiumSandbox: false,
  recordVideo: false,
  preview: true,
  origins: [new URL(url).origin],
  proxyUrl: "http://127.0.0.1:" + proxy.address().port,
}), "--ax-browser-service"], { stdio: ["pipe", "pipe", "inherit"] });
owner.stdin.on("error", () => {});
const stopped = once(owner, "close");
const lines = createInterface({ input: owner.stdout });
try {
  const signal = AbortSignal.timeout(25_000);
  const env = await Promise.race([
    once(lines, "line", { signal }).then(([line]) => JSON.parse(line)),
    stopped.then(() => { throw new Error("The packaged AX publisher exited before readiness"); }),
  ]);
  lines.close();
  owner.stdout.resume();
  process.stdout.write(JSON.stringify({ url, env }) + "\n");
  process.stdin.pipe(owner.stdin);
  const [code] = await stopped;
  assert.equal(code, 0);
} finally {
  lines.close();
  if (owner.exitCode === null && owner.signalCode === null) {
    owner.stdin.end();
    owner.kill();
    await stopped;
  }
  proxy.closeAllConnections();
  await new Promise(resolve => proxy.close(resolve));
}
