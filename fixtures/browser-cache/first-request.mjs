// The Runner's actual Chromium and session API, confined to a container with networking disabled.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:http";
import { loadPackagedPlaywrightChromium, openPlaywrightBrowserSession } from "/opt/ci-agent/playwright-browser-session.mjs";

const url = "http://browser-cache.invalid/probe";
let received = false;
const proxy = createServer((request, response) => {
  if (request.url !== url) return response.writeHead(404).end();
  received = true;
  response.writeHead(200, { "Content-Type": "text/html" }).end("<!doctype html><title>Ready</title>");
});
let session;
try {
  await once(proxy.listen(0, "127.0.0.1"), "listening");
  session = await openPlaywrightBrowserSession(await loadPackagedPlaywrightChromium(), {
    artifactRoot: await mkdtemp("/tmp/browser-cache-"), sessionId: "first-request", chromiumSandbox: false,
    proxy: { server: `http://127.0.0.1:${proxy.address().port}` },
  });
  assert.equal((await session.navigate(url)).status, 200);
  assert(received);
  console.log(Date.now());
} finally {
  await session?.close();
  proxy.close();
}
