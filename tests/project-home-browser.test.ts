import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

const require = createRequire(import.meta.url);
const esbuild = createRequire(require.resolve("../apps/web/node_modules/vite/package.json"))("esbuild") as {
  build(options: Record<string, unknown>): Promise<{ outputFiles: Array<{ text: string }> }>;
};
const chrome = process.env.WEBTTY_TEST_CHROMIUM;

const fixture = String.raw`
import { createRoot } from "react-dom/client";
import { BrowserRouter, Link, Route, Routes } from "react-router-dom";
import { DEFAULT_PROFILE_SETTINGS } from "@ci-agent/shared";
import { TokenUsageRangeView } from "./src/views/TokenUsageDashboardView.tsx";
import { ProjectsView } from "./src/views/ProjectsView.tsx";
import { ProjectProfileView } from "./src/views/profile/ProjectProfileView.tsx";
import { ProjectStarsContext, useProjectStars } from "./src/use-project-stars.ts";

const reads = [];
const defaultRangeProjects = new Set();
const stars = new Set();
const networkFetch = window.fetch.bind(window);
const source = { scopeKind: "group", scopeRef: "sample" };
const preference = {
  defaultAgent: { value: "codex", source },
  perAgent: { codex: { model: { value: "test-default", source } } },
  chain: [source], layeredPreferenceEffective: true,
};
window.fetch = (input, options) => {
  const url = new URL(input, location.origin);
  if (!url.pathname.startsWith("/api/")) return networkFetch(input, options);
  if (url.pathname === "/api/project-stars") return Promise.resolve(Response.json({ projectIds: [...stars] }));
  if (url.pathname === "/api/project-stars/123" && options.method === "PUT") {
    if (JSON.parse(options.body).starred) stars.add(123); else stars.delete(123);
    return Promise.resolve(new Response(null, { status: 204 }));
  }
  const profile = /^\/api\/projects\/(123|456)\/profile$/.exec(url.pathname);
  if (profile) return Promise.resolve(Response.json({
    projectId: Number(profile[1]), projectPath: "sample/" + (profile[1] === "123" ? "frontend/" : "backend/") + "project-" + profile[1],
    settings: DEFAULT_PROFILE_SETTINGS, rules: [], role: "developer",
  }));
  if (url.pathname === "/api/preferences/effective") return Promise.resolve(Response.json(preference));
  if (url.pathname === "/api/token-usage") {
    const id = url.searchParams.get("projectId");
    const from = url.searchParams.get("from");
    if (from) {
      const custom = from === "2026-11-18";
      if (custom) reads.push(["usage-range", id, from, url.searchParams.get("to")]);
      else if (id) defaultRangeProjects.add(id);
      const count = custom ? 19 : id === "123" ? 37 : 59;
      return Promise.resolve(Response.json({
        period: { total: { totalTokens: count }, breakdowns: { model: [], agent: [], actor: [], project: id ? [] : [
          { key: "old/project-456", projectId: 456, totalTokens: count },
        ] } },
        operations: { range: { taskCount: 2, completed: 1, failed: 1, cancelled: 0, superseded: 0, successRate: 0.5 } },
        byTrigger: [{ key: "ISSUE_PLAN", totalTokens: count }], daily: [], topTasks: [],
      }));
    }
    reads.push(["usage", id]);
    const total = { totalTokens: id === "123" ? 37 : 59, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };
    return Promise.resolve(Response.json({ periods: { day: { total }, week: { total }, month: { total } } }));
  }
  if (url.pathname === "/api/gitlab/projects/connect-status") {
    reads.push(["connection", JSON.parse(options.body).projectIds]);
    return Promise.resolve(Response.json({ projects: [{ id: 123, status: "configured", missing: [], botAccessLevel: 30 }] }));
  }
  if (url.pathname === "/api/profile/integrated") return Promise.resolve(Response.json({
    projects: [
      { projectId: 123, path: "sample/frontend/project-123" },
      { projectId: 456, path: "sample/backend/project-456" },
    ],
  }));
  if (url.pathname === "/api/task-groups") return Promise.resolve(Response.json({ groups: [] }));
  return Promise.resolve(Response.json({ error: "Fixture endpoint unavailable" }, { status: 404 }));
};
function Fixture() {
  const state = useProjectStars(42);
  return <ProjectStarsContext.Provider value={state}><BrowserRouter>
  <Link to="/profile/456/usage">Other project usage</Link>
  <Link to="/dashboard">Global usage</Link>
  <Routes><Route path="/profile/*" element={<ProjectProfileView />} /><Route path="/projects" element={<ProjectsView />} />
  <Route path="/dashboard" element={<TokenUsageRangeView>{null}</TokenUsageRangeView>} /></Routes>
  </BrowserRouter></ProjectStarsContext.Provider>;
}
createRoot(document.getElementById("fixture")).render(<Fixture />);

const summary = () => document.querySelector(".project-summary");
const projectTab = (label) => [...document.querySelectorAll('nav[aria-label="项目主页"] a')].find((item) => item.textContent === label);
async function waitFor(check, description) {
  const deadline = performance.now() + 5000;
  while (!check()) {
    if (performance.now() >= deadline) throw new Error(description);
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }
}

try {
  await waitFor(() => summary()?.textContent.includes("test-default") && document.querySelector('[aria-label="区间用量"]')?.textContent.includes("37"), "Direct project usage did not load");
  async function selectDates() {
    const dateInputs = [...document.querySelectorAll('.token-custom-range input[type="date"]')];
    const setDate = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    for (const [input, date] of dateInputs.map((input, index) => [input, ["2026-11-18", "2026-11-21"][index]])) {
      setDate.call(input, date);
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
    }
    await new Promise((resolve) => requestAnimationFrame(resolve));
    document.querySelector('.token-custom-range button[type="submit"]').click();
  }
  await selectDates();
  await waitFor(() => document.querySelector('[aria-label="区间用量"]')?.textContent.includes("50.0%")
    && document.querySelector('.token-custom-range + [role="status"]').textContent.includes("2026-11-18 至 2026-11-21"), "Project range summary did not load");
  const hasRange = document.querySelector('.token-custom-range + [role="status"]').textContent.includes("2026-11-18 至 2026-11-21");
  const first = summary();
  const pressed = (container) => container.querySelector(".project-star").getAttribute("aria-pressed");
  await waitFor(() => !first.querySelector(".project-star").disabled, "Project header star did not load");
  first.querySelector(".project-star").click();
  await waitFor(() => pressed(first) === "true", "Project detail could not add a star");
  const tabs = [];
  for (const [tab, path, content] of [
    ["项目约定", "/rules", "还没有规则"], ["设置", "/settings", "运行偏好"],
    ["接入", "/connection", "已配置"], ["概览", "", "评审偏好"], ["用量", "/usage", "37"],
  ]) {
    projectTab(tab).click();
    await waitFor(() => location.pathname === "/profile/123" + path && document.body.textContent.includes(content), tab + " did not load");
    tabs.push([path, summary() === first && first.textContent.includes("sample/frontend/project-123")]);
  }
  document.querySelector('a[href="/profile/456/usage"]').click();
  await waitFor(() => summary()?.textContent.includes("sample/backend/project-456")
    && document.querySelector('[aria-label="区间用量"]')?.textContent.includes("59"), "Second project usage did not load");
  const scoped = !summary().textContent.includes("sample/frontend/project-123");
  summary().querySelector('a[href="/projects"]').click();
  const catalogLink = () => document.querySelector('.project-tree a[href="/profile/123"]');
  await waitFor(() => catalogLink(), "Grouped project directory did not load");
  const catalog = catalogLink().closest("details").querySelector("summary").textContent === "frontend";
  const catalogRow = catalogLink().closest("li");
  const catalogSharedStar = pressed(catalogRow) === "true";
  catalogRow.querySelector(".project-star").click();
  await waitFor(() => pressed(catalogRow) === "false", "Project list could not remove a star");
  catalogLink().click();
  await waitFor(() => location.pathname === "/profile/123" && summary()?.textContent.includes("sample/frontend/project-123"), "Catalog project link did not open the matching project");
  const starRemoved = pressed(summary()) === "false";
  document.querySelector('a[href="/dashboard"]').click();
  await waitFor(() => document.querySelector(".token-project-usage-link"), "No global project link");
  await selectDates();
  await waitFor(() => document.querySelector(".token-project-usage-link")?.href.includes("from=2026-11-18"), "Project link did not retain the applied dates");
  document.querySelector(".token-project-usage-link").click();
  await waitFor(() => summary()?.textContent.includes("sample/backend/project-456")
    && document.querySelector('.token-custom-range + [role="status"]')?.textContent.includes("2026-11-18 至 2026-11-21"), "Linked project/date range did not load");
  const linkedProject = location.pathname + location.search;
  const linkReads = reads.splice(5).sort();
  await fetch("/receipt", { method: "POST", body: JSON.stringify({
    tabs, scoped, catalog, defaultRangeProjects: [...defaultRangeProjects].sort(), hasRange, catalogSharedStar, starRemoved, linkedProject, linkReads, source: first.textContent.includes("群组 sample"), reads,
  }) });
} catch (error) {
  await fetch("/receipt", { method: "POST", body: JSON.stringify({ error: String(error) }) });
}
`;

