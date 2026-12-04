import { describe, expect, it } from "vitest";

import type { DiffSnapshot, ProfileFilteredFinding, ReviewViewProfileFiltered } from "../packages/shared/src/index.ts";
import {
  credentialOptionLabel,
  outputFilterState,
  overrideRateTooHigh,
  percentText,
  sampleSourceText,
  weightText,
} from "../apps/web/src/views/profile/model.ts";
import { filteredFindingBlobUrl } from "../apps/web/src/components/profile-filtered-shared.ts";
import {
  filteredDotTitle,
  filteredFindingHref,
  filteredLocation,
  filteredMeta,
  filteredSampleText,
  indexProfileFiltered,
  pendingFilteredCount,
} from "../apps/web/src/views/review/profile-filtered.ts";

/** project-profile-design §2.2.10: the console's output-filter page and the review view's 方案 A, as pure functions. */

const finding = (patch: Partial<ProfileFilteredFinding> = {}): ProfileFilteredFinding => ({
  index: 0,
  title: "建议把 exportInvoices 的调用包在 try/catch 里并补一条日志",
  body: "导出失败时没有日志",
  path: "src/views/invoice/InvoiceList.vue",
  line: 40,
  category: "correctness",
  severity: "low",
  similarity: 0.912,
  sample: { kind: "rejected_finding", id: "o1", text: "这里 catch 之后建议补一条日志", label: "!471", url: "https://gitlab.example/acme/-/merge_requests/471" },
  ...patch,
});

const filtered = (findings: ProfileFilteredFinding[]): ReviewViewProfileFiltered => ({ taskId: "t1", projectId: 2048, findings, canRestore: true });

describe("review view: 已按项目画像过滤", () => {
  it("indexes pending filtered findings by path and new-side line; restored ones get no dot", () => {
    const index = indexProfileFiltered(filtered([finding(), finding({ index: 1, line: 43, overriddenBy: { at: "x" } }), finding({ index: 2, path: undefined, line: undefined })]))!;
    expect([...index.keys()]).toEqual(["src/views/invoice/InvoiceList.vue\u000040"]);
    expect(indexProfileFiltered(filtered([]))).toBeUndefined();
    expect(indexProfileFiltered(undefined)).toBeUndefined();
  });

  it("says how many findings a dot stands for and how similar, never their text", () => {
    expect(filteredDotTitle([finding()])).toBe("1 条意见已按项目画像过滤（相似度 0.91）");
    expect(filteredDotTitle([finding(), finding({ similarity: 0.94 })])).toBe("2 条意见已按项目画像过滤（最高相似度 0.94）");
  });

  it("describes a finding as file:line · category/severity · similarity, and its closest sample", () => {
    expect(filteredLocation(finding())).toBe("InvoiceList.vue:40");
    expect(filteredLocation(finding({ path: undefined, line: undefined }))).toBe("全局意见");
    expect(filteredMeta(finding())).toBe("InvoiceList.vue:40 · correctness/low · 相似度 0.91");
    expect(filteredSampleText(finding().sample)).toEqual({ quote: "「这里 catch 之后建议补一条日志」", source: "!471 讨论" });
    expect(filteredSampleText({ kind: "avoid_rule", id: "r", text: "不要提模板里属性顺序\n正文", label: "P-2" })).toEqual({ quote: "P-2 不要提模板里属性顺序" });
  });

  it("jumps to the file and the hunk holding the line", () => {
    const diff = {
      files: [{
        fileId: "f3", oldPath: "src/views/invoice/InvoiceList.vue", newPath: "src/views/invoice/InvoiceList.vue",
        hunks: [
          { hunkId: "h1", newStart: 1, newLines: 5, lines: [{ kind: "add", newLine: 2, text: "" }] },
          { hunkId: "h2", newStart: 38, newLines: 6 },
        ],
      }],
    } as unknown as DiffSnapshot;
    expect(filteredFindingHref(finding(), diff)).toBe("?view=files&file=f3&hunk=h2");
    expect(filteredFindingHref(finding({ line: 200 }), diff)).toBe("?view=files&file=f3");
    expect(filteredFindingHref(finding({ path: "gone.ts" }), diff)).toBeUndefined();
  });

  it("counts only findings still held back", () => {
    expect(pendingFilteredCount(filtered([finding(), finding({ index: 1, overriddenBy: { at: "x" } })]))).toBe(1);
    expect(pendingFilteredCount(undefined)).toBe(0);
  });
});

