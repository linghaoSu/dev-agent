// Exercise the release supervisor and publisher without egress. Hosted Docker
// lacks the gVisor Chromium sandbox, so use the isolated fixture launch policy.
import { execFile } from "node:child_process";
import { once } from "node:events";
import { access, chmod, lstat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { startPlaywrightTaskSupervisor } from "/opt/ci-agent/playwright-task-supervisor.mjs";
import { publishProtectedPlaywrightPreview } from "/opt/ci-agent/substrate-playwright-preview.mjs";

const root = "/run/ci-agent-browser-artifacts", finalize = "/run/ci-agent-browser-finalize";
const origin = "http://127.0.0.1:4173";
const site = createServer((_req, res) => res.writeHead(200, { "content-type": "text/html" }).end(
  '<h1>Preview fixture</h1><input type="password" value="synthetic" style="background:red">'));
await once(site.listen(4173, "127.0.0.1"), "listening");
const signal = AbortSignal.timeout(42_000);
const browser = await startPlaywrightTaskSupervisor(undefined, {
  taskId: "hosted-preview", artifactRoot: root, signal, permittedOrigins: [origin],
  protectedScreenshotOrigin: origin, chromiumSandbox: false, recordVideo: "on-demand", testResources: true,
  configureContext: async context => {
    await context.route("**/*", route => new URL(route.request().url()).origin === origin
      ? route.continue() : route.abort("blockedbyclient"));
    await context.routeWebSocket("**/*", socket => socket.close({ code: 1008, reason: "Task browser policy" }));
  },
  onRecordingStarted: () => writeFile(root + "/.recording-started", "", { flag: "wx", mode: 0o640 }),
  ownArtifact: async destination => {
    await chmod(destination, (await lstat(destination)).isDirectory() ? 0o750 : 0o640);
  },
});
const cli = (...args) => promisify(execFile)("/usr/local/bin/ci-agent-playwright", args,
  { env: { ...process.env, ...browser.env }, timeout: 15_000 });
await cli("start");
await cli("open", origin);
await cli("shot", "--selector", "h1");
await writeFile(root + "/.recording-ready", "", { mode: 0o640 });
async function waitFor(marker) {
  while (!await access(finalize + "/" + marker).then(() => true, () => false)) await delay(40, undefined, { signal });
}
await waitFor("preview-request");
const stopped = new AbortController();
const publishing = publishProtectedPlaywrightPreview(root, browser.protectedPreviewFrame, stopped.signal);
await waitFor("request");
stopped.abort();
await publishing;
await browser.close();
await writeFile(root + "/.recording-finalized", "", { mode: 0o640 });
site.closeAllConnections();
site.close();
