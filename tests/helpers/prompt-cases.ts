import type { GitLabContextSnapshot, SkillSnapshot, Task, TriggerType } from "../../packages/shared/src/index.ts";

/**
 * The prompt input matrix of tests/prompt-golden.test.ts (same tasks,
 * commands, snapshots, envs and payloads), plus the slot routings and optional
 * blocks the golden matrix never turns on, so a guard can see every block id
 * the prompt can produce.
 */
export const ALL_TRIGGERS: TriggerType[] = [
  "MR_ASSIGNED_REVIEW", "MR_UPDATED_REVIEW", "ISSUE_ASSIGNED_PLAN", "ISSUE_PLAN_REVISED",
  "MR_FIX_PLAN", "MR_FIX_PLAN_REVISED", "MR_FIX_PLAN_APPROVED_IMPLEMENTATION",
  "MR_REVIEW_FOLLOWUP", "MR_AUTO_FIX", "ISSUE_PLAN_APPROVED_IMPLEMENTATION",
  "ISSUE_PLANNED_IMPLEMENTATION", "CI_REBASE", "CI_COMMITS", "SLASH_REVIEW", "SLASH_FIX",
  "SLASH_BATCH", "SESSION_OPEN", "SESSION_CLOSE", "SESSION_ASK", "SKILL_COMMAND", "PROFILE_HARVEST", "PROFILE_CHANGE_NOTICE",
];

export const goldenMergeRequest = { iid: 12, title: "T", sourceBranch: "feat/x", targetBranch: "main", webUrl: "https://g/mr/12" };
const issue = { iid: 34, title: "I", description: "desc VUE_APP_API_URL=http://x" };

export const goldenPayload = {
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
  integrationParametersDetected: true, mergeRequest: { ...goldenMergeRequest },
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

export const goldenMrSnapshot = mrSnapshot;
const SNAPSHOTS: Array<GitLabContextSnapshot | undefined> = [undefined, mrSnapshot, mrSnapshotEmpty, issueSnapshot, issueSnapshotEmpty];
const ENVS: Array<Record<string, string> | undefined> = [
  undefined,
  {},
  { SELENIUM_REMOTE_URL: "http://s", VUE_APP_API_URL: "http://a", BACKEND_TEST_BASE_URL: "http://b", BROWSER_ARTIFACT_ROOT: "/r" },
  { VUE_APP_X: "   " },
];

export interface GoldenCase {
  task: Task;
  snapshot?: GitLabContextSnapshot;
  runnerEnv?: Record<string, string>;
}

export function goldenTask(trigger: TriggerType, overrides: Partial<Task> = {}): Task {
  return {
    id: "t1", trigger, status: "PENDING",
    project: { id: 7, pathWithNamespace: "grp/proj" },
    agent: "claude", dedupeKey: "d",
    createdAt: "2024-01-01T00:00:00.000Z",
    mergeRequest: goldenMergeRequest,
    ...overrides,
  } as unknown as Task;
}

/** Every input combination tests/prompt-golden.test.ts builds for `trigger`. */
export function goldenCases(trigger: TriggerType): GoldenCase[] {
  const cases: GoldenCase[] = [];
  for (const withMergeRequest of [true, false]) {
    for (const command of COMMANDS) {
      for (const snapshot of SNAPSHOTS) {
        for (const runnerEnv of ENVS) {
          for (const taskPayload of [undefined, goldenPayload]) {
            for (const headSha of [undefined, "abc123"]) {
              const task = {
                id: "t1", trigger, status: "PENDING",
                project: { id: 7, pathWithNamespace: "grp/proj" },
                agent: "claude", dedupeKey: "d",
                createdAt: "2024-01-01T00:00:00.000Z",
                ...(withMergeRequest ? { mergeRequest: goldenMergeRequest } : { issue }),
                command, payload: taskPayload, headSha,
              } as unknown as Task;
              cases.push({ task, snapshot, runnerEnv });
            }
          }
        }
      }
    }
  }
  return cases;
}

/** A loaded package skill, bound to `role` when given. */
export function packageSkill(name: string, role?: string): SkillSnapshot {
  const [packageName] = name.split(":");
  return {
    id: `skill-${name}`,
    taskId: "t1",
    name,
    source: "package",
    ...(role ? { role } : {}),
    packageName,
    packageSha: "a".repeat(40),
    filePath: `/run/ci-agent/skill-store/${packageName}/${"a".repeat(40)}/skills/x/SKILL.md`,
    contentHash: "h",
    content: "---\nname: x\ndescription: a plain skill\n---\n# body",
    createdAt: new Date(0).toISOString(),
  } as SkillSnapshot;
}
