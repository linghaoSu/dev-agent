import { describe, expect, it } from "vitest";
import type { DiffFile, NormalizedUnit, ReviewViewI18nSnapshot } from "../packages/shared/src/index.ts";

import {
  activeI18nLocale,
  inlineBadgeDisplay,
  occurrencesByLine,
  overviewMissingGroups,
} from "../apps/web/src/views/review/i18n.ts";

const SAMPLE_SNAPSHOT: ReviewViewI18nSnapshot = {
  frameworks: ["vue-i18n"],
  configSource: "auto",
  locales: ["zh-CN", "en-US"],
  defaultLocale: "zh-CN",
  localeFiles: [
    { locale: "zh-CN", path: "src/locales/zh-CN.json", format: "json" },
    { locale: "en-US", path: "src/locales/en-US.json", format: "json" },
  ],
  keys: {
    "common.save": {
      key: "common.save",
      status: "complete",
      translations: {
        "zh-CN": { value: "保存", path: "src/locales/zh-CN.json", line: 3 },
        "en-US": { value: "Save", path: "src/locales/en-US.json", line: 3 },
      },
      missingLocales: [],
      inAddedLine: false,
    },
    "common.submit": {
      key: "common.submit",
      status: "partial",
      translations: {
        "zh-CN": { value: "提交", path: "src/locales/zh-CN.json", line: 4 },
        "en-US": null,
      },
      missingLocales: ["en-US"],
      inAddedLine: true,
    },
    "common.missing": {
      key: "common.missing",
      status: "missing",
      translations: { "zh-CN": null, "en-US": null },
      missingLocales: ["zh-CN", "en-US"],
      inAddedLine: true,
    },
  },
  occurrencesByFile: {
    f1: [
      { fileId: "f1", line: 10, side: "new", col: 5, endCol: 25, key: "common.save", callee: "$t", added: false },
      { fileId: "f1", line: 11, side: "new", col: 5, endCol: 27, key: "common.submit", callee: "$t", added: true },
      { fileId: "f1", line: 12, side: "new", col: 5, endCol: 28, key: "common.missing", callee: "$t", added: true },
    ],
  },
  localeParityGaps: [],
  stats: {
    totalKeys: 3,
    completeKeys: 1,
    partialKeys: 1,
    missingKeys: 1,
    dynamicKeys: 0,
    addedMissingKeys: 2,
  },
};

describe("review-view frontend i18n helpers", () => {
  it("picks preferred locale when available and falls back to defaultLocale", () => {
    expect(activeI18nLocale(SAMPLE_SNAPSHOT, "en-US")).toBe("en-US");
    expect(activeI18nLocale(SAMPLE_SNAPSHOT, "fr-FR")).toBe("zh-CN");
    expect(activeI18nLocale(SAMPLE_SNAPSHOT, null)).toBe("zh-CN");
  });

  it("formats inline badge labels for complete, partial, missing, and dynamic occurrences", () => {
    const occs = SAMPLE_SNAPSHOT.occurrencesByFile.f1!;
    expect(inlineBadgeDisplay(occs[0]!, SAMPLE_SNAPSHOT.keys["common.save"], "zh-CN")).toEqual({
      status: "complete",
      label: "保存",
    });
    expect(inlineBadgeDisplay(occs[1]!, SAMPLE_SNAPSHOT.keys["common.submit"], "zh-CN")).toEqual({
      status: "partial",
      label: "提交",
      missingBadge: "缺 en-US",
    });
    expect(inlineBadgeDisplay(occs[2]!, SAMPLE_SNAPSHOT.keys["common.missing"], "zh-CN")).toEqual({
      status: "missing",
      label: "缺失翻译",
    });
    expect(
      inlineBadgeDisplay(
        { ...occs[0]!, key: "status.${s}", dynamic: true },
        undefined,
        "zh-CN",
      ),
    ).toEqual({
      status: "dynamic",
      label: "动态 Key",
    });
  });

  it("groups occurrences by line and summarizes missing items for overview", () => {
    const byLine = occurrencesByLine(SAMPLE_SNAPSHOT, "f1", "new");
    expect(byLine.size).toBe(3);

    const files: DiffFile[] = [
      {
        fileId: "f1",
        oldPath: "src/App.vue",
        newPath: "src/App.vue",
        change: "modified",
        binary: false,
        generated: false,
        additions: 2,
        deletions: 0,
        truncated: false,
        oldLineCount: 10,
        newLineCount: 12,
        hunks: [{ hunkId: "f1.h1", oldStart: 10, oldLines: 1, newStart: 10, newLines: 3, header: "" }],
      },
    ];
    const unitByHunk = new Map<string, NormalizedUnit>([
      ["f1.h1", { unitId: "u1" } as NormalizedUnit],
    ]);

    const groups = overviewMissingGroups(SAMPLE_SNAPSHOT, files, unitByHunk);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.items.map((i) => i.entry.key)).toEqual(["common.missing", "common.submit"]);
    expect(groups[0]!.items[0]!.unitId).toBe("u1");
  });
});
