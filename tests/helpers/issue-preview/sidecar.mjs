// Exercise the production owner. Hosted Docker lacks the gVisor Chromium
// sandbox, so override just the browser launch flag inside --network none.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { access, lstat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { loadPackagedPlaywrightChromium } from "/opt/ci-agent/playwright-browser-session.mjs";

const origin = "http://127.0.0.1:4173";
const mr = process.env.FIXTURE_MR === "1";
const site = mr ? undefined : createServer((_req, res) => res.writeHead(200, { "content-type": "text/html" }).end(
  '<h1>Preview fixture</h1><input type="password" value="synthetic" style="background:red">'));
if (site) await once(site.listen(4173, "127.0.0.1"), "listening");
const chromium = await loadPackagedPlaywrightChromium();
const launch = chromium.launch.bind(chromium);
chromium.launch = options => {
  assert.equal(options.chromiumSandbox, true);
  return launch({ ...options, chromiumSandbox: false });
};
process.env.CI_AGENT_PLAYWRIGHT_PREVIEW_ORIGIN = origin;
const owner = import("/opt/ci-agent/substrate-playwright-owner.mjs");
const ready = "/run/ci-agent-browser-command/ready.json";
const signal = AbortSignal.timeout(12_000);
while (!await access(ready).then(() => true, () => false)) await delay(40, undefined, { signal });
const cli = (...args) => promisify(execFile)("/usr/local/bin/ci-agent-playwright", args,
  { env: { ...process.env, CI_AGENT_PLAYWRIGHT_CAPABILITY_FILE: ready }, timeout: 15_000 });
if (!mr) {
  await cli("open", origin);
  await cli("shot", "--selector", "h1");
}
await writeFile("/tmp/preview-ready", "", { flag: "wx" });
await owner;
if (!mr) {
  const marker = await lstat("/run/ci-agent-browser-finalize/interrupt");
  assert(marker.isFile() && marker.uid === 0 && marker.nlink === 1 && marker.size === 0 && !(marker.mode & 0o022));
}
await access("/run/ci-agent-browser-artifacts/.recording-finalized");
site?.closeAllConnections();
site?.close();
