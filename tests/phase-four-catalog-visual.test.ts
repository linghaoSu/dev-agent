import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";

import { expect, it } from "vitest";

import { captureConsoleVisual, consoleVisualChromeArgs } from "./helpers/console-visual-capture.ts";

const chrome = process.env.WEBTTY_TEST_CHROMIUM;
const visual = process.env.CONSOLE_VISUAL_ARTIFACTS;
const webRoot = path.resolve("apps/web");

const scenarios = [
  { area: "skills", name: "skills-catalog-desktop", route: "/skills", width: 1440, height: 900 },
  { area: "skills", name: "skills-detail-desktop", route: "/skills/fe-review", width: 1440, height: 900 },
  { area: "skills", name: "skills-file-desktop", route: "/skills/fe-review", width: 1440, height: 900 },
  { area: "skills", name: "skills-bindings-narrow", route: "/skills/fe-review", width: 390, height: 844 },
  { area: "skills", name: "skills-register-narrow", route: "/skills/new", width: 390, height: 844 },
  { area: "onboarding", name: "connect-default-desktop", route: "/projects", width: 1440, height: 900 },
  { area: "onboarding", name: "connect-search-desktop", route: "/projects", width: 1440, height: 900 },
  { area: "onboarding", name: "connect-confirm-desktop", route: "/projects", width: 1440, height: 900 },
  { area: "onboarding", name: "connect-results-desktop", route: "/projects", width: 1440, height: 900 },
  { area: "onboarding", name: "connect-loading-desktop", route: "/projects", width: 1440, height: 900 },
  { area: "onboarding", name: "connect-retry-desktop", route: "/projects", width: 1440, height: 900 },
  { area: "onboarding", name: "connect-search-narrow", route: "/projects", width: 390, height: 844 },
  { area: "onboarding", name: "connect-empty-narrow", route: "/projects", width: 390, height: 844 },
  { area: "onboarding", name: "connect-limit-narrow", route: "/projects", width: 390, height: 844 },
] as const;

const actor = {
  user: { id: 2, username: "alice", name: "Alice", scopes: ["api"], accessTokenExpiresAt: "2027-01-01T00:00:00Z" },
  docsUrl: "", canWrite: true, canManageArtifacts: false, canManageAgentAuth: false, skillRegistryEnabled: true,
};
const repoConfig = {
  oauthEnabled: true, gitlabUrl: "https://gitlab.example", publicBaseUrl: "https://console.example",
  webhookUrl: "https://console.example/gitlab/webhook", botUsername: "fixture-bot",
  sslVerification: true, requiredEvents: ["merge_requests_events", "issues_events", "note_events", "pipeline_events"],
};
const repositories = [
  { id: 42, name: "fe-agent", pathWithNamespace: "sample/frontend/fe-agent" },
  { id: 43, name: "fe-sdk", pathWithNamespace: "sample/frontend/fe-sdk" },
  { id: 44, name: "fe-icons", pathWithNamespace: "sample/ui/fe-icons" },
].map((repo) => ({ ...repo, webUrl: `https://gitlab.example/${repo.pathWithNamespace}` }));
const version = "a".repeat(40);
const skill = {
  name: "fe-review", scope: "personal", canManage: true, owner: "alice", kind: "git", status: "active",
  ref: "main", location: "https://gitlab.example/sample/skills.git", description: "前端评审方法：Vue / TS 约定、可访问性检查",
  skills: ["vue-strict", "vue-fix", "ts-review", "accessibility"].map((name) => ({
    name, path: `skills/${name}/SKILL.md`, description: "检查组件的渲染边界、状态更新和尺寸变化。",
  })),
  currentSha: version, createdAt: "2026-11-24T10:00:00Z", lastSyncedAt: "2026-12-07T11:00:00Z", warnings: [],
  referenceCount: 5,
};
const references = [{
  scopeKind: "group", scopeRef: "sample/frontend",
  slots: [{ role: "review", skill: "fe-review:vue-strict" }], extraSkills: [],
}, ...repositories.map((repo, index) => ({
  scopeKind: "project", scopeRef: String(repo.id), projectPath: repo.pathWithNamespace,
  slots: [{ role: index === 0 ? "fix" : "review", skill: `fe-review:${index === 0 ? "vue-fix" : "ts-review"}`,
    ...(index === 1 ? { pinnedSha: "b".repeat(40) } : {}) }], extraSkills: [],
})), {
  scopeKind: "project", scopeRef: "45", projectPath: "sample/frontends/admin",
  slots: [{ role: "review", skill: "fe-review:accessibility" }], extraSkills: [],
}];

