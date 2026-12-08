// Shared fixture constants for the scenario-aware fake `codex` executable
// (fake-codex) and its guard unit test (tests/fake-agent.test.ts).
//
// These values are deliberately plain data (no imports) so this file can be
// required from both the fake-codex script (a bare node executable with no
// build step) and from vitest.

// Detection phrases copied verbatim from the server's prompt modules
// (apps/server/src/prompts.ts and the prompt-contract.ts /
// prompt-methodology.ts modules it composes) so the fake agent can tell
// which scenario prompt it was given, without depending on the real prompts
// module (which may include secrets/context not available in the sandbox).
//
// This is a real contract, not a convenience: these strings are the only
// thing steering fake-codex's scenario branch, so a prompt edit that drops
// one silently changes what five of the six e2e scenarios exercise. It is
// machine-checked from both ends by tests/e2e-select.test.ts, which builds
// REAL prompts and asserts each trigger still routes to the branch it must.
// Line numbers are deliberately omitted here — they went stale once already.
export const PROMPT_MARKERS = {
  // prompt-methodology.ts reviewMethodology() — this exact sentence is
  // emitted for every review-shaped task prompt, and that module is its
  // ONLY renderer anywhere in apps/ or packages/.
  review: "Use one of these review output modes:",
  // prompts.ts "write an implementation plan" / "Revise the issue
  // implementation plan" — both lowercase. Matched case-insensitively by
  // fake-codex (see matchesMarker) to survive minor copy edits.
  plan: "implementation plan",
  // The approved-implementation prompts ("Implement the latest approved
  // issue plan" / "... approved MR fix plan"). Checked BEFORE the plan
  // marker by fake-codex, since those prompts also mention plans.
  //
  // NOTE: this marker is the bare word "approved", which is far weaker than
  // it looks — the word also occurs in prompt-contract.ts's result-contract
  // text, so "some prompt file still contains it" proves nothing. Only the
  // behavioural routing test in tests/e2e-select.test.ts actually pins that
  // the right prompts reach this branch and review prompts do not.
  implementation: "approved",
  // prompt-contract.ts REVIEW_VIEW_RESULT_CONTRACT — its first line, copied
  // verbatim. That constant is rendered only by prompts.ts's MR_REVIEW_VIEW
  // branch, so this marker routes exactly the review view task. Checked
  // FIRST by fake-codex: the contract text also contains "approve", and
  // nothing pins that it will never contain "approved".
  reviewView: "Review view result contract:",
  // prompt-contract.ts REVIEW_VIEW_PLAN_CONTRACT — its first line, copied
  // verbatim. Rendered only for the planning round of a batched review view
  // (review-view-design §13.2); that prompt carries no result contract, but
  // fake-codex checks this marker first all the same.
  reviewViewPlan: "Review view plan contract:",
};

// --- Review view scenario (MR_REVIEW_VIEW) -------------------------------
//
// apps/server/src/prompt-contract.ts REVIEW_VIEW_INPUT_DIR: the view task
// writes `diff-manifest.json` (DiffManifest, packages/shared/src/review-view.ts)
// here, relative to the workspace (-C). fake-codex reads it to learn the
// real hunk ids, since a view that invents hunk ids fails rule V2.
export const REVIEW_VIEW_MANIFEST_PATH = ".ci-agent/review-view/diff-manifest.json";

// The planning round of a batched view reads this instead (§13.2): files and
// hunk ids without code, plus the per-round `budget`.
export const REVIEW_VIEW_PLAN_MANIFEST_PATH = ".ci-agent/review-view/plan-manifest.json";
export const REVIEW_VIEW_PLAN_GROUP_TITLE_PREFIX = "fake-codex 分组";

// The planning answer apps/server/src/modules/review-view/batch.ts's
// planReviewViewGroups() accepts with zero repairs: consecutive whole files
// (`fileIds`) per group, each group within the manifest's `budget`, every
// file used once. Shape: REVIEW_VIEW_PLAN_CONTRACT in prompt-contract.ts.
export function buildReviewViewPlan(manifest) {
  const files = Array.isArray(manifest?.files) ? manifest.files : [];
  const maxLines = Number(manifest?.budget?.changedLines) || Infinity;
  const maxFiles = Number(manifest?.budget?.files) || Infinity;
  const groups = [];
  let current;
  for (const file of files) {
    const lines = (Array.isArray(file.hunks) ? file.hunks : []).reduce((sum, hunk) => sum + (Number(hunk.changedLines) || 0), 0);
    if (!current || current.fileIds.length + 1 > maxFiles || current.lines + lines > maxLines) {
      current = { fileIds: [], lines: 0 };
      groups.push(current);
    }
    current.fileIds.push(file.fileId);
    current.lines += lines;
  }
  return {
    batch: {
      title: "fake-codex e2e 分批示例",
      summary: "fake-codex 为 e2e 场景按文件顺序切出的分组。",
    },
    // §15.2: the whole MR's intent and split rationale come from the planning round.
    intent: "e2e 场景的种子改动：示例文件新增了几行文本。",
    splitRationale: "按文件顺序切分，每组不超过一轮的预算。",
    groups: groups.map((group, index) => ({
      groupId: `g${index + 1}`,
      title: `${REVIEW_VIEW_PLAN_GROUP_TITLE_PREFIX} ${index + 1}`,
      summary: `按文件顺序的第 ${index + 1} 组改动。`,
      fileIds: group.fileIds,
    })),
  };
}

