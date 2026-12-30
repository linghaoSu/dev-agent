import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
// @ts-expect-error ws is used directly in the integration harnesses.
import { WebSocketServer } from "ws";
import { managementFixture } from "./helpers/project-management-fixture.ts";
import { runtimeFixture } from "./helpers/system-runtime-fixture.ts";
import { captureConsoleVisual, consoleVisualChromeArgs } from "./helpers/console-visual-capture.ts";

const require = createRequire(import.meta.url);
const esbuild = createRequire(require.resolve("../apps/web/node_modules/vite/package.json"))("esbuild") as {
  build(options: Record<string, unknown>): Promise<{ outputFiles: Array<{ text: string }> }>;
};
const chrome = process.env.WEBTTY_TEST_CHROMIUM;

const fixture = String.raw`
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import { App } from "./src/App.tsx";

// This shell fixture checks the Chinese accessibility labels and captures them.
Object.defineProperty(navigator, "language", { configurable: true, value: "zh-CN" });
const retiredSource = location.pathname === "/sources";
const simulateRefresh = new URL(location.href).searchParams.has("agy-reload");
const reloaded = simulateRefresh && performance.getEntriesByType("navigation")[0].type === "reload";
const manager = retiredSource || location.pathname === "/skills" || simulateRefresh;
const skillsEnabled = retiredSource || !manager;
const lifecycle = new URL(location.href).searchParams.has("credentials-lifecycle");
const verifiedToday = new Date();
verifiedToday.setHours(9, 12, 0, 0);
let interactiveStarts = 0;
let interactiveSession, offline = false;
const interactiveStops = [];
const copilotStarts = [], copilotCancels = [];
let finishOldPoll;
let releaseStarredQueue;
const starredQueuePending = new Promise(resolve => { releaseStarredQueue = resolve; });
const networkFetch = window.fetch.bind(window);
const responses = {
  "/api/auth/gitlab/me": {
    user: { id: 42, username: "alice", profileUrl: "https://gitlab.example.com/alice" },
    canWrite: manager, canManageAgentAuth: manager, skillRegistryEnabled: skillsEnabled,
    codingAgentAddons: simulateRefresh || (location.pathname === "/skills" && !lifecycle)
      ? [{ id: "addon-agy", displayName: "Google Antigravity CLI", login: ["apikey", "interactive"] }] : [],
    docsUrl: "https://example.com/docs",
  },
  "/api/approvals": { approvals: [] },
  "/api/project-stars": { projectIds: [] },
  "/api/task-groups": { groups: [] },
  "/api/projects/connected": { projects: [
    { projectId: 7, path: "ndx/frontend-engineering/vue-cli-plugins/fe-agent" },
    { projectId: 9, path: "infra/platform/gateway" },
  ], all: manager, upstream: [], scope: { integrated: 2, upstream: 0, mirrors: 0, lastScannedAt: null } },
  "/api/credential-targets": { targets: [], truncated: false },
  "/api/credential-targets/bound": { targets: [], degraded: false },
  "/api/auth-sources": { agents: [], readOnly: !manager },
  "/api/runners": { runners: [], defaultAgent: "codex", readOnly: !manager },
  "/api/credentials": { credentials: [
    { id: "healthy", label: "alice-codex", method: "apikey", agent: "codex",
      verifiedOk: true, verifiedAt: verifiedToday.toISOString(), createdAt: "2026-11-20T08:00:00Z", bindingCount: 1 },
    simulateRefresh
      ? { id: "stopped", label: "example-agy", method: "oauth", agent: "addon-agy", addonLoginMethod: "interactive",
          resumeLoginId: reloaded ? "existing" : undefined,
          createdAt: "2026-11-20T08:00:00Z" }
      : lifecycle
      ? { id: "stopped", label: "alice-claude", method: "oauth", agent: "claude", createdAt: "2026-11-20T08:00:00Z",
        disabledReason: "ax_backend_stopped_without_auth_sync" }
      : { id: "claude", label: "alice-claude", method: "oauth", agent: "claude", createdAt: "2026-11-20T08:00:00Z",
        verifiedOk: true, verifiedAt: "2026-11-20T09:00:00Z" },
    { id: lifecycle ? "expired" : "pending", label: "alice-copilot", method: "copilot",
      createdAt: "2026-11-23T08:00:00Z", copilotPending: true, copilotPendingExpired: lifecycle },
  ].map((row) => ({ ...row, ownerUsername: "alice", ownerGitlabUserId: 42, storageDir: "fixture-material-must-not-render" })) },
  "/api/credentials/healthy/verify": {
    verified: { ok: true, at: verifiedToday.toISOString(), code: "verified", message: "验证通过" },
    detail: "Runner credential probe completed.",
  },
  "/api/skills/v1/sources": { sources: [] },
};
${runtimeFixture}
${managementFixture}
window.fetch = (input, options) => {
  const url = new URL(input, location.origin);
  const pathname = url.pathname;
  if (!pathname.startsWith("/api/")) return networkFetch(input, options);
  if (managementEntry) {
    const data = managementApi(url, options);
    if (data instanceof Response) return Promise.resolve(data);
    if (data) return Promise.resolve(Response.json(data));
  }
  if (location.pathname === "/settings/system") {
    const systemResponse = runtimeResponse(pathname, options, url);
    if (systemResponse) return Promise.resolve(systemResponse);
  }
  if (lifecycle && pathname === "/api/task-groups" && url.searchParams.get("scope") === "starred") {
    return starredQueuePending.then(() => Response.json(responses[pathname]));
  }
  if (pathname === "/api/credentials/healthy/usage") {
    const from = url.searchParams.get("from") ?? "2026-11-21";
    const to = url.searchParams.get("to") ?? "2026-12-20";
    if (from > to) return Promise.resolve(Response.json({ error: "日期范围无效" }, { status: 400 }));
    const tasks = from === "2026-12-27" && to === "2026-12-28" ? credentialUsage.tasks.filter(task => task.reference === "!42") : [];
    return Promise.resolve(Response.json({ from, to, tasks, totalTokens: tasks[0]?.totalTokens ?? 0, unallocatedTaskCount: 0 }));
  }
  if (pathname === "/api/credentials/stopped/interactive-login") {
    if (offline) return Promise.reject(new TypeError("Failed to fetch"));
    if (options?.method === "DELETE") {
      interactiveStops.push(url.search);
      interactiveSession.status = "closed";
      interactiveSession.verified = { ok: false, code: "login_abandoned", message: "已放弃本次登录" };
      return Promise.resolve(new Response(null, { status: 204 }));
    }
    if (options?.method !== "POST") return Promise.resolve(Response.json({ session: interactiveSession }));
    interactiveStarts += 1;
    return Promise.resolve(Response.json({ error: "测试用 Runner 暂时不可用" }, { status: 503 }));
  }
  if (pathname === "/api/credentials/copilot/device-flow") {
    const { credentialId } = JSON.parse(options.body);
    copilotStarts.push(credentialId);
    return Promise.resolve(Response.json({
      credentialId, deviceCode: "synthetic-" + copilotStarts.length, userCode: "TEST-" + credentialId,
      verificationUri: "https://example.test/device", intervalSeconds: 0, expiresInSeconds: copilotStarts.length === 2 ? -1 : 900,
    }));
  }
  if (pathname.endsWith("/copilot/device-flow/cancel")) {
    copilotCancels.push(JSON.parse(options.body).deviceCode);
    return Promise.resolve(new Response(null, { status: 204 }));
  }
  if (pathname === "/api/credentials/second/copilot/device-flow/poll") {
    return new Promise(resolve => { finishOldPoll = () => resolve(Response.json({ pending: false })); });
  }
  if (pathname === "/api/credentials/expired/copilot/device-flow/poll") {
    const credential = responses["/api/credentials"].credentials.find(row => row.id === "expired");
    Object.assign(credential, { verifiedOk: true, copilotPending: false, copilotPendingExpired: false });
    return Promise.resolve(Response.json({ pending: false, credential }));
  }
  if (pathname in responses) return Promise.resolve(Response.json(responses[pathname]));
  return Promise.resolve(Response.json({ error: "Unconfigured fixture endpoint" }, { status: 404 }));
};
createRoot(document.getElementById("root")).render(<BrowserRouter><App /></BrowserRouter>);

function check(condition, message) {
  if (!condition) throw new Error(message);
}
async function waitFor(check, description) {
  const deadline = performance.now() + 4000;
  while (!check()) {
    if (performance.now() >= deadline) throw new Error(description);
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }
}
async function capture(name) {
  if (name.endsWith("-light")) {
    await new Promise(requestAnimationFrame);
    await Promise.allSettled(document.getAnimations().filter(a => a instanceof CSSTransition).map(a => a.finished));
    await new Promise(requestAnimationFrame);
  }
  const response = await fetch("/capture/" + name);
  if (!response.ok) throw new Error(name + ": " + await response.text());
}
const nav = () => document.querySelector(".nav-list");
const navLink = (path) => nav()?.querySelector('a[href^="' + path + '"]');
const account = () => document.querySelector(".operator-identity");
const accountKey = (key) => document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
const accountLink = (hash) => document.querySelector('#account-links a[href$="' + hash + '"]');
const pathname = () => location.pathname;
const returnLink = () => document.querySelector(".settings-return");
const keyEscape = (control) => control.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));

async function runFixture() {
try {
  if (simulateRefresh) {
    let transport;
    const input = [];
    window.WebSocket = class extends WebSocket {
      constructor(...args) {
        super(...args);
        if (this.url.includes("/interactive-login/session")) transport = this;
      }
      send(data) {
        if (this === transport) input.push(data);
        super.send(data);
      }
    };
    interactiveSession = { sessionId: "existing", credentialId: "stopped", agent: "addon-agy", status: "running",
      websocketPath: "/api/credentials/stopped/interactive-login/session?sessionId=existing",
      expiresAt: new Date(Date.now() + 600000).toISOString() };
    const open = () => document.querySelector('[data-testid="cred-login-stopped"]');
    const finish = () => document.querySelector('[data-testid="cred-login-finish-stopped"]');
    const abandon = () => document.querySelector('[data-testid="cred-login-abandon-stopped"]');
    const paste = text => {
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", text);
      document.querySelector(".terminal-frame .xterm-helper-textarea")
        .dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
    };
    await waitFor(open, "AGY login control missing");
    check(open().textContent.trim() === (reloaded ? "继续原登录" : "交互登录"), "AGY login action did not reflect the active session");
    check(!document.querySelector('[data-testid="cred-login-dialog-stopped"]'), "Reopened the terminal without a click");
    if (open().closest("details")) open().closest("details").open = true;
    open().click();
    await waitFor(() => transport?.readyState === WebSocket.OPEN && finish() && abandon(), "AGY socket did not open");
    check(finish().disabled && abandon().disabled, "WebSocket upgrade alone enabled stopping another terminal");
    finish().click();
    abandon().click();
    paste("before");
    check(!input.length && !interactiveStops.length, "The unaccepted terminal forwarded input or stopped the session");
    await fetch("/login-accept");
    await waitFor(() => finish()?.textContent === "完成并验证" && !finish().disabled && !abandon().disabled,
      "AGY terminal did not accept the first server frame");
    paste("after");
    check(input.join("") === "after", "Terminal input was lost or replayed");
    check(!interactiveStarts && !interactiveStops.length, "Reload started or stopped a second login");
    if (!reloaded) {
      location.reload();
      return;
    }
    interactiveSession.status = "closed";
    interactiveSession.verified = { ok: true, code: "verified", message: "原登录验证成功" };
    delete responses["/api/credentials"].credentials.find(row => row.id === "stopped").resumeLoginId;
    await fetch("/login-complete");
    await waitFor(() => finish()?.textContent === "关闭并验证" && !finish().disabled && abandon().disabled,
      "A completed login could not be inspected");
    finish().click();
    await waitFor(() => document.querySelector('[data-testid="cred-row-stopped"] .cred-note')?.textContent === "原登录验证成功",
      "The original session verdict was not displayed");
    check(!interactiveStarts && !interactiveStops.length, "Reading the completed login issued a write");
    await fetch("/receipt", { method: "POST", body: JSON.stringify({ manager }) });
    return;
  }
  if (managementEntry) {
    await checkManagement();
    await fetch("/receipt", { method: "POST", body: JSON.stringify({ manager }) });
    return;
  }
  if (pathname() === "/settings/credentials") {
    await waitFor(() => navLink("/settings/credentials")?.getAttribute("aria-current") === "page", "Direct credentials link did not open settings");
    check(returnLink().getAttribute("href") === "/tasks", "Direct links should return to Tasks");
    returnLink().click();
    await waitFor(() => pathname() === "/tasks", "Could not leave direct credentials link");
    await fetch("/receipt", { method: "POST", body: JSON.stringify({ manager }) });
    return;
  }
  await waitFor(() => nav() && pathname() === "/tasks" && navLink("/tasks")?.getAttribute("aria-current") === "page",
    "Task navigation did not commit after opening the console");
  // The settings and More disclosures close in App's location effect.
  // Settle the redirect away from a disabled section before opening either.
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  check(Boolean(navLink("/skills")) === skillsEnabled, "Optional skill registry link did not follow runtime support");
  check(!navLink("/sources") && !document.querySelector(".artifact-sources-view"),
    "Retired design sources appeared in the console");
  const more = nav().querySelector(".nav-more");
  const system = navLink("/settings/system");
  check(!navLink("/settings/personal") && !navLink("/settings/credentials") && !navLink("/settings/project"),
    "A superseded settings destination remains in the main navigation");
  check(system.getBoundingClientRect().width === 0, "More destinations are displayed in the main list");
  more.click();
  await waitFor(() => system.getBoundingClientRect().width > 0 &&
    system.textContent.trim() === (manager ? "系统管理" : "部署状态"), "More did not show the role-specific system destination");
  if (lifecycle) {
    releaseStarredQueue();
    await waitFor(() => new URL(location.href).searchParams.get("scope") === "all", "Empty starred scope did not fall back");
    await new Promise(resolve => requestAnimationFrame(resolve));
    check(more.getAttribute("aria-expanded") === "true" && system.getBoundingClientRect().width > 0,
      "Automatic queue fallback closed the More navigation");
  }
  check(nav().querySelector("a.nav-profile")?.getBoundingClientRect().width > 0, "The GitLab profile link was lost");
  if (retiredSource) {
    const primaryPaths = Array.from(nav().querySelectorAll(":scope > a"), (link) => new URL(link.href).pathname);
    check(primaryPaths.join(",") === "/tasks,/projects,/dashboard,/skills",
      "The four primary destinations changed when design sources were retired");
    check(!navLink("/sources"), "More navigation exposed the retired design-source link");
    await capture("retired-source-desktop");
    await capture("retired-source-narrow");
    await fetch("/receipt", { method: "POST", body: JSON.stringify({ manager }) });
    return;
  }
  const beforeSystem = location.pathname + location.search + location.hash;
  system.click();
  await waitFor(() => pathname() === "/settings/system" &&
    document.querySelector(".topbar h1")?.textContent === (manager ? "系统管理" : "部署状态"),
  "System destination changed across navigation");
  await verifyRuntime();
  check(returnLink().getAttribute("href") === beforeSystem, "System settings lost the origin");
  returnLink().click();
  await waitFor(() => location.pathname + location.search + location.hash === beforeSystem &&
    system.getBoundingClientRect().width === 0, "System settings did not restore the console");

  if (!manager) {
    const origin = location.pathname + location.search + location.hash;
    await capture("desktop-dark");
    account().focus();
    account().click();
    await waitFor(() => account().getAttribute("aria-expanded") === "true", "Account did not open");
    check([...document.querySelectorAll("#account-links a")].map((a) => a.textContent.trim()).join(" ") === "偏好 凭证", "Account destinations did not match the design");
    await capture("desktop-account");
    accountKey("ArrowDown");
    await waitFor(() => document.activeElement === accountLink("#preferences"), "ArrowDown did not focus preferences");
    accountKey("ArrowUp");
    await waitFor(() => document.activeElement === accountLink("/settings/credentials"), "ArrowUp did not wrap to credentials");
    accountKey("ArrowDown");
    await waitFor(() => document.activeElement === accountLink("#preferences"), "ArrowDown did not wrap to preferences");
    keyEscape(accountLink("#preferences"));
    await waitFor(() => account().getAttribute("aria-expanded") === "false" && document.activeElement === account(), "Escape did not restore account trigger focus");
    account().click();
    await waitFor(() => account().getAttribute("aria-expanded") === "true", "Account did not reopen");
    accountLink("/settings/credentials").click();
    await waitFor(() => pathname() === "/settings/credentials" && document.activeElement?.id === "credentials", "Credentials did not open and focus the target");
    await waitFor(() => document.querySelector('[data-testid="cred-row-healthy"]'), "Read-only credential list did not load");
    check(!document.querySelector('[data-testid="cred-new"]') && !document.querySelector(".credential-row-menu"),
      "Read-only credential list exposed a write action");
    check([...nav().querySelectorAll("a")].map(a => a.textContent.trim()).join(" ") === "任务 偏好 我的凭证", "Personal settings were mixed with global navigation");
    check(returnLink().getAttribute("href") === origin, "Settings did not preserve the URL search and hash");
    returnLink().click();
    await waitFor(() => location.pathname + location.search + location.hash === origin, "Settings did not return to the original URL");
    history.back();
    await waitFor(() => pathname() === "/settings/credentials", "Browser Back did not re-open credentials");
    history.forward();
    await waitFor(() => location.pathname + location.search + location.hash === origin, "Browser Forward did not restore tasks");

    await capture("narrow-dark");
    document.querySelector('button[aria-label="切换到浅色主题"]').click();
    await waitFor(() => document.documentElement.dataset.theme === "light", "Light theme did not apply");
    await capture("narrow-light");
    check(innerWidth <= 900, "Native viewport did not use the compact shell");
    const links = [...nav().querySelectorAll(":scope > a")];
    const [top] = links.map((link) => link.getBoundingClientRect().top);
    check(links.length === 4 && links.every((link) => link.getBoundingClientRect().top === top), "Primary destinations wrapped on the narrow viewport");
    check(nav().getBoundingClientRect().height <= 48, "Narrow navigation took more than a single row");
    const more = nav().querySelector(".nav-more");
    more.focus();
    more.click();
    const approvals = navLink("/approvals");
    await waitFor(() => approvals.getBoundingClientRect().width > 0, "More did not reveal approvals");
    approvals.focus();
    keyEscape(approvals);
    await waitFor(() => more.getAttribute("aria-expanded") === "false" && document.activeElement === more, "Escape did not restore More trigger focus");
    more.click();
    await waitFor(() => approvals.getBoundingClientRect().width > 0, "More did not reopen");
    await capture("narrow-utilities");
    approvals.click();
    await waitFor(() => pathname() === "/approvals", "Approvals did not open from More");
    await waitFor(() => document.querySelector('[aria-label="分组方式"]') &&
      [...document.querySelectorAll(".approvals-view button")].some(button => button.textContent.includes("全部人")),
    "The full approval scope and grouping were lost");
    navLink("/projects").click();
    await waitFor(() => pathname() === "/projects" && navLink("/projects").getAttribute("aria-current") === "page" &&
      document.querySelector('.project-tree a[href="/profile/7"]'), "Projects did not open from primary navigation");
    document.activeElement?.blur();
    await capture("desktop-projects-light");
    await capture("narrow-projects-light");
    const projectSettings = document.querySelector('.project-directory a[href="/projects/manage"]');
    projectSettings.click();
    await waitFor(() => pathname() === "/projects/manage" && document.querySelector('[aria-label="绑定范围类型"]'),
      "Project and group settings did not open from Projects");
    const group = [...document.querySelectorAll('[aria-label="绑定范围类型"] button')].find(button => button.textContent === "群组");
    group.click();
    await waitFor(() => group.getAttribute("aria-pressed") === "true", "The group scope is no longer selectable");
    await capture("desktop-project-settings-light");
    await capture("narrow-project-settings-light");
    returnLink().click();
    await waitFor(() => pathname() === "/projects", "Project settings did not return to Projects");
    account().click();
    await waitFor(() => account().getAttribute("aria-expanded") === "true", "Account did not open in Projects");
    accountLink("#preferences").click();
    await waitFor(() => location.hash === "#preferences" && document.activeElement?.id === "preferences", "Preferences did not open and focus the target");
    check(returnLink().getAttribute("href").startsWith("/projects"), "Return link did not update after navigating projects");
    navLink("/settings/credentials").click();
    await waitFor(() => navLink("/settings/credentials")?.getAttribute("aria-current") === "page", "Personal navigation did not switch to credentials");
    returnLink().click();
    await waitFor(() => pathname() === "/projects", "Switching settings lost the return destination");
  } else {
    account().focus();
    account().click();
    await waitFor(() => account().getAttribute("aria-expanded") === "true",
      "Manager account did not open after navigation settled");
    accountLink("/settings/credentials").click();
    const primary = (id) => document.querySelector('[data-testid="cred-row-' + id + '"] .cred-acts > button:last-of-type');
    await waitFor(() => pathname() === "/settings/credentials" && primary("healthy"), "Writable credential page did not load");
    check(document.querySelector('[data-testid="cred-new"]'), "Create credential did not appear");
    check(primary("healthy").textContent.trim() === "验证", "Healthy credential did not offer verification");
    check(document.querySelector('[data-testid="cred-row-healthy"] .cred-acts > [data-testid="cred-audit-healthy"]'),
      "Healthy credential history is missing from the row");
    check(!document.body.textContent.includes("fixture-material-must-not-render"), "Credential material reached the page");
    if (lifecycle) {
      check(primary("stopped").textContent.trim() === "交互登录" && primary("expired").textContent.trim() === "重新授权",
        "Recovery or expiry actions did not follow their credential state");
      primary("healthy").click();
      const row = document.querySelector('[data-testid="cred-row-healthy"]');
      await waitFor(() => row.querySelector(".cred-note")?.textContent === "验证通过" &&
        row.querySelector(".cred-detail pre")?.textContent === "Runner credential probe completed.", "Verify notice and redacted probe were not rendered together");
      const checked = () => {
        const note = row.querySelector(".cred-note").getBoundingClientRect();
        const detail = row.querySelector(".cred-detail").getBoundingClientRect();
        return note.height > 0 && detail.height > 0 && note.bottom <= detail.top;
      };
      check(checked(), "Verify notice and probe detail overlap");
      await capture("credentials-verify-narrow");
      primary("stopped").click();
      await waitFor(() => interactiveStarts === 1 && document.querySelector('[data-testid="cred-row-stopped"] [role="alert"]'),
        "Interactive login did not use the recovering credential");
      // The server drops the first socket without a close frame. A failed
      // lookup while offline must still leave the original attempt resumable.
      const login = (sessionId) => ({
        sessionId, credentialId: "stopped", agent: "claude", status: "running",
        websocketPath: "/api/credentials/stopped/interactive-login/session?sessionId=" + sessionId,
        expiresAt: new Date(Date.now() + 600000).toISOString(),
      });
      const dialog = () => document.querySelector('[data-testid="cred-login-dialog-stopped"]');
      const notice = () => document.querySelector('[data-testid="cred-row-stopped"] .cred-note')?.textContent;
      const resumable = () => !dialog() && primary("stopped").textContent.trim() === "继续原登录";
      const connected = () => dialog()?.querySelector('[data-testid="cred-login-finish-stopped"]')?.textContent === "完成并验证";
      interactiveSession = login("original");
      primary("stopped").click();
      await waitFor(resumable, "An interrupted socket did not offer to resume the login");
      offline = true;
      primary("stopped").click();
      await waitFor(() => resumable() && notice()?.includes("网络恢复"), "An offline retry lost the paused login");
      offline = false;
      primary("stopped").click();
      await waitFor(connected, "Original login terminal did not reconnect");
      dialog().dispatchEvent(new Event("cancel", { cancelable: true }));
      await waitFor(resumable, "Dismissing the terminal lost the paused login");
      interactiveSession.status = "closed";
      interactiveSession.verified = { ok: true, code: "verified", message: "原登录验证成功", at: verifiedToday.toISOString() };
      Object.assign(responses["/api/credentials"].credentials.find(row => row.id === "stopped"), {
        disabledReason: undefined, verifiedOk: true, verifiedAt: verifiedToday.toISOString(),
      });
      primary("stopped").click();
      await waitFor(() => !dialog() && primary("stopped").textContent.trim() === "验证" && notice() === "原登录验证成功",
        "A completed login did not refresh its credential and show the original verdict");
      check(interactiveStarts === 1 && !interactiveStops.length, "Recovery started or stopped a login");
      interactiveSession = login("discard");
      document.querySelector('[data-testid="cred-login-stopped"]').click();
      await waitFor(connected, "The next login did not attach");
      document.querySelector('[data-testid="cred-login-abandon-stopped"]').click();
      await waitFor(() => !dialog() && notice() === "已放弃本次登录", "Abandon offered to resume a closed login");
      check(interactiveStops.join() === "?sessionId=discard&abandon=1", "Abandon stopped the wrong attempt");
      interactiveSession = login("elsewhere");
      document.querySelector('[data-testid="cred-login-stopped"]').click();
      const detach = () => document.querySelector('[data-testid="cred-login-detach-stopped"]');
      await waitFor(detach, "A second viewer was not refused");
      detach().click();
      await waitFor(() => !dialog() && notice()?.includes("其他页面"), "Second viewer could not leave safely");
      check(interactiveStops.length === 1 && interactiveSession.status === "running", "Second viewer stopped the original login");
      // Add the second pending row on the next list refresh, after the existing verification capture.
      responses["/api/credentials"].credentials.push({
        id: "second", label: "alice-second", method: "copilot", ownerUsername: "alice", ownerGitlabUserId: 42,
        createdAt: "2026-11-24T08:00:00Z", copilotPending: true,
      });
      primary("healthy").click();
      await waitFor(() => primary("second"), "Second pending credential was not loaded");
      const code = () => document.querySelector('[data-testid="cred-copilot-code"]')?.textContent;
      const close = () => document.querySelector('[data-testid="cred-copilot-close"]').click();
      primary("second").click();
      await waitFor(() => code() === "TEST-second" && finishOldPoll, "Second row did not start its own authorization");
      close();
      await waitFor(() => !code() && copilotCancels.length === 1, "Cancellation did not target the pending attempt");
      primary("expired").click();
      await waitFor(() => code() === "TEST-expired" && document.querySelector('[data-testid="cred-copilot-dialog"] [role="alert"]'),
        "The expired attempt did not offer a retry");
      finishOldPoll();
      await new Promise(resolve => requestAnimationFrame(resolve));
      check(code() === "TEST-expired", "A cancelled poll took over a later dialog");
      close();
      await waitFor(() => !code() && copilotCancels.length === 2, "The expired attempt did not close");
      primary("expired").click();
      await waitFor(() => document.querySelector('[data-testid="cred-copilot-done"]'), "The selected credential did not finish");
      close();
      await waitFor(() => primary("expired").textContent.trim() === "验证", "The connected row was not refreshed");
      check(primary("second").textContent.trim() === "完成授权" && copilotStarts.join() === "second,expired,expired" &&
        copilotCancels.join() === "synthetic-1,synthetic-2", "The authorization changed another pending row");
      const menu = document.querySelector('[data-testid="cred-row-second"] .credential-row-menu');
      menu.querySelector("summary").click();
      menu.querySelector('[data-testid="cred-delete-second"]').click();
      await waitFor(() => document.querySelector('[data-testid="cred-delete-dialog"]')?.open, "Pending credential skipped delete confirmation");
    } else {
      check(document.querySelectorAll(".credential-type-icon").length === 3, "Credential type icons are missing");
      check(document.querySelector('[data-testid="cred-row-claude"]').textContent.includes("已验证可用") &&
        document.querySelector('[data-testid="cred-row-pending"]').textContent.includes("待完成 GitHub 授权"), "Design scenario did not include both verified rows and pending Copilot");
      await capture("credentials-desktop");
      await capture("credentials-wide");
      await capture("credentials-narrow");
      const menu = document.querySelector('[data-testid="cred-row-healthy"] .credential-row-menu');
      menu.querySelector("summary").click();
      await waitFor(() => menu.open && menu.querySelector('[data-testid="cred-delete-healthy"]').getBoundingClientRect().width > 0, "Credential delete is missing from the row menu");
      await capture("credentials-narrow-menu");
      keyEscape(menu.querySelector("summary"));
      await waitFor(() => !menu.open && document.activeElement === menu.querySelector("summary"), "Escape did not close the row menu");
      document.querySelector('button[aria-label="切换到浅色主题"]').click();
      await waitFor(() => document.documentElement.dataset.theme === "light", "Light credentials theme did not apply");
      await capture("credentials-narrow-light");
      document.querySelector('[data-testid="cred-audit-healthy"]').click();
      const usage = () => document.querySelector('[data-testid="cred-usage-panel"]');
      await waitFor(() => usage()?.querySelector(".empty-hint")?.textContent.includes("暂无可归属到这条凭证的任务用量"),
        "Personal credential did not show empty usage");
      usage().querySelector('input[name="from"]').value = "2026-12-27";
      usage().querySelector('button[type="submit"]').click();
      await waitFor(() => usage()?.querySelector('[role="alert"]')?.textContent.includes("日期范围无效"),
        "Personal credential did not show the failed query");
      usage().querySelector('input[name="to"]').value = "2026-12-28";
      usage().querySelector('button[type="submit"]').click();
      await waitFor(() => usage()?.querySelector('[data-testid="cred-usage-tasks"] a')?.textContent.includes("!42"),
        "Personal credential did not query the selected dates");
      document.querySelector(".cred-audit-drawer .auth-confirm-foot button").click();
      await waitFor(() => !usage(), "Personal credential history stayed open");
      document.querySelector('[data-testid="cred-new"]').click();
      await waitFor(() => document.querySelector('[data-testid="cred-dialog"]')?.open, "New credential dialog did not open");
      const form = document.querySelector('[data-testid="cred-dialog"]');
      const source = form.querySelector('[data-testid="cred-source-select"]');
      source.value = "addon-agy";
      source.dispatchEvent(new Event("change", { bubbles: true }));
      const method = label => [...form.querySelectorAll('[aria-label="凭证类型"] button')].find(button => button.textContent === label);
      await waitFor(() => form.querySelector('input[type="password"]')?.placeholder.includes("Gemini API Key"), "AGY key input missing");
      check(source.selectedOptions[0]?.textContent === "Google Antigravity CLI · addon-agy" &&
        method("API Key")?.disabled === false && method("登录产物 JSON")?.disabled && method("交互式登录")?.disabled === false,
        "AGY should offer API Key and interactive login only");
      method("交互式登录").click();
      await waitFor(() => form.querySelector('[data-testid="cred-interactive-note"]')?.textContent.includes("Google 授权链接"),
        "Selecting AGY interactive login did not show the Google authorization instructions");
      const name = form.querySelector('input[type="text"]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(name, "agy-demo");
      name.dispatchEvent(new Event("input", { bubbles: true }));
      await waitFor(() => method("交互式登录").getAttribute("aria-pressed") === "true" &&
        form.querySelector('.auth-confirm-foot .btn-primary:not(:disabled)')?.textContent === "保存并登录" &&
        !form.querySelector('input[type="password"], textarea'), "AGY interactive login still requires credential material");
      await capture("credentials-agy-interactive-light");
    }
  }
  await fetch("/receipt", { method: "POST", body: JSON.stringify({ manager }) });
} catch (error) {
  await fetch("/receipt", { method: "POST", body: JSON.stringify({ error: String(error) }) });
}
}
await runFixture();
`;

