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
  { area: "readiness", name: "connect-results-desktop", route: "/projects", width: 1440, height: 900 },
  { area: "readiness", name: "first-review-ready-desktop", route: "/projects", width: 1440, height: 900 },
  { area: "readiness", name: "first-review-ready-desktop-en", route: "/projects", width: 1440, height: 900 },
  { area: "readiness", name: "execution-checks-desktop", route: "/profile/43/connection", width: 1440, height: 900 },
  { area: "readiness", name: "execution-checks-desktop-en", route: "/profile/43/connection", width: 1280, height: 900 },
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
let checkReads: number[] = [];
const failedTask = {
  id: "check-review", trigger: "SLASH_REVIEW", status: "FAILED", agent: "codex",
  project: { id: 43, pathWithNamespace: "sample/frontend/fe-sdk" }, payload: {}, dedupeKey: "check-43",
  mergeRequest: { iid: 8, title: "Check example", sourceBranch: "topic", targetBranch: "main" },
  headSha: "bc12ef08".repeat(5), createdAt: "2026-12-16T08:10:00Z",
};
const failedGroup = { key: "mr:43:8", kind: "mr", iid: 8, title: failedTask.mergeRequest.title, project: failedTask.project,
  latestTask: failedTask, taskCount: 1, lastActivityAt: failedTask.createdAt, expandable: false };
// The verification link deliberately points to the second task, never the queue default.
const headTask = { ...failedTask, id: "queue-head", dedupeKey: "head-43", createdAt: "2026-12-16T09:10:00Z",
  mergeRequest: { ...failedTask.mergeRequest, iid: 9, title: "Queue head" } };
const headGroup = { ...failedGroup, key: "mr:43:9", iid: 9, title: headTask.mergeRequest.title,
  latestTask: headTask, lastActivityAt: headTask.createdAt };
function executionChecks(projectId: number) {
  const none = { status: "unverified" };
  const result = (status: string, taskId: string, sha: string) => projectId === 44 ? none
    : { status, taskId, headSha: sha.repeat(5), createdAt: failedTask.createdAt };
  return { projectId, perTrigger: 8, unassigned: projectId === 43 ? 2 : 0, checks: [
    { capability: "review", docker: result("passed", "review-ok", "9edac3f1"), substrate: result("failed", failedTask.id, "bc12ef08") },
    { capability: "plan", docker: result("unauthorized", "plan-denied", "45fd0347"), substrate: result("passed", "plan-ok", "5fa3bd17") },
    { capability: "commits", docker: result("passed", "commits-ok", "37e10caf"), substrate: none },
    { capability: "implementation", docker: none, substrate: result("failed", "implementation-failed", "6a1bd96c") },
  ] };
}

