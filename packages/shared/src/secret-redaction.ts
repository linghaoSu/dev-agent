/**
 * Redacts known secret VALUES from text.
 *
 * Every other redaction helper in this repo matches by key name or URL shape:
 * `GITLAB_TOKEN=...` in docker argv, `?token=...` in a URL, `VUE_APP_*=...` in
 * an issue description. That works only where the secret is still attached to
 * its name.
 *
 * Most of the text this system handles has no such structure. A token reaches
 * us inside `git clone https://oauth2:<token>@host/...`, inside a `glab`
 * failure, inside a CI job trace, or pasted by a human into an MR comment. No
 * key-name pattern finds those.
 *
 * This takes the opposite approach: the server already holds the secrets it
 * hands out, so it can look for those exact strings. No guessing, no pattern
 * that can drift from what is actually sensitive.
 */

const PLACEHOLDER = "[REDACTED]";

/**
 * Values shorter than this are not redacted.
 *
 * A short or common value would match ordinary text everywhere and destroy it —
 * a config that set a token to "x" or "test" would turn every prose "x" into
 * `[REDACTED]`. Real GitLab PATs and OAuth tokens are 20+ characters, so this
 * costs nothing legitimate and prevents a misconfiguration from corrupting
 * every stored note and error message.
 */
const MIN_SECRET_LENGTH = 12;

export interface SecretRedactor {
  /** Replaces every known secret occurrence in `text`. */
  redact(text: string): string;
  /** Same, for a value that may not be a string; non-strings pass through. */
  redactUnknown(value: unknown): unknown;
  /** Whether this redactor holds any secret VALUE. False means value redaction is identity. */
  readonly active: boolean;
  /** Whether this redactor also rewrites by pattern. Value-only redactors omit it. */
  readonly hasPatterns?: boolean;
  /**
   * Whether `redact` can change anything at all (`active || hasPatterns`).
   *
   * `active` cannot answer that question any more: a pattern redactor holds no
   * value yet rewrites text. Callers short-circuiting on "this redactor is a
   * no-op" must read this; `active` keeps its narrower meaning so the existing
   * consumers that really do mean "holds a value" are unaffected.
   */
  readonly rewrites: boolean;
}

/**
 * Builds a redactor over the given secret values.
 *
 * Accepts the raw values rather than an env map on purpose: the same token
 * arrives under several names (`GITLAB_TOKEN` and `GITLAB_FE_PR_TOKEN` are the
 * same PAT), and in a session it is the end user's OAuth token rather than the
 * bot's. Working from values means the caller passes whatever it actually used
 * for that task and every name collapses to one entry.
 */
export function createSecretRedactor(secrets: Iterable<string | undefined | null>): SecretRedactor {
  const variants = new Set<string>();
  for (const secret of secrets) {
    for (const variant of secretVariants(secret)) {
      variants.add(variant);
    }
  }

  // Longest first: a token and its URL-encoded form can share a prefix, and
  // replacing the shorter one first would leave the tail of the longer one
  // exposed in the output.
  const ordered = [...variants].sort((left, right) => right.length - left.length);
  const active = ordered.length > 0;

  const redact = (text: string): string => {
    if (!active || !text) {
      return text;
    }
    let result = text;
    for (const secret of ordered) {
      if (result.includes(secret)) {
        result = result.replaceAll(secret, PLACEHOLDER);
      }
    }
    return result;
  };

  return {
    active,
    rewrites: active,
    redact,
    redactUnknown: (value) => (typeof value === "string" ? redact(value) : value),
  };
}

/** A redactor that holds nothing, for callers with no secrets to scrub. */
export const inertSecretRedactor: SecretRedactor = createSecretRedactor([]);

/**
 * Forms of a secret worth searching for.
 *
 * A token embedded in a URL is percent-encoded, so the raw value alone would
 * miss it. Both forms are searched; when encoding changes nothing, the Set
 * collapses them to one entry.
 */
function secretVariants(secret: string | undefined | null): string[] {
  const trimmed = typeof secret === "string" ? secret.trim() : "";
  if (trimmed.length < MIN_SECRET_LENGTH) {
    return [];
  }
  const variants = [trimmed];
  const encoded = encodeURIComponent(trimmed);
  if (encoded !== trimmed) {
    variants.push(encoded);
  }
  return variants;
}

/**
 * Deep-redacts a JSON-serialisable structure, preserving its shape.
 *
 * Used for records that are stored as JSON rather than as a single string —
 * a context snapshot carries note bodies, descriptions and file paths at
 * several depths, and redacting only the top level would miss all of them.
 *
 * Object KEYS are left alone: they are field names from our own schema, never
 * user text, and rewriting one would silently change the shape of the record.
 */
