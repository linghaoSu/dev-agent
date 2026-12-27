import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import type { Task } from "../packages/shared/src/index.ts";
import { taskForOperatorApi } from "../apps/server/src/http/operator-api.ts";
import { previewSummary } from "../apps/server/src/worker-support/fix-preview.ts";
import { FixPreviewSummary, previewOf } from "../apps/web/src/components/FixPreviewSummary.tsx";

const require = createRequire(new URL("../apps/web/package.json", import.meta.url));
const { createElement } = require("react") as { createElement(type: unknown, props: Record<string, unknown>): unknown };
const { renderToStaticMarkup } = require("react-dom/server") as { renderToStaticMarkup(node: unknown): string };

const sha = "b".repeat(40);
const task: Task = {
  id: "published", trigger: "MR_FIX_PLAN_APPROVED_IMPLEMENTATION", status: "COMPLETED", agent: "codex",
  project: { id: 1, pathWithNamespace: "group/project" }, headSha: "a".repeat(40), dedupeKey: "one",
  payload: {}, createdAt: "2026-01-15T00:00:00Z", startedAt: "2026-01-15T00:00:01Z",
};
const proof = { taskId: task.id, sha, count: 2, source: "playwright" };
const facts = { v: 1, source: "playwright", retry: false, prepareMs: 100, loginMs: null, pageMs: 0, apiMs: 20,
  apiRef: 2, versionMatch: true, apiAvailable: true, fieldsMatch: true, totalMatches: true };
const render = (payload: unknown, status: Task["status"] = "COMPLETED", locale = "zh-CN", selected = task) => {
  const run = taskForOperatorApi({ ...selected, payload, status });
  const preview = previewOf(run);
  return preview && renderToStaticMarkup(createElement(FixPreviewSummary, { task: run, preview, locale }));
};

