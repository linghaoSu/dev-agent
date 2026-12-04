import { z } from "zod";
import type { ReviewTier } from "@ci-agent/shared";

/**
 * Zod schema for the review view JSON an `MR_REVIEW_VIEW` agent emits
 * (docs/design/review-view-design.md §3.2, §3.3; rule V1 in §4).
 *
 * Unlike `review-schema.ts`, this schema *is* a gate: a payload that fails it
 * makes the view FAILED. It therefore only checks what the normalizer cannot
 * repair — field presence and types. Length and count limits (V1.len),
 * duplicate ids (V1.id) and every cross-reference are left to
 * `normalizeReviewView`, which fixes them and records a repair instead of
 * throwing the whole view away.
 *
 * Two deliberate leniencies, both "an absent value means empty":
 *
 *   - Optional scalars accept `null` as well as absence; agents routinely emit
 *     `"flow": null` for "no flow". Both normalize to `undefined`.
 *   - The per-unit list fields (`keyLines`, `blastRadius`, `conflicts`,
 *     `evidenceIds`, `findingIndexes`, suggestion `items`) default to `[]`
 *     (V1.default in the design).
 *     Dropping a whole view because the agent omitted an empty list would
 *     contradict "能修就修".
 *
 * Unknown keys are stripped (zod's default), so fields the server owns —
 * `verification`, `anchor` on evidence, `hunkCount`, `synthetic` — can never be
 * smuggled in by the agent.
 */

/** An optional field that also accepts `null`, normalized to `undefined`. */
function optional<T extends z.ZodTypeAny>(schema: T) {
  return schema.nullish().transform((value): z.output<T> | undefined => value ?? undefined);
}

function list<T extends z.ZodTypeAny>(schema: T) {
  return z.array(schema).default([]);
}

const lineNumber = z.number().int();

const richTextSchema = z.array(
  z.object({
    text: z.string(),
    evidenceId: optional(z.string()),
    // §15.1.4: server-made from ids written into the text; also what a unit
    // carried over from an earlier view (§16) brings along. V6 drops dangling ones.
    cites: optional(z.array(z.string())),
  }),
);

const flowStepSchema = z.object({
  label: z.string(),
  tone: z.enum(["normal", "error", "result"]),
  edge: optional(z.string()),
  repeat: optional(z.number().int()),
});

const changeFlowSchema = z.object({
  subject: z.string(),
  anchor: optional(z.object({ path: z.string(), startLine: lineNumber, endLine: lineNumber })),
  before: list(flowStepSchema),
  after: list(flowStepSchema),
});

const keyLineSchema = z.object({
  path: z.string(),
  line: lineNumber,
  // Overwritten with the real line text; an agent that omits it loses nothing.
  code: z.string().default(""),
  note: z.string(),
});

const criterionItemSchema = z.object({
  text: z.string(),
  status: z.enum(["done", "not_done", "no_evidence"]),
  detail: z.string(),
  evidenceIds: list(z.string()),
});

const acceptanceCriteriaSchema = z.object({
  source: z.object({ kind: z.literal("issue"), iid: z.number().int(), title: z.string() }),
  items: list(criterionItemSchema),
});

const blastItemSchema = z.object({
  title: z.string(),
  detail: z.string(),
  level: z.enum(["info", "warn", "risk"]),
  evidenceIds: list(z.string()),
});

const conflictSideSchema = z.object({
  label: z.string(),
  statement: z.string(),
  evidenceId: z.string(),
});

const intentConflictSchema = z.object({
  conflictId: z.string(),
  title: z.string(),
  anchor: z.object({ path: z.string(), line: lineNumber }),
  sides: z.tuple([conflictSideSchema, conflictSideSchema]),
  current: z.union([z.literal(0), z.literal(1), z.null()]),
  note: z.string(),
});

const suggestionItemSchema = z.object({
  // Rewritten to "<unitId>.s<n>" by the normalizer, so the agent's value is
  // neither required nor kept.
  itemId: optional(z.string()),
  text: z.string(),
  evidenceIds: list(z.string()),
  findingIndexes: list(z.number().int()),
});

const unitSuggestionSchema = z.object({
  verdict: z.enum(["approve", "request_changes", "needs_decision"]),
  items: list(suggestionItemSchema),
  // Overwritten with the union of the items' indexes; accepted, never kept.
  findingIndexes: list(z.number().int()),
});