// Neither text names the view itself: V14 (design §15.1.4) would strip it.
export const REVIEW_VIEW_BATCH_TITLE = "fake-codex e2e 示例改动";
export const REVIEW_VIEW_UNIT_TITLE = "示例改动无需人工决策";
export const REVIEW_VIEW_SOURCE_EVIDENCE_ID = "e1";

// The smallest ReviewView that apps/server/src/modules/review-view/normalize.ts's
// normalizeReviewView() turns into READY: one `agentic` unit holding every
// hunk in the manifest (rule V2), all four narrative depths filled, an
// `approve` suggestion with no items (rule V8), and at most one `source`
// evidence taken from the first hunk on the new side of a file. Shape:
// REVIEW_VIEW_RESULT_CONTRACT in prompt-contract.ts / reviewViewSchema in
// modules/review-view/schema.ts.
//
// Plain function over plain data so the fixture stays import-free.
export function buildReviewView(manifest) {
  const files = Array.isArray(manifest?.files) ? manifest.files : [];
  const hunkIds = files.flatMap((file) => (Array.isArray(file.hunks) ? file.hunks : []).map((hunk) => hunk.hunkId));

  let evidence = [];
  for (const file of files) {
    const hunk = (Array.isArray(file.hunks) ? file.hunks : [])[0];
    if (!hunk || !file.newPath || file.change === "deleted" || !(hunk.newLines > 0)) continue;
    evidence = [{
      id: REVIEW_VIEW_SOURCE_EVIDENCE_ID,
      kind: "source",
      label: "改动起始行",
      path: file.newPath,
      startLine: hunk.newStart,
      endLine: hunk.newStart + hunk.newLines - 1,
    }];
    break;
  }
  const cite = evidence.length > 0 ? { evidenceId: REVIEW_VIEW_SOURCE_EVIDENCE_ID } : {};

  return {
    schemaVersion: 1,
    batch: {
      title: REVIEW_VIEW_BATCH_TITLE,
      summary: "e2e 场景的种子改动：示例文件新增了几行文本，全部归入一个单元。",
    },
    intent: "示例文件新增了几行文本，只用于驱动 e2e 流水线。",
    readingOrder: ["u1"],
    units: [
      {
        unitId: "u1",
        title: REVIEW_VIEW_UNIT_TITLE,
        selfAssessment: {
          level: "clean",
          reason: "fake-codex 看过这组示例改动：只新增了 e2e 种子文本，没发现问题。",
          evidenceIds: [],
        },
        role: "core",
        hunkIds,
        narrative: {
          facts: [{ text: "本单元包含本次 MR 的全部改动。", ...cite }],
          briefed: [{ text: "示例文件新增了几行文本。" }],
          explained: [{ text: "这是 e2e 场景自建 MR 的种子改动，只用于驱动审查视图流水线。" }],
          guided: [{ text: "确认改动只涉及 e2e 种子文件即可，无需其他处理。" }],
        },
        keyLines: [],
        blastRadius: [],
        conflicts: [],
        suggestion: { verdict: "approve", items: [] },
      },
    ],
    evidence,
  };
}

// --- Review scenario -------------------------------------------------
//
// The diff fixture used across tests/e2e scenario cases is expected to
// touch a single file with this name (see tests/e2e scenario setup). The
// fake agent's structured review JSON matches this location so
// reporter.ts's extractReviewCommentsFromMessage() finds a comment whose
// path/line line up with a real diff hunk.
export const REVIEW_TARGET_FILE = "e2e-target.txt";
export const REVIEW_TARGET_LINE = 3;

export const REVIEW_CHANGE_SUMMARY = "fake-codex 场景化审查：示例改动摘要";

export const REVIEW_COMMENT = {
  category: "suggestion",
  severity: "low",
  title: "fake-codex 示例审查意见",
  body: "这是 fake-codex 为 e2e 场景生成的示例审查评论。",
  path: REVIEW_TARGET_FILE,
  line: REVIEW_TARGET_LINE,
};

