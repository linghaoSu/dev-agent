// Ambient type declaration for scenarios.mjs (issue #65).
//
// scenarios.mjs is deliberately a plain, import-free ESM module (no build
// step) so it can be required both by the bare-node fake-codex script and by
// vitest/tsc. This file only exists to give `tsc --noEmit` (pnpm typecheck)
// a declaration to resolve against; it is not consumed at runtime.

export const PROMPT_MARKERS: {
  review: string;
  plan: string;
  implementation: string;
  reviewView: string;
  reviewViewPlan: string;
};

export const REVIEW_VIEW_MANIFEST_PATH: string;
export const REVIEW_VIEW_PLAN_MANIFEST_PATH: string;
export const REVIEW_VIEW_PLAN_GROUP_TITLE_PREFIX: string;
/** Builds a zero-repair planning answer from a parsed plan-manifest.json. */
export function buildReviewViewPlan(manifest: unknown): {
  batch: { title: string; summary: string };
  intent: string;
  splitRationale: string;
  groups: Array<{ groupId: string; title: string; summary: string; fileIds: string[] }>;
};
export const REVIEW_VIEW_BATCH_TITLE: string;
export const REVIEW_VIEW_UNIT_TITLE: string;
export const REVIEW_VIEW_SOURCE_EVIDENCE_ID: string;
/** Builds the minimal READY ReviewView from a parsed diff-manifest.json. */
export function buildReviewView(manifest: unknown): {
  schemaVersion: 1;
  batch: { title: string; summary: string };
  intent: string;
  readingOrder: string[];
  units: Array<{ unitId: string; tier: string; hunkIds: string[]; [key: string]: unknown }>;
  evidence: Array<{ id: string; kind: string; [key: string]: unknown }>;
};

export const REVIEW_TARGET_FILE: string;
export const REVIEW_TARGET_LINE: number;
export const REVIEW_CHANGE_SUMMARY: string;

export interface ReviewCommentFixture {
  category: string;
  severity: string;
  title: string;
  body: string;
  path: string;
  line: number;
}

export const REVIEW_COMMENT: ReviewCommentFixture;
export const REVIEW_JSON: {
  changeSummary: string;
  comments: ReviewCommentFixture[];
};

export const PLAN_SCHEMA_VERSION: string;
export const PLAN_ISSUE_REF: string;
export const PLAN_MARKDOWN: string;

export const REVIEW_NO_ISSUES_MARKER: string;
export const REVIEW_NO_ISSUES_CONCLUSION: string;
export const REVIEW_NO_ISSUES_JSON: {
  changeSummary: string;
  comments: ReviewCommentFixture[];
};

export const FIX_PLAN_MARKER: string;
export const ISSUE_PLAN_WORKSPACE_OBSERVATION: { readonly promptMarker: string; readonly fileName: string };


export const IMPLEMENTATION_FILE_NAME: string;
export const IMPLEMENTATION_FILE_CONTENT: string;
export const IMPLEMENTATION_DONE_MESSAGE: string;

export const GENERIC_DONE_MESSAGE: string;

export const LOGIN_STATUS_STDOUT: string;
