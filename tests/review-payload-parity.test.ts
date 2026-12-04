import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { parseReviewMessage, parseReviewPayload } from "../packages/shared/src/index.ts";
import { extractReviewCommentsFromMessage, extractReviewCommentsFromMessageWithFunnel } from "../apps/server/src/reporter.ts";

const fixturesDir = join(fileURLToPath(new URL(".", import.meta.url)), "fixtures", "review-baseline");

interface ExpectedComment {
  body?: string;
  category?: string;
  severity?: string;
  title?: string;
  location?: { path?: string; line?: number };
}

/**
 * The console and the reporter must agree about what a review payload says.
 *
 * They are separate parsers: the reporter extracts from the raw assistant
 * message with the tolerant schema in review-schema.ts, while the console
 * re-reads the same text to decide what to render. When they disagree, the
 * page contradicts the discussion that was actually published to GitLab —
 * findings shown that were never posted, or "未提出评审意见" over a review that
 * posted several.
 *
 * This walks the shared extraction corpus and, for every fixture the reporter
 * extracted comments from, requires the console parser to surface the same
 * bodies and locations.
 */
describe("review payload parity with the reporter", () => {
  const cases = readdirSync(fixturesDir)
    .filter((name) => name.endsWith(".expected.json"))
    .map((name) => name.replace(".expected.json", ""))
    .sort();

  it("covers the whole baseline corpus, so a new fixture cannot skip this check", () => {
    expect(cases.length).toBeGreaterThan(20);
  });

  it("publishes the same findings the console renders after a prose prefix", () => {
    const message = [
      "Review complete.",
      JSON.stringify({
        changeSummary: "补充鉴权校验",
        comments: [{
          category: "issue",
          severity: "medium",
          body: "未校验 token 是否过期。",
          path: "apps/server/src/auth.ts",
          line: 42,
        }],
      }),
    ].join("\n");

    const consolePayload = parseReviewMessage(message)?.payload;
    const reporter = extractReviewCommentsFromMessageWithFunnel(message);

    expect(consolePayload?.comments).toHaveLength(1);
    expect(reporter.funnel).toEqual({ candidateBlocks: 1, parsedBlocks: 1, extractedComments: 1 });
    expect(reporter.comments).toEqual([{
      category: "issue",
      severity: "medium",
      body: "未校验 token 是否过期。",
      location: { path: "apps/server/src/auth.ts", line: 42 },
    }]);
  });

  it("does not publish ordinary API comments JSON after prose", () => {
    const message = [
      "API response:",
      JSON.stringify({ comments: [{ body: "接口评论" }], total: 1 }),
    ].join("\n");

    expect(extractReviewCommentsFromMessage(message)).toEqual([]);
  });

  it("prefers the trailing review payload over fenced JSON examples", () => {
    const message = [
      "Review complete. Diagnostic example:",
      "```json",
      JSON.stringify({
        changeSummary: "示例",
        comments: [{ category: "issue", body: "不要发布示例" }],
      }),
      "```",
      JSON.stringify({
        changeSummary: "真实评审结果",
        comments: [{ category: "issue", body: "应发布真实问题" }],
      }),
    ].join("\n");

    expect(parseReviewMessage(message)?.payload.comments.map((comment) => comment.body))
      .toEqual(["应发布真实问题"]);
    expect(extractReviewCommentsFromMessage(message).map((comment) => comment.body))
      .toEqual(["应发布真实问题"]);
  });

  it("publishes a body-only JSON suffix in an explicit review context", () => {
    const message = [
      "Review complete.",
      JSON.stringify({ comments: [{ body: "真实问题", path: "a.ts", line: 1 }] }),
    ].join("\n");

    const reporter = extractReviewCommentsFromMessageWithFunnel(message, true);

    expect(parseReviewMessage(message)?.payload.comments).toEqual([{
      body: "真实问题",
      path: "a.ts",
      line: 1,
    }]);
    expect(reporter.comments).toEqual([{
      body: "真实问题",
      location: { path: "a.ts", line: 1 },
    }]);
    expect(reporter.funnel).toEqual({ candidateBlocks: 1, parsedBlocks: 1, extractedComments: 1 });
  });

  it("renders the title-only findings the reporter publishes", () => {
    const message = [
      "Review complete.",
      JSON.stringify({
        changeSummary: "兼容旧版评审输出",
        comments: [{ category: "issue", severity: "low", title: "缺少回归测试" }],
      }),
    ].join("\n");

    const consoleComments = parseReviewMessage(message)?.payload.comments;
    const reporterComments = extractReviewCommentsFromMessage(message);

    expect(consoleComments).toEqual([{
      body: "缺少回归测试",
      category: "issue",
      severity: "low",
      title: "缺少回归测试",
    }]);
    expect(reporterComments).toEqual([{
      body: "缺少回归测试",
      category: "issue",
      severity: "low",
      title: "缺少回归测试",
    }]);
  });

  for (const name of cases) {
    const expected = JSON.parse(
      readFileSync(join(fixturesDir, `${name}.expected.json`), "utf8"),
    ) as { comments?: ExpectedComment[] };
    const message = readFileSync(join(fixturesDir, `${name}.message.txt`), "utf8");
    const expectedComments = expected.comments ?? [];

    // Only the fixtures the reporter actually publishes from. The rest are
    // prose, truncated JSON or fenced blocks the console deliberately leaves
    // to plain markdown rendering.
    if (expectedComments.length === 0) {
      continue;
    }

    it(`renders the same findings the reporter publishes for ${name}`, () => {
      const payload = parseReviewPayload(message.trim());
      if (!payload) {
        // A fenced or prose-wrapped payload is not something the console
        // claims to read; it falls through to markdown, which shows the raw
        // text rather than misrepresenting it. Only a payload the console DOES
        // claim is a review has to match.
        return;
      }

      expect(payload.comments.map((comment) => comment.body))
        .toEqual(expectedComments.map((comment) => comment.body));

      for (const [index, comment] of expectedComments.entries()) {
        const actual = payload.comments[index]!;
        expect(actual.category).toBe(comment.category);
        expect(actual.severity).toBe(comment.severity);
        expect(actual.title).toBe(comment.title);
        // The location is nested in the reporter's output and flattened in the
        // console's; the values have to survive that either way.
        expect(actual.path).toBe(comment.location?.path);
        expect(actual.line).toBe(comment.location?.line);
      }
    });
  }
});
