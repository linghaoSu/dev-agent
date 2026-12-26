import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

const token = randomBytes(32).toString("hex");
mkdirSync("/run/ci-agent-control", { mode: 0o700 });
writeFileSync("/run/ci-agent-control/token", token, { mode: 0o400 });
const runner = spawn("/usr/local/bin/ci-agent-runner", ["claude-review"], {
  stdio: "inherit",
  env: { PATH: process.env.PATH, CI_AGENT_CLAUDE_GATEWAY_ORIGIN: "https://gateway.example.test",
    ...(process.argv[3] === "substrate" ? { CI_AGENT_CLAUDE_MODEL: "gemini-3.8-flash", CI_AGENT_CLAUDE_EFFORT: "high" }
      : { CI_AGENT_CLAUDE_MODEL: "ink-model" }) },
});
const url = "http://127.0.0.1:8091/runs/addon-ink-task";
const headers = { Authorization: "Bearer " + token };
const targetSha = process.argv[2];
try {
  let response;
  for (let i = 0; i < 100 && !response; i++) {
    await delay(50);
    response = await fetch(url, { headers, method: "PUT", body: JSON.stringify({ prompt: "Review sum.js", targetSha }) })
      .catch(() => undefined);
  }
  assert(response?.ok, "Substrate supervisor did not accept the synthetic head");
  let receipt = await response.json();
  for (let i = 0; i < 200 && receipt.state === "running"; i++) {
    await delay(50);
    receipt = await (await fetch(url, { headers })).json();
  }
  assert.equal(receipt.targetSha, targetSha);
  assert.equal(receipt.exitCode, 0, JSON.stringify(receipt));
  const answer = JSON.parse(readFileSync("/run/ci-agent-output/answer/final.txt", "utf8"));
  assert.deepEqual(answer.comments, [{ path: "sum.js", line: 1, title: "Sum subtracts" }]);
  console.log("Substrate runner", targetSha, answer.comments);
} finally {
  runner.kill("SIGTERM");
}
