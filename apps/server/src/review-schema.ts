import { z } from "zod";

/**
 * Zod schemas describing the review JSON that `reporter.ts` extracts from the
 * agent's final assistant message.
 *
 * IMPORTANT — these schemas are a *diagnostic* statement of the prompt
 * contract, never a gate. They are consulted only to build the
 * observability-only `ReviewParseFailure` record; comment extraction runs
 * through the unchanged duck-typing path in `reviewResultFromJsonValue` /
 * `reviewCommentFromCandidate` regardless of what is reported here. Nothing
 * validated here can ever cost a published comment.
 *
 *   - The schema is mostly as permissive as the extractor: unknown keys pass
 *     through (`.passthrough()`), and the several accepted aliases
 *     (`comment`/`message`/`description` for `body`,
 *     `findings`/`reviewComments`/`review_comments` for `comments`,
 *     `change_summary` for `changeSummary`, `file` for `path`,
 *     `newLine`/`new_line` for `line`, and a nested `location` object) are all
 *     modelled, because the extractor reads them.
 *   - Two deliberate *drift* rules go beyond the extractor (issue #58):
 *     `category` is required (the prompt contract mandates it, so its absence
 *     is a contract drift worth recording even though the extractor defaults
 *     it), and the body/title refinement trims before checking, mirroring
 *     `stringValue()` so a whitespace-only body — silently dropped by the
 *     extractor today — is recorded rather than passing validation.
 *   - `category` and `severity` are plain strings, not enums:
 *     `normalizeReviewTaxonomy` accepts *any* string and falls back to a
 *     default, so enumerating the taxonomy here would report payloads that are
 *     perfectly acceptable today.
 *
 * Tightening any rule here changes what gets *reported as broken*, never what
 * gets extracted or published.
 */

/** A string field the extractor reads with `stringValue()` (non-strings are ignored). */
const looseString = z.string();

/**
 * A location field the extractor reads with `numberValue()`.
 *
 * `numberValue` (reporter.ts) accepts an integer **or** an all-digit string
 * (`/^\d+$/` after trimming), so `{"line": "640"}` and `{"line": " 640 "}` are
 * both extracted exactly like `{"line": 640}`. An earlier revision of this
 * schema used a bare `z.number()`, which flagged the string form as a schema
 * failure — a false positive. Mirror `numberValue` instead.
 *
 * Both arms additionally require a value >= 1, matching
 * `reviewCommentLocation`, which drops the whole location when `line < 1`.
 * A `0`, a negative line or `"0"` therefore silently demotes a would-be
 * inline comment to a global one — exactly the kind of silent degradation
 * this record exists to surface, so it is reported rather than accepted.
 */
const POSITIVE_INTEGER_STRING = /^\d+$/;

const looseNumber = z.union([
  z.number().int().min(1, { message: "line must be a positive integer (>= 1)" }),
  z.string().refine(
    (value) => {
      const trimmed = value.trim();
      return POSITIVE_INTEGER_STRING.test(trimmed) && Number(trimmed) >= 1;
    },
    { message: "line must be a positive integer (>= 1), as a number or an all-digit string" },
  ),
]);

/**
 * Nested `{ location: { path, line } }`. `reviewCommentLocation` falls back to
 * reading `path`/`line` off the comment itself when this is absent, so it is
 * optional and its own fields are optional too.
 */
export const reviewCommentLocationSchema = z
  .object({
    path: looseString.optional(),
    file: looseString.optional(),
    line: looseNumber.optional(),
    newLine: looseNumber.optional(),
    new_line: looseNumber.optional(),
  })
  .passthrough();

