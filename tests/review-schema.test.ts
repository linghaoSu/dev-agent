import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { parseAgentTranscript } from "../packages/shared/src/index.ts";
import {
  extractReviewCommentsFromMessageWithDiagnostics,
  reviewFollowupDecision,
  structuredFollowupResult,
  structuredResultSource,
} from "../apps/server/src/reporter.ts";
import { validateReviewPayload } from "../apps/server/src/review-schema.ts";

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "review-baseline");

function fixture(name: string): string {
  return readFileSync(join(fixturesDir, `${name}.message.txt`), "utf8");
}

describe("review payload schema", () => {
  it("accepts the canonical payload from the prompt contract", () => {
    expect(validateReviewPayload({
      changeSummary: "MR 变更涉及范围摘要",
      comments: [{
        category: "issue",
        severity: "high",
        title: "short title",
        body: "comment text",
        path: "relative/file.ts",
        line: 123,
      }],
    })).toEqual({ ok: true });
  });

  // The schema states the prompt contract, so it must not require anything the
  // contract itself leaves optional (severity, path, line). `category` is the
  // one deliberate exception -- see the "requires category" case below.
  it("does not newly require severity, path or line", () => {
    expect(validateReviewPayload({ comments: [{ category: "issue", body: "只有 body" }] })).toEqual({ ok: true });
    expect(validateReviewPayload({ comments: [{ category: "issue", title: "只有 title" }] })).toEqual({ ok: true });
    expect(validateReviewPayload({ changeSummary: "只有摘要" })).toEqual({ ok: true });
    expect(validateReviewPayload({})).toEqual({ ok: true });
  });

  // Acceptance for #58: `category` is mandated by the prompt contract, so its
  // absence is recorded as a drift -- purely diagnostically. The extractor
  // still publishes the comment (see "still extracts it" below).
  it("requires category, recording its absence as a contract drift", () => {
    const result = validateReviewPayload({ comments: [{ body: "没有 category" }] });
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.issues.map((issue) => issue.path)).toContain("comments.0.category");
  });

  // a previous review review: the extractor's stringValue() trims, so a blank category is
  // published exactly like a missing one (default taxonomy, no 分类 label).
  // The schema must record it as the same contract drift, not accept it.
  it("records a blank or whitespace-only category as the same drift as absence", () => {
    for (const category of ["", "   ", "\t"]) {
      const result = validateReviewPayload({ comments: [{ category, body: "权限检查会失效" }] });
      expect(result.ok).toBe(false);
      expect(result.ok === false && result.issues.map((issue) => issue.path)).toContain("comments.0.category");
    }
  });

  // reporter.ts's `numberValue()` accepts an integer OR an all-digit string,
  // so `{"line":"640"}` is extracted today exactly like `{"line":640}`.
  // An earlier revision used a bare z.number() here and recorded a
  // false-positive schema failure for the string form.
  it("accepts an all-digit string for line, mirroring numberValue()", () => {
    expect(validateReviewPayload({ comments: [{ category: "issue", body: "x", line: "640" }] })).toEqual({ ok: true });
    expect(validateReviewPayload({ comments: [{ category: "issue", body: "x", newLine: "640" }] })).toEqual({ ok: true });
    expect(validateReviewPayload({ comments: [{ category: "issue", body: "x", new_line: "640" }] })).toEqual({
      ok: true,
    });
    expect(validateReviewPayload({
      comments: [{ category: "issue", body: "x", location: { path: "a.ts", line: "640" } }],
    })).toEqual({ ok: true });
    // The integer form obviously still validates.
    expect(validateReviewPayload({ comments: [{ category: "issue", body: "x", line: 640 }] })).toEqual({ ok: true });
  });

  // `numberValue()` trims before testing /^\d+$/, so `{"line":" 12 "}` is
  // extracted as line 12 today. A bare `.regex(/^\d+$/)` on the untrimmed
  // string recorded that as a false-positive schema failure.
  it("accepts a padded all-digit string for line, mirroring numberValue()'s trim", () => {
    expect(validateReviewPayload({ comments: [{ category: "issue", body: "x", line: " 12 " }] })).toEqual({ ok: true });
    expect(validateReviewPayload({ comments: [{ category: "issue", body: "x", newLine: "\t12\n" }] })).toEqual({
      ok: true,
    });
    expect(validateReviewPayload({
      comments: [{ category: "issue", body: "x", location: { path: "a.ts", line: " 12 " } }],
    })).toEqual({ ok: true });
    // A genuinely non-numeric string is still a drift.
    expect(validateReviewPayload({ comments: [{ category: "issue", body: "x", line: "1 2" }] }).ok).toBe(false);
  });

  /**
   * `reviewCommentLocation` drops the whole location when `line < 1`, so a
   * `0`, a negative line or `"0"` silently demotes what the agent meant as an
   * inline comment into a global one. Both `looseNumber` arms therefore
   * require a positive integer.
   */
  it("reports a non-positive line, which silently demotes an inline comment", () => {
    for (const line of [0, -1, -640, "0", " 0 "]) {
      const result = validateReviewPayload({ comments: [{ category: "issue", body: "x", line }] });
      expect(result.ok, `line=${JSON.stringify(line)} should be reported`).toBe(false);
    }
    // Every alias and the nested location object are covered too.
    expect(validateReviewPayload({ comments: [{ category: "issue", body: "x", newLine: 0 }] }).ok).toBe(false);
    expect(validateReviewPayload({ comments: [{ category: "issue", body: "x", new_line: "0" }] }).ok).toBe(false);
    expect(validateReviewPayload({
      comments: [{ category: "issue", body: "x", location: { path: "a.ts", line: 0 } }],
    }).ok).toBe(false);
    // Line 1 is the first valid line and must stay accepted.
    expect(validateReviewPayload({ comments: [{ category: "issue", body: "x", line: 1 }] })).toEqual({ ok: true });
    expect(validateReviewPayload({ comments: [{ category: "issue", body: "x", line: "1" }] })).toEqual({ ok: true });
  });

  /**
   * Every top-level field being optional plus `.passthrough()` meant a payload
   * whose keys are ALL misspelled validated cleanly while extracting zero
   * comments and recording zero failures -- a whole review evaporating without
   * a trace.
   */
  describe("top-level keys the extractor does not recognize", () => {
    it("reports an object whose summary and comments keys are misspelled", () => {
      const result = validateReviewPayload({
        changeSummry: "拼错的摘要",
        commentz: [{ category: "issue", body: "拼错的列表" }],
      });

      expect(result.ok).toBe(false);
      expect(result.ok === false && result.issues.some((issue) => /extractor reads/.test(issue.message))).toBe(true);
    });

    it("records the drift end-to-end instead of silently extracting nothing", () => {
      const message = [
        "```json",
        JSON.stringify({ changeSummry: "摘要", commentz: [{ category: "issue", body: "正文" }] }),
        "```",
      ].join("\n");

      const { comments, parseFailure } = extractReviewCommentsFromMessageWithDiagnostics(message);

      // The extractor genuinely finds nothing -- which is precisely why it has
      // to leave a record.
      expect(comments).toHaveLength(0);
      expect(parseFailure?.kind).toBe("schema");
      expect(parseFailure?.schemaErrors).toBe(1);
    });

    // Existing semantics that must NOT regress.
    it("keeps accepting an empty object and summary-only payloads", () => {
      // Nothing to misspell.
      expect(validateReviewPayload({})).toEqual({ ok: true });
      // A review with no findings is legitimate; `changeSummary` IS recognized.
      expect(validateReviewPayload({ changeSummary: "无问题" })).toEqual({ ok: true });
      expect(validateReviewPayload({ change_summary: "无问题" })).toEqual({ ok: true });
      expect(validateReviewPayload({ comments: [] })).toEqual({ ok: true });
      // One recognized key is enough, even alongside unknown ones.
      expect(validateReviewPayload({ changeSummary: "摘要", schemaVersion: 3, commentz: [] })).toEqual({ ok: true });
    });

    it("leaves the clean fixtures untouched", () => {
      for (const name of ["01-pure-json", "14-prose-then-fenced-json", "17-extra-unknown-fields", "23-empty-comments"]) {
        expect(extractReviewCommentsFromMessageWithDiagnostics(fixture(name)).parseFailure).toBeUndefined();
      }
    });
  });

  /**
   * `reviewResultFromJsonValue` resolves the comment-list aliases with
   *
   *   value["comments"] ?? value["findings"] ?? value["reviewComments"] ?? value["review_comments"]
   *
   * `??` takes the first NON-NULLISH entry, so an empty `comments: []` shadows
   * every later alias: `{"comments": [], "findings": [<real problems>]}`
   * publishes nothing and the findings vanish. Per this file's standing rule
   * the extractor is left untouched and the drift is recorded instead.
   */
  describe("several comment list aliases at once", () => {
    it("reports the exact payload from the review, naming the ignored alias", () => {
      const result = validateReviewPayload({
        comments: [],
        findings: [{ category: "issue", body: "真实问题" }],
      });

      expect(result.ok).toBe(false);
      const issue = result.ok === false
        ? result.issues.find((candidate) => /multiple comment list aliases/.test(candidate.message))
        : undefined;
      expect(issue).toBeDefined();
      // The losing alias is what a human needs to look at.
      expect(issue?.path).toBe("findings");
      expect(issue?.message).toContain("`comments`");
      expect(issue?.message).toContain("`findings`");
    });

    it("reports every combination of two or more aliases", () => {
      const comment = { category: "issue", body: "x" };
      for (const payload of [
        { comments: [comment], findings: [comment] },
        { comments: [comment], reviewComments: [comment] },
        { findings: [comment], review_comments: [comment] },
        { comments: [], findings: [], reviewComments: [], review_comments: [] },
      ]) {
        expect(validateReviewPayload(payload).ok, JSON.stringify(payload)).toBe(false);
      }
    });

    // Mirrors `??`, not truthiness: an explicit null/undefined is skipped by
    // the extractor, so it must not count as a competing alias either.
    // (A literal `null` is still reported separately as a wrong-typed
    // `comments` field -- pre-existing behaviour, unrelated to this rule.)
    it("does not count an explicitly null or undefined alias", () => {
      const aliasIssues = (payload: unknown) => {
        const result = validateReviewPayload(payload);
        return result.ok === false
          ? result.issues.filter((issue) => /multiple comment list aliases/.test(issue.message))
          : [];
      };

      expect(aliasIssues({ comments: null, findings: [{ category: "issue", body: "x" }] })).toEqual([]);
      expect(aliasIssues({ comments: undefined, findings: [{ category: "issue", body: "x" }] })).toEqual([]);
      // `undefined` is what `??` actually skips, and JSON never produces it, so
      // that payload is fully clean.
      expect(validateReviewPayload({ comments: undefined, findings: [{ category: "issue", body: "x" }] }))
        .toEqual({ ok: true });
    });

    // The passthrough semantics must not be collateral damage.
    it("keeps accepting a single alias alongside unknown keys", () => {
      expect(validateReviewPayload({
        changeSummary: "摘要",
        findings: [{ category: "issue", body: "正文" }],
        schemaVersion: 3,
        commentz: [],
        metrics: { durationMs: 1 },
      })).toEqual({ ok: true });
      for (const alias of ["comments", "findings", "reviewComments", "review_comments"]) {
        expect(validateReviewPayload({ [alias]: [{ category: "issue", body: "x" }] }), alias)
          .toEqual({ ok: true });
      }
    });

    // End-to-end: extraction behaviour is unchanged, only the record is new.
    it("records the drift while extraction stays byte-identical", () => {
      const message = [
        "```json",
        JSON.stringify({
          changeSummary: "摘要",
          comments: [],
          findings: [{ category: "issue", body: "被忽略的真实问题", path: "a.ts", line: 12 }],
        }),
        "```",
      ].join("\n");

      const { comments, funnel, parseFailure } = extractReviewCommentsFromMessageWithDiagnostics(message);

      // Unchanged: the extractor still reads only `comments`, so nothing is
      // published. Fixing that is an extractor change, deliberately not made here.
      expect(comments).toHaveLength(0);
      expect(funnel.extractedComments).toBe(0);
      // New: the silent loss now leaves a trace.
      expect(parseFailure?.kind).toBe("schema");
      expect(parseFailure?.schemaErrors).toBe(1);
      expect(parseFailure?.details.some((detail) => /multiple comment list aliases/.test(detail.message))).toBe(true);
    });

    it("still publishes the winning alias when it is non-empty", () => {
      const message = [
        "```json",
        JSON.stringify({
          comments: [{ category: "issue", body: "会发布的评论" }],
          findings: [{ category: "issue", body: "被忽略的评论" }],
        }),
        "```",
      ].join("\n");

      const { comments, parseFailure } = extractReviewCommentsFromMessageWithDiagnostics(message);

      // Extraction unchanged: `comments` wins, `findings` is dropped.
      expect(comments).toHaveLength(1);
      expect(comments[0]?.body).toBe("会发布的评论");
      // ...and the drop is recorded.
      expect(parseFailure?.kind).toBe("schema");
    });
  });

  // The one real precondition in reviewCommentFromCandidate: a candidate with
  // neither body (nor its aliases) nor title is dropped entirely, so an empty
  // comment object must be reported. (Zod short-circuits `.refine()` when the
  // object shape itself fails, so an empty object surfaces as the missing
  // `category` -- either way it is recorded, which is what matters.)
  it("reports an empty comment object, matching reporter dropping it", () => {
    const result = validateReviewPayload({ comments: [{}] });
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.issues.length).toBeGreaterThan(0);
    expect(result.ok === false && result.issues.every((issue) => issue.path.startsWith("comments.0"))).toBe(true);
  });

  // `stringValue()` trims and treats whitespace-only text as absent, so these
  // candidates are silently dropped by the extractor. Checking only for
  // `undefined` under-reported them.
  it("reports an empty or whitespace-only body, mirroring stringValue()", () => {
    for (const body of ["", "   ", "\n\t "]) {
      const result = validateReviewPayload({ comments: [{ category: "issue", body }] });
      expect(result.ok).toBe(false);
      expect(result.ok === false && result.issues.map((issue) => issue.path)).toContain("comments.0");
    }
    // Blank in every alias and in the title too: still nothing extractable.
    expect(validateReviewPayload({
      comments: [{ category: "issue", body: " ", comment: "", message: "\t", description: "  ", title: "   " }],
    }).ok).toBe(false);
    // A blank body rescued by a non-blank alias is fine, exactly as extracted.
    expect(validateReviewPayload({ comments: [{ category: "issue", body: "  ", message: "真正的正文" }] })).toEqual({
      ok: true,
    });
    expect(validateReviewPayload({ comments: [{ category: "issue", body: "  ", title: "真正的标题" }] })).toEqual({
      ok: true,
    });
  });

  it("accepts every alias the extractor reads", () => {
    expect(validateReviewPayload({
      change_summary: "别名摘要",
      findings: [{ category: "issue", message: "别名正文", file: "a.ts", new_line: 3 }],
    })).toEqual({ ok: true });
    expect(validateReviewPayload({
      reviewComments: [{ category: "issue", comment: "别名正文", location: { path: "a.ts", line: 3 } }],
    })).toEqual({ ok: true });
    expect(validateReviewPayload({ review_comments: [{ category: "issue", description: "别名正文" }] })).toEqual({
      ok: true,
    });
  });

  it("accepts a bare top-level array of comments", () => {
    expect(validateReviewPayload([{ category: "issue", body: "数组载荷" }])).toEqual({ ok: true });
    expect(validateReviewPayload([])).toEqual({ ok: true });
  });

  it("accepts unknown extra fields rather than rejecting them", () => {
    expect(validateReviewPayload({
      changeSummary: "摘要",
      schemaVersion: 3,
      comments: [{ category: "issue", body: "正文", confidence: 0.9, tags: ["x"] }],
    })).toEqual({ ok: true });
  });

  // normalizeReviewTaxonomy accepts any string and falls back to a default, so
  // enumerating the taxonomy here would newly reject accepted payloads.
  it("does not constrain category/severity to an enum", () => {
    expect(validateReviewPayload({
      comments: [{ category: "完全未知的分类", severity: "catastrophic", body: "正文" }],
    })).toEqual({ ok: true });
  });

  it("reports a comment that carries neither body nor title", () => {
    const result = validateReviewPayload({ comments: [{ category: "nitpick", path: "a.ts", line: 1 }] });
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.issues.map((issue) => issue.path)).toContain("comments.0");
  });

  it("reports wrong field types with their dotted path", () => {
    const result = validateReviewPayload({
      changeSummary: 42,
      comments: [{ category: ["issue"], body: "正文", line: "853" }],
    });
    expect(result.ok).toBe(false);
    const paths = result.ok === false ? result.issues.map((issue) => issue.path) : [];
    expect(paths).toContain("changeSummary");
  });
});

