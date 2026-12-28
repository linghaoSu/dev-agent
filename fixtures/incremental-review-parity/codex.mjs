#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, chownSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const reviewSessionId = "e08af742-6d0b-4d92-810e-42262086ce1a";
const historyMarker = "Synthetic fact from the original review.";
const sessionDir = () => join(process.env.CODEX_HOME ?? join(process.env.HOME, ".codex"), "sessions");
const sessionFile = () => join(sessionDir(), `rollout-review-${reviewSessionId}.jsonl`);

if (process.argv.includes("--version")) {
  console.log("codex-cli 0.0.0");
} else if (process.argv[2] === "login" && process.argv[3] === "status") {
  console.log("Synthetic fixture is authenticated");
} else {
  assert(process.argv.includes("exec") && process.argv.at(-1) === "-", "Expected a batch review");
  const head = execFileSync("git", ["-c", "safe.directory=" + process.cwd(), "rev-parse", "HEAD"],
    { encoding: "utf8", timeout: 5_000 }).trim();
  assert.match(head, /^[a-f0-9]{40}$/);
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    assert(bytes <= 262_144, "Synthetic prompt exceeded its bound");
    chunks.push(chunk);
  }
  const prompt = Buffer.concat(chunks).toString("utf8");
  const initial = prompt.includes("Task: Review the merge request diff. Do not modify files or push.");
  const updated = prompt.includes("Task: Re-review the merge request because the source branch head changed. Do not modify files or push.");
  if (prompt.includes("Review view result contract:")) {
    const dir = ".ci-agent/review-view";
    const manifest = JSON.parse(readFileSync(`${dir}/diff-manifest.json`, "utf8"));
    const context = JSON.parse(readFileSync(`${dir}/context.json`, "utf8"));
    assert.equal(manifest.headSha, head);
    assert.equal(context.headSha, head);
    assert.equal(context.review.changeSummary, "Synthetic incremental fixture review");
    const file = manifest.files[0];
    assert(file?.hunks.length);
    const hunkIds = manifest.files.flatMap(entry => entry.hunks.map(hunk => hunk.hunkId));
    const resume = process.argv.indexOf("resume");
    let summary = "This view organizes the original fixed review.";
    if (resume !== -1) {
      assert.equal(process.argv[resume + 1], reviewSessionId);
      const records = readFileSync(sessionFile(), "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
      assert.equal(records[0].payload.id, reviewSessionId);
      assert.equal(records[1].payload.message, historyMarker);
      summary = records[1].payload.message;
    }
    const view = {
      schemaVersion: 1,
      batch: { title: "Synthetic generated review view", summary },
      units: [{
        unitId: "u1", title: "Updated calculation", tier: "agentic", tierReason: "Changes the return value",
        hunkIds, narrative: { facts: [{ text: "The return value changes.", evidenceId: "e1" }],
          briefed: [{ text: "The return value changes." }], explained: [{ text: "Callers use the new value." }],
          guided: [{ text: "Check callers of the calculation." }] },
        suggestion: { verdict: "approve", items: [] },
      }],
      evidence: [{ id: "e1", kind: "source", label: "Changed calculation", path: file.newPath, startLine: 2 }],
    };
    console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify(view) } }));
    process.exit(0);
  }
  assert(initial !== updated, "Unexpected review task statement");
  assert.match(prompt, /\[verified \/fix\] \[[^\n]+#70 @fixture-driver\] \/fix Users validate custom configuration/);
  if (basename(process.argv[1]) === "incremental-cancel-codex") {
    assert(initial);
    writeFileSync("/workspace/incremental-cancel-ready", head);
    await delay(90_000);
    assert.fail("The original AX review execution was never stopped");
  }
  const from = /^Incremental re-review: the previous review covered ([a-f0-9]{40})\./m.exec(prompt)?.[1] ?? null;
  const directCaller = /Read these direct callers of what changed, and report where the change breaks them:\n- src\/receipt\.ts \(/.test(prompt);
  // Guest Router can read the sandbox workspace but cannot read /tmp.
  if (updated && from) {
    const timestamp = new Date().toISOString();
    mkdirSync(sessionDir(), { recursive: true, mode: 0o700 });
    writeFileSync(sessionFile(), [
      { timestamp, type: "session_meta", payload: { id: reviewSessionId, cwd: process.cwd(), source: "exec", originator: "codex_exec" } },
      { timestamp, type: "event_msg", payload: { type: "agent_message", message: historyMarker } },
    ].map(record => JSON.stringify(record)).join("\n") + "\n", { mode: 0o600 });
    // Docker's test container runs as root, while the Worker reading this
    // bind-mounted history runs as the GitHub runner user.
    const { uid, gid } = statSync(sessionDir());
    if (process.getuid() === 0 && uid !== 0) chownSync(sessionFile(), uid, gid);
    console.log(JSON.stringify({ type: "thread.started", thread_id: reviewSessionId }));
  }
  const receipts = process.cwd().startsWith("/workspace/.ci-agent-runtime/repositories/")
    ? "/workspace/incremental-review-receipts" : "/tmp/incremental-review-receipts";
  appendFileSync(receipts, JSON.stringify({ head, updated, from, directCaller }) + "\n");
  console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message",
    text: JSON.stringify({ changeSummary: "Synthetic incremental fixture review", comments: [] }) } }));
}
