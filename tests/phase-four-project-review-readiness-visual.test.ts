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
  { area: "project-overview", name: "overview-new-desktop", route: "/profile/43", width: 1440, height: 900 },
  { area: "project-overview", name: "overview-new-narrow", route: "/profile/43", width: 390, height: 844 },
  { area: "project-overview", name: "overview-reported-desktop", route: "/profile/43", width: 1440, height: 900 },
  { area: "project-overview", name: "overview-reported-narrow", route: "/profile/43", width: 390, height: 844 },
  { area: "project-overview", name: "overview-reported-reporter-narrow", route: "/profile/43", width: 390, height: 844 },
  { area: "project-overview", name: "overview-no-writeback-active-narrow", route: "/profile/43", width: 390, height: 844 },
  { area: "readiness", name: "connect-results-desktop", route: "/projects", width: 1440, height: 900 },
  { area: "readiness", name: "first-review-ready-desktop", route: "/projects", width: 1440, height: 900 },
  { area: "readiness", name: "first-review-ready-narrow", route: "/projects", width: 390, height: 844 },
  { area: "readiness", name: "first-review-partial-narrow", route: "/projects", width: 390, height: 844 },
  { area: "readiness", name: "first-review-repair-narrow", route: "/projects", width: 390, height: 844 },
  { area: "readiness", name: "first-review-credentials-missing", route: "/projects", width: 1440, height: 900 },
  { area: "readiness", name: "first-review-credentials-unknown", route: "/projects", width: 1440, height: 900 },
  { area: "readiness", name: "first-review-credentials-forbidden", route: "/projects", width: 390, height: 844 },
  { area: "readiness", name: "first-review-credentials-transferred", route: "/projects", width: 1440, height: 900 },
  { area: "readiness", name: "first-review-ready-moved-on-recheck", route: "/projects", width: 390, height: 844 },
  { area: "readiness", name: "first-review-ready-assignee", route: "/projects", width: 1440, height: 900 },
] as const;

const actor = {
  user: { id: 2, username: "alice", name: "Alice", scopes: ["api"], accessTokenExpiresAt: "2027-01-01T00:00:00Z" },
  docsUrl: "", canWrite: true, canManageArtifacts: false, canManageAgentAuth: false, skillRegistryEnabled: true,
};
const repoConfig = {
  oauthEnabled: true, gitlabUrl: "https://gitlab.example", publicBaseUrl: "https://console.example",
  webhookUrl: "https://console.example/gitlab/webhook", botUsername: "fixture-bot", reviewTrigger: "reviewer",
  sslVerification: true, requiredEvents: ["merge_requests_events", "issues_events", "note_events", "pipeline_events"],
};
const repositories = [
  { id: 42, name: "fe-agent", pathWithNamespace: "sample/frontend/fe-agent" },
  { id: 43, name: "fe-sdk", pathWithNamespace: "sample/frontend/fe-sdk" },
  { id: 44, name: "fe-icons", pathWithNamespace: "sample/ui/fe-icons" },
].map((repo) => ({ ...repo, webUrl: `https://gitlab.example/${repo.pathWithNamespace}` }));
let activeScenario = "";
let submitted = false;
let writes = 0;
let bindingReads = 0;
let projectMoved = false;