describe("task detail: 已按项目画像过滤", () => {
  const mr = "https://gitlab.example/acme/web/billing-console/-/merge_requests/482";

  it("links a finding to its line in GitLab's file view at the reviewed head", () => {
    expect(filteredFindingBlobUrl(finding(), mr, "abc123")).toBe("https://gitlab.example/acme/web/billing-console/-/blob/abc123/src/views/invoice/InvoiceList.vue#L40");
    expect(filteredFindingBlobUrl(finding({ path: "docs/使用 说明.md", line: undefined }), mr, "abc123"))
      .toBe("https://gitlab.example/acme/web/billing-console/-/blob/abc123/docs/%E4%BD%BF%E7%94%A8%20%E8%AF%B4%E6%98%8E.md");
  });

  it("has no link without a path, an MR URL or a head", () => {
    expect(filteredFindingBlobUrl(finding({ path: undefined }), mr, "abc123")).toBeUndefined();
    expect(filteredFindingBlobUrl(finding(), undefined, "abc123")).toBeUndefined();
    expect(filteredFindingBlobUrl(finding(), mr, undefined)).toBeUndefined();
    expect(filteredFindingBlobUrl(finding(), "https://gitlab.example/acme/web", "abc123")).toBeUndefined();
  });

  it("shares the review view's wording for meta, sample and count", () => {
    // Both pages import these from the same module; the review view re-exports them.
    expect(filteredMeta(finding({ category: "issue" }))).toBe("InvoiceList.vue:40 · issue/low · 相似度 0.91");
    expect(pendingFilteredCount(filtered([finding({ overriddenBy: { at: "x" } })]))).toBe(0);
  });
});

describe("profile page: 输出侧过滤", () => {
  it("is unavailable without pgvector, otherwise on or off", () => {
    expect(outputFilterState({ enabled: true, readiness: "extension_missing" })).toBe("unavailable");
    expect(outputFilterState({ enabled: true, readiness: "ready" })).toBe("on");
    expect(outputFilterState({ enabled: false, readiness: "ready" })).toBe("off");
  });

  it("suggests a higher threshold only above a 20% override rate", () => {
    expect(overrideRateTooHigh({ overrideRate: 0.2 })).toBe(false);
    expect(overrideRateTooHigh({ overrideRate: 0.21 })).toBe(true);
    expect(overrideRateTooHigh({ overrideRate: null })).toBe(false);
    expect(percentText(0.143)).toBe("14%");
    expect(percentText(null)).toBe("—");
  });

  it("labels credentials, sample sources and weights", () => {
    expect(credentialOptionLabel({ label: "copilot-acme", method: "copilot", source: "project", reviewCredential: true })).toBe("copilot-acme · Copilot（项目绑定，评审在用）");
    expect(credentialOptionLabel({ label: "codex-key", method: "apikey", source: "own", disabledReason: "Claude / Codex 等原生登录不提供 embeddings 接口" }))
      .toBe("codex-key · API Key（我的） — Claude / Codex 等原生登录不提供 embeddings 接口");
    expect(sampleSourceText({ kind: "rejected_finding", label: "!466" })).toBe("!466 讨论");
    expect(sampleSourceText({ kind: "avoid_rule", label: "P-2" })).toBe("AVOID 规则 P-2");
    expect(weightText(1)).toBe("1.0");
    expect(weightText(0.5)).toBe("0.5");
    expect(weightText(0.25)).toBe("0.25");
  });
});
