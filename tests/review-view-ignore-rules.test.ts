import { describe, expect, it } from "vitest";

import type { DiffFile, ReviewViewIgnoreRule } from "../packages/shared/src/index.ts";

import { needsBatching } from "../apps/server/src/modules/review-view/batch.ts";
import { applyIgnoreRules, diffManifestOf, matchIgnoreRule, parseUnifiedDiff } from "../apps/server/src/modules/review-view/diff.ts";
import { hasOnlyGeneratedHunks } from "../apps/server/src/modules/review-view/normalize.ts";
import { reviewViewCodeSize } from "../apps/server/src/modules/review-view/readability.ts";
import {
  describeIgnoreRule,
  ignoreRuleId,
  IgnoreRuleValidationError,
  mergeIgnoreRules,
  parseIgnoreRules,
  storedIgnoreRules,
} from "../apps/server/src/modules/review-view/ignore-rules.ts";

/**
 * review-view-design §18.2: ignore rules — validation (§18.2.1), the
 * three-layer merge (§18.2.2), and matching at prepare (§18.2.3), where a
 * matching file becomes generated and never reaches the agent.
 */

const glob = (pattern: string, action: ReviewViewIgnoreRule["action"] = "ignore", note?: string): ReviewViewIgnoreRule => ({
  match: { kind: "glob", pattern },
  action,
  ...(note ? { note } : {}),
});

const file = (path: string, extra: Partial<DiffFile> = {}): DiffFile => ({
  fileId: "f1",
  oldPath: path,
  newPath: path,
  change: "modified",
  binary: false,
  generated: false,
  additions: 1,
  deletions: 0,
  hunks: [],
  truncated: false,
  oldLineCount: 1,
  newLineCount: 2,
  ...extra,
});

describe("parseIgnoreRules (§18.2.1)", () => {
  it("accepts globs, file types and notes, trimmed", () => {
    expect(parseIgnoreRules([
      { match: { kind: "glob", pattern: " src/gen/** " }, action: "ignore", note: " 接口生成 " },
      { match: { kind: "type", type: "binary" }, action: "ignore" },
      { match: { kind: "glob", pattern: "dist/**" }, action: "off" },
    ], { allowOff: true })).toEqual([
      { match: { kind: "glob", pattern: "src/gen/**" }, action: "ignore", note: "接口生成" },
      { match: { kind: "type", type: "binary" }, action: "ignore" },
      { match: { kind: "glob", pattern: "dist/**" }, action: "off" },
    ]);
  });

  it.each([
    ["not an array", { rules: [] }, "rules 必须是数组"],
    ["a directory pattern", [glob("gen/")], "以 / 结尾"],
    ["an empty pattern", [glob("  ")], "不能为空"],
    ["a pattern no regex can express", [glob("[z-a]")], "无法解析"],
    ["an unknown action", [{ match: { kind: "glob", pattern: "a" }, action: "human" }], "action 必须是"],
    ["a tier instead of an action", [{ match: { kind: "glob", pattern: "a" }, tier: "static" }], "不支持的字段：tier"],
    ["an unknown type", [{ match: { kind: "type", type: "modified" }, action: "ignore" }], "改动类型必须是"],
    ["an unknown kind", [{ match: { kind: "regex", pattern: "a" }, action: "ignore" }], "glob 或 type"],
    ["a duplicate identity", [glob("a/**"), glob("a/**", "off")], "第 2 条规则与本层前面的规则重复：a/**"],
    ["a long note", [glob("a", "ignore", "说".repeat(81))], "不能超过 80 个字"],
    ["too many rules", Array.from({ length: 51 }, (_, index) => glob(`p${index}`)), "至多 50 条"],
  ])("rejects %s", (_name, raw, message) => {
    expect(() => parseIgnoreRules(raw, { allowOff: true })).toThrow(IgnoreRuleValidationError);
    expect(() => parseIgnoreRules(raw, { allowOff: true })).toThrow(message);
  });

  it("refuses off where there is nothing above to cancel (the system layer)", () => {
    expect(() => parseIgnoreRules([glob("a", "off")], { allowOff: false })).toThrow("action 必须是 ignore 之一");
  });

  it("reads a never-saved layer as empty, and drops a bad stored entry instead of failing", () => {
    expect(storedIgnoreRules(null, { allowOff: true })).toEqual([]);
    const dropped: string[] = [];
    expect(storedIgnoreRules([glob("a"), glob(""), glob("a", "off"), glob("[z-a]")], { allowOff: true }, (message) => dropped.push(message))).toEqual([glob("a")]);
    expect(dropped).toHaveLength(3);
  });

  it("a glob no regex can express matches nothing instead of throwing (also for .gitattributes and generated globs)", () => {
    expect(matchIgnoreRule(file("z"), mergeIgnoreRules({ system: [glob("[z-a]")], groups: [] }))).toBeUndefined();
  });

  it("names a rule by its identity, kind included", () => {
    expect(ignoreRuleId({ kind: "glob", pattern: "src/gen/**" })).toBe("glob:src/gen/**");
    expect(ignoreRuleId({ kind: "type", type: "lockfile" })).toBe("type:lockfile");
    expect(describeIgnoreRule({ kind: "type", type: "binary" })).toBe("二进制文件");
  });
});

