import { finalReviewJson } from "../packages/shared/src/review-payload.ts";
import { describe, expect, it } from "vitest";

import { createRequire } from "node:module";

import { TranscriptBody, transcriptTitle } from "../apps/web/src/components/transcript.tsx";
import { parseReviewMessage, parseReviewPayload } from "../packages/shared/src/index.ts";

const require = createRequire(import.meta.url);
const { createElement } = require("../apps/web/node_modules/react/index.js") as {
  createElement: (type: unknown, props: Record<string, unknown>) => unknown;
};
const { renderToStaticMarkup } = require("../apps/web/node_modules/react-dom/server.node.js") as {
  renderToStaticMarkup: (element: unknown) => string;
};

describe("review payload recognition", () => {
  it("reads the summary and comments the reporter would post", () => {
    const payload = parseReviewPayload(JSON.stringify({
      changeSummary: "重构 Web 控制台的任务队列",
      comments: [
        { category: "issue", severity: "medium", title: "标题", body: "正文", path: "apps/web/src/a.tsx", line: 48 },
      ],
    }));

    expect(payload?.changeSummary).toBe("重构 Web 控制台的任务队列");
    expect(payload?.comments).toEqual([
      { category: "issue", severity: "medium", title: "标题", body: "正文", path: "apps/web/src/a.tsx", line: 48 },
    ]);
  });

  it("accepts the snake_case and `file` aliases the server tolerates", () => {
    const payload = parseReviewPayload('{"change_summary":"摘要","comments":[{"body":"正文","file":"a.ts"}]}');

    expect(payload?.changeSummary).toBe("摘要");
    expect(payload?.comments[0]).toMatchObject({ body: "正文", path: "a.ts" });
  });

  it("treats a review with no findings as a review, not as prose", () => {
    const payload = parseReviewPayload('{"changeSummary":"未发现问题。","comments":[]}');

    expect(payload).toBeDefined();
    expect(payload?.comments).toHaveLength(0);
  });

  it("leaves ordinary prose alone", () => {
    expect(parseReviewPayload("修复了 changeSummary 的渲染问题。")).toBeUndefined();
    expect(parseReviewPayload("")).toBeUndefined();
    expect(parseReviewMessage('{"unrelated":1}')).toBeUndefined();
    expect(parseReviewMessage('{"changeSummary":"摘要","comments":[')).toBeUndefined();
  });

  it("separates prose from a trailing review payload", () => {
    const message = [
      "Review complete. The change is ready.",
      JSON.stringify({ changeSummary: "限制明细高度", comments: [] }),
    ].join("\n");

    expect(parseReviewMessage(message)).toEqual({
      prose: "Review complete. The change is ready.",
      payload: { changeSummary: "限制明细高度", comments: [] },
    });
  });

  it("refuses malformed JSON and unrelated objects rather than half-reading them", () => {
    // A truncated payload is exactly what a cut-off stream produces.
    expect(parseReviewPayload('{"changeSummary":"摘要","comments":[{"body":')).toBeUndefined();
    expect(parseReviewPayload('{"comments":"not-an-array"}')).toBeUndefined();
    expect(parseReviewPayload('{"unrelated":1}')).toBeUndefined();
    expect(parseReviewPayload("{}")).toBeUndefined();
  });

  /**
   * The server publishes these aliases (review-schema.ts), so the console has
   * to read them too. Claude, opencode and older tasks all emit shapes the
   * reporter accepts; reading a narrower set showed "未提出评审意见" over a
   * review that had in fact posted several GitLab discussions.
   */
  it("reads the comment-list aliases in the same precedence the reporter uses", () => {
    expect(parseReviewPayload('{"change_summary":"摘要","findings":[{"body":"正文"}]}')?.comments)
      .toEqual([{ body: "正文" }]);
    expect(parseReviewPayload('{"reviewComments":[{"body":"正文"}]}')?.comments)
      .toEqual([{ body: "正文" }]);
    expect(parseReviewPayload('{"review_comments":[{"body":"正文"}]}')?.comments)
      .toEqual([{ body: "正文" }]);

    // `??` takes the first NON-NULLISH alias, so an empty `comments: []`
    // shadows every later one — the reporter publishes nothing here, and the
    // console must not show findings the reporter dropped.
    expect(parseReviewPayload('{"comments":[],"findings":[{"body":"被遮蔽"}]}')?.comments)
      .toEqual([]);
  });

  it("reads the body and location aliases, flat or nested under `location`", () => {
    const nested = parseReviewPayload(JSON.stringify({
      comments: [{ comment: "用 comment 承载正文", location: { file: "a.ts", new_line: "48" } }],
    }));

    expect(nested?.comments[0]).toMatchObject({
      body: "用 comment 承载正文",
      path: "a.ts",
      // The server takes an all-digit string for a line, so this does too.
      line: 48,
    });

    expect(parseReviewPayload('{"comments":[{"body":"x","newLine":7}]}')?.comments[0])
      .toMatchObject({ line: 7 });
  });

  it("uses title as the body fallback the reporter accepts", () => {
    const payload = parseReviewPayload('{"comments":[{"title":"仅标题"},{"body":"有正文"}]}');

    expect(payload?.comments).toEqual([
      { body: "仅标题", title: "仅标题" },
      { body: "有正文" },
    ]);
  });
});

