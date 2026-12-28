/**
 * Shapes of the MR review view (ReviewView), shared by the server that builds
 * and validates it and the console that renders it.
 *
 * Source of truth: docs/design/review-view-design.md §3 (data) and §6 (HTTP).
 * Three layers live here:
 *
 *   - `DiffSnapshot` — computed by the server from `git diff`, never by the
 *     agent (§3.1). Every hunk gets a stable `hunkId` the agent groups by.
 *   - `ReviewView` — what the agent emits (§3.2, §3.3), before validation.
 *   - `NormalizedReviewView` — the agent output after the server applied the
 *     §4 rules: evidence carries a verification verdict, units carry their
 *     hunk count, and `ValidationReport` records every repair (§3.4).
 *
 * The console must only ever render the normalized form; nothing here should
 * be read as "trust the agent's text".
 */

import type { AgentName } from "./types.ts";
import type { ReviewViewProfileFiltered } from "./project-profile.ts";

// ---------------------------------------------------------------------------
// §3.1 DiffSnapshot
// ---------------------------------------------------------------------------

export interface DiffSnapshot {
  /** GitLab `diff_refs.base_sha`. */
  baseSha: string;
  /** `diff_refs.start_sha`, kept for locating GitLab discussions later. */
  startSha: string;
  headSha: string;
  /** Ordered by `newPath` (`oldPath` for deleted files). */
  files: DiffFile[];
  /** True when any file was truncated. */
  truncated: boolean;
  /**
   * §19.3.2: the MR's commits, oldest first, on the full diff only (the view
   * task lists them with the diff). Absent on views stored before §19.3 and
   * on comparison diffs.
   */
  commits?: ReviewViewCommit[];
  /** §19.3.2: more commits than `REVIEW_VIEW_COMMITS_MAX`; only the newest are listed. */
  commitsTruncated?: boolean;
  /** §19.5.1: how this view's hunks relate to the previous view's; absent on the first view and on comparison diffs. */
  lineage?: ReviewViewLineage;
  /** §19.6.1: the previous review's findings, judged against this head; absent without a previous view. */
  findingTrack?: ReviewViewFindingTrack;
  /** Static i18n analysis for Vue / TSX / TS files in the diff; absent when no i18n files or usages exist. */
  i18n?: ReviewViewI18nSnapshot;
}

/** §19.6.1 how a finding of the previous review fares on this head. */
export type ReviewViewFindingFate = "persists" | "moved" | "maybe_resolved" | "not_reported";

export interface ReviewViewFindingTrack {
  fromViewId: string;
  fromHeadSha: string;
  items: Array<{
    title: string;
    severity?: string;
    category?: string;
    /** First 300 characters of the finding's body. */
    excerpt: string;
    /** Where it was, on the previous head. */
    was: { path: string; line: number };
    /** Where it shows on this head: its line, or (resolved) the nearest line of the code that replaced it. */
    at?: { path: string; line: number };
    fate: ReviewViewFindingFate;
    /** The GitLab discussion the previous review opened for it. */
    noteUrl?: string;
  }>;
}

/**
 * §19.5.1 this view's hunks against the previous view of the MR that has a
 * diff (any status, any generation): content-equal hunks (§16.3 fingerprint)
 * and, for the rest, the previous hunks whose new-side lines they overlap.
 */
export interface ReviewViewLineage {
  fromViewId: string;
  fromHeadSha: string;
  /** This view's hunk id → the previous view's hunk id with the same content. */
  same: Record<string, string>;
  /** This view's hunk id (not in `same`) → previous view's hunk ids its new-side lines overlap. */
  changedFrom: Record<string, string[]>;
  /** The heads of the views further back along the chain, newest first (≤ 10), the previous view's first. */
  heads: string[];
}

/** §19.5.1 what the viewer's state on this view was carried from. */
export interface ReviewViewViewerCarry {
  fromViewId: string;
  fromHeadSha: string;
  /** Hunks seen on the earlier version whose code changed since:「看过后有改动」. */
  changedSinceSeen: string[];
  /** How many 已看 came along as they were. */
  carried: number;
}

/** §19.3.2 one commit of the MR, as the version switch lists it. */
export interface ReviewViewCommit {
  sha: string;
  /** First parent; null for a root commit. A merge commit is diffed against it too. */
  parentSha: string | null;
  /** First line of the message, ≤ 200 chars. */
  title: string;
  authorName: string;
  authoredAt: string;
  additions: number;
  deletions: number;
  files: number;
  /** More than one parent. */
  merge: boolean;
}

/**
 * §19.3.4: a comparison diff's changed line → the full diff's changed line it
 * is (`index` counts the add / del lines of that hunk, context left out).
 * Keyed by the comparison diff's hunk id; each entry lists, per changed line
 * of that hunk in order, the full diff line, or when it has none: null (a
 * later commit changed it again) or "undone" (it only takes back an earlier
 * commit of the MR, so it nets out of the full diff). Rows stored before
 * "undone" existed carry null for both.
 */
export type ReviewViewDiffLineEntry = { hunkId: string; index: number } | null | "undone";
export type ReviewViewDiffLineMap = Record<string, ReviewViewDiffLineEntry[]>;

/** Resolve before either snapshot drops lines for lazy loading. Never bridge a gap in either diff. */
export function comparisonCommentRuns(full: DiffSnapshot, comparison: DiffSnapshot, map: ReviewViewDiffLineMap) {
  type Point = { id: string; row: number; line: number };
  const changes = new Map<string, Point[]>();
  const byPath = new Map<string, Map<number, Point>>();
  const sameHead = new Set(comparison.files.flatMap((file) =>
    file.newPath && (file.newSameAsHead || comparison.headSha === full.headSha) ? [file.newPath] : [],
  ));
  for (const file of full.files) {
    const head = new Map<number, Point>();
    if (file.newPath && sameHead.has(file.newPath)) byPath.set(file.newPath, head);
    for (const hunk of file.hunks) {
      const changed: Point[] = [];
      changes.set(hunk.hunkId, changed);
      for (const [row, line] of (hunk.lines ?? []).entries()) {
        const point = { id: hunk.hunkId, row, line: line.newLine ?? -(line.oldLine ?? 0) };
        if (line.kind !== "context") changed.push(point);
        if (file.newPath && sameHead.has(file.newPath) && line.newLine !== undefined) head.set(line.newLine, point);
      }
    }
  }
  type Run = [string, number[], number[]];
  const result: Record<string, Run[]> = {};
  for (const file of comparison.files) {
    const head = byPath.get(file.newPath ?? "");
    for (const hunk of file.hunks) {
      const runs: Run[] = [];
      let previous: Point | undefined;
      let index = 0;
      for (const line of hunk.lines ?? []) {
        const number = line.newLine ?? -(line.oldLine ?? 0);
        const entry = line.kind === "context" ? undefined : map[hunk.hunkId]?.[index++];
        const point = line.kind === "context" ? head?.get(number)
          : entry && entry !== "undone" ? changes.get(entry.hunkId)?.[entry.index] : undefined;
        if (point) {
          if (previous?.id !== point.id || previous.row + 1 !== point.row) runs.push([point.id, [], []]);
          const run = runs[runs.length - 1]!;
          run[1].push(number);
          run[2].push(point.line);
        }
        previous = point;
      }
      result[hunk.hunkId] = runs;
    }
  }
  return result;
}

/** §19.3.3 `GET /api/review-views/:id/diffs?from=&to=`. */
export type ReviewViewDiffResponse =
  | { status: "PENDING" }
  | { status: "FAILED"; error: string }
  | {
    status: "READY";
    fromSha: string;
    toSha: string;
    diff: DiffSnapshot;
    map: ReviewViewDiffLineMap;
    /** Contiguous rows per comparison hunk. Negative numbers denote old-side deletions. */
    commentRuns?: Record<string, [fullHunkId: string, comparisonLines: number[], fullLines: number[]][]>;
    /** The changed-line count of every full-diff hunk `map` points into (the full diff may come without lines). */
    changedLines: Record<string, number>;
    diffLinesOmitted?: boolean;
  };

export type DiffFileChange = "added" | "deleted" | "renamed" | "modified";

export interface DiffFile {
  /** "f1", "f2"… numbered in `files` order. */
  fileId: string;
  /** Null for added files. */
  oldPath: string | null;
  /** Null for deleted files. */
  newPath: string | null;
  change: DiffFileChange;
  binary: boolean;
  /**
   * Server-side V3 verdict: lock file, generated glob, `linguist-generated` /
   * `gitlab-generated`, GitLab's own detection, a pure rename, or (§18.2) an
   * ignore rule.
   */
  generated: boolean;
  /**
   * Why `generated` is true: the first V3 source that said so. Absent when the
   * file is not generated, and on snapshots stored before the field existed.
   */
  generatedBy?: DiffFileGeneratedReason;
  /** §18.2: the ignore rule that made the file generated (`generatedBy: "ignoreRule"`), when V3's own checks said no. */
  ignoredBy?: DiffFileIgnoreRule;
  additions: number;
  deletions: number;
  /** Empty for binary files and for renames without content changes. */
  hunks: DiffHunk[];
  /** The file had more diff lines than `REVIEW_VIEW_MAX_FILE_LINES` and was cut. */
  truncated: boolean;
  /** Total lines on `baseSha`; null for added and binary files. Drives "N 行未改动". */
  oldLineCount: number | null;
  /** Total lines on `headSha`; null for deleted and binary files. */
  newLineCount: number | null;
  /**
   * §19.3.5, comparison diffs only: the file's new side is byte-identical to
   * the view's head (`newSameAsHead`), its old side to the view's base
   * (`oldSameAsBase`) — the view's hover types fit those lines as they are.
   */
  newSameAsHead?: boolean;
  oldSameAsBase?: boolean;
}

/** File ids are local to one diff. Match each unchanged side by its own path,
 * including a deletion before a rename. Used by the summary and the reader. */
export function comparisonHoverSources(full: DiffSnapshot) {
  const head = new Map<string, string>();
  const base = new Map<string, string>();
  for (const file of full.files) {
    if (file.newPath && file.change !== "deleted") head.set(file.newPath, file.fileId);
    if (file.oldPath && file.change !== "added") base.set(file.oldPath, file.fileId);
  }
  return (file: DiffFile) => ({
    newId: file.newSameAsHead && file.newPath && file.change !== "deleted" ? head.get(file.newPath) : undefined,
    oldId: file.oldSameAsBase && file.oldPath && file.change !== "added" ? base.get(file.oldPath) : undefined,
  });
}

/**
 * V3's sources, in the order they are tried: a pure rename, a lock file,
 * `REVIEW_VIEW_GENERATED_GLOBS`, `linguist-generated` / `gitlab-generated` in
 * the root `.gitattributes`, GitLab's `generated_file` flag from the MR diffs
 * API, then (§18.2) an ignore rule.
 */
export type DiffFileGeneratedReason =
  | "rename"
  | "lockfile"
  | "glob"
  | "linguistGenerated"
  | "gitlabGenerated"
  | "gitlab"
  | "ignoreRule";

const GENERATED_REASON_TEXT: Record<DiffFileGeneratedReason, string> = {
  rename: "纯重命名，内容未改动",
  lockfile: "锁文件",
  glob: "命中生成文件 glob（REVIEW_VIEW_GENERATED_GLOBS）",
  linguistGenerated: ".gitattributes 标记 linguist-generated",
  gitlabGenerated: ".gitattributes 标记 gitlab-generated",
  gitlab: "GitLab 判定为生成文件",
  ignoreRule: "命中忽略规则",
};

/** The console's words for why a file is in 「生成文件」; null on snapshots without `generatedBy`. */
export function generatedReasonText(file: Pick<DiffFile, "generated" | "generatedBy" | "ignoredBy">): string | null {
  if (!file.generated) return null;
  const reason = file.generatedBy ?? (file.ignoredBy ? "ignoreRule" : undefined);
  if (!reason) return null;
  if (reason === "ignoreRule" && file.ignoredBy) {
    return `${GENERATED_REASON_TEXT.ignoreRule} ${file.ignoredBy.rule.replace(/^(glob|type):/, "")}`;
  }
  return GENERATED_REASON_TEXT[reason];
}

export interface DiffHunk {
  /** "f3.h2": fileId plus the hunk's position in the file; stable for a (baseSha, headSha) pair. */
  hunkId: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  /** The function context after the closing `@@`. */
  header: string;
  /**
   * Always present in storage and in `GET …/files/:fileId`. Omitted when
   * `diffLinesOmitted = true` (§13.4, §13.8-7): `GET /api/review-views/:id`
   * then leaves the key out of every hunk. Read through `hunkLines()`.
   */
  lines?: DiffLine[];
  /** §13.3: the server found this hunk to be whitespace-only, format-only or moved code. */
  trivia?: DiffHunkTrivia;
  /** `trivia = "moved"`: where this hunk's added lines came from (old side). */
  movedFrom?: HunkRef[];
  /** `trivia = "moved"`: where this hunk's deleted lines went (new side). */
  movedTo?: HunkRef[];
  /**
   * §13.3 partial move, wire only: how many lines carry a `moved` mark, sent
   * in place of them when `diffLinesOmitted` leaves `lines` out, so the file
   * list still counts the move. Never stored; read through `partialMoveLines()`.
   */
  movedLines?: number;
  /** §13.9 `trivia = "wrap"`: how many lines inside only changed indentation, and how many changed for real (the wrapper). */
  wrap?: DiffHunkWrap;
}

export interface DiffHunkWrap {
  /** Reindented pairs: the inner lines. */
  reindentedLines: number;
  /** Non-blank changed lines neither reindented nor moved. */
  changedLines: number;
}

/** A hunk's lines; empty while they were omitted (§13.4) and not loaded yet. */
export function hunkLines(hunk: Pick<DiffHunk, "lines">): DiffLine[] {
  return hunk.lines ?? [];
}

/**
 * §13.3, decided by the server, never by the agent:
 *
 *   - whitespace: as many deleted as added lines, pairwise equal once the
 *     whitespace outside string / template literals is removed (indentation);
 *   - format: the deleted lines joined equal the added lines joined, once the
 *     whitespace outside literals is removed (rewrapped lines, moved brackets);
 *   - a changed line with an unclosed quote or inside a multi-line string gets
 *     neither mark: hints are given only when nothing can have changed;
 *   - moved: every changed line belongs to a run of at least 3 non-blank
 *     lines that was deleted in one place and added in another;
 *   - wrap (§13.9): an outer layer around lines that only changed
 *     indentation — at most as many real changed lines as reindented ones.
 */
export type DiffHunkTrivia = "whitespace" | "format" | "moved" | "wrap";