describe("mergeIgnoreRules (§18.2.2)", () => {
  const ids = (rules: ReturnType<typeof mergeIgnoreRules>) => rules.map((rule) => `${rule.id}@${rule.source.layer}`);

  it("system layer only, and nothing at all when no layer saved rules", () => {
    expect(mergeIgnoreRules({ system: [], groups: [] })).toEqual([]);
    expect(mergeIgnoreRules({ system: [glob("dist/**", "ignore", "构建产物")], groups: [] })).toEqual([
      { id: "glob:dist/**", match: { kind: "glob", pattern: "dist/**" }, note: "构建产物", source: { layer: "system" } },
    ]);
  });

  it("group layer: its rules first; one with a system rule's identity takes its place", () => {
    const merged = mergeIgnoreRules({ system: [glob("dist/**"), glob("gen/**")], groups: [{ groupPath: "org", rules: [glob("api/gen/**"), glob("gen/**", "ignore", "组里说明")] }] });
    expect(ids(merged)).toEqual(["glob:api/gen/**@group", "glob:gen/**@group", "glob:dist/**@system"]);
    expect(merged[1]).toMatchObject({ note: "组里说明", source: { layer: "group", groupPath: "org" } });
  });

  it("nested groups: the nearer group overrides the farther one", () => {
    const merged = mergeIgnoreRules({
      system: [],
      groups: [
        { groupPath: "org/team", rules: [glob("ui/gen/**", "ignore", "近")] },
        { groupPath: "org", rules: [glob("ui/gen/**", "ignore", "远"), glob("scripts/gen/**")] },
        { groupPath: "unset", rules: [] },
      ],
    });
    expect(ids(merged)).toEqual(["glob:ui/gen/**@group", "glob:scripts/gen/**@group"]);
    expect(merged[0]).toMatchObject({ note: "近", source: { groupPath: "org/team" } });
  });

  it("project layer: overrides groups and the system, and comes first", () => {
    const merged = mergeIgnoreRules({
      system: [glob("dist/**")],
      groups: [{ groupPath: "org", rules: [glob("docs/api/**")] }],
      project: { projectId: 7, rules: [glob("docs/api/**", "ignore", "项目"), glob("mock/**")] },
    });
    expect(ids(merged)).toEqual(["glob:docs/api/**@project", "glob:mock/**@project", "glob:dist/**@system"]);
  });

  it("off cancels the same rule above it and is itself removed, at any layer; a lower layer can bring it back", () => {
    expect(ids(mergeIgnoreRules({
      system: [glob("dist/**"), glob("gen/**")],
      groups: [{ groupPath: "org", rules: [glob("gen/**", "off")] }],
      project: { projectId: 7, rules: [glob("dist/**", "off")] },
    }))).toEqual([]);
    expect(ids(mergeIgnoreRules({
      system: [glob("gen/**")],
      groups: [{ groupPath: "org", rules: [glob("gen/**", "off")] }],
      project: { projectId: 7, rules: [glob("gen/**")] },
    }))).toEqual(["glob:gen/**@project"]);
  });

  it("a glob and a file type never share an identity", () => {
    expect(ids(mergeIgnoreRules({
      system: [{ match: { kind: "type", type: "binary" }, action: "ignore" }],
      groups: [],
      project: { projectId: 1, rules: [glob("binary", "off")] },
    }))).toEqual(["type:binary@system"]);
  });
});

