import { describe, expect, it } from "vitest";

import {
  SECRET_PATTERNS,
  composeRedactors,
  createPatternRedactor,
  createSecretRedactor,
  createTaskRedactor,
  inertSecretRedactor,
  redactDeep,
} from "../packages/shared/src/index.ts";

const TOKEN = "glpat-AbCdEf1234567890xyz";
const OAUTH = "gloas-0123456789abcdef0123456789abcdef";

describe("secret redaction by value", () => {
  /**
   * The reason this exists. Every other helper in the repo matches a key name
   * or a URL parameter, so none of them find a token that arrives welded into
   * a clone URL, a CLI failure, or a pasted comment.
   */
  it("finds the token where no key-name rule could", () => {
    const redactor = createSecretRedactor([TOKEN]);

    expect(redactor.redact(`git clone https://oauth2:${TOKEN}@gitlab.example/g/p.git`))
      .toBe("git clone https://oauth2:[REDACTED]@gitlab.example/g/p.git");
    expect(redactor.redact(`glab: 401 unauthorized (token ${TOKEN})`))
      .toBe("glab: 401 unauthorized (token [REDACTED])");
    // A human pasting it into an MR comment, with no `KEY=` around it at all.
    expect(redactor.redact(`用这个跑一下：${TOKEN}`)).toBe("用这个跑一下：[REDACTED]");
  });

  it("redacts the percent-encoded form, since a token in a URL is encoded", () => {
    const slashy = "glpat-with/slash+plus=eq";
    const redactor = createSecretRedactor([slashy]);

    expect(redactor.redact(`https://host/?t=${encodeURIComponent(slashy)}`)).toBe("https://host/?t=[REDACTED]");
    expect(redactor.redact(slashy)).toBe("[REDACTED]");
  });

  it("redacts every occurrence, not just the first", () => {
    const redactor = createSecretRedactor([TOKEN]);

    expect(redactor.redact(`${TOKEN} then ${TOKEN}`)).toBe("[REDACTED] then [REDACTED]");
  });

  it("collapses the several names one token is handed out under", () => {
    // GITLAB_TOKEN and GITLAB_FE_PR_TOKEN carry the same PAT, and a session
    // swaps in the user's OAuth token. Working from values means all of them
    // are covered without enumerating names.
    const redactor = createSecretRedactor([TOKEN, TOKEN, OAUTH, undefined, null]);

    expect(redactor.redact(`${TOKEN} / ${OAUTH}`)).toBe("[REDACTED] / [REDACTED]");
  });

  it("redacts the longest match first, so an overlapping prefix is not left exposed", () => {
    const short = "glpat-abcdefghijkl";
    const long = `${short}-extended-suffix`;
    const redactor = createSecretRedactor([short, long]);

    // Replacing the short one first would leave "-extended-suffix" dangling in
    // the output — the tail of a real secret, printed in the clear.
    expect(redactor.redact(long)).toBe("[REDACTED]");
  });

  /**
   * A misconfiguration that set a token to "x" or "test" must not turn every
   * occurrence of that word in every stored note into [REDACTED]. Real GitLab
   * tokens are far longer than the floor, so nothing legitimate is lost.
   */
  it("ignores values too short to be a real secret, rather than shredding ordinary text", () => {
    const redactor = createSecretRedactor(["x", "test", "abc123", "           "]);

    expect(redactor.active).toBe(false);
    expect(redactor.redact("test the x in abc123")).toBe("test the x in abc123");
  });

  it("is a pass-through when it holds nothing", () => {
    expect(inertSecretRedactor.active).toBe(false);
    expect(inertSecretRedactor.redact("anything at all")).toBe("anything at all");
    expect(createSecretRedactor([]).redact(`${TOKEN}`)).toBe(TOKEN);
  });

  it("leaves non-strings alone instead of stringifying them", () => {
    const redactor = createSecretRedactor([TOKEN]);

    expect(redactor.redactUnknown(42)).toBe(42);
    expect(redactor.redactUnknown(null)).toBeNull();
    expect(redactor.redactUnknown(undefined)).toBeUndefined();
    expect(redactor.redactUnknown(TOKEN)).toBe("[REDACTED]");
  });
});

