import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { visualReviewSnapshot } from "../apps/server/src/http/task-detail.ts";

const require = createRequire(import.meta.url);
const esbuild = createRequire(require.resolve("../apps/web/node_modules/vite/package.json"))("esbuild") as {
  build(options: Record<string, unknown>): Promise<{ outputFiles: Array<{ text: string }> }>;
};
const chrome = process.env.WEBTTY_TEST_CHROMIUM;
const visualRoot = process.env.CONSOLE_VISUAL_ARTIFACTS;

type QueueScenario = "starred" | "all" | "empty" | "review" | "project" | "attention" | "held" | "released";
const capturePaths = new Map<string, QueueScenario>([
  ["/queue-capture", "starred"],
  ["/queue-capture/all", "all"],
  ["/queue-capture/empty", "empty"],
  ["/queue-capture/review", "review"],
  ["/queue-capture/held", "held"],
  ["/queue-capture/released", "released"],
  ["/queue-capture/project", "project"],
  ["/queue-capture/attention", "attention"],
]);

async function captureQueue(profile: string, root: string | undefined, scenario: QueueScenario): Promise<void> {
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

  try {
    if (scenario === "attention") {
      for (const [width, height] of [[1440, 900], [1920, 1080]] as const) {
        await cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
        const layout = await cdp("Runtime.evaluate", { awaitPromise: true, returnByValue: true, expression: `
          document.fonts.ready.then(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
            const attention = document.querySelector(".queue-attention");
            const table = document.querySelector(".queue-panel .task-table");
            const links = attention.querySelectorAll("a");
            const bottom = attention.getBoundingClientRect().bottom;
            const fourth = links[3].getBoundingClientRect().bottom;
            const queueTop = table.scrollTop;
            const pageTop = scrollY;
            attention.scrollTop = attention.scrollHeight;
            const reachable = attention.scrollTop > 0 && links[links.length - 1].getBoundingClientRect().bottom <= bottom;
            const independent = queueTop === table.scrollTop && scrollY === pageTop;
            attention.scrollTop = 0;
            resolve({ width: innerWidth, fourth, bottom, reachable, independent, plans: attention.clientHeight,
              panel: attention.parentElement.clientHeight, queue: table.clientHeight, content: table.scrollHeight });
          }))))` });
        const size = (layout.result as { value?: { width: number; fourth: number; bottom: number; reachable: boolean;
          independent: boolean; plans: number; panel: number; queue: number; content: number } }).value;
        if (!size || size.width !== width || size.fourth > size.bottom || !size.reachable || !size.independent ||
            size.plans > Math.ceil(size.panel * 0.4) || size.queue < 100 || size.content <= size.queue) {
          throw new Error(`Pending plans and queue at ${width}×${height}: ${JSON.stringify(size)}`);
        }
        const resumed = await cdp("Runtime.evaluate", { awaitPromise: true,
          expression: "window.checkApprovalResume()" });
        if (resumed.exceptionDetails) throw new Error(JSON.stringify(resumed.exceptionDetails));
      }
      return;
    }
    if (!root) return;
    const directory = path.join(root, "queue");
    await mkdir(directory, { recursive: true });
    if (scenario === "project") {
      await cdp("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
      const action = await cdp("Runtime.evaluate", { awaitPromise: true, expression: `
        new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(
          document.activeElement.matches('.queue-project a') &&
          document.querySelector('.detail-toolbar').getBoundingClientRect().top ===
            document.querySelector('.topbar').getBoundingClientRect().bottom
        ))))` });
      if (!(action.result as { value?: boolean }).value) throw new Error("Missing focused project return link or shifted toolbar");
      const image = await cdp("Page.captureScreenshot", { format: "png", fromSurface: true });
      await writeFile(path.join(directory, "project-desktop.png"), Buffer.from(String(image.data), "base64"));
      for (const type of ["keyDown", "keyUp"]) {
        await cdp("Input.dispatchKeyEvent", { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13,
          ...(type === "keyDown" ? { text: "\r" } : {}) });
      }
      return;
    }
    if (scenario === "review" || scenario === "held" || scenario === "released") {
      await mkdir(path.join(root, "tasks"), { recursive: true });
      for (const [name, width, height] of [["desktop", 1438, 891], ["narrow", 391, 931]] as const) {
        if (name === "narrow" && scenario !== "review") continue;
        await cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
        const layout = await cdp("Runtime.evaluate", { awaitPromise: true, returnByValue: true, expression: `
          document.fonts.ready.then(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
            const panel = document.querySelector(".detail-panel");
            const box = panel.getBoundingClientRect();
            const actions = panel.querySelector(".detail-actions");
            const names = panel.querySelectorAll(".detail-run-facts > div:is(:first-child,.detail-actor) dd");
            if ([...names].some(el => el.scrollWidth > el.clientWidth)) return resolve(null);
            if (actions.scrollWidth > actions.clientWidth || !box.width || !box.height) return resolve(null);
            resolve({ x: Math.round(box.x), y: Math.round(box.y), width: Math.round(box.width),
              height: Math.round(Math.min(box.bottom, innerHeight) - box.y), scale: 1 });
          }))))` });
        const clip = (layout.result as { value?: object }).value;
        if (!clip) throw new Error("Missing task panel or clipped toolbar");
        const capture = await cdp("Page.captureScreenshot", { format: "png", fromSurface: true, ...(scenario === "review" && { clip }) });
        await writeFile(path.join(root, "tasks", `${name}-${scenario}-overview.png`), Buffer.from(String(capture.data), "base64"));
      }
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
          if (run) {
            const icons = panel.querySelectorAll('[data-recording-task="gallery-review"]');
            if (icons.length !== 2 || [...icons].some(icon => {
              const rect = icon.getBoundingClientRect();
              const next = icon.previousElementSibling.querySelector('.child-time, .queue-object-id');
              const text = document.createRange();
              text.selectNodeContents(next);
              return !rect.width || rect.left < bounds.x || rect.right > text.getBoundingClientRect().left ||
                !icon.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
            })) return resolve(null);
          }
          const runs = run?.closest('.group-children');
          const first = runs?.firstElementChild.getBoundingClientRect();
          const last = runs?.lastElementChild.getBoundingClientRect();
          const insets = runs && [first.top - runs.getBoundingClientRect().top, runs.getBoundingClientRect().bottom - last.bottom];
          const flow = ${empty} ? { empty: Boolean(panel.querySelector('.queue-empty')), bottomGap: Math.round(innerHeight - bounds.bottom) }
            : { insets, siblingGap: last.top - first.bottom,
            recent: [...document.querySelectorAll('.recent-projects a')].map(link => link.pathname),
            topbarGap: Math.round(topbar.top - nav.bottom),
            runIconX: Math.round(run.querySelector('.queue-object-status').getBoundingClientRect().x),
            viewIconX: Math.round(view.querySelector('.queue-object-status').getBoundingClientRect().x),
            nestedGap: Math.round(view.nextElementSibling.getBoundingClientRect().top - view.getBoundingClientRect().bottom),
            selectedRun: [Math.round(activeRun.x - bounds.x), Math.round(bounds.right - activeRun.right)],
            selected: run.getAttribute('aria-current') };
          resolve({ viewport: [innerWidth, innerHeight], documentWidth: document.documentElement.scrollWidth,
            queue: [bounds.x, bounds.y, bounds.width, bounds.height], scopes: [...panel.querySelectorAll('[aria-label="任务项目范围"] button')].map(e => [e.textContent, e.getAttribute('aria-pressed')]),
            groups: [...panel.querySelectorAll('.queue-object-grid.group-parent')].map(e => [e.innerText, e.getAttribute('aria-expanded'), e.classList.contains('contains-current')]),
            nested: [...panel.querySelectorAll('.nested-view-row')].map(e => [e.innerText, Math.round(e.getBoundingClientRect().y)]),
            attention: panel.querySelector('.queue-attention-toggle').innerText, flow });
        }))))` });
      const observation = (dom.result as { value?: {
        queue: number[]; documentWidth: number;
        flow: { insets: number[]; siblingGap: number; recent: string[]; topbarGap: number; runIconX: number; viewIconX: number; nestedGap: number; selectedRun: [number, number]; selected: string | null;
          empty?: boolean; bottomGap?: number };
      } }).value;
      if (!observation || observation.documentWidth > width || (name === "desktop" &&
          (observation.queue[0] !== 197 || observation.queue[1] !== 47 || Math.abs(observation.queue[2]! - 522) > 1))) {
        throw new Error(`Unexpected console size: ${JSON.stringify(observation)}`);
      }
      if (empty) {
        const flow = observation.flow;
        if (!flow?.empty || Math.abs(flow.bottomGap ?? Infinity) > 2) {
          throw new Error(`Empty queue did not fill the viewport: ${JSON.stringify(flow)}`);
        }
      } else if (observation.flow.nestedGap !== 5 || observation.flow.siblingGap !== 5 ||
          observation.flow.insets.some((value) => value !== 7)) {
        throw new Error(`Review view rows are missing spacing: ${JSON.stringify(observation?.flow)}`);
      } else if (observation.flow.recent.join() !== "/profile/201,/profile/202,/profile/203") {
        throw new Error(`Expected recent projects in queue order without duplicates: ${JSON.stringify(observation.flow)}`);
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
      if (scenario === "starred") {
        for (const [theme, label] of [["light", "浅色"], ["dark", "深色"]]) {
          const switched = await cdp("Runtime.evaluate", { awaitPromise: true, expression: `
            (async () => {
              document.querySelector('[aria-label="切换到${label}主题"]').click();
              await new Promise(requestAnimationFrame);
              await Promise.allSettled(document.getAnimations().filter(a => a instanceof CSSTransition).map(a => a.finished));
              await new Promise(requestAnimationFrame);
              return document.documentElement.dataset.theme;
            })()` });
          if ((switched.result as { value?: string }).value !== theme) throw new Error(`Failed to switch to ${theme}`);
          if (theme === "light") {
            const light = await cdp("Page.captureScreenshot", { format: "png", fromSurface: true });
            await writeFile(path.join(directory, `${name}-light.png`), Buffer.from(String(light.data), "base64"));
          }
        }
      }
    }
    await writeFile(path.join(directory, `${prefix}observations.json`), JSON.stringify(frames, null, 2));
  } finally {
    await cdp("Emulation.clearDeviceMetricsOverride");
    socket.close();
  }
}

const snapshots = {
  docker: visualReviewSnapshot({ trigger: "ISSUE_PLANNED_IMPLEMENTATION", payload: {
    dockerVisualReview: { status: "enabled", trigger: "issueLabels" },
  } }, false),
  substrate: visualReviewSnapshot({ trigger: "ISSUE_PLANNED_IMPLEMENTATION", payload: {
    substrateVisualVerification: "enabled", substrateVisualVerificationTrigger: "issueLabels",
  } }, true),
};

const fixture = String.raw`
import { createRoot } from "react-dom/client";
import { BrowserRouter, Link, Route, Routes, useLocation, useParams } from "react-router-dom";
import { App } from "./src/App.tsx";
import { ProjectRelatedTasks } from "./src/views/profile/ProjectRelatedTasks.tsx";

