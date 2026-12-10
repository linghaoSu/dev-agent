import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import Fastify, { type HTTPMethods } from "fastify";
import { expect, it } from "vitest";
import { setOauthUser } from "../apps/server/src/http/gitlab-user-auth.ts";
import { registerPreferenceRoutes } from "../apps/server/src/http/preferences.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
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

const readOnlySession = new URLSearchParams(location.search).get("fixture") === "readonly";
const reads = [];
const preferenceWrites = [];
const effectiveReads = [];
const repositoryRequests = [];
const stars = new Set();
const networkFetch = window.fetch.bind(window);
const since = "2026-10-25T00:00:00.000Z";
window.fetch = (input, options) => {
  const url = new URL(input, location.origin);
  if (!url.pathname.startsWith("/api/")) return networkFetch(input, options);
  if (url.pathname === "/api/auth/gitlab/me") return Promise.resolve(Response.json({
    user: { id: 42, username: "alice" }, canWrite: !readOnlySession, docsUrl: "https://example.com/docs",
  }));
  if (url.pathname === "/api/approvals") return Promise.resolve(Response.json({ approvals: [] }));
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
    const role = "developer";
    if (profileTool[2] === "harvest") return Promise.resolve(Response.json({
      projectId, role, schedulerEnabled: true, runs: [], outcomeCounts: { accepted: 0, rejected: 0, ignored: 0, since },
      state: { projectId, enabled: false, monthTokens: 0, monthlyTokenCap: 100000, runInputTokenCap: 20000, consecutiveFailures: 0 },
    }));
    return Promise.resolve(Response.json({
      projectId, role, readiness: "unavailable", enabled: false, threshold: 0.85, effectiveModel: "fixture",
      since, filtered30d: 0, restored30d: 0, overrideRate: null, sampleCount: 0, samples: [],
    }));
  }
  if (url.pathname.startsWith("/api/preferences/")) {
    if (url.pathname === "/api/preferences/effective") {
      effectiveReads.push([url.searchParams.get("projectId"), url.searchParams.get("groupPath")]);
    }
    if (options?.method === "PATCH") {
      preferenceWrites.push([decodeURIComponent(url.pathname.split("/").at(-1)), JSON.parse(options.body)]);
    } else if (options?.method && options.method !== "GET") {
      return Promise.resolve(Response.json({ error: "Expected a field patch" }, { status: 405 }));
    }
    return networkFetch(input, options);
  }
  if (url.pathname === "/api/auth-sources") return Promise.resolve(Response.json({ agents: [], readOnly: true }));
  if (url.pathname === "/api/runners") return Promise.resolve(Response.json({ runners: [], defaultAgent: "codex", readOnly: true }));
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
  if (url.pathname === "/api/credentials") return Promise.resolve(Response.json({ credentials: [] }));
  if (url.pathname === "/api/credential-targets/bound") return Promise.resolve(Response.json({ targets: [], degraded: false }));
  const setting = /^\/api\/(projects\/123|groups\/sample%2Ffrontend)\/(.+)$/.exec(url.pathname);
  if (setting) {
    const layer = setting[1].startsWith("groups") ? "group" : "project";
    const target = layer === "group" ? { groupPath: "sample/frontend" } : { projectId: 123 };
    switch (setting[2]) {
      case "credential-bindings":
        return Promise.resolve(Response.json({ bindings: [], canUnbindOthers: true }));
      case "prompt":
        return Promise.resolve(Response.json({ prompt: "", canEdit: !readOnlySession }));
      case "review-view":
      case "review-auto-resolve": {
        const decision = { enabled: true, source: { layer: "system", mode: "enabled" } };
        return Promise.resolve(Response.json({
          scope: layer, ...target, mode: "inherit", systemMode: "enabled", deploymentEnabled: true,
          effective: decision, inherited: decision, operatorDisabled: false, lock: null, updatedAt: null, updatedByUserId: null,
        }));
      }
      case "review-view/usage": {
        const usage = { taskCount: 0, totalTokens: 0, uncachedTokens: 0 };
        return Promise.resolve(Response.json({
          windowDays: 30, since, until: "2026-11-24T00:00:00.000Z", view: usage, review: usage,
          viewParts: { generate: usage, autoCompare: usage, manualCompare: usage }, ratio: { total: null, uncached: null },
        }));
      }
      case "review-view/ignore-rules":
        return Promise.resolve(Response.json({
          scope: { layer, ...target }, rules: [], inherited: [], effective: [],
          readOnly: readOnlySession, updatedAt: null, updatedByUserId: null,
        }));
    }
  }
  if (url.pathname === "/api/gitlab/connect-config") return Promise.resolve(Response.json({
    gitlabUrl: "https://gitlab.example.com", publicBaseUrl: new URL(location.href).origin,
    webhookUrl: new URL("/gitlab/webhook", location.href).href, sslVerification: true, botUsername: "ci-agent",
    requiredEvents: ["merge_requests", "issues", "note"], oauthEnabled: true,
  }));
  if (url.pathname === "/api/credential-targets") return Promise.resolve(Response.json({
    targets: url.searchParams.get("kind") === "group"
      ? [{ kind: "group", ref: "sample/frontend", label: "sample/frontend", accessLevel: 40, bindingCount: 0 }]
      : [{ kind: "project", ref: "123", label: "sample/frontend/project-123", accessLevel: 30, bindingCount: 0 }],
    truncated: false,
  }));
  if (url.pathname === "/api/task-groups") return Promise.resolve(Response.json({ groups: [] }));
  return Promise.resolve(Response.json({ error: "Fixture endpoint unavailable" }, { status: 404 }));
};
createRoot(document.getElementById("root")).render(<BrowserRouter>
  <Link style={{ position: "absolute", clipPath: "inset(50%)" }} to="/profile/456/usage">Other project usage</Link>
  <Link data-fixture-settings="group" style={{ position: "absolute", clipPath: "inset(50%)" }} to="/settings/project?scope=group%3Asample%2Ffrontend&amp;label=sample%2Ffrontend">Group settings</Link>
  <Link data-fixture-settings="project" style={{ position: "absolute", clipPath: "inset(50%)" }} to="/settings/project?scope=project%3A123&amp;label=sample%2Ffrontend%2Fproject-123">Project settings</Link>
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

const field = (id = "defaultAgent") => document.querySelector('[data-preference-field="' + id + '"]');
const action = (id) => document.querySelector('[data-testid="run-preference-' + id + '"]');
const fieldText = (id = "defaultAgent") => field(id)?.textContent ?? "";
const scopeLink = (scope) => document.querySelector('[data-fixture-settings="' + scope + '"]');
async function changeDefault(agent) {
  action("edit-defaultAgent").click();
  await waitFor(() => document.activeElement === action("default-agent"), "Editing did not focus the default Agent");
  const selector = action("default-agent");
  selector.value = agent;
  selector.dispatchEvent(new Event("change", { bubbles: true }));
  await waitFor(() => selector.value === agent && typeof action("save")?.click === "function", "Agent override did not load");
}

try {
  if (readOnlySession) {
    await waitFor(() => fieldText().includes("Codex") && fieldText().includes("来源：系统") &&
      !action("edit-defaultAgent") && !action("save"), "Read-only project preferences were editable or lost their source");
    await capture("project-readonly");
    scopeLink("group").click();
    await waitFor(() => location.search.includes("group") && fieldText().includes("来源：系统") &&
      !action("edit-defaultAgent") && !action("inherit-defaultAgent"), "Read-only group preferences offered a write action");
    await fetch("/receipt", { method: "POST", body: JSON.stringify({ readOnly: true, preferenceWrites }) });
  } else {
    await waitFor(() => summary()?.textContent.includes("test-default") && document.body.textContent.includes("37"), "Direct project usage did not load");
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
      if (path === "/rules") {
        await waitFor(() => document.querySelector('.profile-repository-conventions summary'), "Repository conventions did not load");
        document.querySelector('.profile-repository-conventions summary').click();
        const card = document.querySelector('.profile-repository-conventions');
        if (!card.querySelector("details").open || !card.textContent.includes("来自仓库文件")
          || !card.textContent.includes("CLAUDE.md · 未找到") || window.repositoryScriptRan) {
          throw new Error("Repository conventions did not show literal read-only text and missing state");
        }
        const conventionPage = (page) => document.querySelector('nav[aria-label="项目约定"] a[href="/profile/123/' + page + '"]');
        conventionPage("conventions").click();
        const conventionOverview = () => document.querySelector('[aria-label="约定概览"]');
        await waitFor(() => location.pathname === "/profile/123/conventions" && conventionOverview(), "Convention overview did not load");
        conventionOverview().querySelector('a[href="/profile/123/queue"]').click();
        await waitFor(() => location.pathname === "/profile/123/queue" && document.querySelector(".pp-queue-tabs"), "Candidate navigation did not load");
        if (conventionPage("queue").getAttribute("aria-current") !== "page") throw new Error("Candidate route not marked current");
        history.back();
        await waitFor(() => location.pathname === "/profile/123/conventions" && conventionOverview(), "Back did not return to convention overview");
      }
      tabs.push([path, summary() === first && first.textContent.includes("sample/frontend/project-123")]);
      if (path === "") {
        await waitFor(() => document.body.textContent.includes("输出侧过滤"), "Project overview controls did not load");
        await capture("project-detail");
      }
    }
    document.querySelector('a[href="/profile/456/usage"]').click();
    await waitFor(() => summary()?.textContent.includes("sample/backend/project-456") && document.body.textContent.includes("59"), "Second project usage did not load");
    const scoped = !summary().textContent.includes("sample/frontend/project-123");
    summary().querySelector('a[href="/projects"]').click();
    const catalogLink = () => document.querySelector('.project-tree a[href="/profile/123"]');
    await waitFor(() => catalogLink(), "Grouped project directory did not load");
    const catalog = catalogLink().closest("details").querySelector("summary").textContent === "frontend";
    const catalogRow = catalogLink().closest("li");
    const catalogSharedStar = pressed(catalogRow) === "true";
    await waitFor(() => !document.querySelector(".target-picker [aria-busy='true']"), "Project picker did not settle");
    if (document.body.textContent.includes("Fixture endpoint unavailable")) throw new Error("Catalog contains a fixture-only error");
    await capture("project-list");
    catalogRow.querySelector(".project-star").click();
    await waitFor(() => pressed(catalogRow) === "false", "Project list could not remove a star");
    catalogLink().click();
    await waitFor(() => location.pathname === "/profile/123" && summary()?.textContent.includes("sample/frontend/project-123"), "Catalog project link did not open the matching project");
    const starRemoved = pressed(summary()) === "false";
    scopeLink("group").click();
    await waitFor(() => fieldText().includes("Codex") && fieldText().includes("来源：系统") &&
      action("edit-defaultAgent")?.textContent === "覆盖" && !action("default-agent"), "Group did not start with a readable inherited value");
    await waitFor(() => document.querySelector(".runner-route-list"), "Group credential routes did not finish loading");
    await capture("group-settings-context");
    await capture("group-inheritance");
    scopeLink("project").click();
    await waitFor(() => location.search.includes("project") && fieldText().includes("来源：系统") &&
      action("edit-defaultAgent")?.textContent === "覆盖", "Project deep link did not display the inherited default");
    await waitFor(() => document.querySelector(".runner-route-list"), "Project credential routes did not finish loading");
    await capture("project-settings-context");
    await changeDefault("claude");
    await capture("project-editing");
    [...field().querySelectorAll("button")].find((button) => button.textContent === "取消").click();
    await waitFor(() => !action("default-agent") && fieldText().includes("Codex") && preferenceWrites.length === 0 &&
      document.activeElement === action("edit-defaultAgent"), "Cancelling the edit changed the setting or lost keyboard focus");
    await changeDefault("claude");
    action("save").click();
    await waitFor(() => fieldText().includes("Claude Code") && fieldText().includes("来源：本项目") &&
      fieldText().includes("恢复沿用后：Codex（来源：系统）") && !action("default-agent"), "Project override lost its saved value or restoration source");
    await capture("project-override");
    const parallelEdit = await networkFetch("/api/preferences/project/123", {
      method: "PATCH",
      headers: { "content-type": "application/json", "x-fixture-actor": "parallel" },
      body: JSON.stringify({ agent: "codex", field: "effort", value: "medium" }),
    });
    if (!parallelEdit.ok) throw new Error("The second maintainer could not save their effort");
    action("edit-codex-model").click();
    await waitFor(() => document.activeElement === action("model-codex"), "Model row did not open its own editor");
    const model = action("model-codex");
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(model, "project-codex");
    model.dispatchEvent(new Event("input", { bubbles: true }));
    action("save").click();
    await waitFor(() => fieldText("codex-model").includes("project-codex") && !action("model-codex"), "Project model did not save");
    const savedPreference = await (await fetch("/api/preferences/project/123")).json();
    if (savedPreference.perAgent?.codex?.effort !== "medium") throw new Error("Model save overwrote a parallel effort edit");
    action("inherit-defaultAgent").click();
    await waitFor(() => !action("inherit-defaultAgent") && fieldText().includes("来源：系统") &&
      fieldText("codex-model").includes("project-codex"), "Restoring Agent cleared a different setting");
    await capture("project-inheritance");
    history.back();
    await waitFor(() => location.search.includes("group") && action("edit-defaultAgent")?.textContent === "覆盖" &&
      fieldText().includes("来源：系统"), "Browser Back retained stale project scope");
    await changeDefault("claude");
    action("save").click();
    await waitFor(() => fieldText().includes("Claude Code") && fieldText().includes("来源：本群组"), "Group override did not save");
    await capture("group-override");
    scopeLink("project").click();
    await waitFor(() => fieldText().includes("Claude Code") && fieldText().includes("来源：群组 sample/frontend"),
      "Project did not receive the updated parent setting");
    history.back();
    await waitFor(() => location.search.includes("group") && action("inherit-defaultAgent"), "Group restore control was absent");
    action("inherit-defaultAgent").click();
    await waitFor(() => fieldText().includes("来源：系统") && !action("inherit-defaultAgent"), "Group restore did not resume the system setting");
    await fetch("/receipt", { method: "POST", body: JSON.stringify({
      tabs, scoped, catalog, catalogSharedStar, starRemoved, source: first.textContent.includes("系统"), reads, repositoryRequests,
      preferenceWrites, canonicalProjectReads: effectiveReads.some(([project]) => project === "123") &&
        effectiveReads.every(([project, group]) => !project || !group),
    }) });
  }
} catch (error) {
  await fetch("/receipt", { method: "POST", body: JSON.stringify({ error: String(error) }) });
}
`;

it.skipIf(!chrome).each([
  ["/profile/123/usage", false],
  ["/profile/123/settings?fixture=readonly", true],
] as const)("keeps scoped project settings and access from %s", async (entry, readOnly) => {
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
  const store = new InMemoryStore();
  await store.upsertRunPreference({ scopeKind: "system" }, { defaultAgent: "codex", perAgent: { codex: { model: "test-default" } } });
  await store.upsertRunPreference({ scopeKind: "project", scopeRef: "123" }, { perAgent: { codex: { effort: "high" } } });
  const preferences = Fastify();
  preferences.addHook("preHandler", async (request) => {
    const parallel = request.headers["x-fixture-actor"] === "parallel";
    setOauthUser(request, {
      id: parallel ? 99 : 42, username: parallel ? "second-maintainer" : "alice",
      accessToken: "synthetic-token", accessTokenExpiresAt: "2030-01-01T00:00:00Z",
      scopes: readOnly ? ["read_api"] : ["api", "write_repository"],
    });
  });
  registerPreferenceRoutes(preferences, {
    store,
    config: { gitlabUrl: "https://gitlab.example.com", agentAuthManagerUsers: [], defaultAgent: "codex" },
    userAuth: {
      enabled: true,
      projectAccessLevel: async (_user, id) => id === "123" || id === "456" ? 40 : 0,
      groupAccessLevel: async (_user, group) => group === "sample/frontend" ? 40 : 0,
    },
    providerInput: () => ({ proxyBaseUrl: "https://example.com" }),
    projectPath: async (_user, id) => id === "123" ? "sample/frontend/project-123" : "sample/backend/project-456",
  });
  await preferences.ready();
  const server = createServer(async (request, response) => {
    if (request.url?.startsWith("/api/preferences/")) {
      let body = "";
      for await (const chunk of request) body += chunk;
      const result = await preferences.inject({
        method: request.method as HTTPMethods, url: request.url,
        headers: {
          ...(request.headers["content-type"] ? { "content-type": request.headers["content-type"] } : {}),
          ...(request.headers["x-fixture-actor"] ? { "x-fixture-actor": request.headers["x-fixture-actor"] } : {}),
        },
        ...(body ? { payload: body } : {}),
      });
      response.writeHead(result.statusCode, { "content-type": "application/json" }).end(result.body);
    } else if (request.url === "/fixture.js") {
      response.writeHead(200, { "content-type": "application/javascript" }).end(bundle.outputFiles[0]!.text);
    } else if (request.url === "/console.css") {
      response.writeHead(200, { "content-type": "text/css" }).end(stylesheet);
    } else if (request.url === "/logo.svg" || request.url === "/logo-dark.svg") {
      response.writeHead(200, { "content-type": "image/svg+xml" }).end(request.url === "/logo.svg" ? logo : logoDark);
    } else if (["/star-visual/project-detail", "/star-visual/project-list", "/star-visual/group-inheritance", "/star-visual/project-inheritance", "/star-visual/project-override", "/star-visual/project-readonly", "/star-visual/project-editing", "/star-visual/group-override", "/star-visual/group-settings-context", "/star-visual/project-settings-context"].includes(request.url ?? "")) {
      const name = request.url!.split("/").at(-1);
      const scopeContext = name?.endsWith("-settings-context");
      const area = scopeContext || name?.endsWith("-inheritance") || name?.endsWith("-override") || name === "project-editing" || name === "project-readonly" ? "inheritance" : "stars";
      try {
        const inheritedSelector = area === "inheritance" && !scopeContext ? '[data-preference-field="defaultAgent"]' : undefined;
        await captureConsoleVisual(profile, origin, area, `${name}-desktop.png`, undefined, {
          width: 1440, height: 900, scrollTo: inheritedSelector,
          ...(area === "inheritance" ? { check: "!document.body.innerText.includes('Fixture endpoint unavailable')" } : {}),
        });
        await captureConsoleVisual(profile, origin, area, `${name}-narrow.png`, undefined, {
          width: 390, height: 844,
          scrollTo: name === "project-list" ? '.project-tree .project-star[aria-pressed="true"]'
            : inheritedSelector,
          ...(inheritedSelector ? { check: `(() => {
            const card = document.querySelector(${JSON.stringify(inheritedSelector)});
            return card.getBoundingClientRect().width <= innerWidth && card.scrollWidth <= card.clientWidth &&
              document.documentElement.scrollWidth <= innerWidth;
          })()` } : {}),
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
    ...consoleVisualChromeArgs, `--user-data-dir=${profile}`, `${origin}${entry}`], { stdio: "ignore" });
  const closed = once(child, "close");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    expect(await Promise.race([
      receipt,
      closed.then(([code]) => { throw new Error(`Chromium exited early (${code})`); }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("No project-home browser receipt")), 39_000); }),
    ])).toEqual(readOnly ? { readOnly: true, preferenceWrites: [] } : {
      tabs: [["/rules", true], ["/settings", true], ["/connection", true], ["", true], ["/usage", true]],
      scoped: true, catalog: true, catalogSharedStar: true, starRemoved: true, source: true, repositoryRequests: ["GET"],
      reads: [["usage", "123"], ["connection", [123]], ["usage", "123"], ["usage", "456"]],
      preferenceWrites: [
        ["123", { field: "defaultAgent", value: "claude" }],
        ["123", { agent: "codex", field: "model", value: "project-codex" }],
        ["123", { field: "defaultAgent", value: null }],
        ["sample/frontend", { field: "defaultAgent", value: "claude" }],
        ["sample/frontend", { field: "defaultAgent", value: null }],
      ], canonicalProjectReads: true,
    });
  } finally {
    clearTimeout(timer);
    child.kill();
    await closed.catch(() => undefined);
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await preferences.close();
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 45_000);
