import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
import { BrowserRouter } from "react-router-dom";
import { DEFAULT_PROFILE_SETTINGS } from "@ci-agent/shared";
import { Root } from "./src/App.tsx";

Object.defineProperty(navigator, "language", { configurable: true, value: "zh-CN" });
const [role, backend] = new URLSearchParams(location.search).get("scenario").split("-");
const personalFirst = role === "provider" || role === "mismatch";
const direct = role === "admin" || role === "member" || personalFirst;
const projectPath = direct ? "sample/示例商城" : "sample/ui";
const repo = { id: 71, name: "示例商城", pathWithNamespace: projectPath, webUrl: "https://gitlab.example/" + projectPath };
const repos = role === "batch" ? Array.from({ length: 16 }, (_, i) => {
  const pathWithNamespace = "sample/" + (i === 0 ? "desktop-components-".repeat(6) : "ui-") + (i + 1);
  return { ...repo, id: 71 + i, pathWithNamespace, webUrl: "https://gitlab.example/" + pathWithNamespace };
}) : [repo];
const config = {
  gitlabUrl: "https://gitlab.example", publicBaseUrl: location.origin,
  webhookUrl: location.origin + "/gitlab/webhook", sslVerification: true,
  botUsername: "demo-bot", reviewTrigger: "reviewer", requiredEvents: ["merge_requests_events"], oauthEnabled: true,
};
const source = role === "provider" ? { scopeKind: "group", scopeRef: "sample" } : { scopeKind: "system" };
const agent = "addon-agy";
const writes = [];
const credentialLabel = "sample-key";
let connected = direct, credential, rejected = false;
if (personalFirst) credential = { id: "owned", label: "demo-provider", method: "copilot", verifiedOk: true,
  ...(role === "mismatch" && { method: "oauth", agent: "claude" }),
  ownerGitlabUserId: 42, ownerUsername: "alice", createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z" };
let binding = direct ? { id: "binding-1", credentialId: "owned", label: credentialLabel, method: "apikey", agent,
  runnerAgent: agent, verifiedOk: true, verifiedAt: "2026-12-01T00:00:00Z" } : undefined;
const review = {
  id: "review-71", trigger: "SLASH_REVIEW", status: "COMPLETED", agent,
  project: { id: repo.id, pathWithNamespace: repo.pathWithNamespace }, createdAt: "2026-12-01T01:00:00Z",
  dedupeKey: "review-71", payload: {}, execution: { backend },
  authSource: { actual: "custom", source: "project", label: credentialLabel, credentialId: "fixture-private", model: "gemini-3.8-flash" },
  mergeRequest: { iid: 8, sourceBranch: "fix/cart-total", targetBranch: "main", title: "修复购物车小计未刷新的问题" },
  generation: 2, reportableGeneration: 2, headSha: "a".repeat(40), reportableHeadSha: "a".repeat(40),
  statusNoteId: "91", reportStatus: "REPORTED",
};
const logs = [{ id: "review-output", taskId: review.id, stream: "stdout", timestamp: review.createdAt,
  message: JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify({
    changeSummary: "修改商品数量后，购物车会重新计算小计。", comments: [
      { category: "测试", title: "补充数量归零时的小计断言", path: "src/cart.spec.ts", line: 28,
        body: "将商品数量改为零，确认小计同时归零。" },
    ],
  }) } }) }];
const group = { key: "mr:71:8", kind: "mr", iid: 8, project: review.project, title: review.mergeRequest.title,
  latestTask: review, taskCount: 1, lastActivityAt: review.createdAt, expandable: false };