/** A line in another hunk: `side = "old"` is an `oldLine`, `"new"` a `newLine`. */
export interface HunkRef {
  hunkId: string;
  line: number;
  side: "old" | "new";
}

export interface DiffLine {
  kind: "context" | "add" | "del";
  /** Present on `del` and `context`. */
  oldLine?: number;
  /** Present on `add` and `context`. */
  newLine?: number;
  text: string;
  /** §13.3 partial move: the matching line on the other side, when the hunk as a whole is not `moved`. */
  moved?: HunkRef;
  /** §13.9: this line and the one at `reindentPair` on the other side of the same hunk differ only in layout whitespace. */
  reindent?: true;
  /** §13.9: the partner's line number — its `newLine` for a `del`, its `oldLine` for an `add`. */
  reindentPair?: number;
}

/** §13.9: `REVIEW_VIEW_TRIVIA_MAX_CHANGED_LINES` default. */
export const DEFAULT_TRIVIA_MAX_CHANGED_LINES = 20;

/**
 * §13.3「判定原则」: `REVIEW_VIEW_TRIVIA_EXTENSIONS` default — the file types
 * whose layout the server can tell from content. Others get no trivia, and
 * their presence withholds the MR-wide hint. CSS (`a .b` is not `a.b`) and
 * Markdown (trailing spaces, indented blocks) are left out on purpose; Vue,
 * Go and YAML each follow their own rules (§13.3 table).
 */
export const DEFAULT_TRIVIA_EXTENSIONS: readonly string[] = [
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".json", ".vue", ".go", ".yaml", ".yml",
];

/** §13.3: `REVIEW_VIEW_TRIVIA_MAX_FILE_BYTES` default — YAML and Vue files are read whole up to this size. */
export const DEFAULT_TRIVIA_MAX_FILE_BYTES = 1024 * 1024;

/** The path's extension is on the allow-list (case-insensitive). */
export function triviaEligible(path: string | null, extensions: readonly string[]): boolean {
  const lower = (path ?? "").toLowerCase();
  return extensions.some((extension) => lower.endsWith(extension.toLowerCase()));
}

/**
 * §13.9: how much of the MR the §13.3 / §13.9 marks explain. Hunk counts per
 * kind (`moved` also counts hunks with only some lines moved) and non-blank
 * changed lines, generated files left out.
 */
export interface DiffTriviaSummary {
  /**
   * Something is explained, at most `maxChangedLines` real lines remain, fewer
   * than the explained ones, and no file is `unknownFiles`.
   */
  mostlyTrivia: boolean;
  whitespace: number;
  format: number;
  moved: number;
  wrap: number;
  /** Non-blank changed lines a mark explains. */
  explainedLines: number;
  /** Non-blank changed lines no mark explains. */
  changedLines: number;
  /**
   * Non-generated files whose changes cannot all be judged: truncated, binary,
   * mode-only (no hunks), renamed with content changes, or outside the
   * allow-list. Any one rules the hint out.
   */
  unknownFiles: number;
  maxChangedLines: number;
}

export function summarizeDiffTrivia(
  files: DiffFile[],
  maxChangedLines: number,
  extensions: readonly string[] = DEFAULT_TRIVIA_EXTENSIONS,
): DiffTriviaSummary {
  const summary: DiffTriviaSummary = {
    mostlyTrivia: false,
    whitespace: 0,
    format: 0,
    moved: 0,
    wrap: 0,
    explainedLines: 0,
    changedLines: 0,
    unknownFiles: 0,
    maxChangedLines,
  };
  for (const file of files) {
    if (file.generated) continue;
    // Changes nobody could judge: no hint is better than a wrong one.
    if (
      file.truncated ||
      file.binary ||
      file.hunks.length === 0 ||
      file.change === "renamed" ||
      !triviaEligible(file.newPath ?? file.oldPath, extensions)
    ) {
      summary.unknownFiles += 1;
    }
    for (const hunk of file.hunks) {
      const whole = hunk.trivia === "whitespace" || hunk.trivia === "format" || hunk.trivia === "moved";
      let partlyMoved = false;
      for (const line of hunkLines(hunk)) {
        // A blank line counts too unless a mark explains it: inside a template literal it is content.
        if (line.kind === "context" || (whole && line.text.trim() === "")) continue;
        partlyMoved ||= line.moved !== undefined;
        if (whole || line.reindent || line.moved) summary.explainedLines += 1;
        else summary.changedLines += 1;
      }
      if (hunk.trivia === "whitespace" || hunk.trivia === "format" || hunk.trivia === "wrap") summary[hunk.trivia] += 1;
      else if (hunk.trivia === "moved" || partlyMoved) summary.moved += 1;
    }
  }
  summary.mostlyTrivia =
    summary.unknownFiles === 0 &&
    summary.explainedLines > 0 &&
    summary.changedLines <= maxChangedLines &&
    summary.changedLines < summary.explainedLines;
  return summary;
}

/**
 * The slimmed snapshot handed to the agent as `diff-manifest.json` (§3.1).
 * Generated files are left out (§13.1): the server files them itself. Hunks
 * keep their §13.3 `trivia` / `movedFrom` / `movedTo` hints.
 */
export interface DiffManifest {
  baseSha: string;
  headSha: string;
  truncated: boolean;
  files: Array<
    Pick<DiffFile, "fileId" | "oldPath" | "newPath" | "change" | "generated"> & {
      hunks: Array<Omit<DiffHunk, "lines">>;
    }
  >;
}

// ---------------------------------------------------------------------------
// §3.2 ReviewView (agent output)
// ---------------------------------------------------------------------------

export interface ReviewView {
  schemaVersion: 1;
  batch: {
    /** ≤ 60 chars: what this change does. */
    title: string;
    /** ≤ 400 chars. */
    summary: string;
  };
  /** 1–30 units. */
  units: ReviewUnit[];
  /** One evidence table for the whole view, referenced by id; ≤ 300 entries. */
  evidence: Evidence[];
  /**
   * §15.1.3: every unit id once, upstream first (data and config → core →
   * callers → UI / style → tests). After normalization it is always complete:
   * the agent's own units, then the server's synthetic ones.
   */
  readingOrder?: string[];
  /** §15.2.1: ≤ 120 chars, the behaviour this change alters. */
  intent?: string;
  /** §15.2.2: ≤ 300 chars, why the units are cut the way they are. */
  splitRationale?: string;
}

/** §15.1.3: what a unit is for; drives the reading-order fallback and how much of its diff shows. */
export type UnitRole = "core" | "wiring" | "mechanical";

export const UNIT_ROLES: readonly UnitRole[] = ["core", "wiring", "mechanical"];

/** §15.1.6 risk tags; at most two per unit, each backed by verified evidence. */
export type UnitRiskKind = "subtle" | "breaking" | "race" | "perf";

export interface UnitRisk {
  kind: UnitRiskKind;
  /** ≤ 80 chars. */
  note: string;
  evidenceIds: string[];
}

/** §15.1.6: one concrete input walked through the old and the new code path. Not verified: an agent's reasoning. */
export interface UnitTrace {
  /** ≤ 80 chars. */
  input: string;
  /** ≤ 8 steps, each side ≤ 60 chars; exactly one step diverges. */
  steps: Array<{ before?: string; after?: string; diverges?: true }>;
  /** Verified `source` evidence anchored in the unit's hunks: the line where the paths part. */
  evidenceId: string;
}

/**
 * §18.12: since the agent self-assessment, new views only carry `human` (every
 * unit the agent organized) and `static` (the server's generated-files unit).
 * `suggested` / `agentic` are left in old views only.
 */
export type ReviewTier = "human" | "suggested" | "agentic" | "static";

/** §18.12.1: how sure the agent is of its own review of a unit — never whether a person may skip it. */
export type SelfAssessmentLevel = "clean" | "concern" | "defect";

export const SELF_ASSESSMENT_LEVELS: readonly SelfAssessmentLevel[] = ["clean", "concern", "defect"];

/** §18.12.1: the words the page uses, after「agent：」. */
export const SELF_ASSESSMENT_LABELS: Record<SelfAssessmentLevel, string> = {
  clean: "没发现问题",
  concern: "觉得有问题",
  defect: "确定有问题",
};

export interface UnitSelfAssessment {
  level: SelfAssessmentLevel;
  /** ≤ 120 chars; the agent's own words, never rewritten by the server. */
  reason: string;
  evidenceIds: string[];
  /** §18.12.3: set when the server changed the level; `from` null means the agent gave none. */
  adjusted?: { from: SelfAssessmentLevel | null; reasons: string[] };
}

export interface ReviewUnit {
  /** "u1"…, unique within `units`. */
  unitId: string;
  /** ≤ 40 chars, phrased as a conclusion. */
  title: string;
  tier: ReviewTier;
  /** ≤ 120 chars. Since §18.12 only the server's own units carry one; an agent unit's is "". */
  tierReason: string;
  /** §18.12: absent on server-made units and on units of views made before it. */
  selfAssessment?: UnitSelfAssessment;
  /** At least one; every hunk belongs to exactly one unit (§4 V2). */
  hunkIds: string[];
  narrative: {
    /** ≤ 150 chars. */
    facts: RichText;
    /** ≤ 250 chars. */
    briefed: RichText;
    /** ≤ 500 chars. */
    explained: RichText;
    /** ≤ 500 chars. */
    guided: RichText;
  };
  flow?: ChangeFlow;
  /** ≤ 8 entries. */
  keyLines: KeyLine[];
  criteria?: AcceptanceCriteria;
  /** ≤ 6 entries. */
  blastRadius: BlastItem[];
  /** ≤ 3 entries. */
  conflicts: IntentConflict[];
  suggestion: UnitSuggestion;
  /** §15.1.3; the server fills it in when the agent left it out. */
  role?: UnitRole;
  /** §15.1.3: units to read before this one; existing, not itself, no cycles. */
  dependsOn?: string[];
  /** §15.2.4: non-generated files without hunks (binary, pure rename, mode only) that belong to this unit. */
  fileIds?: string[];
  trace?: UnitTrace;
  /** §15.1.6: ≤ 15 lines, ≤ 600 chars. */
  pseudocode?: string;
  risks?: UnitRisk[];
}

/**
 * Text segments; a segment with `evidenceId` renders as an underlined claim.
 * `cites` (§15.1.4, server-made from evidence ids the agent wrote into the
 * text) are further evidence for the same claim, rendered as small markers.
 */
export type RichText = Array<{ text: string; evidenceId?: string; cites?: string[] }>;

export interface ChangeFlow {
  /** "Commit" renders the heading as HOW COMMIT CHANGES. */
  subject: string;
  /**
   * Line range on `headSha`. Required from the agent, but V7 drops it when it
   * does not land inside the unit's hunks, so the normalized form may lack it.
   */
  anchor?: { path: string; startLine: number; endLine: number };
  /** ≤ 6 steps. */
  before: FlowStep[];
  /** ≤ 6 steps. */
  after: FlowStep[];
}

export interface FlowStep {
  /** ≤ 24 chars, usually a function name or an outcome. */
  label: string;
  tone: "normal" | "error" | "result";
  /** Label on the edge to the next step, e.g. "busy". */
  edge?: string;
  /** Loop count, rendered as "↻ ×3". */
  repeat?: number;
}

export interface KeyLine {
  path: string;
  /** New-side line on `headSha`, inside one of this unit's hunks. */
  line: number;
  /** Overwritten by the server with the real line text (§4 V7.code). */
  code: string;
  /** ≤ 120 chars. */
  note: string;
}

export interface AcceptanceCriteria {
  source: { kind: "issue"; iid: number; title: string };
  /** ≤ 10 entries. */
  items: CriterionItem[];
}

export type CriterionStatus = "done" | "not_done" | "no_evidence";

export interface CriterionItem {
  /** ≤ 80 chars. */
  text: string;
  status: CriterionStatus;
  /** ≤ 300 chars. */
  detail: string;
  evidenceIds: string[];
}

export interface BlastItem {
  /** ≤ 40 chars. */
  title: string;
  /** ≤ 300 chars. */
  detail: string;
  level: "info" | "warn" | "risk";
  evidenceIds: string[];
  /**
   * project-profile §2.5.6: set on the server-made entry for API changes used
   * downstream; the console expands it through `GET …/upstream-impact`.
   * Absent on agent entries and on views made before it.
   */
  upstreamImpact?: { changeSetId: string; changeIds: string[] };
}

export interface IntentConflict {
  conflictId: string;
  title: string;
  /** The added line the conflict sits on, inside this unit's hunks. */
  anchor: { path: string; line: number };
  sides: [ConflictSide, ConflictSide];
  /** Which side the current code follows; null when it cannot be told. */
  current: 0 | 1 | null;
  /** ≤ 200 chars. */
  note: string;
}

export interface ConflictSide {
  label: string;
  /** ≤ 120 chars. */
  statement: string;
  /** Must point at ticket / history / doc evidence. */
  evidenceId: string;
}

export type SuggestionVerdict = "approve" | "request_changes" | "needs_decision";

export interface UnitSuggestion {
  verdict: SuggestionVerdict;
  /** ≤ 5 entries; batch adoption (§6.3) works per item. */
  items: SuggestionItem[];
  /** Union of the items' `findingIndexes` (order kept, duplicates dropped), computed by the server. */
  findingIndexes: number[];
}

export interface SuggestionItem {
  /** Rewritten by the server to "<unitId>.s<n>", e.g. "u3.s1"; the agent's value is discarded. */
  itemId: string;
  /** ≤ 200 chars. */
  text: string;
  evidenceIds: string[];
  /** Review findings this item answers; batch adoption links their discussions per item. */
  findingIndexes: number[];
}

// ---------------------------------------------------------------------------
// §3.3 Evidence
// ---------------------------------------------------------------------------

export type Evidence =
  | SourceEvidence
  | DocEvidence
  | HistoryEvidence
  | TicketEvidence
  | GraphEvidence
  | FindingEvidence
  | GapEvidence
  | RunEvidence;

export type EvidenceKind = Evidence["kind"];

/** Every evidence entry has a short `label` (≤ 40 chars) shown next to its icon. */
export interface SourceEvidence {
  id: string;
  kind: "source";
  label: string;
  path: string;
  startLine: number;
  endLine?: number;
}

export interface DocEvidence {
  id: string;
  kind: "doc";
  label: string;
  path: string;
  quote: string;
  /** Pins the evidence next to a diff line; checked by V7. */
  at?: LineRef;
}

/** The only evidence kind that points at history rather than `headSha`. */
export interface HistoryEvidence {
  id: string;
  kind: "history";
  label: string;
  commitSha: string;
  quote?: string;
}

export interface TicketEvidence {
  id: string;
  kind: "ticket";
  label: string;
  issueIid: number;
  quote: string;
}

