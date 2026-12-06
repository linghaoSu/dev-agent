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
import { ProjectsView } from "./src/views/ProjectsView.tsx";
import { ProjectProfileView } from "./src/views/profile/ProjectProfileView.tsx";

const reads = [];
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
  const profile = /^\/api\/projects\/(123|456)\/profile$/.exec(url.pathname);
  if (profile) return Promise.resolve(Response.json({
    projectId: Number(profile[1]), projectPath: "sample/" + (profile[1] === "123" ? "frontend/" : "backend/") + "project-" + profile[1],
    settings: DEFAULT_PROFILE_SETTINGS, rules: [], role: "developer",
  }));
  if (url.pathname === "/api/preferences/effective") return Promise.resolve(Response.json(preference));
  if (url.pathname === "/api/token-usage") {
    const id = url.searchParams.get("projectId");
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
  if (url.pathname === "/api/task-groups") {
    const project = url.searchParams.get("project");
    const kind = url.searchParams.get("kind");
    const objects = {
      issue: { key: "issue-18", iid: 18, title: "Queue design", latestTask: { id: "issue-run", status: "COMPLETED" } },
      mr: { key: "mr-25", iid: 25, title: "Queue implementation", latestTask: { id: "mr-run", status: "COMPLETED" } },
    };
    return Promise.resolve(Response.json({ groups: project === "123" && objects[kind] ? [objects[kind]] : [] }));
  }
  return Promise.resolve(Response.json({ error: "Fixture endpoint unavailable" }, { status: 404 }));
};
createRoot(document.getElementById("fixture")).render(<BrowserRouter>
  <Link to="/profile/456/usage">Other project usage</Link>
  <Routes>
    <Route path="/profile/*" element={<ProjectProfileView />} />
    <Route path="/projects" element={<ProjectsView />} />
    <Route path="/tasks" element={<h1>任务队列</h1>} />
  </Routes>
</BrowserRouter>);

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
  await waitFor(() => summary()?.textContent.includes("test-default") && document.body.textContent.includes("37"), "Direct project usage did not load");
  const first = summary();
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
  await waitFor(() => summary()?.textContent.includes("sample/backend/project-456") && document.body.textContent.includes("59"), "Second project usage did not load");
  const scoped = !summary().textContent.includes("sample/frontend/project-123");
  projectTab("概览").click();
  await waitFor(() => document.body.textContent.includes("这个项目还没有 Issue 任务。")
    && document.body.textContent.includes("这个项目还没有合并请求任务。"), "Empty project did not show both empty states");
  const empty = !document.body.textContent.includes("Queue design") && !document.body.textContent.includes("Queue implementation");
  summary().querySelector('a[href="/projects"]').click();
  const catalogLink = () => document.querySelector('.project-tree a[href="/profile/123"]');
  await waitFor(() => catalogLink(), "Grouped project directory did not load");
  const catalog = catalogLink().closest("details").querySelector("summary").textContent === "frontend";
  catalogLink().click();
  await waitFor(() => location.pathname === "/profile/123" && summary()?.textContent.includes("sample/frontend/project-123"), "Catalog project link did not open the matching project");
  const destinations = [];
  for (const title of ["Queue design", "Queue implementation"]) {
    const objectLink = () => [...document.querySelectorAll(".pp-mini a")].find((link) => link.textContent.includes(title));
    await waitFor(() => objectLink(), title + " was not listed for the selected project");
    objectLink().click();
    await waitFor(() => location.pathname === "/tasks" && document.body.textContent.includes("任务队列"), title + " did not open the task queue route");
    const query = new URLSearchParams(location.search);
    destinations.push([query.get("project"), query.get("task")]);
    if (title === "Queue design") history.back();
  }
  await fetch("/receipt", { method: "POST", body: JSON.stringify({
    tabs, scoped, empty, catalog, destinations, source: first.textContent.includes("群组 sample"), reads,
  }) });
} catch (error) {
  await fetch("/receipt", { method: "POST", body: JSON.stringify({ error: String(error) }) });
}
`;

it.skipIf(!chrome)("keeps project context across tabs and opens the matching issue and merge request tasks", async () => {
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
      scoped: true, empty: true, catalog: true, destinations: [["123", "issue-run"], ["123", "mr-run"]],
      source: true, reads: [["usage", "123"], ["connection", [123]], ["usage", "123"], ["usage", "456"]],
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