export function redactDeep<T>(value: T, redactor: SecretRedactor): T {
  if (!redactor.rewrites) {
    return value;
  }
  return redactValue(value, redactor) as T;
}

function redactValue(value: unknown, redactor: SecretRedactor): unknown {
  if (typeof value === "string") {
    return redactor.redact(value);
  }
  if (Array.isArray(value)) {
    return value.map((entry) => redactValue(entry, redactor));
  }
  // Plain objects only. A Date, a Buffer or a class instance must survive
  // unchanged; rebuilding one from its entries would strip its prototype.
  if (isPlainObject(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, redactValue(entry, redactor)]),
    );
  }
  return value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

/**
 * Shapes that identify a credential on their own, for tokens no caller could
 * have listed.
 *
 * `readCredentialTokenFields` is best-effort by construction — it reads field
 * names that have been observed, from files whose schemas are undocumented and
 * have changed before. A token under a name nobody has seen yet reaches the
 * logs with nothing to match it. These patterns are the second line: they need
 * no prior knowledge of where the value was stored.
 *
 * Every pattern is anchored on a vendor prefix and demands 20+ characters, so
 * ordinary text cannot reach them; none nests a quantifier, so none can
 * backtrack catastrophically. The charset deliberately excludes `.`, `/`, `+`
 * and `=`, which is what keeps commit SHAs, base64 diff payloads and npm
 * `sha512-` integrity strings out.
 *
 * Every prefix also demands a left boundary. Without it `sk-` matches INSIDE
 * `task-`, `risk-` and `disk-`, and this repo writes `task-<uuid>` everywhere —
 * workspace leases, `/tmp/ci-agent-task-<uuid>.pid`, branch names — so an
 * unbounded rule turns routine log lines into `ta[REDACTED]` on every
 * deployment.
 */
export const SECRET_PATTERNS: readonly RegExp[] = [
  // sk-ant- first, and the generic sk- rule excludes it by lookahead: matching
  // `sk-` first would consume only the prefix and leave a readable `ant-…` tail.
  /(?<![A-Za-z0-9_-])sk-ant-[A-Za-z0-9_-]{20,}/g,
  /(?<![A-Za-z0-9_-])sk-(?!ant-)[A-Za-z0-9_-]{20,}/g,
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  /(?<![A-Za-z0-9_-])gh[uo]_[A-Za-z0-9]{20,}/g,
];

/** A redactor that matches only by shape, holding no values (`active === false`). */
export function createPatternRedactor(): SecretRedactor {
  return createShapeRedactor(SECRET_PATTERNS);
}

/**
 * A redactor for the given shapes only (each a /g literal), holding no values. createPatternRedactor is this over
 * SECRET_PATTERNS; a caller with a shape of its own (a token format it issues) builds one for it.
 */
export function createShapeRedactor(patterns: readonly RegExp[]): SecretRedactor {
  const redact = (text: string): string => {
    if (!text) {
      return text;
    }
    let result = text;
    for (const pattern of patterns) {
      // The literals carry /g and are module-level, so lastIndex must not be
      // allowed to survive a call; replaceAll resets it, but only on a fresh
      // regex per use would that be automatic.
      pattern.lastIndex = 0;
      result = result.replace(pattern, PLACEHOLDER);
    }
    return result;
  };
  return {
    active: false,
    hasPatterns: true,
    rewrites: true,
    redact,
    redactUnknown: (value) => (typeof value === "string" ? redact(value) : value),
  };
}

/** Runs the given redactors in order; a chain that rewrites nothing collapses to inert. */
export function composeRedactors(...redactors: SecretRedactor[]): SecretRedactor {
  const effective = redactors.filter((redactor) => redactor.rewrites);
  if (effective.length === 0) {
    return inertSecretRedactor;
  }
  if (effective.length === 1) {
    return effective[0]!;
  }
  const redact = (text: string): string =>
    effective.reduce((current, redactor) => redactor.redact(current), text);
  return {
    active: effective.some((redactor) => redactor.active),
    hasPatterns: effective.some((redactor) => redactor.hasPatterns === true),
    rewrites: true,
    redact,
    redactUnknown: (value) => (typeof value === "string" ? redact(value) : value),
  };
}

/**
 * The redactor a task's stored text goes through: known values first, then the
 * shape fallback.
 *
 * Order matters. Value redaction is exact and reversible-free; running it first
 * means a value that is also pattern-shaped is reported as one `[REDACTED]`
 * rather than being half-consumed by a pattern and leaving a tail.
 */
export function createTaskRedactor(options: {
  secrets: Iterable<string | undefined | null>;
  patterns?: boolean;
}): SecretRedactor {
  const values = createSecretRedactor(options.secrets);
  return options.patterns === false
    ? values
    : composeRedactors(values, createPatternRedactor());
}