export const reviewUnitSchema = z.object({
  unitId: z.string(),
  title: z.string(),
  // §18.12.2: the tier is no longer the agent's. Whatever it still writes
  // (an old prompt, an old habit) is read and dropped: every unit it organized
  // is for a person to read; the normalizer sets the server's units apart.
  tier: z.unknown().transform((): ReviewTier => "human"),
  tierReason: z.unknown().transform(() => ""),
  // §18.12.2 / V19.missing: an absent or malformed self-assessment becomes
  // undefined here, and the normalizer turns that into `concern`.
  selfAssessment: z.object({
    level: z.enum(["clean", "concern", "defect"]),
    reason: z.string().nullish().transform((value) => value ?? ""),
    evidenceIds: list(z.string()),
    // The server's record of a change (§18.12.3). Only kept for a §16.3
    // carried answer; the normalizer drops it from an agent's answer.
    adjusted: z.object({
      from: z.enum(["clean", "concern", "defect"]).nullable(),
      reasons: z.array(z.string()),
    }).nullish().catch(undefined).transform((value) => value ?? undefined),
  }).nullish().catch(undefined).transform((value) => value ?? undefined),
  hunkIds: z.array(z.string()),
  narrative: z.object({
    facts: richTextSchema,
    briefed: richTextSchema,
    explained: richTextSchema,
    guided: richTextSchema,
  }),
  flow: optional(changeFlowSchema),
  keyLines: list(keyLineSchema),
  criteria: optional(acceptanceCriteriaSchema),
  blastRadius: list(blastItemSchema),
  conflicts: list(intentConflictSchema),
  suggestion: unitSuggestionSchema,
  // §15.1.3 / §15.1.6 / §15.2.4: all optional. An unknown role is dropped
  // rather than failing the view; V17 then infers one.
  role: z.enum(["core", "wiring", "mechanical"]).nullish().catch(undefined).transform((value) => value ?? undefined),
  dependsOn: optional(z.array(z.string())),
  fileIds: optional(z.array(z.string())),
  trace: optional(z.object({
    input: z.string(),
    steps: z.array(z.object({
      before: optional(z.string()),
      after: optional(z.string()),
      diverges: optional(z.boolean()),
    })),
    evidenceId: z.string(),
  })),
  pseudocode: optional(z.string()),
  // §18.13.9 V21's record of merged units. Only kept for a §16.3 carried
  // answer; the normalizer drops it from an agent's answer.
  absorbed: optional(z.array(z.object({
    unitId: z.string(),
    title: z.string(),
    kind: z.enum(["test", "serve"]),
    hunkIds: z.array(z.string()),
    summary: z.string(),
  }))).catch(undefined),
  risks: optional(z.array(z.object({
    kind: z.enum(["subtle", "breaking", "race", "perf"]),
    note: z.string(),
    evidenceIds: list(z.string()),
  }))),
});

const evidenceBase = { id: z.string(), label: z.string() };

const lineRefSchema = z.object({ path: z.string(), line: lineNumber });

export const evidenceSchema = z.discriminatedUnion("kind", [
  z.object({
    ...evidenceBase,
    kind: z.literal("source"),
    path: z.string(),
    startLine: lineNumber,
    endLine: optional(lineNumber),
  }),
  z.object({ ...evidenceBase, kind: z.literal("doc"), path: z.string(), quote: z.string(), at: optional(lineRefSchema) }),
  z.object({ ...evidenceBase, kind: z.literal("history"), commitSha: z.string(), quote: optional(z.string()) }),
  z.object({ ...evidenceBase, kind: z.literal("ticket"), issueIid: z.number().int(), quote: z.string() }),
  z.object({
    ...evidenceBase,
    kind: z.literal("graph"),
    symbol: z.string(),
    callers: z.array(z.object({ path: z.string(), line: lineNumber })),
  }),
  z.object({ ...evidenceBase, kind: z.literal("finding"), findingIndex: z.number().int() }),
  z.object({ ...evidenceBase, kind: z.literal("gap"), description: z.string(), at: optional(lineRefSchema) }),
  // §18.4.1: both parts optional here; an entry with neither is dropped by
  // V20.empty instead of failing the whole view.
  z.object({
    ...evidenceBase,
    kind: z.literal("run"),
    test: optional(z.object({
      pipelineId: z.number().int(),
      jobId: z.number().int(),
      suite: optional(z.string()),
      classname: optional(z.string()),
      name: z.string(),
      status: z.enum(["passed", "failed", "skipped", "error"]),
    })),
    browser: optional(z.object({ taskId: z.string(), operationId: z.string() })),
  }),
]);