describe("matchIgnoreRule (§18.2.1)", () => {
  const rules = (...items: ReviewViewIgnoreRule[]) => mergeIgnoreRules({ system: items, groups: [] });

  it.each([
    ["src/gen/api.ts", "src/gen/**", true],
    ["src/gen/deep/x.ts", "src/gen/**", true],
    ["a/b/schema.generated.ts", "*.generated.ts", true],
    ["src/general.ts", "src/gen/**", false],
    ["other/src/gen/x.ts", "src/gen/**", false],
  ])("%s with %s → %s", (path, pattern, matched) => {
    expect(matchIgnoreRule(file(path), rules(glob(pattern))) !== undefined).toBe(matched);
  });

  it("file types: change kinds, binary files, and V3's lock files", () => {
    const all = rules(...(["added", "deleted", "renamed", "binary", "lockfile"] as const).map((type) => ({ match: { kind: "type" as const, type }, action: "ignore" as const })));
    expect(matchIgnoreRule(file("a.ts", { change: "added", oldPath: null }), all)?.id).toBe("type:added");
    expect(matchIgnoreRule(file("a.ts", { change: "deleted", newPath: null }), all)?.id).toBe("type:deleted");
    expect(matchIgnoreRule(file("b.ts", { change: "renamed", oldPath: "a.ts" }), all)?.id).toBe("type:renamed");
    expect(matchIgnoreRule(file("logo.png", { binary: true }), all)?.id).toBe("type:binary");
    expect(matchIgnoreRule(file("web/yarn.lock"), all)?.id).toBe("type:lockfile");
    expect(matchIgnoreRule(file("a.ts"), all)).toBeUndefined();
  });

  it("a deleted or renamed file matches on its old path too", () => {
    expect(matchIgnoreRule(file("src/a.ts", { change: "renamed", oldPath: "gen/a.ts" }), rules(glob("gen/**")))?.id).toBe("glob:gen/**");
    expect(matchIgnoreRule(file("gen/a.ts", { change: "deleted", newPath: null }), rules(glob("gen/**")))?.id).toBe("glob:gen/**");
  });
});

describe("ignore rules at prepare (§18.2.3)", () => {
  const raw = (paths: string[]) => paths.flatMap((path) => [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    "@@ -1 +1,3 @@",
    "-old",
    "+new",
    "+more",
    "+lines",
  ]).join("\n") + "\n";
  const refs = { baseSha: "base", startSha: "base", headSha: "head" };
  const ignoreRules = mergeIgnoreRules({ system: [], groups: [{ groupPath: "org", rules: [glob("src/gen/**", "ignore", "接口生成")] }] });
  const snapshot = parseUnifiedDiff(raw(["pnpm-lock.yaml", "src/app.ts", "src/gen/api.ts", "src/gen/types.ts"]), refs, { ignoreRules });
  const byPath = (path: string) => snapshot.files.find((item) => item.newPath === path)!;

  it("makes matching files generated and records the rule; V3's own verdicts stay unmarked", () => {
    expect(byPath("src/gen/api.ts")).toMatchObject({ generated: true, ignoredBy: { rule: "glob:src/gen/**", source: { layer: "group", groupPath: "org" } } });
    expect(byPath("pnpm-lock.yaml").generated).toBe(true);
    expect(byPath("pnpm-lock.yaml").ignoredBy).toBeUndefined();
    expect(byPath("src/app.ts")).toMatchObject({ generated: false });
    expect(byPath("src/app.ts").ignoredBy).toBeUndefined();
  });

  it("ignored files leave the agent's manifest and the size the layout and batching are decided on", () => {
    expect(diffManifestOf(snapshot).files.map((item) => item.newPath)).toEqual(["src/app.ts"]);
    expect(reviewViewCodeSize(snapshot)).toMatchObject({ changedLines: 4, hunks: 1 });
    expect(needsBatching(snapshot, { maxChangedLines: 4, maxFiles: 1 })).toBe(false);
    const plain = parseUnifiedDiff(raw(["pnpm-lock.yaml", "src/app.ts", "src/gen/api.ts", "src/gen/types.ts"]), refs);
    expect(needsBatching(plain, { maxChangedLines: 4, maxFiles: 1 })).toBe(true);
  });

  it("an MR of ignored files only goes the generated-only way (no agent run)", () => {
    expect(hasOnlyGeneratedHunks(parseUnifiedDiff(raw(["src/gen/api.ts", "yarn.lock"]), refs, { ignoreRules }))).toBe(true);
  });

  it("without rules nothing is marked", () => {
    const plain = parseUnifiedDiff(raw(["src/gen/api.ts"]), refs);
    expect(plain.files[0]).toMatchObject({ generated: false });
    expect(plain.files[0]!.ignoredBy).toBeUndefined();
  });

  it("re-applying replaces earlier marks", () => {
    const files = structuredClone(snapshot.files);
    for (const item of files) if (item.ignoredBy) { item.generated = false; }
    applyIgnoreRules(files, []);
    expect(files.some((item) => item.ignoredBy)).toBe(false);
  });
});
