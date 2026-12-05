import { once } from "node:events";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { startPlaywrightTaskSupervisor } from "/opt/ci-agent/playwright-task-supervisor.mjs";

const controller = new AbortController();
const content = createServer((_request, reply) => {
  reply.setHeader("Content-Type", "text/html");
  reply.end("<title>Independent AX browser</title><h1>Publisher frame</h1>");
});
const listening = once(content, "listening");
content.listen(0, "127.0.0.1");
await listening;
const origin = "http://127.0.0.1:" + content.address().port;
await mkdir("/workspace/browser-artifacts", { mode: 0o700 });
const browser = await startPlaywrightTaskSupervisor(undefined, {
  taskId: "ax-preview-publisher",
  artifactRoot: "/workspace/browser-artifacts",
  chromiumSandbox: false,
  recordVideo: false,
  captureFrames: true,
  permittedOrigins: [origin],
  signal: controller.signal,
  configureContext: context => context.route("**/*", route => new URL(route.request().url()).origin === origin
    ? route.continue()
    : route.abort()),
});

let publication = Promise.resolve();
let published = false;
const timer = setInterval(() => {
  const frame = browser.latestFrame();
  if (frame && !published) {
    published = true;
    publication = writeFile("/workspace/frame.pending", frame.data).then(() => rename("/workspace/frame.pending", "/workspace/frame.jpg"));
  }
}, 100);
try {
  process.stdout.write(JSON.stringify({ url: origin, env: browser.env }) + "\n");
  const end = once(process.stdin, "end");
  process.stdin.resume();
  await end;
} finally {
  clearInterval(timer);
  await publication;
  await browser.close();
  content.closeAllConnections();
  await new Promise(resolve => content.close(resolve));
}
