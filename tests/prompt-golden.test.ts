import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { buildPrompt, buildPromptWithComposition } from "../apps/server/src/prompts.ts";
import type { GitLabContextSnapshot, Task, TriggerType } from "../packages/shared/src/index.ts";

/**
 * Golden prompt snapshot: the automated guard against prompt text drift.
 *
 * The baseline fixture was generated from main's ORIGINAL prompts.ts (commit
 * eab2114), before #57 split it into prompt-contract.ts / prompt-methodology.ts.
 * It therefore proves the split — and any later refactor — is byte-identical.
 *
 * This matters most for #47 S3/S4, where methodology blocks migrate to
 * legacy-skill-pack: any accidental change to text this shell still injects (and in
 * particular to the wire-format lines reporter.ts / browser-artifacts.ts parse
 * back) shows up here as a failing trigger row.
 *
 * If a prompt change is INTENTIONAL, regenerate the fixture in the same commit
 * and call the change out in review. Never regenerate to "make the test pass".
 *
 * The composition column hashes the composition with the blocks that
 * slot-prompt-preview-plan stage A started tracking left out. Those ids only
 * name text that was already in the prompt, so leaving them out keeps the
 * fixture byte-identical and proves stage A changed neither the prompt text nor
 * any existing block; tests/prompt-segments.test.ts guards the new ids.
 */

const STAGE_A_BLOCK_IDS = new Set([
  "task-metadata", "task-statement", "result-contract", "user-instruction", "slot-text", "slot-skill-adaptation",
]);

function preStageAComposition(composition: { blocks: Array<{ id: string }> }): unknown {
  return { ...composition, blocks: composition.blocks.filter((block) => !STAGE_A_BLOCK_IDS.has(block.id)) };
}

const FIXTURE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "fixtures",
  "prompt-golden-baseline.txt",
);

const TRIGGERS: TriggerType[] = [
  "MR_ASSIGNED_REVIEW", "MR_UPDATED_REVIEW", "ISSUE_ASSIGNED_PLAN", "ISSUE_PLAN_REVISED",
  "MR_FIX_PLAN", "MR_FIX_PLAN_REVISED", "MR_FIX_PLAN_APPROVED_IMPLEMENTATION",
  "MR_REVIEW_FOLLOWUP", "MR_AUTO_FIX", "ISSUE_PLAN_APPROVED_IMPLEMENTATION",
  "ISSUE_PLANNED_IMPLEMENTATION", "CI_REBASE", "SLASH_REVIEW", "SLASH_FIX",
  "SLASH_BATCH", "SESSION_OPEN", "SESSION_CLOSE", "SESSION_ASK", "SKILL_COMMAND",
];

const mergeRequest = { iid: 12, title: "T", sourceBranch: "feat/x", targetBranch: "main", webUrl: "https://g/mr/12" };
const issue = { iid: 34, title: "I", description: "desc VUE_APP_API_URL=http://x" };

const payload = {
  reviewFollowup: { discussionId: "d1", noteId: "n1", noteBody: "please fix", authorUsername: "bob" },
  autoFix: {
    source: { kind: "note", authorUsername: "amy", discussionId: "d2", noteId: "n2", filePath: "a/b.ts", line: 9, noteBody: "bad" },
    sources: [
      { kind: "note", authorUsername: "amy", discussionId: "d2", noteId: "n2", filePath: "a/b.ts", line: 9, noteBody: "bad" },
      { kind: "pipeline", noteBody: "p" },
    ],
    pipeline: { id: 5, url: "https://g/p/5", retry: 2, failedJobs: [{ id: 1, name: "test", stage: "s", webUrl: "https://g/j/1", traceSummary: "line1\nline2" }] },
  },
  ciRebase: { sourceBranch: "feat/x", targetBranch: "main", targetRemoteRef: "refs/remotes/origin/main", actorUsername: "amy", noteId: "n3" },
  approvedPlan: { artifactId: "a1", planHash: "h1", plannotatorUrl: "https://p", publicSourceUrl: "https://s" },
  issueAutomation: { intent: "impl", labels: ["copilot/planned", ""], actorUsername: "amy" },
};

const mrSnapshot = {
  contextSnapshotId: "cs1", taskId: "t1", trigger: "MR_AUTO_FIX", selector: "mr-auto-fix",
  contextFetchedAt: "2024-01-01T01:00:00.000Z", maxItems: 10, maxBytes: 100, includedBytes: 10,
  truncated: true, omittedItemCount: 3, redaction: { applied: false, rules: [] },
  integrationParametersDetected: true, mergeRequest: { ...mergeRequest },
  discussions: [{ id: "d1", filePath: "a.ts", line: 3, resolved: true, notes: [{ id: 1, authorUsername: "bob", createdAt: "2024", body: "hi" }] }],
} as unknown as GitLabContextSnapshot;
const mrSnapshotEmpty = { ...mrSnapshot, discussions: [], truncated: false, integrationParametersDetected: false, mergeRequest: { iid: 12 } } as unknown as GitLabContextSnapshot;
const issueSnapshot = {
  contextSnapshotId: "cs2", taskId: "t1", trigger: "ISSUE_ASSIGNED_PLAN", selector: "issue-plan",
  contextFetchedAt: "2024-01-01T01:00:00.000Z", maxItems: 10, maxBytes: 100, includedBytes: 10,
  truncated: true, omittedItemCount: 2, redaction: { applied: false, rules: [] },
  issue: { ...issue, labels: ["a", "b"] }, notes: [{ id: 2, authorUsername: "amy", createdAt: "2024", body: "note" }],
} as unknown as GitLabContextSnapshot;
const issueSnapshotEmpty = { ...issueSnapshot, notes: [], truncated: false, issue: { ...issue, labels: [] } } as unknown as GitLabContextSnapshot;

