import { createRequire } from "node:module";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  fetchIgnoreRulePreviewTargets,
  previewReviewViewIgnoreRules,
  reviewViewIgnoreRulesPath,
  saveReviewViewIgnoreRules,
  type ReviewViewIgnoreRulePreview,
  type ReviewViewIgnoreRuleSettings,
} from "../apps/web/src/api.ts";
import {
  AddIgnoreRuleForm,
  IgnoreRulesEditor,
  IgnoreRulesPreviewResult,
  cancelInheritedRule,
  ignoreRuleMatchText,
  ignoreRuleSourceText,
  inheritedGroups,
  newIgnoreRuleError,
  previewCountsText,
  previewTargetLabel,
  sameIgnoreRules,
} from "../apps/web/src/components/ReviewViewIgnoreRulesSection.tsx";

// React lives in the web workspace only; a root-level import would rely on
// accidental hoisting and break on a clean install.
const require = createRequire(import.meta.url);
const { createElement } = require("../apps/web/node_modules/react/index.js") as {
  createElement: (type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]) => unknown;
};
const { renderToStaticMarkup } = require("../apps/web/node_modules/react-dom/server.node.js") as {
  renderToStaticMarkup: (element: unknown) => string;
};

/** review-view-design §18.2.7: the ignore rules card — helpers, the editor's states, the preview and the API client. */

const PROJECT_SCOPE = { kind: "project" as const, projectId: "7", projectPath: "org/team/app" };
const glob = (pattern: string, action: "ignore" | "off" = "ignore", note?: string) => ({ match: { kind: "glob" as const, pattern }, action, ...(note ? { note } : {}) });

function settings(patch: Partial<ReviewViewIgnoreRuleSettings> = {}): ReviewViewIgnoreRuleSettings {
  return {
    scope: { layer: "project", projectId: 7, path: "org/team/app" },
    rules: [glob("mock/**", "ignore", "假数据")],
    inherited: [
      { id: "glob:docs/en/**", match: { kind: "glob", pattern: "docs/en/**" }, note: "翻译生成", source: { layer: "group", groupPath: "org/team" } },
      { id: "glob:api/gen/**", match: { kind: "glob", pattern: "api/gen/**" }, source: { layer: "group", groupPath: "org" } },
      { id: "type:binary", match: { kind: "type", type: "binary" }, source: { layer: "system" } },
    ],
    effective: [],
    readOnly: false,
    updatedAt: null,
    updatedByUserId: null,
    ...patch,
  };
}