/**
 * Any assistant message shaped like `{"comments":[...]}` parsed as a review,
 * and `/ask`, interactive sessions and fix tasks all return ordinary API data
 * that happens to fit. Those were relabelled "评审结论", had their
 * unrecognised fields hidden, and were reshaped into findings — the default
 * transcript view showed something the task never produced.
 */
describe("review rendering is scoped to review tasks", () => {
  const apiShapedMessage = JSON.stringify({ comments: [{ body: "接口评论" }], total: 1 });
  const item = { kind: "assistant", message: apiShapedMessage, timestamp: "2026-08-27T00:00:00.000Z" } as const;

  it("leaves an ordinary task's comments JSON as plain output", () => {
    expect(transcriptTitle(item)).toMatchObject({ props: { children: "Agent 输出" } });

    const html = renderToStaticMarkup(createElement(TranscriptBody, { item }));
    // The unrecognised `total` must still be visible: the raw text is shown,
    // not a review reconstructed from part of it.
    expect(html).toContain("total");
  });

  it("still renders a review task's payload as findings", () => {
    expect(transcriptTitle(item, true)).toMatchObject({ props: { children: "评审结论" } });

    const html = renderToStaticMarkup(createElement(TranscriptBody, { isReviewTask: true, item }));
    expect(html).toContain("接口评论");
  });

  it("formats a trailing review payload without discarding the leading prose", () => {
    const message = [
      "Review complete. The change is ready.",
      JSON.stringify({ changeSummary: "限制明细高度", comments: [] }),
    ].join("\n");
    const mixedItem = { kind: "assistant", message, timestamp: "2026-08-27T00:00:00.000Z" } as const;

    expect(transcriptTitle(mixedItem)).toMatchObject({ props: { children: "评审输出" } });

    const html = renderToStaticMarkup(createElement(TranscriptBody, { item: mixedItem }));
    expect(html).toContain("Review complete. The change is ready.");
    expect(html).toContain("变更摘要");
    expect(html).toContain("限制明细高度");
    expect(html).toContain("未提出评审意见");
    expect(html).not.toContain("changeSummary");
  });
});

describe("native review final JSON", () => {
  const wire = '{"changeSummary":"已检查","comments":[],"resolvedDiscussions":[{"discussionId":"one","evidence":"已处理"}]}';
  it.each([wire, "简短说明\n" + wire, "简短说明\n```json\n" + wire + "\n```", "```\n" + wire + "\n```"])(
    "keeps only the terminal wire object and preserves updated verdicts", text => {
      expect(finalReviewJson(text)).toBe(wire);
    });
  it.each(["仅自然语言", wire + "\n尾注", '{"comments":"invalid"}', "{}", '{"broken":' + wire, '{"unrelated":[]}'])(
    "rejects missing, partial or unrelated payloads", text => expect(finalReviewJson(text)).toBeUndefined());
  it("does not discard malformed findings before strict manager validation", () => {
    const partial = '{"comments":[{"title":"可用"},{}]}';
    expect(finalReviewJson("说明\n" + partial)).toBe(partial);
  });
});
