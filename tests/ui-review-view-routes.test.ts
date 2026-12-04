import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import type { ReviewViewRouteTable } from "../packages/shared/src/index.ts";
import { hasRoutes, RoutesOverviewSection, RouteTablePage } from "../apps/web/src/views/review/RouteTableViews.tsx";
import { resolveRoute, routesSearch } from "../apps/web/src/views/review/navigation.ts";

// React lives in the web workspace only (see ui-review-view-hover.test.ts).
const require = createRequire(import.meta.url);
const { createElement } = require("../apps/web/node_modules/react/index.js") as {
  createElement: (type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]) => unknown;
};
const { renderToStaticMarkup } = require("../apps/web/node_modules/react-dom/server.node.js") as { renderToStaticMarkup: (element: unknown) => string };
const { MemoryRouter } = require("../apps/web/node_modules/react-router-dom/dist/main.js") as { MemoryRouter: unknown };

/** §18.5 ④: the ordered sample's real table (the dev sample's fixture). */
const table = JSON.parse(readFileSync(new URL("../apps/web/src/views/review/fixtures/routes-sample.json", import.meta.url), "utf8")) as ReviewViewRouteTable;
const env = { projectUrl: "https://gitlab.example/demo/sample-console", headSha: table.headSha, depth: "explained", numbers: new Map([["g1.u3", 4]]) };

function render(element: unknown, url = "/reviews/x"): string {
  return renderToStaticMarkup(createElement(MemoryRouter, { initialEntries: [url] }, element));
}

describe("route and permission table (§18.5 ④)", () => {
  it("routes ?view=routes, with a key, to the table page", () => {
    expect(resolveRoute(new URLSearchParams("view=routes&key=demoSymbol4"))).toEqual({ view: "routes" });
    expect(routesSearch({ key: "demoSymbol4", depth: "explained" })).toBe("?view=routes&key=demoSymbol4&depth=explained");
  });

  it("shows the overview section only with an index and routes", () => {
    expect(hasRoutes(table)).toBe(true);
    expect(hasRoutes(undefined)).toBe(false);
    expect(hasRoutes({ ...table, status: "unavailable" })).toBe(false);
    expect(hasRoutes({ ...table, vue: [], http: [] })).toBe(false);
  });

  it("sums up the changed routes, the keys and who reads them on the overview", () => {
    const html = render(createElement(RoutesOverviewSection, { table, env }));
    expect(html).toContain("路由与权限");
    expect(html).toMatch(/本次改动涉及路由<\/dt><dd>47<span> \/ 152 条/);
    expect(html).toContain("查看路由与权限表 →");
    // demoSymbol114: declared in 32 routes, read by the guard's helpers, used in the guard component.
    expect(html).toMatch(/demoSymbol114<\/button>\s*在 32 条路由里声明，由 .*demoSymbol179.* 读取/);
    expect(html).toContain("demoSymbol180");
    // A changed route links to its unit, numbered.
    expect(html).toContain("4 Synthetic text 6");
  });

  it("lists the changed routes first, with inherited permissions marked, and the key drawer from ?key=", () => {
    const html = render(createElement(RouteTablePage, { table, env }), "/reviews/x?view=routes&key=demoSymbol114");
    expect(html).toContain("只看本次改动 47");
    expect(html).toContain("全部 152 条");
    expect(html).toContain("继承自上级路由");
    expect(html).toContain('aria-label="权限键 demoSymbol114"');
    expect(html).toContain("demoSymbol180");
    expect(html.match(/role="row" tabindex="0"/g)).toHaveLength(47);
  });

  it("says why there is no table, and marks inferred guards as inferred", () => {
    const none = render(createElement(RouteTablePage, { table: { ...table, status: "unavailable", reason: "这个版本没有代码索引", vue: [], http: [], permissionKeys: [] }, env }));
    expect(none).toContain("这个版本没有代码索引");
    const http = render(
      createElement(RouteTablePage, {
        table: {
          ...table,
          vue: [],
          permissionKeys: [],
          http: [{
            id: "a", framework: "fastify", method: "GET", path: "/api/tasks/:id", at: { path: "src/app.ts", line: 10 },
            hooks: [{ hook: "preValidation", scope: "global", at: { path: "src/app.ts", line: 3 } }],
            guards: [{ name: "taskFor", via: "requireUser", reason: "name" }],
          }],
        },
        env,
      }),
    );
    expect(http).toContain("疑似鉴权是静态推断，不是结论。");
    expect(http).toContain(">推断</span>");
    expect(http).toContain(">全局</span>");
  });
});