function fixtureApi(url: URL, body: string): { status?: number; value: unknown } {
  switch (url.pathname) {
    case "/api/auth/gitlab/me": return { value: actor };
    case "/api/projects/connected": return { value: {
      projects: repositories.filter((repo) => repo.id === 42 || (submitted && repo.id === 43))
        .map((repo) => ({ projectId: repo.id, path: repo.pathWithNamespace })),
    } };
    case "/api/projects/43/execution-checks":
    case "/api/projects/44/execution-checks": {
      const id = Number(url.pathname.split("/")[3]);
      checkReads.push(id);
      return { value: executionChecks(id) };
    }
    case "/api/task-groups": return activeScenario.startsWith("execution-checks")
      ? { value: { groups: [headGroup, failedGroup], statusCounts: { all: 2, failed: 2, blocked: 0, completed: 0, running: 0 } } }
      : { value: { groups: [], total: 0 } };
    case "/api/task-groups/locate": return { value: { groupKey: failedGroup.key, rowTaskId: failedTask.id, group: failedGroup } };
    case "/api/tasks/queue-head": return { value: { task: headTask, logs: [] } };
    case "/api/tasks/check-review": return { value: { task: failedTask, logs: [] } };
    case "/api/approvals": return { value: { plans: [], approvals: [] } };
    case "/api/project-stars": return { value: { projectIds: activeScenario.startsWith("execution-checks") ? [42, 43] : [42] } };
    case "/api/credential-targets": return { value: { targets: repositories.map((repo) => ({
      kind: "project", ref: String(repo.id), label: repo.pathWithNamespace, accessLevel: 40, bindingCount: 0,
    })), truncated: false } };
    case "/api/credential-targets/bound": return { value: { targets: [], degraded: false } };
    case "/api/projects/43/profile":
    case "/api/projects/44/profile": {
      const id = Number(url.pathname.split("/")[3]);
      const repo = repositories.find((item) => item.id === id)!;
      return { value: {
        projectId: id, projectPath: repo.pathWithNamespace, settings: DEFAULT_PROFILE_SETTINGS, role: "maintainer", rules: [],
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
const scenario = document.currentScript.dataset.scenario;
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

async function verifyBackends() {
  const selector = '[data-testid="execution-checks"]';
  const get = suffix => find(selector + " " + suffix);
  const go = id => {
    history.pushState(null, "", "/profile/" + id + "/connection");
    window.dispatchEvent(new PopStateEvent("popstate"));
  };
  let mode = "normal", release, connectionReads = 0, headReads = 0;
  const request = window.fetch.bind(window);
  window.fetch = async (input, options) => {
    const url = new URL(input, location.href);
    if (/\/(settings\/effective|connect-config|connect-status)$/.test(url.pathname)) connectionReads++;
    if (url.pathname === "/api/tasks/queue-head") headReads++;
    if (!url.pathname.endsWith("/execution-checks")) return request(input, options);
    if (options?.cache !== "no-store" || (options.method && options.method !== "GET")) throw Error("Invalid verification request");
    const response = await request(input, options);
    if (mode === "denied") return Response.json({ error: "fixture-hidden" }, { status: 404 });
    if (mode === "delayed") {
      const accepted = await response.json();
      await new Promise(resolve => { release = resolve; });
      return Response.json(accepted);
    }
    return response;
  };
  async function open(name) {
    await waitFor(() => byText(".project-summary h1", name) && get("summary") &&
      !find(selector).open && !get("table"), "Verification was not initially collapsed for " + name);
    get("summary").click();
    await waitFor(() => get("tbody tr:nth-child(4)"), "Missing backend evidence for " + name);
  }
  await open("fe-sdk");
  const current = () => get('a[href="/tasks?project=43&task=check-review"]');
  if (!current() || !current().closest("td").textContent.includes("bc12ef08") ||
      !["通过", "失败", "未获授权", "缺少证据", "另有 2 条"].every(label => find(selector).textContent.includes(label))) {
    throw Error("Missing backend, commit, unassigned count or outcome");
  }
  if (scenario.endsWith("-en")) {
    const table = get("table");
    find(".operator-identity").click();
    await waitFor(() => find("#account-links .console-language"), "No language control");
    const language = find("#account-links .console-language");
    language.value = "en";
    language.dispatchEvent(new Event("change", { bubbles: true }));
    await waitFor(() => ["Backend verification", "Passed", "Failed", "Not authorized", "No evidence", "View task"]
      .every(label => find(selector).textContent.includes(label)), "Backend checks failed to follow the language choice");
    find(".operator-identity").click();
    if (get("table") !== table || /[\u4e00-\u9fff]/.test(find(selector).innerText)) throw Error("Backend checks reset or mixed languages");
  } else {
    await waitFor(() => find(".project-first-review"), "Initial connection checks did not settle");
    const table = get("table"), before = location.href, reads = connectionReads;
    await fetch("/release-queue-head");
    await waitFor(() => find('.recent-projects a[href="/profile/43"]'), "The background queue did not arrive");
    await new Promise(requestAnimationFrame);
    if (location.href !== before || get("table") !== table || connectionReads !== reads || headReads) {
      throw Error("The background queue navigated or repeated the connection checks");
    }
    get("summary").click();
    await waitFor(() => !find(selector).open && !get("table"), "Collapsed verification retained task evidence");
    find('.sidebar a[href^="/tasks"]').click();
    await waitFor(() => new URLSearchParams(location.search).get("task") === "queue-head" &&
      byText(".detail-title h2", "Queue head"), "Returning to Tasks did not select the unchanged queue head");
    go(43);
    await open("fe-sdk");
    current().click();
    await waitFor(() => location.pathname === "/tasks" && location.search === "?project=43&task=check-review" &&
      byText(".group-title", "Queue head") && byText(".detail-title h2", "Check example") && find('.detail-actions [aria-label="重跑"]'),
      "Failed check did not lead to its task and existing retry control");
    go(43);
    await open("fe-sdk");
    mode = "denied";
    get(".pp-card-foot button").click();
    await waitFor(() => get(".inline-notice")?.textContent.includes("项目权限"), "Missing permission notice");
    if (get("table") || current() || find(selector).textContent.includes("fixture-hidden")) throw Error("Revocation retained old evidence");
    mode = "normal";
    get(".inline-notice button").click();
    await waitFor(current, "Evidence could not be rechecked");
    mode = "delayed";
    get(".pp-card-foot button").click();
    await waitFor(() => release && !get("table"), "Old response remained while rechecking");
    mode = "normal";
    go(44);
    await open("fe-icons");
    release();
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    if (get("a") || find(selector).textContent.includes("bc12ef08") ||
      ![...get("tbody").querySelectorAll("td")].every(cell => cell.textContent.includes("缺少证据"))) {
      throw Error("Late project results replaced the new project's empty evidence");
    }
    go(43);
    await open("fe-sdk");
  }
  await waitFor(() => current() && get("table") && find(".project-first-review"), "Final desktop evidence did not settle");
  await finish();
}

(async () => {
  try {
    await waitFor(() => document.readyState === "complete" && document.visibilityState === "visible",
      "The initial fixture document did not finish loading");
    if (scenario.startsWith("execution-checks")) return await verifyBackends();
    await waitFor(() => byText("button", "接入项目"), "Projects did not render the connect action");
    byText("button", "接入项目").click();
    await waitFor(() => find("dialog[open] #repo-pattern"), "Project search did not render");
    const input = find("#repo-pattern");
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "fe");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    const choice = (path) => find('input[aria-label="选择 ' + path + '"]');
    const enabled = (control) => control && !control.disabled;
    for (const path of ["sample/frontend/fe-sdk", "sample/ui/fe-icons"]) {
      await waitFor(() => enabled(choice(path)), "Search did not enable selection for " + path);
      choice(path).click();
      await waitFor(() => choice(path)?.checked, "Project selection did not apply for " + path);
    }
    const connectSelected = () => byText("dialog[open] .repo-foot button", "接入所选项目");
    await waitFor(() => byText("dialog[open] .repo-selection .repo-selected", "已选 2 个项目")
      && enabled(connectSelected()), "Connect action did not become ready for exactly two selected projects");
    connectSelected().click();
    const confirmSelected = () => byText("dialog[open] button", "确认接入 2 个");
    await waitFor(() => enabled(confirmSelected()), "Exact confirmation did not render");
    confirmSelected().click();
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
    if (scenario.startsWith("first-review-ready-desktop")) {
      const path = location.href;
      const checks = find(".project-review-readiness");
      const state = find(".project-first-review a").href;
      if (!byText(".sidebar a[href^='/tasks']", "任务") || !byText(".topbar .guide-button", "接入引导") ||
          !byText(".project-connection-checks", "核对站点、机器人与投递") || checks.lang !== "zh-CN") {
        throw Error("Chinese guide, navigation and project checks did not agree");
      }
      if (scenario.endsWith("-en")) {
        const account = find(".operator-identity");
        account.click();
        await waitFor(() => find('#account-links .console-language'), "Missing console language selector");
        const language = find('#account-links .console-language');
        language.value = "en";
        language.dispatchEvent(new Event("change", { bubbles: true }));
        await waitFor(() => checks.lang === "en" && byText(".project-connection-checks", "Check site, bot and delivery") &&
          byText(".topbar .guide-button", "Setup guide") && byText(".sidebar a[href^='/tasks']", "Tasks") &&
          byText(".project-review-readiness", "Last verification passed"), "Guide and readiness language diverged");
        account.click();
        window.dispatchEvent(new Event("languagechange"));
        await new Promise(requestAnimationFrame);
        if (location.href !== path || find(".project-review-readiness") !== checks ||
          find(".project-first-review a")?.href !== state || document.documentElement.lang !== "en" ||
          /[\u4e00-\u9fff]/.test(find(".pp-page").innerText)) throw Error("Language switch reset or mixed the project checks");
      }
    }
    await finish();
  } catch (error) {
    const pattern = find("#repo-pattern");
    const rows = [...document.querySelectorAll(".repo-table tbody tr")].slice(0, 8).map(row => {
      const control = row.querySelector("input[aria-label]");
      return { status: row.getAttribute("data-status"), label: control?.getAttribute("aria-label"),
        disabled: control?.disabled, checked: control?.checked };
    });
    await fetch("/visual-receipt", { method: "POST", body: JSON.stringify({
      scenario, error: String(error), state: {
        route: location.pathname, query: pattern?.value, dialogOpen: Boolean(find("dialog[open]")),
        matchingTable: Boolean(find(".repo-table")), rows,
      },
    }) });
  }
})();
`;

it.skipIf(!chrome || !visual)("captures the project onboarding result and first-review readiness in CI with synthetic responses", async () => {
  // Use the app's actual Vite entry, router, components and processed CSS.
  const { createServer: createViteServer } = await import(path.resolve(webRoot, "node_modules/vite/dist/node/index.js"));
  // Parallel browser suites start independent Vite optimizers. Keep their
  // dependency bundles separate while the first document is loading.
  const cacheDir = await mkdtemp(path.join(webRoot, "node_modules", ".vite-readiness-"));
  const vite = await createViteServer({
    root: webRoot,
    cacheDir,
    // Vite middleware still binds a standalone HMR socket unless WS itself is disabled.
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    appType: "custom",
  });
  const html = await readFile(path.join(webRoot, "index.html"), "utf8");
  let releaseHead!: () => void;
  const headReady = new Promise<void>(resolve => { releaseHead = resolve; });
  let receive: ((value: unknown) => void) | undefined;
  let projectRequests: Array<{ path: string; scenario: string; query: string | null; projectIds?: unknown; submitted: boolean }> = [];
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname.startsWith("/api/")) {
      let body = "";
      for await (const chunk of request) body += chunk;
      if (activeScenario.startsWith("execution-checks") && request.method !== "GET" &&
        url.pathname !== "/api/gitlab/projects/connect-status") writes++;
      if (url.pathname.startsWith("/api/gitlab/projects/connect") && projectRequests.length < 24) {
        const projectIds = url.pathname.endsWith("/connect-status") && body
          ? (JSON.parse(body) as { projectIds?: unknown }).projectIds : undefined;
        projectRequests.push({ path: url.pathname, scenario: activeScenario, query: url.searchParams.get("pattern"), projectIds, submitted });
      }
      if (activeScenario === "execution-checks-desktop" && url.pathname === "/api/task-groups") await headReady;
      const fixture = fixtureApi(url, body);
      response.writeHead(fixture.status ?? 200, { "content-type": "application/json" }).end(JSON.stringify(fixture.value));
    } else if (url.pathname === "/release-queue-head") {
      releaseHead();
      response.writeHead(204).end();
    } else if (url.pathname === "/visual-receipt" && request.method === "POST") {
      let body = "";
      for await (const chunk of request) body += chunk;
      const receipt = JSON.parse(body) as { scenario?: string };
      if (!receive || receipt?.scenario !== activeScenario) {
        response.writeHead(409).end();
        return;
      }
      receive(receipt);
      receive = undefined;
      response.writeHead(204).end();
    } else if (url.pathname === "/move-fixture-project" && request.method === "POST") {
      projectMoved = true;
      response.writeHead(204).end();
    } else if (url.pathname === "/visual-fixture.js") {
      response.writeHead(200, { "content-type": "application/javascript" }).end(browserScript);
    } else if (url.pathname.startsWith("/profile/") || url.pathname === "/projects") {
      const scenario = scenarios.find(item => item.route === url.pathname && item.name === url.searchParams.get("visual"));
      const page = scenario
        ? html.replace("<head>", '<head><script>Object.defineProperty(navigator, "language", { configurable:true, value:"zh-CN" })</script>')
          .replace("</body>", `<script defer src="/visual-fixture.js" data-scenario="${scenario.name}"></script></body>`)
        : html;
      response.writeHead(200, { "content-type": "text/html" }).end(await vite.transformIndexHtml(url.pathname, page));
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
      const execution = name.startsWith("execution-checks");
      submitted = execution;
      checkReads = [];
      writes = 0;
      bindingReads = 0;
      projectMoved = false;
      projectRequests = [];
      const profile = await mkdtemp(path.join(os.tmpdir(), "phase-four-review-readiness-"));
      const receipt = new Promise<unknown>((resolve) => { receive = resolve; });
      const child = spawn(chrome!, ["--headless", "--no-sandbox", "--disable-dev-shm-usage",
        ...consoleVisualChromeArgs, `--window-size=${width},${height}`, `--user-data-dir=${profile}`,
        `${origin}${route}?visual=${name}`], { stdio: "ignore" });
      const closed = once(child, "close");
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const observed = await Promise.race([
          receipt,
          closed.then(() => { throw new Error(`Chromium exited before ${name}`); }),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`No receipt for ${name}: ${JSON.stringify(projectRequests)}`)), 30_000);
          }),
        ]);
        if (observed && typeof observed === "object" && "error" in observed) {
          await captureConsoleVisual(profile, origin, area, `${name}-failure.png`, undefined, { width, height }).catch(() => undefined);
        }
        expect(observed, JSON.stringify(projectRequests)).toEqual({ scenario: name });
        expect(writes).toBe(execution ? 0 : 1);
        // Open twice, return from the task, lose access, recover, delay a
        // refresh, switch projects and return. Language alone needs no read.
        expect(checkReads).toEqual(!execution ? [] : name.endsWith("-en") ? [43] : [43, 43, 43, 43, 43, 43, 44, 43]);
        if (name.includes("forbidden") || name.includes("ready")) expect(bindingReads).toBe(1);
        if (name.includes("transferred")) expect(bindingReads).toBe(0);
        await captureConsoleVisual(profile, origin, area, `${name}.png`, undefined, {
          width, height, scrollTo: execution ? '[data-testid="execution-checks"]' : name.includes("first-review") && !name.includes("repair")
            ? ".project-review-readiness" : undefined,
          ...(execution && { check: `(() => {
            const panel = document.querySelector('[data-testid="execution-checks"]');
            const box = panel.getBoundingClientRect();
            return panel.open && box.top >= 0 && box.bottom <= innerHeight && panel.scrollWidth <= panel.clientWidth + 1;
          })()` }),
        });
      } finally {
        clearTimeout(timer);
        receive = undefined;
        child.kill();
        await closed.catch(() => undefined);
        await rm(profile, { force: true, recursive: true, maxRetries: 5 });
      }
    }
  } finally {
    await vite.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(cacheDir, { force: true, recursive: true, maxRetries: 5 });
  }
}, 150_000);