function fixtureApi(url: URL, body: string): { status?: number; value: unknown } {
  switch (url.pathname) {
    case "/api/auth/gitlab/me": return { value: actor };
    case "/api/projects/connected": return { value: {
      projects: repositories.filter((repo) => repo.id === 42 || (submitted && repo.id === 43))
        .map((repo) => ({ projectId: repo.id, path: repo.pathWithNamespace })),
    } };
    case "/api/task-groups": {
      if (!activeScenario.startsWith("overview") || url.searchParams.get("project") !== "43") return { value: { groups: [], total: 0 } };
      const kind = url.searchParams.get("kind");
      if (kind !== "mr" && kind !== "issue") return { value: { groups: [] } };
      const taskId = kind === "mr" ? "fe-sdk-review-205" : "fe-sdk-issue-42";
      return { value: { groups: [{
        key: taskId, kind, iid: kind === "mr" ? 205 : 42,
        lastActivityAt: kind === "mr" ? "2026-11-24T09:04:00Z" : "2026-11-24T08:00:00Z",
        title: kind === "mr" ? "修复空数据时的列宽抖动" : "记录评审回写失败时的操作指引",
        taskCount: kind === "mr" ? 2 : 1, latestTask: { id: taskId },
      }] } };
    }
    case "/api/token-usage": {
      if (url.searchParams.get("projectId") !== "43") return { status: 404, value: {} };
      const reported = activeScenario.startsWith("overview-reported");
      return { value: {
        periods: { day: { total: { totalTokens: reported ? 1_300_000 : 0 } } },
        operations: { periods: { day: { taskCount: reported ? 5 : 0, completed: reported ? 4 : 0,
          failed: reported || activeScenario.includes("no-writeback-active") ? 1 : 0 } } },
      } };
    }
    case "/api/approvals": return { value: { approvals: !activeScenario.startsWith("overview") ? [] : [
      { id: "mine", type: "issue", needsYourReview: !activeScenario.includes("reporter"),
        project: { id: 43, pathWithNamespace: "sample/frontend/fe-sdk" }, task: { triggerActor: { username: "alice", gitlabUserId: 2 } } },
      { id: "other-project", type: "issue", needsYourReview: true,
        project: { id: 44, pathWithNamespace: "sample/ui/fe-icons" }, task: { triggerActor: { username: "alice", gitlabUserId: 2 } } },
      { id: "other-person", type: "issue", needsYourReview: false,
        project: { id: 43, pathWithNamespace: "sample/frontend/fe-sdk" }, task: { triggerActor: { username: "bob", gitlabUserId: 3 } } },
    ] } };
    case "/api/projects/43/profile/notices": return { value: {
      canEdit: !activeScenario.includes("reporter"), own: [{ status: "draft" }, { status: "published" }],
    } };
    case "/api/project-stars": return { value: { projectIds: [42] } };
    case "/api/credential-targets": return { value: { targets: repositories.map((repo) => ({
      kind: "project", ref: String(repo.id), label: repo.pathWithNamespace, accessLevel: 40, bindingCount: 0,
    })), truncated: false } };
    case "/api/credential-targets/bound": return { value: { targets: [], degraded: false } };
    case "/api/projects/43/profile":
    case "/api/projects/44/profile": {
      const id = Number(url.pathname.split("/")[3]);
      const repo = repositories.find((item) => item.id === id)!;
      return { value: {
        projectId: id, projectPath: repo.pathWithNamespace, settings: DEFAULT_PROFILE_SETTINGS,
        role: activeScenario.includes("reporter") ? "reporter" : "maintainer", rules: [],
        hasConnectionRecord: submitted && id === 43, hasRetainedReportedReview: activeScenario.startsWith("overview-reported"),
      } };
    }
    case "/api/preferences/effective": return { value: {
      defaultAgent: { value: "codex", source: { scopeKind: "system" } }, perAgent: {}, chain: [], layeredPreferenceEffective: true,
    } };
    case "/api/projects/43/settings/effective":
    case "/api/projects/44/settings/effective": {
      if (activeScenario.includes("unknown")) return { status: 403, value: { error: "暂无法读取设置" } };
      const id = Number(url.pathname.split("/")[3]);
      const repo = repositories.find((item) => item.id === id)!;
      const missing = id === 44 || activeScenario.includes("missing");
      const transferred = activeScenario.includes("transferred");
      return { value: {
        projectPath: transferred ? "sample/old/fe-sdk" : repo.pathWithNamespace,
        projectPathSource: "task",
        settings: [
          { key: "runPreference.defaultAgent", value: "codex", source: { layer: "system" } },
          { key: "credential.binding", value: missing ? { agent: "codex", status: "none" }
            : { agent: "codex", status: "resolved", bindingId: "fixture-review-binding" },
            source: missing ? { layer: "default" } : { layer: "group", groupPath: transferred ? "sample/old" : "sample/frontend" } },
          { key: "reviewView.mode", value: id === 43, source: { layer: "project" } },
          { key: "reviewView.timing", value: "on_open", source: { layer: "system" } },
        ],
      } };
    }
    case "/api/groups/sample%2Fold/credential-bindings":
    case "/api/groups/sample%2Ffrontend/credential-bindings":
      bindingReads += 1;
      if (activeScenario.includes("forbidden")) return { status: 403, value: { error: "不能读取群组绑定" } };
      return { value: { bindings: [{ id: "fixture-review-binding", label: "fe-codex", verifiedOk: true }] } };
    case "/api/gitlab/connect-config": return { value: { ...repoConfig, reviewTrigger: activeScenario.includes("assignee") ? "assignee" : "reviewer" } };
    case "/api/gitlab/projects/connect-candidates": {
      const pattern = url.searchParams.get("pattern");
      return { value: { ...repoConfig, pattern, projects: pattern === "44" ? [repositories[2]] : repositories, truncated: false } };
    }
    case "/api/gitlab/projects/connect-status": {
      const { projectIds } = JSON.parse(body) as { projectIds: number[] };
      const moved = projectMoved && projectIds.length === 1 && projectIds[0] === 43;
      return { value: { projects: repositories.filter((repo) => projectIds.includes(repo.id)).map((repo) => {
        const configured = repo.id === 42 || (submitted && repo.id === 43);
        const identity = moved && repo.id === 43
          ? { ...repo, pathWithNamespace: "sample/moved/fe-sdk", webUrl: "https://gitlab.example/sample/moved/fe-sdk" }
          : repo;
        return { ...identity, status: configured ? "configured" : repo.id === 43 || submitted ? "partial" : "unconfigured",
          botAccessLevel: configured || submitted ? 30 : 0, missing: configured ? [] : ["webhook"] };
      }) } };
    }
    case "/api/gitlab/projects/connect":
      submitted = true;
      writes += 1;
      return { value: { results: [
        { ...repositories[1], status: "ok", member: { action: "added" }, hook: { action: "created" }, audit: { recorded: true } },
        { ...repositories[2], status: "partial", member: { action: "added" }, hook: { action: "failed", error: "模拟 Webhook 创建失败" }, audit: { recorded: true } },
      ] } };
    default: return { status: 404, value: { message: "Endpoint not used by first-review fixture" } };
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
async function finish() {
  await document.fonts.ready;
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  await fetch("/visual-receipt", { method: "POST", body: JSON.stringify({ scenario }) });
}

(async () => {
  try {
    if (scenario.startsWith("overview")) {
      await waitFor(() => byText(".project-summary h1", "fe-sdk"), "Project summary missing");
      const summary = find(".project-summary");
      const tabs = find('nav[aria-label="项目主页"]');
      const checklist = () => find(".project-overview-readiness .project-review-readiness");
      const toggle = () => find('.project-summary button[aria-label^="就绪清单"]');
      const reporter = scenario.includes("reporter");
      if (!byText(".project-summary", "已记录接入") || !byText(".project-summary", reporter ? "Reporter" : "Maintainer")
        || tabs.querySelectorAll("a").length !== 5 || !find(".project-summary .project-star")) {
        throw new Error("Project identity, access or navigation missing");
      }
      const reported = scenario.includes("reported");
      await waitFor(() => byText(".project-overview-related", "修复空数据时的列宽抖动")
        && byText(".project-overview-attention dd", reporter ? "0" : "1"), "Related objects or personal scope missing");
      const related = [...document.querySelectorAll(".project-overview-objects a")];
      if (related[0]?.getAttribute("href") !== "/tasks?project=43&task=fe-sdk-review-205"
        || related[1]?.getAttribute("href") !== "/tasks?project=43&task=fe-sdk-issue-42") {
        throw new Error("Project object links lost the authorized project scope");
      }
      if (reported) await waitFor(() => byText(".project-overview-today", "1.3M"), "Project-only usage missing");
      else if (scenario.includes("no-writeback-active")) {
        await waitFor(() => byText(".project-overview-today", "今日创建0") && byText(".project-overview-today", "失败1"),
          "Failure completed today disappeared because its task was created earlier");
      } else if (find(".project-overview-today")) throw new Error("New project without runs displayed a usage card");
      if (!find('.project-overview-attention a[href="/approvals?aproject=sample%2Ffrontend%2Ffe-sdk"]')) {
        throw new Error("Approval link lost the current project filter");
      }
      if (reporter) {
        if (byText(".project-overview-attention", "规则候选") || byText(".project-overview-attention", "变更须知草稿")
          || byText(".project-overview-runtime", "fe-codex")) throw new Error("Reporter received private settings or maintainer actions");
        await finish();
        return;
      }
      await waitFor(() => byText(".project-overview-runtime", "fe-codex")
        && byText(".project-overview-settings", "默认关闭")
        && byText(".project-overview-attention", "变更须知草稿"), "Credential, override or draft scope missing");
      if (Boolean(checklist()) === reported || toggle().getAttribute("aria-expanded") !== String(!reported)) {
        throw new Error("Checklist initial disclosure did not match retained GitLab writeback");
      }
      if (reported && find(".project-summary-readiness-count")) throw new Error("Collapsed readiness guessed an unobserved count");
      if (reported) toggle().click();
      await waitFor(() => checklist() && byText(".project-review-readiness", "上次验证通过")
        && byText(".project-summary-readiness-count", "4/4")
        && byText(".project-review-readiness code", "fixture-bot")
        && byText(".project-review-readiness code", "/review"), "Overview readiness facts missing");
      if (find(".project-overview-readiness .project-first-review") ||
        !byText(".project-readiness-copy a", "查看 GitLab 合并请求")) {
        throw new Error("Overview did not keep the GitLab entry secondary within the trigger");
      }
      if (!reported && !byText(".project-overview-readiness .pp-card-head", "尚未确认有成功回写的评审")) {
        throw new Error("The readiness title did not explain why the checklist starts open");
      }
      if (reported) {
        let copied;
        Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
          writeText: async (text) => { copied = text; }
        } });
        byText(".project-review-readiness button", "复制账号名").click();
        await waitFor(() => copied === "fixture-bot" && byText(".project-readiness-copy [role=status]", "已复制"),
          "Copy account did not write the configured GitLab bot name");
        byText('nav[aria-label="项目主页"] a', "接入").click();
        await waitFor(() => location.pathname === "/profile/43/connection" && byText(".pp-card", "接入状态"),
          "Project connection tab missing");
        if (summary !== find(".project-summary")) throw new Error("Project header was remounted during navigation");
        toggle().click();
        await waitFor(() => location.pathname === "/profile/43" && checklist(), "Header did not reopen overview readiness");
        toggle().click();
        await waitFor(() => !checklist() && toggle().getAttribute("aria-expanded") === "false"
          && byText(".project-summary-readiness-count", "4/4")
          && byText(".pp-card", "当前生效的 Agent 与凭证"), "Checklist did not collapse");
      }
      await finish();
      return;
    }
    await waitFor(() => byText("button", "接入项目"), "Projects did not render the connect action");
    byText("button", "接入项目").click();
    await waitFor(() => find("dialog[open] #repo-pattern"), "Project search did not render");
    const input = find("#repo-pattern");
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "fe");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    const choice = (path) => find('input[aria-label="选择 ' + path + '"]');
    await waitFor(() => choice("sample/frontend/fe-sdk") && choice("sample/ui/fe-icons"), "Search did not show the projects");
    choice("sample/frontend/fe-sdk").click();
    choice("sample/ui/fe-icons").click();
    byText("button", "接入所选项目").click();
    await waitFor(() => byText("dialog button", "确认接入 2 个"), "Exact confirmation did not render");
    byText("dialog button", "确认接入 2 个").click();
    await waitFor(() => byText(".repo-other-results a", "检查缺失项"), "Partial result did not show a project link");
    if (scenario.includes("ready") || scenario.includes("credentials")) {
      byText(".repo-other-results a", "检查首评审").click();
      await waitFor(() => location.pathname === "/profile/43/connection" && byText(".project-summary h1", "fe-sdk")
        && byText(".project-review-readiness", "机器人权限和 Webhook 已就绪"), "Successful project did not show its connection");
      if (scenario.includes("missing")) {
        await waitFor(() => byText(".project-review-readiness", "未找到可用凭证")
          && find(".project-review-readiness a"), "Missing credential did not show a repair path");
        if (find(".project-first-review")) throw new Error("Missing credential was shown as ready");
      } else if (["unknown", "forbidden", "transferred"].some((state) => scenario.includes(state))) {
        const expected = scenario.includes("forbidden") ? "已找到绑定，验证状态暂无法确认" : "暂无法确认";
        await waitFor(() => byText(".project-review-readiness dl > div:nth-child(2)", expected)
          && find('.project-readiness-gitlab a[href="https://gitlab.example/sample/frontend/fe-sdk/-/merge_requests"]'),
          "Unconfirmed credentials did not retain the current GitLab MR link");
        if (find(".project-first-review") || byText(".project-review-readiness a", "检查项目凭证")) {
          throw new Error("Unconfirmed credentials were shown as verified or missing");
        }
        if (scenario.includes("transferred") && byText(".project-review-readiness", "sample/old")) {
          throw new Error("The previous namespace was displayed after transfer");
        }
      } else {
        await waitFor(() => byText(".project-review-readiness", "上次验证通过")
          && byText(".project-review-readiness", "开启 · 打开时生成")
          && byText(".project-review-readiness", scenario.includes("assignee") ? "设为经办人" : "设为评审人")
          && byText(".project-review-readiness code", "/review")
          && find('.project-first-review a[href="https://gitlab.example/sample/frontend/fe-sdk/-/merge_requests"]'),
          "Ready project did not show all three settings and the review path");
        if (scenario.includes("moved-on-recheck")) {
          const moved = await fetch("/move-fixture-project", { method: "POST" });
          if (!moved.ok) throw new Error("Could not advance the synthetic GitLab namespace");
          byText("button", "重新检测").click();
          await waitFor(() => find('.project-readiness-gitlab a[href="https://gitlab.example/sample/moved/fe-sdk/-/merge_requests"]')
            && byText(".project-review-readiness dl > div:nth-child(2)", "暂无法确认"), "Recheck did not use the live namespace");
          if (byText(".project-review-readiness", "fe-codex") || find(".project-first-review")) {
            throw new Error("The previous group's verified credential remained after moving the repository");
          }
        }
      }
    } else if (scenario.includes("partial") || scenario.includes("repair")) {
      byText(".repo-other-results a", "检查缺失项").click();
      await waitFor(() => location.pathname === "/profile/44/connection" && byText(".project-summary h1", "fe-icons")
        && byText(".pp-card .chip", "Webhook"), "Partial project did not show its missing setup");
      if (find(".project-first-review")) throw new Error("Partial connection displayed the ready action");
      if (scenario.includes("repair")) {
        byText("button", "检查并修复接入").click();
        await waitFor(() => find("dialog[open] #repo-pattern")?.value === "44" && choice("sample/ui/fe-icons"),
          "Repair did not preselect the exact project search");
      }
    }
    await finish();
  } catch (error) {
    await fetch("/visual-receipt", { method: "POST", body: JSON.stringify({ scenario, error: String(error) }) });
  }
})();
`;

it.skipIf(!chrome || !visual)("captures the project onboarding result and first-review readiness in CI with synthetic responses", async () => {
  // Use the app's actual Vite entry, router, components and processed CSS.
  const { createServer: createViteServer } = await import(path.resolve(webRoot, "node_modules/vite/dist/node/index.js"));
  const vite = await createViteServer({
    root: webRoot,
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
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
      response.writeHead(fixture.status ?? 200, { "content-type": "application/json" }).end(JSON.stringify(fixture.value));
    } else if (url.pathname === "/visual-receipt" && request.method === "POST") {
      let body = "";
      for await (const chunk of request) body += chunk;
      receive?.(JSON.parse(body));
      response.writeHead(204).end();
    } else if (url.pathname === "/move-fixture-project" && request.method === "POST") {
      projectMoved = true;
      response.writeHead(204).end();
    } else if (url.pathname === "/visual-fixture.js") {
      response.writeHead(200, { "content-type": "application/javascript" }).end(browserScript);
    } else if (url.pathname.startsWith("/profile/") || url.pathname === "/projects") {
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
      activeScenario = name;
      submitted = name.startsWith("overview");
      writes = 0;
      bindingReads = 0;
      projectMoved = false;
      const profile = await mkdtemp(path.join(os.tmpdir(), "phase-four-review-readiness-"));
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
        expect(writes).toBe(name.startsWith("overview") ? 0 : 1);
        if (name.includes("forbidden") || name.includes("ready")) expect(bindingReads).toBe(1);
        if (name.includes("transferred")) expect(bindingReads).toBe(0);
        await captureConsoleVisual(profile, origin, area, `${name}.png`, undefined, {
          width, height, scrollTo: name.includes("first-review") && !name.includes("repair")
            ? ".project-review-readiness" : undefined,
          check: name.startsWith("overview") ? `(() => {
            const header = document.querySelector(".project-summary");
            const tabs = document.querySelector('nav[aria-label="项目主页"]');
            return header && tabs && header.getBoundingClientRect().top > 0 &&
              tabs.getBoundingClientRect().bottom < innerHeight && tabs.scrollWidth <= tabs.clientWidth &&
              document.documentElement.scrollWidth <= innerWidth;
          })()` : undefined,
        });
        if (name === "overview-reported-narrow" || name === "overview-no-writeback-active-narrow") {
          const scrollTo = name.includes("no-writeback") ? ".project-overview-today" : ".project-overview-settings";
          await captureConsoleVisual(profile, origin, area, `${name}-details.png`, undefined, { width, height, scrollTo });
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
}, 150_000);