const snapshots = ${JSON.stringify(snapshots)};
function setLanguage(language) {
  Object.defineProperty(navigator, "language", { configurable: true, value: language });
  window.dispatchEvent(new Event("languagechange"));
}
setLanguage("zh-CN");
const requests = [];
let visualScenario = false;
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
older.hasPlayableRecording = true;
const issueRun = run("issue-latest", "03", "FAILED", { issue });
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
galleryReview.hasPlayableRecording = true;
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
  planHash: "own-plan-hash", createdAt: issueRun.createdAt, updatedAt: issueRun.updatedAt,
  target: { kind: "issue", iid: 11, title: "Own plan" }, links: { planArchiveUrl: "/web/plans/own-plan", plannotatorPending: false },
  needsYourReview: true,
};
let myPlans = [plan];
let approvalReads = 0;
let holdApproval = false, releaseApproval, approvalUnavailable = false;
const approvalRefresh = { afterDiff: {} };
const archiveWrites = [];
const realInterval = window.setInterval.bind(window);
window.setInterval = (callback, delay, ...args) => realInterval(callback, delay === 10_000 ? 200 : delay, ...args);
let detailUnavailable = false;
let sessionReadback, holdSessionRead, releaseSessionRead;
let holdRunningRead = false, releaseRunningRead, releaseCancel;
let waitStatus, cancelFailure;
let cancelWrites = 0;
let queueUnavailable = false;
let runningDetailReads = 0;
let recordingState;
let projectSlot, cancellationRecordedAt;
let scopeScenario;
const headReads = [];
window.fetch = (input, options) => {
  const url = new URL(input, location.origin);
  if (url.pathname === "/api/auth/gitlab/me") return Promise.resolve(Response.json({
    user: { id: 42, username: "alice" }, canWrite: true, skillRegistryEnabled: true, docsUrl: "https://example.com/docs",
  }));
  if (url.pathname === "/api/project-stars") return Promise.resolve(Response.json({
    projectIds: scopeScenario?.stars ?? (visualScenario ? [201, 202, 203] : [123]),
  }));
  if (url.pathname === "/api/approvals") {
    approvalReads++;
    if (approvalUnavailable) return Promise.resolve(Response.json({ error: "fixture-offline" }, { status: 503 }));
    const snapshot = Response.json({
      approvals: [...myPlans, { ...plan, id: "other-plan", needsYourReview: false, target: { ...plan.target, title: "Other plan" } }],
    });
    if (holdApproval) {
      holdApproval = false;
      return new Promise(resolve => { releaseApproval = () => resolve(snapshot); });
    }
    return Promise.resolve(snapshot);
  }
  if (url.pathname.startsWith("/api/approvals/") && options?.method === "POST") {
    archiveWrites.push(url.pathname);
    // Another reviewer already handled the first version.
    if (url.pathname === "/api/approvals/own-plan/archive") {
      return Promise.resolve(Response.json({ error: "Selected plan artifact is no longer pending review" }, { status: 409 }));
    }
    myPlans = [];
    return Promise.resolve(new Response(null, { status: 204 }));
  }
  if (url.pathname === "/api/task-groups/locate") {
    const groupKey = visualScenario ? "mr:203:205" : "mr:123:10";
    if (scopeScenario) {
      const id = url.searchParams.get("task");
      const group = galleryGroups.find((g, i) => gallery[i].some(task => task.id === id));
      const hidden = url.searchParams.get("scope") === "starred" && !scopeScenario.stars.includes(group?.project.id);
      return Promise.resolve(Response.json({ groupKey: group?.key, rowTaskId: id,
        group: hidden || url.searchParams.has("filter") ? null : group ?? null }));
    }
    return Promise.resolve(Response.json({ groupKey, rowTaskId: visualScenario ? galleryReview.id : recent.id,
      group: summaries(null).find((group) => group.key === groupKey) }));
  }
  if (url.pathname.startsWith("/api/task-groups/")) {
    const key = decodeURIComponent(url.pathname).split("/")[3];
    if (visualScenario) {
      const runs = gallery[galleryGroups.findIndex((group) => group.key === key)] ?? [];
      return Promise.resolve(Response.json({ tasks: runs.map((task) => ({
        task: task === galleryReviewOld && recordingState
          ? { ...task, status: "CANCELLED", projectSlotHeld: projectSlot.state === "held" } : task,
        ...(task === galleryReview ? {
          reviewView: { viewId: "fixture-view", viewTaskId: galleryView.id, status: "READY", viewTaskStatus: "COMPLETED" },
          viewTasks: [
            { task: galleryView, kind: "view", status: "READY", viewId: "fixture-view" },
            { task: galleryCompare, kind: "compare", status: "READY" },
          ],
        } : {}),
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
  if (url.pathname === "/api/tasks/gallery-running/cancel" && options?.method === "POST") {
    cancelWrites++;
    if (cancelFailure === "denied") {
      waitStatus.advice = { canCancel: false };
      return Promise.resolve(new Response(null, { status: 403 }));
    }
    if (cancelFailure === "lost") {
      detailUnavailable = true;
      return Promise.reject(new Error("Lost cancellation response"));
    }
    return new Promise(resolve => {
      releaseCancel = () => resolve(Response.json({ ok: true, cancelled: true, lifecycleClosed: false }));
    });
  }
  if (url.pathname.startsWith("/api/tasks/")) {
    const task = [recent, older, issueRun, nested, comparison, ...gallery.flat(), galleryView, galleryCompare].find((item) => url.pathname.endsWith("/" + item.id));
    if (task === galleryRunning) {
      runningDetailReads += 1;
      if (detailUnavailable) return Promise.resolve(new Response(null, { status: 503 }));
      if (waitStatus) return Promise.resolve(Response.json({
        task: { ...task, status: "PENDING", waitingReason: "project_capacity", processAfter: waitStatus.next },
        queueWait: waitStatus.advice, logs: [],
      }));
      if (holdRunningRead) {
        holdRunningRead = false;
        return new Promise(resolve => { releaseRunningRead = () => resolve(Response.json({ task, logs: [] })); });
      }
      if (recordingState) {
        const cancelled = { ...task, status: "CANCELLED", startedAt: task.createdAt, completedAt: cancellationRecordedAt,
          trigger: "ISSUE_PLAN_APPROVED_IMPLEMENTATION", agent: "codex" };
        return Promise.resolve(Response.json({ task: cancelled, projectSlot, logs: [], ...(recordingState === "pending"
          ? { browserRecordingPending: true }
          : { browserArtifacts: { available: true, operations: [{ action: "open", status: "ok" }] } }) }));
      }
    }
    if (task === galleryReview && sessionReadback) {
      // A completed review can still be polling while its report is sent.
      // The expired session never connects to a terminal in this fixture.
      const { polling, status } = sessionReadback;
      const response = Response.json({
        task: { ...task, reportStatus: polling ? "SENDING" : "REPORTED", reportAttempts: holdSessionRead ? 1 : 2 },
        sessionTerminalOpen: true, session: { id: "fixture-session", status,
          expiresAt: "2000-01-01T00:00:00Z", gitlabUsername: "alice" },
        logs: [], auditEvents: [],
      });
      if (holdSessionRead) {
        holdSessionRead = false;
        return new Promise(resolve => {
          releaseSessionRead = () => resolve(polling ? response : new Response(null, { status: 404 }));
        });
      }
      return Promise.resolve(response);
    }
    if (task === galleryReview) {
      const findings = [
        { title: "空数组会让列首帧宽度变成 0", category: "功能", path: "src/table/useColumnWidth.ts", line: 42, body: "保留最小列宽，避免首帧抖动。" },
        { title: "卸载时移除 resize 监听", category: "清理", path: "src/table/Table.vue", line: 118, body: "组件卸载时移除监听。" },
        { title: "补充从空数据切换到有数据的用例", category: "测试", path: "src/table/__tests__/width.spec.ts", line: 8, body: "断言空数据更新后的列宽。" },
      ];
      const auditEvents = [
        { id: "first", action: "assign_review", result: "reserved", detail: "收到合并请求", source: "gitlab", createdAt: "2026-12-03T06:02:00Z" },
        { id: "second", action: "container_started", result: "ok", detail: "取得执行工作区", source: "system", createdAt: "2026-12-03T06:03:00Z" },
        { id: "third", action: "phase_entered", result: "REPORTING", detail: "生成评审结果", source: "system", createdAt: "2026-12-03T06:05:00Z" },
      ];
      const logs = [{ id: "review-output", taskId: task.id, stream: "stdout", timestamp: task.createdAt,
        message: JSON.stringify({ type: "item.completed", model: "gpt-5.3-codex", item: { type: "agent_message",
          text: JSON.stringify({ changeSummary: "评审发现 1 处功能问题、1 处清理建议和 1 处测试缺口。", comments: findings }) } }) }];
      return Promise.resolve(Response.json({ task: { ...task, reportStatus: "REPORTED", triggerActor: { username: "bob" },
        authSource: { actual: "default", model: "gpt-5.3-codex", label: "slh-codex", source: "group" } }, logs, auditEvents }));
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
    const groups = selectedFilter ? [] : project ? galleryGroups.filter((group) => String(group.project.id) === project)
      : starred ? galleryGroups.filter((group) => scopeScenario.stars.includes(group.project.id)) : galleryGroups;
    const response = Response.json({
      groups,
      statusCounts: project === "201" ? { all: 1, failed: 0, running: 1, blocked: 0, completed: 0 }
        : project ? { all: 4, failed: 1, running: 0, blocked: 0, completed: 2 }
        : starred ? { all: 0, failed: 0, running: 0, blocked: 0, completed: 0 }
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
  return ["/tasks", "/", "/approvals"].includes(location.pathname) ? <>
    <Link data-back-to-project style={{ position: "absolute", clipPath: "inset(50%)" }} to="/projects/123">Project fixture</Link>
    <Link data-open-starred hidden to="/tasks?task=issue-starred">Task link</Link>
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
async function holdApprovalPoll() {
  releaseApproval = undefined;
  holdApproval = true;
  await waitFor(() => releaseApproval, "No pending approval poll");
  return releaseApproval;
}
async function checkLateApproval(release, check) {
  const paint = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  await paint();
  const fresh = check();
  release();
  await paint();
  return fresh && check();
}
const revisedPlan = id => ({ ...plan, id, links: { planArchiveUrl: "/web/plans/" + id, plannotatorUrl: "/web/plannotator/" + id } });

// Exercise the real router with a non-starred MR beyond the queue's first
// page. The starred head has plenty of other work, so an empty-page fallback
// alone cannot place this task.
async function checkTaskLinks({ waitFor, go, scope, scopeButton, parents }) {
  if (innerWidth < 1200) throw new Error("Task links require the desktop viewport");
  const browse = path => {
    history.pushState(null, "", path);
    window.dispatchEvent(new PopStateEvent("popstate"));
  };
  browse("/projects/456");
  await waitFor(() => !document.querySelector(".task-table"), "Previous queue still mounted");
  const review = referenceTask("review-47", 300, "COMPLETED", "SLASH_REVIEW", "codex", frontend, "mr", 47, "Review 47");
  const view = { ...review, id: "view-47", trigger: "MR_REVIEW_VIEW" };
  const patch = ["~~~diff", "@@ -0,0 +1,512 @@", ...Array.from({ length: 512 }, (_, i) => "+const value" + i + " = " + i + ";"), "~~~"].join("\n");
  const viewLogs = [{ id: "view-diff", taskId: view.id, stream: "stdout", timestamp: view.createdAt,
    message: JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: patch } }) }];
  const group = { ...galleryGroups[2], key: "mr:203:47", iid: 47, title: review.mergeRequest.title,
    latestTask: review, lastActivityAt: review.createdAt };
  const head = Array.from({ length: 50 }, (_, i) => {
    const project = i ? admin : gateway;
    const task = referenceTask(i === 1 ? "issue-starred" : "head-" + i, i, "COMPLETED", "ISSUE_PLAN",
      "codex", project, "issue", i + 100, "Issue " + i);
    return { ...galleryGroups[0], project, key: "issue:" + project.id + ":" + task.issue.iid,
      iid: task.issue.iid, latestTask: task, title: task.issue.title, lastActivityAt: task.createdAt };
  });
  const verification = new Map([["head-2", snapshots.docker], ["head-3", snapshots.substrate]]);
  for (const group of head) {
    if (verification.has(group.latestTask.id)) group.latestTask.trigger = "ISSUE_PLANNED_IMPLEMENTATION";
  }
  const original = window.fetch;
  let releaseMembership, releaseReview, releaseHead;
  const membership = new Promise(resolve => { releaseMembership = resolve; });
  const detail = new Promise(resolve => { releaseReview = resolve; });
  let holdHead = false, readingReview = false;
  const lookups = [];
  window.fetch = async (input, options) => {
    const url = new URL(input, location.origin);
    const starred = url.searchParams.get("scope") === "starred";
    if (url.pathname === "/api/project-stars") {
      await membership;
      return Response.json({ projectIds: [admin.id] });
    }
    if (url.pathname === "/api/task-groups") {
      if (starred && holdHead) await new Promise(resolve => { releaseHead = resolve; });
      const groups = starred ? head.slice(1) : head;
      return Response.json({ groups, nextCursor: starred ? null : "next",
        statusCounts: { all: groups.length, completed: groups.length, failed: 0, running: 0, blocked: 0 } });
    }
    if (url.pathname === "/api/task-groups/locate") {
      const id = url.searchParams.get("task");
      lookups.push([id, starred]);
      if (id === "review-47") return new Response(null, { status: 404 });
      return Response.json({ groupKey: group.key, rowTaskId: starred ? id : review.id, group: starred ? null : group });
    }
    if (decodeURIComponent(url.pathname) === "/api/task-groups/" + group.key + "/tasks") {
      return Response.json({ tasks: [{ task: review, viewTasks: [{ task: view, kind: "view", status: "READY" }] }] });
    }
    if (url.pathname.startsWith("/api/tasks/")) {
      const task = [view, review, ...head.map(g => g.latestTask)].find(task => url.pathname.endsWith("/" + task.id));
      if (task === review) {
        readingReview = true;
        await detail;
      }
      if (task) return Response.json({ task, logs: task === view ? viewLogs : [], ...verification.get(task.id) });
    }
    return original(input, options);
  };

  const selected = () => new URL(location.href).searchParams.get("task");
  const active = id => document.querySelector('[data-task-id="' + id + '"][aria-current="true"]');
  const pressed = label => scopeButton(label)?.getAttribute("aria-pressed") === "true";
  const onScreen = id => {
    const box = active(id)?.getBoundingClientRect();
    const table = document.querySelector(".task-table")?.getBoundingClientRect();
    return box && box.top >= table.top && box.bottom <= table.bottom + 1;
  };
  const atView = () => selected() === view.id && scope() === "all" && pressed("全部项目") && onScreen(view.id);
  const outsideStars = () => selected() === view.id && scope() === "starred" && pressed("星标项目") &&
    parents().length === 49 && !document.querySelector(".task-table [aria-current=true]");
  const toggle = label => {
    const button = scopeButton(label);
    button.focus();
    button.click();
    return button;
  };
  browse("/?task=view-47");
  await waitFor(() => location.pathname === "/tasks" && document.querySelector(".detail-toolbar .task-target")?.textContent.includes("!47"),
    "The legacy link did not open the MR while membership was pending");
  releaseMembership();
  await waitFor(atView, "The non-starred nested task was not located and scrolled into view");
  if (lookups.length !== 1 || lookups[0][1] || parents().length !== 51) throw new Error("Wrong scope or repeated page lookup");
  const toggleAttention = () => document.querySelector(".queue-attention-toggle").click();
  const attention = document.querySelector(".queue-attention");
  myPlans = Array.from({ length: 100 }, (_, index) => revisedPlan("approval-" + index));
  toggleAttention();
  await waitFor(() => !attention.hidden && attention.querySelectorAll("li").length === 100, "Pending plans did not refresh");
  // Approve elsewhere with an old poll in flight, then resume twice before that poll returns.
  let resumeResults = approvalRefresh;
  window.checkApprovalResume = async () => {
    const release = await holdApprovalPoll();
    Object.defineProperty(document, "hidden", { configurable: true, value: true });
    document.dispatchEvent(new Event("visibilitychange"));
    const next = revisedPlan("revision-" + innerWidth);
    myPlans[99] = next;
    delete document.hidden;
    document.dispatchEvent(new Event("visibilitychange"));
    document.dispatchEvent(new Event("visibilitychange"));
    resumeResults[innerWidth] = await checkLateApproval(release, () =>
      attention.querySelectorAll("li").length === 100 &&
      attention.querySelector("li:last-child a")?.getAttribute("href") === next.links.plannotatorUrl);
  };
  const sizes = await networkFetch("/queue-capture/attention");
  if (!sizes.ok) throw new Error(await sizes.text());
  document.getElementById("task-detail-tab-transcript").click();
  await waitFor(() => document.querySelector('.detail-body [data-language="diff"] pre')?.textContent.includes("value511"),
    "Long diff did not render next to pending plans");
  resumeResults = approvalRefresh.afterDiff;
  const afterDiff = await networkFetch("/queue-capture/attention");
  if (!afterDiff.ok) throw new Error(await afterDiff.text());
  myPlans = [plan];
  await waitFor(() => attention.querySelectorAll("li").length === 1,
    "Approved plans remained in the open task queue until the next background refresh");
  const approvalFailure = () => attention.querySelector('[role="alert"]');
  approvalUnavailable = true;
  await waitFor(approvalFailure, "A failed check left the old plan available");
  if (attention.querySelector("a") || attention.textContent.includes("没有需要你处理") ||
      document.querySelector(".queue-attention-toggle strong").textContent !== "—") throw new Error("Unconfirmed approval state shown as current");
  setLanguage("en");
  await waitFor(() => approvalFailure()?.textContent.includes("Check again"), "Missing approval retry in English");
  setLanguage("zh-CN");
  approvalUnavailable = false;
  await waitFor(() => !approvalFailure() && link("Own plan"), "An identical successful poll did not restore the plan");
  // Let an earlier poll finish after opening the list has read the approval result.
  const release = await holdApprovalPoll();
  toggleAttention();
  await waitFor(() => attention.hidden, "Pending plans did not close");
  myPlans = [];
  toggleAttention();
  await waitFor(() => !attention.hidden && attention.textContent.includes("没有需要你处理") && !link("Own plan"),
    "Finished plan remained after reopening the queue");
  release();
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  if (link("Own plan") || attention.querySelector("li")) throw new Error("Slow poll restored a finished plan");
  toggleAttention();
  await waitFor(() => attention.hidden, "Empty pending plans did not close");
  approvalUnavailable = true;
  toggleAttention();
  await waitFor(approvalFailure, "An unavailable list was shown as empty");
  if (attention.textContent.includes("没有需要你处理") || !approvalFailure().textContent.includes("重新检查")) {
    throw new Error("Failed approval read has no retry");
  }
  approvalUnavailable = false;
  approvalFailure().querySelector("button").click();
  await waitFor(() => attention.textContent.includes("没有需要你处理"), "Manual approval check did not recover");
  toggleAttention();
  const tab = [...document.querySelectorAll(".detail-tabs button")].find(button => button.textContent === "技能");
  tab.click();
  const retained = () => tab.isConnected && tab.getAttribute("aria-selected") === "true" &&
    document.querySelector(".detail-toolbar .task-target")?.textContent.includes("!47");
  await waitFor(retained, "Skills tab did not open");
  const starButton = toggle("星标项目");
  await waitFor(() => outsideStars() && lookups.some(([id, starred]) => id === view.id && starred),
    "A manual switch reselected another task or brought the non-starred row into the queue");
  if (!retained() || document.activeElement !== starButton) throw new Error("Starred scope lost tab or focus");
  const allButton = toggle("全部项目");
  await waitFor(atView, "Returning to all projects did not relocate the same nested task");
  if (!retained() || document.activeElement !== allButton) throw new Error("All scope lost tab or focus");
  history.back();
  await waitFor(() => outsideStars() && retained(), "Back lost the user's explicit scope");
  history.forward();
  await waitFor(() => atView() && retained(), "Forward lost the selected view task");

  holdHead = true;
  toggle("星标项目");
  await waitFor(() => releaseHead && pressed("星标项目"), "Slow starred head not requested");
  toggle("全部项目");
  await waitFor(atView, "Quick A-B-A switch skipped re-locating the group");
  holdHead = false;
  releaseHead();
  document.querySelector("[data-open-starred]").click();
  await waitFor(() => pressed("星标项目") && active("issue-starred") && parents().length === 49,
    "An in-app task link did not use the user's stars");
  go("?scope=all&task=issue-starred");
  await waitFor(() => pressed("全部项目") && active("issue-starred") && parents().length === 50,
    "Explicit all-project link to a starred task was overridden");
  go("?scope=starred&task=view-47");
  await waitFor(atView, "A fresh link inherited a different history entry's manual scope");
  go("?task=review-47");
  await waitFor(() => readingReview, "Slow task detail not requested");
  toggle("星标项目");
  releaseReview();
  await waitFor(() => lookups.some(([id, starred]) => id === review.id && starred) &&
    document.querySelector(".detail-toolbar .task-target")?.textContent.includes("!47"), "Manual scope lost to late detail");
  await new Promise(resolve => requestAnimationFrame(resolve));
  if (selected() !== review.id || !pressed("星标项目")) throw new Error("Locate failure displaced the selected review");
  go("?scope=all");
  await waitFor(() => selected() === "head-0" && active("head-0"), "Default selection did not resolve");
  toggle("星标项目");
  await waitFor(() => pressed("星标项目") && parents().length === 49 && selected() === "head-0",
    "Switching scopes replaced the automatically selected first task");

  myPlans = [{ ...plan, links: { ...plan.links, plannotatorUrl: "/web/review/own-plan" } }];
  // The preceding navigation checks deliberately leave Skills selected.
  document.querySelector("#task-detail-tab-overview").click();
  for (const id of verification.keys()) {
    go("?scope=all&task=" + id);
    const status = () => document.querySelector('[data-testid="visual-result"]')?.textContent;
    const title = head.find(group => group.latestTask.id === id).title;
    await waitFor(() => selected() === id && document.querySelector(".detail-title h2")?.textContent === title &&
      status()?.includes("命中Issue 标签"), "Missing visual check for " + id);
    toggleAttention();
    await waitFor(() => !attention.hidden && attention.querySelector("a")?.textContent.includes("Issue 计划"), "Missing plan");
    const planLink = attention.querySelector("a");
    const detailTab = document.querySelector("#task-detail-tab-recording");
    setLanguage("en-GB");
    await waitFor(() => status()?.includes("Matched Issue labels") && status().includes("No browser actions recorded") &&
      detailTab.getAttribute("aria-label") === "Recordings" && planLink.textContent.includes("Issue plan #11 · Own plan"),
      "Language change lost task or approval details for " + id);
    if (planLink.getAttribute("href") !== "/web/review/own-plan" || attention.hidden || !planLink.isConnected) {
      throw new Error("Language change replaced the selected approval or its target");
    }
    detailTab.click();
    await waitFor(() => document.body.textContent.includes("No browser recording."), "Missing English recording state");
    setLanguage("fr-FR");
    await waitFor(() => detailTab.getAttribute("aria-selected") === "true" && detailTab.textContent === "录制" &&
      selected() === id && document.body.textContent.includes("暂无浏览器录制。") &&
      attention.getAttribute("aria-label") === "待我处理", "Fallback changed task, tab or pending plans");
    document.querySelector("#task-detail-tab-overview").click();
    toggleAttention();
    await waitFor(() => attention.hidden && status()?.includes("命中Issue 标签"), "Could not return to overview");
  }
  setLanguage("en-US");
  browse("/approvals?aactor=all");
  const card = () => [...document.querySelectorAll(".approval-card")].find(node => node.textContent.includes("Own plan"));
  await waitFor(() => document.querySelector('.approvals-view [aria-label="Group by"]') &&
    document.querySelector('[aria-label="Filter by initiator"] [aria-pressed="true"]')?.textContent.includes("Everyone") &&
    card()?.textContent.includes("Pending approval") && card().textContent.includes("Submitted") &&
    card().textContent.includes("Review in Plannotator"), "Missing English approval filters or card");
  let confirmation;
  window.confirm = message => { confirmation = message; return false; };
  const archive = card().querySelector(".danger-button");
  archive.click();
  if (!confirmation?.includes("without approving") || archive.disabled) throw new Error("Unsafe approval prompt");
  setLanguage("zh-CN");
  await waitFor(() => archive.isConnected && archive.textContent === "归档并关闭" &&
    card().textContent.includes("Plannotator 审阅") && location.search.includes("aactor=all"), "Approval filter or selection changed");
  approvalUnavailable = true;
  await waitFor(() => !card() && document.querySelector('.view-scroll [role="alert"] button'), "Stale approval page link after read failure");
  approvalUnavailable = false;
  document.querySelector('.view-scroll [role="alert"] button').click();
  await waitFor(() => card() && location.search.includes("aactor=all"), "Retry lost the approval page filter");
  window.confirm = () => true;
  const conflict = await holdApprovalPoll();
  myPlans = [revisedPlan("next-plan")];
  card().querySelector(".danger-button").click();
  const revised = () => Boolean(card()?.querySelector('a[href="/web/plannotator/next-plan"]'));
  approvalRefresh.conflict = await checkLateApproval(conflict, revised);
  await waitFor(revised, "New plan did not replace the approved version");
  const pending = await holdApprovalPoll();
  card().querySelector(".danger-button").click();
  approvalRefresh.archived = await checkLateApproval(pending, () => !card() && location.search.includes("aactor=all"));
  approvalRefresh.archiveWrites = archiveWrites;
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
  const marker = () => document.querySelector('.child-row + [data-recording-task="mr-older"]');
  if (!marker() || marker().closest("button.task-row") || parents()[0].parentElement.querySelector(".queue-recording")) {
    throw new Error("A previous run must have its own control without marking the latest run");
  }
  marker().focus();
  if (document.activeElement !== marker()) throw new Error("Recording control is unreachable by keyboard");
  marker().click();
  await waitFor(() => location.search.includes("task=mr-older") &&
    document.querySelector('#task-detail-tab-recording[aria-selected="true"]') &&
    parents()[0].parentElement.querySelector(".older")?.textContent === "所选轮录制", "Wrong run or recording tab");
  document.querySelector("#task-detail-tab-overview").click();
  document.querySelector('[data-task-id="mr-latest"]').click();
  await waitFor(() => !parents()[0].parentElement.querySelector(".queue-recording"), "Old marker remained");
  document.querySelector(".queue-attention-toggle").click();
  await waitFor(() => document.querySelector(".queue-attention:not([hidden]) a") && link("Own plan"), "Personal pending plan did not appear");
  const ownAttention = link("Own plan").getAttribute("href") === "/web/plans/own-plan" && !link("Other plan");
  filter("失败").click();
  await waitFor(() => location.search.includes("task=mr-older") && document.querySelector('[data-task-id="mr-older"]')?.getAttribute("aria-current") === "true", "Filter did not choose an older matching run of the same MR");
  const failed = parents().map((row) => [row.querySelector(".queue-object-id").textContent, row.querySelector(".queue-object-count").textContent]);
  filter("运行中").click();
  await waitFor(() => document.body.textContent.includes("当前筛选无匹配任务"), "Empty filter did not render");
  const emptyStatus = !new URL(location.href).searchParams.has("task");
  if (document.querySelector(".queue-project span")?.textContent !== "项目 #123" || !link("查看全部项目")) {
    throw new Error("Empty project filter lost its project number or return link");
  }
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
  if (document.querySelector('[data-task-id="gallery-review"] .child-main small') ||
      !document.querySelector('[data-task-id="gallery-view"]').textContent.includes("就绪")) {
    throw new Error("Ready view status must be on the matching nested row without repeating it on the review");
  }
  const arrow = reviewObject.querySelector(".group-chevron");
  if (getComputedStyle(arrow).pointerEvents !== "none" || arrow.parentElement.hasAttribute("title")) {
    throw new Error("The disclosure arrow intercepted the row or inherited the timestamp tooltip");
  }
  const report = () => document.querySelector('[data-testid="review-report-status"]');
  await waitFor(() => report()?.textContent.includes("评审结果已写回 GitLab") &&
    document.querySelector('.detail-review-action[href="/reviews/fixture-view"]'), "Automatic review outcome and exact toolbar link missing");
  const visual = await fetch("/queue-capture");
  if (!visual.ok) throw new Error(await visual.text());
  document.querySelector('[data-task-id="gallery-review"]').click();
  await waitFor(() => document.querySelector(".tasks-body.mobile-detail-open") && report(), "Review did not open");
  const captureDetail = async scenario => {
    const shot = await fetch("/queue-capture/" + scenario);
    if (!shot.ok) throw new Error(await shot.text());
  };
  await captureDetail("review");
  const findings = document.querySelectorAll(".review-overview-findings details");
  const runtime = document.querySelector(".review-overview-runtime");
  const activity = document.querySelector(".review-overview-activity .audit-timeline");
  if (findings.length !== 3 || runtime.open || !activity.firstElementChild.textContent.includes("生成评审结果") ||
      !document.querySelector('.review-overview-resources a[href="/profile/203/settings"]')) {
    throw new Error("Review results, descending recent activity or project link missing");
  }
  findings[0].querySelector("summary").click();
  runtime.querySelector("summary").click();
  if (!runtime.open || !runtime.textContent.includes("gpt-5.3-codex") ||
      !findings[0].open || !findings[0].textContent.includes("避免首帧抖动")) throw new Error("Review details did not open");
  document.querySelector(".review-overview-activity button").click();
  await waitFor(() => document.querySelector("#task-detail-panel-transcript"), "Trace link did not open run history");
  document.querySelector("#task-detail-tab-overview").click();
  await waitFor(report, "Could not return to review overview");
  // Both an older direct refresh (stable task) and a poll can finish
  // after the terminal's own status read. Neither can replace the new state.
  document.querySelector("#task-detail-tab-terminal").click();
  const refreshSessionTask = () => document.querySelector('button[aria-label="刷新"]').click();
  const sessionClosed = () => document.querySelector(".terminal-session-bar")?.textContent.includes("会话已关闭");
  for (const polling of [false, true]) {
    sessionReadback = { polling, status: "OPEN" };
    refreshSessionTask();
    const observeSession = () => [...document.querySelectorAll(".terminal-session-actions button")]
      .find(button => button.textContent === "继续观察");
    await waitFor(observeSession, "Expired session did not offer observation");
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    releaseSessionRead = undefined;
    holdSessionRead = true;
    if (polling) document.dispatchEvent(new Event("visibilitychange"));
    else refreshSessionTask();
    await waitFor(() => releaseSessionRead, "Missing delayed task read");
    sessionReadback.status = "CLOSED";
    observeSession().click();
    await waitFor(sessionClosed, "Terminal refresh did not see the closed session");
    releaseSessionRead();
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    if (!sessionClosed() || !location.search.includes("task=gallery-review") || document.querySelector(".terminal-body"))
      throw new Error("A stale task read replaced the confirmed session or selected another task");
  }
  sessionReadback = undefined;
  document.querySelector("#task-detail-tab-overview").click();
  parents()[0].click();
  await waitFor(() => location.search.includes("task=gallery-running") && runningDetailReads > 0 &&
    document.querySelector(".detail-title h2")?.textContent === runningTitle, "Running task detail did not render");
  if (!document.querySelector(".tasks-body.mobile-detail-open")) throw new Error("A single-run target did not open its detail");
  const toolbar = document.querySelector(".detail-toolbar");
  if (!toolbar.querySelector('[aria-label="取消"]') || toolbar.querySelector(".rerun-agent-select") ||
      !toolbar.querySelector(".task-mobile-return")) throw new Error("Running task lost cancel or showed rerun controls");
  const notice = () => document.querySelector(".topbar-notice")?.textContent;
  const refreshDetailPoll = () => document.dispatchEvent(new Event("visibilitychange"));
  const waiting = () => document.querySelector('[data-testid="task-wait"]')?.textContent;
  const cancellation = () => document.querySelector('[data-testid="task-cancellation"]')?.textContent;
  const range = () => document.querySelector('[data-testid="queue-wait-estimate"]')?.textContent;
  waitStatus = { next: new Date(Date.now() + 45_000).toISOString(), advice: { canCancel: true,
    estimate: { lowMinutes: 2, highMinutes: 6, samples: 40, validation: { earlier: 1, within: 8, later: 1 } } } };
  refreshDetailPoll();
  await waitFor(() => range()?.includes("2–6 分钟") && waiting()?.includes("8 例在区间内") &&
    waiting()?.includes("重新排队") && toolbar.querySelector('[aria-label="取消"]'), "Missing validated wait or cancellation guidance");
  setLanguage("en");
  await waitFor(() => range()?.includes("2–6 min") && waiting()?.includes("will not rejoin the queue"),
    "Queue guidance lost the selected language");
  setLanguage("zh-CN");
  await waitFor(() => toolbar.querySelector('[aria-label="取消"]'), "Missing Chinese cancellation control");
  cancelFailure = "denied";
  toolbar.querySelector('[aria-label="取消"]').click();
  await waitFor(() => cancellation()?.includes("当前账号无法取消") && !toolbar.querySelector(".danger-button"),
    "A denial left cancellation available");
  waitStatus.advice = { canCancel: true };
  document.querySelector('[data-testid="task-cancellation"] button').click();
  await waitFor(() => waiting() && toolbar.querySelector('[aria-label="取消"]'), "Fresh permission did not lift a stale denial");
  cancelFailure = "lost";
  toolbar.querySelector('[aria-label="取消"]').click();
  await waitFor(() => cancellation()?.includes("取消结果待核对") && notice() === "Failed to load task detail",
    "A lost reply and failed readback hid the uncertain cancellation");
  detailUnavailable = false;
  cancelFailure = undefined;
  document.querySelector('[data-testid="task-cancellation"] button').click();
  await waitFor(() => !notice() && !cancellation() && waiting() && toolbar.querySelector('[aria-label="取消"]'),
    "A successful readback did not restore queue guidance");
  waitStatus.advice = { canCancel: false };
  refreshDetailPoll();
  await waitFor(() => !range() && waiting()?.includes("联系有权限的成员") && !toolbar.querySelector(".danger-button"),
    "Sparse history or a read-only task retained a forecast or cancellation");
  waitStatus = undefined;
  document.querySelector('[data-testid="task-wait"] button').click();
  await waitFor(() => !waiting() && toolbar.querySelector('[aria-label="取消"]'), "Running detail kept a stale wait");
  if (cancelWrites !== 2) throw new Error("Observing the queue submitted a cancellation");
  detailUnavailable = true;
  refreshDetailPoll();
  await waitFor(() => notice() === "Failed to load task detail", "Temporary task detail failure did not surface");
  const observe = document.querySelector('[data-testid="task-recovery"] button');
  if (!observe || toolbar.querySelector('[aria-label="取消"]')) throw new Error("A stale run allowed a write or lost observation");
  detailUnavailable = false;
  observe.click();
  await waitFor(() => !notice() && toolbar.querySelector('[aria-label="取消"]'), "Identical successful task detail left the failure banner visible");
  const recoveredDetail = location.search.includes("task=gallery-running");
  queueUnavailable = true;
  document.querySelector('button[aria-label="刷新"]').click();
  await waitFor(() => notice() === "Fixture queue temporarily unavailable", "Unrelated queue failure was cleared by detail success");
  const beforeSuccess = runningDetailReads;
  refreshDetailPoll();
  await waitFor(() => runningDetailReads > beforeSuccess, "Recovered task detail stopped refreshing");
  const queueErrorPreserved = notice() === "Fixture queue temporarily unavailable";
  // A pre-cancel read must not reinstall running controls after the terminal reply.
  document.querySelector(".queue-attention-toggle").click();
  await waitFor(() => document.querySelector(".queue-attention:not([hidden]) a"), "Missing plans before cancellation");
  holdRunningRead = true;
  refreshDetailPoll();
  await waitFor(() => releaseRunningRead, "Could not hold the old running snapshot");
  const cancel = toolbar.querySelector('[aria-label="取消"]');
  cancel.click();
  await waitFor(() => releaseCancel && cancel.disabled && cancellation()?.includes("正在申请取消"), "No cancellation progress");
  cancel.click();
  recordingState = "pending";
  cancellationRecordedAt = new Date().toISOString();
  projectSlot = { state: "held", at: new Date(Date.now() + 120_000).toISOString() };
  queueUnavailable = false;
  galleryGroups[0].latestTask = { ...galleryRunning, status: "CANCELLED", projectSlotHeld: true };
  // Another detail read can see the cancellation before the stop request returns.
  document.querySelector('button[aria-label="刷新"]').click();
  await waitFor(() => !document.querySelector('.detail-toolbar [aria-label="取消"]') &&
    cancellation()?.includes("仍占用项目运行名额") && document.querySelector("#task-detail-tab-recording"),
    "Cancelled Issue detail was not applied");
  const detailStatus = () => document.querySelector(".detail-title .status-chip")?.textContent;
  if (detailStatus() !== "正在取消") throw new Error("Project slot still held but detail says " + detailStatus());
  const rowStatus = () => document.querySelector('[data-task-id="gallery-running"] .queue-object-meta')?.textContent;
  await waitFor(() => !notice(), "Queue did not recover after cancellation");
  if (!rowStatus()?.includes(detailStatus())) throw new Error("While held, list says " + rowStatus() + " but detail says " + detailStatus());
  const olderRow = () => document.querySelector('[data-task-id="gallery-review-old"]');
  refreshDetailPoll();
  await waitFor(() => olderRow()?.querySelector("small")?.textContent === "正在取消", "Unselected cleanup missing from expanded group");
  await captureDetail("held");
  // Refreshing all data above supersedes any earlier approval poll.
  const beforeCancel = await holdApprovalPoll();
  myPlans = [revisedPlan("after-cancel")];
  releaseCancel();
  approvalRefresh.cancelled = await checkLateApproval(beforeCancel, () =>
    Boolean(document.querySelector('.queue-attention:not([hidden]) a[href="/web/plannotator/after-cancel"]')));
  document.querySelector(".queue-attention-toggle").click();
  myPlans = [plan];
  releaseRunningRead();
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  if (cancelWrites !== 3 || !cancellation()?.includes("尚无执行器退出的确认记录") ||
      !cancellation()?.includes("不会自动重新入队") || toolbar.querySelector('[aria-label="取消"]'))
    throw new Error("Duplicate cancellation, fabricated runner exit or stale status");
  if (document.querySelector("#task-detail-tab-recording .tab-dot")) throw new Error("Premature recording indication");
  recordingState = "ready";
  refreshDetailPoll();
  await waitFor(() => document.querySelector("#task-detail-tab-recording .tab-dot"), "Late recording did not reach the selected task");
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  if (!cancellation()?.includes("仍占用项目运行名额")) throw new Error("Recording readiness implied slot release");
  // The selected detail can observe release before the next queue refresh.
  projectSlot = { state: "released", at: new Date().toISOString() };
  refreshDetailPoll();
  await waitFor(() => cancellation()?.includes("项目运行名额已释放") && cancellation()?.includes("尚无执行器退出的确认记录"),
    "A held project slot stopped polling when the recording settled");
  if (detailStatus() !== "已取消") throw new Error("Detail did not reflect project slot release");
  if (!rowStatus()?.includes(detailStatus())) throw new Error("Selected list row kept the old held slot");
  await waitFor(() => olderRow()?.title.includes("已取消") && !olderRow().querySelector("small"), "Expanded row kept a released slot");
  await captureDetail("released");
  if (cancelWrites !== 3) throw new Error("Checking project slot release repeated the cancellation");
  const finalReads = runningDetailReads;
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  refreshDetailPoll();
  if (runningDetailReads !== finalReads) throw new Error("Released project slot and settled recording kept polling");
  recordingState = undefined;
  galleryGroups[0].latestTask = galleryRunning;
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
  const headerGeometry = () => [".detail-toolbar", ".detail-tabs"].flatMap(selector => {
    const { top, height } = document.querySelector(selector).getBoundingClientRect();
    return [top, height];
  }).join();
  await waitFor(report, "Review unavailable before switching to project scope");
  const allHeader = headerGeometry();
  go("?project=203&task=gallery-review&q=table");
  const projectLabel = () => document.querySelector(".queue-panel-head .queue-project span");
  await waitFor(() => parents().length === 2 && projectLabel()?.title === frontend.pathWithNamespace &&
    document.querySelector('[data-task-id="gallery-view"]') && report(), "Project queue did not select the same review");
  if (projectLabel().textContent !== "fe-agent" || scopeButton("星标项目") || headerGeometry() !== allHeader) {
    throw new Error("Project scope duplicated the switch or displaced the selected review toolbar and tabs");
  }
  const clearProject = document.querySelector(".queue-project a");
  clearProject.focus();
  if (clearProject.tabIndex < 0 || document.activeElement !== clearProject) throw new Error("Cannot focus project return link");
  const projectAction = await fetch("/queue-capture/project");
  if (!projectAction.ok) throw new Error(await projectAction.text());
  // The desktop capture presses Enter via CDP. Without a capture target exercise the same link by click.
  if (projectAction.status === 204) clearProject.click();
  await waitFor(() => scope() === "all" && !new URL(location.href).searchParams.has("project") &&
    !projectLabel() && parents().length === 4 && report() && scopeButton("全部项目")?.getAttribute("aria-pressed") === "true",
    "Leaving the project did not restore the full queue");
  const restored = new URL(location.href).searchParams;
  if (document.activeElement !== scopeButton("全部项目") || restored.get("task") !== "gallery-review" ||
    restored.get("q") !== "table" || headerGeometry() !== allHeader) {
    throw new Error("Leaving the project lost focus, query or selected review geometry");
  }
  filter("失败").click();
  await waitFor(() => headReads.some(([name, starred, status]) => name === "new-user" && !starred && status === "failed"),
    "Status filtering changed the automatic all-project scope");
  go("?project=201&filter=failed");
  await waitFor(() => projectLabel() && filter("失败").getAttribute("aria-pressed") === "true" &&
    document.querySelector(".queue-empty button")?.textContent === "查看全部项目", "Missing project empty-state action");
  if (new URL(document.querySelector(".queue-project a").href).searchParams.get("filter") !== "failed") {
    throw new Error("The project return link dropped the active status filter");
  }
  document.querySelector(".queue-empty button").click();
  await waitFor(() => scope() === "all" && !projectLabel() && new URL(location.href).searchParams.get("filter") === "failed" &&
    filter("失败").getAttribute("aria-pressed") === "true" && document.activeElement === scopeButton("全部项目"),
    "Leaving the empty project lost the failed filter or scope focus");
  go("?project=201&filter=failed&q=table");
  const clearAll = () => document.querySelector(".queue-empty button:not(.primary-button)");
  await waitFor(() => projectLabel() && clearAll(), "Missing combined filter reset");
  clearAll().click();
  await waitFor(() => scope() === "all" && !projectLabel() && parents().length === 4 &&
    !new URL(location.href).searchParams.has("filter") && new URL(location.href).searchParams.get("q") === "table" &&
    document.activeElement === scopeButton("全部项目"), "Could not clear project and status in one step");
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
  await checkTaskLinks({ waitFor, go, scope, scopeButton, parents });
  await send({ approvalRefresh, checkedTaskLinks: true, checkedDefaultScope: true, issue: issueLink, mergeRequest, initial, failed, ownAttention, emptyStatus, empty, requests, recoveredDetail, queueErrorPreserved });
} catch (error) {
  await send({ error: error.stack ?? String(error), approvalReads, attentionRows: document.querySelectorAll(".queue-attention li").length });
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
    const scenario = capturePaths.get(request.url ?? "");
    if (request.url === "/fixture.js") {
      response.writeHead(200, { "content-type": "application/javascript" }).end(bundle.outputFiles[0]!.text);
    } else if (request.url === "/console.css") {
      response.writeHead(200, { "content-type": "text/css" }).end(stylesheet);
    } else if (request.url === "/logo.svg" || request.url === "/logo-dark.svg") {
      response.writeHead(200, { "content-type": "image/svg+xml" }).end(request.url === "/logo.svg" ? lightLogo : darkLogo);
    } else if (scenario) {
      try {
        if (visualRoot || scenario === "attention") await captureQueue(profile, visualRoot, scenario);
        response.writeHead(visualRoot && scenario === "project" ? 200 : 204).end();
      } catch (error) {
        response.writeHead(500).end(String(error));
      }
    } else if (request.url === "/receipt" && request.method === "POST") {
      let body = "";
      for await (const chunk of request) body += chunk;
      const result = JSON.parse(body);
      if (visualRoot && result.approvalRefresh) {
        await writeFile(path.join(visualRoot, "queue", "approval-refresh.json"), JSON.stringify(result.approvalRefresh, null, 2));
      }
      report(result);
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
    "--remote-debugging-port=0",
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
      approvalRefresh: {
        1440: true, 1920: true, afterDiff: { 1440: true, 1920: true },
        cancelled: true, conflict: true, archived: true,
        archiveWrites: ["/api/approvals/own-plan/archive", "/api/approvals/next-plan/archive"],
      },
      checkedTaskLinks: true,
      checkedDefaultScope: true,
      issue: "?project=123&task=issue-latest",
      mergeRequest: "?project=123&task=mr-latest",
      initial: ["MR !10", "Issue #10"],
      failed: [["Issue #10", "1 次"], ["MR !10", "1 次"]],
      ownAttention: true,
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
