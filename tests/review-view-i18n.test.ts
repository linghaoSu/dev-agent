import { describe, expect, it } from "vitest";
import type { DiffSnapshot } from "../packages/shared/src/index.ts";

import {
  detectI18nFrameworks,
  discoverLocaleFiles,
  isLikelyLocaleCode,
  orderLocales,
  parseI18nAllySettings,
} from "../apps/server/src/modules/review-view/i18n-config.ts";
import { extractI18nOccurrences } from "../apps/server/src/modules/review-view/i18n-extract.ts";
import {
  parseJsonLocale,
  parseTsJsLocale,
  parseVueI18nBlocks,
  parseYamlLocale,
} from "../apps/server/src/modules/review-view/i18n-parser.ts";
import { computeReviewViewI18n, type ReviewViewI18nReader } from "../apps/server/src/modules/review-view/i18n.ts";

describe("review-view i18n-config", () => {
  it("parses JSONC .vscode/settings.json i18n-ally settings", () => {
    const raw = `{
      // inline comment
      "i18n-ally.localesPaths": ["src/locales", "packages/ui/lang"],
      "i18n-ally.keystyle": "nested",
      "i18n-ally.displayLanguage": "zh-CN",
      "i18n-ally.ignoredLocales": ["fr"], /* trailing comma */
    }`;
    const settings = parseI18nAllySettings(raw);
    expect(settings).toEqual({
      localesPaths: ["src/locales", "packages/ui/lang"],
      keystyle: "nested",
      displayLanguage: "zh-CN",
      ignoredLocales: ["fr"],
    });
  });

  it("detects frameworks from package.json", () => {
    expect(
      detectI18nFrameworks(JSON.stringify({ dependencies: { "vue-i18n": "^9.0.0", i18next: "^23.0.0" } })),
    ).toEqual(["vue-i18n", "i18next"]);
    expect(
      detectI18nFrameworks(JSON.stringify({ devDependencies: { "react-intl": "^6.0.0" } })),
    ).toEqual(["react-intl"]);
  });

  it("distinguishes locale codes from common helper filenames", () => {
    expect(isLikelyLocaleCode("zh-CN")).toBe(true);
    expect(isLikelyLocaleCode("zh_CN")).toBe(true);
    expect(isLikelyLocaleCode("en")).toBe(true);
    expect(isLikelyLocaleCode("ja")).toBe(true);
    expect(isLikelyLocaleCode("index")).toBe(false);
    expect(isLikelyLocaleCode("types")).toBe(false);
    expect(isLikelyLocaleCode("utils")).toBe(false);
  });

  it("discovers both flat and namespaced locale files and skips barrel index when siblings exist", () => {
    const paths = [
      "src/locales/zh-CN/index.ts",
      "src/locales/zh-CN/common.json",
      "src/locales/zh-CN/auth.json",
      "src/locales/en-US/common.json",
      "src/locales/en-US/auth.json",
      "src/locales/types.ts",
      "src/components/Button.vue",
    ];
    const discovered = discoverLocaleFiles(paths, { changedPaths: new Set(["src/locales/zh-CN/common.json"]) });
    expect(discovered).toEqual([
      { locale: "en-US", path: "src/locales/en-US/auth.json", namespace: "auth", format: "json" },
      { locale: "en-US", path: "src/locales/en-US/common.json", namespace: "common", format: "json" },
      { locale: "zh-CN", path: "src/locales/zh-CN/auth.json", namespace: "auth", format: "json" },
      { locale: "zh-CN", path: "src/locales/zh-CN/common.json", namespace: "common", format: "json", changedInDiff: true },
    ]);
  });

  it("orders locales with preferred display language first", () => {
    expect(orderLocales(["ja", "en-US", "zh-CN"])).toEqual({
      locales: ["zh-CN", "en-US", "ja"],
      defaultLocale: "zh-CN",
    });
    expect(orderLocales(["ja", "en-US", "zh-CN"], { displayLanguage: "en-US" })).toEqual({
      locales: ["en-US", "ja", "zh-CN"],
      defaultLocale: "en-US",
    });
  });
});

