#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { access, lstat } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { createServer, request } from "node:http";
import { promisify } from "node:util";

const fixtureUrl = "http://issue-browser.invalid/fixture";
const egressSocket = "/run/ci-agent-playwright-egress.sock";

async function requireEgressDenial() {
  const status = await new Promise((resolve, reject) => {
    const denied = request({ socketPath: egressSocket, path: "http://not-listed.invalid/", timeout: 5_000 }, reply => {
      reply.resume();
      resolve(reply.statusCode);
    });
    denied.on("timeout", () => denied.destroy(new Error("Browser egress denial did not respond")));
    denied.on("error", reject);
    denied.end();
  });
  assert.equal(status, 403);
}


if (process.env.CI_AGENT_PLAYWRIGHT_TASK) {
  let requests = 0;
  const proxy = createServer((request, response) => {
    if (request.url !== fixtureUrl || request.headers.authorization || request.headers.cookie) {
      response.writeHead(403).end();
      return;
    }
    requests += 1;
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(
      '<input id="field" oninput="document.querySelector(&quot;#value&quot;).textContent=this.value"><output id="value"></output>',
    );
  });
  try {
    const relayMounted = await lstat(egressSocket).then(stat => stat.isSocket(), () => false);
    if (relayMounted) await requireEgressDenial();
    else await once(proxy.listen(17891, "127.0.0.1"), "listening");
    const cli = (args) => promisify(execFile)("ci-agent-playwright", args, { timeout: 30_000 });
    const opened = JSON.parse((await cli(["open", fixtureUrl])).stdout);
    assert.equal(opened.status, 200);
    assert(opened.screenshotPath);
    await cli(["fill", "#field", "from the same task"]);
    assert.equal((await cli(["text", "#value"])).stdout.trim(), "from the same task");
    assert(relayMounted || requests > 0);
    const previewDir = "/run/ci-agent-playwright-preview";
    if (await access(previewDir).then(() => true, () => false)) {
      const observed = previewDir + "/fixture-preview-observed";
      const deadline = AbortSignal.timeout(20_000);
      while (!await access(observed).then(() => true, () => false)) await delay(100, undefined, { signal: deadline });
      await cli(["end"]);
      const reopened = JSON.parse((await cli(["open", fixtureUrl])).stdout);
      assert.equal(reopened.status, 200);
      assert(reopened.screenshotPath && reopened.screenshotPath !== opened.screenshotPath);
      await cli(["fill", "#field", "second browser session"]);
      assert.equal((await cli(["text", "#value"])).stdout.trim(), "second browser session");
    }
    // The foreground task owner closes the browser when the agent exits.
    console.error("Task browser fixture used the scoped proxy and preserved state across commands");
  } finally {
    if (proxy.listening) {
      proxy.closeAllConnections();
      await new Promise(resolve => proxy.close(resolve));
    }
  }
}

const child = spawn("/opt/fixture/fake-codex", process.argv.slice(2), { stdio: "inherit" });
const [code] = await once(child, "exit");
process.exitCode = code ?? 1;