export interface GraphEvidence {
  id: string;
  kind: "graph";
  label: string;
  symbol: string;
  callers: Array<{ path: string; line: number }>;
}

export interface FindingEvidence {
  id: string;
  kind: "finding";
  label: string;
  findingIndex: number;
}

/** "Evidence is missing here" as a conclusion of its own; never verified, must be cited (§4 V6). */
export interface GapEvidence {
  id: string;
  kind: "gap";
  label: string;
  description: string;
  /** Pins the gap next to a diff line, e.g. the untested branch; checked by V7. */
  at?: LineRef;
}

/** §18.4.1: JUnit test case status, as GitLab's test report states it (`success` reads `passed`). */
export type RunTestStatus = "passed" | "failed" | "skipped" | "error";

export const RUN_TEST_STATUSES: readonly RunTestStatus[] = ["passed", "failed", "skipped", "error"];

/**
 * §18.4.1 real run evidence: a JUnit test case of a pipeline on `headSha`,
 * a screenshot a task of this merge request took with the test
 * environment's browser, or both. At least one part is present; the agent
 * copies every id from `context.json` `runs` (§18.4.3).
 */
export interface RunEvidence {
  id: string;
  kind: "run";
  label: string;
  test?: {
    pipelineId: number;
    jobId: number;
    /** The report's test suite; GitLab names it after the job. */
    suite?: string;
    classname?: string;
    name: string;
    /** What the agent says; checked against the report (V20.status). */
    status: RunTestStatus;
  };
  browser?: { taskId: string; operationId: string };
}

/** §18.4.1: what the server read while verifying a `run` evidence; never from the agent. */
export interface RunEvidenceDetail {
  test?: {
    status: RunTestStatus;
    suite: string;
    classname?: string;
    jobName: string;
    /** Absent for a parallel group: the case ran in one shard, not provably the cited one. */
    jobWebUrl?: string;
    /** Number of parallel shards GitLab merged into this suite, when more than one. */
    parallelJobs?: number;
    pipelineWebUrl?: string;
    durationMs?: number;
    /** First 300 characters of the failure output, for failed / error. */
    failureMessage?: string;
  };
  browser?: {
    /** Relative to the task's browser directory; served by `/api/tasks/:taskId/browser-artifacts/file?path=`. */
    screenshotPath?: string;
    videoPath?: string;
    /** Where in the recording this step happened. */
    videoTimeMs?: number;
    action?: string;
    url?: string;
  };
}

/** A new-side line on `headSha`. */
export interface LineRef {
  path: string;
  line: number;
}

// ---------------------------------------------------------------------------
// §3.4 Fields the server adds while normalizing
// ---------------------------------------------------------------------------

export type EvidenceVerificationStatus = "verified" | "unverified" | "not_applicable";

export interface EvidenceVerification {
  /** `gap` is always `not_applicable`. */
  verification: EvidenceVerificationStatus;
  /** Why the evidence could not be verified. */
  verificationNote?: string;
  /**
   * Where the evidence sits in the diff, for the right-hand annotations.
   * source: first added line of its range, else first context line; graph:
   * first caller on a diff line; doc / gap: its `at`, once V7 accepted it.
   */
  anchor?: { hunkId: string; newLine: number };
  /** §18.4.1: `run` evidence only, once verified. */
  run?: RunEvidenceDetail;
}

/** Element type of the normalized `evidence[]`. */
export type VerifiedEvidence = Evidence & EvidenceVerification;

export interface NormalizedUnit extends ReviewUnit {
  hunkCount: number;
  /** Server-made units: 「未归类变更」 (V2) and 「生成文件」 (§13.1). */
  synthetic?: true;
  /**
   * §17.1: stands in for a group that is not organized yet, in the partial
   * content of a GENERATING view. One per `pending` group (`g5.p1`), always
   * `synthetic`, covering the group's hunks so the file view stays complete.
   * Never in a READY view.
   */
  placeholder?: true;
  /** §13.2: the group the unit belongs to; "g1" for a view organized in one round. */
  groupId: string;
  /**
   * §16: the unit was carried over from an earlier view of the same lifecycle
   * instead of being organized again; it was re-normalized and its evidence
   * re-verified on this head.
   */
  carriedFrom?: ReviewUnitCarriedFrom;
  /**
   * §15.3.1: a unit organized again (no `carriedFrom`) whose changed lines
   * overlap a unit of the baseline view — the lifecycle's last READY view on
   * another head — by a Jaccard similarity of at least
   * `REVIEW_UNIT_MATCH_MIN_SIMILARITY`. Computed by the server once, at
   * normalization; never taken from the agent.
   */
  matchedPrevious?: ReviewUnitMatch;
  /**
   * §18.13.9 V21: units the server merged into this one — a unit of only tests
   * folded into the decision it verifies, or a wiring / mechanical unit with
   * nothing to judge folded into the decision it serves. Written by the server
   * only; an agent's is dropped.
   */
  absorbed?: AbsorbedUnit[];
  /**
   * §18.15 V22: the unit's source files fall apart into these islands on the
   * head's code index — no call, render, reference, shared use or short path
   * through unchanged code joins one island to another. Largest first, paths
   * sorted. Written by the server only, when the index covers at least two of
   * the unit's non-test files; the unit is never split for it.
   */
  islands?: string[][];
}

/** §18.13.9: what is left of a unit V21 merged into another. */
export interface AbsorbedUnit {
  unitId: string;
  title: string;
  /** `test`: V21.test_fold; `serve`: V21.serve_fold. */
  kind: "test" | "serve";
  hunkIds: string[];
  /** Its `narrative.briefed` as plain text, ≤ 250 chars. */
  summary: string;
}

const TEST_PATH = /(^|\/)(__tests__|tests?|spec|testdata|fixtures?)\/|\.(test|spec)\.[^/]+$|_test\.go$|(^|\/)test_[^/]+\.py$|_test\.py$/i;

/**
 * §18.13.9: a test or test-fixture file, by its path alone. V21 uses it to tell
 * a unit of only tests; the unit page lists such files under「测试」.
 */
export function isTestPath(path: string): boolean {
  return TEST_PATH.test(path);
}

/** §18.13.9 file-name stem: `foo.test.ts`, `foo_test.go`, `test_foo.py` and `foo.ts` all give `foo`. */
export function pathStem(path: string): string {
  const base = path.slice(path.lastIndexOf("/") + 1);
  const stem = base.replace(/^test_/, "").split(".")[0]!;
  return stem.replace(/_test$/, "").toLowerCase();
}

/** §16: where a carried unit came from. */
export interface ReviewUnitCarriedFrom {
  viewId: string;
  headSha: string;
  /** The unit's id in that view. */
  unitId: string;
}

/** §15.3.1: the baseline unit a re-organized unit corresponds to. */
export interface ReviewUnitMatch extends ReviewUnitCarriedFrom {
  /** Jaccard similarity of the two units' changed lines, 0–1. */
  similarity: number;
}

/** §15.3.1: below this Jaccard similarity a unit has no counterpart in the other version. */
export const REVIEW_UNIT_MATCH_MIN_SIMILARITY = 0.3;
/**
 * §15.3.4: a unit of one version counts as covering a unit of the other when
 * it holds at least this share of the other's changed lines — how splits,
 * merges and "no successor" are told apart.
 */
export const REVIEW_UNIT_COVER_MIN_RATIO = 0.2;

/** §16: how an incrementally recomputed view was put together. Hunk counts are non-generated hunks. */
export interface ReviewViewIncremental {
  baselineViewId: string;
  baselineHeadSha: string;
  totalHunks: number;
  /** Hunks of the carried units. */
  carriedHunks: number;
  /** Hunks handed to unit rounds, new groups included. */
  rerunHunks: number;
  carriedUnits: number;
  /** Groups carried whole: no agent round ran for them. */
  carriedGroups: number;
  /** Groups that ran a unit round, new groups included. */
  rerunGroups: number;
  /** Groups planned for hunks no baseline group could take. */
  newGroups: number;
}

/**
 * §13.2: a business-level group of units. A view organized in one round has
 * exactly one, "g1", titled after `batch.title`; the console hides the group
 * level then.
 */
export interface ReviewGroup {
  /** "g1"…. */
  groupId: string;
  /** ≤ 40 chars. */
  title: string;
  /** ≤ 200 chars. */
  summary: string;
  /** The group's units, in the agent's order. */
  unitIds: string[];
  hunkCount: number;
  /**
   * `failed`: the group's hunks are covered by a synthetic 「未整理」 unit.
   * `pending` (§17.1, partial content only): the group's round has not
   * finished; one `placeholder` unit covers its hunks. A view that stops
   * before every group is done turns its pending groups into `failed`.
   */
  status: "ok" | "failed" | "pending";
  /** Server fallback groups such as 「其他改动」. */
  synthetic?: true;
  /**
   * §18.13.2: groups to read before this one, as the plan round declared them.
   * Unit rounds only see their own group, so units never depend across groups;
   * this is where the group graph learns how groups connect. Absent on views
   * planned before it.
   */
  dependsOn?: string[];
}

export interface NormalizedReviewView extends Omit<ReviewView, "units" | "evidence"> {
  /**
   * Always present on views normalized since §13.2. Views stored before that
   * lack it; `GET /api/review-views/:id` fills in the single "g1" group.
   */
  groups: ReviewGroup[];
  units: NormalizedUnit[];
  evidence: VerifiedEvidence[];
  /** §16: present when the view was recomputed incrementally from an earlier one. */
  incremental?: ReviewViewIncremental;
  /** §15.1.1: how the page lays the view out by default; absent on older views, read as "units". */
  layout?: ReviewLayout;
  /** §15.2.1: the issues the MR is linked to, from the ticket context the server collected. */
  linkedIssues?: ReviewViewLinkedIssue[];
  /** §15.2.4: what no unit covers. */
  coverage?: ReviewViewCoverage;
  /**
   * §18.5 ②: the units' `dependsOn` came from the head's code index (real
   * calls, component uses, types, route-meta permission keys) instead of the
   * agent's declaration; absent when the agent's declaration stands.
   */
  dependencySource?: ReviewViewDependencySource;
  /**
   * §18.15: the view is read outside in — each group from its entry to what
   * the entry calls — and `dependsOn` names where the reader comes from (the
   * caller, page or route; for a tests-only unit, the unit it verifies).
   * Absent on views made before: their `dependsOn` points the other way
   * (the definitions to read first) and the console keeps the old wording.
   */
  readingPath?: ReviewViewReadingPath;
}

/** §18.15: how the reading order was settled and where each group starts. */
export interface ReviewViewReadingPath {
  direction: "outside-in";
  /** `code-index`: checked (and, by V23, reordered) against the head's code index; `agent`: the agent's order stands. */
  source: "code-index" | "agent";
  /**
   * Entry units: in their group, no unit leads to them and they lead to at
   * least one. A group whose units do not lead to each other has none.
   */
  entries: string[];
  /** Units V23 moved inside their group; 0 when the agent's order already ran outside in. */
  reordered: number;
  /** V23 changed the order of the groups. */
  groupsReordered?: true;
}

/** §18.5 ②: where the code index came from and what it decided. */
export interface ReviewViewDependencySource {
  kind: "code-index";
  /** The head the index was built on (the view's own). */
  headSha: string;
  /** Units whose dependencies the index decided (those with a hunk in an indexed file). */
  units: number;
  /** Dependencies listed after the reading-order rule (§15.1.3: no cycles). */
  dependencies: number;
}

/** §15.1.1: "diff" for small merge requests (the full diff first, units as side notes), "units" otherwise. */
export type ReviewLayout = "diff" | "units";

export interface ReviewViewLinkedIssue {
  iid: number;
  title: string;
  webUrl?: string;
}

export interface ReviewViewCoverage {
  /** Non-generated files without hunks that no unit's `fileIds` names. */
  unassignedFiles: Array<{ fileId: string; path: string; reason: "binary" | "renamed" | "mode" | "no_hunks" }>;
  /** Non-generated files cut by `REVIEW_VIEW_MAX_FILE_LINES`: changed lines the view does not show. */
  truncatedFiles: Array<{ fileId: string; path: string; omittedLines: number; unitIds: string[] }>;
}

export interface ValidationIssue {
  /** "V2.unassigned", "V5.downgrade"…, numbered after §4. */
  rule: string;
  /** JSON path, e.g. "units[2].criteria.items[1]". */
  path: string;
  /** Chinese, operator-facing. */
  message: string;
}

export interface ValidationReport {
  /** Non-empty → the view is FAILED (or SUPERSEDED for V9). */
  fatal: ValidationIssue[];
  /** Problems the server fixed itself: downgrades, truncation, synthetic units. */
  repairs: ValidationIssue[];
  warnings: ValidationIssue[];
}

// ---------------------------------------------------------------------------
// §5 / §6.1 Persistence status and the read API
// ---------------------------------------------------------------------------

/**
 * `EXPIRED` (§18.3.1) is a tombstone: retention cleared the content of an aged-out
 * view of an older generation but kept the row so the version list can show it.
 * Every read by id treats it as deleted.
 */
/** §20.4 `DEFERRED`: built on the first open (generation timing `on_open`); no task, no content yet. */
export type ReviewViewStatus = "GENERATING" | "READY" | "FAILED" | "SKIPPED" | "SUPERSEDED" | "CLOSED" | "EXPIRED" | "DEFERRED";

export interface ReviewViewStats {
  units: number;
  humanUnits: number;
  hunks: number;
  changedLines: number;
  evidence: number;
  unverified: number;
  tokens?: number;
  /** §16: units carried from the baseline view. */
  carriedUnits?: number;
  /** §16: non-generated hunks an agent organized again. */
  rerunHunks?: number;
  /**
   * §15.4: tokens of the automatic comparison round (§15.3.2); `tokens`
   * then counts the view alone. 0 when the round was skipped.
   */
  compareTokens?: number;
}

/**
 * §13.2: generation progress of a batched view, shown as「整理中 · 第 3/8 组」. Written by the batch runner.
 * §17: since groups run in parallel and are published as they finish, a
 * GENERATING view may also carry partial `content`; `groupsDone` counts the
 * groups that finished (organized or failed), in any order.
 */
export interface ReviewViewProgress {
  phase: "plan" | "units";
  groupsDone: number;
  groupsTotal: number;
  /**
   * §13.8-2: the planned groups and how far each got. Written once the plan
   * round is over, so absent while `phase = "plan"`.
   */
  groups?: ReviewViewProgressGroup[];
}

export interface ReviewViewProgressGroup {
  /** "g1"…, the id the group gets in the finished view. */
  groupId: string;
  title: string;
  /** `failed`: the round failed or its output was fatal; the finished view covers it with「未整理」. */
  status: "done" | "running" | "pending" | "failed";
}