describe("review-view i18n-parser", () => {
  it("parses nested JSON with line numbers", () => {
    const content = [
      "{",
      '  "common": {',
      '    "save": "保存",',
      '    "cancel": "取消"',
      "  }",
      "}",
    ].join("\n");
    const map = parseJsonLocale(content, { filePath: "src/locales/zh-CN.json" });
    expect(map.get("common.save")).toEqual({ value: "保存", line: 3, path: "src/locales/zh-CN.json" });
    expect(map.get("common.cancel")).toEqual({ value: "取消", line: 4, path: "src/locales/zh-CN.json" });
  });

  it("parses YAML locale files", () => {
    const content = ["common:", "  save: Save", "  cancel: Cancel"].join("\n");
    const map = parseYamlLocale(content, { filePath: "locales/en.yml" });
    expect(map.get("common.save")?.value).toBe("Save");
    expect(map.get("common.cancel")?.line).toBe(3);
  });

  it("statically parses TS/JS default exports with relative imports without executing code", () => {
    const indexTs = [
      "import common from './common';",
      "const extra = { greeting: '你好' } as const;",
      "export default {",
      "  common,",
      "  ...extra,",
      "  title: '审批视图',",
      "} as const;",
    ].join("\n");
    const commonTs = "export default { save: '保存', cancel: '取消' };";
    const map = parseTsJsLocale(indexTs, {
      filePath: "src/locales/zh-CN.ts",
      resolveImport: (specifier) =>
        specifier === "./common" ? { path: "src/locales/common.ts", content: commonTs } : undefined,
    });
    expect(map.get("common.save")?.value).toBe("保存");
    expect(map.get("greeting")?.value).toBe("你好");
    expect(map.get("title")).toEqual({ value: "审批视图", line: 6, path: "src/locales/zh-CN.ts" });
  });

  it("parses Vue SFC <i18n> blocks", () => {
    const vue = [
      "<template><div>{{ t('hello') }}</div></template>",
      '<i18n lang="json">',
      '{ "zh-CN": { "hello": "你好" }, "en-US": { "hello": "Hello" } }',
      "</i18n>",
    ].join("\n");
    const blocks = parseVueI18nBlocks(vue, "src/App.vue");
    expect(blocks.get("zh-CN")?.get("hello")?.value).toBe("你好");
    expect(blocks.get("en-US")?.get("hello")?.value).toBe("Hello");
  });
});

describe("review-view i18n-extract", () => {
  it("extracts Vue template & script usages and skips comments", () => {
    const vue = [
      "<template>",
      "  <!-- $t('commented.out') -->",
      "  <button>{{ $t('common.save') }}</button>",
      '  <i18n-t keypath="common.detail" />',
      "</template>",
      "<script setup lang=\"ts\">",
      "import { useI18n } from 'vue-i18n';",
      "const { t } = useI18n();",
      "const label = t('common.cancel');",
      "const dyn = t(`status.${code}`);",
      "</script>",
    ].join("\n");
    const usages = extractI18nOccurrences(vue, "src/Form.vue", { hasRepoLocales: true });
    expect(usages.map((u) => ({ line: u.line, key: u.key, callee: u.callee, dynamic: u.dynamic }))).toEqual([
      { line: 3, key: "common.save", callee: "$t", dynamic: undefined },
      { line: 4, key: "common.detail", callee: "<i18n-t>", dynamic: undefined },
      { line: 9, key: "common.cancel", callee: "t", dynamic: undefined },
      { line: 10, key: "status.${code}", callee: "t", dynamic: true },
    ]);
  });

  it("extracts TSX useTranslation namespace, Trans, and FormattedMessage usages", () => {
    const tsx = [
      "import { useTranslation, Trans } from 'react-i18next';",
      "export function Panel() {",
      "  const { t } = useTranslation('auth');",
      "  return (",
      "    <div>",
      "      <span>{t('login.title')}</span>",
      "      <span>{t('common:ok')}</span>",
      '      <Trans i18nKey="login.hint" />',
      "    </div>",
      "  );",
      "}",
    ].join("\n");
    const usages = extractI18nOccurrences(tsx, "src/Panel.tsx", { hasRepoLocales: true });
    expect(usages.map((u) => ({ line: u.line, key: u.key, namespace: u.namespace, callee: u.callee }))).toEqual([
      { line: 6, key: "login.title", namespace: "auth", callee: "t" },
      { line: 7, key: "ok", namespace: "common", callee: "t" },
      { line: 8, key: "login.hint", namespace: "auth", callee: "<Trans>" },
    ]);
  });
});