describe("ignore rule helpers", () => {
  it("names rules and their sources, relative to the card's own layer", () => {
    expect(ignoreRuleMatchText({ kind: "type", type: "lockfile" })).toBe("锁文件");
    expect(ignoreRuleMatchText({ kind: "glob", pattern: "gen/**" })).toBe("gen/**");
    expect(ignoreRuleSourceText({ layer: "system" })).toBe("系统");
    expect(ignoreRuleSourceText({ layer: "group", groupPath: "org" }, PROJECT_SCOPE)).toBe("群组 org");
    expect(ignoreRuleSourceText({ layer: "group", groupPath: "org" }, { kind: "group", groupPath: "org" })).toBe("本群组");
    expect(ignoreRuleSourceText({ layer: "project", projectId: 7 }, PROJECT_SCOPE)).toBe("本项目");
    expect(ignoreRuleSourceText({ layer: "project", projectId: 7 }, { kind: "system" })).toBe("项目 7");
  });

  it("checks a new rule the way the server will", () => {
    const rules = [glob("gen/**")];
    expect(newIgnoreRuleError({ kind: "glob", pattern: " " }, "", rules)).toBe("请输入路径模式");
    expect(newIgnoreRuleError({ kind: "glob", pattern: "src/gen/" }, "", rules)).toContain("以 / 结尾的模式只匹配目录");
    expect(newIgnoreRuleError({ kind: "glob", pattern: " gen/** " }, "", rules)).toBe("与本层已有规则重复");
    expect(newIgnoreRuleError({ kind: "glob", pattern: "a" }, "说".repeat(81), rules)).toContain("80");
    expect(newIgnoreRuleError({ kind: "type", type: "binary" }, "", rules)).toBeNull();
    expect(newIgnoreRuleError({ kind: "glob", pattern: "b" }, "", Array.from({ length: 50 }, (_, index) => glob(`p${index}`)))).toContain("50");
  });

  it("cancels an inherited rule once, and tells a changed draft from the saved one", () => {
    const inherited = settings().inherited[0]!;
    const once = cancelInheritedRule([glob("mock/**")], inherited);
    expect(once).toEqual([glob("mock/**"), glob("docs/en/**", "off")]);
    expect(cancelInheritedRule(once, inherited)).toEqual(once);
    expect(sameIgnoreRules([glob("a", "ignore", " x ")], [glob("a", "ignore", "x")])).toBe(true);
    expect(sameIgnoreRules([glob("a")], [glob("a", "ignore", "")])).toBe(true);
    expect(sameIgnoreRules([glob("a")], once)).toBe(false);
  });

  it("groups inherited rules by layer, nearest first", () => {
    expect(inheritedGroups(settings().inherited).map((group) => [group.key, group.rules.length])).toEqual([
      ["group:org/team", 1], ["group:org", 1], ["system", 1],
    ]);
  });

  it("labels preview targets and counts", () => {
    const target = { viewId: "v", projectId: 7, projectPath: "org/app", mergeRequestIid: 3, title: "修复", headSha: "h", createdAt: "" };
    expect(previewTargetLabel(target, PROJECT_SCOPE)).toBe("!3 · 修复");
    expect(previewTargetLabel({ ...target, title: null }, { kind: "system" })).toBe("org/app !3");
    expect(previewCountsText({ counts: { ignored: 2, generatedByV3: 1, reviewed: 20 }, files: Array(23) })).toBe("忽略 2 · V3 生成 1 · 照常整理 20 · 共 23 个文件");
  });
});

describe("IgnoreRulesEditor", () => {
  const render = (props: Partial<Parameters<typeof IgnoreRulesEditor>[0]> = {}) => {
    const base = settings();
    return renderToStaticMarkup(createElement(IgnoreRulesEditor, {
      settings: base,
      scope: PROJECT_SCOPE,
      draft: base.rules,
      disabled: false,
      adding: false,
      setAdding: () => undefined,
      onChange: () => undefined,
      ...props,
    }));
  };

  it("edits the layer's own rules and offers to cancel each inherited one, grouped by source", () => {
    const html = render();
    expect(html).toContain("本项目");
    expect(html).toContain('value="mock/**"');
    expect(html).toContain('value="假数据"');
    expect(html).toContain("群组 org/team");
    expect(html).toContain("翻译生成");
    expect(html).toContain("二进制文件");
    expect(html.match(/在本层取消/g)).toHaveLength(3);
    expect(html).toContain("＋ 新增规则");
  });

  it("shows a cancelled inherited rule as such, both in the layer and on the inherited row", () => {
    const draft = [glob("mock/**"), glob("docs/en/**", "off")];
    const html = render({ draft });
    expect(html).toContain("取消：<s class=\"mono\">docs/en/**</s>（来自 群组 org/team）");
    expect(html).toContain("撤销取消");
    expect(html).toContain("已在本层取消");
    expect(html).toContain("本层取消 1 条");
    expect(html.match(/在本层取消<\/button>/g)).toHaveLength(2);
  });

  it("is read-only for a reader of the system layer: no inputs, no actions", () => {
    const html = render({ scope: { kind: "system" }, settings: settings({ scope: { layer: "system" }, inherited: [], readOnly: true }) });
    expect(html).toContain("只读");
    expect(html).not.toContain("<input");
    expect(html).not.toContain("新增规则");
    expect(html).not.toContain("删除");
  });

  it("says when the layer has no rules yet", () => {
    expect(render({ draft: [], settings: settings({ rules: [], inherited: [] }) })).toContain("还没有规则");
  });

  it("the add form offers globs and file types", () => {
    const html = renderToStaticMarkup(createElement(AddIgnoreRuleForm, { rules: [], onAdd: () => undefined, onCancel: () => undefined }));
    expect(html).toContain("新增忽略规则");
    expect(html).toContain("路径 glob");
    expect(html).toContain("文件类型");
    expect(html).toContain("添加规则");
  });
});

