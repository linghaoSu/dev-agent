#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";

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
    const view = {
      schemaVersion: 1,
      batch: { title: "Synthetic generated review view", summary: "This view organizes the original fixed review." },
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
  const from = /^Incremental re-review: the previous review covered ([a-f0-9]{40})\./m.exec(prompt)?.[1] ?? null;
  const directCaller = /Read these direct callers of what changed, and report where the change breaks them:\n- src\/receipt\.ts \(/.test(prompt);
  // Guest Router can read the sandbox workspace but cannot read /tmp.
  const receipts = process.cwd().startsWith("/workspace/.ci-agent-runtime/repositories/")
    ? "/workspace/incremental-review-receipts" : "/tmp/incremental-review-receipts";
  appendFileSync(receipts, JSON.stringify({ head, updated, from, directCaller }) + "\n");
  console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message",
    text: JSON.stringify({ changeSummary: "Synthetic incremental fixture review", comments: [] }) } }));
}
