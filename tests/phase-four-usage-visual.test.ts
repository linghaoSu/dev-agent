import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";

import { expect, it } from "vitest";

import { DEFAULT_PROFILE_SETTINGS } from "../packages/shared/src/index.ts";
import { captureConsoleVisual, consoleVisualChromeArgs } from "./helpers/console-visual-capture.ts";

const chrome = process.env.WEBTTY_TEST_CHROMIUM;
const visual = process.env.CONSOLE_VISUAL_ARTIFACTS;
const webRoot = path.resolve("apps/web");
const scenarios = [
  { name: "global-default-desktop", route: "/dashboard", width: 1440, height: 900 },
  { name: "global-range-desktop", route: "/dashboard", width: 1440, height: 900 },
  { name: "global-range-narrow", route: "/dashboard", width: 390, height: 844 },
  { name: "project-default-desktop", route: "/profile/42/usage", width: 1440, height: 900 },
  { name: "project-range-desktop", route: "/profile/42/usage", width: 1440, height: 900 },
  { name: "project-range-narrow", route: "/profile/42/usage", width: 390, height: 844 },
  { name: "project-empty-narrow", route: "/profile/42/usage", width: 390, height: 844 },
  { name: "project-error-narrow", route: "/profile/42/usage", width: 390, height: 844 },
  { name: "project-breakdown-narrow", route: "/profile/42/usage", width: 390, height: 844 },
  { name: "project-top-tasks-narrow", route: "/profile/42/usage", width: 390, height: 844 },
  { name: "project-unpriced-desktop", route: "/profile/42/usage", width: 1440, height: 900 },
  { name: "project-partial-narrow", route: "/profile/42/usage", width: 390, height: 844 },
  { name: "global-long-range-desktop", route: "/dashboard", width: 1440, height: 900 },
] as const;

const checkNarrowFilter = `(() => {
  const filter = document.querySelector(".token-range-filter");
  const heading = filter?.querySelector(".token-range-heading h1")?.getBoundingClientRect();
  const presets = filter?.querySelector(".token-custom-presets")?.getBoundingClientRect();
  const fields = [...(filter?.querySelectorAll(".token-custom-range input, .token-custom-range button") ?? [])]
    .map((field) => field.getBoundingClientRect());
  const bounds = filter?.getBoundingClientRect();
  const viewport = document.documentElement.clientWidth;
  return innerWidth === 390 && document.documentElement.scrollWidth <= viewport + 1 && bounds && heading && presets
    && bounds.left >= 0 && bounds.right <= viewport + 1 && filter.scrollWidth <= filter.clientWidth + 1
    && Math.abs(presets.top - heading.top) <= 1 && presets.left > heading.right
    && fields.length === 3 && fields.every((field) => Math.abs(field.bottom - fields[0].bottom) <= 1);
})()`;

const checkNarrowTrend = `(() => {
  const scroller = document.querySelector(".token-trend-data .token-trend-table");
  const cost = scroller?.querySelector("tbody tr td:last-child");
  if (!scroller || !cost) return "Expanded trend table or cost cell did not render";
  const before = scroller.scrollLeft;
  scroller.focus({ preventScroll: true });
  scroller.scrollLeft = scroller.scrollWidth;
  const after = scroller.scrollLeft;
  const cell = cost.getBoundingClientRect();
  const frame = scroller.getBoundingClientRect();
  const style = getComputedStyle(scroller);
  const inFrame = cell.left >= frame.left - 1 && cell.right <= frame.right + 1;
  if (inFrame && ${checkNarrowFilter} && document.activeElement === scroller
      && (scroller.scrollWidth <= scroller.clientWidth + 1 || after > before)) return true;
  return JSON.stringify({ before, after, cost: cost.textContent, cellLeft: cell.left, cellRight: cell.right,
    frameLeft: frame.left, frameRight: frame.right, clientWidth: scroller.clientWidth, scrollWidth: scroller.scrollWidth,
    overflowX: style.overflowX, documentWidth: document.documentElement.scrollWidth, viewport: innerWidth });
})()`;