export const reviewViewSchema = z.object({
  schemaVersion: z.literal(1),
  batch: z.object({ title: z.string(), summary: z.string() }),
  units: z.array(reviewUnitSchema).min(1, { message: "units must contain at least one unit" }),
  evidence: list(evidenceSchema),
  readingOrder: optional(z.array(z.string())),
  intent: optional(z.string()),
  splitRationale: optional(z.string()),
});

export type RawReviewView = z.output<typeof reviewViewSchema>;

/** V1.len: the whole JSON payload may not exceed 256 KB. */
export const REVIEW_VIEW_MAX_JSON_BYTES = 256 * 1024;

/** Where `reviewViewTextMatchOf` found the review view JSON: the object's text, and the message text before it. */
export interface ReviewViewTextMatch {
  text: string;
  /** The trimmed message before `text`; empty when the whole message is the object. */
  prefix: string;
}

/**
 * Finds the review view JSON in an agent's final message.
 *
 * Same tolerance as `reviewPayloadTextOf` (packages/shared/src/review-payload.ts):
 * either the whole message is the object, or the object is the last thing in
 * the message after a prose preface. Candidates are tried from the last `{`
 * backwards, so the first one that parses to an object carrying `units` or
 * `schemaVersion` wins. A nested object only wins when the outer object is
 * missing a closing brace (its slice then runs to the end of the message with
 * the braces balanced); `prefix` lets the caller tell that apart from a prose
 * preface (`leavesJsonObjectOpen`).
 */
export function reviewViewTextMatchOf(text: string): ReviewViewTextMatch | undefined {
  const trimmed = text.trim();
  if (isReviewViewCandidate(trimmed)) {
    return { text: trimmed, prefix: "" };
  }
  let objectStart = trimmed.lastIndexOf("{");
  while (objectStart > 0) {
    const candidate = trimmed.slice(objectStart);
    if (isReviewViewCandidate(candidate)) {
      return { text: candidate, prefix: trimmed.slice(0, objectStart) };
    }
    objectStart = trimmed.lastIndexOf("{", objectStart - 1);
  }
  return undefined;
}

/**
 * Whether the message text before the chosen object leaves a JSON object open, i.e. the object is nested in an outer
 * object that never closed. Counted from the first `{` that starts a JSON object (`{` followed by `"`), over braces and
 * brackets outside strings; a prose preface has no such opening, or closes it again.
 */
export function leavesJsonObjectOpen(prefix: string): boolean {
  const start = prefix.search(/\{\s*"/);
  if (start < 0) {
    return false;
  }
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (const char of prefix.slice(start)) {
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
    } else if (char === '"') {
      inString = true;
    } else if (char === "{" || char === "[") {
      depth += 1;
    } else if (char === "}" || char === "]") {
      depth = Math.max(0, depth - 1);
    }
  }
  return depth > 0;
}

/**
 * The one unclosed shape repaired deterministically: the message is exactly `{"schemaVersion":1,"batch":{…}` where the
 * agent never closed `batch` after its summary, so every top-level field (intent, units, evidence, …) landed inside
 * `batch` and the outer object lacks its last `}`. The nested object found is that over-full `batch`; it must carry
 * string `title` and `summary` and a `units` array, and nothing naming the outer object. Anything else returns undefined.
 */
export function repairUnclosedBatch(prefix: string, found: unknown): Record<string, unknown> | undefined {
  if (!/^\{\s*"schemaVersion"\s*:\s*1\s*,\s*"batch"\s*:\s*$/.test(prefix)) {
    return undefined;
  }
  if (typeof found !== "object" || found === null || Array.isArray(found)) {
    return undefined;
  }
  const { title, summary, ...rest } = found as Record<string, unknown>;
  if (typeof title !== "string" || typeof summary !== "string" || !Array.isArray(rest.units) || "batch" in rest || "schemaVersion" in rest) {
    return undefined;
  }
  return { schemaVersion: 1, batch: { title, summary }, ...rest };
}

function isReviewViewCandidate(text: string): boolean {
  if (!text.startsWith("{") || !text.endsWith("}")) {
    return false;
  }
  if (!text.includes("units") && !text.includes("schemaVersion")) {
    return false;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) &&
      ("units" in parsed || "schemaVersion" in parsed);
  } catch {
    return false;
  }
}
