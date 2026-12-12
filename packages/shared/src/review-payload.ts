/**
 * Recognises the structured review payload an agent emits as its final answer.
 *
 * The review contract (apps/server/src/prompt-contract.ts) asks the agent to
 * finish with a JSON object — `changeSummary` plus `comments[]` — which the
 * reporter turns into GitLab discussions. In the web transcript that same
 * object arrived as one unbroken wall of JSON: the operator-facing summary and
 * every finding were there, but buried in braces and escape sequences.
 *
 * This reads the payload back out so the transcript can render it the way the
 * reporter does. Deliberately tolerant in the same places the server is
 * (apps/server/src/review-schema.ts): snake_case aliases, `file` for `path`,
 * and a summary-only payload with no findings are all legitimate.
 *
 * Returns undefined for anything that is not a review payload, so ordinary
 * prose falls through to the normal markdown rendering untouched.
 */

export interface ReviewPayloadComment {
  category?: string;
  severity?: string;
  title?: string;
  body: string;
  path?: string;
  line?: number;
}

export interface ReviewPayload {
  changeSummary?: string;
  comments: ReviewPayloadComment[];
}

export interface ReviewMessage {
  payload: ReviewPayload;
  prose?: string;
}

const REVIEW_COMMENT_KEYS = ["category", "severity"] as const;

/**
 * Distinguishes the review contract from ordinary API responses that also use
 * a `comments` array. A summary is sufficient; without one, every published
 * comment must carry review taxonomy.
 */
export function isReviewPayloadShape(payload: ReviewPayload): boolean {
  if (payload.changeSummary !== undefined) {
    return true;
  }
  return payload.comments.length > 0 && payload.comments.every((comment) =>
    REVIEW_COMMENT_KEYS.some((key) => comment[key] !== undefined)
  );
}

/** Returns the exact JSON suffix both the console and reporter should parse. */
export function reviewPayloadTextOf(text: string): string | undefined {
  const trimmed = text.trim();
  if (parseReviewPayload(trimmed)) {
    return trimmed;
  }

  let objectStart = trimmed.lastIndexOf("{");
  while (objectStart >= 0) {
    const candidate = trimmed.slice(objectStart);
    if (parseReviewPayload(candidate)) {
      return candidate;
    }
    if (objectStart === 0) {
      break;
    }
    objectStart = trimmed.lastIndexOf("{", objectStart - 1);
  }
  return undefined;
}

/** Keep the original wire object for the Manager's strict finding and verdict checks. */
export function finalReviewJson(answer: string): string | undefined {
  const text = answer.trim();
  const fence = /(?:^|\n)```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(text);
  if (fence) {
    const candidate = fence[1]?.trim();
    return candidate && parseReviewPayload(candidate) ? candidate : undefined;
  }
  if (!text.endsWith("}")) return undefined;
  if (parseReviewPayload(text)) return text;
  // Never recover an inner object from malformed JSON. A prose prefix is allowed.
  if ((text.startsWith("{") || text.startsWith("[")) || (text.match(/{/g)?.length ?? 0) > 1024) return undefined;
  return reviewPayloadTextOf(text);
}

/**
 * Reads a review payload that is either the whole message or the final JSON
 * object after a prose preface. Some agents explain their result first and
 * then append the machine-readable payload the reporter consumes. Keeping the
 * two parts separate lets the console render both without exposing raw JSON.
 */
export function parseReviewMessage(text: string): ReviewMessage | undefined {
  const trimmed = text.trim();
  const payloadText = reviewPayloadTextOf(trimmed);
  if (!payloadText) {
    return undefined;
  }
  const payload = parseReviewPayload(payloadText)!;
  const prose = trimmed.slice(0, trimmed.length - payloadText.length).trim();
  return { payload, ...(prose === "" ? {} : { prose }) };
}

export function parseReviewPayload(text: string): ReviewPayload | undefined {
  const trimmed = text.trim();
  // Cheap gate before the parse: the vast majority of assistant messages are
  // prose, and JSON.parse on every one of them is wasted work.
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
    return undefined;
  }
  if (
    !trimmed.includes("changeSummary") && !trimmed.includes("change_summary") &&
    !trimmed.includes("comments") && !trimmed.includes("findings") &&
    !trimmed.includes("reviewComments") && !trimmed.includes("review_comments")
  ) {
    return undefined;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) {
    return undefined;
  }

  const changeSummary = readString(parsed.changeSummary) ?? readString(parsed.change_summary);
  // Same precedence the server resolves in (review-schema.ts): `??` takes the
  // first non-nullish alias, so an empty `comments: []` shadows every later
  // one. Matching that exactly matters — reading a different alias than the
  // reporter did would show findings the console invented, or hide ones it
  // actually published.
  const rawComments = parsed.comments ?? parsed.findings ?? parsed.reviewComments ?? parsed.review_comments;
  // A comment list present but not an array means this is some other JSON
  // object that happens to use the key; refuse it rather than rendering a
  // half-read payload as though it were a review.
  if (rawComments !== undefined && !Array.isArray(rawComments)) {
    return undefined;
  }
  const comments = Array.isArray(rawComments) ? rawComments.flatMap(readComment) : [];

  // A payload must carry at least one of the two halves to be a review; an
  // empty `{}` or an unrelated object is not.
  if (changeSummary === undefined && !Array.isArray(rawComments)) {
    return undefined;
  }

  return { ...(changeSummary === undefined ? {} : { changeSummary }), comments };
}

function readComment(value: unknown): ReviewPayloadComment[] {
  if (!isRecord(value)) {
    return [];
  }
  // The displayed body follows the reporter's exact fallback chain, including
  // `title` for compatible title-only comments.
  const body = readString(value.body) ??
    readString(value.comment) ??
    readString(value.message) ??
    readString(value.description) ??
    readString(value.title);
  if (body === undefined) {
    return [];
  }
  // The location can be flat or nested under `location`, and the line has
  // three spellings. All of them publish, so all of them display.
  const location = isRecord(value.location) ? value.location : undefined;
  const path = readString(value.path) ??
    readString(value.file) ??
    readString(location?.path) ??
    readString(location?.file);
  const line = readLine(value.line) ??
    readLine(value.newLine) ??
    readLine(value.new_line) ??
    readLine(location?.line) ??
    readLine(location?.newLine) ??
    readLine(location?.new_line);
  return [{
    body,
    ...optional("category", readString(value.category)),
    ...optional("severity", readString(value.severity)),
    ...optional("title", readString(value.title)),
    ...optional("path", path),
    ...(line === undefined ? {} : { line }),
  }];
}

/** A line number, as a number or the all-digit string the server also takes. */
function readLine(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    return Number(value.trim());
  }
  return undefined;
}

function optional<K extends string>(key: K, value: string | undefined): Partial<Record<K, string>> {
  return value === undefined ? {} : ({ [key]: value } as Record<K, string>);
}

function readString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