export interface ReviewViewMeta {
  id: string;
  projectId: number;
  mergeRequestIid: number;
  generation: number;
  headSha: string;
  status: ReviewViewStatus;
  statusReason: string | null;
  /** `Task.agent` of the view task, or of the review task while there is none. */
  agent: AgentName;
  reviewTaskId: string;
  viewTaskId: string | null;
  createdAt: string;
  readyAt: string | null;
  closedAt: string | null;
  stats: ReviewViewStats | null;
  /** §13.2; null when the view is organized in one round or not generating. */
  progress: ReviewViewProgress | null;
}

export interface ReviewViewViewerState {
  viewedHunkIds: string[];
  /** Units the viewer has decided on — "Needs your decision 0/4". */
  decidedUnitIds: string[];
  /**
   * §15.1.7: the viewer's own fold overrides, keyed by hunk id or
   * `file:<fileId>`; everything absent follows the default fold rules.
   */
  fold?: ReviewViewFoldOverrides;
  /**
   * §19.3.4: full-diff hunks seen only in part, from a comparison diff: the
   * indexes of their changed lines (add / del, context left out) already
   * seen. A hunk whose every changed line is seen moves to `viewedHunkIds`.
   */
  seenLines?: Record<string, number[]>;
  /** §19.5.1: set once when this state was carried from an earlier version, on the reader's first visit. */
  carry?: ReviewViewViewerCarry;
}

export type ReviewViewFoldState = "open" | "closed";

export type ReviewViewFoldOverrides = Record<string, ReviewViewFoldState>;

/** `PUT /api/review-views/:id/viewer`: each field present replaces the stored one whole. */
export type ReviewViewViewerUpdate = Partial<ReviewViewViewerState>;

export interface ReviewViewFindingDiscussion {
  findingIndex: number;
  discussionId: string;
  noteUrl: string;
}

/**
 * §13.8-1: the signed-in GitLab user. Named `currentUser` because the view
 * response's `viewer` already holds the 已看 / 已决定 state.
 */
export interface ReviewViewUser {
  username: string;
  name: string;
  avatarUrl?: string;
}

/** `GET /api/review-views/:id`. */
export interface ReviewViewResponse {
  view: ReviewViewMeta;
  /** §13.8-1: who is looking; null when not signed in through GitLab. */
  currentUser: ReviewViewUser | null;
  capabilities: ReviewViewCapabilities;
  /**
   * The full snapshot, or (§13.4) only its structure: when the diff has more
   * than `REVIEW_VIEW_INLINE_DIFF_LINES` lines, every hunk's `lines` is left
   * out and `diffLinesOmitted` is true.
   */
  diff?: DiffSnapshot;
  /** §13.4: hunk lines must be fetched per file from `GET /api/review-views/:id/files/:fileId`. */
  diffLinesOmitted?: boolean;
  /** §13.9: computed from the full snapshot on every read; present whenever `diff` is. */
  triviaSummary?: DiffTriviaSummary;
  content?: NormalizedReviewView;
  validation?: ValidationReport;
  viewer?: ReviewViewViewerState;
  mergeRequest: {
    title: string;
    webUrl: string;
    sourceBranch: string;
    targetBranch: string;
    state: string;
  };
  /** A newer view of the same lifecycle, while this one is being superseded. */
  /** `files` (§19.2): the newer view is still GENERATING but its diff is out, so its file view opens. */
  newer?: { id: string; status: ReviewViewStatus; files?: boolean };
  /** True once the view is CLOSED. */
  readOnly: boolean;
  /** §15.3.2: how the baseline view's suggestion items fared; absent when no comparison ran. */
  previousComparison?: ReviewViewPreviousComparison;
  /** §18.8: hover types and new diagnostics; absent when the view has no index (feature off, older view, no code files). */
  hover?: ReviewViewHoverSummary;
  /** `closedAt + min(reviewViewTtlDays, closedLifecycleTtlDays)` — when retention deletes the view. */
  expiresAt?: string;
  findingDiscussions?: ReviewViewFindingDiscussion[];
  /** project-profile-design §2.2.10: what the profile filter kept off GitLab; Reporter+ only, absent with none. */
  profileFiltered?: ReviewViewProfileFiltered;
  /** §20.6: how this view's generation started and how long it may take; absent from servers before §20. */
  generationInfo?: ReviewViewGenerationInfo;
}

/** §20.6: what the page needs to say about an open-triggered or deferred generation. */
export interface ReviewViewGenerationInfo {
  /** What started the latest generation; absent before the first one (DEFERRED) or on rows from before tracking. */
  trigger?: ReviewViewGenerationTrigger;
  /** Who started it (the view task's trigger actor). */
  triggeredBy?: { username: string; name?: string };
  /** When the view task started running; absent while it queues. */
  startedAt?: string;
  /** The view task is still waiting for a slot. */
  queued?: boolean;
  /** §20.6.1, while GENERATING. */
  estimate?: ReviewViewEstimate;
  /** §20.5, while DEFERRED: whether this reader's open may start it, and if not why. */
  deferred?: { canStart: boolean; blocked?: ReviewViewStartBlock; reason?: string };
  /**
   * Phase 2 2.3-7: why the latest generation did not resume the review's session (it started cold), in Chinese.
   * Only for a view task that ran on AX; a Docker deployment's view never has it.
   */
  notResumed?: { reason: string };
}

/** §20.6.1: a range from history (`history`) or the fixed table (`default`). */
export interface ReviewViewEstimate {
  lowSeconds: number;
  highSeconds: number;
  basis: "history" | "default";
  /** Views the history range was computed from; 0 for `default`. */
  samples: number;
}

/**
 * §20.5 why a deferred view is not started on this open: the switch was turned
 * off since (`disabled`), the review task is gone (`review_task_unavailable`),
 * the lifecycle moved on (`stale`), or the reader may not start it
 * (`login_required` / `bot`).
 */
export type ReviewViewStartBlock = "disabled" | "review_task_unavailable" | "stale" | "login_required" | "bot";

/** `POST /api/review-views/:id/start`. */
export interface ReviewViewStartResponse {
  status: ReviewViewStatus;
  /** True when this request created and bound the view task. */
  started: boolean;
}

/**
 * What the current user may do with the view, computed by the server; the
 * console only enables or disables buttons from this, never infers it.
 */
export interface ReviewViewCapabilities {
  /** The current viewer can submit a private question on this exact AX view. */
  privateQuestions?: boolean;
  /** Read retained and shared conversations even without a personal model credential. */
  reviewQuestionsReadOnly?: boolean;
  /** The viewer may read retained questions on this older view without continuing a turn. */
  privateQuestionHistory?: boolean;
  regenerate: boolean;
  rebuildTypes?: boolean;
  approve: boolean;
  adopt: boolean;
  editViewer: boolean;
  /** §13.5: start a new diff comment (immediately or as a draft). False on a SUPERSEDED view. */
  comment: boolean;
  /**
   * §13.8-5: every other comment write — reply, resolve / reopen, reactions,
   * editing or deleting one's own note, and adding, editing, deleting or
   * publishing drafts. Still true on a SUPERSEDED view, false once CLOSED.
   */
  reply: boolean;
}

export interface ReviewViewCapabilityInput {
  /** The MR lifecycle is OPEN. */
  lifecycleOpen: boolean;
  /** Developer or above on the project. */
  isDeveloper: boolean;
  /** Signed in through GitLab OAuth with a write scope. */
  hasWriteOAuth: boolean;
  /** Signed in through GitLab OAuth at all. */
  isLoggedIn: boolean;
  /** The view has at least one `SuggestionItem`. */
  hasSuggestionItems: boolean;
  /**
   * The server implements `POST /api/review-views/:id/actions` (§6.3, P3).
   * Until it does, approve and adopt are always false so the console never
   * enables a button whose request would 404.
   */
  actionsAvailable: boolean;
  /** The view has a DiffSnapshot to anchor new comments on. */
  hasDiff: boolean;
}

/**
 * §6.1 capabilities:
 *
 *   - regenerate: Developer+, lifecycle OPEN, status FAILED / READY / SUPERSEDED.
 *   - approve: the actions API exists (`actionsAvailable`), write OAuth and status READY. The lifecycle must also be OPEN:
 *     a READY row whose lifecycle just closed is about to become CLOSED, and
 *     GitLab would refuse the approval anyway.
 *   - adopt: as approve, plus at least one suggestion item.
 *   - editViewer: signed in and not CLOSED.
 *   - reply (§13.5): write OAuth, lifecycle OPEN and not CLOSED. A SUPERSEDED
 *     view keeps it: old discussions can still be answered, as on GitLab.
 *   - comment (§13.5): as reply, plus a diff to anchor on and a view that is
 *     not SUPERSEDED (its head is no longer the MR's).
 */
export function reviewViewCapabilities(status: ReviewViewStatus, input: ReviewViewCapabilityInput): ReviewViewCapabilities {
  const regenerable = status === "FAILED" || status === "READY" || status === "SUPERSEDED";
  const approve = input.actionsAvailable && input.hasWriteOAuth && input.lifecycleOpen && status === "READY";
  const reply = input.hasWriteOAuth && input.lifecycleOpen && status !== "CLOSED";
  return {
    regenerate: input.isDeveloper && input.lifecycleOpen && regenerable,
    approve,
    adopt: approve && input.hasSuggestionItems,
    editViewer: input.isLoggedIn && status !== "CLOSED",
    comment: reply && input.hasDiff && status !== "SUPERSEDED",
    reply,
  };
}

/** §13.4 / §13.8-7 `GET /api/review-views/:id/files/:fileId`: one file's hunks, every one with its lines. */
export interface ReviewViewFileResponse {
  fileId: string;
  hunks: DiffHunk[];
  /**
   * §18.8.3: this file's slice of the hover index; absent while there is none for the file.
   * §18.8.4: while the index is `pending`, a server writing results per file returns the slice
   * as soon as this file's is written (`{ tokens: [], diagnostics: [] }` when it has nothing).
   */
  hover?: ReviewViewHoverFile;
  /** §18.8.4 / §18.8.5 incremental: the index is pending and this file's slice is not final yet (absent or partly written; it may grow). */
  hoverPending?: true;
  /**
   * §18.8.17 with `hoverPending`: the file's diff lines are final, only its
   * unchanged lines (outside every hunk) may still grow.
   */
  hoverPendingUnchanged?: true;
}

// ---------------------------------------------------------------------------
// §18.8 Hover types and new diagnostics
// ---------------------------------------------------------------------------

/**
 * `pending`: still computing, within the prepare budget or as a backfill
 * after it (§18.8.5; the page shows 「类型信息生成中，稍后刷新页面即可查看」
 * and does not poll for it). The other three are final, each with a reason
 * when not `ready`.
 */
export type ReviewViewHoverStatus = "pending" | "ready" | "partial" | "unavailable";

/** One language's tool, e.g. `ts: { tool: "typescript", version: "5.9.3" }`. */
export interface ReviewViewHoverSource {
  tool: string;
  version: string;
}

/**
 * Where an identifier is defined:
 *
 *   - `external` set: in a dependency or the standard library, e.g.
 *     `@vue/reactivity@3.3.13` or `typescript@5.9.3 (lib)`; never linked;
 *   - `fileId` set: in a file of this diff; the page jumps to the hunk holding
 *     `line`, or falls back to GitLab when no hunk shows it;
 *   - otherwise: a repo file outside the diff; linked to GitLab at `headSha`.
 *
 * §18.8.15 `side: "base"` (a deleted line's token, or a symbol it reaches):
 * `path` and `line` are on `baseSha`, `fileId` is the diff file whose old path
 * it is, the page jumps to the hunk's old side and links GitLab at `baseSha`.
 */
export interface ReviewViewHoverDef {
  /** Repo-relative path on `headSha` (on `baseSha` with `side: "base"`); for `external`, the path inside the package. */
  path: string;
  line: number;
  /** A module specifier opens the file at line 1 and lists imports of the file itself. */
  module?: true;
  /**
   * §18.8.18 the name's column as the extractor reports it (TS: UTF-16,
   * Go: bytes; 1-based): with `path` and `line` it keys the definition's
   * references, so two names declared on one line stay apart. Absent in
   * indexes made before it.
   */
  col?: number;
  fileId?: string;
  external?: string;
  side?: "base";
  /**
   * §18.8.14 the declaration's whole range (doc comment and decorators
   * included, so `startLine` may be above `line`); absent when the extractor
   * could not tell, and the peek then shows `line` with a little context.
   */
  startLine?: number;
  endLine?: number;
  /** §18.8.14 for `external`: the key of its stored declaration snippet in `ReviewViewHoverIndex.snippets`. */
  snippet?: string;
  /**
   * §18.8.14 for `external`: the file's path under the hover dependency cache
   * (`<REVIEW_VIEW_HOVER_ROOT>/cache`), `/`-separated — `node/<entry>/…`,
   * `go/mod/…` or `go/goroot/<version>/src/…`. The peek reads the whole file
   * from there while the cache keeps it. Absent in indexes made before it, and
   * for files outside the cache (the bundled TypeScript's lib).
   */
  cachePath?: string;
}

/** The file header addresses the new path of a source file in the displayed diff. */
export function reviewFileDefinition(file: DiffFile | undefined): ReviewViewHoverDef | undefined {
  if (!file?.newPath || file.binary || file.generated || file.change === "deleted" || !/\.(?:[cm]?ts|tsx|vue)$/i.test(file.newPath) || /\.d\.ts$/i.test(file.newPath)) return undefined;
  return { fileId: file.fileId, path: file.newPath, line: 1, module: true };
}

/**
 * §18.8.14 why a dependency's peek shows the stored snippet, not the whole file:
 * `not_recorded` the index has no `cachePath` for it; `evicted` the cache entry
 * was removed since (LRU, disk watermark); `too_large` over 2 MB; `unreadable`
 * not a text file or a read error; `rejected` the path left the cache.
 */
export type ReviewViewDependencyFallback = "not_recorded" | "evicted" | "too_large" | "unreadable" | "rejected";

/**
 * §18.8.14 a dependency's (or the standard library's) declaration, stored at
 * extraction because the server cannot read `node_modules`, `GOROOT` or the
 * module cache: lines from the doc comment to the end of the declaration,
 * function bodies left out, original line numbers kept (`start` is the first).
 * The per-snippet cap is anchored on the declaration: its own lines are kept
 * first, then the doc comment nearest it, so a long comment loses its top.
 */
