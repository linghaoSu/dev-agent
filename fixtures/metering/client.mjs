// Both guests read actual gateway bytes. Only Docker receives a test token on stdin.
import assert from "node:assert/strict";
import { text } from "node:stream/consumers";

const [url, model, mode, nonce, backend] = process.argv.slice(1);
const native = backend === "substrate";
if (native) setInterval(() => {}, 60_000);
const bearer = native ? "egress-placeholder" : (await text(process.stdin)).trim();
const signal = AbortSignal.timeout(30_000);
async function post(target, body) {
  const response = await fetch(target, { method: "POST", redirect: "error", signal,
    headers: { "content-type": "application/json", authorization: "Bearer " + bearer }, body: JSON.stringify(body) });
  assert.equal(response.status, 200);
  return response;
}
const send = () => post(url, { model, input: "fixture", stream: true, store: false });
const report = (stage, body) => post(new URL(`/fixture/${nonce}/${stage}`, url), body);
const events = body => body.split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)));
if (mode !== "retry") {
  const reader = (await send()).body.getReader();
  let body = "";
  while (!body.includes("partial-answer") || !body.endsWith("\n\n")) {
    const { value, done } = await reader.read();
    assert(!done);
    body += Buffer.from(value).toString();
  }
  const partial = events(body.slice(0, body.lastIndexOf("\n\n")));
  assert.deepEqual(partial.filter(e => e.type === "response.in_progress").map(e => e.response.usage?.output_tokens ?? null),
    mode === "cancel" ? [1, 3, 3] : [null]);
  await report("seen", { partial: true });
  // The server revokes the live lease. A timer or a completed model response is not cancellation.
  const ended = await reader.read().catch(() => ({ done: true }));
  assert(ended.done && !signal.aborted);
  await report("done", { closed: true });
} else {
  const failed = events(await (await send()).text());
  assert.deepEqual(failed.map(e => e.type), ["response.failed", "response.failed"]);
  assert.equal(failed[0].response.id, failed[1].response.id);
  const retry = events(await (await send()).text()).at(-1);
  assert.equal(retry.type, "response.completed");
  assert.notEqual(retry.response.id, failed[0].response.id);
  const missing = events(await (await send()).text()).at(-1);
  assert.equal(missing.response.usage, null);
  await report("done", { retried: true, usage: retry.response.usage });
}
