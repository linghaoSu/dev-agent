import assert from "node:assert/strict";

// Advance the launcher's clock only when the synthetic HTTPS input is bound.
// The real entrypoint, timers, Ed25519 requests and Codex executable still run.
let clock = 0;
Object.defineProperty(performance, "now", { value: () => clock });
const budgets = [];
const timeout = AbortSignal.timeout;
AbortSignal.timeout = function (milliseconds) {
  if (new Error().stack.includes("/opt/ci-agent/private-question/entrypoint.mjs")) budgets.push(milliseconds);
  return timeout(milliseconds);
};
const request = globalThis.fetch;
globalThis.fetch = async (url, options) => {
  if (url.pathname.endsWith("/responses")) assert.deepEqual(budgets, [120_000, 110_000, 105_000]);
  const response = await request(url, options);
  if (url.pathname.endsWith("/input") && response.status === 200) clock = 10_000;
  return response;
};