export interface ReviewViewHoverSnippet {
  start: number;
  lines: string[];
  /** Cut at the per-snippet cap: the declaration goes on past the last line. */
  truncated?: boolean;
  /**
   * Lines of the doc comment dropped from its top to fit the cap (`start` is
   * past them). Absent in snippets stored before this field (§18.8.14).
   */
  commentOmitted?: number;
  /**
   * Index in `lines` of the first `…` standing for an elided function body:
   * from there on the lines are no longer at `start + index` in the file, so
   * the peek shows no line numbers for them.
   */
  elidedAt?: number;
}

/**
 * §18.8.18 one place a definition is used: repo path on `headSha`, 1-based
 * line and column (UTF-16), the name's length, and the line as a reader sees
 * it (indentation dropped, at most 160 characters; `textCol` is the name's
 * 0-based offset in it).
 */
export interface ReviewViewHoverReference {
  path: string;
  line: number;
  col: number;
  len: number;
  text?: string;
  textCol?: number;
  /** An assignment's target or a `++` / `--` operand. */
  write?: true;
  /** The function, method or component the place is in. */
  in?: string;
}

/** §18.8.18 the uses of one definition, as stored: the first `refs` (at most 100), and how many there are. */
export interface ReviewViewHoverReferenceSet {
  total: number;
  refs: ReviewViewHoverReference[];
  /** The search did not cover everything: 「只搜索了 N / M 个包」, 「另有 N 个 TypeScript 工程未搜索」. */
  partial?: string;
}

/**
 * §18.8.18 why a definition has no stored references: `budget` the pass ran
 * out of time or count; `too_many` one definition took longer than its
 * limit; `lib_global` a TS standard-library global (never looked up);
 * `size_cap` dropped to fit the size caps; `error` the language service failed.
 */
export type ReviewViewHoverReferenceSkip = "budget" | "too_many" | "lib_global" | "size_cap" | "error";

/** §18.8.18 what the extractors' references pass left for a view (`ReviewViewHoverIndex.references`). */
export interface ReviewViewHoverReferenceTable {
  /** Keyed by definition key (`referenceKeyOf`). */
  sets: Record<string, ReviewViewHoverReferenceSet>;
  skipped: Record<string, ReviewViewHoverReferenceSkip>;
  /** What was searched: TypeScript project directories, 「N 个 Go 包」. */
  scope?: string[];
}

/** One identifier on a new-side line. `col` is 1-based, in UTF-16 code units of the line text. */
export interface ReviewViewHoverToken {
  line: number;
  col: number;
  len: number;
  /** Type or signature as the IDE shows it; at most 1000 characters. */
  hover: string;
  /** The doc comment's first sentence. */
  doc?: string;
  def?: ReviewViewHoverDef;
  /** §18.8.12: the type names in `hover` the card lets one drill into. Absent: plain text. */
  refs?: ReviewViewHoverRef[];
  /** §18.8.21 a component tag (「组件 DemoDialog（…）」): its card gets「类型 | 文档」tabs. */
  component?: ReviewViewHoverComponentRef;
  /** §18.8.21 an attribute of a component tag: a prop, an event (`@x`) or a slot (`#x`). */
  member?: ReviewViewHoverMember;
}

/**
 * §18.8.21 which component a tag or attribute belongs to. `doc` keys
 * `ReviewViewHoverFile.componentDocs` (and the full page behind
 * `GET …/component-docs/:key`); absent when no documentation was found, the
 * summary's `componentDocs.packages` then says why.
 */
export interface ReviewViewHoverComponentRef {
  /** PascalCase, e.g. `DemoDialog`. */
  name: string;
  /** e.g. `@example-ui/core`; absent for a repo's own component. */
  package?: string;
  doc?: string;
}

export type ReviewViewComponentMemberKind = "prop" | "event" | "slot";

export interface ReviewViewHoverMember extends ReviewViewHoverComponentRef {
  kind: ReviewViewComponentMemberKind;
  /** camelCase (`closeOnClickOutside`); `v-model` is `modelValue`. */
  member: string;
  /** The JSDoc on the prop's declaration, when it has one. */
  jsdoc?: { default?: string; description?: string };
}

/** §18.8.21 one row of a component documentation's props / events / slots table. */
export interface ReviewViewComponentDocMember {
  /** As written in the table (`modelValue/v-model`). */
  label: string;
  /** The names it stands for, camelCase (`modelValue`, `vModel`). */
  names: string[];
  type?: string;
  default?: string;
  options?: string;
  /** An event's or slot's parameters. */
  params?: string;
  description?: string;
}

export type ReviewViewComponentDocSourceKind = "package" | "configured" | "homepage";

/** §18.8.21 what a component's card needs, sent with each slice that uses the component (1–4 KB). */
export interface ReviewViewComponentDocCard {
  component: string;
  package: string;
  /** The page's title in llms.txt (`Dialog`). */
  title: string;
  /** The llms.txt entry's summary, or the page's first paragraph; a sub-component's own section's first paragraph when it has one. */
  summary?: string;
  /**
   * §18.8.21 a sub-component documented on its parent's page (`DemoDropdownItem`
   * on Dropdown's): the page's title, how it was found (a table heading naming
   * it, a mention, or the longest name prefix — summary only), and whether
   * `summary` is its own section's.
   */
  parent?: { title: string; via: "heading" | "mention" | "prefix"; section?: true };
  props: ReviewViewComponentDocMember[];
  events: ReviewViewComponentDocMember[];
  slots: ReviewViewComponentDocMember[];
  source: { kind: ReviewViewComponentDocSourceKind; url: string };
}

/** §18.8.21 a block of a documentation page; the page renders these, never HTML. Inline text keeps `code` in backticks. */
export type ReviewViewDocBlock =
  | { kind: "heading"; level: 2 | 3 | 4; text: string }
  | { kind: "paragraph"; text: string }
  | { kind: "code"; lang?: string; text: string; truncated?: true }
  | { kind: "table"; header: string[]; rows: string[][] }
  | { kind: "list"; items: string[] }
  | { kind: "note"; text: string };

/** §18.8.21 `GET /api/review-views/:id/component-docs/:key`: the whole page. */
export interface ReviewViewComponentDoc extends ReviewViewComponentDocCard {
  blocks: ReviewViewDocBlock[];
  /** Cut at the per-component cap (from the end; the member tables are kept). */
  truncated?: true;
}

/** §18.8.21 how a package's documentation was looked up. */
export interface ReviewViewComponentDocPackage {
  package: string;
  /** `ready`: an llms.txt was read; `none`: none found anywhere; `error`: a fetch failed. */
  status: "ready" | "none" | "error";
  source?: ReviewViewComponentDocSourceKind;
  /** The llms.txt read (or tried last). */
  url?: string;
  reason?: string;
}

/**
 * §18.8.12 a type name inside a hover or a symbol's declaration text, as
 * `[at, at + len)` of that text (UTF-16, 0-based). `id` keys the file's
 * `symbols`; without it the name could not be resolved (「未能解析」).
 */
export interface ReviewViewHoverRef {
  at: number;
  len: number;
  id?: string;
}

/** `component`: §18.8.20 a Vue component, its text the props / emits / slots read off its type. */
export type ReviewViewHoverSymbolKind = "interface" | "type" | "class" | "enum" | "function" | "variable" | "namespace" | "component";

/** §18.8.12 one declaration a hover names: what the card shows when one drills into it. */
export interface ReviewViewHoverSymbol {
  name: string;
  kind: ReviewViewHoverSymbolKind;
  /** The declaration as written (a class's bodies elided), at most 1000 characters. */
  text: string;
  doc?: string;
  def?: ReviewViewHoverDef;
  /** Type names in `text`; a name deeper than two levels links only to a symbol already in the table. */
  refs?: ReviewViewHoverRef[];
  /** `text` was cut at a line end. */
  truncated?: boolean;
}

/** A diagnostic `headSha` has and `baseSha` does not (§18.8.1 keying). */
export interface ReviewViewHoverDiagnostic {
  /** New-side line. */
  line: number;
  /** 1-based; absent for a diagnostic without a position. */
  col?: number;
  /** Squiggle length; absent when the tool gives no span. */
  len?: number;
  severity: "error" | "warning";
  /** e.g. `TS2345`. */
  code?: string;
  /** Repo paths only: the runner's checkout path is rewritten (§18.8.8 risk 8). */
  message: string;
  /** Label tool, e.g. `tsc`; the page shows `${source} ${code}`. */
  source: string;
}

export interface ReviewViewHoverFile {
  tokens: ReviewViewHoverToken[];
  diagnostics: ReviewViewHoverDiagnostic[];
  /** The file was cut at `REVIEW_VIEW_HOVER_MAX_TOKENS_PER_FILE`. */
  truncated?: boolean;
  /**
   * §18.8.12 the symbols this file's tokens reach (through `refs`, then the
   * symbols' own `refs`), keyed by the view-wide id: equal ids in two files'
   * slices are the same symbol.
   */
  symbols?: Record<string, ReviewViewHoverSymbol>;
  /**
   * §18.8.15 identifiers on the file's deleted lines, computed on `baseSha`;
   * `line` is the old-side line. Their symbols share `symbols` under ids
   * starting with `b`.
   */
  oldTokens?: ReviewViewHoverToken[];
  /** §18.8.21 the card part of the documentation of the components this file's tokens name, keyed by doc key. */
  componentDocs?: Record<string, ReviewViewComponentDocCard>;
}

/**
 * §18.8.15 the deleted lines' types, apart from `status` (which describes the
 * new side only). Absent: no deleted line to cover, or an index from before.
 */
export interface ReviewViewHoverOldSide {
  status: "ready" | "partial" | "unavailable";
  reason?: string;
}

/**
 * §18.8.17 the changed files' unchanged lines (outside every hunk, new side),
 * apart from `status` (which describes the diff lines). Absent: no file to
 * cover, whole-file coverage off, or an index from before.
 */
export interface ReviewViewHoverFullFile {
  status: "ready" | "partial" | "unavailable";
  reason?: string;
}

/** A diff file the index has nothing for, and why (「无类型信息」 on its header). */
export interface ReviewViewHoverUnindexedFile {
  fileId: string;
  path: string;
  reason: string;
}

/** A new diagnostic on a line the diff does not show. */
export interface ReviewViewHoverOutsideDiagnostic extends ReviewViewHoverDiagnostic {
  path: string;
  fileId?: string;
}

/**
 * §18.8.3, stored apart from `viewJson` (one row per view, deleted with it).
 * `files` is keyed by `fileId` and only `GET …/files/:fileId` returns a slice.
 */
export interface ReviewViewHoverIndex {
  headSha: string;
  baseSha: string;
  status: ReviewViewHoverStatus;
  /** Set for `partial` / `unavailable`: 依赖安装失败 / 超时 / 不支持的语言 / 没有 tsconfig … */
  unavailableReason?: string;
  /** Keyed by language: `ts`, later `vue`, `go`. */
  source: Record<string, ReviewViewHoverSource>;
  files: Record<string, ReviewViewHoverFile>;
  unindexedFiles: ReviewViewHoverUnindexedFile[];
  /** Count of new diagnostics on lines the diff does not show. */
  newDiagnosticsOutsideDiff: number;
  /** The first of them (at most 50), for the overview's list. */
  outsideDiffDiagnostics: ReviewViewHoverOutsideDiagnostic[];
  /** Wall time of the prepare step. */
  durationMs?: number;
  /**
   * §18.8.14 dependency declaration snippets, keyed by `def.snippet`; one per
   * declaration for the whole view. Stored apart from the summary and the
   * slices and read only by `GET …/definition`.
   */
  snippets?: Record<string, ReviewViewHoverSnippet>;
  /** §18.8.15 */
  oldSide?: ReviewViewHoverOldSide;
  /** §18.8.17 */
  fullFile?: ReviewViewHoverFullFile;
  /**
   * §18.8.21 the components' documentation pages, keyed by
   * `ReviewViewHoverComponentRef.doc`. Stored apart (`docsJson`) and read only
   * by `GET …/component-docs/:key`.
   */
  docs?: Record<string, ReviewViewComponentDoc>;
  /** §18.8.21 how each package's documentation was looked up; copied into the summary. */
  componentDocs?: ReviewViewHoverSummary["componentDocs"];
  /**
   * §18.8.18 the references pass's result. Stored apart from the summary and
   * the slices (like `snippets`) and read only by `GET …/references`.
   */
  references?: ReviewViewHoverReferenceTable;
}

/** A new diagnostic as the overview lists it (§18.8.4「按文件列出」). */
export interface ReviewViewHoverDiagnosticRef extends ReviewViewHoverDiagnostic {
  fileId: string;
  path: string;
}

/**
 * What `GET /api/review-views/:id` carries of the index (§18.8.3「视图主体只带…」):
 * status, reason, source and the new-diagnostics count, plus the short lists
 * the overview line and the partial notice need.
 */
export interface ReviewViewHoverSummary {
  status: ReviewViewHoverStatus;
  reason?: string;
  source: Record<string, ReviewViewHoverSource>;
  headSha: string;
  /** In-diff plus outside-diff. */
  newDiagnostics: number;
  newDiagnosticsOutsideDiff: number;
  /** In-diff new diagnostics, at most 100, ordered by file then line. */
  diagnostics: ReviewViewHoverDiagnosticRef[];
  outsideDiffDiagnostics: ReviewViewHoverOutsideDiagnostic[];
  unindexedFiles: ReviewViewHoverUnindexedFile[];
  /** fileIds that have at least one token (either side) or diagnostic: the page fetches only these. */
  indexedFileIds: string[];
  /** §18.8.15 the deleted lines' types; absent when there are none to cover. */
  oldSide?: ReviewViewHoverOldSide;
  /** §18.8.17 the unchanged lines' types; absent when there are none to cover. */
  fullFile?: ReviewViewHoverFullFile;
  /**
   * §18.8.5 incremental, while `pending` only: the files whose slice is final
   * (their part of the run is done; a done file with nothing has an empty
   * slice). Slices of other files may still grow.
   */
  finalFileIds?: string[];
  /**
   * §18.8.17 while `pending` only: files not in `finalFileIds` whose diff
   * lines are final (their unchanged lines are still being computed).
   */
  diffFinalFileIds?: string[];
  /** When the row was last written. */
  updatedAt: string;
  /**
   * §18.8.18 the references pass: `ready` every queued definition answered,
   * `partial` some were left out (`skipped` of them), `unavailable` the
   * extractors did not run it (an older runner image). Absent while `pending`
   * and in indexes made before it.
   */
  references?: { status: "ready" | "partial" | "unavailable"; reason?: string; computed: number; skipped: number };
  /**
   * §18.8.21 component documentation: one entry per component library the
   * view's components come from. Absent in indexes made before it (the
   * 「文档」tab then says so) and when no component was hovered.
   */
  componentDocs?: { packages: ReviewViewComponentDocPackage[] };
}