/**
 * One review comment. Field-for-field what `reviewCommentFromCandidate` reads.
 *
 * Two constraints are *diagnostic* rather than extractive:
 *
 *   - `category` is REQUIRED. The extractor still happily drops it (a comment
 *     without a category is published with the default taxonomy), but issue #58
 *     asks for a missing `category` to be *recorded* as a contract drift, since
 *     the prompt contract mandates it. Because `validateReviewPayload` is only
 *     ever consulted to build the observability-only `reviewParseFailure`
 *     record, requiring it here cannot cost a published comment.
 *   - The body/title refinement mirrors `stringValue()`: the extractor trims
 *     and treats whitespace-only text as absent, so `{"body": "   "}` is
 *     silently dropped today. Checking `!== undefined` therefore under-reports;
 *     the refinement trims, exactly like the extractor.
 */
const nonBlank = (value: unknown): boolean => typeof value === "string" && value.trim() !== "";

export const reviewCommentSchema = z
  .object({
    // Trim-checked, mirroring `stringValue()`: the extractor treats a
    // whitespace-only category exactly like a missing one (the comment is
    // published with the default taxonomy), so `"   "` is the same contract
    // drift as absence and must be recorded, not accepted (a previous review review).
    category: looseString.refine(nonBlank, { message: "category must be a non-blank string" }),
    severity: looseString.optional(),
    title: looseString.optional(),
    body: looseString.optional(),
    comment: looseString.optional(),
    message: looseString.optional(),
    description: looseString.optional(),
    path: looseString.optional(),
    file: looseString.optional(),
    line: looseNumber.optional(),
    newLine: looseNumber.optional(),
    new_line: looseNumber.optional(),
    location: reviewCommentLocationSchema.optional(),
  })
  .passthrough()
  .refine(
    (value) =>
      nonBlank(value.body) ||
      nonBlank(value.comment) ||
      nonBlank(value.message) ||
      nonBlank(value.description) ||
      nonBlank(value.title),
    { message: "comment must carry a non-empty body (or comment/message/description) or title" },
  );

/**
 * The keys `reviewResultFromJsonValue` actually reads off the top-level
 * object. Anything outside this set is invisible to the extractor.
 */
export const RECOGNIZED_TOP_LEVEL_KEYS = [
  "changeSummary",
  "change_summary",
  "comments",
  "findings",
  "reviewComments",
  "review_comments",
] as const;

/**
 * The comment-list aliases, in the exact precedence order
 * `reviewResultFromJsonValue` resolves them:
 *
 *   value["comments"] ?? value["findings"] ?? value["reviewComments"] ?? value["review_comments"]
 *
 * `??` takes the first NON-NULLISH entry, so an empty `comments: []` shadows
 * every later alias — the payload is not merged, and the losers are dropped
 * without a trace.
 */
export const COMMENT_LIST_ALIASES = [
  "comments",
  "findings",
  "reviewComments",
  "review_comments",
] as const;

/**
 * The top-level review object: `changeSummary` plus `comments[]`, with the
 * aliases the extractor accepts for both.
 *
 * Every field being optional plus `.passthrough()` made a payload whose keys
 * are ALL misspelled — `{"changeSummry": "...", "commentz": [...]}` — validate
 * cleanly while extracting zero comments and recording zero failures: the
 * worst possible outcome, since a real review silently evaporates with no
 * trace. The refinement below closes that hole: an object that carries keys
 * but none the extractor recognizes is reported.
 *
 * Two existing semantics are deliberately preserved:
 *   - A genuinely empty `{}` stays valid. It carries no misspelling to warn
 *     about, and `23-empty-comments`-style "nothing to report" replies must
 *     not be turned into failures.
 *   - A summary-only payload (`{"changeSummary": "..."}`) stays valid, because
 *     `changeSummary` IS recognized — a review with no findings is legitimate.
 *
 * The second refinement covers the mirror-image blind spot: several comment
 * list aliases present at once. `reviewResultFromJsonValue` resolves them with
 * `??`, taking the first non-nullish one, so
 * `{"comments": [], "findings": [<real problems>]}` publishes nothing while
 * the findings vanish silently. Per this file's standing rule the *extractor*
 * is left exactly as-is (schema is observability, never a gate); the drift is
 * recorded instead, and the comments continue to be published — or not —
 * precisely as before.
 */
