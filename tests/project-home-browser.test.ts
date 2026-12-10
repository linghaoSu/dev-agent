import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { captureConsoleVisual, consoleVisualChromeArgs } from "./helpers/console-visual-capture.ts";

const require = createRequire(import.meta.url);
const esbuild = createRequire(require.resolve("../apps/web/node_modules/vite/package.json"))("esbuild") as {
  build(options: Record<string, unknown>): Promise<{ outputFiles: Array<{ text: string }> }>;
};
const chrome = process.env.WEBTTY_TEST_CHROMIUM;

const fixture = String.raw`
import { createRoot } from "react-dom/client";
import { BrowserRouter, Link } from "react-router-dom";
import { DEFAULT_PROFILE_SETTINGS } from "@ci-agent/shared";
import { App } from "./src/App.tsx";

const reads = [];
const repositoryRequests = [];
const stars = new Set();
const networkFetch = window.fetch.bind(window);
const projectPaths = {
  123: "ndx/frontend-engineering/vue-cli-plugins/fe-agent",
  456: "infra/platform/gateway",
};
const source = { scopeKind: "group", scopeRef: "ndx/frontend-engineering" };
const since = "2026-10-25T00:00:00.000Z";
const reviewDecision = { enabled: false, source: { layer: "system", mode: "default_off" } };
const reviewSettings = { scope: "project", projectId: 123, systemMode: "default_off", mode: "inherit",
  deploymentEnabled: true, operatorDisabled: false, effective: reviewDecision, inherited: reviewDecision,
  lock: null, updatedAt: null, updatedByUserId: null };
const objects = {
  issue: { key: "issue:123:42", iid: 42, title: "记录评审回写失败时的操作指引", latestTask: { id: "issue-42", status: "COMPLETED" } },
  mr: { key: "mr:123:205", iid: 205, title: "fix(table): 修复空数据时的列宽抖动", latestTask: { id: "mr-205", status: "COMPLETED" } },
};
const preference = {
  defaultAgent: { value: "codex", source },
  perAgent: { codex: { model: { value: "gpt-5.3-codex", source } } },
  chain: [source], layeredPreferenceEffective: true,
};
window.fetch = (input, options) => {
  const url = new URL(input, location.origin);
  if (!url.pathname.startsWith("/api/")) return networkFetch(input, options);
  if (url.pathname === "/api/auth/gitlab/me") return Promise.resolve(Response.json({
    user: { id: 42, username: "alice" }, canWrite: true, docsUrl: "https://example.com/docs",
  }));
  if (url.pathname === "/api/approvals") return Promise.resolve(Response.json({ approvals: [] }));
  if (url.pathname === "/api/project-stars") return Promise.resolve(Response.json({ projectIds: [...stars] }));
  if (url.pathname === "/api/project-stars/123" && options.method === "PUT") {
    if (JSON.parse(options.body).starred) stars.add(123); else stars.delete(123);
    return Promise.resolve(new Response(null, { status: 204 }));
  }
  const profile = /^\/api\/projects\/(123|456)\/profile$/.exec(url.pathname);
  if (profile) return Promise.resolve(Response.json({
    projectId: Number(profile[1]), projectPath: projectPaths[profile[1]],
    settings: DEFAULT_PROFILE_SETTINGS, rules: [], role: "maintainer",
  }));
  if (url.pathname.endsWith("/repository-conventions")) {
    repositoryRequests.push(options?.method ?? "GET");
    return Promise.resolve(Response.json({
      branch: "main", commit: "a".repeat(40),
      files: [
        { path: "AGENTS.md", state: "available", text: "# 仓库说明\n<script>window.repositoryScriptRan = true</script>" },
        { path: "CLAUDE.md", state: "missing" },
      ],
    }));
  }
  const profileTool = /^\/api\/projects\/(123|456)\/profile\/(harvest|output-filter)$/.exec(url.pathname);
  if (profileTool) {
    const projectId = Number(profileTool[1]);
    const role = "maintainer";
    if (profileTool[2] === "harvest") return Promise.resolve(Response.json({
      projectId, role, schedulerEnabled: true, runs: [], outcomeCounts: { accepted: 0, rejected: 0, ignored: 0, since },
      state: { projectId, enabled: false, monthTokens: 0, monthlyTokenCap: 100000, runInputTokenCap: 20000, consecutiveFailures: 0 },
    }));
    return Promise.resolve(Response.json({
      projectId, role, readiness: "unavailable", enabled: false, threshold: 0.85, effectiveModel: "fixture",
      since, filtered30d: 0, restored30d: 0, overrideRate: null, sampleCount: 0, samples: [],
    }));
  }
  if (url.pathname === "/api/projects/123/profile/backfill") return Promise.resolve(Response.json({
    projectId: 123, role: "maintainer", defaultBudget: 300_000, maxBudget: 5_000_000,
  }));
  if (url.pathname === "/api/projects/123/profile/dependencies") return Promise.resolve(Response.json({
    projectId: 123, role: "maintainer", published: [], upstream: [], downstream: [], hiddenDownstream: 0,
    scan: { integrated: true, noAccess: 0, lastScannedAt: null },
  }));
  if (url.pathname === "/api/projects/123/profile/notices") return Promise.resolve(Response.json({
    canEdit: true, generatable: [], own: [], inbox: [],
  }));
  if (url.pathname === "/api/preferences/project/123") return Promise.resolve(Response.json({
    scopeKind: "project", scopeRef: "123", defaultAgent: null, perAgent: null,
    updatedByUserId: null, updatedAt: null, layeredPreferenceEffective: true,
  }));
  if (url.pathname === "/api/projects/123/prompt") return Promise.resolve(Response.json({ prompt: "按项目约定检查改动。", canEdit: true }));
  if (url.pathname === "/api/projects/123/review-view" || url.pathname === "/api/projects/123/review-auto-resolve") {
    return Promise.resolve(Response.json(reviewSettings));
  }
  if (url.pathname === "/api/projects/123/review-view/usage") {
    return Promise.resolve(Response.json({ view: { taskCount: 0 }, review: { taskCount: 0 } }));
  }
  if (url.pathname === "/api/preferences/effective") return Promise.resolve(Response.json(preference));
  if (url.pathname === "/api/token-usage") {
    const id = url.searchParams.get("projectId");
    reads.push(["usage", id]);
    const total = { totalTokens: id === "123" ? 37 : 59, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };
    return Promise.resolve(Response.json({ periods: { day: { total }, week: { total }, month: { total } } }));
  }
  if (url.pathname === "/api/gitlab/projects/connect-status") {
    reads.push(["connection", JSON.parse(options.body).projectIds]);
    return Promise.resolve(Response.json({ projects: [{ id: 123, pathWithNamespace: projectPaths[123], webUrl: "https://gitlab.example.com/" + projectPaths[123],
      status: "configured", missing: [], botAccessLevel: 30 }] }));
  }
  if (url.pathname === "/api/profile/integrated") return Promise.resolve(Response.json({
    projects: [
      { projectId: 123, path: projectPaths[123] },
      { projectId: 456, path: projectPaths[456] },
    ],
  }));
  if (url.pathname === "/api/credential-targets") return Promise.resolve(Response.json({
    targets: [{ kind: "project", ref: "123", label: projectPaths[123], accessLevel: 40, bindingCount: 0 }],
    truncated: false,
  }));
  if (url.pathname === "/api/task-groups") {
    const item = objects[url.searchParams.get("kind")];
    return Promise.resolve(Response.json({ groups: url.searchParams.get("project") === "123" && item ? [item] : [] }));
  }
  return Promise.resolve(Response.json({ error: "Fixture endpoint unavailable: " + url.pathname }, { status: 404 }));
};
createRoot(document.getElementById("root")).render(<BrowserRouter>
  <Link style={{ position: "absolute", clipPath: "inset(50%)" }} to="/profile/456/usage">Other project usage</Link>
  <App />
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

async function capture(page) {
  const response = await fetch("/star-visual/" + page);
  if (!response.ok) throw new Error(await response.text());
}

try {
  await waitFor(() => summary()?.textContent.includes("gpt-5.3-codex") && document.body.textContent.includes("37"), "Direct project usage did not load");
  const first = summary();
  const pressed = (container) => container.querySelector(".project-star").getAttribute("aria-pressed");
  await waitFor(() => !first.querySelector(".project-star").disabled, "Project header star did not load");
  first.querySelector(".project-star").click();
  await waitFor(() => pressed(first) === "true", "Project detail could not add a star");
  const tabs = [];
  for (const [tab, path, content, frame] of [
    ["项目约定", "/rules", "还没有规则", "conventions"], ["设置", "/settings", "运行偏好", "settings"],
    ["接入", "/connection", "已配置", "connect"], ["概览", "", "评审偏好", "overview"], ["用量", "/usage", "37", "usage"],
  ]) {
    projectTab(tab).click();
    await waitFor(() => location.pathname === "/profile/123" + path && document.body.textContent.includes(content), tab + " did not load");
    if (path === "/rules") {
      await waitFor(() => document.querySelector('.profile-repository-conventions summary'), "Repository conventions did not load");
      document.querySelector('.profile-repository-conventions summary').click();
      const card = document.querySelector('.profile-repository-conventions');
      if (!card.querySelector("details").open || !card.textContent.includes("来自仓库文件")
        || !card.textContent.includes("CLAUDE.md · 未找到") || window.repositoryScriptRan) {
        throw new Error("Repository conventions did not show literal read-only text and missing state");
      }
    }
    tabs.push([path, summary() === first && first.textContent.includes(projectPaths[123])]);
    if (frame === "overview") {
      await waitFor(() => document.body.textContent.includes("输出侧过滤") &&
        document.querySelector('a[href="/tasks?project=123&task=mr-205"]') &&
        document.querySelector('a[href="/tasks?project=123&task=issue-42"]') &&
        document.querySelector('[data-testid="profile-backfill"]')?.textContent.includes("没有可回填的历史") &&
        document.body.textContent.includes("首次扫描在每日巡扫时进行。") &&
        document.body.textContent.includes("这里会出现变更须知草稿"), "Overview did not load its project objects and summaries");
      await capture("project-detail");
    }
    if (frame === "settings") {
      await waitFor(() => document.querySelector('[data-testid="run-preference-default-agent"]')?.disabled === false &&
        [...document.querySelectorAll("textarea")].some((field) => field.value === "按项目约定检查改动。"), "Project settings did not load");
    }
    const fixtureError = document.body.innerText.split("\n").find((line) => line.includes("Fixture endpoint unavailable"));
    if (fixtureError) throw new Error(frame + ": " + fixtureError);
    await capture("tab-" + frame);
  }
  document.querySelector('a[href="/profile/456/usage"]').click();
  await waitFor(() => summary()?.textContent.includes(projectPaths[456]) && document.body.textContent.includes("59"), "Second project usage did not load");
  const scoped = !summary().textContent.includes(projectPaths[123]);
  summary().querySelector('a[href="/projects"]').click();
  const catalogLink = () => document.querySelector('.project-tree a[href="/profile/123"]');
  await waitFor(() => catalogLink(), "Grouped project directory did not load");
  const catalog = catalogLink().closest("details").querySelector("summary").textContent === "vue-cli-plugins";
  const catalogRow = catalogLink().closest("li");
  const catalogSharedStar = pressed(catalogRow) === "true";
  await waitFor(() => !document.querySelector(".target-picker [aria-busy='true']"), "Project picker did not settle");
  if (document.body.textContent.includes("Fixture endpoint unavailable")) throw new Error("Catalog contains a fixture-only error");
  await capture("project-list");
  catalogRow.querySelector(".project-star").click();
  await waitFor(() => pressed(catalogRow) === "false", "Project list could not remove a star");
  catalogLink().click();
  await waitFor(() => location.pathname === "/profile/123" && summary()?.textContent.includes(projectPaths[123]), "Catalog project link did not open the matching project");
  await fetch("/receipt", { method: "POST", body: JSON.stringify({
    tabs, scoped, catalog, catalogSharedStar, starRemoved: pressed(summary()) === "false", source: first.textContent.includes("群组 ndx/frontend-engineering"), repositoryRequests, reads,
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
  const profile = await mkdtemp(path.join(os.tmpdir(), "project-home-chromium-"));
  const stylesheet = await readFile(path.resolve("apps/web/src/styles.css"), "utf8");
  const logo = await readFile(path.resolve("apps/web/public/logo.svg"));
  const logoDark = await readFile(path.resolve("apps/web/public/logo-dark.svg"));
  const server = createServer(async (request, response) => {
    if (request.url === "/fixture.js") {
      response.writeHead(200, { "content-type": "application/javascript" }).end(bundle.outputFiles[0]!.text);
    } else if (request.url === "/console.css") {
      response.writeHead(200, { "content-type": "text/css" }).end(stylesheet);
    } else if (request.url === "/logo.svg" || request.url === "/logo-dark.svg") {
      response.writeHead(200, { "content-type": "image/svg+xml" }).end(request.url === "/logo.svg" ? logo : logoDark);
    } else if (/^\/star-visual\/(project-(detail|list)|tab-(overview|conventions|settings|connect|usage))$/.test(request.url ?? "")) {
      const name = request.url!.split("/").at(-1)!;
      const area = name.startsWith("tab-") ? "project-tabs" : "stars";
      try {
        await captureConsoleVisual(profile, origin, area, `${name}-desktop.png`, undefined, { width: 1440, height: 900 });
        await captureConsoleVisual(profile, origin, area, `${name}-narrow.png`, undefined, {
          width: 390, height: 844,
          scrollTo: name === "project-list" ? '.project-tree .project-star[aria-pressed="true"]' : undefined,
        });
        response.writeHead(204).end();
      } catch (error) {
        response.writeHead(500).end(String(error));
      }
    } else if (request.url === "/receipt" && request.method === "POST") {
      let body = "";
      for await (const chunk of request) body += chunk;
      report(JSON.parse(body));
      response.writeHead(204).end();
    } else {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
        .end('<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/console.css"><main id="root"></main><script type="module" src="/fixture.js"></script>');
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No project browser fixture socket");
  const origin = `http://127.0.0.1:${address.port}`;
  const child = spawn(chrome!, ["--headless", "--no-sandbox", "--disable-dev-shm-usage",
    ...consoleVisualChromeArgs, `--user-data-dir=${profile}`, `${origin}/profile/123/usage`], { stdio: "ignore" });
  const closed = once(child, "close");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    expect(await Promise.race([
      receipt,
      closed.then(([code]) => { throw new Error(`Chromium exited early (${code})`); }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("No project-home browser receipt")), 22_000); }),
    ])).toEqual({
      tabs: [["/rules", true], ["/settings", true], ["/connection", true], ["", true], ["/usage", true]],
      scoped: true, catalog: true, catalogSharedStar: true, starRemoved: true, source: true, repositoryRequests: ["GET"],
      reads: [["usage", "123"], ["connection", [123]], ["usage", "123"], ["usage", "456"]],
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