/** `GET /api/merge-requests/:projectId/:iid/review-view`. */
export interface MergeRequestReviewViewRef {
  id: string;
  status: ReviewViewStatus;
}

// ---------------------------------------------------------------------------
// §6.3 Review actions (P3; shape only)
// ---------------------------------------------------------------------------

export interface AdoptedItem {
  /** "u3.s1"; must exist in this view. */
  itemId: string;
  /** Editable by the user before submitting; blank means "not selected". */
  text: string;
}

export type ReviewViewAction =
  | { action: "approve"; headSha: string }
  | { action: "adopt_suggestions"; headSha: string; items: AdoptedItem[]; summary?: string };

// ---------------------------------------------------------------------------
// §13.5 Comments (stored on GitLab; the server only forwards)
// ---------------------------------------------------------------------------

/**
 * A line (or range) of this view's diff. `side` / `line` name the first line
 * by its number on that side; a context line can be named from either side.
 * `endLine` (on `endSide`, default `side`) closes a multi-line range inside the
 * same hunk or contiguous unchanged gap.
 *
 * Hunk comments set `hunkId`; unchanged-line comments outside diff hunks set
 * `fileId` (and omit `hunkId`).
 */
export interface ReviewViewCommentAnchor {
  hunkId?: string;
  fileId?: string;
  side: "old" | "new";
  line: number;
  endLine?: number;
  endSide?: "old" | "new";
}

/** §18.9.4: the old-minus-new line offset in force from `newLine` onward (new side). */
export function oldOffsetAt(file: Pick<DiffFile, "hunks">, newLine: number): number {
  let offset = 0;
  for (const hunk of file.hunks) {
    if (hunk.newStart + hunk.newLines > newLine) break;
    offset = hunk.oldStart + hunk.oldLines - (hunk.newStart + hunk.newLines);
  }
  return offset;
}

export interface ReviewViewNoteAuthor {
  id?: number;
  username: string;
  name: string;
  avatarUrl?: string;
  /** §13.8-1: the configured bot account, matched by username on the server. */
  bot: boolean;
}

/**
 * §13.8-6: where an outdated discussion (or draft) was posted, as GitLab
 * recorded it — shown as「原位于 <sha 前 7 位> 第 N 行」.
 */
export interface ReviewViewOriginalPosition {
  oldPath?: string;
  newPath?: string;
  oldLine?: number;
  newLine?: number;
  /** The actual commit of a deleted line, when GitLab supplied it. */
  baseSha?: string;
  headSha: string;
}

export interface ReviewViewNote {
  noteId: string;
  author: ReviewViewNoteAuthor;
  /** Rendered by GitLab; the console sanitises it before inserting. */
  bodyHtml: string;
  /** Markdown source, for editing. */
  body: string;
  createdAt: string;
  updatedAt: string;
  webUrl: string;
  /** The signed-in user wrote it, so may edit or delete it. */
  canEdit: boolean;
  resolvable: boolean;
  resolved: boolean;
  awards: Array<{ name: string; count: number; mine: boolean }>;
}

/** `GET /api/review-views/:id/discussions`: every positioned discussion on the MR. */
export interface ReviewViewDiscussion {
  discussionId: string;
  resolvable: boolean;
  resolved: boolean;
  /** The position is not a line of this view's diff (older commit, or outside every hunk). */
  outdated: boolean;
  anchor?: ReviewViewCommentAnchor;
  /** The file it belongs to, when the path is in this view; set for outdated ones too. */
  file?: { fileId: string };
  /** `old_path` / `new_path` as GitLab has them, for outdated ones on files no longer in the diff. */
  path: { oldPath: string | null; newPath: string | null };
  /** §13.8-6: set when `outdated`. */
  originalPosition?: ReviewViewOriginalPosition;
  notes: ReviewViewNote[];
}

/**
 * §18.9.3 `GET /api/review-views/:id/files/:fileId/lines`: a range of a
 * file's text, for expanding the unchanged lines between hunks. The range
 * asked for is clamped to `[1, totalLines]`; `start > end` (with `lines`
 * empty) when nothing of it is in the file.
 */
export interface ReviewViewFileLines {
  start: number;
  end: number;
  totalLines: number;
  lines: string[];
}

/**
 * §18.8.14 `GET /api/review-views/:id/definition?fileId=&side=&token=[&symbol=][&start=&end=]`:
 * the source of a token's (or a symbol's) definition, for the peek panel.
 * The server finds the def in the stored slice; the request never names a path.
 */
export interface ReviewViewDefinitionSource {
  /** `diff`: a file of this diff; `repo`: another repo file; `dependency`: a stored snippet. */
  origin: "diff" | "repo" | "dependency";
  /** Repo path, or for `dependency` the path inside the package. */
  path: string;
  external?: string;
  /** The side read: `headSha` (`new`) or `baseSha` (`old`, a deleted line's def). */
  side: "new" | "old";
  /** The sha read, for `diff` / `repo`. */
  sha?: string;
  /** The diff file holding the def, for `diff`. */
  fileId?: string;
  /** The declaration's range and the line of its name. */
  declStart: number;
  declEnd: number;
  nameLine: number;
  /** The lines returned: `start..end`, 1-based, inclusive. */
  start: number;
  end: number;
  /** The file's line count (`diff` / `repo`); absent for a snippet, which cannot grow. */
  totalLines?: number;
  lines: string[];
  /** The declaration runs past `end`, or the snippet was cut at its cap. */
  truncated?: boolean;
  /** For a snippet: `ReviewViewHoverSnippet.elidedAt` (lines from this index have no line numbers). */
  elidedAt?: number;
  /** For a snippet: `ReviewViewHoverSnippet.commentOmitted` (doc comment lines dropped above `start`). */
  commentOmitted?: number;
  /**
   * `dependency` only: the stored snippet is shown because the whole file
   * could not be read from the cache, and why. Absent when the lines are the
   * file's own (`totalLines` set) — or for a server without a hover cache.
   */
  fallback?: ReviewViewDependencyFallback;
  /**
   * §18.8.19 a lookup anchor for this file (the 「引用」 tab's preview, from
   * `…/references/source`): words in the preview hover through
   * `POST …/lookup` with `{ lookup: at }`. Absent when lookups are off.
   */
  at?: string;
}

/**
 * §18.8.18 `GET /api/review-views/:id/references?fileId=&side=&token=[&symbol=]`:
 * who uses the definition of a token (or a reached symbol), for the peek's
 * 「引用」 tab. `precise` comes from the extractors' references pass,
 * `index` from the selected commit's code index (line-level, TS / Vue repo symbols).
 */
export interface ReviewViewReferences {
  /** Bound by the references route. Other sources can omit these fields. */
  sha?: string;
  side?: "new" | "old";
  /** `pending`: the hover index is still being computed (an index answer may come along); `none`: neither source has it, see `reason`. */
  status: "ready" | "pending" | "none";
  /** §18.8.19 `ondemand`: computed by a lookup session for this request. */
  source?: "precise" | "index" | "ondemand";
  /** §18.8.19 set while a lookup session computes the precise list (「按需计算中…」); §18.8.18 the server sets it for its own fallback too. */
  computing?: "ondemand";
  /**
   * §18.8.18 the on-demand fallback could not run this time (busy, rate
   * limited, the session unavailable): what is shown is the earlier layer's
   * answer, with this note and「稍后重试」.
   */
  ondemand?: { status: "busy" | "unavailable"; reason: string };
  /** Reason the file's type index could not be produced. */
  indexError?: string;
  /** For `none` (and an index answer standing in): why there is no precise answer. */
  reason?: ReviewViewHoverReferenceSkip | "not_indexed" | "unavailable";
  /** 「TypeScript 5.9.3」, 「go/types go1.23」. */
  tool?: string;
  /** 「已搜索 TypeScript 工程 apps/server、apps/web」, 「已搜索 12 个 Go 包」. */
  scope?: string;
  partial?: string;
  /** All uses found (the definition itself not counted). */
  total: number;
  /** The ones listed below (at most 100). */
  listed: number;
  /** Listed ones on the diff's added lines. */
  changed: number;
  files: ReviewViewReferenceFile[];
}

export interface ReviewViewReferenceFile {
  path: string;
  /** Set when the file is in the diff. */
  fileId?: string;
  refs: ReviewViewReferencePlace[];
}

export interface ReviewViewReferencePlace {
  /** Index into the definition's references; `GET …/references/source` takes it as `ref`. */
  id: number;
  line: number;
  col?: number;
  len?: number;
  text?: string;
  textCol?: number;
  write?: true;
  in?: string;
  /** `changed`: an added line of the diff; `diff`: a context line the diff shows; `gap`: a diff file, line folded away; `outside`: not in the diff. */
  where: "changed" | "diff" | "gap" | "outside";
  /** The hunk showing the line (`changed` / `diff`), and the unit reading it. */
  hunkId?: string;
  unitId?: string;
}

/**
 * §18.8.19 `POST /api/review-views/:id/lookup`: a lookup in a whole file the
 * definition peek shows. `at` names the file without a path: the definition
 * of a stored token (or symbol), or an id an earlier lookup answer issued.
 */
export type ReviewViewLookupAnchor =
  | { token: { fileId: string; side: "new"; token: number | "file"; symbol?: string } }
  | { lookup: string };

export interface ReviewViewLookupRequest {
  at: ReviewViewLookupAnchor;
  /** `quickinfo`: the card at line:col; `references`: who uses the definition there; `open`: the file's source around `line`. */
  kind: "quickinfo" | "references" | "fileReferences" | "open";
  line: number;
  /** 1-based, UTF-16 (quickinfo / references). */
  col?: number;
  /** `open`: explicit lines (「向上 / 向下加载 50 行」). */
  start?: number;
  end?: number;
}

export type ReviewViewLookupResponse =
  | {
      status: "ready";
      /** quickinfo: the card, with its drill-down table. */
      token?: ReviewViewHoverToken;
      symbols?: Record<string, ReviewViewHoverSymbol>;
      /** quickinfo: anchors for the token's definition and each symbol's, to open (and look up in) next. */
      defAt?: string;
      symbolAt?: Record<string, string>;
      /**
       * §18.8.21 quickinfo of a component tag or attribute: the card part of
       * its documentation, keyed by the doc key now set on `token.component` /
       * `token.member` (the view's stored docs, the nearest version of the package).
       */
      componentDocs?: Record<string, ReviewViewComponentDocCard>;
      /** references: the list (source `ondemand`), and an anchor per listed file for the preview. */
      references?: ReviewViewReferences;
      fileAt?: Record<string, string>;
      /** open: the file's source, as the definition peek shows it. */
      source?: ReviewViewDefinitionSource;
    }
  | { status: "none" }
  /** The session is starting: ask again after `retryAfterMs`. */
  | { status: "pending"; retryAfterMs: number }
  | { status: "busy" | "unavailable"; reason: string };

/** §18.8.18 why `GET …/references` has nothing to say (404 `references_unavailable`). */
export type ReviewViewReferencesUnavailable = "no_def" | "not_current" | "old_side" | "missing_index";

/** §18.8.14 why `GET …/definition` has no source (404 `definition_unavailable`). */
export type ReviewViewDefinitionUnavailable = "no_def" | "no_source" | "not_current";

/** `GET /api/review-views/:id/discussions`. */
export interface ReviewViewDiscussionsResponse {
  /** §13.8-1: the signed-in user (the route needs a login, so always set there). */
  currentUser: ReviewViewUser | null;
  discussions: ReviewViewDiscussion[];
}

/**
 * `GET /api/review-views/:id/drafts` → `ReviewViewDraft[]`: the signed-in
 * user's pending comments on the MR (§13.8-3), the same list GitLab shows as
 * "Pending comments". The position fields have the `ReviewViewDiscussion`
 * shape. Drafts have no rendered HTML: preview them through `…/markdown`.
 */
export interface ReviewViewDraft {
  draftId: string;
  /** Markdown source. */
  body: string;
  /** Set for a draft reply. */
  discussionId?: string;
  /** Set for a draft new comment on a line of this view. */
  anchor?: ReviewViewCommentAnchor;
  file?: { fileId: string };
  /** Positioned drafts only: `old_path` / `new_path` as GitLab has them. */
  path?: { oldPath: string | null; newPath: string | null };
  /** A positioned draft whose position is not in this view's diff. */
  outdated: boolean;
  /** Set when `outdated`. */
  originalPosition?: ReviewViewOriginalPosition;
  resolveDiscussion: boolean;
}

/**
 * `POST /api/review-views/:id/drafts/publish` (§13.8-4): GitLab's
 * `bulk_publish` first; then, if `summary` is not blank, one plain MR note
 * with it, as the user.
 */
export interface ReviewViewPublishRequest {
  summary?: string;
}

/** `POST /api/review-views/:id/comments`. */
export interface ReviewViewCommentRequest {
  headSha: string;
  anchor: ReviewViewCommentAnchor;
  body: string;
  draft: boolean;
}

/** `POST /api/review-views/:id/comments` and `…/discussions/:did/notes`. */
export type ReviewViewCommentResult =
  | { draft: false; discussionId: string; noteId: string }
  | { draft: true; draftId: string };

/** `POST /api/review-views/:id/uploads`, as GitLab returned it. */
export interface ReviewViewUpload {
  markdown: string;
  url: string;
  alt?: string;
  fullPath?: string;
}

// ---------------------------------------------------------------------------
// §14 Opt-in, layered system → group → project (§14.8)
// ---------------------------------------------------------------------------

/** The system layer: a default for every scope that did not choose, or a hard off. */
export const REVIEW_VIEW_SYSTEM_MODES = ["default_on", "default_off", "disabled"] as const;
export type ReviewViewSystemMode = (typeof REVIEW_VIEW_SYSTEM_MODES)[number];

/** A group's or a project's own choice; `inherit` defers to the layer above. */
export const REVIEW_VIEW_SCOPE_MODES = ["inherit", "on", "off"] as const;
export type ReviewViewScopeMode = (typeof REVIEW_VIEW_SCOPE_MODES)[number];

/** Before go-live every project was off unless it opted in; the system layer keeps that. */
export const DEFAULT_REVIEW_VIEW_SYSTEM_MODE: ReviewViewSystemMode = "default_off";

/**
 * Which layer decided. `deployment` is `REVIEW_VIEW_ENABLED=false` and
 * `operator` is `REVIEW_VIEW_DISABLED_PROJECTS`; both outrank every console
 * setting.
 */