it.skipIf(!chrome)("keeps the selected project summary across five tabs and deep-linked usage", async () => {
  const bundle = await esbuild.build({
    bundle: true, write: false, jsx: "automatic", platform: "browser", format: "esm",
    define: { "import.meta.env.DEV": "false" }, alias: { "@": path.resolve("apps/web/src") },
    stdin: { contents: fixture, loader: "tsx", resolveDir: path.resolve("apps/web") },
  });
  let report!: (value: unknown) => void;
  const receipt = new Promise<unknown>((resolve) => { report = resolve; });
  const server = createServer(async (request, response) => {
    if (request.url === "/fixture.js") {
      response.writeHead(200, { "content-type": "application/javascript" }).end(bundle.outputFiles[0]!.text);
    } else if (request.url === "/receipt" && request.method === "POST") {
      let body = "";
      for await (const chunk of request) body += chunk;
      report(JSON.parse(body));
      response.writeHead(204).end();
    } else {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
        .end('<!doctype html><main id="fixture"></main><script type="module" src="/fixture.js"></script>');
    }
  });
  const profile = await mkdtemp(path.join(os.tmpdir(), "project-home-chromium-"));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No project browser fixture socket");
  const child = spawn(chrome!, ["--headless", "--no-sandbox", "--disable-dev-shm-usage",
    `--user-data-dir=${profile}`, `http://127.0.0.1:${address.port}/profile/123/usage`], { stdio: "ignore" });
  const closed = once(child, "close");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    expect(await Promise.race([
      receipt,
      closed.then(([code]) => { throw new Error(`Chromium exited early (${code})`); }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("No project-home browser receipt")), 22_000); }),
    ])).toEqual({
      tabs: [["/rules", true], ["/settings", true], ["/connection", true], ["", true], ["/usage", true]],
      scoped: true, catalog: true, defaultRangeProjects: ["123", "456"], hasRange: true, catalogSharedStar: true, starRemoved: true, linkedProject: "/profile/456/usage?from=2026-11-18&to=2026-11-21", source: true,
      reads: [["usage", "123"], ["usage-range", "123", "2026-11-18", "2026-11-21"], ["connection", [123]], ["usage", "123"], ["usage", "456"]],
      linkReads: [["usage", "456"], ["usage-range", null, "2026-11-18", "2026-11-21"],
        ["usage-range", "456", "2026-11-18", "2026-11-21"]],
    });
  } finally {
    clearTimeout(timer);
    child.kill();
    await closed.catch(() => undefined);
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 30_000);