let reads = 0, revoked = false;
let distribution = "highest_quota";
const checkedModes = new Set();
let hookMissing = false, bindingDenied = false, siteUnavailable = false;
const probes = { site: 0, connection: 0, settings: 0, binding: 0 };
// These panels load alongside the credential editor. Keep their read fixtures
// separate from the connection, storage, verification and access failures below.
const project = { projectId: 71, role: role === "member" ? "reporter" : "maintainer" };
const system = { layer: "system" };
const off = { enabled: false, source: system };
const mode = { scope: "project", projectId: 71, mode: "inherit", lock: null, effective: off, inherited: off };
const timing = { timing: "on_open", source: system };
const empty = { taskCount: 0, totalTokens: 0, uncachedTokens: 0 };
const since = "2026-11-01T00:00:00Z";
const projectReads = {
  "/api/projects/71/profile/harvest": { ...project, schedulerEnabled: false, runs: [],
    outcomeCounts: { accepted: 0, rejected: 0, ignored: 0, since },
    state: { projectId: 71, enabled: false, monthTokens: 0, monthlyTokenCap: 100000, runInputTokenCap: 20000, consecutiveFailures: 0 } },
  "/api/projects/71/profile/output-filter": { ...project, enabled: false, readiness: "unavailable", threshold: 0.85,
    since, filtered30d: 0, restored30d: 0, overrideRate: null, sampleCount: 0, samples: [] },
  "/api/preferences/project/71/prompt-language": { promptLanguage: null, effective: { value: "zh-CN", source: system } },
  "/api/projects/71/review-view": { ...mode, timing: "inherit", effectiveTiming: timing, inheritedTiming: timing },
  "/api/projects/71/review-view/usage": { windowDays: 30, since, until: "2026-12-01T00:00:00Z", view: empty, review: empty,
    viewParts: { generate: empty, autoCompare: empty, manualCompare: empty }, ratio: { total: null, uncached: null } },
  "/api/projects/71/review-auto-resolve": mode,
  "/api/projects/71/review-visual-verification": { mode: null, effective: off,
    effectiveRules: { all: false, promptKeywords: [], mrKeywords: [], mrLabels: [], issueLabels: [] } },
  "/api/projects/71/prompt": { prompt: "", canEdit: true },
  "/api/projects/71/environment-variables": { names: [] },
  "/api/projects/71/test-egress-origins": { origins: [], canWrite: true },
  "/api/projects/71/review-view/ignore-rules": { scope: { layer: "project", projectId: 71 },
    rules: [], inherited: [], effective: [], readOnly: false },
};
const network = window.fetch.bind(window);
window.fetch = async (input, options) => {
  const url = new URL(input, location.origin);
  const post = options?.method === "POST";
  if ((options?.method ?? "GET") === "GET" && Object.hasOwn(projectReads, url.pathname)) {
    return revoked ? Response.json({}, { status: 403 }) : Response.json(projectReads[url.pathname]);
  }
  switch (url.pathname) {
    case "/api/auth/gitlab/me": return Response.json({
      user: { id: 42, username: "alice" }, canWrite: true, canManageAgentAuth: role === "admin",
      docsUrl: "https://docs.example", codingAgentAddons: [{ id: agent, displayName: "AGY", login: ["apikey"],
        capabilities: { docker: ["review", "implementation", "session"], substrate: ["review"] } }],
    });
    case "/api/task-groups": {
      const groups = direct && url.searchParams.get("project") === "71" ? [group] : [];
      return Response.json({ groups, statusCounts: { all: groups.length, completed: groups.length, running: 0, failed: 0, blocked: 0 } });
    }
    case "/api/task-groups/locate": return Response.json({ groupKey: group.key, rowTaskId: review.id, group });
    case "/api/tasks/review-71": return Response.json({ task: review, logs });
    case "/api/tasks/review-71/review-receipt":
      if (options?.cache !== "no-store" || post) throw Error("Receipt must be rechecked without writes or caching");
      if (++reads === 2) return Response.json({}, { status: 409 });
      if (revoked) return Response.json({}, { status: 403 });
      return Response.json({ taskId: review.id, projectId: 71, mergeRequestIid: 8, headSha: review.headSha,
        generation: 2, noteId: "91" });
    case "/api/projects/71/gitlab-notes/741":
    case "/api/projects/71/gitlab-notes/743": {
      if (options?.cache !== "no-store" || post) throw Error("Comment lookup must be a fresh read");
      const queued = url.pathname.endsWith("/743");
      const taskId = queued ? "pending-71" : review.id;
      return Response.json({ projectId: 71, noteId: queued ? 743 : 741,
        tasks: [{ id: taskId, status: queued ? "PENDING" : "COMPLETED" }],
        events: ["received", "matched:review", "queued", "replayed", "matched:review", "duplicate"].map(result => ({
          result, mergeRequestIid: 8, taskId: ["queued", "duplicate"].includes(result) ? taskId : undefined,
        })) });
    }
    case "/api/tasks/pending-71":
      return Response.json({ task: { ...review, id: "pending-71", status: "PENDING", statusNoteId: undefined,
        reportStatus: undefined }, logs: [] });
    case "/api/project-stars": return Response.json({ projectIds: [] });
    case "/api/approvals": return Response.json({ approvals: [] });
    case "/api/projects/connected": return Response.json({ projects: direct ? [{ projectId: 71, path: repo.pathWithNamespace }] : [] });
    case "/api/gitlab/connect-config":
      probes.site++;
      return siteUnavailable ? Response.json({}, {status:503}) : Response.json(config);
    case "/api/gitlab/projects/connect-candidates": {
      const pattern = url.searchParams.get("pattern");
      return Response.json({ ...config, pattern, projects: pattern.startsWith("absent/") ? [] : repos, truncated: false });
    }
    case "/api/gitlab/projects/connect-status":
      probes.connection++;
      return Response.json({
      projects: repos.map(item => ({ ...item, status: hookMissing ? "partial" : connected ? "configured" : "unconfigured", botAccessLevel: connected ? 30 : 0,
        missing: hookMissing ? ["note_event"] : connected ? [] : ["bot_access", "webhook"] })),
    });
    case "/api/gitlab/projects/connect":
      connected = true;
      writes.push(JSON.parse(options.body).projectIds);
      return Response.json({ results: [{ ...repo, status: "ok", member: { action: "added" }, hook: { action: "created" } }] });
    case "/api/projects/71/profile": return revoked ? Response.json({}, { status: 403 }) : Response.json({
      ...project, projectPath: repo.pathWithNamespace, settings: DEFAULT_PROFILE_SETTINGS, rules: [],
    });
    case "/api/projects/71/settings/effective":
      probes.settings++;
      return Response.json({
      projectPath: repo.pathWithNamespace, addonReviewBackend: backend ?? "docker", settings: [
        { key: "runPreference.defaultAgent", value: agent, source: { layer: "system" } },
        { key: "credential.binding", value: binding ? { agent, status: "resolved", bindingId: binding.id }
          : { agent, status: "none" }, source: { layer: "project" } },
        { key: "reviewView.mode", value: false, source: { layer: "system" } },
      ],
    });
    case "/api/auth-sources": return Response.json({ agents: [] });
    case "/api/preferences/project/71": return Response.json({
      scopeKind: "project", scopeRef: "71", projectPath: repo.pathWithNamespace, defaultAgent: null, perAgent: {},
      layeredPreferenceEffective: true,
    });
    case "/api/preferences/effective": return Response.json({
      defaultAgent: { value: personalFirst ? "codex" : agent, source }, perAgent: {}, chain: [source], layeredPreferenceEffective: true,
    });
    case "/api/credentials":
      if (!post && role === "mismatch") return Response.json({ credentials: [
        credential, { ...credential, id: "other-key", agent: "codex", label: "compatible-codex" },
      ] });
      if (!post) return Response.json({ credentials: credential ? [credential] : [] });
      if (!rejected) {
        writes.push("rejected");
        rejected = true;
        return Response.json({ code: "credential_storage_write_failed" }, { status: 500 });
      }
      writes.push("create");
      credential = { id: "owned", agent, label: credentialLabel, method: "apikey", ownerGitlabUserId: 42, ownerUsername: "alice",
        createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z" };
      return Response.json(credential);
    case "/api/credentials/owned/verify":
      writes.push("verify");
      credential.verifiedOk = credential.verifiedOk === false;
      credential.verifiedAt = new Date().toISOString();
      return Response.json({ verified: { ok: credential.verifiedOk, at: credential.verifiedAt,
        message: credential.verifiedOk ? "验证成功" : "验证请求超时，请重试" } });
    case "/api/projects/71/credential-bindings":
      if (!post && role === "mismatch") return Response.json({ bindings: [] });
      if (!post && role === "provider") return Response.json({ bindings: [], inheritedFallbacks: { codex: [
        { source: "group", layerRef: "sample", activeFallback: true, totalCount: 1, availableCount: 1,
          items: [{ id: "group", label: "team", method: "oauth", quotaState: "ok" }] },
      ] } });
      if (!post && binding && location.pathname === "/profile/71/connection") {
        probes.binding++;
        if (bindingDenied) return Response.json({}, {status:403});
        checkedModes.add(distribution);
        // The route preview selected binding-1. The list still flags the priority winner.
        return Response.json({ distributionModes: { [agent]: distribution }, bindings: [
          { ...binding, id: "priority", label: "other", credentialId: "other", verifiedOk: false },
          { ...binding, primary: false, effective: false, effectiveForAgents: [] },
        ] });
      }
      if (!post) return Response.json({ bindings: binding ? [binding] : [], canUnbindOthers: true });
      writes.push(JSON.parse(options.body));
      binding = { ...credential, id: "binding-1", credentialId: credential.id, runnerAgent: agent, primary: true,
        boundAt: credential.createdAt, boundByUserId: 42, targetKind: "project", targetRef: "71", effectiveForAgents: [agent] };
      return Response.json(binding);
    default:
      if (post) writes.push(url.pathname);
      return Response.json({ error: "Not part of this fixture" }, { status: 404 });
  }
};

// Driver.js intercepts a guide click on window before it reaches document.
let clicks = 0, previousClicks = 0, started = performance.now(), visit = direct ? "first" : "setup";
const stages = [];
window.addEventListener("click", () => { clicks++; }, true);
function begin(name) {
  visit = name;
  previousClicks = clicks;
  started = performance.now();
}
function mark(stage, outcome = "ready") {
  const end = performance.now();
  stages.push({ visit, stage, outcome, clicks: clicks - previousClicks, durationMs: Math.round(end - started) });
  previousClicks = clicks;
  started = end;
}
createRoot(document.getElementById("root")).render(<BrowserRouter><Root /></BrowserRouter>);
const get = selector => document.querySelector(selector);
const find = (selector, label) => [...document.querySelectorAll(selector)].find(item => item.textContent.includes(label));
const title = ".console-guide .driver-popover-title";
const progress = () => localStorage.getItem("ci-agent.setup.42");
const next = () => get(".console-guide .driver-popover-next-btn").click();
async function wait(check, label) {
  const deadline = performance.now() + 5000;
  while (!check()) {
    if (performance.now() >= deadline) throw Error(label + " on " + location.pathname + " (" + get(title)?.textContent + ")");
    await new Promise(resolve => requestAnimationFrame(resolve));
  }
}
const step = label => wait(() => find(title, label), label);
async function capture(selector) {
  if (!__CAPTURE_GUIDE__) return;
  // Pause the walk until the PNG has been written. Never send form data or
  // count waiting for the frame, fonts or debugger as an onboarding operation.
  const paused = performance.now();
  await wait(() => get(selector), "Missing screenshot target");
  await wait(() => get(".brand-mark img")?.complete, "Console logo did not finish loading");
  if (get("#review-settings")) {
    await wait(() => !find('#review-settings [role="status"]', "正在读取"), "Project review settings are still loading");
  }
  await document.fonts.ready;
  const response = await network("/capture", { method: "POST" });
  if (!response.ok) throw Error("Could not capture onboarding step");
  started += performance.now() - paused;
}
function type(selector, value) {
  const field = get(selector);
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(field, value);
  field.dispatchEvent(new Event("input", { bubbles: true }));
}
function choose(selector, value) {
  const field = get(selector);
  field.value = value;
  field.dispatchEvent(new Event("change", { bubbles: true }));
}
async function credentialFirst() {
  await step("先找到你的项目");
  find(".guide-links button", "先接入凭证").click();
  await step("从个人菜单进入");
  next();
  await step("个人凭证已验证");
  if (role === "provider" && !find(".console-guide", "模型映射")) throw Error("Missing provider mapping guidance");
  if (JSON.parse(progress()).agent) throw Error("Provider chose an Agent before the project");
  find(".guide-links button", "新建其他凭证").click();
  await step("Codex");
  choose('[data-testid="cred-source-select"]', "claude");
  await step("Claude Code");
  if (JSON.parse(progress()).agent) throw Error("Draft Agent leaked into saved progress");
  get(".cred-dialog .auth-confirm-foot .btn:not(.btn-primary)").click();
  await step("个人凭证已验证");
  if (JSON.parse(progress()).agent) throw Error("Cancelled credential draft changed the Agent");
  next();
  await step("选择一个 GitLab 项目");
  await wait(() => get(".project-tree a[href='/profile/71']"), "Missing project");
  get(".project-tree a[href='/profile/71']").click();
  await step("检查这个项目");
  find(".guide-links button", "项目凭证").click();
  if (role === "mismatch") {
    await step("选中后立即保存");
    if (!find(".console-guide", "compatible-codex")) throw Error("Guide missed the compatible credential");
    return network("/receipt", { method: "POST", body: JSON.stringify({ writes }) });
  }
  await step("核对继承的凭证");
  if (!get('[data-testid="runner-inherited-codex"]')) throw Error("Guide missed the default Agent");
  find("#credentials summary", "Claude Code").click();
  await step("选中后立即保存");
  if (!get('[data-testid="runner-credential-claude"]')) throw Error("Manual Agent choice was lost");
  await network("/receipt", { method: "POST", body: JSON.stringify({ writes }) });
}
async function followProject(returning = false) {
  const before = clicks;
  if (returning) {
    begin("return");
    get(".topbar .guide-button").click();
  }
  await step("先找到你的项目");
  mark("open-guide");
  next();
  await step("选择一个 GitLab 项目");
  await wait(() => get(".project-tree a[href='/profile/71']"), "Connected project missing");
  mark("projects");
  get(".project-tree a[href='/profile/71']").click();
  if (role === "admin") {
    await step("检查这个项目");
    mark("project-access", "maintainer");
    next();
    await step("四项已确认");
    mark("connection");
    next();
  } else {
    await step("核对项目权限");
    mark("project-access", "reporter");
    find(".guide-links button", "核对已有审查").click();
  }
  await step("找到对应的审查任务");
  await wait(() => find(".console-guide", "!8 · aaaaaaaaaaaa"), "Missing manual review target");
  if (!returning && reads) throw Error("An automatic queue selection confirmed a review");
  if (!returning) type(".guide-field input", "#note_741");
  next();
  await step("首评回执已核对");
  if (!returning && !find(".console-guide", "#note_741")) throw Error("Comment was not matched to the receipt");
  mark("existing-receipt", "matched");
  const summary = get(".console-guide .driver-popover-description").textContent;
  if (!["审查代次 2", "GitLab 回执 #91", backend === "docker" ? "Docker" : "Substrate",
    "镜像版本未知", "凭证来源 项目"].every(label => summary.includes(label)) || summary.includes("fixture-private") || summary.includes(credentialLabel)) {
    throw Error("Incorrect receipt facts");
  }
  if (!returning) await capture(".detail-panel .panel-head");
  return clicks - before;
}
async function reviewExistingProject() {
  let copied;
  Object.defineProperty(navigator, "clipboard", { value: { writeText: async value => { copied = value; } } });
  const steps = await followProject();
  begin("receipt-recovery");
  find(".guide-links button", "复制回执路径").click();
  await wait(() => find(".guide-links button", "已复制"), "Cannot copy receipt path");
  // Let the lifecycle change between the initial read and the finish action.
  next();
  await step("尚未确认审查结果");
  const expired = progress() !== "complete" && !find(".guide-links button", "复制回执路径");
  mark("receipt", "expired");
  next();
  await step("首评回执已核对");
  mark("receipt", "matched");
  next();
  // Finishing writes storage before React commits the new navigation controls.
  const finished = () => progress() === "complete" && !get(title) && get(".topbar .guide-button")?.textContent === "接入引导";
  await wait(finished, "Could not complete the guide");
  function go(path) {
    history.pushState(null, "", path);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }
  go("/tasks?scope=all");
  await wait(() => finished() && get(".queue-empty"), "Guide reopened on its own");
  const returnSteps = await followProject(true);
  next();
  await wait(finished, "Could not complete the second visit");
  begin("access-recheck");
  go(copied);
  await wait(() => find(".tasks-view > .inline-notice.success", "GitLab 回执 #91"), "Linked receipt unavailable");
  mark("copied-link", "matched");
  go(copied.replace("receipt=review-71.", "receipt=expired-71."));
  await wait(() => find(".tasks-view > .inline-notice.warning", "尚未读到原任务"), "Another row verified a stale receipt");
  mark("copied-link", "wrong-task");
  revoked = true;
  go(copied);
  await wait(() => find(".tasks-view > .inline-notice.warning", "回执可能已过期"), "Copied link bypassed current access");
  mark("copied-link", "revoked");
  go("/tasks?scope=all");
  await wait(() => get(".queue-empty") && !get(".tasks-view > .inline-notice"), "Cannot return to the queue");
  await wait(finished, "Opening a receipt reset the completed guide");
  const completed = finished();
  // Only a deliberate restart should reopen the guide. No prior role is carried over.
  get(".guide-button").click();
  await step("先找到你的项目");
  next();
  await step("选择一个 GitLab 项目");
  await wait(() => get(".project-tree a[href='/profile/71']"), "Project row unavailable after revocation");
  get(".project-tree a[href='/profile/71']").click();
  await step("核对项目权限");
  find(".guide-links button", "查看接入申请").click();
  await step("向维护者申请");
  const request = get(".driver-popover-description").textContent;
  mark("project-access", "request-available");
  begin("comment-delivery");
  revoked = false;
  go("/tasks?project=71&task=review-71");
  await step("找到对应的审查任务");
  await wait(() => find(".console-guide", "!8 · aaaaaaaaaaaa"), "Missing previous completed review");
  type(".guide-field input", "#note_742");
  next();
  await step("未查到评论事件");
  if (!find(".console-guide", "Note 事件")) throw Error("Missing GitLab delivery check");
  mark("comment", "missing");
  type(".guide-field input", "743");
  next();
  await step("已关联审查任务");
  await wait(() => location.search.includes("task=pending-71") && find(".console-guide", "pending-71"), "Wrong queued task");
  if (progress() === "complete" || progress().includes("743")) throw Error("A queued comment completed or leaked into guide progress");
  mark("comment", "queued");
  await network("/receipt", { method: "POST", body: JSON.stringify({
    stages, steps, returnSteps, copied, expired, reads, writes, completed, request,
  }) });
}
async function confirmScope() {
  get(".repo-picker .repo-foot .btn-primary").click();
  await step("确认接入范围");
  await capture(".repo-confirm");
  const dialog = get(".repo-confirm[open]").getBoundingClientRect();
  const tip = get(".console-guide").getBoundingClientRect();
  if (dialog.left < 0 || dialog.top < 0 || dialog.bottom > innerHeight || tip.right > innerWidth ||
      tip.top < 0 || tip.bottom > innerHeight || tip.left < dialog.right + 12)
    throw Error("Project guide obscures the confirmation dialog or leaves the viewport");
  function hit(selector) {
    const item = get(".repo-confirm " + selector);
    const box = item.getBoundingClientRect();
    if (!item.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)))
      throw Error("Project confirmation target is covered: " + selector);
    return item;
  }
  const note = hit(".dlg-text").innerText;
  const paths = [...document.querySelectorAll(".repo-confirm .rc-path")];
  if (!note.includes("Developer") || !note.includes(config.webhookUrl) || !note.includes("@demo-bot") ||
      paths.length !== repos.length || paths.some(path => path.scrollWidth > path.clientWidth ||
        !repos.some(item => item.pathWithNamespace === path.innerText)))
    throw Error("Cannot verify project membership, paths or webhook");
  hit(".rc-list li:first-child .rc-path");
  if (role === "batch") {
    const list = get(".repo-confirm .rc-list");
    if (list.scrollHeight <= list.clientHeight) throw Error("Missing scrollable batch");
    list.scrollTop = list.scrollHeight;
    hit(".rc-list li:last-child .rc-path");
  }
  return { cancel: hit(".auth-confirm-foot .btn:not(.btn-primary)"), submit: hit(".auth-confirm-foot .btn-primary") };
}
async function setupProject() {
  await step("先找到你的项目");
  if (role !== "batch") await capture(".queue-empty");
  get(".sidebar a[href^='/projects']").click();
  await step("选择一个 GitLab 项目");
  get(".project-connect-button").click();
  await step("搜索要接入的项目");
  if (role === "batch") {
    type("#repo-pattern", "sample");
    const checks = () => [...document.querySelectorAll('.repo-picker input[aria-label^="选择 sample/"]:enabled')];
    await wait(() => checks().length === repos.length, "batch candidates");
    checks().forEach(item => item.click());
    await step("只接入选中的仓库");
    const { cancel } = await confirmScope();
    cancel.click();
    await step("只接入选中的仓库");
    await network("/receipt", { method: "POST", body: JSON.stringify({
      selected: checks().filter(item => item.checked).length, cancelled: !get(".repo-confirm[open]"), writes,
    }) });
    return;
  }
  mark("project-search");
  const focused = document.activeElement === get("#repo-pattern");
  type("#repo-pattern", "absent/first");
  await step("没有找到");
  find(".guide-links button", "体验合成示例").click();
  await step("只读示例");
  next();
  await wait(() => find(".console-guide", "demo/web !8"), "sample receipt");
  const independentSample = !get(".guide-links a") && JSON.parse(progress()).page === "projects";
  find(".guide-links button", "返回").click();
  await step("没有找到");
  find(".guide-links button", "查看接入申请").click();
  await step("向维护者申请");
  const firstRequest = get(".driver-popover-description").textContent;
  mark("project-access", "missing-project");
  type("#repo-pattern", "absent/second");
  await wait(() => find(title, "没有找到") && find(".guide-links button", "查看接入申请"), "changed project");
  find(".guide-links button", "查看接入申请").click();
  await step("向维护者申请");
  const secondRequest = get(".driver-popover-description").textContent;
  find(".guide-links button", "返回").click();
  await step("没有找到");
  type("#repo-pattern", "sample/ui");
  const selector = 'input[aria-label="选择 sample/ui"]';
  await wait(() => get(selector), "candidate");
  get(selector).click();
  await step("只接入选中的仓库");
  const beforeSwitch = progress();
  for (const [language, heading] of [["en-GB", "Check your selection"], ["fr-FR", "只接入选中的仓库"]]) {
    Object.defineProperty(navigator, "language", { configurable: true, value: language });
    window.dispatchEvent(new Event("languagechange"));
    await step(heading);
    if (progress() !== beforeSwitch || !get(selector)?.checked || writes.length)
      throw Error("Switching console language changed the onboarding selection or connected a project");
  }
  const { submit } = await confirmScope();
  const noEarlyConnect = writes.length === 0;
  submit.click();
  await step("逐项查看接入结果");
  mark("project-access", "connected");
  get(".repo-other-results a").click();
  await step("检查 addon-agy 凭证");
  get(".project-readiness-items a").click();
  await wait(() => get(".runner-route-controls a[href='/settings/credentials']") && find(title, "凭证"), "project binding");
  get(".runner-route-controls a[href='/settings/credentials']").click();
  await step("添加个人凭证");
  get('[data-testid="cred-new"]').click();
  await step("Gemini API Key");
  await capture(".cred-dialog[open] input[type='password']");
  choose('[data-testid="cred-source-select"]', "codex");
  await wait(() => !get('[data-testid="cred-kind-interactive"]').disabled, "switch source");
  get('[data-testid="cred-kind-interactive"]').click();
  await step("使用 Codex 交互式登录");
  choose('[data-testid="cred-source-select"]', agent);
  await step("Gemini API Key");
  type(".cred-dialog input[type='text']", credentialLabel);
  type(".cred-dialog input[type='password']", "fixture-material");
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  await wait(() => !get(title) && get(".cred-dialog .guide-button"), "paused inside credential dialog");
  const retained = get(".cred-dialog input[type='password']").value === "fixture-material";
  get(".cred-dialog .guide-button").click();
  await step("Gemini API Key");
  const privateDraft = !get(".console-guide").textContent.includes("fixture-material") && !progress().includes("fixture-material");
  const noEarlyCreate = writes.length === 1;
  mark("credential-form", "draft-resumed");
  get(".cred-dialog .auth-confirm-foot .btn-primary").click();
  await wait(() => rejected && get('.cred-dialog [role="alert"]'), "server rejection");
  const clearedAfterFailure = get(".cred-dialog input[type='password']").value === "";
  mark("credential-create", "storage-refused");
  type(".cred-dialog input[type='password']", "fixture-retry");
  await wait(() => !get(".cred-dialog .auth-confirm-foot .btn-primary").disabled, "retry ready");
  get(".cred-dialog .auth-confirm-foot .btn-primary").click();
  await step("确认这份授权可用");
  mark("credential-create", "created");
  const verify = '[data-testid="cred-verify-owned"]';
  get(verify).click();
  await wait(() => find('[data-testid="cred-row-owned"] .cred-note', "请重试") &&
    find(title, "确认这份授权可用") && get(verify)?.disabled === false, "failed verify");
  mark("credential-check", "failed");
  await capture(verify);
  get(verify).click();
  await step("个人凭证已验证");
  await wait(() => !JSON.parse(progress()).verify, "verified checkpoint");
  const persisted = JSON.parse(progress());
  mark("credential-check", "verified");
  next();
  await step("选中后立即保存");
  const noEarlyBinding = writes.length === 5;
  choose('[data-testid="runner-credential-addon-agy"]', "credential:owned");
  await step("检查「当前生效」");
  await capture("#credentials .credential-order");
  next();
  await step("四项已确认");
  mark("bind-project");
  begin("check-recovery");
  distribution = "weighted_quota";
  hookMissing = true;
  get(".project-recheck").click();
  await wait(() => checkedModes.has(distribution) && find(".project-review-readiness", "上次验证通过"), "weighted credential");
  await step("接入尚未完成");
  const transfer = get('[data-testid="setup-handoff"]').textContent;
  mark("connection", "missing-webhook-event");
  const recheckOnly = async expected => {
    const before = {...probes};
    get('[data-testid="retry-setup-item"]').click();
    await step("四项已确认");
    for(const key of Object.keys(probes)){
      if(probes[key] !== before[key] + Number(key===expected)) throw Error("Unexpected probe after "+expected+": "+key);
    }
    mark(expected, "rechecked-only-this-source");
  };
  hookMissing = false;
  await recheckOnly("connection");
  bindingDenied = true;
  get(".project-recheck").click();
  await wait(() => find('[data-testid="retry-setup-item"]',"凭证"),"binding retry unavailable");
  mark("binding", "forbidden");
  bindingDenied = false;
  await recheckOnly("binding");
  siteUnavailable = true;
  get(".project-recheck").click();
  await wait(() => find('[data-testid="retry-setup-item"]',"站点"),"site retry unavailable");
  mark("site", "unavailable");
  siteUnavailable = false;
  await recheckOnly("site");
  const firstReview = get(".project-first-review a").href;
  next();
  await step("找到对应的审查任务");
  await wait(() => get(".queue-empty"), "Expected an empty project queue");
  const awaitingReview = JSON.parse(progress()).page === "review" && location.search.includes("project=71")
    && Boolean(find(".console-guide", "避免重复发送指令") && find(".guide-links button", "重新检查项目"));
  mark("review-queue", "no-task");
  await network("/receipt", { method: "POST", body: JSON.stringify({
    stages, focused, independentSample, noEarlyConnect, noEarlyCreate, retained, privateDraft, persisted, noEarlyBinding, firstReview, awaitingReview, writes,
    checkedModes: [...checkedModes], firstRequest, secondRequest, clearedAfterFailure, transfer,
  }) });
}
try {
  await (personalFirst ? credentialFirst() : direct ? reviewExistingProject() : setupProject());
} catch (error) {
  await network("/receipt", { method: "POST", body: JSON.stringify({ error: error.message, writes }) });
}
`;

type Stage = { visit: string; stage: string; outcome: string; clicks: number; durationMs: number };

it.skipIf(!chrome).each(["setup", "batch", "provider", "mismatch", "admin-docker", "member-docker", "admin-substrate", "member-substrate"])(
  "guides the real console without submitting changes on behalf of the operator (%s)", async scenario => {
  const root = process.env.CONSOLE_VISUAL_ARTIFACTS;
  const [width, height] = scenario === "batch" ? [1180, 720] : [1440, 900];
  const pending = !root ? [] : scenario === "setup"
    ? ["01-empty-queue", "02-project-scope", "03-empty-credential", "04-verify-retry", "05-project-binding"]
    : scenario === "batch" ? ["02-project-scope-batch"] : scenario === "admin-docker" ? ["06-review-receipt"] : [];
  const visual = pending.length > 0;
  const bundle = await esbuild.build({
    bundle: true, write: false, jsx: "automatic", platform: "browser", format: "esm",
    define: { "import.meta.env.DEV": "false", __CI_AGENT_BUILD_SHA__: JSON.stringify("feed".repeat(10)),
      __CAPTURE_GUIDE__: JSON.stringify(visual) },
    alias: { "@": path.resolve("apps/web/src") },
    stdin: { contents: fixture, loader: "tsx", resolveDir: path.resolve("apps/web") },
  });
  const css = await Promise.all(["node_modules/driver.js/dist/driver.css", "src/styles.css", "src/components/onboarding/guide.css",
    "src/views/settings/system-settings.css"]
    .map(file => readFile(path.resolve("apps/web", file), "utf8")));
  const [index, lightLogo, darkLogo] = await Promise.all([
    readFile("apps/web/index.html", "utf8"), readFile("apps/web/public/logo.svg"), readFile("apps/web/public/logo-dark.svg"),
  ]);
  const html = index.replace("</head>", '<link rel="stylesheet" href="/console.css"></head>');
  let report!: (value: unknown) => void;
  const receipt = new Promise<unknown>(resolve => { report = resolve; });
  const server = createServer(async (request, response) => {
    if (request.url === "/src/main.tsx") {
      response.writeHead(200, { "content-type": "application/javascript" }).end(bundle.outputFiles[0]!.text);
    } else if (request.url === "/console.css") {
      response.writeHead(200, { "content-type": "text/css; charset=utf-8" }).end(css.join("\n"));
    } else if (request.url === "/logo.svg" || request.url === "/logo-dark.svg") {
      response.writeHead(200, { "content-type": "image/svg+xml" }).end(request.url === "/logo.svg" ? lightLogo : darkLogo);
    } else if (request.url === "/capture" && request.method === "POST") {
      const name = pending.shift();
      if (!name) return void response.writeHead(409).end();
      // Only the untouched form is eligible. Reject any other credential dialog
      // at the last frame before capture, including a paused or rejected draft.
      const safe = name === "03-empty-credential"
        ? `document.querySelector(".cred-dialog[open] input[type=text]")?.value === "" &&
           document.querySelector(".cred-dialog[open] input[type=password]")?.value === ""`
        : `!document.querySelector(".cred-dialog")`;
      try {
        await captureConsoleVisual(profile, origin, "onboarding", `${name}-zh-${width}x${height}.png`, undefined, {
          width, height, check: `(() => {
            const get = selector => document.querySelector(selector);
            if (!get('.console-guide[lang="zh-CN"]') || !(${safe})) return "Unexpected guide or form state";
            const logo = get(".brand-mark img");
            if (!logo?.complete || !logo.naturalWidth || !logo.naturalHeight) return "Console logo did not load";
            const shell = get("#root > .app-shell")?.getBoundingClientRect();
            if (!shell || shell.top !== 0 || shell.bottom !== innerHeight || innerWidth !== ${width} || innerHeight !== ${height})
              return "Console shell does not fill the desktop viewport";
            if (get(".tasks-view") && [".queue-panel", ".detail-panel"].some(selector =>
              get(selector)?.getBoundingClientRect().bottom !== innerHeight)) return "Task panels do not fill the viewport";
            if (/Not part of this fixture|加载失败/.test(get("#root").innerText)) return "Unresolved fixture response";
            if (get("#root").innerText.includes("fixture-private")) return "Unexpected credential identifier";
            if ("${name}" === "05-project-binding" && !["审查视图", "评审讨论自动 resolve", "浏览器视觉验证"]
              .every(label => get("#review-settings")?.innerText.includes(label))) return "Missing project review settings";
            if ("${name}" === "06-review-receipt" && (!get(".detail-panel")?.innerText.includes("示例商城") ||
              !get(".detail-panel")?.innerText.includes("修复购物车小计"))) return "Missing sample review";
            return true;
          })()`,
        });
        response.writeHead(204).end();
      } catch (error) {
        report({ error: String(error) });
        response.writeHead(500).end();
      }
    } else if (request.url === "/receipt" && request.method === "POST") {
      let body = "";
      for await (const chunk of request) body += chunk;
      report(JSON.parse(body));
      response.writeHead(204).end();
    } else {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(html);
    }
  });
  const profile = await mkdtemp(path.join(os.tmpdir(), "onboarding-chromium-"));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No onboarding fixture socket");
  const origin = `http://127.0.0.1:${address.port}`;
  const child = spawn(chrome!, ["--headless", "--no-sandbox", "--disable-dev-shm-usage", `--window-size=${width},${height}`,
    ...(visual ? consoleVisualChromeArgs : []), `--user-data-dir=${profile}`, `${origin}/tasks?scope=all&scenario=${scenario}`], { stdio: "ignore" });
  const closed = once(child, "close");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const { stages, ...result } = await Promise.race([
      receipt, closed.then(([code]) => { throw new Error(`Chromium exited early (${code})`); }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("No onboarding receipt")), 25_000); }),
    ]) as Record<string, unknown> & { stages: Stage[] };
    if (scenario === "provider" || scenario === "mismatch") {
      expect(result).toEqual({ writes: [] });
      return;
    }
    if (scenario === "batch") {
      expect(result).toEqual({ selected: 16, cancelled: true, writes: [] });
      expect(pending).toEqual([]);
      return;
    }
    if (scenario !== "setup") {
      const first = scenario.startsWith("admin-") ? 5 : 4;
      expect(result).toEqual({
        steps: first, returnSteps: first + 1,
        copied: "/tasks?project=71&task=review-71&receipt=review-71.2." + "a".repeat(40) + ".91",
        expired: true, reads: 8, writes: [], completed: true, request: "请授予项目 #71 的 Reporter 权限，以便查看审查结果。",
      });
      console.info("Existing project to confirmed receipt", scenario, first, "clicks on first visit,", first + 1, "on return");
    } else expect(result).toEqual({
      focused: true, independentSample: true,
      noEarlyConnect: true, noEarlyCreate: true, retained: true, privateDraft: true, noEarlyBinding: true,
      persisted: { page: "credentials", projectId: "71", agent: "addon-agy" },
      firstReview: "https://gitlab.example/sample/ui/-/merge_requests", awaitingReview: true,
      checkedModes: ["highest_quota", "weighted_quota"],
      transfer: "项目 #71 · 请维护者核对缺失的 Webhook 配置和最近投递。 /profile/71/connection",
      firstRequest: "请由 Maintainer 核对并接入项目 absent/first。",
      secondRequest: "请由 Maintainer 核对并接入项目 absent/second。",
      clearedAfterFailure: true,
      writes: [[71], "rejected", "create", "verify", "verify", { credentialId: "owned", runnerAgent: "addon-agy" }],
    });
    if (!root) return;
    expect(pending).toEqual([]);
    const visits = [...new Set(stages.map(row => row.visit))].map(visit => {
      const observations = stages.filter(row => row.visit === visit);
      return {
        visit, clicks: observations.reduce((n, row) => n + row.clicks, 0),
        durationMs: observations.reduce((n, row) => n + row.durationMs, 0),
        ...(visit === "first" || visit === "return" ? {
          slowestAutomaticSteps: [...observations].sort((a, b) => b.durationMs - a.durationMs).slice(0, 2).map(row => row.stage),
        } : {}),
        observations,
      };
    });
    await mkdir(path.join(root, "onboarding"), { recursive: true });
    await writeFile(path.join(root, "onboarding", scenario + ".json"), JSON.stringify({
      scenario, source: "automated Chromium with synthetic API responses", manualMs: null, newReviewMs: null,
      scope: scenario === "setup" ? "Console mount to an empty review queue with injected failures"
        : "First visit from console mount and return from reopening the guide, each to an existing verified receipt",
      visits,
    }, null, 2));
  } finally {
    clearTimeout(timer);
    child.kill();
    await closed.catch(() => undefined);
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 35_000);