export type ReviewViewDecisionSource =
  | { layer: "deployment" }
  | { layer: "operator" }
  | { layer: "system"; mode: ReviewViewSystemMode }
  | { layer: "group"; groupPath: string }
  | { layer: "project"; projectId: number };

export interface ReviewViewDecision {
  enabled: boolean;
  source: ReviewViewDecisionSource;
}

/**
 * Why a scope below the system cannot be turned on from the console right now:
 * the deployment switch is off, the system layer is `disabled`, or (project
 * only) the operator forced the project off.
 */
export type ReviewViewLock = "deployment" | "system" | "operator";

interface ReviewViewSettingsBase {
  readOnly?: boolean;
  /** `REVIEW_VIEW_ENABLED`; false behaves as a system `disabled` that the console cannot lift. */
  deploymentEnabled: boolean;
  /** §20.2: the stored system timing. Absent from servers before §20. */
  systemTiming?: ReviewViewTiming;
  /** §20.2: when the next view in this scope is generated, and from which layer. Absent from servers before §20. */
  effectiveTiming?: ReviewViewTimingDecision;
  /** The stored system mode, whatever the deployment switch says. */
  systemMode: ReviewViewSystemMode;
  /** What the next review in this scope gets, and from which layer. */
  effective: ReviewViewDecision;
  /** Null when this scope may choose freely. */
  lock: ReviewViewLock | null;
  updatedAt: string | null;
  updatedByUserId: number | null;
}

/** `GET` / `PUT /api/system/review-view`. */
export interface SystemReviewViewSettings extends ReviewViewSettingsBase {
  scope: "system";
  mode: ReviewViewSystemMode;
  /** §20.2: this layer's timing. */
  timing?: ReviewViewTiming;
  /** The caller may read but not change it (not in `AGENT_AUTH_MANAGER_USERS`). */
  readOnly: boolean;
}

/** `GET` / `PUT /api/groups/:groupPath/review-view`. */
export interface GroupReviewViewSettings extends ReviewViewSettingsBase {
  scope: "group";
  groupPath: string;
  mode: ReviewViewScopeMode;
  /** §20.2: this layer's timing. */
  timing?: ReviewViewTimingScopeMode;
  /** §20.2: what `inherit` resolves to here. */
  inheritedTiming?: ReviewViewTimingDecision;
  /** What `inherit` resolves to here: the nearest ancestor group's choice, else the system default. */
  inherited: ReviewViewDecision;
  /** The caller got in as a system manager, without a GitLab access check on this group. */
  actingAsSystemManager?: true;
}

/** `GET` / `PUT /api/projects/:projectId/review-view[?path=<group/project>]`. */
export interface ProjectReviewViewSettings extends ReviewViewSettingsBase {
  scope: "project";
  projectId: number;
  mode: ReviewViewScopeMode;
  /** §20.2: this layer's timing. */
  timing?: ReviewViewTimingScopeMode;
  /** §20.2: what `inherit` resolves to here. */
  inheritedTiming?: ReviewViewTimingDecision;
  inherited: ReviewViewDecision;
  /** `REVIEW_VIEW_DISABLED_PROJECTS` names this project (by id, or by the path the console passed). */
  operatorDisabled: boolean;
  /**
   * The request carried no `path`, so no group layer could be read and
   * `inherited` / `effective` skip straight to the system default.
   */
  groupPathMissing?: true;
  /** The caller got in as a system manager, without a GitLab access check on this project. */
  actingAsSystemManager?: true;
}

/** `PUT` body for all three scopes. */
export interface ReviewViewSettingsRequest<Mode extends string = ReviewViewScopeMode> {
  mode: Mode;
}

// ---------------------------------------------------------------------------
// §20 Generation timing, layered system → group → project like the switch
// ---------------------------------------------------------------------------

/** §20.1: build the view right after the review, or when someone first opens its link. */
export const REVIEW_VIEW_TIMINGS = ["immediate", "on_open"] as const;
export type ReviewViewTiming = (typeof REVIEW_VIEW_TIMINGS)[number];

/** A group's or project's own timing; `inherit` defers to the layer above. */
export const REVIEW_VIEW_TIMING_SCOPE_MODES = ["inherit", "immediate", "on_open"] as const;
export type ReviewViewTimingScopeMode = (typeof REVIEW_VIEW_TIMING_SCOPE_MODES)[number];

/** §20.12-2: the system default, confirmed 2026-11-18. */
export const DEFAULT_REVIEW_VIEW_TIMING: ReviewViewTiming = "on_open";

export type ReviewViewTimingSource =
  | { layer: "system" }
  | { layer: "group"; groupPath: string }
  | { layer: "project"; projectId: number };

/** §20.2: resolved on its own chain, independent of which layer turned the view on. */
export interface ReviewViewTimingDecision {
  timing: ReviewViewTiming;
  source: ReviewViewTimingSource;
}

/** `PUT /api/{system|groups/:groupPath|projects/:projectId}/review-view/timing`. */
export interface ReviewViewTimingRequest<Timing extends string = ReviewViewTimingScopeMode> {
  timing: Timing;
}

// ---------------------------------------------------------------------------
// Auto-resolve of the bot's review threads on a new commit, layered like §14.8
// ---------------------------------------------------------------------------

/** Off until a system manager, a group or a project turns it on. */
export const DEFAULT_REVIEW_AUTO_RESOLVE_SYSTEM_MODE: ReviewViewSystemMode = "default_off";

/**
 * Why a group / project cannot turn auto-resolve on: the system layer is
 * `disabled`. There is no deployment or operator switch for this feature.
 */
export type ReviewAutoResolveLock = "system";

interface ReviewAutoResolveSettingsBase {
  readOnly?: boolean;
  systemMode: ReviewViewSystemMode;
  /** What the next re-review in this scope does, and from which layer. */
  effective: ReviewViewDecision;
  lock: ReviewAutoResolveLock | null;
  updatedAt: string | null;
  updatedByUserId: number | null;
}

/** `GET` / `PUT /api/system/review-auto-resolve`. */
export interface SystemReviewAutoResolveSettings extends ReviewAutoResolveSettingsBase {
  scope: "system";
  mode: ReviewViewSystemMode;
  readOnly: boolean;
}

/** `GET` / `PUT /api/groups/:groupPath/review-auto-resolve`. */
export interface GroupReviewAutoResolveSettings extends ReviewAutoResolveSettingsBase {
  scope: "group";
  groupPath: string;
  mode: ReviewViewScopeMode;
  inherited: ReviewViewDecision;
  actingAsSystemManager?: true;
}

/** `GET` / `PUT /api/projects/:projectId/review-auto-resolve[?path=<group/project>]`. */
export interface ProjectReviewAutoResolveSettings extends ReviewAutoResolveSettingsBase {
  scope: "project";
  projectId: number;
  mode: ReviewViewScopeMode;
  inherited: ReviewViewDecision;
  groupPathMissing?: true;
  actingAsSystemManager?: true;
}

// ---------------------------------------------------------------------------
// §18.2 Ignore rules, layered like §14.8
// ---------------------------------------------------------------------------

/** §18.2.1 file types a rule can name instead of a glob. `lockfile` is V3's lock file list. */
export const REVIEW_VIEW_FILE_TYPES = ["added", "deleted", "renamed", "binary", "lockfile"] as const;
export type ReviewViewFileType = (typeof REVIEW_VIEW_FILE_TYPES)[number];

export type ReviewViewIgnoreRuleMatch =
  | { kind: "glob"; pattern: string }
  | { kind: "type"; type: ReviewViewFileType };

/**
 * `ignore`: matching files are treated as generated — never handed to the
 * agent, filed into 「生成文件」. `off` only cancels the rule with the same
 * identity in a layer above (§18.2.2).
 */
export const REVIEW_VIEW_IGNORE_RULE_ACTIONS = ["ignore", "off"] as const;
export type ReviewViewIgnoreRuleAction = (typeof REVIEW_VIEW_IGNORE_RULE_ACTIONS)[number];

export interface ReviewViewIgnoreRule {
  match: ReviewViewIgnoreRuleMatch;
  action: ReviewViewIgnoreRuleAction;
  /** For people; ≤ 80 characters. */
  note?: string;
}

/** §18.2.1 limits, checked on PUT. */
export const REVIEW_VIEW_IGNORE_RULE_LIMITS = { rulesPerLayer: 50, pattern: 200, note: 80 } as const;

/** Which layer a rule in a merged table came from. */
export type ReviewViewIgnoreRuleSource =
  | { layer: "system" }
  | { layer: "group"; groupPath: string }
  | { layer: "project"; projectId: number };

/** A rule of a merged table (§18.2.2): only `ignore` ones; `off` just removes rules above it. */
export interface EffectiveReviewViewIgnoreRule {
  /** `glob:<pattern>` or `type:<type>`. */
  id: string;
  match: ReviewViewIgnoreRuleMatch;
  note?: string;
  source: ReviewViewIgnoreRuleSource;
}

/** §18.2.3: the rule that made a file generated, stored on the DiffSnapshot at prepare. */
export interface DiffFileIgnoreRule {
  /** The rule's identity, `glob:…` or `type:…`. */
  rule: string;
  source: ReviewViewIgnoreRuleSource;
}

export type ReviewViewIgnoreRuleScope =
  | { layer: "system" }
  | { layer: "group"; groupPath: string }
  | { layer: "project"; projectId: number; path?: string };

/** `GET` / `PUT /api/{system,groups/:groupPath,projects/:projectId}/review-view/ignore-rules`. */
export interface ReviewViewIgnoreRuleSettings {
  scope: ReviewViewIgnoreRuleScope;
  /** This layer's own rules, in order. */
  rules: ReviewViewIgnoreRule[];
  /** The layers above merged: what this layer would get with no rules of its own. */
  inherited: EffectiveReviewViewIgnoreRule[];
  /** This layer merged over `inherited`: what a review in this scope applies. */
  effective: EffectiveReviewViewIgnoreRule[];
  /** The caller may read but not change this layer. */
  readOnly: boolean;
  updatedAt: string | null;
  updatedByUserId: number | null;
  /** Project only: no `path`, so no group layer was read. */
  groupPathMissing?: true;
  actingAsSystemManager?: true;
}

/** `PUT` body: the whole table; `[]` (or `null`) clears it. */
export interface ReviewViewIgnoreRulesRequest {
  rules: ReviewViewIgnoreRule[] | null;
}

/** `GET /api/review-view/ignore-rules/preview-targets`: a recent MR with a view in the scope. */
export interface ReviewViewIgnoreRulePreviewTarget {
  viewId: string;
  projectId: number;
  projectPath: string | null;
  mergeRequestIid: number;
  title: string | null;
  headSha: string;
  createdAt: string;
}

/** `POST /api/review-view/ignore-rules/preview` body: unsaved `rules` stand in for `scope`'s own. */
export interface ReviewViewIgnoreRulePreviewRequest {
  viewId: string;
  scope: ReviewViewIgnoreRuleScope;
  rules: ReviewViewIgnoreRule[] | null;
}

export interface ReviewViewIgnoreRulePreviewFile {
  fileId: string;
  path: string;
  change: DiffFileChange;
  binary: boolean;
  additions: number;
  deletions: number;
  /** V3 itself found it generated (lock file, `linguist-generated`, generated glob, pure rename). */
  generatedByV3: boolean;
  /** The first ignore rule it matches, or null. */
  ignoredBy: (DiffFileIgnoreRule & { note?: string }) | null;
}

export interface ReviewViewIgnoreRulePreview {
  target: ReviewViewIgnoreRulePreviewTarget;
  files: ReviewViewIgnoreRulePreviewFile[];
  /** Files left out of the agent's work: by a rule, by V3 alone; and the rest. */
  counts: { ignored: number; generatedByV3: number; reviewed: number };
}

export type ReviewViewUsagePart = "generate" | "autoCompare" | "manualCompare";

export interface ReviewViewUsageSide {
  /** Distinct tasks with token events in the window. */
  taskCount: number;
  totalTokens: number;
  /** `totalTokens - cachedInputTokens`: the part billed at full price. */
  uncachedTokens: number;
}

/** `GET /api/projects/:projectId/review-view/usage`: the trailing window's view vs review tokens. */
export interface ReviewViewUsageSummary {
  windowDays: number;
  since: string;
  until: string;
  /** Everything the review view spent: the three parts of `viewParts` together. */
  view: ReviewViewUsageSide;
  /**
   * §15.4: `view` split into building the views (`MR_REVIEW_VIEW` events
   * without a phase), their automatic comparison round (phase
   * `review_view_compare`) and explanations asked for by hand
   * (`MR_REVIEW_VIEW_COMPARE`). A view task with a comparison round counts
   * in both of the first two.
   */
  viewParts: Record<ReviewViewUsagePart, ReviewViewUsageSide>;
  /** MR_ASSIGNED_REVIEW, MR_UPDATED_REVIEW and SLASH_REVIEW. */
  review: ReviewViewUsageSide;
  /** view / review; null when either side has no tokens. */
  ratio: { total: number | null; uncached: number | null };
  /**
   * §20.8: the views whose `MR_REVIEW_VIEW` tasks spent tokens in the window,
   * and of them the ones that ended (closed, superseded) without anyone ever
   * opening them. Only views generated since open tracking existed
   * (`generationTrigger` set) count. Absent from servers before §20.
   */
  opens?: ReviewViewOpenUsage;
}

/** §20.8: a view's generated views and the never-opened share of them. */
export interface ReviewViewOpenUsage {
  /** Distinct views with view-task tokens in the window, tracked ones only. */
  generatedViews: number;
  neverOpenedViews: number;
  /** Tokens (all `MR_REVIEW_VIEW` events, both phases) of the never-opened views' tasks. */
  neverOpenedTokens: number;
  neverOpenedUncachedTokens: number;
  /** §20.4: rows created to be generated on open (in the window) still waiting for it. Absent before T3. */
  waitingViews?: number;
  /** §20.4: rows created to be generated on open (in the window) that ended without ever being generated. */
  notGeneratedViews?: number;
}

/** §20.3: what started a view's latest generation. Rows from before tracking have none. */
export type ReviewViewGenerationTrigger = "immediate" | "open" | "regenerate";

/** §20.8: the statuses a view no longer leaves on its own; a never-opened one among them was generated for nobody. */
export const REVIEW_VIEW_ENDED_STATUSES: readonly ReviewViewStatus[] = ["CLOSED", "SUPERSEDED", "EXPIRED"];

// ---------------------------------------------------------------------------
// §15.3 Versions and comparison
// ---------------------------------------------------------------------------

/** §15.3.2: what became of one suggestion item of the baseline view. */
export type PreviousItemStatusKind = "addressed" | "open" | "unknown";