describe("IgnoreRulesPreviewResult", () => {
  const preview: ReviewViewIgnoreRulePreview = {
    target: { viewId: "v", projectId: 7, projectPath: "org/team/app", mergeRequestIid: 3, title: null, headSha: "h", createdAt: "" },
    files: [
      { fileId: "f1", path: "api/gen/x.ts", change: "modified", binary: false, additions: 120, deletions: 4, generatedByV3: false, ignoredBy: { rule: "glob:api/gen/**", source: { layer: "group", groupPath: "org" }, note: "接口生成" } },
      { fileId: "f2", path: "catalog.generated.yaml", change: "modified", binary: false, additions: 9, deletions: 2, generatedByV3: true, ignoredBy: null },
      { fileId: "f3", path: "src/a.ts", change: "modified", binary: false, additions: 3, deletions: 1, generatedByV3: false, ignoredBy: null },
    ],
    counts: { ignored: 1, generatedByV3: 1, reviewed: 1 },
  };

  it("lists ignored files with their rule, V3's own generated files, and folds the rest", () => {
    const html = renderToStaticMarkup(createElement(IgnoreRulesPreviewResult, { preview, scope: PROJECT_SCOPE }));
    expect(html).toContain("忽略 1 · V3 生成 1 · 照常整理 1 · 共 3 个文件");
    expect(html).toContain("api/gen/x.ts");
    expect(html).toContain("api/gen/**");
    expect(html).toContain("（来自 群组 org）");
    expect(html).toContain("接口生成");
    expect(html).toContain("+120 −4");
    expect(html).toContain("V3 · 生成文件");
    expect(html).toContain("<summary>其余 1 个文件照常交给 agent 整理</summary>");
  });
});

describe("ignore rule API client", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("addresses each layer, keeping a project's path query last", () => {
    expect(reviewViewIgnoreRulesPath({ kind: "system" })).toBe("/api/system/review-view/ignore-rules");
    expect(reviewViewIgnoreRulesPath({ kind: "group", groupPath: "org/team" })).toBe("/api/groups/org%2Fteam/review-view/ignore-rules");
    expect(reviewViewIgnoreRulesPath(PROJECT_SCOPE)).toBe("/api/projects/7/review-view/ignore-rules?path=org%2Fteam%2Fapp");
  });

  it("saves the whole table, lists preview targets per scope and previews the draft", async () => {
    const calls: Array<[string, RequestInit | undefined]> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      calls.push([url, init]);
      return new Response(JSON.stringify(url.includes("preview-targets") ? [] : {}), { status: 200, headers: { "content-type": "application/json" } });
    }));
    await saveReviewViewIgnoreRules({ kind: "group", groupPath: "org" }, [glob("gen/**")]);
    await fetchIgnoreRulePreviewTargets({ kind: "group", groupPath: "org/team" });
    await fetchIgnoreRulePreviewTargets(PROJECT_SCOPE);
    await previewReviewViewIgnoreRules(PROJECT_SCOPE, "view-1", [glob("gen/**")]);
    expect(calls[0]![0]).toBe("/api/groups/org/review-view/ignore-rules");
    expect(JSON.parse(String(calls[0]![1]!.body))).toEqual({ rules: [glob("gen/**")] });
    expect(calls[1]![0]).toBe("/api/review-view/ignore-rules/preview-targets?layer=group&groupPath=org%2Fteam");
    expect(calls[2]![0]).toBe("/api/review-view/ignore-rules/preview-targets?layer=project&projectId=7");
    expect(JSON.parse(String(calls[3]![1]!.body))).toEqual({
      viewId: "view-1",
      scope: { layer: "project", projectId: 7, path: "org/team/app" },
      rules: [glob("gen/**")],
    });
  });
});