describe("computeReviewViewI18n end-to-end", () => {
  it("resolves complete, partial, missing keys and locale file parity gaps", async () => {
    const headFiles: Record<string, string> = {
      "package.json": JSON.stringify({ dependencies: { "vue-i18n": "^9.0.0" } }),
      "src/locales/zh-CN.json": JSON.stringify({
        common: { save: "保存", submit: "提交", extraOnlyZh: "仅中文新增" },
      }, null, 2),
      "src/locales/en-US.json": JSON.stringify({
        common: { save: "Save" },
      }, null, 2),
      "src/App.vue": [
        "<template>",
        "  <div>",
        "    <button>{{ $t('common.save') }}</button>",
        "    <button>{{ $t('common.submit') }}</button>",
        "    <button>{{ $t('common.nonexistent') }}</button>",
        "  </div>",
        "</template>",
      ].join("\n"),
    };
    const baseFiles: Record<string, string> = {
      "src/locales/zh-CN.json": JSON.stringify({ common: { save: "保存" } }, null, 2),
      "src/locales/en-US.json": JSON.stringify({ common: { save: "Save" } }, null, 2),
      "src/App.vue": "<template><div><button>{{ $t('common.save') }}</button></div></template>",
    };

    const reader: ReviewViewI18nReader = {
      listFiles: async () => Object.keys(headFiles),
      readFile: async (sha, p) => (sha === "head" ? headFiles[p] : baseFiles[p]),
    };

    const diff: DiffSnapshot = {
      baseSha: "base",
      startSha: "base",
      headSha: "head",
      truncated: false,
      files: [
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
          oldLineCount: 1,
          newLineCount: 7,
          hunks: [
            {
              hunkId: "f1.h1",
              oldStart: 1,
              oldLines: 1,
              newStart: 3,
              newLines: 3,
              header: "",
              lines: [
                { kind: "context", oldLine: 1, newLine: 3, text: "    <button>{{ $t('common.save') }}</button>" },
                { kind: "add", newLine: 4, text: "    <button>{{ $t('common.submit') }}</button>" },
                { kind: "add", newLine: 5, text: "    <button>{{ $t('common.nonexistent') }}</button>" },
              ],
            },
          ],
        },
        {
          fileId: "f2",
          oldPath: "src/locales/zh-CN.json",
          newPath: "src/locales/zh-CN.json",
          change: "modified",
          binary: false,
          generated: false,
          additions: 2,
          deletions: 0,
          truncated: false,
          oldLineCount: 5,
          newLineCount: 7,
          hunks: [],
        },
      ],
    };

    const snapshot = await computeReviewViewI18n({
      cwd: "/tmp/unused",
      baseSha: "base",
      headSha: "head",
      diff,
      reader,
    });

    expect(snapshot).toBeDefined();
    expect(snapshot!.frameworks).toEqual(["vue-i18n"]);
    expect(snapshot!.defaultLocale).toBe("zh-CN");
    expect(snapshot!.keys["common.save"]?.status).toBe("complete");
    expect(snapshot!.keys["common.submit"]?.status).toBe("partial");
    expect(snapshot!.keys["common.submit"]?.missingLocales).toEqual(["en-US"]);
    expect(snapshot!.keys["common.nonexistent"]?.status).toBe("missing");
    expect(snapshot!.stats).toEqual({
      totalKeys: 3,
      completeKeys: 1,
      partialKeys: 1,
      missingKeys: 1,
      dynamicKeys: 0,
      addedMissingKeys: 2,
    });
    expect(snapshot!.localeParityGaps.map((g) => g.key)).toContain("common.extraOnlyZh");
  });
});
