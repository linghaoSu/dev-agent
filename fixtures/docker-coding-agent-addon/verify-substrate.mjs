import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

const token = randomBytes(32).toString("hex");
const proposal = process.argv[3] === "substrate-proposal";
const issuePlan = process.argv[3] === "substrate-issue-plan";
mkdirSync("/run/ci-agent-control", { mode: 0o700 });
writeFileSync("/run/ci-agent-control/token", token, { mode: 0o400 });
const runner = spawn("/usr/local/bin/ci-agent-runner", ["claude-review"], {
  stdio: "inherit",
  env: { PATH: process.env.PATH, CI_AGENT_CLAUDE_GATEWAY_ORIGIN: issuePlan ? "https://127.0.0.1:8443" : "https://gateway.example.test",
    ...(issuePlan ? { CI_AGENT_CLAUDE_MODEL: "agy-default", CI_AGENT_AGY_OAUTH: "1", DEV_AGENT_AGY_ISSUE_PLAN: "1" }
      : proposal || process.argv[3] === "substrate" ? { CI_AGENT_CLAUDE_MODEL: "gemini-3.8-flash", CI_AGENT_CLAUDE_EFFORT: "high" }
      : { CI_AGENT_CLAUDE_MODEL: "ink-model" }) },
});
const url = "http://127.0.0.1:8091/runs/addon-ink-task";
const headers = { Authorization: "Bearer " + token };
const targetSha = process.argv[2];
const prompt = issuePlan ? "Plan how to fix sum.js without making changes." : proposal ? "Fix sum.js to add the two arguments." : "Review sum.js";
const start = (extra = {}) => fetch(url, { headers, method: "PUT", body: JSON.stringify({ prompt, targetSha, ...extra }) });
try {
  let response;
  for (let i = 0; i < 100 && !response; i++) {
    await delay(50);
    response = await start(proposal || issuePlan ? { implementation: true } : {}).catch(() => undefined);
  }
  if (proposal || issuePlan) {
    assert.equal(response?.status, 422, "the review identity cannot start an implementation");
    response = await start();
  }
  assert(response?.ok, "Substrate supervisor did not accept the synthetic head");
  let receipt = await response.json();
  for (let i = 0; i < (issuePlan || proposal ? 1200 : 200) && receipt.state === "running"; i++) {
    await delay(50);
    receipt = await (await fetch(url, { headers })).json();
  }
  assert.equal(receipt.targetSha, targetSha);
  assert.equal(receipt.exitCode, 0, JSON.stringify(receipt));
  const text = readFileSync("/run/ci-agent-output/answer/final.txt", "utf8");
  if (proposal || issuePlan) {
    if (issuePlan) assert.match(text, /^# Sum plan/);
    else {
      const answer = JSON.parse(text);
      assert.deepEqual(answer, JSON.parse(readFileSync("/fixtures/agy-addon/proposal.json", "utf8")));
      console.log("AGY proposal", JSON.stringify(answer));
    }
    const recovered = await start();
    assert.equal(recovered.status, 200);
    assert.deepEqual(await recovered.json(), receipt);
    assert.equal((await start({ implementation: true })).status, 409);
  } else {
    const answer = JSON.parse(text);
    assert.deepEqual(answer.comments, [{ path: "sum.js", line: 1, title: "Sum subtracts" }]);
    console.log("Substrate runner", targetSha, answer.comments);
  }
} finally {
  runner.kill("SIGTERM");
}
