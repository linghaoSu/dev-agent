// Only the isolated fixture sees this shim. The actual Manager still runs its
// own discovery, input validation, key generation, signatures and frame pump.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";

const review = "https://review.example.test";
process.env.CI_AGENT_REVIEW_ORIGIN = review;
for (const dir of ["manager", "checkout"]) await mkdir("/run/ci-agent-" + dir, { recursive: true });
const pending = new Map();
let sequence = 0;
createInterface({ input: process.stdin }).on("line", line => {
  const { id, status, headers, body } = JSON.parse(line);
  const resolve = pending.get(id);
  pending.delete(id);
  resolve(new Response(body ? Buffer.from(body, "base64") : null, { status, headers }));
});
globalThis.fetch = async (url, init) => {
  if (url.startsWith("http://127.0.0.1:8091/")) {
    if (url.endsWith("/healthz") || init.method === "PUT") return new Response(null, { status: 204 });
    // Stand in for a coding agent with a pending turn.
    return new Response(null, { status: 503 });
  }
  assert.equal(new URL(url).origin, review);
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
