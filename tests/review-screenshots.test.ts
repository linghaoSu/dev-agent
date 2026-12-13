import { describe, expect, it } from "vitest";
import { reviewScreenshots } from "../packages/shared/src/review-screenshots.ts";

const original = "sessions/96166e61-b2ef-46cf-8454-67528fa144cf/screenshots/a55e66e2-5939-4ea7-9a85-aa0e8a9e42bb.png";
const archived = `sessions/${"a".repeat(64)}/screenshots/3.png`;

describe("rendered review screenshot references", () => {
  it("keeps the review intact around a statement about a sandbox-local file", () => {
    for (const path of [original, archived]) {
      for (const mention of [path, "`" + path + "`", "[截图](" + path + ")", "![截图](" + path + ")"]) {
        expect(reviewScreenshots("确认标题。截图已保存至任务产物 " + mention + "。内容一致。"))
          .toEqual({ text: "确认标题。内容一致。", paths: [path] });
      }
    }
  });

  it("retains multiple distinct managed paths for matching without leaking them in the text", () => {
    const result = reviewScreenshots(`截图 ${original} 和 ${archived}，再次查看 ${archived}。`);
    expect(result.paths).toEqual([original, archived]);
    expect(result.text).not.toContain("sessions/");
  });

  it.each([
    "src/" + original,
    "https://example.com/" + original,
    "https://example.com/path?file=" + original,
    original + ".ts",
    archived + "/index.ts",
    "sessions/example/screenshots/preview.png",
  ])("retains ordinary code references and URLs %s", source => {
    expect(reviewScreenshots(source)).toEqual({ text: source, paths: [] });
  });
});