it.skipIf(!chrome).each([
  ["/settings/credentials?credentials-lifecycle=1&agy-reload=1", true],
  ["/tasks?scope=all&filter=failed#queue", false],
  ["/settings/credentials", false],
  ["/settings/project?label=untrusted&slot=review&skill=example%3Acheck", false],
  ["/skills", true],
  ["/skills?credentials-lifecycle=1", true],
  ["/sources", true],
] as const)("has accessible responsive navigation, settings return and feature gates from %s", async (entry, manager) => {
  const bundle = await esbuild.build({
    bundle: true, write: false, jsx: "automatic", platform: "browser", format: "esm",
    define: { "import.meta.env.DEV": "false", __CI_AGENT_BUILD_SHA__: JSON.stringify("feed".repeat(10)) },
    alias: { "@": path.resolve("apps/web/src") },
    stdin: { contents: fixture, loader: "tsx", resolveDir: path.resolve("apps/web") },
  });
  const profile = await mkdtemp(path.join(os.tmpdir(), "console-shell-chromium-"));
  const [stylesheet, darkLogo, lightLogo, systemStylesheet] = await Promise.all([
    readFile("apps/web/src/styles.css", "utf8"), readFile("apps/web/public/logo-dark.svg"), readFile("apps/web/public/logo.svg"),
    readFile("apps/web/src/views/settings/system-settings.css", "utf8"),
  ]);
  let report!: (value: unknown) => void;
  const receipt = new Promise<unknown>((resolve) => { report = resolve; });
  type LoginSocket = { send(text: string): void; close(code: number, reason: string): void; terminate(): void };
  let loginSocket: LoginSocket | undefined;
  const loginConnections: string[] = [];
  const server = createServer(async (request, response) => {
    const url = request.url ?? "/";
    if (url === "/login-accept" && loginSocket) {
      loginSocket.send(loginConnections.length === 1 ? "" : "Continue signing in");
      response.writeHead(204).end();
    } else if (url === "/login-complete" && loginSocket) {
      loginSocket.close(1000, "Login session closed");
      response.writeHead(204).end();
    } else if (url === "/fixture.js") {
      response.writeHead(200, { "content-type": "application/javascript" }).end(bundle.outputFiles[0]!.text);
    } else if (url === "/console.css") {
      response.writeHead(200, { "content-type": "text/css" }).end(stylesheet + systemStylesheet);
    } else if (url === "/logo.svg" || url === "/logo-dark.svg") {
      response.writeHead(200, { "content-type": "image/svg+xml" }).end(url === "/logo.svg" ? lightLogo : darkLogo);
    } else if (url.startsWith("/capture/")) {
      const frame = url.slice("/capture/".length);
      const credentialFrame = frame.startsWith("credentials");
      const wideProjectFrame = frame.includes("-project-settings-") || frame.includes("-projects-");
      const narrow = frame.includes("narrow");
      const runtime = /^(system|worker|routes|variables|version|registry|addons|override)-/.test(frame);
      const viewport = runtime ? {
        width: frame === "system-dark" ? 1920 : 1440, height: frame === "system-dark" ? 1080 : 900,
        check: `(() => {
          const tables = [...document.querySelectorAll("#system-runners .runtime-table, #system-workers .runtime-table")];
          const rail = document.querySelector(".system-rail");
          const inactive = getComputedStyle(rail.querySelector("button:not([aria-current]):not(:hover)"));
          if (inactive.backgroundColor !== "rgba(0, 0, 0, 0)" || parseFloat(inactive.borderWidth) ||
              parseFloat(inactive.paddingLeft) < 12 || rail.getBoundingClientRect().width !== 148)
            return "Deployment sections lost the shared navigation styles";
          const tablesFit = tables.length === 2 && tables.every(t => t.scrollWidth <= t.clientWidth + 1);
          if (!tablesFit || document.documentElement.scrollWidth > innerWidth) return "Runtime overflow";
          const rect = el => el.getBoundingClientRect();
          for (const button of document.querySelectorAll(".runtime-panel .btn")) {
            if (!button.getClientRects().length) continue;
            const b = rect(button), t = rect(button.closest(".runtime-panel"));
            if (b.height < 32 || parseFloat(getComputedStyle(button).paddingLeft)<12 || t.right - b.right < (button.closest("table") ? 12 : -1))
              return "Runtime button inset: " + button.textContent;
          }
          const runner = rect(tables[0]), worker = rect(tables[1]);
          if (Math.abs(runner.width - worker.width)>1 || Math.abs(runner.left - worker.left)>1) return "Misaligned runtime tables";
          const pane = rect(document.querySelector(".view-scroll"));
          const part = ${JSON.stringify(frame.split("-")[0])};
          if (["routes","variables","registry","version","addons","override"].includes(part)) {
            const section = document.querySelector("#system-" + part);
            const box = rect(section), heading = rect(section.querySelector("h3"));
            const reference = rect(document.querySelector("#system-runners"));
            if (window.scrollY || heading.top < pane.top-1 || heading.bottom > pane.bottom ||
                Math.abs(box.left-reference.left)>1 || Math.abs(box.width-reference.width)>1 || section.scrollWidth > section.clientWidth+1)
              return "Diagnostics heading offscreen or misaligned: " + part;
            if (part==="routes") {
              const editor=section.querySelector("details[open] .runner-route");
              if (!editor || rect(editor).top < pane.top || rect(editor).bottom > pane.bottom) return "Route editor outside viewport";
              for (const action of editor.querySelectorAll("button,a")) {
                if (rect(action).height<32 || rect(editor).right-rect(action).right<12) return "Route action inset";
              }
            }
            if (part==="override") {
              const form = section.querySelector("details[open] form");
              const action = rect(form.querySelector("[type=submit]"));
              const field = rect(form.querySelector("input:last-of-type"));
              if (field.left-box.left<12 || box.right-action.right<12 || action.left-field.right<8 ||
                  action.bottom>pane.bottom || action.top<heading.bottom+12) return "Scope editor action spacing";
              const scroller = document.querySelector(".view-scroll");
              const remaining = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop;
              const inset = parseFloat(getComputedStyle(section).scrollMarginTop) || 0;
              if (box.top > pane.top + inset + 1 && remaining > 1) return "Scope navigation stopped before the target";
              if (section.textContent.includes("继承时为") || !section.textContent.includes("当前生效：开启") ||
                  !section.textContent.includes("生成时机：打开时生成")) return "Missing or repeated inherited settings";
              return {measurements:{width:innerWidth,height:innerHeight,sectionLeft:box.left,sectionWidth:box.width,
                headingTop:heading.top,sectionTop:box.top,paneTop:pane.top,inset,remaining}};
            }
            if (part==="version") {
              const copy=rect(section.querySelector('[data-testid="version-info-copy"]'));
              if (Math.abs(copy.right-box.right)>1 || Math.abs(copy.top+copy.height/2-heading.top-heading.height/2)>1)
                return "Copy button outside heading";
            }
            if (part==="addons") {
              const list=section.querySelector(".runtime-table");
              if (!list || list.scrollWidth>list.clientWidth+1) return "Add-on release table overflow";
              if (rect(section.querySelector('[data-testid="addon-withdrawal"] summary')).bottom>pane.bottom)
                return "Pilot withdrawal is offscreen";
            }
            if (part==="registry") {
              const list=section.querySelector(".runtime-table");
              if (list.scrollWidth>list.clientWidth+1) return "Credentials table overflow";
              for (const actions of section.querySelectorAll(".admin-creds-acts, .auth-confirm-foot")) {
                const a=rect(actions.firstElementChild), b=rect(actions.lastElementChild);
                if ((actions.childElementCount>1 && b.left-a.right<8) || rect(actions.parentElement).right-b.right<12)
                  return "Credential actions too close";
              }
              if (${frame === "registry-usage-light"}) {
                const drawer=section.querySelector(".cred-audit-drawer[open]");
                const tasks=drawer?.querySelector('[data-testid="cred-usage-tasks"]');
                if (!tasks || !rect(tasks).width || rect(drawer).top<0 || rect(drawer).bottom>innerHeight+1 ||
                    drawer.scrollWidth>drawer.clientWidth+1 || rect(tasks).right>rect(drawer).right+1)
                  return "Credential usage dialog or task table outside viewport";
              }
            }
            return {measurements:{width:innerWidth,height:innerHeight,sectionLeft:box.left,sectionWidth:box.width,headingTop:heading.top}};
          }
          const focused = ${frame.startsWith("worker")} ? rect(document.querySelector("#worker-node-alpha .btn-danger")) : runner;
          const table = ${frame.startsWith("worker")} ? worker : runner;
          if (window.scrollY || pane.top < 0 || pane.bottom > innerHeight + 1 || table.top < pane.top - 1 ||
              focused.top < pane.top - 1 || focused.bottom > Math.min(innerHeight,pane.bottom) + 1 || !focused.height)
            return "Runtime frame offscreen " + JSON.stringify({ outer:window.scrollY, pane:pane.top, table:table.top, target:focused.top });
          return { measurements: { width:innerWidth, height:innerHeight, runnerLeft:runner.left, runnerWidth:runner.width, runnerTop:runner.top,
            workerTop:worker.top, workerWidth:worker.width, targetTop:focused.top, targetHeight:focused.height } };
        })()`,
      } : wideProjectFrame ? {
        width: narrow ? 390 : 1440, height: narrow ? 844 : 900,
        check: `(() => {
          const viewport = document.documentElement;
          const shell = document.querySelector(".app-shell").getBoundingClientRect();
          const scroller = document.querySelector(".view-scroll");
          const style = getComputedStyle(scroller);
          const contentWidth = scroller.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
          const page = scroller.querySelector(".settings-view, .pp-page").getBoundingClientRect();
          const title = scroller.querySelector(".project-directory-head h2");
          if (${narrow} && title) {
            const bounds = title.getBoundingClientRect();
            const actions = scroller.querySelector(".project-directory-actions").getBoundingClientRect();
            if (bounds.height > parseFloat(getComputedStyle(title).lineHeight) + 1 || actions.top < bounds.bottom) return false;
          }
          return innerWidth === ${narrow ? 390 : 1440} && Math.abs(shell.width - viewport.clientWidth) < 2 &&
            shell.height + 1 >= innerHeight && viewport.scrollWidth <= viewport.clientWidth + 1 &&
            Math.abs(page.width - contentWidth) < 2;
        })()`,
      } : narrow ? {
        width: 390, height: 844, scrollTo: ".sidebar",
        check: credentialFrame ? `(() => {
          const page = document.querySelector(".personal-credentials-page");
          const row = page.querySelector('[data-testid="cred-row-healthy"]');
          const menu = row.querySelector(".credential-row-menu").getBoundingClientRect();
          const rowEnd = row.getBoundingClientRect().right;
          const note = row.querySelector(".cred-note")?.getBoundingClientRect();
          const detail = row.querySelector(".cred-detail")?.getBoundingClientRect();
          const size = page.getBoundingClientRect();
          return innerWidth === 390 && size.left === 13 && size.width >= 364 &&
            document.documentElement.scrollWidth <= innerWidth && getComputedStyle(page).outlineStyle === "none" &&
            rowEnd - menu.right < 25 && (note ? Boolean(detail?.height && note.height && note.bottom <= detail.top) : true);
        })()` : `(() => {
          const links = [...document.querySelectorAll(".nav-list > a")];
          const positions = links.map((link) => link.getBoundingClientRect().top);
          const nav = document.querySelector(".nav-list").getBoundingClientRect();
          if (${JSON.stringify(frame.startsWith("retired-source"))}) {
            const extras = document.querySelector("#nav-extras");
            return innerWidth === 390 && extras.dataset.open === "true" &&
              extras.getBoundingClientRect().height > 0 && !document.querySelector(".nav-list a[href^='/sources']") &&
              document.documentElement.scrollWidth <= innerWidth;
          }
          return innerWidth === 390 && links.length === 4 && nav.y >= 0 && nav.height <= 48 &&
            positions.every((top) => top === positions[0]);
        })()`,
      } : credentialFrame ? {
        width: frame === "credentials-wide" ? 1920 : 1440, height: frame === "credentials-wide" ? 1080 : 900,
        check: `(() => {
          const page = document.querySelector(".personal-credentials-page").getBoundingClientRect();
          const scroller = document.querySelector(".view-scroll");
          const gutter = innerWidth === 1920 ? 36 : 28;
          return Math.abs(page.left - 197 - gutter) < 2 && Math.abs(page.width - scroller.clientWidth + gutter * 2) < 2 &&
            document.documentElement.scrollWidth <= innerWidth;
        })()`,
      } : { width: 1440, height: 900 };
      try {
        await captureConsoleVisual(profile, origin, runtime ? "system-runtime" : credentialFrame ? "credentials" : frame.startsWith("retired-source") ? "artifact-source-retirement" : "shell", frame + ".png", undefined, viewport);
        response.writeHead(204).end();
      } catch (error) {
        response.writeHead(500).end(String(error));
      }
    } else if (url === "/receipt" && request.method === "POST") {
      let body = "";
      for await (const chunk of request) body += chunk;
      report(JSON.parse(body));
      response.writeHead(204).end();
    } else {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
        .end('<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/console.css"><main id="root"></main><script type="module" src="/fixture.js"></script>');
    }
  });
  const sockets = new WebSocketServer({ server, path: "/api/credentials/stopped/interactive-login/session" });
  sockets.on("connection", (socket: LoginSocket, request: { url: string }) => {
    const query = new URL(request.url, "http://localhost").search;
    loginConnections.push(query);
    if (entry.includes("agy-reload")) loginSocket = socket;
    else if (loginConnections.length === 1) socket.terminate();
    else if (query === "?sessionId=elsewhere") socket.close(4409, "Login session already attached");
    else socket.send("");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No shell fixture socket");
  const origin = `http://127.0.0.1:${address.port}`;
  const child = spawn(chrome!, [
    "--headless", "--no-sandbox", "--disable-dev-shm-usage",
    // CDP releases the viewport after each capture. Keep the manager's section
    // navigation on the desktop scroller between the Runner and Worker frames.
    entry === "/skills" || entry.startsWith("/settings/project?") ? "--window-size=1440,900" : "--window-size=800,1024", ...consoleVisualChromeArgs,
    `--user-data-dir=${profile}`, origin + entry,
  ], { stdio: "ignore" });
  const closed = once(child, "close");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    expect(await Promise.race([
      receipt,
      closed.then(([code]) => { throw new Error(`Chromium exited early (${code})`); }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("No shell fixture receipt")), 24_000); }),
    ])).toEqual({ manager });
    if (entry.includes("agy-reload")) {
      expect(loginConnections).toEqual(["?sessionId=existing", "?sessionId=existing"]);
    } else if (entry.includes("credentials-lifecycle")) {
      expect(loginConnections).toEqual(["?sessionId=original", "?sessionId=original", "?sessionId=discard", "?sessionId=elsewhere"]);
    }
  } finally {
    clearTimeout(timer);
    child.kill();
    await closed.catch(() => undefined);
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 30_000);
