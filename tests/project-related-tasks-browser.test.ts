import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
const visualRoot = process.env.CONSOLE_VISUAL_ARTIFACTS;

async function captureQueue(profile: string, root: string, scenario: "starred" | "all" | "empty" | "attention" | "attention-task"): Promise<void> {
  const empty = scenario === "empty";
  const prefix = scenario === "starred" ? "" : `${scenario}-`;
  const [port] = (await readFile(path.join(profile, "DevToolsActivePort"), "utf8")).split("\n");
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json() as Array<{
    type: string; url: string; webSocketDebuggerUrl: string;
  }>;
  const target = targets.find((item) => item.type === "page" && new URL(item.url).pathname === "/tasks");
  if (!target) throw new Error("Task queue Chrome page was not available for capture");
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await once(socket, "open");
  let requestId = 0;
  const cdp = (method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> => new Promise((resolve, reject) => {
    const id = ++requestId;
    const onMessage = ({ data }: MessageEvent<string>) => {
      const response = JSON.parse(data);
      if (response.id !== id) return;
      socket.removeEventListener("message", onMessage);
      if (response.error) reject(new Error(response.error.message)); else resolve(response.result);
    };
    socket.addEventListener("message", onMessage);
    socket.send(JSON.stringify({ id, method, params }));
  });

  const directory = path.join(root, "queue");
  await mkdir(directory, { recursive: true });
  try {
    if (scenario === "attention-task") {
      await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
      const state = await cdp("Runtime.evaluate", { awaitPromise: true, returnByValue: true, expression: `
        new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
          const detail = document.querySelector('.detail-panel .detail-title');
          const queue = document.querySelector('.queue-panel');
          const back = document.querySelector('.task-mobile-return');
          resolve(innerWidth === 390 && detail.textContent.includes('支持按租户限流') && detail.getBoundingClientRect().width > 0 &&
            getComputedStyle(queue).display === 'none' && back.getBoundingClientRect().width > 0);
        }))))` });
      if ((state.result as { value?: boolean }).value !== true) throw new Error("The selected authorization wait detail was not visible at 390px");
      const screenshot = await cdp("Page.captureScreenshot", { format: "png", fromSurface: true });
      await writeFile(path.join(directory, "attention-task-narrow.png"), Buffer.from(String(screenshot.data), "base64"));
      return;
    }
    const frames = [];
    for (const [name, width, height] of [["desktop", 1440, 900], ["narrow", 390, 844]] as const) {
      await cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
      const dom = await cdp("Runtime.evaluate", { awaitPromise: true, returnByValue: true, expression: `
        document.fonts.ready.then(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
          const panel = document.querySelector('.queue-panel');
          const bounds = panel.getBoundingClientRect();
          const nav = document.querySelector('.nav-list').getBoundingClientRect();
          const topbar = document.querySelector('.topbar').getBoundingClientRect();
          const run = panel.querySelector('[data-task-id="gallery-review"]');
          const view = panel.querySelector('[data-task-id="gallery-view"]');
          const activeRun = run?.getBoundingClientRect();
          const table = panel.querySelector('.task-table');
          const tableScrollbar = table.offsetWidth - table.clientWidth;
          const flow = ${empty} ? { empty: Boolean(panel.querySelector('.queue-empty')), bottomGap: Math.round(innerHeight - bounds.bottom) }
            : { topbarGap: Math.round(topbar.top - nav.bottom),
            runIconX: Math.round(run.querySelector('.queue-object-status').getBoundingClientRect().x),
            viewIconX: Math.round(view.querySelector('.queue-object-status').getBoundingClientRect().x),
            nestedGap: Math.round(view.nextElementSibling.getBoundingClientRect().top - view.getBoundingClientRect().bottom),
            selectedRun: [Math.round(activeRun.x - bounds.x), Math.round(bounds.right - tableScrollbar - activeRun.right)],
            tableScrollbar,
            selected: run.getAttribute('aria-current') };
          const drawer = panel.querySelector('.queue-attention');
          const caption = panel.querySelector('.queue-caption');
          const plans = drawer?.querySelector('.queue-attention-group')?.querySelectorAll('.queue-attention-entry') ?? [];
          const planText = [...plans].map((plan) => {
            const title = plan.querySelector('strong').getClientRects()[0];
            const source = plan.querySelector('small').getClientRects()[0];
            return [Math.round(title.x), Math.round(title.top), Math.round(source.top)];
          });
          resolve({ viewport: [innerWidth, innerHeight], documentWidth: document.documentElement.scrollWidth,
            queue: [bounds.x, bounds.y, bounds.width, bounds.height], scopes: [...panel.querySelectorAll('[aria-label="任务项目范围"] button')].map(e => [e.textContent, e.getAttribute('aria-pressed')]),
            groups: [...panel.querySelectorAll('.queue-object-grid.group-parent')].map(e => [e.innerText, e.getAttribute('aria-expanded'), e.classList.contains('contains-current')]),
            nested: [...panel.querySelectorAll('.nested-view-row')].map(e => [e.innerText, Math.round(e.getBoundingClientRect().y)]),
            attention: panel.querySelector('.queue-attention-toggle').innerText, flow,
            drawer: drawer && { belowCaption: drawer.previousElementSibling === caption && drawer.getBoundingClientRect().top >= caption.getBoundingClientRect().bottom,
              scroll: drawer.parentElement.classList.contains('task-table'),
              insideViewport: drawer.getBoundingClientRect().right <= innerWidth && document.documentElement.scrollWidth <= innerWidth,
              groups: [...drawer.querySelectorAll('h3')].map(h => h.textContent),
              activeScope: drawer.querySelector('[aria-pressed="true"]')?.textContent, planText,
              fromHeading: Math.round(drawer.getBoundingClientRect().top - panel.querySelector('h2').getBoundingClientRect().top) } });
        }))))` });
      const observation = (dom.result as { value?: {
        flow: { topbarGap: number; runIconX: number; viewIconX: number; nestedGap: number; selectedRun: [number, number]; tableScrollbar?: number; selected: string | null;
          empty?: boolean; bottomGap?: number };
        drawer?: { belowCaption: boolean; scroll: boolean; insideViewport: boolean; groups: string[]; activeScope: string; planText: number[][]; fromHeading: number };
      } }).value;
      if (scenario === "attention" && (!observation?.drawer?.belowCaption || !observation.drawer.scroll ||
          !observation.drawer.insideViewport || observation.drawer.groups.length !== 5 || observation.drawer.activeScope !== "全部人")) {
        throw new Error(`Task attention did not fit below the queue columns: ${JSON.stringify(observation?.drawer)}`);
      }
      if (scenario === "attention" && name === "narrow") {
        const plans = observation?.drawer?.planText;
        if (plans?.length !== 2 || plans.some(([x, titleTop, pathTop]) => x! < 43 || x! > 52 || Math.abs(pathTop! - titleTop!) > 3)) {
          throw new Error(`Narrow attention paths should start inline at the design inset: ${JSON.stringify(plans)}`);
        }
      }
      if (empty) {
        const flow = observation?.flow;
        if (!flow?.empty || Math.abs(flow.bottomGap ?? Infinity) > 2) {
          throw new Error(`Empty queue did not fill the viewport: ${JSON.stringify(flow)}`);
        }
      } else if (!observation?.flow || observation.flow.nestedGap < 5) {
        throw new Error(`Review view rows are missing spacing: ${JSON.stringify(observation?.flow)}`);
      } else if (name === "narrow") {
        const flow = observation?.flow;
        if (!flow || flow.topbarGap > 8 || flow.runIconX < 37 || flow.runIconX > 50 || flow.viewIconX < 55 ||
            flow.viewIconX > 70 || flow.selectedRun[0] !== 35 || flow.selectedRun[1] !== 39 || flow.selected !== "true") {
          throw new Error(`Narrow queue geometry did not fit the design: ${JSON.stringify(flow)}`);
        }
      } else if (observation.flow.selectedRun[0] !== 43 || observation.flow.selectedRun[1] < 38 || observation.flow.selectedRun[1] > 41) {
        throw new Error(`Desktop child selection did not keep its inset: ${JSON.stringify(observation.flow)}`);
      }
      frames.push({ name, observation });
      const screenshot = await cdp("Page.captureScreenshot", { format: "png", fromSurface: true });
      await writeFile(path.join(directory, `${prefix}${name}.png`), Buffer.from(String(screenshot.data), "base64"));
      if (scenario === "attention") {
        const lower = await cdp("Runtime.evaluate", { awaitPromise: true, returnByValue: true, expression: `
          (() => {
            const section = document.querySelector(".queue-attention");
            const last = section.querySelector(".queue-attention-group:last-of-type");
            const list = section.closest(".task-table");
            window.restoreAttentionCapture = { list, innerTop: list.scrollTop, windowTop: scrollY };
            last.scrollIntoView({ block: "end" });
            return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
              const bounds = last.getBoundingClientRect();
              resolve(bounds.top >= 0 && bounds.bottom <= innerHeight + 1);
            })));
          })()` });
        if ((lower.result as { value?: boolean }).value !== true) throw new Error("Last attention category is not visible after scrolling");
        const scrolled = await cdp("Page.captureScreenshot", { format: "png", fromSurface: true });
        await writeFile(path.join(directory, `${prefix}lower-${name}.png`), Buffer.from(String(scrolled.data), "base64"));
        await cdp("Runtime.evaluate", { expression: `(() => {
          const { list, innerTop, windowTop } = window.restoreAttentionCapture;
          list.scrollTop = innerTop;
          window.scrollTo(0, windowTop);
          delete window.restoreAttentionCapture;
        })()` });
      }
    }
    await writeFile(path.join(directory, `${prefix}observations.json`), JSON.stringify(frames, null, 2));
  } finally {
    await cdp("Emulation.clearDeviceMetricsOverride");
    socket.close();
  }
}

const fixture = String.raw`
import { createRoot } from "react-dom/client";
import { BrowserRouter, Link, Route, Routes, useLocation, useParams } from "react-router-dom";
import { App } from "./src/App.tsx";
import { ProjectRelatedTasks } from "./src/views/profile/ProjectRelatedTasks.tsx";

const requests = [];
const attentionRequests = [];
const pinRequests = [];
let visualScenario = false;
let designAttention = false;
const networkFetch = window.fetch.bind(window);
const projectData = { id: 123, pathWithNamespace: "sample/project" };
const mr = { iid: 10, title: "fix(table): 修复空数据时的列宽抖动", sourceBranch: "fix", targetBranch: "main" };
const issue = { iid: 10, title: "记录评审回写失败时的操作指引" };
const fixtureAges = { "01": 120, "03": 90, "05": 32, "06": 32, "07": 10, "08": 1 };
const run = (id, day, status, target) => {
  const date = new Date(Date.now() - fixtureAges[day] * 60000).toISOString();
  return { id, project: projectData, status, ...target, agent: "codex", trigger: "SLASH_REVIEW", payload: {},
    createdAt: date, updatedAt: date };
};
const recent = run("mr-latest", "05", "COMPLETED", { mergeRequest: mr });
const older = run("mr-older", "01", "FAILED", { mergeRequest: mr });
const issueRun = run("issue-latest", "03", "FAILED", { issue });
const pendingOwn = { ...run("pending-own", "07", "PENDING", { issue: { iid: 12, title: "Own GitLab wait" } }), trigger: "ISSUE_ASSIGNED_PLAN" };
const nested = { ...run("review-view", "06", "COMPLETED", { mergeRequest: mr }), trigger: "MR_REVIEW_VIEW" };
const comparison = { ...run("review-comparison", "06", "COMPLETED", { mergeRequest: mr }), trigger: "MR_REVIEW_VIEW_COMPARE" };
// Starred queue scenario from the locked Open Design reference (796f7849).
const referenceTask = (id, ageMinutes, status, trigger, agent, project, kind, iid, title) => {
  const date = new Date(Date.now() - ageMinutes * 60000).toISOString();
  const target = kind === "mr" ? { mergeRequest: { iid, title, sourceBranch: "fix/table-column-width", targetBranch: "main" } } : { issue: { iid, title } };
  return { id, project, status, trigger, agent, ...target, payload: {}, createdAt: date, updatedAt: date };
};
const admin = { id: 201, pathWithNamespace: "ndx/frontend-engineering/apps/admin-console" };
const gateway = { id: 202, pathWithNamespace: "infra/platform/gateway" };
const frontend = { id: 203, pathWithNamespace: "ndx/frontend-engineering/vue-cli-plugins/fe-agent" };
const runningTitle = "表单校验规则抽成可复用组合";
const blockedTitle = "feat(gateway): 支持按租户限流";
const galleryRunning = referenceTask("gallery-running", 0, "RUNNING", "ISSUE_PLAN", "claude", admin, "issue", 88, runningTitle);
const galleryBlocked = referenceTask("gallery-blocked", 10, "BLOCKED_AUTH", "MR_UPDATED_REVIEW", "codex", gateway, "mr", 214, blockedTitle);
const galleryEarlier = referenceTask("gallery-earlier", 1440, "COMPLETED", "MR_ASSIGNED_REVIEW", "codex", gateway, "mr", 214, blockedTitle);
const galleryReview = referenceTask("gallery-review", 32, "COMPLETED", "MR_ASSIGNED_REVIEW", "codex", frontend, "mr", 205, mr.title);
const galleryReviewOld = referenceTask("gallery-review-old", 60, "FAILED", "MR_UPDATED_REVIEW", "codex", frontend, "mr", 205, mr.title);
const galleryIssue = referenceTask("gallery-issue", 120, "COMPLETED", "ISSUE_PLAN", "codex", frontend, "issue", 42, issue.title);
const galleryIssueOld = referenceTask("gallery-issue-old", 1440, "CANCELLED", "ISSUE_PLAN", "codex", frontend, "issue", 42, issue.title);
const galleryView = { ...nested, ...galleryReview, id: "gallery-view", trigger: "MR_REVIEW_VIEW" };
const galleryCompare = { ...comparison, ...galleryReview, id: "gallery-compare", trigger: "MR_REVIEW_VIEW_COMPARE" };
const gallery = [
  [galleryRunning],
  [galleryBlocked, galleryEarlier],
  [galleryReview, galleryReviewOld],
  [galleryIssue, galleryIssueOld],
];
const galleryGroups = gallery.map((runs) => {
  const task = runs[0];
  const kind = task.mergeRequest ? "mr" : "issue";
  const object = task.mergeRequest ?? task.issue;
  return { key: kind + ":" + task.project.id + ":" + object.iid, kind, iid: object.iid,
    title: object.title, project: task.project, latestTask: task, taskCount: runs.length, lastActivityAt: task.createdAt,
    expandable: runs.length > 1 };
});
const summaries = (filter) => {
  if (visualScenario) return galleryGroups;
  const mrTask = filter === "failed" ? older : recent;
  const all = [
    { key: "mr:123:10", kind: "mr", iid: 10, title: mr.title, latestTask: mrTask, taskCount: filter ? 1 : 2 },
    { key: "issue:123:10", kind: "issue", iid: 10, title: issue.title, latestTask: issueRun, taskCount: 1 },
  ].map((group) => ({ ...group, project: projectData, lastActivityAt: group.latestTask.createdAt }));
  if (filter === "failed") return all.reverse();
  return filter ? [] : all;
};
const plan = {
  id: "own-plan", type: "issue", approvalStatus: "PENDING", project: projectData, task: issueRun,
  createdAt: recent.createdAt, updatedAt: recent.updatedAt,
  target: { kind: "issue", iid: 11, title: "Own plan" }, links: { planArchiveUrl: "/web/plans/own-plan" },
  canReview: true, needsYourReview: true,
};
let detailUnavailable = false;
let queueUnavailable = false;
let runningDetailReads = 0;
let scopeScenario;
const headReads = [];
const designProject = (project) => ({ id: project.id, path: project.pathWithNamespace });
const designCli = { id: 204, pathWithNamespace: "ndx/frontend-engineering/vue-cli-plugins/cli-tools" };
const designPlan = (id, type, task, target, minutesAgo) => ({
  ...plan, id, type, task, target, project: task.project, createdAt: new Date(Date.now() - minutesAgo * 60000).toISOString(),
  links: { planArchiveUrl: "/web/plans/" + id, plannotatorUrl: "/web/plans/" + id + "/review" },
});
const sameDay = new Date().toISOString();
const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000).toISOString();
const referenceApprovals = [
  designPlan("issue-88-plan", "issue", galleryRunning, { kind: "issue", iid: 88, title: "实施计划" }, 180),
  designPlan("mr-205-plan", "merge_request", galleryReview, { kind: "merge_request", iid: 205, title: "修复计划" }, 1440),
];
window.fetch = (input, options) => {
  const url = new URL(input, location.origin);
  if (url.pathname === "/api/auth/gitlab/me") return Promise.resolve(Response.json({
    user: { id: 42, username: "alice" }, canWrite: true, skillRegistryEnabled: true, docsUrl: "https://example.com/docs",
  }));
  if (url.pathname === "/api/skills/v1/binding-attention") {
    const projectId = url.searchParams.get("projectId");
    pinRequests.push(projectId);
    if (designAttention) return Promise.resolve(Response.json({
      items: [{ skill: "fe-review:vue-strict", scope: { kind: "project", ref: "203" }, label: frontend.pathWithNamespace,
        slot: "review", version: "1234567890abcdef", mine: true }], truncated: false,
    }));
    return Promise.resolve(Response.json({ items: projectId === null ? [
      { skill: "frontend:vue-review", scope: { kind: "group", ref: "sample" }, label: "sample", slot: "review", version: "1234567890abcdef", mine: false },
    ] : [], truncated: false }));
  }
  if (url.pathname === "/api/skills/v1/sources") return Promise.resolve(Response.json({
    sources: designAttention ? [] : [
      { name: "own-skill-failure", scope: "personal", owner: "alice", status: "active", canManage: true, lastError: "sync failed" },
      { name: "shared-skill-failure", scope: "group", owner: "team", status: "active", canManage: true, lastError: "sync failed" },
      { name: "read-only-skill", scope: "group", owner: "team", status: "active", canManage: false, lastError: "sync failed" },
      { name: "delisted-skill", scope: "personal", owner: "alice", status: "delisted", canManage: true, lastError: "sync failed" },
    ],
  }));
  if (url.pathname === "/api/project-stars") return Promise.resolve(Response.json({
    projectIds: scopeScenario?.stars ?? (visualScenario ? [201, 202, 203] : [123]),
  }));
  if (url.pathname === "/api/approvals") return Promise.resolve(Response.json({
    approvals: designAttention ? referenceApprovals : [plan,
      { ...plan, id: "other-plan", needsYourReview: false, target: { ...plan.target, title: "Other plan" } },
      { ...plan, id: "reader-plan", canReview: false, needsYourReview: false, target: { ...plan.target, title: "Read-only plan" } }],
    authorizationWaits: visualScenario ? [{ taskId: galleryBlocked.id, project: gateway, title: "MR !214 评审",
      waitingSince: new Date(Date.now() - 10 * 60_000).toISOString() }]
      : [{ taskId: pendingOwn.id, project: projectData, title: pendingOwn.issue.title, waitingSince: pendingOwn.createdAt }],
  }));
  if (url.pathname === "/api/profile/attention") {
    attentionRequests.push(url.searchParams.get("projectId"));
    if (designAttention) return Promise.resolve(Response.json({
      candidates: ["金额一律用 Decimal", "表单校验复用 useRules", "接口错误统一提示"].map((title, i) =>
        ({ project: designProject(admin), seq: i + 1, title, mine: true, updatedAt: sameDay })),
      drafts: [{ project: designProject(designCli), id: "acme-ui", mergeRequestIid: 198, packageName: "@acme/ui", version: "2.0", mine: false, updatedAt: twoDaysAgo }],
      truncated: false,
    }));
    return Promise.resolve(Response.json({
      candidates: [{ project: { id: 123, path: "sample/project" }, seq: 7, title: "Own rule", mine: true, updatedAt: sameDay }],
      drafts: [{ project: { id: 123, path: "sample/project" }, id: "draft-1", mergeRequestIid: 15, packageName: "Shared notice", version: null, mine: false, updatedAt: twoDaysAgo }],
      truncated: false,
    }));
  }
  if (url.pathname === "/api/task-groups/locate") {
    if (url.searchParams.get("task") === pendingOwn.id) return Promise.resolve(Response.json({ rowTaskId: pendingOwn.id, group: null }));
    const groupKey = visualScenario ? "mr:203:205" : "mr:123:10";
    return Promise.resolve(Response.json({ groupKey, rowTaskId: visualScenario ? galleryReview.id : recent.id,
      group: summaries(null).find((group) => group.key === groupKey) }));
  }
  if (url.pathname.startsWith("/api/task-groups/")) {
    const key = decodeURIComponent(url.pathname).split("/")[3];
    if (visualScenario) {
      const runs = gallery[galleryGroups.findIndex((group) => group.key === key)] ?? [];
      return Promise.resolve(Response.json({ tasks: runs.map((task) => ({
        task, ...(task === galleryReview ? { viewTasks: [
          { task: galleryView, kind: "view", status: "READY" },
          { task: galleryCompare, kind: "compare", status: "READY" },
        ] } : {}),
      })) }));
    }
    const review = { task: recent, viewTasks: [
      { task: nested, kind: "view", status: "READY" },
      { task: comparison, kind: "compare", status: "READY" },
    ] };
    const tasks = key.startsWith("issue:") ? [{ task: issueRun }]
      : url.searchParams.get("filter") === "failed" ? [{ task: older }] : [review, { task: older }];
    return Promise.resolve(Response.json({ tasks }));
  }
  if (url.pathname.startsWith("/api/tasks/")) {
    const task = [recent, older, issueRun, pendingOwn, nested, comparison, ...gallery.flat(), galleryView, galleryCompare].find((item) => url.pathname.endsWith("/" + item.id));
    if (task === galleryRunning) {
      runningDetailReads += 1;
      if (detailUnavailable) return Promise.resolve(new Response(null, { status: 503 }));
    }
    if (task) return Promise.resolve(Response.json({ task, logs: [] }));
  }
  if (url.pathname !== "/api/task-groups") return networkFetch(input, options);
  if (queueUnavailable) return Promise.resolve(Response.json({ error: "Fixture queue temporarily unavailable" }, { status: 503 }));
  const project = url.searchParams.get("project");
  const kind = url.searchParams.get("kind");
  if (!kind && scopeScenario) {
    const starred = url.searchParams.get("scope") === "starred";
    const selectedFilter = url.searchParams.get("filter");
    headReads.push([scopeScenario.name, starred, selectedFilter]);
    if (scopeScenario.failed) return Promise.resolve(Response.json({ error: "Starred queue unavailable" }, { status: 503 }));
    const groups = selectedFilter ? [] : starred ? galleryGroups.filter((group) => scopeScenario.stars.includes(group.project.id)) : galleryGroups;
    const response = Response.json({
      groups,
      statusCounts: starred ? { all: 0, failed: 0, running: 0, blocked: 0, completed: 0 }
        : { all: 7, failed: 1, running: 1, blocked: 1, completed: 3 },
    });
    return scopeScenario.gate && starred ? scopeScenario.gate.then(() => response) : Promise.resolve(response);
  }
  if (!kind) return Promise.resolve(Response.json({
    groups: summaries(url.searchParams.get("filter")), statusCounts: visualScenario
      ? { all: 7, failed: 1, running: 1, blocked: 1, completed: 3 }
      : { all: 3, failed: 2, running: 0, blocked: 0, completed: 1 },
  }));
  requests.push([project, kind, url.searchParams.get("limit")]);
  const groups = project === "123" && (kind === "issue" || kind === "mr") ? [{
    key: kind + ":123:10", iid: 10,
    title: kind === "issue" ? "记录评审回写失败时的操作指引" : "fix(table): 修复空数据时的列宽抖动",
    latestTask: { id: kind + "-latest", status: "COMPLETED" },
  }] : [];
  return Promise.resolve(Response.json({ groups }));
};

function Project() {
  const { id } = useParams();
  return <><Link to="/projects/456">Empty project</Link><Link data-queue-capture to="/tasks">Capture queue</Link><ProjectRelatedTasks key={id} projectId={Number(id)} /></>;
}
function Fixture() {
  const location = useLocation();
  return location.pathname === "/tasks" ? <>
    <Link data-back-to-project style={{ position: "absolute", clipPath: "inset(50%)" }} to="/projects/123">Project fixture</Link>
    <App />
  </> : <Routes><Route path="/projects/:id" element={<Project />} /></Routes>;
}
createRoot(document.getElementById("root")).render(<BrowserRouter><Fixture /></BrowserRouter>);

const link = (name) => [...document.querySelectorAll("a")].find(item => item.textContent.includes(name));
async function waitFor(check, description) {
  const deadline = performance.now() + 5000;
  while (!check()) {
    if (performance.now() >= deadline) throw new Error(description);
    await new Promise(resolve => requestAnimationFrame(resolve));
  }
}
function send(value) {
  return fetch("/receipt", { method: "POST", body: JSON.stringify(value) });
}

try {
  await waitFor(() => link("记录评审回写失败时的操作指引") && link("fix(table): 修复空数据时的列宽抖动"), "Object panels did not load");
  const issueLink = new URL(link("记录评审回写失败时的操作指引").href).search;
  link("fix(table): 修复空数据时的列宽抖动").click();
  await waitFor(() => location.pathname === "/tasks", "Object link did not open the task queue");
  const mergeRequest = location.search;
  history.back();
  await waitFor(() => link("Empty project") && link("fix(table): 修复空数据时的列宽抖动"), "Back navigation did not reload the project objects");
  link("fix(table): 修复空数据时的列宽抖动").click();
  const parents = () => [...document.querySelectorAll(".task-row.queue-object-grid")];
  const filter = (name) => [...document.querySelectorAll('[aria-label="任务状态筛选"] button')].find((button) => button.textContent === name);
  await waitFor(() => parents().length === 2 && document.querySelector('[data-task-id="review-view"]'), "Grouped queue or nested review was missing");
  const initial = parents().map((row) => row.querySelector(".queue-object-id").textContent);
  const beforeToggle = history.length;
  parents()[0].click();
  await waitFor(() => parents()[0].getAttribute("aria-expanded") === "false", "Whole-row click did not collapse");
  parents()[0].click();
  await waitFor(() => parents()[0].getAttribute("aria-expanded") === "true", "Whole-row click did not expand");
  if (history.length !== beforeToggle) throw new Error("Reopening the selected group added another history entry");
  await waitFor(() => document.querySelector(".queue-attention-toggle strong").textContent === "2+", "Closed drawer did not mark the incomplete total");
  document.querySelector(".queue-attention-toggle").click();
  await waitFor(() => link("Own plan") && link("Own rule") &&
    document.querySelector(".queue-attention-toggle strong").textContent === "3", "Personal plan, rule candidate, or complete count did not appear");
  const ownRule = link("Own rule").getAttribute("href") === "/profile/123/rules/7" && !link("Shared notice") &&
    document.querySelector(".queue-attention-toggle strong").textContent === "3";
  const ownAttention = link("Own plan").getAttribute("href") === "/web/plans/own-plan" && !link("Other plan");
  const detailLink = link("Own GitLab wait");
  const reauthorize = new URL(link("重新授权").href);
  const authWait = detailLink.getAttribute("href") === "/tasks?task=pending-own&project=123" &&
    reauthorize.pathname === "/api/auth/gitlab/start" && reauthorize.searchParams.get("returnTo") === detailLink.getAttribute("href") &&
    detailLink.querySelector("time")?.dateTime === pendingOwn.createdAt;
  [...document.querySelectorAll('[aria-label="待处理事项范围"] button')].find((button) => button.textContent === "全部人").click();
  await waitFor(() => link("Other plan") && link("Shared notice"), "Broader attention scope did not reveal the shared plan and draft");
  const allAttention = !link("Read-only plan") && document.querySelector(".queue-attention-toggle strong").textContent === "5";
  const sharedNotice = link("Shared notice").getAttribute("href") === "/profile/123/notices#notice-draft-1";
  const scopedReview = location.search;
  detailLink.click();
  await waitFor(() => new URL(location.href).searchParams.get("task") === pendingOwn.id &&
    new URL(location.href).searchParams.get("project") === "123", "Opening the scoped wait lost its project");
  history.back();
  await waitFor(() => location.search === scopedReview && document.querySelector('.queue-attention-close'),
    "Returning from the scoped wait lost the selected review");
  const closeAttention = document.querySelector('.queue-attention-close');
  closeAttention.focus();
  closeAttention.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await waitFor(() => !document.querySelector('.queue-attention') && document.activeElement?.classList.contains("queue-attention-toggle"),
    "Escape did not close the drawer and return focus");
  filter("失败").click();
  await waitFor(() => location.search.includes("task=mr-older") && document.querySelector('[data-task-id="mr-older"]')?.getAttribute("aria-current") === "true", "Filter did not choose an older matching run of the same MR");
  const failed = parents().map((row) => [row.querySelector(".queue-object-id").textContent, row.querySelector(".queue-object-count").textContent]);
  filter("运行中").click();
  await waitFor(() => document.body.textContent.includes("当前筛选无匹配任务"), "Empty filter did not render");
  const emptyStatus = !new URL(location.href).searchParams.has("task");
  document.querySelector('[data-back-to-project]').click();
  await waitFor(() => link("Empty project"), "Project navigation did not return after task filters");
  link("Empty project").click();
  await waitFor(() => document.body.textContent.includes("这个项目还没有 Issue 任务。") &&
    document.body.textContent.includes("这个项目还没有合并请求任务。"), "Empty project did not render");
  const empty = !link("记录评审回写失败时的操作指引") && !link("fix(table): 修复空数据时的列宽抖动");
  visualScenario = true;
  document.querySelector('[data-queue-capture]').click();
  await waitFor(() => parents().length === 4, "Visual queue mix did not load");
  const referenceObjects = ["Issue #88", "MR !214", "MR !205", "Issue #42"];
  if (!parents().every((row, index) => row.querySelector(".queue-object-id").textContent === referenceObjects[index])) {
    throw new Error("Queue did not match the design fixture’s object order and identifiers");
  }
  const reviewObject = parents()[2];
  if (reviewObject.getAttribute("aria-expanded") !== "true") reviewObject.click();
  await waitFor(() => reviewObject.classList.contains("contains-current"), "The expanded selected object did not keep its highlight");
  if (parents()[0].hasAttribute("aria-expanded") || parents()[0].querySelector(".group-chevron")) {
    throw new Error("A single Issue run with no related work showed disclosure");
  }
  await waitFor(() => document.querySelector('[aria-label="任务项目范围"] button[aria-pressed="true"]')?.textContent === "星标项目" &&
    document.querySelector('[data-task-id="gallery-view"]') && document.querySelector('[data-task-id="gallery-compare"]'),
    "Starred queue, selected review or its nested comparison missing in visual state");
  const arrow = reviewObject.querySelector(".group-chevron");
  if (getComputedStyle(arrow).pointerEvents !== "none" || arrow.parentElement.hasAttribute("title")) {
    throw new Error("The disclosure arrow intercepted the row or inherited the timestamp tooltip");
  }
  const visual = await fetch("/queue-capture");
  if (!visual.ok) throw new Error(await visual.text());
  document.querySelector('button[aria-label="刷新"]').click();
  document.querySelector(".queue-attention-toggle").click();
  await waitFor(() => link("Own plan") && link("重新授权") && link("own-skill-failure"),
    "The global drawer did not load the functional actions");
  const ownSkill = !link("frontend 有新版本") && !link("shared-skill-failure") &&
    link("own-skill-failure").getAttribute("href") === "/skills/own-skill-failure";
  [...document.querySelectorAll('[aria-label="待处理事项范围"] button')].find((button) => button.textContent === "全部人").click();
  await waitFor(() => link("shared-skill-failure") && link("frontend 有新版本"), "Shared skill actions requiring a manager did not appear");
  const skillActions = ownSkill && !link("read-only-skill") && !link("delisted-skill") &&
    link("shared-skill-failure").getAttribute("href") === "/skills/shared-skill-failure" &&
    link("frontend 有新版本").getAttribute("href") === "/settings/project?scope=group%3Asample&label=sample&slot=review#skill-binding";
  document.querySelector(".queue-attention-close").click();
  await waitFor(() => !document.querySelector(".queue-attention"), "Functional attention scenario did not close");
  designAttention = true;
  document.querySelector('[aria-label="刷新"]').click();
  document.querySelector(".queue-attention-toggle").click();
  await waitFor(() => {
    const count = document.querySelector(".queue-attention-toggle strong").textContent;
    const counts = Array.from(document.querySelectorAll(".queue-attention h3 span"), (number) => number.textContent);
    return count === "8" && counts.join("/") === "2/3/1/1/1" &&
      link("Issue #88 实施计划")?.querySelector("time")?.textContent === "3 小时前" &&
      link("MR !205 修复计划")?.querySelector("time")?.textContent === "昨天" &&
      link("「金额一律用 Decimal」等 3 条")?.getAttribute("href") === "/profile/201/queue" &&
      link("「金额一律用 Decimal」等 3 条")?.querySelector("time")?.textContent === "今天" &&
      link("@acme/ui 2.0 的变更须知")?.querySelector("time")?.textContent === "2 天前" &&
      link("fe-review 有新版本") && link("MR !214 评审");
  }, "The data from the design scenario did not load");
  const visualAttention = await fetch("/queue-capture/attention");
  if (!visualAttention.ok) throw new Error(await visualAttention.text());
  const globalWait = document.querySelector('.queue-attention a[href="/tasks?task=gallery-blocked"]');
  const globalReturn = new URL(link("重新授权").href).searchParams.get("returnTo");
  if (!globalWait || globalReturn !== globalWait.getAttribute("href")) throw new Error("Global wait target and OAuth return location disagree");
  globalWait.click();
  await waitFor(() => new URL(location.href).searchParams.get("task") === galleryBlocked.id &&
    !new URL(location.href).searchParams.has("project") &&
    document.querySelector(".tasks-body.mobile-detail-open .detail-title")?.textContent.includes("支持按租户限流"),
    "Opening a global wait did not open its selected detail on narrow screens");
  const attentionTask = await fetch("/queue-capture/attention-task");
  if (!attentionTask.ok) throw new Error(await attentionTask.text());
  document.querySelector(".task-mobile-return").click();
  document.querySelector(".queue-attention-close").click();
  parents()[0].click();
  await waitFor(() => location.search.includes("task=gallery-running") && runningDetailReads > 0, "Running task detail did not load");
  if (!document.querySelector(".tasks-body.mobile-detail-open")) throw new Error("A single-run target did not open its detail");
  await new Promise(resolve => requestAnimationFrame(resolve));
  const notice = () => document.querySelector(".topbar-notice")?.textContent;
  const refreshDetailPoll = () => document.dispatchEvent(new Event("visibilitychange"));
  detailUnavailable = true;
  refreshDetailPoll();
  await waitFor(() => notice() === "Failed to load task detail", "Temporary task detail failure did not surface");
  detailUnavailable = false;
  refreshDetailPoll();
  await waitFor(() => !notice(), "Identical successful task detail left the failure banner visible");
  const recoveredDetail = location.search.includes("task=gallery-running");
  queueUnavailable = true;
  document.querySelector('button[aria-label="刷新"]').click();
  await waitFor(() => notice() === "Fixture queue temporarily unavailable", "Unrelated queue failure was cleared by detail success");
  const beforeSuccess = runningDetailReads;
  refreshDetailPoll();
  await waitFor(() => runningDetailReads > beforeSuccess, "Recovered task detail stopped refreshing");
  const queueErrorPreserved = notice() === "Fixture queue temporarily unavailable";
  document.querySelector(".task-mobile-return").click();
  queueUnavailable = false;
  const go = (search = "") => {
    history.pushState(null, "", "/tasks" + search);
    window.dispatchEvent(new PopStateEvent("popstate"));
  };
  const scope = () => new URL(location.href).searchParams.get("scope");
  const emptyStars = () => document.body.textContent.includes("星标项目暂无匹配任务");
  const scopeButton = (name) => [...document.querySelectorAll('[aria-label="任务项目范围"] button')]
    .find((button) => button.textContent === name);
  let releaseStars;
  const pendingStars = new Promise(resolve => { releaseStars = resolve; });
  scopeScenario = { name: "new-user", stars: [], gate: pendingStars };
  go("?scope=all");
  await waitFor(() => scopeButton("全部项目").getAttribute("aria-pressed") === "true" &&
    headReads.some(([name, starred]) => name === "new-user" && !starred), "Could not start from the all-project page");
  go();
  await waitFor(() => headReads.some(([name, starred]) => name === "new-user" && starred), "Did not query the default starred scope");
  await new Promise(resolve => requestAnimationFrame(resolve));
  if (scope() !== null || headReads.filter(([name, starred]) => name === "new-user" && !starred).length > 1) {
    throw new Error("Fell back while the starred request was still loading");
  }
  releaseStars();
  await waitFor(() => scope() === "all" && parents().length === 4 &&
    scopeButton("全部项目").getAttribute("aria-pressed") === "true", "A new user did not see all available tasks");
  const fallbackReview = parents()[2];
  if (fallbackReview.getAttribute("aria-expanded") === "true") {
    fallbackReview.click();
    await waitFor(() => fallbackReview.getAttribute("aria-expanded") === "false", "The fallback review could not be collapsed");
  }
  fallbackReview.click();
  await waitFor(() => location.search.includes("task=gallery-review") && fallbackReview.classList.contains("contains-current") &&
    document.querySelector('[data-task-id="gallery-view"]'), "The fallback queue could not expand its review details");
  const allVisual = await fetch("/queue-capture/all");
  if (!allVisual.ok) throw new Error(await allVisual.text());
  filter("失败").click();
  await waitFor(() => headReads.some(([name, starred, status]) => name === "new-user" && !starred && status === "failed"),
    "Status filtering changed the automatic all-project scope");
  scopeScenario = { name: "empty-stars", stars: [999] };
  go();
  await waitFor(() => scope() === "all" && parents().length === 4, "Starred projects without tasks did not fall back");
  scopeButton("星标项目").click();
  await waitFor(() => scope() === "starred" && emptyStars(), "An explicit starred selection did not stay empty");
  const emptyVisual = await fetch("/queue-capture/empty");
  if (!emptyVisual.ok) throw new Error(await emptyVisual.text());

  go("?filter=failed");
  await waitFor(() => headReads.some(([name, starred, status]) => name === "empty-stars" && starred && status === "failed") && emptyStars(),
    "Explicit status filtering did not stay in the starred scope");
  if (scope() !== null) throw new Error("An empty status filter changed the project scope");
  go("?scope=starred");
  await waitFor(() => scopeButton("星标项目").getAttribute("aria-pressed") === "true" && emptyStars(), "The starred deep link fell back");
  if (scope() !== "starred") throw new Error("The explicit starred URL changed");
  go("?scope=all");
  await waitFor(() => scopeButton("全部项目").getAttribute("aria-pressed") === "true" && parents().length === 4, "The all-project deep link did not load");
  scopeScenario = { name: "failed-stars", stars: [], failed: true };
  go();
  await waitFor(() => headReads.some(([name, starred]) => name === "failed-stars" && starred) &&
    document.body.textContent.includes("任务队列加载失败"), "A starred queue error did not stay visible");
  if (scope() !== null || headReads.some(([name, starred]) => name === "failed-stars" && !starred)) {
    throw new Error("A failed request changed the project scope");
  }
  await send({ checkedDefaultScope: true, issue: issueLink, mergeRequest, initial, failed, ownAttention, allAttention, authWait,
    emptyStatus, empty, requests, recoveredDetail, queueErrorPreserved, ownRule, sharedNotice, skillActions, attentionRequests, pinRequests });
} catch (error) {
  await send({ error: error.stack ?? String(error) });
}
`;

it.skipIf(!chrome)("opens the latest issue and MR tasks and isolates empty project panels", async () => {
  const bundle = await esbuild.build({
    bundle: true, write: false, jsx: "automatic", platform: "browser", format: "esm",
    define: { "import.meta.env.DEV": "false" }, alias: { "@": path.resolve("apps/web/src") },
    stdin: { contents: fixture, loader: "tsx", resolveDir: path.resolve("apps/web") },
  });
  let report!: (result: unknown) => void;
  const receipt = new Promise<unknown>((resolve) => { report = resolve; });
  const profile = await mkdtemp(path.join(os.tmpdir(), "project-queue-chromium-"));
  const stylesheet = await readFile(path.resolve("apps/web/src/styles.css"), "utf8");
  const [lightLogo, darkLogo] = await Promise.all([readFile("apps/web/public/logo.svg"), readFile("apps/web/public/logo-dark.svg")]);
  const server = createServer(async (request, response) => {
    if (request.url === "/fixture.js") {
      response.writeHead(200, { "content-type": "application/javascript" }).end(bundle.outputFiles[0]!.text);
    } else if (request.url === "/console.css") {
      response.writeHead(200, { "content-type": "text/css" }).end(stylesheet);
    } else if (request.url === "/logo.svg" || request.url === "/logo-dark.svg") {
      response.writeHead(200, { "content-type": "image/svg+xml" }).end(request.url === "/logo.svg" ? lightLogo : darkLogo);
    } else if (request.url === "/queue-capture" || request.url === "/queue-capture/empty" || request.url === "/queue-capture/all" || request.url === "/queue-capture/attention" || request.url === "/queue-capture/attention-task") {
      try {
        const scenario = request.url.endsWith("/empty") ? "empty" : request.url.endsWith("/all") ? "all"
          : request.url.endsWith("/attention") ? "attention" : request.url.endsWith("/attention-task") ? "attention-task" : "starred";
        if (visualRoot) await captureQueue(profile, visualRoot, scenario);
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
  const child = spawn(chrome!, ["--headless", "--no-sandbox", "--disable-dev-shm-usage", "--window-size=1440,900",
    ...(visualRoot ? ["--remote-debugging-port=0"] : []),
    `--user-data-dir=${profile}`, `http://127.0.0.1:${address.port}/projects/123`], { stdio: "ignore" });
  const closed = once(child, "close");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const observed = await Promise.race([
      receipt,
      closed.then(([code]) => { throw new Error(`Chromium exited early (${code})`); }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("No project browser receipt")), 20_000); }),
    ]);
    expect(observed).toEqual({
      checkedDefaultScope: true,
      issue: "?project=123&task=issue-latest",
      mergeRequest: "?project=123&task=mr-latest",
      initial: ["MR !10", "Issue #10"],
      failed: [["Issue #10", "1 次"], ["MR !10", "1 次"]],
      ownAttention: true,
      allAttention: true,
      authWait: true,
      ownRule: true,
      sharedNotice: true,
      skillActions: true,
      attentionRequests: ["123", null, null],
      pinRequests: ["123", null, null],
      emptyStatus: true,
      empty: true,
      recoveredDetail: true,
      queueErrorPreserved: true,
      requests: expect.arrayContaining([["123", "issue", "5"], ["123", "mr", "5"], ["456", "issue", "5"], ["456", "mr", "5"]]),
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