const COMMANDS = [
  undefined,
  { kind: "fix", instruction: "do it" },
  { kind: "batch", items: ["a", "b"] },
  { kind: "plan", feedback: "fb" },
  { kind: "plan" },
  { kind: "review", integration: true },
  { kind: "review", integration: false },
  { kind: "review" },
  { kind: "ask", message: "hello" },
] as Array<Task["command"] | undefined>;

const SNAPSHOTS: Array<GitLabContextSnapshot | undefined> = [undefined, mrSnapshot, mrSnapshotEmpty, issueSnapshot, issueSnapshotEmpty];
const ENVS: Array<Record<string, string> | undefined> = [
  undefined,
  {},
  { SELENIUM_REMOTE_URL: "http://s", VUE_APP_API_URL: "http://a", BACKEND_TEST_BASE_URL: "http://b", BROWSER_ARTIFACT_ROOT: "/r" },
  { VUE_APP_X: "   " },
];

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

function casesFor(trigger: TriggerType): string[] {
  const rows: string[] = [];
  for (const withMergeRequest of [true, false]) {
    for (const command of COMMANDS) {
      for (const snapshot of SNAPSHOTS) {
        for (const runnerEnv of ENVS) {
          for (const taskPayload of [undefined, payload]) {
            for (const headSha of [undefined, "abc123"]) {
              const task = {
                id: "t1", trigger, status: "PENDING",
                project: { id: 7, pathWithNamespace: "grp/proj" },
                agent: "claude", dedupeKey: "d",
                createdAt: "2024-01-01T00:00:00.000Z",
                ...(withMergeRequest ? { mergeRequest } : { issue }),
                command, payload: taskPayload, headSha,
              } as unknown as Task;

              let prompt: string;
              try {
                prompt = buildPrompt(task, [], snapshot, undefined, runnerEnv);
              } catch (error) {
                prompt = `ERR:${(error as Error).message}`;
              }
              let composition: string;
              try {
                composition = JSON.stringify(preStageAComposition(buildPromptWithComposition(task, [], snapshot, undefined, runnerEnv).composition));
              } catch (error) {
                composition = `ERR:${(error as Error).message}`;
              }

              // `String(...)` keeps `undefined` rendering as "undefined", matching
              // the template-literal form the baseline fixture was generated with.
              // Array.join() would flatten it to an empty string instead.
              const key = [
                trigger, String(withMergeRequest), command?.kind ?? "-",
                command ? JSON.stringify(command) : "-",
                snapshot?.selector ?? "-", snapshot?.contextSnapshotId ?? "-",
                String(JSON.stringify(runnerEnv)), taskPayload ? "P" : "-", headSha ?? "-",
              ].join("|");
              rows.push(`${key} => ${sha256(prompt)} ${sha256(composition)}`);
            }
          }
        }
      }
    }
  }
  return rows;
}

function readBaseline(): { perTrigger: Map<string, { count: number; hash: string }>; total: { count: number; hash: string } } {
  const perTrigger = new Map<string, { count: number; hash: string }>();
  let total = { count: 0, hash: "" };
  for (const line of readFileSync(FIXTURE, "utf8").split("\n")) {
    if (!line.trim() || line.startsWith("#")) continue;
    const [name, count, hash] = line.trim().split(/\s+/);
    if (name === "TOTAL") {
      total = { count: Number(count), hash: hash! };
    } else {
      perTrigger.set(name!, { count: Number(count), hash: hash! });
    }
  }
  return { perTrigger, total };
}

if (process.env.CI || process.env.GOLDEN_REGENERATE === "1") {
  // One-off regeneration aid: prints the data rows for the fixture. The header
  // comment in the fixture must still be edited by hand to explain the change.
  const all: string[] = [];
  for (const trigger of TRIGGERS) {
    const rows = casesFor(trigger);
    all.push(...rows);
    console.log(`GOLDEN ${trigger} ${rows.length} ${sha256(rows.join("\n"))}`);
  }
  console.log(`GOLDEN TOTAL ${all.length} ${sha256(all.join("\n"))}`);
}

describe("prompt golden snapshot", () => {
  const baseline = readBaseline();
  const generated = new Map(TRIGGERS.map((trigger) => [trigger, casesFor(trigger)]));

  it("covers every trigger in the baseline", () => {
    expect([...generated.keys()].sort()).toEqual([...baseline.perTrigger.keys()].sort());
  });

  it.each(TRIGGERS)("keeps %s prompts byte-identical to main's pre-split baseline", (trigger) => {
    const rows = generated.get(trigger)!;
    const expected = baseline.perTrigger.get(trigger);
    expect(expected, `no baseline row for ${trigger}`).toBeDefined();
    expect(rows).toHaveLength(expected!.count);
    expect(
      sha256(rows.join("\n")),
      `Prompt text for ${trigger} drifted from the pre-split baseline. If this was intentional, regenerate tests/fixtures/prompt-golden-baseline.txt in the same commit.`,
    ).toBe(expected!.hash);
  });

  it("matches the aggregate baseline across all triggers", () => {
    const all = [...TRIGGERS].sort((a, b) => TRIGGERS.indexOf(a) - TRIGGERS.indexOf(b)).flatMap((t) => generated.get(t)!);
    expect(all).toHaveLength(baseline.total.count);
    expect(sha256(all.join("\n"))).toBe(baseline.total.hash);
  });
});
