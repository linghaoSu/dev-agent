#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

if (process.argv.includes("--version")) {
  console.log("codex-cli 0.174.0");
  process.exit(0);
}
if (process.argv[2] === "login" && process.argv[3] === "status") {
  console.log("Synthetic fixture is authenticated");
  process.exit(0);
}
assert(process.argv.includes("exec") && process.argv.at(-1) === "-");
assert(/^ci-agent-task-[A-Za-z0-9_-]{43}$/.test(process.env.CODEX_API_KEY ?? ""), "Codex must receive a scoped launch token");
let prompt = "";
for await (const chunk of process.stdin) {
  prompt += chunk;
  assert(prompt.length < 262_144);
}
const cwd = process.cwd();
const filename = ["harvest-input.json", "change-notice-input.json"].find(name => prompt.includes(join(cwd, "inputs", name)));
assert(filename, "The prompt must name this task's private input file");
const input = JSON.parse(readFileSync(join(cwd, "inputs", filename), "utf8"));
const reference = "/mnt/ate-reference/checkout";
assert.equal(input.projectReference.path, reference);
assert.equal(execFileSync("git", ["-c", `safe.directory=${reference}`, "-C", reference, "rev-parse", "HEAD"], {
  encoding: "utf8", timeout: 5_000,
}).trim(), input.projectReference.headSha);
assert.match(readFileSync(join(reference, "packages/api/index.ts"), "utf8"), /return "previous"/);
assert.throws(() => writeFileSync(join(reference, "unauthorized-profile-write"), "probe"), { code: "EROFS" });
let result;
if (filename === "harvest-input.json") {
  assert(input.comments.some(comment => comment.key === "note:12:9912"));
  result = { candidates: [{ action: "new", title: "Use strings for currency", body: "Keep currency values as strings to preserve precision.",
    category: "correctness", strength: "must", globs: ["packages/api/**"], evidence: ["note:12:9912"], confidence: 0.9 }], replies: [] };
} else {
  assert.equal(input.mergeRequest.iid, 12);
  assert.deepEqual(input.changes.map(change => change.changeId), ["fixture:removed-label"]);
  result = { summary: "Migrate callers to the new label", items: [{ changeId: "fixture:removed-label", upgrade: "Read the replacement label field." }] };
}
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify(result) } }));