function fixtureApi(url: URL, body: string): { status?: number; value: unknown } {
  switch (url.pathname) {
    case "/api/auth/gitlab/me": return { value: actor };
    case "/api/profile/integrated": return { value: {
      all: false, scope: { integrated: 3, upstream: 0, mirrors: 0, lastScannedAt: null }, upstream: [],
      projects: repositories.map((repo) => ({ projectId: repo.id, path: repo.pathWithNamespace })),
    } };
    case "/api/task-groups": return { value: { groups: [], total: 0 } };
    case "/api/approvals": return { value: { plans: [], approvals: [] } };
    case "/api/project-stars": return { value: { projectIds: [42] } };
    case "/api/skills/v1/sources": return { value: { sources: url.searchParams.has("deleted") ? [] : [skill] } };
    case "/api/skills/v1/sources/fe-review": return { value: skill };
    case "/api/skills/v1/sources/fe-review/references": return {
      value: { name: "fe-review", currentSha: version, hiddenCount: 0, references },
    };
    case "/api/skills/v1/sources/fe-review/skills/vue-strict": return {
      value: { content: "# vue-strict\n\n先定位受影响的组件与调用方。复核空数据、首帧渲染和容器宽度，再记录可复现的问题。" },
    };
    case "/api/skills/v1/roles": return { value: { roles: [{ id: "review", label: "评审" }, { id: "fix", label: "修复" }] } };
    case "/api/gitlab/connect-config": return { value: repoConfig };
    case "/api/gitlab/projects/connect-candidates": {
      const pattern = url.searchParams.get("pattern");
      return pattern === "rate" ? {
        status: 429, value: { code: "gitlab_rate_limited", error: "GitLab 搜索请求过多，请稍后重试", retryAfterSeconds: 60 },
      } : pattern === "retry" && url.searchParams.get("page") === "2" ? {
        status: 503, value: { code: "gitlab_unavailable", error: "GitLab 搜索暂时不可用，请稍后重试" },
      } : { value: {
        ...repoConfig, pattern, projects: pattern === "empty" ? [] : repositories, truncated: false,
        ...(pattern === "retry" ? { nextPage: 2 } : {}),
      } };
    }
    case "/api/gitlab/projects/connect-status": {
      const { projectIds } = JSON.parse(body) as { projectIds: number[] };
      return { value: { projects: repositories.filter((repo) => projectIds.includes(repo.id)).map((repo) => ({
        ...repo, status: repo.id === 42 ? "configured" : repo.id === 43 ? "partial" : "unconfigured",
        botAccessLevel: repo.id === 44 ? 0 : 30, missing: repo.id === 42 ? [] : ["webhook"],
      })) } };
    }
    case "/api/gitlab/projects/connect": return { value: { results: [
      { ...repositories[1], status: "ok", member: { action: "added" }, hook: { action: "created" }, audit: { recorded: true } },
      { ...repositories[2], status: "failed", member: { action: "failed", error: "模拟成员配置失败" }, hook: { action: "not_run" }, audit: { recorded: true } },
    ] } };
    default: return { status: 404, value: { message: "Endpoint not used by catalog fixture" } };
  }
}

