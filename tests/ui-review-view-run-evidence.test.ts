import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

import type { VerifiedEvidence } from "../packages/shared/src/index.ts";
import { EvidenceChip, EvidenceDialog } from "../apps/web/src/views/review/Dialogs.tsx";
import { annotationLabel, evidenceSourceUrl, formatVideoTime, runVideoUrl } from "../apps/web/src/views/review/model.ts";

/** docs/design/review-view-design.md §18.4.7: run evidence chips and cards. */

const require = createRequire(import.meta.url);
const { createElement } = require("../apps/web/node_modules/react/index.js") as {
  createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => unknown;
};
const { renderToStaticMarkup } = require("../apps/web/node_modules/react-dom/server.node.js") as {
  renderToStaticMarkup: (element: unknown) => string;
};

const passed: VerifiedEvidence = {
  id: "e7",
  kind: "run",
  label: "JUnit · 登录失败提示",
  verification: "verified",
  test: { pipelineId: 48213, jobId: 991204, suite: "test:unit", classname: "tests/login.test.ts", name: "登录失败时显示错误提示", status: "passed" },
  run: {
    test: {
      status: "passed",
      suite: "test:unit",
      classname: "tests/login.test.ts",
      jobName: "test:unit",
      jobWebUrl: "https://gitlab.test/jobs/991204",
      pipelineWebUrl: "https://gitlab.test/pipelines/48213",
      durationMs: 412,
    },
  },
};

const failed: VerifiedEvidence = {
  ...passed,
  id: "e8",
  label: "JUnit · 会话过期跳转",
  test: { ...(passed as { test: NonNullable<Extract<VerifiedEvidence, { kind: "run" }>["test"]> }).test, name: "会话过期后跳回登录页", status: "failed" },
  run: { test: { ...(passed.run!.test!), status: "failed", failureMessage: "AssertionError: expected '/settings' to be '/login'" } },
};

const screenshot: VerifiedEvidence = {
  id: "e10",
  kind: "run",
  label: "截图 · 审查视图入口",
  verification: "verified",
  browser: { taskId: "t_9f2c", operationId: "op-15" },
  run: { browser: { screenshotPath: "sessions/s1/screenshots/op-15.png", videoPath: "sessions/s1/videos/session.mp4", videoTimeMs: 12400, action: "open", url: "http://console.test/reviews/42" } },
};

const cleaned: VerifiedEvidence = { ...screenshot, id: "e11", run: { browser: { action: "open" } } };

const unverified: VerifiedEvidence = {
  id: "e12",
  kind: "run",
  label: "JUnit · 并发写入",
  verification: "unverified",
  verificationNote: "流水线 #48213 的 JUnit 报告超过 8 MB，无法核实",
  test: { pipelineId: 48213, jobId: 991209, name: "并发写入时不丢数据", status: "passed" },
};

const chip = (evidence: VerifiedEvidence) => renderToStaticMarkup(createElement(EvidenceChip, { evidence, onOpen: () => {} }));
const card = (evidence: VerifiedEvidence) =>
  renderToStaticMarkup(createElement(EvidenceDialog, {
    evidence,
    onClose: () => {},
    projectUrl: "https://gitlab.test/g/p",
    headSha: "a".repeat(40),
    discussions: undefined,
    validationNote: undefined,
  }));

describe("run evidence chip", () => {
  it("shows the test status as a word, not only a colour", () => {
    expect(chip(passed)).toContain('<span class="rv-run-status rv-passed">通过</span>');
    expect(chip(failed)).toContain('<span class="rv-run-status rv-failed">失败</span>');
  });

  it("puts a screenshot thumbnail in place of the icon", () => {
    const html = chip(screenshot);
    expect(html).toContain('class="rv-run-chip-shot"');
    expect(html).toContain("/api/tasks/t_9f2c/browser-artifacts/file?path=sessions%2Fs1%2Fscreenshots%2Fop-15.png");
    expect(html).not.toContain("rv-run-status");
  });

  it("keeps the unverified marker", () => {
    expect(chip(unverified)).toContain("· 未核实");
  });
});

describe("run evidence card", () => {
  it("renders a passed case with job, pipeline and duration links", () => {
    const html = card(passed);
    expect(html).toContain('rv-run-status rv-passed rv-run-badge');
    expect(html).toContain("tests/login.test.ts ›");
    expect(html).toContain("登录失败时显示错误提示");
    expect(html).toContain('href="https://gitlab.test/jobs/991204"');
    expect(html).toMatch(/流水线 #(<!-- -->)?48213/);
    expect(html).toMatch(/耗时 (<!-- -->)?412 毫秒/);
    expect(html).toContain("服务端已核实");
    expect(html).toContain("打开来源");
  });

  it("shows the failure output of a failed case", () => {
    const html = card(failed);
    expect(html).toContain('rv-run-status rv-failed rv-run-badge');
    expect(html).toContain('<pre class="rv-run-failure">AssertionError: expected &#x27;/settings&#x27; to be &#x27;/login&#x27;</pre>');
  });

  it("shows a screenshot-only run with the recording from its step", () => {
    const html = card(screenshot);
    expect(html).toContain('class="rv-run-shot"');
    expect(html).toContain("看原图");
    expect(html).toContain("看录像（从 0:12 开始）");
    expect(html).toContain("#t=12.4");
    expect(html).not.toContain("rv-run-heading");
    expect(evidenceSourceUrl(screenshot, "x", "y", undefined)).toContain("browser-artifacts/file");
  });

  it("shows the cleaned placeholder when the screenshot is gone", () => {
    const html = card(cleaned);
    expect(html).toContain("截图已清理");
    expect(html).not.toContain('class="rv-run-shot"');
  });

  it("explains why a run is unverified", () => {
    const html = card(unverified);
    expect(html).toContain("未核实原因");
    expect(html).toContain("超过 8 MB");
  });

  it("labels diff annotations and formats times", () => {
    expect(annotationLabel(failed)).toBe("Run 失败");
    expect(annotationLabel(screenshot)).toBe("Run");
    expect(formatVideoTime(72_000)).toBe("1:12");
    expect(runVideoUrl(passed)).toBeUndefined();
    expect(evidenceSourceUrl(passed, "x", "y", undefined)).toBe("https://gitlab.test/jobs/991204");
  });
});