describe("published fix evidence in the task overview", () => {
  it("shows a measured zero separately from a skipped login and compares only the selected run", () => {
    const payload = { fixPreview: { ...proof, evidence: { ...facts, browserMs: 36 } } };
    const result = render(payload);
    for (const value of ["页面与接口相符", "aaaaaaaaaaaa", "bbbbbbbbbbbb", "API #2", "1.00 s", "100 ms", "未执行", ">0 ms<", "20 ms",
      "执行镜像的准备耗时未单独记录", "其中浏览器执行器", ">36 ms<", "站点页面", "业务接口"]) {
      expect(result).toContain(value);
    }
    const english = render(payload, "COMPLETED", "en");
    for (const value of ["Page and API match", "Browser setup (included)", "Site page", "Business API", "fresh session"]) {
      expect(english).toContain(value);
    }
    expect(render({ fixPreview: { ...proof, taskId: "another" } })).toBeUndefined();
    expect(previewOf({ ...task, trigger: "MR_ASSIGNED_REVIEW", payload })).toBeUndefined();
  });

  it.each(["docker", "substrate"] as const)("compares only sequential steps of the current %s attempt", backend => {
    const selected = { ...task, execution: { backend } };
    const attempt = { ...facts, browserMs: 100, apiMs: 8000 };
    const first = { ...proof, evidence: attempt };
    expect(render({ fixPreview: first }, "COMPLETED", "zh-CN", selected)).toContain("排队耗时最长（1.00 s）");
    const retry = { ...proof, evidence: { ...attempt, retry: true, pageMs: 80 } };
    const previous = { taskId: task.id, sha, evidence: { ...attempt, failedStage: "page", reason: "check_failed", pageMs: 12000 } };
    const result = render({ fixPreview: retry, fixPreviewRetry: previous }, "COMPLETED", "en", selected);
    expect(result).toContain("Longest measured sequential step · Preparation (100 ms)");
    expect(result).not.toMatch(/1\.00 s|12\.00 s/);
    expect(result).toContain("8.00 s");
  });

  it("withholds the longest step for incomplete, single or tied timings at the displayed precision", () => {
    for (const changes of [
      { prepareMs: undefined }, { loginMs: undefined }, { pageMs: undefined },
      { retry: true, pageMs: null }, { retry: true, prepareMs: 0 }, { pageMs: 1001 },
    ]) {
      const result = render({ fixPreview: { ...proof, evidence: { ...facts, ...changes } } });
      expect(result).not.toContain("耗时最长");
    }
  });

  it("does not present unavailable totals, an old verifier or a pipeline report as complete page/API proof", () => {
    const legacy = render({ fixPreview: proof });
    expect(legacy).toContain("已记录部分证据");
    expect(legacy).toContain("不可用");
    expect(legacy).not.toContain(">0 ms<");
    const pipeline = render({ fixPreview: { taskId: task.id, count: 5, sha, pipelineId: 42 } });
    expect(pipeline).toContain("流水线 #42");
    expect(pipeline).toContain("流水线未上报的分项耗时");
    expect(pipeline).not.toContain("页面与接口相符");
    const partial = render({ fixPreview: { ...proof, evidence: { ...facts, totalMatches: undefined } } });
    expect(partial).toContain("已记录部分证据");
    expect(partial).toContain("不可用");
    expect(previewSummary(task.id, { fixPreview: proof })).toContain("接口对照不可用");
  });

  it("withholds API conclusions on a version mismatch and strips internal, secret and arbitrary fields", () => {
    const data = { ...proof, step: "private-step", policy: "private-binding", deployment: "https://private.example",
      evidence: { ...facts, reason: "version_mismatch", failedStage: "page", versionMatch: false,
        browserMs: 1234, apiUrl: "/private", rows: ["sensitive"], notes: "private" } };
    const payload = { fixPreviewRetry: data };
    const result = render(payload, "FAILED");
    expect(result).toContain("待复验");
    expect(result).toContain("页面 · 失败");
    expect(result).toContain("部署匹配的版本后可复验");
    expect(result).not.toMatch(/相符|private|sensitive|通过|1\.23 s|%/);
    const exported = JSON.stringify(taskForOperatorApi({ ...task, payload }).payload);
    expect(exported).not.toMatch(/private|sensitive|fieldsMatch|totalMatches|apiAvailable|https:/);
    expect(previewSummary(task.id, { fixPreview: data })).toContain("待复验");
    expect(previewSummary(task.id, { fixPreview: { ...proof, evidence: { ...facts, apiAvailable: false } } })).toContain("待复验");
  });

  it.each([
    ["route_missing", "404"], ["access_denied", "访问被拒绝"], ["empty_data", "接口数据为空"],
    ["api_unavailable", "未取得可核对的接口响应"], ["comparison_failed", "总数或字段不一致"],
  ])("puts %s on the original API step without an automatic retry hint", (reason, message) => {
    const result = render({ fixPreviewRetry: { taskId: task.id, sha, evidence: { ...facts, retry: true, failedStage: "api", reason, fieldsMatch: false } } }, "FAILED");
    expect(result).toContain(message);
    expect(result).toContain("接口 · 失败");
    expect(result).toContain("未重新准备执行镜像");
    expect(result).toContain("定位失败步骤");
    expect(result).not.toMatch(/后可复验|1\.00 s|页面与接口相符/);
  });

  it("keeps a failed attempt only alongside the same published commit", () => {
    const fixPreview = { ...proof, evidence: { ...facts, retry: true } };
    const fixPreviewRetry = { taskId: task.id, sha, evidence: { ...facts, failedStage: "prepare", reason: "build_pending" } };
    expect(render({ fixPreviewRetry }, "FAILED")).toContain("部署完成后可复验");
    expect(render({ fixPreview, fixPreviewRetry })).toContain("上次复验");
    expect(render({ fixPreview, fixPreviewRetry: { ...fixPreviewRetry, sha: "c".repeat(40) } })).not.toContain("上次复验");
  });
});
