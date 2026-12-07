#!/usr/bin/env node
import assert from "node:assert/strict";
import { BlockList } from "node:net";
import { createInterface } from "node:readline";

const gateway = new URL(process.env.ANTHROPIC_BASE_URL);
const privateAddresses = new BlockList();
privateAddresses.addSubnet("10.0.0.0", 8);
privateAddresses.addSubnet("172.16.0.0", 12);
privateAddresses.addSubnet("192.168.0.0", 16);
assert.equal(gateway.protocol, "http:");
assert(privateAddresses.check(gateway.hostname));
assert.equal(gateway.pathname, "/proxy/copilot");
assert(/^ci-agent-task-[a-zA-Z0-9_-]+$/.test(process.env.ANTHROPIC_AUTH_TOKEN ?? ""), "Missing scoped AX bearer");

async function request(prompt) {
  const response = await fetch(`${gateway.href}/v1/messages`, { method: "POST",
    headers: { authorization: `Bearer ${process.env.ANTHROPIC_AUTH_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ model: process.env.ANTHROPIC_MODEL, max_tokens: 80, messages: [{ role: "user", content: prompt }] }),
    signal: AbortSignal.timeout(15_000) });
  assert.equal(response.status, 200, "The synthetic AX request must complete through the scoped proxy");
  return (await response.json()).content[0].text;
}

if (process.argv.includes("--output-format")) {
  const input = [];
  for await (const chunk of process.stdin) input.push(chunk);
  console.error(`AX scoped bearer canary ${process.env.ANTHROPIC_AUTH_TOKEN}`);
  const text = await request(Buffer.concat(input).toString("utf8"));
  console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } }));
} else {
  console.log("synthetic AX Copilot terminal ready");
  for await (const line of createInterface({ input: process.stdin })) {
    if (line.trim()) console.log(await request(line));
  }
}