describe("deep redaction of stored records", () => {
  /**
   * A GitLab context snapshot is stored as one JSON blob carrying note bodies,
   * descriptions and file paths several levels down. Redacting only the top
   * level would miss all of them.
   */
  it("reaches secrets nested in arrays and objects, preserving the shape", () => {
    const redactor = createSecretRedactor([TOKEN]);
    const snapshot = {
      contextSnapshotId: "task:mr:45:2026-08-27T00:00:00.000Z",
      maxItems: 20,
      truncated: false,
      mergeRequest: { title: "Add feature", description: `deploy with ${TOKEN}` },
      discussions: [
        { id: "d1", notes: [{ id: 1, body: `try ${TOKEN}` }, { id: 2, body: "clean" }] },
      ],
    };

    expect(redactDeep(snapshot, redactor)).toEqual({
      contextSnapshotId: "task:mr:45:2026-08-27T00:00:00.000Z",
      maxItems: 20,
      truncated: false,
      mergeRequest: { title: "Add feature", description: "deploy with [REDACTED]" },
      discussions: [
        { id: "d1", notes: [{ id: 1, body: "try [REDACTED]" }, { id: 2, body: "clean" }] },
      ],
    });
  });

  it("leaves object keys alone, since they are our own field names", () => {
    const redactor = createSecretRedactor([TOKEN]);

    // Rewriting a key would silently change the record's shape and break every
    // reader of it.
    expect(redactDeep({ [TOKEN]: "value" }, redactor)).toEqual({ [TOKEN]: "value" });
  });

  it("does not rebuild non-plain objects, which would strip their prototype", () => {
    const redactor = createSecretRedactor([TOKEN]);
    const date = new Date(0);

    const result = redactDeep({ fetchedAt: date, body: `x ${TOKEN}` }, redactor);

    expect(result.fetchedAt).toBeInstanceOf(Date);
    expect(result.fetchedAt).toBe(date);
    expect(result.body).toBe("x [REDACTED]");
  });

  it("returns the value untouched when there is nothing to redact", () => {
    const snapshot = { notes: [{ body: "clean" }] };

    // Identity, not a copy: an inert redactor should cost nothing.
    expect(redactDeep(snapshot, inertSecretRedactor)).toBe(snapshot);
  });
});

describe("pattern fallback", () => {
  const JWT = `eyJhbGciOiJIUzI1NiJ9.${"a".repeat(30)}.${"b".repeat(30)}`;
  const ANTHROPIC = `sk-ant-api03-${"A".repeat(40)}`;
  const OPENAI = `sk-proj-${"B".repeat(40)}`;
  const GITHUB_USER = `ghu_${"c".repeat(36)}`;
  const GITHUB_OAUTH = `gho_${"d".repeat(36)}`;

  it.each([
    ["JWT", JWT],
    ["Anthropic key", ANTHROPIC],
    ["OpenAI-shaped key", OPENAI],
    ["GitHub user-to-server token", GITHUB_USER],
    ["GitHub OAuth token", GITHUB_OAUTH],
  ])("redacts a %s nobody registered as a value", (_label, secret) => {
    expect(createPatternRedactor().redact(`before ${secret} after`)).toBe("before [REDACTED] after");
  });

  /**
   * The generic `sk-` rule must not win the race against `sk-ant-`: matching
   * only the three-character prefix would consume `sk-` and leave a perfectly
   * readable `ant-api03-…` in the output.
   */
  it("leaves no readable tail behind on an Anthropic key", () => {
    const out = createPatternRedactor().redact(ANTHROPIC);
    expect(out).toBe("[REDACTED]");
    expect(out).not.toContain("ant-");
  });

  /**
   * The cost of a false positive is an operator who cannot tell redaction from
   * data. These are the shapes that actually occur in the text this runs over,
   * so each gets a case of its own. The `task-`/`risk-`/`disk-` group is the
   * one that bites hardest: this repo writes `task-<uuid>` into workspace
   * leases, container pid paths and branch names, and every one of them ends in
   * the two characters `sk` followed by a hyphen.
   */
  it.each([
    ["a 40-character commit SHA", "fix landed in 9f2c1ab34de5678901234567890abcdef1234567"],
    ["an npm integrity hash", `sha512-${"A".repeat(60)}+/ab==`],
    ["a base64 diff payload", `+${"QUJDRA".repeat(20)}=`],
    ["an ordinary word starting with sk", "skills and skeletons in the repo"],
    ["a bare eyJ with no JWT structure", "eyJ is just a prefix here"],
    ["a short sk- string", "sk-abc123"],
    ["a task id", "Workspace lease acquired for task-550e8400-e29b-41d4-a716-446655440000"],
    ["a container pid path", "/tmp/ci-agent-task-550e8400-e29b-41d4-a716-446655440000.pid"],
    ["a branch name carrying a task id", "feat/task-redaction-improvements-for-operators"],
    ["a risk- prefixed identifier", "see risk-assessment-matrix-for-credential-scope"],
    ["a disk- prefixed flag", "--disk-usage-threshold-for-workspace-retention=80"],
  ])("leaves %s untouched", (_label, text) => {
    expect(createPatternRedactor().redact(text)).toBe(text);
  });

  /**
   * Structural, not timing-based: a pattern with a quantified group inside
   * another quantifier is the shape that backtracks catastrophically, and that
   * is checkable without running anything.
   */
  it("has no nested quantifier in any pattern", () => {
    for (const pattern of SECRET_PATTERNS) {
      expect(pattern.source).not.toMatch(/\)[+*{]/);
    }
  });

  it("does not blow up on adversarial input relative to benign input", () => {
    const redactor = createPatternRedactor();
    const benign = "a".repeat(5_000);
    const adversarial = `sk-${"a".repeat(4_997)}`;
    // Best-of-N so a GC pause or a busy shared CI runner cannot inflate one
    // sample; the first pass also warms the JIT for both inputs.
    const time = (text: string) => {
      let best = Number.POSITIVE_INFINITY;
      for (let round = 0; round < 5; round += 1) {
        const started = performance.now();
        for (let index = 0; index < 200; index += 1) redactor.redact(text);
        best = Math.min(best, performance.now() - started);
      }
      return best;
    };
    // A ratio, not a millisecond budget: absolute timings on CI are noise, but
    // exponential backtracking shows up as orders of magnitude (thousands×),
    // so 100× leaves room for scheduler jitter without hiding a real blow-up.
    expect(time(adversarial) / Math.max(time(benign), 0.001)).toBeLessThan(100);
  });

  it("is reusable across calls despite the /g flag", () => {
    const redactor = createPatternRedactor();
    expect(redactor.redact(JWT)).toBe("[REDACTED]");
    expect(redactor.redact(JWT)).toBe("[REDACTED]");
  });
});