export const reviewResultObjectSchema = z
  .object({
    changeSummary: looseString.optional(),
    change_summary: looseString.optional(),
    comments: z.array(reviewCommentSchema).optional(),
    findings: z.array(reviewCommentSchema).optional(),
    reviewComments: z.array(reviewCommentSchema).optional(),
    review_comments: z.array(reviewCommentSchema).optional(),
  })
  .passthrough()
  .refine(
    (value) => {
      const keys = Object.keys(value);
      // An empty object carries no misspelling to report.
      if (keys.length === 0) {
        return true;
      }
      return keys.some((key) => (RECOGNIZED_TOP_LEVEL_KEYS as readonly string[]).includes(key));
    },
    {
      message:
        `object carries no field the extractor reads (expected one of: ${RECOGNIZED_TOP_LEVEL_KEYS.join(", ")})`,
    },
  )
  .refine(
    (value) => presentCommentListAliases(value).length <= 1,
    (value) => {
      const present = presentCommentListAliases(value);
      const [winner, ...ignored] = present;
      return {
        // `path` is deliberately the LOSING alias rather than the root: that is
        // the key whose contents were dropped, so it is what a human needs to
        // look at. (One issue is emitted per validation, naming the first
        // ignored alias; the message lists them all.)
        path: [ignored[0] ?? ""],
        message:
          `multiple comment list aliases present (${present.join(", ")}); ` +
          `the extractor reads only \`${winner}\` and silently ignores ${ignored.map((key) => `\`${key}\``).join(", ")}`,
      };
    },
  );

/**
 * Which comment-list aliases a payload actually carries, in extractor
 * precedence order.
 *
 * Mirrors `??`, NOT truthiness: a present-but-empty array (`comments: []`) is
 * non-nullish and therefore wins, which is exactly the case that makes this
 * check worth having. An explicit `null`/`undefined` is skipped by `??`, so it
 * is not counted here either.
 */
function presentCommentListAliases(value: Record<string, unknown>): string[] {
  return COMMENT_LIST_ALIASES.filter((alias) => value[alias] !== undefined && value[alias] !== null);
}

/**
 * A bare top-level array of comments is also accepted by
 * `reviewResultFromJsonValue`, so the payload schema is a union.
 */
export const reviewPayloadSchema = z.union([
  reviewResultObjectSchema,
  z.array(reviewCommentSchema),
]);

export type ReviewPayload = z.infer<typeof reviewPayloadSchema>;

export interface ReviewSchemaIssue {
  /** Dotted path to the offending field, e.g. `comments.0.category`. */
  path: string;
  message: string;
}

export type ReviewSchemaValidation =
  | { ok: true }
  | { ok: false; issues: ReviewSchemaIssue[] };

/**
 * Validates one already-parsed JSON candidate against the review payload
 * schema. Purely diagnostic — callers must not gate extraction on the result.
 *
 * Dispatches on `Array.isArray` rather than running `reviewPayloadSchema`
 * (the union) directly: zod reports a failed union as a single
 * `invalid_union` issue at the root, which would collapse every field path to
 * `""` and make the recorded failure useless for diagnosis. Picking the arm
 * first keeps issue paths precise (`comments.0.category`).
 */
export function validateReviewPayload(value: unknown): ReviewSchemaValidation {
  const schema = Array.isArray(value) ? z.array(reviewCommentSchema) : reviewResultObjectSchema;
  const result = schema.safeParse(value);
  if (result.success) {
    return { ok: true };
  }
  return { ok: false, issues: schemaIssues(result.error) };
}

const MAX_REPORTED_ISSUES = 20;

function schemaIssues(error: z.ZodError): ReviewSchemaIssue[] {
  const seen = new Set<string>();
  const issues: ReviewSchemaIssue[] = [];
  for (const issue of error.issues) {
    const path = issue.path.join(".");
    const key = `${path} :: ${issue.message}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    issues.push({ path, message: issue.message });
    if (issues.length >= MAX_REPORTED_ISSUES) {
      break;
    }
  }
  return issues;
}