const browserScript = String.raw`
const scenario = new URLSearchParams(location.search).get("visual");
const find = (selector) => document.querySelector(selector);
const byText = (selector, text) => [...document.querySelectorAll(selector)].find((item) => item.textContent.includes(text));
async function waitFor(check, description) {
  const deadline = performance.now() + 12000;
  while (!check()) {
    if (performance.now() >= deadline) throw new Error(description);
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }
}
(async () => {
  try {
    if (scenario === "skills-catalog-desktop") {
      await waitFor(() => byText(".skill-pkg-name", "fe-review"), "Skill catalog did not render");
    } else if (scenario === "skills-detail-desktop" || scenario === "skills-file-desktop") {
      await waitFor(() => byText(".skill-item-name", "vue-strict"), "Package detail did not render");
      if (scenario === "skills-file-desktop") {
        byText(".skill-item-name", "vue-strict").click();
        await waitFor(() => find(".skill-file-content")?.textContent.includes("# vue-strict"), "Skill file did not render");
      }
    } else if (scenario === "skills-bindings-narrow") {
      await waitFor(() => byText('[role=tab]', "5 处"), "Visible binding count did not render");
      byText('[role=tab]', "5 处").click();
      await waitFor(() => find(".skill-bind-entry"), "Bindings did not render");
      find(".skill-bind-entry").scrollIntoView({ block: "start" });
    } else if (scenario === "skills-register-narrow") {
      await waitFor(() => byText(".skill-wizard-head h2", "登记技能包"), "Registration form did not render");
      find(".skill-wizard-head").scrollIntoView({ block: "start" });
    } else {
      await waitFor(() => byText("button", "接入项目"), "Projects did not render the connect action");
      byText("button", "接入项目").click();
      await waitFor(() => find("dialog[open] #repo-pattern"), "Project search did not render");
      if (!scenario.includes("default")) {
        const input = find("#repo-pattern");
        const value = scenario.includes("empty") ? "empty" : scenario.includes("limit") ? "rate"
          : scenario.includes("loading") ? "loading" : scenario.includes("retry") ? "retry" : "fe";
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
        if (scenario.includes("loading")) {
          await waitFor(() => find(".repo-skel-wrap"), "Loading skeleton did not render");
        } else if (scenario.includes("empty")) {
          await waitFor(() => byText(".repo-empty", "没有匹配的项目"), "Search empty result did not render");
        } else if (scenario.includes("limit")) {
          await waitFor(() => byText("button", "重试搜索"), "Search rate limit did not render");
        } else {
          const selectable = () => find('input[aria-label="选择 sample/frontend/fe-sdk"]');
          await waitFor(() => selectable() && byText(".repo-row", "部分配置"), "Project states did not render");
          selectable().click();
          if (scenario.includes("retry")) {
            byText("button", "加载更多").click();
            await waitFor(() => byText("button", "重试搜索"), "Page retry did not render");
            if (!selectable().checked) throw new Error("Second-page failure cleared the first-page selection");
          } else if (scenario.includes("confirm") || scenario.includes("results")) {
            if (scenario.includes("results")) find('input[aria-label="选择 sample/ui/fe-icons"]').click();
            byText("button", "接入所选项目").click();
            await waitFor(() => byText("dialog[open]", "sample/frontend/fe-sdk"), "Confirmation did not render");
            if (scenario.includes("results")) {
              byText("dialog button", "确认接入 2 个").click();
              await waitFor(() => byText(".repo-results", "成功 1"), "Inline seek results did not render");
            }
          }
        }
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

it.skipIf(!chrome || !visual)("captures the actual skill and onboarding pages in CI with synthetic responses", async () => {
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
      let body = "";
      for await (const chunk of request) body += chunk;
      const fixture = fixtureApi(url, body);
      if (url.pathname.endsWith("/connect-candidates") && url.searchParams.get("pattern") === "loading") {
        await new Promise((resolve) => setTimeout(resolve, 6_000));
      }
      response.writeHead(fixture.status ?? 200, { "content-type": "application/json" }).end(JSON.stringify(fixture.value));
    } else if (url.pathname === "/visual-receipt" && request.method === "POST") {
      let body = "";
      for await (const chunk of request) body += chunk;
      receive?.(JSON.parse(body));
      response.writeHead(204).end();
    } else if (url.pathname === "/visual-fixture.js") {
      response.writeHead(200, { "content-type": "application/javascript" }).end(browserScript);
    } else if (url.pathname.startsWith("/skills") || url.pathname === "/projects") {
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
    for (const { name, route, area, width, height } of scenarios) {
      const profile = await mkdtemp(path.join(os.tmpdir(), "phase-four-catalog-"));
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
        await captureConsoleVisual(profile, origin, area, `${name}.png`, undefined, { width, height });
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
}, 150_000);
