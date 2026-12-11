import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const [origin] = process.argv.slice(1);
const expectedTitle = "Substrate Playwright fixture";
const preview = createServer((_request, response) => {
  response.setHeader("content-type", "text/html");
  response.end(`<!doctype html><title>${expectedTitle}</title><main><h1>Browser evidence</h1></main>`);
});
preview.listen(8080, "127.0.0.1");
await once(preview, "listening");
try {
  await assert.rejects(access("/run/ci-agent-browser-artifacts"), { code: "ENOENT" });
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (await access(process.env.CI_AGENT_PLAYWRIGHT_CAPABILITY_FILE).then(() => true, () => false)) break;
    await delay(500);
  }
  await access(process.env.CI_AGENT_PLAYWRIGHT_CAPABILITY_FILE);
  const command = (...args) => promisify(execFile)("/usr/local/bin/ci-agent-playwright", args, { timeout: 30_000 });
  await command("open", "http://127.0.0.1:8080");
  const { stdout } = await command("title");
  assert.deepEqual(JSON.parse(stdout), { title: expectedTitle });
  await assert.rejects(command("open", "http://127.0.0.1:8081"), /outside this task/);
  await command("shot", "browser-proof");
  await command("end");
  const posted = await fetch(origin + "/browser-proof/commands", { method: "POST",
    headers: { authorization: "Bearer substrate-egress-placeholder", "content-type": "application/json" }, body: JSON.stringify({ title: expectedTitle, outsideOriginDenied: true }) });
  assert.equal(posted.status, 204);
} finally {
  preview.close();
}