// The exact JSON payload shape matches apps/server/src/reporter.ts's
// reviewResultFromJsonValue(): { changeSummary, comments: [{ category,
// severity, title, body, path, line }] }.
export const REVIEW_JSON = {
  changeSummary: REVIEW_CHANGE_SUMMARY,
  comments: [REVIEW_COMMENT],
};

// --- Review scenario: clean pass (no issues) ---------------------------
//
// apps/server/src/reporter.ts:1349-1358 summarizeStructuredReviewValue():
// when comments.length === 0 the status note emits this exact Chinese
// string and no discussion notes are created (writeReviewDiscussions
// short-circuits via willWriteReviewDiscussions, reporter.ts:234).
// Regression #31.
//
// Detection marker: e2e-only, not present in the real prompts.ts output —
// only matches when the e2e test embeds this phrase in the GitLab note
// text that becomes part of the review task prompt. Checked BEFORE the
// generic PROMPT_MARKERS.review by fake-codex so it takes precedence.
export const REVIEW_NO_ISSUES_MARKER = "e2e-no-issues-review";
export const REVIEW_NO_ISSUES_CONCLUSION = "无明显问题，审查通过。";

export const REVIEW_NO_ISSUES_JSON = {
  changeSummary: "fake-codex 场景化审查：本次改动未发现问题",
  comments: [],
};

// --- Fix scenario: plan-first (no --no-plan) ----------------------------
//
// packages/shared/src/commands.ts /fix without --no-plan is plan mode
// (Regression #13). The real MR-fix-plan prompt already contains
// PROMPT_MARKERS.plan ("implementation plan"), so fake-codex's existing
// plan branch handles it correctly with no fixture change needed; this
// marker exists only so the e2e test can additionally assert the fixture
// path deterministically if the note text is echoed into the prompt.
export const FIX_PLAN_MARKER = "e2e-fix-plan-marker";

// --- Plan scenario -----------------------------------------------------
//
// apps/server/src/plan-artifacts.ts:hasPlannedJsonPacket() requires all
// three of: "schema_version":"...", "status":"planned", "issue_ref":... to
// appear (as substrings, not necessarily in one JSON.parse-able blob) in the
// assistant message. We emit an actual fenced JSON block using that exact
// shape, which also satisfies hasIssuePlanHeading() via the leading heading
// so either detector matches.
export const PLAN_SCHEMA_VERSION = "e2e-fake-plan-v1";
export const PLAN_ISSUE_REF = "e2e-target#1";
export const ISSUE_PLAN_WORKSPACE_OBSERVATION = {
  promptMarker: "fixture issue plan workspace observation",
  fileName: "issue-plan-workspace-observation.txt",
};

export const PLAN_MARKDOWN = [
  "# Issue Plan: fake-codex e2e scenario",
  "",
  "This is a deterministic plan produced by fake-codex for e2e testing.",
  "",
  "```json",
  JSON.stringify(
    {
      schema_version: PLAN_SCHEMA_VERSION,
      status: "planned",
      issue_ref: PLAN_ISSUE_REF,
      tasks: [
        { id: "T1", title: "fake-codex e2e demonstration task" },
      ],
    },
    null,
    2,
  ),
  "```",
].join("\n");

// --- Implementation scenario --------------------------------------------
//
// apps/server/src/workspace.ts:169-224 has the *server* run git add/commit
// /push after an approved issue-plan implementation task; the agent's job
// is only to write files into the workspace (-C <dir>). fake-codex writes
// this file, with this exact content, so the guard test and any e2e
// scenario assertions can check for a deterministic artifact.
export const IMPLEMENTATION_FILE_NAME = "E2E_IMPLEMENTATION.md";
export const IMPLEMENTATION_FILE_CONTENT = "# E2E fake-codex implementation\n\nGenerated deterministically by fake-codex for e2e verification.\n";

export const IMPLEMENTATION_DONE_MESSAGE = "Implementation complete. Wrote " + IMPLEMENTATION_FILE_NAME + ".";

export const GENERIC_DONE_MESSAGE = "fake-codex: task complete (no scenario prompt matched).";

// --- codex login status ------------------------------------------------
//
// packages/runner/src/auth.ts:41 buildAuthCheckCommand("codex", executable)
// returns [executable, "login", "status"]. The runner only checks the
// command's exit code (see packages/runner/src/auth.ts callers) — stdout
// content is not parsed — but we emit a realistic-looking message anyway
// for debuggability.
export const LOGIN_STATUS_STDOUT = "Logged in using an API key - Organization: fake-codex-e2e\n";