const actor = {
  user: { id: 2, username: "alice", name: "Alice", scopes: ["api"], accessTokenExpiresAt: "2027-01-01T00:00:00Z" },
  docsUrl: "", canWrite: true, canManageArtifacts: false, canManageAgentAuth: false, skillRegistryEnabled: true,
};
const total = (tokens: number) => ({
  totalTokens: tokens, inputTokens: Math.round(tokens * 0.7), outputTokens: Math.round(tokens * 0.3), cachedInputTokens: 0,
});
const counts = {
  taskCount: 23, completed: 16, failed: 3, cancelled: 0, superseded: 0, active: 4,
  successRate: 16 / 19, avgDurationMs: 172000, durationSamples: 19,
};
const trend = Array.from({ length: 7 }, (_, index) => ({
  date: `2026-12-0${index + 1}`, total: total([423250, 623800, 0, 850300, 456820, 762980, 140680][index]!),
  estimatedCostUsd: [1.02, 1.64, 0, 2.31, 0.9, 2.38, 0.3][index], unpricedTokens: 0, taskCount: 3,
})).filter((point) => point.total.totalTokens > 0);
const projectPath = "sample/frontend/fe-agent";
const topTasks = [
  { taskId: "fixture-task-205", projectPath, projectId: 42, reference: "!205", title: "修复空数据时的列宽抖动",
    agent: "codex", model: "gpt-5.3-codex", status: "COMPLETED", ...total(850300), estimatedCostUsd: 2.31, unpricedTokens: 0 },
  { taskId: "fixture-task-042", projectPath, projectId: 42, reference: "#42", title: "记录评审回写失败时的操作指引",
    agent: "codex", model: "gpt-5.3-codex", status: "COMPLETED", ...total(762980), estimatedCostUsd: 2.38, unpricedTokens: 0 },
];
const breakdown = {
  model: [{ key: "gpt-5.3-codex", ...total(3458830), estimatedCostUsd: 9.62, unpricedTokens: 0, taskCount: 23 }],
  agent: [{ key: "codex", ...total(3458830), estimatedCostUsd: 9.62, unpricedTokens: 0, taskCount: 23 }],
  actor: [{ key: "alice", ...total(3458830), estimatedCostUsd: 9.62, unpricedTokens: 0, taskCount: 23 }],
  project: [{ key: projectPath, ...total(3458830), estimatedCostUsd: 9.62, unpricedTokens: 0, taskCount: 23 }],
};
const period = {
  startAt: "2026-12-01T00:00:00+08:00", total: total(3458830), estimatedCostUsd: 9.62, unpricedTokens: 0,
  projects: [{ projectPath, ...total(3458830) }], breakdowns: breakdown,
};

function pricingRange(from: string) {
  const partial = from.startsWith("2026-08");
  const usage = { ...total(30_000), estimatedCostUsd: partial ? 1.25 : undefined, unpricedTokens: partial ? 10_000 : 30_000 };
  const row = { key: "fixture-model", ...usage, taskCount: 1 };
  return {
    timeZone: "Asia/Shanghai",
    period: { ...period, total: total(30_000), estimatedCostUsd: usage.estimatedCostUsd, unpricedTokens: usage.unpricedTokens,
      breakdowns: { model: [row], agent: [{ ...row, key: "codex" }], actor: [], project: [] } },
    operations: { range: counts },
    daily: [{ date: from, total: total(30_000), estimatedCostUsd: usage.estimatedCostUsd, unpricedTokens: usage.unpricedTokens, taskCount: 1 }],
    byTrigger: [{ ...row, key: "ISSUE_PLAN" }],
    topTasks: [{ ...topTasks[0], ...usage, model: "fixture-model" }],
  };
}

function fixtureApi(url: URL): unknown {
  switch (url.pathname) {
    case "/api/auth/gitlab/me": return actor;
    case "/api/task-groups": return { groups: [], total: 0, limit: 25, offset: 0 };
    case "/api/approvals": return { plans: [], approvals: [] };
    case "/api/project-stars": return { projectIds: [42] };
    case "/api/projects/42/profile": return {
      projectId: 42, projectPath, settings: DEFAULT_PROFILE_SETTINGS, rules: [], role: "maintainer",
    };
    case "/api/preferences/effective": return {
      defaultAgent: { value: "codex", source: { scopeKind: "system" } },
      perAgent: { codex: { model: { value: "gpt-5.3-codex", source: { scopeKind: "system" } } } },
      chain: [], layeredPreferenceEffective: true,
    };
    case "/api/token-usage":
      const from = url.searchParams.get("from");
      if (from) {
        if (from.startsWith("2026-08") || from.startsWith("2026-09")) return pricingRange(from);
        const empty = from.startsWith("2026-10");
        return empty ? {
          timeZone: "Asia/Shanghai",
          period: { ...period, total: total(0), estimatedCostUsd: undefined, projects: [], breakdowns: { model: [], agent: [], actor: [], project: [] } },
          operations: { range: { ...counts, taskCount: 0, completed: 0, failed: 0, active: 0, durationSamples: 0, successRate: undefined } },
          daily: [], byTrigger: [], topTasks: [],
        } : {
          timeZone: "Asia/Shanghai", period, operations: { range: counts }, daily: trend,
          byTrigger: [{ key: "ISSUE_PLAN", ...period.total, estimatedCostUsd: 9.62, unpricedTokens: 0, taskCount: 23 }], topTasks,
        };
      }
      return {
        generatedAt: "2026-12-10T06:00:00Z", timeZone: "Asia/Shanghai",
        periods: { day: period, week: period, month: period }, daily: trend,
        operations: { snapshot: { pending: 1, running: 2 }, periods: { day: counts, week: counts, month: counts },
          triggers: [], agents: [], statuses: [], daily: [] },
      };
    default: return undefined;
  }
}

