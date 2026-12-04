import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

import { isTestPath, pathStem, type AbsorbedUnit } from "../packages/shared/src/index.ts";
import { AbsorbedUnits } from "../apps/web/src/views/review/UnitPanel.tsx";
import { devReviewView } from "../apps/web/src/views/review/dev-fixture.ts";

/**
 * docs/design/review-view-design.md §18.13.9 on the console side: which paths
 * count as tests (V21 and the unit page's「测试」divider share it), file-name
 * stems, and the「并入了 N 个原单元」line.
 */

const require = createRequire(import.meta.url);
const { createElement } = require("../apps/web/node_modules/react/index.js") as {
  createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => unknown;
};
const { renderToStaticMarkup } = require("../apps/web/node_modules/react-dom/server.node.js") as {
  renderToStaticMarkup: (element: unknown) => string;
};

describe("test paths and stems (§18.13.9)", () => {
  it("knows test files and fixtures by path alone", () => {
    for (const path of ["src/a.test.ts", "src/a.spec.tsx", "pkg/form/options_test.go", "tests/test_parse.py", "app/parse_test.py", "src/__tests__/a.ts", "tests/e2e/flow.e2e.ts", "test/a.js", "internal/x/testdata/in.json", "spec/a_spec.rb", "src/fixtures/a.json"]) {
      expect([path, isTestPath(path)]).toEqual([path, true]);
    }
    for (const path of ["src/latest.ts", "src/contest/a.ts", "docs/testing.md", "src/attest.go", "src/a.ts"]) {
      expect([path, isTestPath(path)]).toEqual([path, false]);
    }
  });

  it("strips test markers and extensions from the file name", () => {
    expect(["src/revoke.test.ts", "src/revoke.ts", "x/revoke_test.go", "x/revoke.go", "t/test_revoke.py", "src/Revoke.spec.tsx"].map(pathStem)).toEqual(["revoke", "revoke", "revoke", "revoke", "revoke", "revoke"]);
  });
});

describe("unit page:「并入了 N 个原单元」", () => {
  it("lists each merged unit with its kind, hunk count and summary, collapsed by default", () => {
    const absorbed: AbsorbedUnit[] = [
      { unitId: "u5", title: "撤销用例", kind: "test", hunkIds: ["f4.h1"], summary: "覆盖撤销后的 404。" },
      { unitId: "u7", title: "路由注册新的处理函数", kind: "serve", hunkIds: ["f1.h3", "f1.h4"], summary: "" },
    ];
    const html = renderToStaticMarkup(createElement(AbsorbedUnits, { absorbed }));
    expect(html).toContain("并入了 2 个原单元");
    expect(html).not.toContain("<details open");
    expect(html).toContain("原单元『撤销用例』");
    expect(html).toContain("：覆盖撤销后的 404。");
    expect(html).toContain(">测试<");
    expect(html).toContain(">接线<");
    expect(html).toContain("（2 个 hunk）");
  });

  it("the dev sample sample-coarser has u5 folded into u1", () => {
    const content = devReviewView("sample-coarser").content!;
    expect(content.units.map((unit) => unit.unitId)).not.toContain("u5");
    expect(content.units.find((unit) => unit.unitId === "u1")!.absorbed?.[0]).toMatchObject({ unitId: "u5", kind: "test" });
  });
});
