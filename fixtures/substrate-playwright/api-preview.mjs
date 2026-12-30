import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { promisify } from "node:util";

export const apiProbe = `<script>
  Promise.allSettled([fetch("https://blocked.example.invalid/one?q=1"),
    fetch("https://BLOCKED.example.invalid:443/two")]).then(results => {
      const report = document.createElement("output");
      report.id = "api-probe";
      report.textContent = results.map(result => result.status).join(",");
      document.body.append(report);
    });
</script>`;

export async function verifyApiProbe(cli, expected) {
  const result = (await cli("text", "#api-probe")).stdout.trim();
  assert.equal(result, "rejected,rejected");
  const { deniedTestApiOrigins } = JSON.parse((await cli("status")).stdout);
  assert.deepEqual(deniedTestApiOrigins, expected);
  return { result, deniedTestApiOrigins: deniedTestApiOrigins ?? [] };
}

// The Docker owner uses this loopback fixture as its preview proxy in --network none.
if (import.meta.main) {
  const site = createServer((req, res) => {
    if (req.headers.host !== "127.0.0.1:4173") return res.writeHead(404).end();
    res.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><body>" + apiProbe);
  });
  await once(site.listen(4173, "127.0.0.1"), "listening");
  try {
    const cli = (...args) => promisify(execFile)("/usr/local/bin/ci-agent-playwright", args, { timeout: 30_000 });
    await cli("open", "http://127.0.0.1:4173");
    await assert.rejects(promisify(execFile)("/usr/local/bin/ci-agent-playwright", ["status"], {
      env: { ...process.env, CI_AGENT_PLAYWRIGHT_TASK: "foreign" },
    }), { code: 1, stderr: /outside this task/ });
    console.log(JSON.stringify({ taskId: process.env.CI_AGENT_PLAYWRIGHT_TASK, ...await verifyApiProbe(cli, undefined) }));
  } finally { site.close(); }
}