const browserScript = String.raw`
const scenario = new URLSearchParams(location.search).get("visual");
const find = (selector) => document.querySelector(selector);
async function waitFor(check, description) {
  const deadline = performance.now() + 12000;
  while (!check()) {
    if (performance.now() >= deadline) throw new Error(description);
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }
}
async function selectDates(from, to) {
  const date = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
  for (const [field, value] of [["from", from], ["to", to]]) {
    const input = find('.token-custom-range input[name="' + field + '"]');
    date.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }
  await new Promise((resolve) => requestAnimationFrame(resolve));
  find(".token-custom-range button[type=submit]").click();
}
(async () => {
  try {
    await waitFor(() => find(".token-custom-range"), "Usage filter did not render");
    await waitFor(() => find('.token-custom-presets [aria-pressed="true"]')?.textContent.includes("30"), "Default 30-day report did not render");
    if (!scenario.includes("default")) {
      const from = scenario.includes("empty") ? "2026-10-01" : scenario.includes("long") ? "2026-01-01" :
        scenario.includes("unpriced") ? "2026-09-01" : scenario.includes("partial") ? "2026-08-01" : "2026-12-01";
      const to = scenario.includes("long") ? "2026-12-31" : from.slice(0, 8) + (scenario.includes("empty") ? "02" : "07");
      await selectDates(from, to);
      await waitFor(() => document.body.textContent.includes(from + " 至 " + to), "Selected range did not render");
      if (scenario.includes("error")) {
        await selectDates("2026-12-08", "2026-12-07");
        await waitFor(() => find("[role=alert]")?.textContent.includes("结束日期"), "Invalid range did not render");
      }
      if (scenario.includes("breakdown")) {
        const select = find(".token-custom-range-dimension select");
        select.value = "model";
        select.dispatchEvent(new Event("change", { bubbles: true }));
        await waitFor(() => find(".token-range-result .token-breakdown-card .token-rows")?.textContent.includes("gpt-5.3-codex")
          && find(".token-range-result .token-breakdown-card .token-rows")?.textContent.includes("23 个任务"), "Model breakdown counts did not render");

      }
    }
    if (scenario.includes("empty")) {
      await waitFor(() => find(".token-range-empty"), "Usage empty card did not render");
    } else {
      await waitFor(() => find(".token-trend-panel canvas"), "Usage trend chart did not render");
    }
    if (scenario.includes("unpriced") || scenario.includes("partial")) {
      const partial = scenario.includes("partial");
      const label = partial ? "部分估算" : "价格不可用";
      const summary = [...document.querySelectorAll(".token-range-kpis .token-kpi-card")]
        .find((card) => card.querySelector("span")?.textContent === "估算成本");
      await waitFor(() => summary?.textContent.includes(label), "Range cost summary lacks the pricing state");
      if (partial ? !summary.textContent.includes("$1.25") : summary.textContent.includes("$0")) {
        throw new Error("Wrong range cost amount");
      }
      await waitFor(() => find(".token-range-task-list")?.textContent.includes(label), "Top task lacks the pricing state");
      find(".token-trend-data summary").click();
      const rows = document.querySelectorAll(".token-trend-data tbody tr");
      if (!rows[0]?.lastElementChild?.textContent.includes(label) || !/^\$0\.0+$/.test(rows[1]?.lastElementChild?.textContent ?? "")) {
        throw new Error("Expanded trend must distinguish unpriced usage from zero usage");
      }
      const legend = find(".token-trend-panel .token-legend").textContent;
      if (legend.includes("右轴") !== partial) throw new Error("Cost series should appear only when an estimate exists");
    }
    if (scenario.includes("top-tasks")) {
      await waitFor(() => find(".token-range-task-list")?.textContent.includes("修复空数据时的列宽抖动")
        && find(".token-range-task-list")?.textContent.includes("850,300 Token")
        && find(".token-range-task-list")?.textContent.includes("$2.31"), "Usage task title, token count, or cost did not render");
    }
    if (scenario.includes("long")) {
      const points = [...document.querySelectorAll(".token-trend-data tbody th")].map((row) => row.textContent);
      if (points.length > 40 || !points[0]?.startsWith("2026-01-01") || !points.at(-1)?.endsWith("2026-12-31")) {
        throw new Error("Chart did not preserve endpoints in bounded buckets");
      }
    }
    await document.fonts.ready;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await fetch("/visual-receipt", { method: "POST", body: JSON.stringify({ scenario }) });
  } catch (error) {
    await fetch("/visual-receipt", { method: "POST", body: JSON.stringify({ scenario, error: String(error) }) });
  }
})();
`;