export interface PreviousItemStatus {
  /** The item's id in the baseline view, e.g. "g2.u3.s1". */
  itemId: string;
  status: PreviousItemStatusKind;
  /** ≤ 120 chars. */
  note: string;
  /** Evidence of this view, or evidence the comparison round gave. */
  evidenceIds: string[];
}

export type ReviewViewComparisonKind = "auto" | "manual";
export type ReviewViewComparisonStatus = "GENERATING" | "READY" | "FAILED" | "CLOSED";

/** §15.3.2 `ReviewViewComparison.contentJson` of a `kind = auto` row. */
export interface ReviewViewAutoComparisonContent {
  /** Every item of the baseline, in its order; items the round did not answer are `unknown`. */
  items: Array<PreviousItemStatus & { unitId: string; text: string }>;
  /** Evidence the round gave besides the view's own, verified on this view's head. */
  evidence: VerifiedEvidence[];
}

/** `ReviewViewResponse.previousComparison`. */
export interface ReviewViewPreviousComparison extends ReviewViewAutoComparisonContent {
  comparisonId: string;
  fromViewId: string;
  fromHeadSha: string;
  status: ReviewViewComparisonStatus;
  statusReason?: string;
  /** Tokens of the comparison round; null while it runs. */
  tokens: number | null;
  counts: Record<PreviousItemStatusKind, number>;
}

/**
 * §15.3.3 `GET /api/merge-requests/:projectId/:iid/review-views` → `ReviewViewVersion[]`, oldest first.
 * `?generation=all` (§18.3.2) lists every generation, by generation then version.
 */
export interface ReviewViewVersion {
  id: string;
  /**
   * 1, 2, 3… by `createdAt` within the generation; a regenerate keeps its row and so its
   * number, and a tombstone (§18.3.1) keeps its number too.
   */
  version: number;
  generation: number;
  headSha: string;
  status: ReviewViewStatus;
  createdAt: string;
  readyAt: string | null;
  /** `stats.units`; null before the view was organized. */
  units: number | null;
  /** The newest version of the generation. */
  current: boolean;
  /** §18.3.1: retention removed the content; listed, but neither openable nor a baseline. */
  expired: boolean;
  /** When the generation was closed (the row's `closedAt`); null while it is open. */
  closedAt: string | null;
}

/** A unit as the comparison page lists it. */
export interface ReviewViewUnitRef {
  unitId: string;
  groupId: string;
  title: string;
  tier: ReviewTier;
  role?: UnitRole;
  verdict: SuggestionVerdict;
  /** §18.12.4; absent on server-made units and on units of views made before it. */
  selfAssessment?: SelfAssessmentLevel;
}

export type ReviewViewUnitChangeKind = "unchanged" | "changed" | "added" | "removed" | "merged";

export interface ReviewViewUnitFieldChange {
  /** `tier` is no longer compared (§18.12.4); it stays in the union for comparisons stored before. */
  field: "title" | "tier" | "selfAssessment" | "role" | "verdict" | "criteria" | "risks";
  before: string;
  after: string;
}

/**
 * One row of the structural difference. `added`: a unit of the newer version
 * with no counterpart; `removed`: a unit of the older version no newer unit
 * covers; `merged`: an older unit without a counterpart of its own whose
 * lines now sit in the units named by `into`.
 */
export interface ReviewViewUnitDiff {
  kind: ReviewViewUnitChangeKind;
  from?: ReviewViewUnitRef;
  to?: ReviewViewUnitRef;
  similarity?: number;
  /** Where the pairing came from: the stored `carriedFrom` / `matchedPrevious`, or computed for this pair of versions. */
  via?: "carried" | "matched" | "computed";
  changes?: ReviewViewUnitFieldChange[];
  into?: string[];
}

export interface ReviewViewStructuralDiff {
  /** "stored" when the newer view's own pairing points at the older one, "computed" otherwise (§15.3.4). */
  matchSource: "stored" | "computed";
  units: ReviewViewUnitDiff[];
  /** An older unit whose lines now sit in several newer units, each covering at least `REVIEW_UNIT_COVER_MIN_RATIO` of it. */
  splits: Array<{ fromUnitId: string; toUnitIds: string[] }>;
  /** A newer unit covering at least `REVIEW_UNIT_COVER_MIN_RATIO` of each of several older units. */
  merges: Array<{ toUnitId: string; fromUnitIds: string[] }>;
  counts: Record<ReviewViewUnitChangeKind, number>;
}

export interface ReviewViewRangeDiffLine {
  kind: "add" | "del";
  text: string;
  /** How many more (in `added`) or fewer (in `reverted`) times the line is in the newer patch. */
  count: number;
}

/**
 * §15.3.4: how one file's patch differs between the two versions. The two
 * DiffSnapshots are compared patch to patch, so a rebase onto a moved target
 * branch adds nothing here.
 */
export interface ReviewViewRangeDiffFile {
  path: string;
  /** The older path when the file is renamed in the newer patch. */
  oldPath?: string;
  /**
   * `added_to_mr`: only the newer version's patch touches the file;
   * `removed_from_mr`: only the older one's; `undetermined`: both touch it,
   * but neither snapshot holds its whole patch (binary, or cut by
   * `REVIEW_VIEW_MAX_FILE_LINES`) and what they do hold is the same, so
   * whether it changed cannot be told from them.
   */
  status: "changed" | "added_to_mr" | "removed_from_mr" | "undetermined";
  fromFileId?: string;
  toFileId?: string;
  /** Patch lines this version adds. */
  added: ReviewViewRangeDiffLine[];
  /** Patch lines this version takes back. */
  reverted: ReviewViewRangeDiffLine[];
  addedLines: number;
  revertedLines: number;
  /** The line lists were cut at `REVIEW_VIEW_RANGE_DIFF_MAX_LINES`; the counts are whole. */
  linesOmitted?: true;
  /** Either snapshot cut this file (`REVIEW_VIEW_MAX_FILE_LINES`): the counts cover what both kept. */
  truncated?: true;
  binary?: true;
}

export interface ReviewViewRangeDiff {
  files: ReviewViewRangeDiffFile[];
  /** Files both patches touch identically, as far as the snapshots show (never binary or truncated ones). */
  unchangedFiles: number;
}

/** Per file and list. */
export const REVIEW_VIEW_RANGE_DIFF_MAX_LINES = 200;

/** §15.3.4 「生成说明」, the agent's answer after validation. */
export interface ReviewViewCompareExplanation {
  /** ≤ 400. */
  summary: string;
  /** ≤ 8. */
  items: Array<{ title: string; detail: string; unitIds: string[]; evidenceIds: string[] }>;
  evidence: VerifiedEvidence[];
}

export interface ReviewViewComparisonMeta {
  id: string;
  kind: ReviewViewComparisonKind;
  status: ReviewViewComparisonStatus;
  statusReason?: string;
  taskId: string | null;
  /** Manual comparisons: who asked for the explanation. */
  triggeredBy: { userId: number; username?: string; name?: string } | null;
  tokens: number | null;
  createdAt: string;
  readyAt: string | null;
}

/** `GET /api/review-views/:id/compare?from=<viewId>`. */
export interface ReviewViewCompareResponse {
  from: ReviewViewVersion;
  to: ReviewViewVersion;
  structural: ReviewViewStructuralDiff;
  rangeDiff: ReviewViewRangeDiff;
  /** The explanation, once one is READY. */
  explanation?: ReviewViewCompareExplanation;
  /** The manual comparison of this pair, whatever its status. */
  comparison?: ReviewViewComparisonMeta;
  /** §15.9-7: median tokens of the project's last 10 explanations; null without history. */
  estimate: { tokens: number | null; samples: number };
  capabilities: {
    /** The caller may ask for (or retry) the explanation now. */
    explain: boolean;
    /** Why not, in Chinese, when `explain` is false. */
    reason?: string;
  };
}

/** `POST /api/review-views/:id/compare/explanations`. */
export interface ReviewViewCompareExplanationRequest {
  fromViewId: string;
}

// ---------------------------------------------------------------------------
// §18.5 ④ Route and permission coverage table (`GET /api/review-views/:id/routes`)
// ---------------------------------------------------------------------------

/** A place in the view's head checkout. */
export interface ReviewViewCodeRef {
  path: string;
  line: number;
}

/** What this MR did to a route (or a permission reader): the hunk, and the unit it is read in. */
export interface ReviewViewRouteChange {
  kind: "added" | "modified";
  hunkId: string;
  unitId?: string;
  unitTitle?: string;
}

export interface ReviewViewVueRoute {
  /** Stable within one table: the record's place plus the full path (a record reached twice has two rows). */
  id: string;
  fullPath: string;
  name?: string;
  /** A component file, or the expression as written when it could not be resolved. */
  component?: { path: string; name: string } | { text: string };
  definedAt: ReviewViewCodeRef;
  /** Route-meta permission keys, from the root down; `inherited` when a parent record declares it. */
  permissions: Array<{ key: string; value: string; at: ReviewViewCodeRef; inherited: boolean }>;
  /** `beforeEnter` guards, parents first (a parent's guard runs when the child is entered from outside). */
  beforeEnter: Array<{ name: string; at?: ReviewViewCodeRef; inherited: boolean }>;
  redirect?: string;
  change?: ReviewViewRouteChange;
}

/** A route-meta permission key: where routes declare it and where code reads it. */
export interface ReviewViewPermissionKey {
  key: string;
  routes: number;
  changedRoutes: number;
  readers: Array<{
    symbol: string;
    at: ReviewViewCodeRef;
    /** Functions and components reaching the reader, nearest first (≤ 3 calls away, ≤ 8 of them). */
    usedBy: Array<{ symbol: string; at: ReviewViewCodeRef; distance: number }>;
    change?: ReviewViewRouteChange;
  }>;
}

export interface ReviewViewHttpRoute {
  id: string;
  framework: "fastify" | "express";
  method: string;
  /** As written; a dynamic part reads `${prefix}`. */
  path: string;
  at: ReviewViewCodeRef;
  /**
   * Hooks on the route itself, and (`global`) hooks of an encapsulating instance, by the call graph;
   * Express middlewares (`hook: "middleware"`) of the route and of `app.use`, in registration order.
   */
  hooks: Array<{ hook: string; scope: "route" | "global"; name?: string; at?: ReviewViewCodeRef }>;
  /**
   * Inferred, never a verdict: calls in the handler that look like an
   * authorization check — a guard-like name, or a function answering 401 /
   * 403 itself — with `via` the inner guard that made it one.
   */
  guards: Array<{ name: string; at?: ReviewViewCodeRef; via?: string; reason: "name" | "denies" }>;
  change?: ReviewViewRouteChange;
}

export interface ReviewViewRouteTable {
  /** `unavailable`: no code index for the view's head (not a TS / Vue project, or not built yet / failed). */
  status: "ready" | "unavailable";
  reason?: string;
  headSha: string;
  vue: ReviewViewVueRoute[];
  permissionKeys: ReviewViewPermissionKey[];
  http: ReviewViewHttpRoute[];
}

// ---------------------------------------------------------------------------
// Static i18n snapshot (DiffSnapshot.i18n)
// ---------------------------------------------------------------------------

export type ReviewViewI18nFramework =
  | "vue-i18n"
  | "i18next"
  | "react-intl"
  | "next-intl"
  | "umi"
  | "generic";

export type ReviewViewI18nKeyStatus = "complete" | "partial" | "missing" | "dynamic";

export type ReviewViewI18nLocaleFormat = "json" | "yaml" | "ts" | "js" | "vue-block";

export interface ReviewViewI18nLocaleFile {
  locale: string;
  path: string;
  /** Namespace when locales are split into per-namespace files (e.g. `common`, `auth`). */
  namespace?: string;
  format: ReviewViewI18nLocaleFormat;
  /** True when this locale file itself is touched by the MR diff. */
  changedInDiff?: boolean;
}

export interface ReviewViewI18nTranslation {
  /** Translation text (truncated to cap); omitted when missing or empty. */
  value?: string;
  /** File path where this key is defined, for linking to GitLab blob. */
  path?: string;
  /** 1-based line number in `path`, when known. */
  line?: number;
  /** Change to this key in the current MR's locale file, when applicable. */
  change?: "added" | "modified" | "deleted";
}

export interface ReviewViewI18nKeyEntry {
  key: string;
  namespace?: string;
  status: ReviewViewI18nKeyStatus;
  /** Per-locale translation details for every discovered locale; null means missing/empty. */
  translations: Record<string, ReviewViewI18nTranslation | null>;
  /** Locales where this key is missing or empty. */
  missingLocales: string[];
  /** True when at least one occurrence appears on an added diff line (`kind === "add"`). */
  inAddedLine: boolean;
}

export interface ReviewViewI18nOccurrence {
  fileId: string;
  /** 1-based line number (`newLine` on new side, `oldLine` on old side). */
  line: number;
  side: "new" | "old";
  /** 1-based UTF-16 column range `[col, endCol)`, matching `ReviewViewHoverToken`. */
  col: number;
  endCol: number;
  /** Key in `ReviewViewI18nSnapshot.keys` (or raw expression when `dynamic` is true). */
  key: string;
  /** Original call / component syntax, e.g. `$t`, `t`, `FormattedMessage`, `<i18n-t>`. */
  callee: string;
  /** True when this occurrence sits on an added diff line. */
  added: boolean;
  /** Dynamic key expression (cannot be statically verified as missing). */
  dynamic?: boolean;
}

/** A key added in some locale files in this MR that is missing in sibling locales. */
export interface ReviewViewI18nLocaleParityGap {
  key: string;
  addedInLocales: string[];
  missingInLocales: string[];
  sourcePath: string;
  sourceLine?: number;
}

export interface ReviewViewI18nStats {
  totalKeys: number;
  completeKeys: number;
  partialKeys: number;
  missingKeys: number;
  dynamicKeys: number;
  /** Keys with status `missing` or `partial` that appear on at least one added diff line. */
  addedMissingKeys: number;
}

export interface ReviewViewI18nSnapshot {
  frameworks: ReviewViewI18nFramework[];
  configSource: "i18n-ally" | "auto";
  /** Discovered locale codes, primary/default locale first. */
  locales: string[];
  defaultLocale: string;
  localeFiles: ReviewViewI18nLocaleFile[];
  /** Only keys actually referenced in the diff (bounded). */
  keys: Record<string, ReviewViewI18nKeyEntry>;
  /** Occurrences grouped by `DiffFile.fileId`. */
  occurrencesByFile: Record<string, ReviewViewI18nOccurrence[]>;
  /** Cross-locale parity gaps introduced by locale-file edits in this MR. */
  localeParityGaps: ReviewViewI18nLocaleParityGap[];
  stats: ReviewViewI18nStats;
  truncated?: boolean;
}
