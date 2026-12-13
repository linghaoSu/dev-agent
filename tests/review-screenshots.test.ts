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

  it("handles one session directory and separate screenshot/video bullets in one review", () => {
    const dir = original.slice(0, original.indexOf("screenshots/"));
    const second = "screenshots/92ca44ae-2095-45ab-be6c-2207aca15ebc.png";
    const report = "核对列表，录制目录 `" + dir + "`\n- 新建 `" + original.slice(dir.length) +
      "`\n- 删除 ![截图](" + second + ")\n- 视频 videos/session.webm";
    for (const savedOnly of [true, false]) {
      expect(reviewScreenshots(report, { savedOnly })).toEqual({
        text: "核对列表，录制目录 浏览器录制\n- 新建 浏览器截图\n- 删除 浏览器截图\n- 视频 浏览器视频",
        paths: [original, dir + second, dir + "videos/session.webm"],
      });
    }
    expect(reviewScreenshots("视频已保存至任务产物 " + dir + "videos/session.webm。"))
      .toEqual({ text: "", paths: [dir + "videos/session.webm"] });
  });

  it("never guesses a session when two directories are present", () => {
    const [dir, id] = original.split("screenshots/");
    const another = "sessions/96166e61-b2ef-46cf-8454-67528fa144cd/";
    const result = reviewScreenshots(`${dir} ${another} screenshots/${id} videos/session.webm`);
    expect(result.text).toBe("浏览器录制 浏览器录制 浏览器截图 浏览器视频");
    expect(result.paths).toEqual(["screenshots/" + id, "videos/session.webm"]);
  });

  const dir = original.slice(0, original.indexOf("screenshots/"));
  const session = dir.split("/")[1];
  const shot = original.slice(dir.length);
  const video = "videos/session.webm";
  it.each(["会话 `" + session + "`", "会话 ID：“" + session + "”", "session_id=" + session])(
    "recognizes a named session without a literal directory (%s)", label => {
      const second = "screenshots/92ca44ae-2095-45ab-be6c-2207aca15ebc.png";
      const source = "核验结束。" + label + " 内的产物为点击前 `" + shot + "`、点击后 ``" + second + "`` 和录制 `" + video + "`。";
      for (const savedOnly of [false, true]) {
        const result = reviewScreenshots(source, { savedOnly });
        expect(result.paths).toEqual([original, dir + second, dir + video]);
        expect(result.text).not.toMatch(/screenshots\/|videos\/|96166e61/);
        expect(result.text).toContain("点击前 浏览器截图、点击后 浏览器截图 和录制 浏览器视频。");
      }
    },
  );

  it.each([shot, video])("treats standalone %s as unscoped, never inferring a session", path => {
    const label = path === video ? "视频" : "截图";
    for (const source of [path, "（`" + path + "`）", "查看" + label + " `" + path + "`。"]) {
      const result = reviewScreenshots(source);
      expect(result.paths).toEqual([path]);
      expect(result.text).not.toContain(path);
    }
  });

  it("recognizes an explicit saved notice amid unrelated prose without inferring a session", () => {
    expect(reviewScreenshots("已核验。视频已保存至任务产物 `" + video + "`。结果一致。", { savedOnly: true }))
      .toEqual({ text: "已核验。结果一致。", paths: [video] });
  });

  it("does not share a session across blocks, and deduplicates repeated directory declarations", () => {
    expect(reviewScreenshots("录制目录 " + dir)).toEqual({ text: "录制目录 浏览器录制", paths: [] });
    expect(reviewScreenshots("视频 " + video).paths).toEqual([video]);
    expect(reviewScreenshots(dir + " `" + dir + "`\n会话 " + session + " " + shot).paths).toEqual([original]);
    expect(reviewScreenshots("会话 " + session + " 另一个会话 " + "a".repeat(64) + " " + video).paths).toEqual([video]);
    expect(reviewScreenshots("会话 " + session + " 与 " + archived).paths).toEqual(["screenshots/3.png"]);
    expect(reviewScreenshots("见 " + dir + "、" + archived + " 和 " + shot).paths).toEqual(["screenshots/3.png", shot]);
  });

  it.each([
    "删除生成脚本对 `videos/session.webm` 的引用",
    "改动文件 `" + shot + "` 的名称",
    "screenshots/1.png",
    "录制 `videos/other.webm`、`screenshots/model.png`",
    "点击前 https://example.test/path?file=" + shot,
    "视频 https://example.test/recordings/" + video,
    "视频 [说明](https://example.test/" + video + ")",
    "视频 ../" + video,
    "查看截图 src/" + shot,
    "`src/" + shot + "`",
    "视频 `" + video + "?q=1`",
    "视频 " + video + ".bak",
    "sessions/96166e61-b2ef-46cf-8454-67528fa144cf/ screenshots/2.png",
    "sessions/96166e61-b2ef-46cf-8454-67528fa144cf/ ../videos/session.webm",
    "sessions/96166e61-b2ef-46cf-8454-67528fa144cf/ https://example.com/videos/session.webm",
    "src/sessions/96166e61-b2ef-46cf-8454-67528fa144cf/ videos/session.webm",
    "https://example.com/?dir=sessions/96166e61-b2ef-46cf-8454-67528fa144cf/ videos/session.webm",
    "sessions/96166e61-b2ef-46cf-8454-67528fa144cf/videos/session.webm?file=3",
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
