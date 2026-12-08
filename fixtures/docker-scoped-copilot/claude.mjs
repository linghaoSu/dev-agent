#!/usr/bin/env node
import assert from "node:assert/strict";
import { createInterface } from "node:readline";

if (process.argv.includes("doctor")) process.exit(0);

const base = new URL(process.env.ANTHROPIC_BASE_URL);
assert.equal(base.hostname, "127.0.0.1");
assert.equal(base.pathname, "/proxy/copilot");
assert.match(process.env.ANTHROPIC_AUTH_TOKEN ?? "", /^ci-agent-task-[a-zA-Z0-9_-]+$/);

async function ask(prompt) {
  const result = await fetch(`${base.href}/v1/messages`, {
    method: "POST",
    headers: { authorization: `Bearer ${process.env.ANTHROPIC_AUTH_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ model: process.env.ANTHROPIC_MODEL, max_tokens: 64, messages: [{ role: "user", content: prompt }] }),
    signal: AbortSignal.timeout(20_000),
  });
  assert.equal(result.status, 200, "Expected the scoped request to reach synthetic Copilot");
  return (await result.json()).content[0].text;
}

if (process.argv.includes("--output-format")) {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const text = await ask(Buffer.concat(chunks).toString("utf8"));
  console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } }));
} else {
  console.log(`fixture terminal ready ${process.pid}`);
  for await (const line of createInterface({ input: process.stdin })) {
    if (line.trim()) console.log(`${await ask(line)} [terminal pid=${process.pid}]`);
  }
}