it.skipIf(!chrome || !visual)("captures the actual usage pages in CI with synthetic responses", async () => {
  // Use the app's actual Vite entry, router, components and processed CSS.
  const { createServer: createViteServer } = await import(path.resolve(webRoot, "node_modules/vite/dist/node/index.js"));
  const vite = await createViteServer({
    root: webRoot,
    server: { middlewareMode: true, hmr: false, watch: null },
    appType: "custom",
  });
  const html = (await readFile(path.join(webRoot, "index.html"), "utf8"))
    .replace("</body>", '<script defer src="/visual-fixture.js"></script></body>');
  let receive: ((value: unknown) => void) | undefined;
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname.startsWith("/api/")) {
      const fixture = fixtureApi(url);
      response.writeHead(fixture === undefined ? 404 : 200, { "content-type": "application/json" })
        .end(JSON.stringify(fixture ?? { message: "Endpoint not used by usage fixture" }));
    } else if (url.pathname === "/visual-receipt" && request.method === "POST") {
      let body = "";
      for await (const chunk of request) body += chunk;
      receive?.(JSON.parse(body));
      response.writeHead(204).end();
    } else if (url.pathname === "/visual-fixture.js") {
      response.writeHead(200, { "content-type": "application/javascript" }).end(browserScript);
    } else if (url.pathname === "/dashboard" || url.pathname === "/profile/42/usage") {
      response.writeHead(200, { "content-type": "text/html" }).end(await vite.transformIndexHtml(url.pathname, html));
    } else {
      vite.middlewares(request, response);
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No browser fixture socket");
  const origin = `http://127.0.0.1:${address.port}`;
  try {
    for (const { name, route, width, height } of scenarios) {
      const profile = await mkdtemp(path.join(os.tmpdir(), "phase-four-usage-"));
      const receipt = new Promise<unknown>((resolve) => { receive = resolve; });
      const child = spawn(chrome!, ["--headless", "--no-sandbox", "--disable-dev-shm-usage",
        ...consoleVisualChromeArgs, `--window-size=${width},${height}`, `--user-data-dir=${profile}`,
        `${origin}${route}?visual=${name}`], { stdio: "ignore" });
      const closed = once(child, "close");
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        expect(await Promise.race([
          receipt,
          closed.then(() => { throw new Error(`Chromium exited before ${name}`); }),
          new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`No receipt for ${name}`)), 30_000); }),
        ])).toEqual({ scenario: name });
        await captureConsoleVisual(profile, origin, "usage", `${name}.png`, undefined, { width, height });
        if (name.includes("unpriced") || name.includes("partial")) {
          await captureConsoleVisual(profile, origin, "usage", `${name}-pricing-summary.png`, undefined, { width, height, scrollTo: ".token-range-kpis" });
          await captureConsoleVisual(profile, origin, "usage", `${name}-pricing-trend.png`, undefined, {
            width, height, scrollTo: ".token-trend-data", ...(width === 390 ? { check: checkNarrowTrend } : {}),
          });
        }
        if (width === 390) {
          await captureConsoleVisual(profile, origin, "usage", `${name}-full-page.png`, undefined, {
            width, height, fullPage: true, check: checkNarrowFilter,
          });
          if (name === "global-range-narrow" || name === "project-range-narrow") {
            await captureConsoleVisual(profile, origin, "usage", `${name}-filter.png`, undefined, {
              width, height, scrollTo: ".token-range-filter", check: checkNarrowFilter,
            });
          }
          await captureConsoleVisual(profile, origin, "usage", `${name}-scrolled.png`, undefined, {
            width, height, scrollTo: name.includes("top-tasks") ? ".token-range-result .token-top-tasks"
              : name.includes("breakdown") ? ".token-range-result .token-trend-panel" : ".token-range-filter",
          });
        }
      } finally {
        clearTimeout(timer);
        child.kill();
        await closed.catch(() => undefined);
        await rm(profile, { force: true, recursive: true, maxRetries: 5 });
      }
    }
  } finally {
    await vite.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 180_000);
