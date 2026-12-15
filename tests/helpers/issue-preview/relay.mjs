// Only the isolated fixture sees this shim. The actual Manager still runs its
// own discovery, input validation, key generation, signatures and frame pump.
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";

const review = "https://review.example.test";
process.env.CI_AGENT_REVIEW_ORIGIN = review;
for (const dir of ["manager", "checkout"]) await mkdir("/run/ci-agent-" + dir, { recursive: true });
const pending = new Map();
let sequence = 0, runner;
createInterface({ input: process.stdin }).on("line", line => {
  const { id, status, headers, body } = JSON.parse(line);
  const resolve = pending.get(id);
  pending.delete(id);
  resolve(new Response(body ? Buffer.from(body, "base64") : null, { status, headers }));
});
const request = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (url.startsWith("http://127.0.0.1:8091/")) {
    if (process.env.FIXTURE_MR === "1") return request(url, init);
    if (url.endsWith("/healthz")) return new Response(null, { status: 204 });
    const runId = url.split("/").at(-1);
    if (init.method === "PUT") {
      const { targetSha, prompt, implementation } = JSON.parse(init.body);
      assert.equal(implementation, true);
      runner = { runId, targetSha, implementation, state: "running",
        promptDigest: createHash("sha256").update(prompt).digest("hex") };
      return new Response(null, { status: 204 });
    }
    assert.equal(runId, runner.runId);
    if (init.method === "DELETE") {
      runner.state = "cancelled";
      return new Response(null, { status: 202 });
    }
    return Response.json(runner);
  }
  assert.equal(new URL(url).origin, review);
  if (process.env.FIXTURE_MR !== "1" && url.endsWith("/browser-artifacts")) assert.equal(runner?.state, "cancelled");
  const id = ++sequence;
  const next = new Promise(resolve => pending.set(id, resolve));
  process.stdout.write(JSON.stringify({ id, path: new URL(url).pathname, method: init.method,
    contentType: init.headers["content-type"], signature: init.headers["x-dev-agent-manager-signature"],
    body: init.body && Buffer.from(init.body).toString("base64") }) + "\n");
  const response = await next;
  if (url.endsWith("/input") && response.ok) {
    const input = await response.clone().json();
    await writeFile("/run/ci-agent-checkout/checkout.json", JSON.stringify({ ...input, state: "ready" }));
  }
  return response;
};