describe("redactor composition and signals", () => {
  const JWT = `eyJhbGciOiJIUzI1NiJ9.${"a".repeat(30)}.${"b".repeat(30)}`;

  it("reports the three signals distinctly", () => {
    const values = createSecretRedactor([TOKEN]);
    expect([values.active, values.hasPatterns ?? false, values.rewrites]).toEqual([true, false, true]);

    const patterns = createPatternRedactor();
    // active stays "holds a value" — a pattern redactor holds none, yet rewrites.
    expect([patterns.active, patterns.hasPatterns, patterns.rewrites]).toEqual([false, true, true]);

    expect([inertSecretRedactor.active, inertSecretRedactor.hasPatterns ?? false, inertSecretRedactor.rewrites])
      .toEqual([false, false, false]);
  });

  it("runs value redaction before the pattern fallback", () => {
    const redactor = createTaskRedactor({ secrets: [JWT] });
    // One placeholder, not a pattern match that ate part of a known value.
    expect(redactor.redact(`token ${JWT} done`)).toBe("token [REDACTED] done");
  });

  it("degrades to pure value redaction when patterns are off", () => {
    const redactor = createTaskRedactor({ secrets: [TOKEN], patterns: false });
    expect(redactor.hasPatterns ?? false).toBe(false);
    expect(redactor.redact(`${TOKEN} and ${JWT}`)).toBe(`[REDACTED] and ${JWT}`);
  });

  it("collapses a chain that rewrites nothing to the inert redactor", () => {
    expect(composeRedactors(inertSecretRedactor, createSecretRedactor([]))).toBe(inertSecretRedactor);
    expect(createTaskRedactor({ secrets: [], patterns: false }).rewrites).toBe(false);
  });

  /**
   * The pattern fallback must not cost the zero-traversal fast path for
   * callers that genuinely have nothing to redact — `redactDeep` walks whole
   * context snapshots.
   */
  it("keeps redactDeep's identity fast path for a redactor that rewrites nothing", () => {
    const snapshot = { notes: [{ body: "clean" }] };
    expect(redactDeep(snapshot, createTaskRedactor({ secrets: [], patterns: false }))).toBe(snapshot);
    expect(redactDeep(snapshot, createTaskRedactor({ secrets: [] }))).not.toBe(snapshot);
  });
});