describe("review parse failure recording", () => {
  it("records malformed JSON instead of dropping it silently", () => {
    const { parseFailure } = extractReviewCommentsFromMessageWithDiagnostics(fixture("04-bad-json"));

    expect(parseFailure).toBeDefined();
    expect(parseFailure?.kind).toBe("parse");
    expect(parseFailure?.parseErrors).toBeGreaterThan(0);
    expect(parseFailure?.details[0]?.kind).toBe("parse");
    expect(parseFailure?.details[0]?.message).toBeTruthy();
    expect(parseFailure?.details[0]?.rawPreview).toBeTruthy();
    expect(parseFailure?.detectedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("records a truncated fenced block", () => {
    const { parseFailure } = extractReviewCommentsFromMessageWithDiagnostics(
      fixture("26-fenced-truncated-mid-array"),
    );

    expect(parseFailure?.kind).toBe("parse");
    expect(parseFailure?.parseErrors).toBe(1);
  });

  // Acceptance: shape mismatch is recorded AND the valid fields still extracted.
  it("records a shape mismatch while still extracting the valid fields", () => {
    const { comments, parseFailure } = extractReviewCommentsFromMessageWithDiagnostics(
      fixture("08-comment-missing-body"),
    );

    expect(parseFailure?.kind).toBe("schema");
    expect(parseFailure?.schemaErrors).toBeGreaterThan(0);
    expect(parseFailure?.details.every((detail) => detail.kind === "schema")).toBe(true);
    // The sibling comment that *did* have a body is untouched.
    expect(comments).toHaveLength(1);
    expect(comments[0]?.body).toContain("缓存未设置过期时间");
  });

  // Acceptance for #58: the prompt contract mandates `category`, so its
  // absence is recorded as a drift -- while the comment is still extracted and
  // published, because validation never gates extraction.
  it("records a mismatch for a comment missing category but still extracts it", () => {
    const { comments, parseFailure } = extractReviewCommentsFromMessageWithDiagnostics(
      fixture("18-missing-category"),
    );

    expect(parseFailure?.kind).toBe("schema");
    expect(parseFailure?.schemaErrors).toBeGreaterThan(0);
    expect(parseFailure?.details.some((detail) => detail.path === "comments.0.category")).toBe(true);
    expect(comments).toHaveLength(1);
    expect(comments[0]?.title).toBe("潜在空指针");
    expect(comments[0]?.body).toContain("refs");
  });

  // The exact acceptance payload from the issue: minimal comment, no category.
  it("publishes a category-less comment while recording the validation failure", () => {
    const message = ["```json", "{\"comments\":[{\"title\":\"x\",\"body\":\"y\"}]}", "```"].join("\n");

    const { comments, parseFailure } = extractReviewCommentsFromMessageWithDiagnostics(message);

    // Comment still published, untouched.
    expect(comments).toHaveLength(1);
    expect(comments[0]?.title).toBe("x");
    expect(comments[0]?.body).toBe("y");
    // ...and the missing category is recorded.
    expect(parseFailure?.kind).toBe("schema");
    expect(parseFailure?.details.map((detail) => detail.path)).toContain("comments.0.category");
  });

  // The whitespace-body counterpart: dropped by the extractor today, so it must
  // leave a record rather than vanishing silently.
  it("records a blank body instead of dropping it silently", () => {
    for (const body of ["", "   "]) {
      const message = [
        "```json",
        JSON.stringify({ comments: [{ category: "issue", body }] }),
        "```",
      ].join("\n");

      const { comments, parseFailure } = extractReviewCommentsFromMessageWithDiagnostics(message);

      expect(comments).toHaveLength(0);
      expect(parseFailure?.kind).toBe("schema");
      expect(parseFailure?.schemaErrors).toBeGreaterThan(0);
    }
  });

  it("records wrong field types while extraction proceeds unchanged", () => {
    const { comments, parseFailure } = extractReviewCommentsFromMessageWithDiagnostics(fixture("19-wrong-types"));

    expect(parseFailure?.kind).toBe("schema");
    expect(comments).toHaveLength(1);
    expect(comments[0]?.body).toContain("这条评论的 category 是数组");
  });

  it("marks a message carrying both a parse error and a schema error as `both`", () => {
    const message = [
      "```json",
      "{ \"comments\": [ { \"category\": \"issue\" } ] }",
      "```",
      "",
      "```json",
      "{ \"comments\": [ { \"body\": \"坏块\" }, ] }",
      "```",
    ].join("\n");

    const { parseFailure } = extractReviewCommentsFromMessageWithDiagnostics(message);

    expect(parseFailure?.kind).toBe("both");
    expect(parseFailure?.parseErrors).toBe(1);
    expect(parseFailure?.schemaErrors).toBeGreaterThan(0);
  });

  it("records nothing for clean payloads", () => {
    for (const name of ["01-pure-json", "14-prose-then-fenced-json", "17-extra-unknown-fields", "23-empty-comments"]) {
      expect(extractReviewCommentsFromMessageWithDiagnostics(fixture(name)).parseFailure).toBeUndefined();
    }
  });

  it("records nothing for plain-text messages that never attempted JSON", () => {
    for (const name of ["05-no-json-plain-text", "06-chinese-refusal", "10-markdown-link-plain-text"]) {
      expect(extractReviewCommentsFromMessageWithDiagnostics(fixture(name)).parseFailure).toBeUndefined();
    }
  });

  it("bounds the number of recorded details", () => {
    const comments = Array.from({ length: 50 }, () => ({ category: "issue" }));
    const message = ["```json", JSON.stringify({ comments }), "```"].join("\n");

    const { parseFailure } = extractReviewCommentsFromMessageWithDiagnostics(message);

    // One candidate failed, however many fields were wrong inside it.
    expect(parseFailure?.schemaErrors).toBe(1);
    expect(parseFailure?.details.length).toBeLessThanOrEqual(10);
  });

  /**
   * `schemaErrors` counts CANDIDATES that failed validation, mirroring
   * `parseErrors` (candidate blocks that failed `JSON.parse`) and the
   * documented contract on `ReviewParseFailure`. It previously counted
   * field-level issues, so a single candidate with several bad fields read as
   * several "errors" against a `parsedBlocks` denominator that only ever
   * counts candidates -- making any ratio derived from the two meaningless.
   */
  describe("schemaErrors counts candidates, not field issues", () => {
    it("counts one for a single candidate carrying many field issues", () => {
      const message = [
        "```json",
        JSON.stringify({
          changeSummary: 42,
          comments: [
            { body: "缺少 category" },
            { category: "issue", body: "行号非法", line: 0 },
            { category: "issue", body: "   " },
          ],
        }),
        "```",
      ].join("\n");

      const { parseFailure } = extractReviewCommentsFromMessageWithDiagnostics(message);

      expect(parseFailure?.kind).toBe("schema");
      // One fenced block => one candidate => exactly one schema error...
      expect(parseFailure?.schemaErrors).toBe(1);
      // ...while the individual field issues remain in `details`.
      expect(parseFailure?.details.length).toBeGreaterThan(1);
      expect(parseFailure?.details.every((detail) => detail.kind === "schema")).toBe(true);
    });

    it("counts one per failing candidate across several blocks", () => {
      const block = (payload: unknown) => ["```json", JSON.stringify(payload), "```"].join("\n");
      const message = [
        // Fails: missing category.
        block({ comments: [{ body: "第一块" }] }),
        // Passes cleanly.
        block({ comments: [{ category: "issue", body: "第二块" }] }),
        // Fails: two bad fields, still one candidate.
        block({ comments: [{ body: "第三块", line: -1 }] }),
      ].join("\n\n");

      const { parseFailure } = extractReviewCommentsFromMessageWithDiagnostics(message);

      expect(parseFailure?.schemaErrors).toBe(2);
      expect(parseFailure?.parseErrors).toBe(0);
    });

    it("never exceeds the number of parsed candidates", () => {
      const message = [
        "```json",
        JSON.stringify({ comments: Array.from({ length: 12 }, () => ({ body: "无 category" })) }),
        "```",
      ].join("\n");

      const { funnel, parseFailure } = extractReviewCommentsFromMessageWithDiagnostics(message);

      expect(parseFailure?.schemaErrors).toBeLessThanOrEqual(funnel.parsedBlocks);
      expect(parseFailure?.schemaErrors).toBe(1);
    });
  });

  it("never lets a failure record reduce the extracted comments for any fixture", () => {
    const names = readdirSync(fixturesDir)
      .filter((file) => file.endsWith(".message.txt"))
      .map((file) => file.replace(/\.message\.txt$/, ""));

    for (const name of names) {
      const message = fixture(name);
      const { comments, funnel } = extractReviewCommentsFromMessageWithDiagnostics(message);
      expect(funnel.extractedComments).toBe(comments.length);
    }
  });
});

describe("structured refused/fixed result", () => {
  it("reads a fenced structured declaration", () => {
    expect(structuredFollowupResult("已处理。\n\n```json\n{\"result\":\"fixed\"}\n```")).toBe("fixed");
    expect(structuredFollowupResult("```json\n{\"result\":\"refused\"}\n```")).toBe("refused");
  });

  it("reads an unfenced/inline structured declaration", () => {
    expect(structuredFollowupResult("{\"result\":\"refused\",\"reason\":\"会破坏兼容性\"}")).toBe("refused");
    expect(structuredFollowupResult("结论如下 {\"result\": \"FIXED\"} 以上。")).toBe("fixed");
  });

  it("ignores unrelated JSON and unknown result values", () => {
    expect(structuredFollowupResult("{\"status\":\"done\"}")).toBeUndefined();
    expect(structuredFollowupResult("{\"result\":\"partially\"}")).toBeUndefined();
    expect(structuredFollowupResult("纯文本，无 JSON。")).toBeUndefined();
  });

  it("prefers the structured channel over the regex", () => {
    // Wording that the legacy regex would classify as "refused", overridden by
    // an explicit structured "fixed" -- and vice versa.
    expect(reviewFollowupDecision("success", "拒绝修复: ...", "{\"result\":\"fixed\"}")).toEqual({
      result: "fixed",
      detection: "structured",
    });
    expect(reviewFollowupDecision("success", "已修复: 完成。", "{\"result\":\"refused\"}")).toEqual({
      result: "refused",
      detection: "structured",
    });
  });

  // Additive-only: output from an agent that never learned the structured
  // contract must still classify exactly as before.
  it("falls back to the regex and leaves a detection trace", () => {
    expect(reviewFollowupDecision("success", "拒绝修复: 该建议会破坏兼容性。")).toEqual({
      result: "refused",
      detection: "regex-fallback",
    });
    expect(reviewFollowupDecision("success", "无法安全修复: 缺少上下文。")).toEqual({
      result: "refused",
      detection: "regex-fallback",
    });
    expect(reviewFollowupDecision("success", "已修复: 已提交并推送。")).toEqual({
      result: "fixed",
      detection: "regex-fallback",
    });
  });

  it("keeps failure classification independent of both channels", () => {
    expect(reviewFollowupDecision("failure", "任务失败", "{\"result\":\"fixed\"}")).toEqual({
      result: "failed",
      detection: "failure",
    });
  });

  it("falls back to the summary when no raw output is available", () => {
    expect(reviewFollowupDecision("success", "结论: {\"result\":\"refused\"}")).toEqual({
      result: "refused",
      detection: "structured",
    });
  });
});

/**
 * Regression for the raw-log marker channel.
 *
 * `parseAgentTranscript` routes any stdout line that parses as JSON through
 * `parseStdoutFrame`; a bare `{"result":"refused"}` on its own line matches no
 * known event shape and becomes a `raw` transcript item, NOT assistant text.
 * Reading only the final assistant message therefore misses the very marker
 * the agent was asked to emit -- and when the refusal prose has drifted away
 * from `拒绝修复|无法安全修复`, the regex fallback silently reports `fixed`.
 */
describe("structured marker emitted on its own log line", () => {
  const driftedRefusal = "经评估，本次建议涉及的改动会破坏对外接口的兼容性，本次不做处理。";

  function logs(lines: string[]) {
    return lines.map((message, index) => ({
      message,
      stream: "stdout" as const,
      timestamp: new Date(index * 1000).toISOString(),
    }));
  }

  it("the marker really does not survive as assistant text", () => {
    const transcript = parseAgentTranscript(logs([
      JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: driftedRefusal } }),
      "{\"result\":\"refused\"}",
    ]));
    const assistant = [...transcript].reverse().find((item) => item.kind === "assistant");

    expect(assistant?.kind).toBe("assistant");
    // The premise of the bug: the marker is nowhere in the assistant message.
    expect((assistant as { message: string }).message).not.toContain("result");
  });

  it("classifies a drifted refusal as refused via the own-line marker", () => {
    const source = structuredResultSource(logs([
      JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: driftedRefusal } }),
      "{\"result\":\"refused\"}",
    ]));

    expect(structuredFollowupResult(source)).toBe("refused");
    expect(reviewFollowupDecision("success", driftedRefusal, source)).toEqual({
      result: "refused",
      detection: "structured",
    });
  });

  it("still falls back to the regex when no marker is present anywhere", () => {
    const source = structuredResultSource(logs([
      JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: driftedRefusal } }),
    ]));

    // No marker and drifted wording: the legacy regex cannot save this, and
    // that is exactly why the marker channel exists. The `regex-fallback`
    // trace is what makes the misclassification measurable.
    expect(reviewFollowupDecision("success", driftedRefusal, source)).toEqual({
      result: "fixed",
      detection: "regex-fallback",
    });
  });

  it("keeps classifying legacy output with no marker exactly as before", () => {
    const source = structuredResultSource(logs([
      JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "拒绝修复: 会破坏兼容性。" } }),
    ]));

    expect(reviewFollowupDecision("success", "拒绝修复: 会破坏兼容性。", source)).toEqual({
      result: "refused",
      detection: "regex-fallback",
    });
  });

  /**
   * Regression: an early exploratory marker must not outrank the conclusion.
   *
   * `structuredFollowupResult` takes the FIRST matching candidate, so when the
   * assistant message carries no marker at all, the log-line fallback decides.
   * Concatenating the logs in chronological order made an agent that mused
   * `{"result":"fixed"}` mid-run and then concluded `{"result":"refused"}`
   * report `fixed` -- the exact misclassification #58 targets. The logs are
   * therefore scanned newest-first.
   */
  describe("multiple structured markers in the log stream", () => {
    const neutralMessage = "已完成本轮处理，详见上文。";

    function sourceFor(markers: string[]): string {
      return structuredResultSource(logs([
        ...markers.map((marker) => JSON.stringify({ result: marker })),
        JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: neutralMessage } }),
      ]));
    }

    it("takes the last marker when an early `fixed` precedes a final `refused`", () => {
      const source = sourceFor(["fixed", "refused"]);

      expect(structuredFollowupResult(source)).toBe("refused");
      expect(reviewFollowupDecision("success", neutralMessage, source)).toEqual({
        result: "refused",
        detection: "structured",
      });
    });

    it("takes the last marker when an early `refused` precedes a final `fixed`", () => {
      const source = sourceFor(["refused", "fixed"]);

      expect(structuredFollowupResult(source)).toBe("fixed");
      expect(reviewFollowupDecision("success", neutralMessage, source)).toEqual({
        result: "fixed",
        detection: "structured",
      });
    });

    it("lets a standalone marker logged after the assistant frame decide", () => {
      // a previous review review (round 6): the runtime may log the assistant text first
      // and the agent then emits the contract-mandated standalone frame after
      // it. The marker is the newer declaration, so it wins — even over a
      // result object inlined in the earlier assistant text.
      const source = structuredResultSource(logs([
        JSON.stringify({
          type: "item.completed",
          item: { type: "agent_message", text: "已修复;拒绝分支示例为 {\"result\":\"refused\"}。" },
        }),
        JSON.stringify({ result: "fixed" }),
      ]));

      expect(structuredFollowupResult(source)).toBe("fixed");
    });

    it("lets the assistant conclusion decide when it is the last frame", () => {
      const source = structuredResultSource(logs([
        JSON.stringify({ result: "fixed" }),
        JSON.stringify({
          type: "item.completed",
          item: { type: "agent_message", text: "结论：{\"result\":\"refused\"}" },
        }),
      ]));

      expect(structuredFollowupResult(source)).toBe("refused");
    });

    /**
     * a previous review review (round 7): AgentLogs are stdout data chunks. A logical
     * assistant frame can be split across two logs, and one log can carry
     * several logical frames. The source must be built from the reassembled
     * transcript, not from log indices, or both fragmentation shapes misplace
     * the assistant text relative to the standalone marker.
     */
    it("keeps ordering when the assistant frame is split across two stdout chunks", () => {
      const assistantJson = JSON.stringify({
        type: "item.completed",
        item: { type: "agent_message", text: "已修复;拒绝分支示例为 {\"result\":\"refused\"}。" },
      });
      const half = Math.floor(assistantJson.length / 2);
      const source = structuredResultSource(logs([
        assistantJson.slice(0, half),
        assistantJson.slice(half) + "\n",
        "{\"result\":\"fixed\"}",
      ]));

      // The reassembled assistant frame sits BEFORE the standalone marker.
      expect(structuredFollowupResult(source)).toBe("fixed");
    });

    it("keeps ordering when assistant and trailing marker share one stdout chunk", () => {
      const combined = [
        JSON.stringify({
          type: "item.completed",
          item: { type: "agent_message", text: "已修复;拒绝分支示例为 {\"result\":\"refused\"}。" },
        }),
        "{\"result\":\"fixed\"}",
        "",
      ].join("\n");
      const source = structuredResultSource(logs([combined]));

      // Both logical frames come from the same chunk; the marker is later.
      expect(structuredFollowupResult(source)).toBe("fixed");
    });

    it("still finds a single marker regardless of where it sits in the stream", () => {
      expect(structuredFollowupResult(sourceFor(["refused"]))).toBe("refused");
      expect(structuredFollowupResult(sourceFor(["fixed"]))).toBe("fixed");
    });

    /**
     * a previous review review (round 14): a nested result object is part of its
     * container's payload, not a newer declaration — the scanner yields the
     * outer object first and the inner one after it, so "last wins" alone
     * flipped a top-level refused into fixed.
     */
    it("does not let a nested result field override the top-level conclusion", () => {
      const source = structuredResultSource(logs([
        JSON.stringify({
          type: "item.completed",
          item: {
            type: "agent_message",
            text: "```json\n{\"result\":\"refused\",\"details\":{\"result\":\"fixed\"}}\n```",
          },
        }),
      ]));

      expect(structuredFollowupResult(source)).toBe("refused");
    });

    /**
     * a previous review review (round 15): a later INDEPENDENT declaration must win even
     * when its bytes also appear nested inside an earlier object — containment
     * is positional, not content-based.
     */
    it("lets a later independent declaration win over an earlier nested twin", () => {
      const source = structuredResultSource(logs([
        JSON.stringify({ result: "refused", details: { result: "fixed" } }),
        JSON.stringify({ result: "fixed" }),
        JSON.stringify({
          type: "item.completed",
          item: { type: "agent_message", text: "已修复,详见上文。" },
        }),
      ]));

      expect(structuredFollowupResult(source)).toBe("fixed");
    });

    /**
     * a previous review review (round 16): an unclosed brace earlier in the text (prose
     * like "对象从 { 开始", truncated snippets) must not swallow a later,
     * complete declaration — the scan skips the dead opening brace and
     * continues.
     */
    it("finds a declaration after an unclosed opening brace", () => {
      expect(structuredFollowupResult("对象从 { 开始,示例见下。\n{\"result\":\"refused\"}"))
        .toBe("refused");
      expect(structuredFollowupResult("模板: `{` 然后是内容\n\n{\"result\":\"fixed\"}"))
        .toBe("fixed");
      // Unclosed at the very end still yields the earlier valid one.
      expect(structuredFollowupResult("{\"result\":\"refused\"}\n后续片段被截断 {"))
        .toBe("refused");
    });

    /**
     * a previous review review (round 17): array elements are example payloads, not
     * declarations — bracket depth is tracked so `[ {"result":"refused"} ]`
     * cannot flip a real conclusion.
     */
    it("does not let an array example override the real conclusion", () => {
      expect(structuredFollowupResult(
        "{\"result\":\"fixed\"}\n\n审查数组格式示例:\n[ {\"result\":\"refused\"} ]",
      )).toBe("fixed");
      // A declaration AFTER the array still wins.
      expect(structuredFollowupResult(
        "[ {\"result\":\"fixed\"} ] 上面是示例。\n{\"result\":\"refused\"}",
      )).toBe("refused");
    });

    /**
     * a previous review review (round 18): an unclosed delimiter invalidates only
     * ITSELF — complete declarations after an unclosed `[`, or between two
     * unclosed `{`, must still be found.
     */
    it("finds declarations hidden behind unclosed delimiters", () => {
      // Unclosed array fragment before the real declaration.
      expect(structuredFollowupResult("数组从 [ 开始,后接元素。\n{\"result\":\"refused\"}"))
        .toBe("refused");
      // Marker BETWEEN two unclosed braces.
      expect(structuredFollowupResult("片段 { 被截断\n{\"result\":\"refused\"}\n又一个片段 {"))
        .toBe("refused");
      // Unclosed bracket between two declarations: the later one still wins.
      expect(structuredFollowupResult("{\"result\":\"refused\"}\n示例 [ 未闭合\n{\"result\":\"fixed\"}"))
        .toBe("fixed");
    });

    /**
     * a previous review review (round 19): a TRUNCATED JSON array (missing `]`) still
     * provides array context — the objects after it are examples, not
     * declarations — while a `[` inside prose is punctuation.
     */
    it("keeps truncated-array examples out of the adjudication", () => {
      // Real conclusion, then an array example missing its closing bracket.
      expect(structuredFollowupResult(
        "{\"result\":\"fixed\"}\n数组示例：[ {\"result\":\"refused\"}",
      )).toBe("fixed");
      // Same array WITH the bracket behaves identically.
      expect(structuredFollowupResult(
        "{\"result\":\"fixed\"}\n数组示例：[ {\"result\":\"refused\"} ]",
      )).toBe("fixed");
      // Truncated array with multiple elements is still example context.
      expect(structuredFollowupResult(
        "{\"result\":\"fixed\"}\n[ {\"result\":\"refused\"}, {\"result\":\"refused\"}",
      )).toBe("fixed");
    });

    /**
     * a previous review review (round 20): a value following a truncated array WITHOUT a
     * comma is not an element of that array — it is an independent frame
     * appended after the truncation, and it must be adjudicated.
     */
    it("adjudicates an independent declaration appended after a truncated array", () => {
      // Truncated scalar array, then a standalone conclusion frame.
      expect(structuredFollowupResult(
        "示例数组: [\"fixed\"\n{\"result\":\"refused\"}",
      )).toBe("refused");
      // Comma-joined continuation is still array context.
      expect(structuredFollowupResult(
        "{\"result\":\"fixed\"}\n[\"a\", {\"result\":\"refused\"}",
      )).toBe("fixed");
    });

    /**
     * a previous review review (round 21): bare scalars (number/boolean/null) end at
     * whitespace — a declaration after `[1`, `[false` or `[null` with no
     * comma is an independent frame, not an array element.
     */
    it("adjudicates declarations after truncated scalar arrays", () => {
      for (const prefix of ["[1", "[false", "[null", "[3.14", "[true"]) {
        expect(structuredFollowupResult(`${prefix}\n{"result":"refused"}`)).toBe("refused");
      }
      // Comma-joined scalars remain array context.
      expect(structuredFollowupResult(
        "{\"result\":\"fixed\"}\n[1, {\"result\":\"refused\"}",
      )).toBe("fixed");
      expect(structuredFollowupResult(
        "{\"result\":\"fixed\"}\n[false, {\"result\":\"refused\"}",
      )).toBe("fixed");
    });

    /**
     * a previous review review (round 22): descendants of an established truncated-array
     * context stay array payload — a doubly-truncated nested example must not
     * escape to top level via the per-opener rescan.
     */
    it("keeps nested examples inside truncated arrays out of the adjudication", () => {
      expect(structuredFollowupResult(
        "{\"result\":\"fixed\"}\n[{\"details\":{\"result\":\"refused\"}",
      )).toBe("fixed");
      expect(structuredFollowupResult(
        "{\"result\":\"fixed\"}\n[ {\"a\":1}, {\"details\":{\"result\":\"refused\"}",
      )).toBe("fixed");
    });

    /**
     * a previous review review: a display-only outer object that fails JSON.parse for a
     * syntax reason (trailing comma, single quotes, comments) is still a
     * CONTAINER — the rescan of its failed span must not promote its nested
     * `details.result` to a top-level declaration and flip the conclusion.
     */
    it("does not promote nested values out of a malformed JSON container", () => {
      // Trailing comma: the outer object fails to parse but is not prose.
      expect(structuredFollowupResult(
        "{\"result\":\"fixed\"}\n展示：{\"details\":{\"result\":\"refused\"},}",
      )).toBe("fixed");
      // Single-quoted / comment-bearing containers behave the same.
      expect(structuredFollowupResult(
        "{\"result\":\"fixed\"}\n{\"details\":{\"result\":\"refused\"} // 示例\n}",
      )).toBe("fixed");
      // Prose braces wrapping a genuine declaration are still rescanned.
      expect(structuredFollowupResult(
        "结论 { 见下 {\"result\":\"refused\"} 以上 }",
      )).toBe("refused");
    });

    /**
     * a previous review review (round 2): a prose shell may OPEN with a quoted phrase.
     * Only JSON member syntax (quoted key followed by `:`) makes the span a
     * container whose interior is skipped.
     */
    it("rescans a prose shell that opens with a quoted phrase", () => {
      expect(structuredFollowupResult(
        "结论 { \"请以下方标记为准\" {\"result\":\"refused\"} }",
      )).toBe("refused");
      // A real container with a quoted key is still skipped.
      expect(structuredFollowupResult(
        "{\"result\":\"fixed\"}\n{\"details\": {\"result\":\"refused\"},}",
      )).toBe("fixed");
    });

    /**
     * a previous review review (round 2): transcript dedup must not reorder the stream.
     * A terminal frame repeating an EARLIER text after an intervening
     * declaration is still the last declaration.
     */
    it("adjudicates the terminal frame as the last declaration despite an earlier identical reply", () => {
      const source = structuredResultSource(logs([
        JSON.stringify({
          type: "assistant",
          message: { role: "assistant", content: [{ type: "text", text: "{\"result\":\"fixed\"}" }] },
        }),
        "{\"result\":\"refused\"}",
        JSON.stringify({ type: "result", result: "{\"result\":\"fixed\"}" }),
      ]));

      expect(structuredFollowupResult(source)).toBe("fixed");
    });

    /**
     * a previous review review (round 23): frame boundaries reset JSON context — a
     * truncated array at the END of one logical frame must not swallow the
     * standalone marker in the NEXT frame.
     */
    it("adjudicates a standalone marker frame after an assistant frame ending in a truncated array", () => {
      const source = structuredResultSource(logs([
        JSON.stringify({
          type: "item.completed",
          item: { type: "agent_message", text: "示例：[{\"details\":{\"result\":\"fixed\"}" },
        }),
        "{\"result\":\"refused\"}",
      ]));

      expect(structuredFollowupResult(source)).toBe("refused");
    });

    /**
     * a previous review review (round 20): stderr is an independent pipe — a warning
     * landing between two halves of a split stdout frame must not flush the
     * pending reassembly buffer.
     */
    it("reassembles a split assistant frame across an interleaved stderr line", () => {
      const assistantJson = JSON.stringify({
        type: "item.completed",
        item: { type: "agent_message", text: "已修复;拒绝分支示例为 {\"result\":\"refused\"}。" },
      });
      const half = Math.floor(assistantJson.length / 2);
      const source = structuredResultSource([
        { message: assistantJson.slice(0, half), stream: "stdout", timestamp: new Date(0).toISOString() },
        { message: "warning: deprecation notice", stream: "stderr", timestamp: new Date(1000).toISOString() },
        { message: assistantJson.slice(half) + "\n", stream: "stdout", timestamp: new Date(2000).toISOString() },
        { message: "{\"result\":\"fixed\"}", stream: "stdout", timestamp: new Date(3000).toISOString() },
      ]);

      expect(structuredFollowupResult(source)).toBe("fixed");
    });

    /**
     * a previous review review (round 17): long unclosed-brace prefixes must not blow up
     * quadratically — the scan is a single linear pass with a bounded tail
     * rescan.
     */
    it("stays fast on long unclosed-brace prefixes", () => {
      const text = "{".repeat(16_000) + "\n{\"result\":\"refused\"}";
      const startedAt = performance.now();
      const result = structuredFollowupResult(text);
      const elapsedMs = performance.now() - startedAt;

      expect(result).toBe("refused");
      expect(elapsedMs).toBeLessThan(200);
    });

    /**
     * a previous review review (round 17): Claude stream-json and opencode JSON frames
     * carry the final text in their own envelopes. The shared transcript
     * parser must surface them as assistant frames so an embedded
     * `{"result":...}` declaration reaches the structured channel.
     */
    it("reads the declaration out of Claude stream-json assistant/result frames", () => {
      const claudeAssistant = structuredResultSource(logs([
        JSON.stringify({
          type: "assistant",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "评估完成,不予修复。\n{\"result\":\"refused\"}" }],
          },
        }),
      ]));
      expect(structuredFollowupResult(claudeAssistant)).toBe("refused");

      const claudeResult = structuredResultSource(logs([
        JSON.stringify({ type: "result", result: "已修复并推送。\n{\"result\":\"fixed\"}" }),
      ]));
      expect(structuredFollowupResult(claudeResult)).toBe("fixed");
    });

    it("reads the declaration out of opencode text frames", () => {
      const source = structuredResultSource(logs([
        JSON.stringify({ type: "text", part: { text: "无法安全处理。\n{\"result\":\"refused\"}" } }),
      ]));
      expect(structuredFollowupResult(source)).toBe("refused");
    });

    it("still lets a genuinely later sibling declaration win over an earlier one", () => {
      const source = structuredResultSource(logs([
        JSON.stringify({ result: "refused", details: { result: "refused" } }),
        JSON.stringify({ result: "fixed" }),
        JSON.stringify({
          type: "item.completed",
          item: { type: "agent_message", text: "处理完毕。" },
        }),
      ]));

      expect(structuredFollowupResult(source)).toBe("fixed");
    });

    /**
     * a previous review review: a final reply that walks through an example first
     * ("拒绝分支输出 {\"result\":\"refused\"}") and then states the real
     * conclusion at the end must resolve to the conclusion — the scanner
     * takes the LAST match, and the assistant message sits last in the source.
     */
    it("takes the trailing real conclusion over an earlier example in the same reply", () => {
      const source = structuredResultSource(logs([
        JSON.stringify({
          type: "item.completed",
          item: {
            type: "agent_message",
            text: [
              "迁移前的拒绝分支会输出 {\"result\":\"refused\"} 这样的对象。",
              "本次全部建议已实施并通过测试。",
              "```json",
              "{\"result\":\"fixed\"}",
              "```",
            ].join("\n"),
          },
        }),
      ]));

      expect(structuredFollowupResult(source)).toBe("fixed");
      expect(reviewFollowupDecision("success", "已修复。", source)).toEqual({
        result: "fixed",
        detection: "structured",
      });
    });
  });

  /**
   * a previous review review: raw logs also carry tool output (test runs, grep hits,
   * source dumps), where `{"result":"refused"}` can appear as an EXAMPLE
   * inside a longer frame. Only frames that consist entirely of a standalone
   * result object may enter the fallback; anything merely containing the
   * marker is quoting it, not declaring it.
   */
  describe("result examples embedded in tool output", () => {
    it("does not let a quoted marker in tool output override the real conclusion", () => {
      const source = structuredResultSource(logs([
        // A grep/test frame that happens to contain the marker as an example.
        "tests/reporter.test.ts:12:      expect(body).toContain('{\"result\":\"refused\"}');",
        JSON.stringify({
          type: "item.completed",
          item: { type: "agent_message", text: "已修复: 已提交并推送。" },
        }),
      ]));

      expect(structuredFollowupResult(source)).toBeUndefined();
      expect(reviewFollowupDecision("success", "已修复: 已提交并推送。", source)).toEqual({
        result: "fixed",
        detection: "regex-fallback",
      });
    });

    it("ignores a marker inside a multi-line tool dump but keeps a standalone frame", () => {
      const source = structuredResultSource(logs([
        "FAIL src/x.test.ts\n  ● emits {\"result\":\"refused\"} when unsafe\n    at Object.<anonymous>",
        "{\"result\":\"refused\",\"reason\":\"会破坏兼容性\"}",
        JSON.stringify({
          type: "item.completed",
          item: { type: "agent_message", text: "处理完毕，详见上文。" },
        }),
      ]));

      // The dump is filtered out; the agent's own standalone frame decides.
      expect(structuredFollowupResult(source)).toBe("refused");
    });
  });
});
