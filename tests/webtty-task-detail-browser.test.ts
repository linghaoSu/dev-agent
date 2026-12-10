import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error ws is used directly in the integration harnesses.
import { WebSocketServer } from "ws";
import { XTERM_CSS_PATH } from "../apps/server/src/http/operator-auth.ts";
import { SESSION_TERMINAL_PROTOCOL } from "../apps/web/src/session-terminal.ts";
import { captureConsoleVisual, consoleVisualChromeArgs } from "./helpers/console-visual-capture.ts";

const require = createRequire(import.meta.url);
const esbuild = createRequire(require.resolve("../apps/web/node_modules/vite/package.json"))("esbuild") as {
  build(options: Record<string, unknown>): Promise<{ outputFiles: Array<{ text: string }> }>;
};
const browser = process.env.WEBTTY_TEST_CHROMIUM;

const checkLayout = String.raw`
  import { createRoot } from "react-dom/client";
  import { TaskDetail } from "./src/components/TaskDetail.tsx";
  const fixture = document.querySelector("#fixture");
  const root = createRoot(fixture);
  const panel = () => document.querySelector(".detail-body");
  const mount = () => document.querySelector(".terminal-body");
  let detailRefreshes = 0;
  function renderTask(id, fixed = true, sessionId = fixed ? "active-fixture" : undefined, owner = "fixture") {
    const task = { id, agent: "codex", status: "COMPLETED", trigger: "SLASH_REVIEW",
      createdAt: "2026-12-03T00:00:00Z", project: { id: 1, path: "project", pathWithNamespace: id + "/project" },
      ...(fixed ? { runnerExecution: { backend: "ax", phase: "exited" } } : {}) };
    const detail = { task, auditEvents: [], logs: [], skills: [],
      ...(sessionId ? { session: { id: sessionId, status: "OPEN", expiresAt: "2030-01-01T00:00:00Z", gitlabUsername: owner } } : {}) };
    root.render(<TaskDetail detail={detail} logs={[]} selectedTask={task} loading={false} rerunInProgress={false}
      onCancelTask={() => {}} onRerunTask={() => {}} onSessionChange={async () => { detailRefreshes++; }} currentUsername="fixture" />);
  }
  const paint = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  async function waitFor(check, description = "render the prompt") {
    const deadline = performance.now() + 5_000;
    while (!check()) {
      if (performance.now() >= deadline) throw new Error("The WebTTY fixture did not " + description);
      await paint();
    }
  }
  function visibleButton(button) {
    const bounds = button.getBoundingClientRect();
    return document.elementFromPoint(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2)?.closest("button") === button;
  }
  function hit(button) {
    button.scrollIntoView({ block: "nearest" });
    return visibleButton(button);
  }
  function viewport(element) {
    const box = element.getBoundingClientRect();
    const left = box.left + element.clientLeft;
    const top = box.top + element.clientTop;
    return { left, top, right: left + element.clientWidth, bottom: top + element.clientHeight };
  }
  function measure() {
    const card = mount().querySelector(".webtty");
    const frame = mount().querySelector(".terminal-frame-fixed");
    const screen = frame.querySelector(".xterm-screen").getBoundingClientRect();
    const pane = viewport(panel()), box = viewport(frame);
    const cellHeight = screen.height / 40, cellWidth = screen.width / 120;
    // The mock PTY puts a fixed prompt on the last row, starting at column 100.
    const y = screen.top + 39 * cellHeight;
    const x = screen.left + (99 + "fixture prompt> ".length) * cellWidth;
    return {
      height: fixture.clientHeight, cardWidth: card.clientWidth, cardHeight: card.clientHeight, frameHeight: frame.clientHeight,
      detailScroll: panel().scrollTop, horizontalScroll: frame.scrollLeft,
      focused: document.activeElement === frame.querySelector(".xterm-helper-textarea"),
      overflow: getComputedStyle(frame).overflowY,
      promptReachable: x >= Math.max(0, pane.left, box.left) - 1 &&
        x + cellWidth <= Math.min(innerWidth, pane.right, box.right) + 1 &&
        y >= Math.max(0, pane.top, box.top) - 1 &&
        y + cellHeight <= Math.min(innerHeight, pane.bottom, box.bottom) + 1,
    };
  }
  function liveCursorVisible() {
    const frame = mount().querySelector(".terminal-frame-fixed");
    const cursor = frame.querySelector(".xterm-cursor")?.getBoundingClientRect();
    if (!cursor || !cursor.height || !cursor.width) return false;
    const pane = viewport(panel()), box = viewport(frame);
    return cursor.left >= Math.max(0, pane.left, box.left) - 1 &&
      cursor.right <= Math.min(innerWidth, pane.right, box.right) + 1 &&
      cursor.top >= Math.max(0, pane.top, box.top) - 1 &&
      cursor.bottom <= Math.min(innerHeight, pane.bottom, box.bottom) + 1;
  }
  function liveAnswerInView(frame, marker) {
    const row = [...frame.querySelectorAll(".xterm-rows > div")].find(line => line.textContent.includes(marker));
    if (!row) return false;
    const text = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = text.nextNode())) {
      const start = node.textContent.indexOf(marker);
      if (start === -1) continue;
      const range = document.createRange();
      range.setStart(node, start);
      range.setEnd(node, start + marker.length);
      const glyphs = range.getBoundingClientRect();
      const pane = viewport(panel()), box = viewport(frame);
      return glyphs.width > 0 && glyphs.height > 0 &&
        glyphs.left >= Math.max(0, pane.left, box.left) - 1 && glyphs.right <= Math.min(innerWidth, pane.right, box.right) + 1 &&
        glyphs.top >= Math.max(0, pane.top, box.top) - 1 && glyphs.bottom <= Math.min(innerHeight, pane.bottom, box.bottom) + 1;
    }
    return false;
  }
  const focused = frame => document.activeElement === frame.querySelector(".xterm-helper-textarea");
  async function terminalReady() {
    await waitFor(() => mount()?.querySelector('[role="status"]')?.textContent.includes("终端已连接") &&
      mount()?.querySelector(".xterm-rows")?.textContent.includes("fixture prompt>"));
    await paint();
  }
  const continueButton = () => [...panel().querySelectorAll("button")].find(button => button.textContent === "继续连接");
  async function showTab(name, connect = true) {
    document.querySelector("#task-detail-tab-" + name).click();
    await waitFor(() => panel()?.id === "task-detail-panel-" + name);
    await paint();
    if (name === "terminal" && connect) continueButton()?.click();
  }
  async function capture(name) {
    const { x, y, width, height } = fixture.querySelector(".detail-panel").getBoundingClientRect();
    const response = await fetch("/capture/" + name + ".png", {
      method: "POST", body: JSON.stringify({ x, y, width, height: Math.min(height, innerHeight - y) }),
    });
    if (!response.ok) throw new Error(await response.text());
  }
  async function exerciseConsoleOpen() {
    const task = { id: "docker-source", agent: "codex", status: "COMPLETED", trigger: "SLASH_REVIEW",
      createdAt: "2026-12-03T00:00:00Z", headSha: "fixture-head",
      mergeRequest: { iid: 42, title: "Synthetic review", sourceBranch: "feature", targetBranch: "main" },
      project: { id: 1, pathWithNamespace: "fixture/project" }, payload: { runnerRoute: "docker" } };
    let selected, detailRefreshes = 0;
    const session = { id: "fixture-docker-session", expiresAt: "2030-01-01T00:00:00Z" };
    const render = (canOpenDockerSession, sessionState) => root.render(<TaskDetail
      detail={{ task, logs: [], skills: [], canOpenDockerSession, session: sessionState }}
      logs={[]} selectedTask={task} loading={false} rerunInProgress={false}
      onCancelTask={() => {}} onRerunTask={() => {}}
      onSelectTask={id => { selected = id; }}
      onSessionChange={async () => { detailRefreshes++; }} currentUsername="fixture" />);
    const openButton = () => [...panel().querySelectorAll("button")].find(button => button.textContent === "打开终端");
    render(true);
    await paint();
    await showTab("terminal");
    await waitFor(openButton, "show the authorized Docker action");
    const captureWidths = async name => {
      for (const [label, width] of [["desktop", 720], ["narrow", 390]]) {
        fixture.querySelector(".detail-panel").style.width = width + "px";
        await paint();
        await capture(label + "-" + name);
      }
    };
    await captureWidths("open-terminal");
    render(false);
    await paint();
    if (openButton()) throw new Error("Docker open is visible without the authorization hint");
    await captureWidths("terminal-unavailable");
    render(true, { ...session, status: "CLOSED", gitlabUsername: "fixture" });
    await waitFor(() => panel().textContent.includes("会话已关闭") && openButton(), "offer opening after a session ended");
    await captureWidths("terminal-ended");
    render(true, { ...session, status: "OPEN", gitlabUsername: "other-fixture" });
    await waitFor(() => panel().textContent.includes("会话已由其他用户打开"), "identify an existing session owned by someone else");
    if (openButton() || continueButton() || mount()) throw new Error("Another user's session permits a terminal action");
    await captureWidths("terminal-other-owner");
    render(true);
    await waitFor(openButton, "restore the Docker opening action");
    openButton().click();
    await waitFor(() => panel().textContent.includes("正在准备终端") && !openButton(), "show the pending launch without an active terminal");
    await captureWidths("terminal-preparing");
    const released = await fetch("/release-docker-open", { method: "POST" });
    if (!released.ok) throw new Error("The Docker launch fixture could not be released");
    await waitFor(() => selected === "docker-session", "switch to the Docker session task returned by the API");
    fixture.querySelector(".detail-panel").style.removeProperty("width");
    await showTab("overview");
    return { taskId: selected, detailRefreshes };
  }
  async function exerciseTaskDetails() {
    const project = { id: 1, path: "project", pathWithNamespace: "fixture/project" };
    const base = { agent: "codex", status: "COMPLETED", createdAt: "2026-12-03T00:00:00Z", project };
    const view = { viewId: "fixture-view", viewTaskId: "generation", status: "READY", viewTaskStatus: "COMPLETED" };
    const mergeRequest = { iid: 205, title: "fix(table): 修复空数据时的列宽抖动", sourceBranch: "fix/table", targetBranch: "main",
      webUrl: "https://gitlab.example.test/ndx/frontend-engineering/vue-cli-plugins/fe-agent/-/merge_requests/205" };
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
    const render = (id, trigger, payload, available = false, reportStatus) => {
      const task = { ...base, id, trigger, payload, mergeRequest,
        project: { ...base.project, pathWithNamespace: "ndx/frontend-engineering/vue-cli-plugins/fe-agent" },
        ...(available ? { authSource: { actual: "default", model: "fixture-model", label: "fixture-credential", source: "group" } } : {}),
        ...(reportStatus ? { command: { kind: "review" }, reportStatus } : {}),
        ...(reportStatus === "FAILED_FINAL" ? { lastReportError: "GitLab 暂时无法连接" } : {}),
        promptComposition: { promptHash: id, blocks: [{ id: "task-statement", hash: "fixture-hash" }] },
      };
      const logs = reportStatus ? [{ id: "review-output", taskId: task.id, stream: "stdout", timestamp: base.createdAt,
        message: JSON.stringify({ type: "item.completed", item: { type: "agent_message",
          text: JSON.stringify({ changeSummary: "表格修复", comments: findings }) } }) }] : [];
      root.render(<TaskDetail detail={{ task, logs, skills: [], auditEvents: reportStatus ? auditEvents : [],
        promptBlocksAvailable: available ? [0] : [] }}
        logs={logs} selectedRow={id === "review" ? { task, reviewView: view } : undefined}
        selectedTask={task} loading={false} rerunInProgress={false}
        onCancelTask={() => {}} onRerunTask={() => {}} />);
      return paint();
    };
    const tabTop = () => fixture.querySelector(".detail-tabs").getBoundingClientRect().top;
    const shortcut = () => fixture.querySelector(".detail-toolbar .detail-review-action");
    const facts = () => fixture.querySelector(".detail-run-facts").textContent;
    const block = () => panel().querySelector(".prompt-block.openable");
    const body = () => panel().querySelector(".prompt-block-content");
    const result = [];
    for (const [label, width] of [["desktop", 720], ["narrow", 390], ["compact", 320]]) {
      fixture.querySelector(".detail-panel").style.width = width + "px";
      await render("plain", "SLASH_REVIEW", {});
      const top = tabTop();
      if (shortcut() || !facts().includes("未记录")) throw new Error("Unexpected review action or run facts");
      await showTab("overview");
      await render("review", "SLASH_REVIEW", {}, true, "REPORTED");
      const report = () => panel().querySelector("[data-testid=review-report-status]");
      const trace = () => panel().querySelector(".review-overview-activity button");
      const reviewResult = panel().querySelector(".review-overview-findings");
      const activity = panel().querySelector(".review-overview-activity .audit-timeline");
      const runtime = panel().querySelector(".review-overview-runtime");
      const resources = panel().querySelector(".review-overview-resources");
      if (tabTop() !== top || shortcut()?.getAttribute("href") !== "/reviews/fixture-view" ||
          !facts().includes("fixture-model") || !facts().includes("fixture-credential") || !facts().includes("群组") ||
          !report()?.textContent.includes("评审结果已写回 GitLab") ||
          !reviewResult?.textContent.includes("已提取 3 条意见") || reviewResult.querySelectorAll("summary").length !== 3 ||
          !activity?.firstElementChild.textContent.includes("生成评审结果") || runtime?.open ||
          !resources?.querySelector('a[href="/profile/1/settings"]')) {
        throw new Error("The reported review overview did not keep tabs, launch facts, findings and activity");
      }
      if (width >= 390) {
        fixture.style.height = "844px";
        await paint();
        await capture(label + "-review-overview");
        reviewResult.querySelector("summary").click();
        if (!reviewResult.querySelector("details").open) throw new Error("The review finding did not open");
        runtime.querySelector("summary").click();
        if (!runtime.open || !runtime.textContent.includes("fixture-model")) throw new Error("The review runtime details did not open");
        panel().scrollTop = panel().scrollHeight;
        await paint();
        const pane = viewport(panel());
        const resourceBox = resources.getBoundingClientRect();
        if (resourceBox.top < pane.top || resourceBox.bottom > pane.bottom) {
          throw new Error("Review resources could not be reached with the overview scroll");
        }
        await capture(label + "-review-overview-resources");
        trace().click();
        await waitFor(() => panel().id === "task-detail-panel-transcript", "show the review run trace");
        await showTab("overview");
        await render("not-reported", "SLASH_REVIEW", {}, true, width === 390 ? "FAILED_FINAL" : "PENDING");
        const expected = width === 390 ? "回报失败" : "待回报";
        if (!report()?.textContent.includes(expected) || report().textContent.includes("已写回")) {
          throw new Error("A review without completed delivery showed a written status");
        }
        const reportScreenshot = width === 390 ? "-review-report-failed" : "-review-report-pending";
        await capture(label + reportScreenshot);
        panel().scrollTop = panel().scrollHeight;
        await paint();
        await capture(label + reportScreenshot + "-resources");
        fixture.style.height = "720px";
        await paint();
      }
      const tabRows = new Set([...fixture.querySelectorAll(".detail-tab")].map(tab => tab.getBoundingClientRect().top));
      if (tabRows.size !== 1) throw new Error("Narrow task details wrapped the tab rail");
      const titleWidth = fixture.querySelector(".detail-title h2").getBoundingClientRect().width;
      if (width <= 460 && titleWidth < width * 0.55) throw new Error("The toolbar squeezed the narrow task title");
      await render("generation", "MR_REVIEW_VIEW", { reviewView: { viewId: "fixture-view" } }, true);
      if (tabTop() !== top || shortcut()?.getAttribute("href") !== "/reviews/fixture-view" ||
          !facts().includes("fixture-model") || !facts().includes("fixture-credential") || !facts().includes("群组")) {
        throw new Error("Review shortcut displaced the tabs or hid the launch facts");
      }
      await showTab("provenance");
      block().click();
      await waitFor(() => body()?.textContent.includes("fixture retained prompt"), "load the stored prompt block");
      const spacing = body().getBoundingClientRect().top - block().getBoundingClientRect().bottom;
      if (spacing < 10 || tabTop() !== top || block().getAttribute("aria-expanded") !== "true") {
        throw new Error("An expanded prompt block displaced the tabs or lacked separation");
      }
      await capture(label + "-review-provenance");
      await render("compare", "MR_REVIEW_VIEW_COMPARE", { reviewViewCompare: { fromViewId: "older", toViewId: "newer" } });
      if (tabTop() !== top || shortcut()?.getAttribute("href") !== "/reviews/newer/compare?from=older" ||
          body() || !panel().textContent.includes("正文未保留或已过期")) {
        throw new Error("Comparison did not keep the tabs, exact pair, and its own prompt metadata");
      }
      result.push({ width, spacing });
    }
    fixture.querySelector(".detail-panel").style.removeProperty("width");
    await showTab("overview");
    return result;
  }
  async function run() {
    fixture.style.height = "720px";
    renderTask("fixture");
    await waitFor(() => panel()?.id === "task-detail-panel-overview");
    const taskDetails = await exerciseTaskDetails();
    const dockerConsoleOpen = await exerciseConsoleOpen();
    renderTask("fixture", true, "other-session-fixture", "other-fixture");
    await paint();
    await showTab("terminal", false);
    await waitFor(() => panel().textContent.includes("会话已由其他用户打开"), "show AX session ownership");
    if (panel().querySelector(".terminal-entry button") || mount()) throw new Error("Another user's AX session exposes an action");
    for (const [label, width] of [["desktop", 720], ["narrow", 390]]) {
      fixture.querySelector(".detail-panel").style.width = width + "px";
      await paint();
      await capture(label + "-terminal-ax-other-owner");
    }
    renderTask("fixture");
    await paint();
    await waitFor(continueButton, "show the existing session before attaching");
    if (mount()) throw new Error("The terminal attached before the operator continued");
    for (const [label, width] of [["desktop", 720], ["narrow", 390]]) {
      fixture.querySelector(".detail-panel").style.width = width + "px";
      await paint();
      await capture(label + "-terminal-detached");
    }
    fixture.querySelector(".detail-panel").style.removeProperty("width");
    await paint();
    continueButton().click();
    await terminalReady();
    fixture.querySelector(".detail-panel").style.width = "720px";
    await paint();
    await capture("desktop-existing-terminal");
    fixture.querySelector(".detail-panel").style.width = "390px";
    await paint();
    const closeButton = () => [...fixture.querySelectorAll(".terminal-session-bar button")]
      .find(button => button.textContent.trim() === "关闭会话");
    const disconnectButton = () => fixture.querySelector('button[aria-label="断开连接"]');
    await waitFor(() => fixture.querySelector(".session-badge")?.textContent.includes("终端已连接") &&
      visibleButton(closeButton()) && visibleButton(disconnectButton()) &&
      closeButton().getBoundingClientRect().top === disconnectButton().getBoundingClientRect().top &&
      measure().focused && measure().promptReachable,
    "keep connected controls and the live prompt reachable in a 390px pane");
    await capture("narrow-existing-terminal");
    fixture.querySelector(".detail-panel").style.removeProperty("width");
    await waitFor(() => measure().promptReachable, "keep the live prompt visible across pane widths");
    const fixedOnOpen = mount().querySelector('[role="status"]').textContent.includes("固定尺寸终端已连接");
    const observed = [measure()];
    fixture.style.height = "600px";
    await waitFor(() => measure().height === 600 && measure().promptReachable && measure().focused,
      "keep the live prompt reachable after the shorter pane settles");
    observed.push(measure());
    const canClose = hit(closeButton());
    const canConnect = hit(document.querySelector(".terminal-toolbar button"));
    const frame = mount().querySelector(".terminal-frame-fixed");
    const historyViewport = frame.querySelector(".xterm-viewport");
    const live = historyViewport.scrollTop;
    historyViewport.scrollTop = Math.max(0, live - 150);
    frame.scrollTop = 0;
    frame.scrollLeft = 0;
    panel().scrollTop = 0;
    await waitFor(() => historyViewport.scrollTop < live && frame.scrollTop === 0 && frame.scrollLeft === 0 && panel().scrollTop === 0,
      "enter terminal history before resizing");
    const history = historyViewport.scrollTop;
    fixture.style.height = "560px";
    await paint();
    const historyPreserved = history < live && history === historyViewport.scrollTop &&
      frame.scrollTop === 0 && frame.scrollLeft === 0 && panel().scrollTop === 0;
    const input = frame.querySelector(".xterm-helper-textarea");
    input.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Enter", code: "Enter", keyCode: 13, bubbles: true, cancelable: true,
    }));
    await waitFor(() => historyViewport.scrollTop >= live && measure().promptReachable);

    // The same real detail panel hosts both tabs. A long overview must not
    // inherit the offset that was needed to make the terminal cursor visible.
    const resumedAfterInput = measure().promptReachable && panel().scrollTop > 0;
    fixture.style.height = "600px";
    const reconnect = [...frame.closest(".webtty").querySelectorAll(".terminal-toolbar button")]
      .find(button => button.textContent === "尝试同步尺寸");
    const reconnectToolbarVisible = hit(reconnect);
    await paint();
    reconnect.click();
    const fixedReconnect = () => [...mount().querySelectorAll(".terminal-toolbar button")]
      .find(button => button.textContent === "以固定尺寸重连");
    await waitFor(() => fixedReconnect(), "offer a fixed reconnect");
    const fixedToolbarVisible = hit(fixedReconnect());
    await paint();
    fixedReconnect().click();
    await waitFor(() => mount().querySelector('[role="status"]').textContent.includes("终端已连接"), "confirm fixed reconnect");
    await paint();
    const readyBeforeReplay = focused(frame);
    await fetch("/release-replay", { method: "POST" });
    await waitFor(() => frame.querySelector(".xterm-rows").textContent.includes("delayed replay 78"), "paint the delayed history");
    await paint();
    await fetch("/release-prompt", { method: "POST" });
    await waitFor(() => frame.querySelector(".xterm-rows").textContent.includes("delayed prompt>"), "paint the live prompt");
    await paint();
    const replayedCursorVisibleWithoutInput = liveCursorVisible() && focused(frame);

    await fetch("/finish-turn", { method: "POST" });
    await waitFor(() => frame.querySelector(".xterm-rows").textContent.includes("finished prompt>"), "paint the completion redraw");
    await paint();
    const answerAndCaretVisible = liveAnswerInView(frame, "fresh answer") && liveCursorVisible() && focused(frame);

    // Scroll away without leaving the live xterm buffer, then return with
    // the caret visible away from the bottom edge. No key press resumes it.
    const alignedOffset = panel().scrollTop;
    panel().scrollTop = alignedOffset - 240;
    await paint();
    const manualOffset = panel().scrollTop;
    const caretHidden = !liveCursorVisible();
    await fetch("/release-status-update", { method: "POST" });
    await waitFor(() => frame.querySelector(".xterm-rows").textContent.includes("status updated"), "paint continued output");
    await paint();
    const manualPositionPreserved = caretHidden && manualOffset < alignedOffset && panel().scrollTop === manualOffset;
    panel().scrollTop = alignedOffset + 36;
    await paint();
    const returnedBeforeRedraw = panel().scrollTop > alignedOffset && liveCursorVisible();
    await fetch("/finish-next-turn", { method: "POST" });
    await waitFor(() => frame.querySelector(".xterm-rows").textContent.includes("next prompt>"), "paint the next completion");
    await paint();
    const returnedToLiveFollow = returnedBeforeRedraw && liveAnswerInView(frame, "second answer") && liveCursorVisible();

    await fetch("/show-multiline-edit", { method: "POST" });
    await waitFor(() => frame.querySelector(".xterm-rows").textContent.includes("later input line"), "paint the multiline edit");
    await paint();
    const beforeNavigation = panel().scrollTop;
    async function navigateInput(key, keyCode, route, marker) {
      input.dispatchEvent(new KeyboardEvent("keydown", { key, code: key, keyCode, bubbles: true, cancelable: true }));
      await fetch(route, { method: "POST" });
      await waitFor(() => frame.querySelector(".xterm-rows").textContent.includes(marker), "paint the edit echo");
      await paint();
      return liveCursorVisible() && liveAnswerInView(frame, "later input line") && panel().scrollTop === beforeNavigation;
    }
    const preservesLaterInput = liveAnswerInView(frame, "later input line") &&
      await navigateInput("ArrowUp", 38, "/echo-up", "moved up") &&
      await navigateInput("ArrowDown", 40, "/echo-down", "moved down");
    await navigateInput("ArrowUp", 38, "/echo-up", "moved up");
    function enter() {
      input.dispatchEvent(new KeyboardEvent("keydown", {
        key: "Enter", code: "Enter", keyCode: 13, bubbles: true, cancelable: true,
      }));
    }
    enter();
    await fetch("/confirm-completion", { method: "POST" });
    await waitFor(() => frame.querySelector(".xterm-rows").textContent.includes("completion chosen"), "paint the completion echo");
    await paint();
    const completionPreservesDraft = liveAnswerInView(frame, "later input line") && liveCursorVisible() &&
      panel().scrollTop === beforeNavigation;
    // Move within the still-live view so two inserted rows can fit. The same
    // draft text then appears two rows later after a real xterm paste event.
    const editScreen = frame.querySelector(".xterm-screen").getBoundingClientRect();
    panel().scrollTop += 2 * (editScreen.height / 40) + 4;
    await paint();
    const beforePaste = panel().scrollTop;
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", "paste one\npaste two");
    input.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
    await fetch("/echo-paste", { method: "POST" });
    await waitFor(() => frame.querySelector(".xterm-rows").textContent.includes("second pasted row"), "paint the pasted draft");
    await paint();
    const pastePreservesMovedDraft = liveCursorVisible() && liveAnswerInView(frame, "later input line") &&
      panel().scrollTop === beforePaste;
    // Move above the visible region while the later draft line is still
    // visible. The next redraw must reveal the caret even if the tail leaves.
    const oldOffset = panel().scrollTop;
    const screenBox = frame.querySelector(".xterm-screen").getBoundingClientRect();
    const destinationWasAbove = screenBox.top + 23 * (screenBox.height / 40) < viewport(panel()).top;
    input.dispatchEvent(new KeyboardEvent("keydown", {
      key: "ArrowUp", code: "ArrowUp", keyCode: 38, bubbles: true, cancelable: true,
    }));
    await fetch("/echo-above", { method: "POST" });
    await waitFor(() => frame.querySelector(".xterm-rows").textContent.includes("earlier draft"), "paint the off-screen caret");
    await paint();
    const prioritizesOffscreenCaret = destinationWasAbove && liveCursorVisible() && panel().scrollTop < oldOffset;
    // The same Enter can also submit. The remote output replaces the draft
    // while leaving the two static footer rows in the buffer.
    const beforeSubmission = frame.querySelector(".xterm-screen").getBoundingClientRect();
    const nextCaretWasBelow = beforeSubmission.top + 34 * (beforeSubmission.height / 40) > viewport(panel()).bottom;
    enter();
    await fetch("/finish-submitted-turn", { method: "POST" });
    await waitFor(() => frame.querySelector(".xterm-rows").textContent.includes("new prompt>"), "paint the submitted completion");
    await paint();
    const followsAfterSubmission = nextCaretWasBelow && liveAnswerInView(frame, "submit answer") && liveCursorVisible() &&
      frame.querySelector(".xterm-rows").textContent.includes("shortcut hints");

    const replayLiveOffset = historyViewport.scrollTop;
    const historyRow = () => frame.querySelector(".xterm-rows > div");
    const rowHeight = historyRow().getBoundingClientRect().height;
    // xterm rounds scrollbar movement to rows when it refreshes for new output.
    historyViewport.scrollTop = replayLiveOffset - 8 * rowHeight;
    frame.scrollTop = 0;
    panel().scrollTop = 0;
    await paint();
    const historyPosition = () => ({
      row: historyRow().textContent, viewport: historyViewport.scrollTop,
      frame: frame.scrollTop, detail: panel().scrollTop, cursorVisible: liveCursorVisible(),
    });
    const historyBefore = historyPosition();
    const replayScrollHeight = historyViewport.scrollHeight;
    await fetch("/release-live-output", { method: "POST" });
    await waitFor(() => historyViewport.scrollHeight > replayScrollHeight, "receive new output while reading history");
    await paint();
    const historyAfter = historyPosition();
    const replayHistoryPreserved = historyBefore.viewport < replayLiveOffset &&
      historyBefore.row.includes("delayed replay") && !historyBefore.cursorVisible &&
      historyBefore.viewport === historyAfter.viewport && historyBefore.row === historyAfter.row &&
      historyAfter.frame === 0 && historyAfter.detail === 0 && !historyAfter.cursorVisible;

    const toolbarButton = label => [...mount().querySelectorAll(".terminal-toolbar button")]
      .find(button => button.textContent === label);
    fixture.style.height = "1060px";
    await paint();
    frame.scrollLeft = frame.scrollWidth - frame.clientWidth;
    if (frame.scrollLeft < 1) throw new Error("The fixed terminal did not expose a horizontal scroll offset");
    toolbarButton("尝试同步尺寸").click();
    await paint();
    await waitFor(() => mount().querySelector('[role="status"]').textContent.includes("终端已连接") &&
      !mount().querySelector(".terminal-frame-fixed"), "confirm manual size synchronization");
    const nativeGeometry = () => ({
      panel: panel().clientHeight,
      frame: mount().querySelector(".terminal-frame-resizable").clientHeight,
      screen: mount().querySelector(".xterm-screen").clientHeight,
      status: mount().querySelector('[role="status"]').textContent,
    });
    await paint();
    const nativeTall = nativeGeometry();
    fixture.style.height = "650px";
    await paint();
    try {
      await waitFor(() => nativeGeometry().screen < nativeTall.screen &&
        nativeGeometry().status.includes("终端已连接"),
        "confirm a shorter native PTY after reducing only the task view height");
    } catch (error) {
      throw new Error(error.message + ": " + JSON.stringify({ tall: nativeTall, short: nativeGeometry() }));
    }
    const nativeFrame = mount().querySelector(".terminal-frame-resizable");
    const nativePrompt = "native resized prompt>";
    try {
      await waitFor(() => focused(nativeFrame) && liveAnswerInView(nativeFrame, nativePrompt),
        "expose the native prompt without a manual scroll of the short task panel");
    } catch (error) {
      throw new Error(error.message + ": " + JSON.stringify({
        detailScroll: panel().scrollTop,
        detailMaxScroll: panel().scrollHeight - panel().clientHeight,
        frameScroll: nativeFrame.scrollTop,
        cursorRow: nativeFrame.querySelector(".xterm-cursor")?.parentElement?.getBoundingClientRect().toJSON(),
        promptRow: [...nativeFrame.querySelectorAll(".xterm-rows > div")]
          .find(row => row.textContent.includes(nativePrompt))?.getBoundingClientRect().toJSON(),
        focused: focused(nativeFrame),
        painted: nativeFrame.querySelector(".xterm-rows").textContent.includes(nativePrompt),
        visible: liveAnswerInView(nativeFrame, nativePrompt),
        pane: viewport(panel()),
        frame: viewport(nativeFrame),
      }));
    }
    toolbarButton("重新连接").click();
    await paint();
    await waitFor(() => mount().querySelector('[role="status"]').textContent.includes("终端已连接") &&
      !mount().querySelector(".terminal-frame-fixed"), "reconnect with confirmed size synchronization");
    fixture.style.height = "600px";
    await showTab("overview");
    const overviewStartsAtTop = panel().scrollTop === 0 && panel().scrollHeight > panel().clientHeight;
    const overviewPanel = panel();
    let overviewOffsetRecorded = false;
    overviewPanel.addEventListener("scroll", () => {
      overviewOffsetRecorded = overviewPanel.scrollTop === 96;
    }, { once: true });
    overviewPanel.scrollTop = 96;
    await waitFor(() => overviewOffsetRecorded, "receive the overview scroll event before leaving");
    await paint();
    await showTab("terminal");
    await terminalReady();
    const terminalVisibleAgain = measure().promptReachable && measure().focused;
    await showTab("overview");
    const overviewRestoresScroll = panel().scrollTop === 96;
    // Simulate a later Session for the very same task. The previous ACK must
    // not survive a change of Session identity.
    renderTask("fixture", true, "replacement-fixture");
    await paint();
    await showTab("terminal");
    await terminalReady();
    await showTab("overview");

    renderTask("next-task", false);
    await waitFor(() => document.querySelector(".detail-title h2")?.textContent === "next-task/project");
    await paint();
    const anotherTaskStartsAtTop = panel().scrollTop === 0;
    panel().scrollTop = 48;
    await paint();
    await showTab("transcript");
    const transcriptStartsAtTop = panel().scrollTop === 0;
    await showTab("overview");
    const ordinaryTabRestoresScroll = panel().scrollTop === 48;
    const axDetailRefreshes = detailRefreshes;
    renderTask("fixture", false, "docker-fixture");
    await paint();
    await showTab("terminal");
    const dockerResizeConfirmed = () => Boolean(fixture.querySelector(".terminal-frame-resizable")) &&
      fixture.querySelector(".terminal-toolbar [role=status]")?.textContent.includes("终端已连接");
    await waitFor(dockerResizeConfirmed, "connect the signed-in Docker terminal and confirm native size synchronization");
    const dockerUsedGitLabLogin = !fixture.querySelector('input[aria-label="会话令牌"]') &&
      fixture.querySelector(".terminal-toolbar")?.textContent.includes("使用当前 GitLab 登录连接");
    const dockerButton = label => [...fixture.querySelectorAll(".terminal-toolbar button")].find(button => button.textContent === label);
    const selectTurn = "选取轮次用于 MR /ask";
    const copyQuestion = "复制 MR 评论";
    const preview = () => fixture.querySelector(".terminal-turn-preview");
    const legacyDockerHidesTurnSelection = !dockerButton(selectTurn);
    dockerButton("重新连接").click();
    await paint();
    await waitFor(() => dockerResizeConfirmed() && dockerButton(selectTurn), "offer selection on a confirmation-capable Docker terminal");
    dockerButton(selectTurn).click();
    await waitFor(() => preview(), "show the selected Docker input and answer");
    const dockerPreviewVisible = [...preview().querySelectorAll("pre")].map(part => part.textContent).join("\n") ===
      "fixture input <em>literal</em>\nfixture answer" && !preview().querySelector("em");
    const copied = [];
    Object.defineProperty(navigator, "clipboard", { value: { writeText: async text => { copied.push(text); } } });
    const question = fixture.querySelector('[aria-label="MR /ask 问题"]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(question, "fixture follow-up question");
    question.dispatchEvent(new Event("input", { bubbles: true }));
    const confirmTurn = "确认公开使用轮次";
    await waitFor(() => dockerButton(confirmTurn) && !dockerButton(confirmTurn).disabled, "accept the typed Docker question");
    let consentPrompt;
    let consent = false;
    window.confirm = message => { consentPrompt = message; return consent; };
    dockerButton(confirmTurn).click();
    consent = true;
    dockerButton(confirmTurn).click();
    await waitFor(() => fixture.querySelector(".xterm-rows")?.textContent.includes("fixture confirmation requested"),
      "send the selected native turn after consent");
    const dockerWaitedForApproval = Boolean(consentPrompt?.includes("发布到 MR")) && !dockerButton(copyQuestion) && copied.length === 0;
    const acknowledgement = await fetch("/confirm-docker-turn", { method: "POST" });
    if (!acknowledgement.ok) throw new Error("The WebTTY fixture had no Docker confirmation to acknowledge");
    await waitFor(() => dockerButton(copyQuestion), "offer copying after the Docker approval receipt");
    dockerButton(copyQuestion).click();
    await waitFor(() => copied.length === 1, "copy the approved comment");
    navigator.clipboard.writeText = async () => { throw new Error("Clipboard is unavailable"); };
    document.execCommand = () => false;
    dockerButton(copyQuestion).click();
    const manualCommand = () => fixture.querySelector('[aria-label="MR /ask 评论命令"]');
    await waitFor(() => manualCommand()?.value === copied[0], "offer manual copying when the browser rejects clipboard access");
    const manualCommandReadOnly = manualCommand().readOnly;
    dockerButton("重新连接").click();
    await paint();
    await waitFor(() => dockerResizeConfirmed() && dockerButton(selectTurn), "reattach to the confirmation-capable Docker terminal");
    const dockerReconnectedWithoutSelection = !preview() && !dockerButton(copyQuestion) && !dockerButton(confirmTurn) && !manualCommand();
    const dockerConnected = dockerResizeConfirmed();
    fixture.querySelector('button[aria-label="断开连接"]').click();
    await waitFor(() => continueButton() && !mount(), "return to the same session entry after disconnecting");
    await fetch("/result", { method: "POST", body: JSON.stringify({
      observed, taskDetails, dockerConsoleOpen, axDetailRefreshes, dockerDetailRefreshes: detailRefreshes - axDetailRefreshes, fixedOnOpen, canClose, canConnect, historyPreserved, resumedAfterInput, overviewStartsAtTop, terminalVisibleAgain,
      overviewRestoresScroll, anotherTaskStartsAtTop, transcriptStartsAtTop, ordinaryTabRestoresScroll, dockerResizeConfirmed: dockerConnected, dockerUsedGitLabLogin,
      legacyDockerHidesTurnSelection, dockerPreviewVisible, dockerWaitedForApproval, dockerReconnectedWithoutSelection, manualCommandReadOnly, copied,
      reconnectToolbarVisible, fixedToolbarVisible, readyBeforeReplay, replayedCursorVisibleWithoutInput, answerAndCaretVisible, manualPositionPreserved, returnedToLiveFollow, preservesLaterInput, completionPreservesDraft, pastePreservesMovedDraft, prioritizesOffscreenCaret, followsAfterSubmission, replayHistoryPreserved,
      historyBefore, historyAfter, replayLiveOffset, rowHeight,
    }) });
  }
  run().catch(error => fetch("/result", { method: "POST", body: JSON.stringify({ error: error.message }) }));
`;

describe.skipIf(!browser)("task detail WebTTY in Chromium", () => {
  it("keeps fixed PTY input and session buttons reachable after shrinking the task viewport", async () => {
    const [xtermCss, consoleCss, compiled] = await Promise.all([
      readFile(XTERM_CSS_PATH), readFile("apps/web/src/styles.css"),
      esbuild.build({
        bundle: true, write: false, jsx: "automatic", platform: "browser", format: "esm",
        alias: { "@": path.resolve("apps/web/src") },
        stdin: { contents: checkLayout, loader: "tsx", resolveDir: path.resolve("apps/web") },
      }),
    ]);
    const script = compiled.outputFiles[0]!.text;
    const html = `<!doctype html><meta charset="utf-8">
      <link rel="stylesheet" href="/console.css"><link rel="stylesheet" href="/xterm.css">
      <style>
        #fixture { width: 1280px; padding: 220px 20px 45px; }
        #fixture .detail-panel { width: 440px; height: 100%; margin-left: auto; }
        #task-detail-panel-overview::after { content: ""; display: block; flex: 0 0 600px; }
      </style>
      <main id="fixture"></main>
      <script type="module" src="/fixture.js"></script>`;
    let releaseDockerOpen!: () => void;
    const dockerOpenReleased = new Promise<void>(resolve => { releaseDockerOpen = resolve; });
    let report!: (value: unknown) => void;
    const result = new Promise(resolve => { report = resolve; });
    const nativeTurn = "11000000-0000-4000-8000-000000000001";
    const approvedTurn = "22000000-0000-4000-8000-000000000002";
    let replaySocket: { send(data: string): void } | undefined;
    let dockerConfirmation: { send(data: string): void } | undefined;
    const profile = await mkdtemp(path.join(os.tmpdir(), "webtty-detail-chromium-"));
    const server = createServer((req, res) => {
      const screenshot = req.url?.match(/^\/capture\/([a-z-]+\.png)$/)?.[1];
      if (req.method === "POST" && screenshot) {
        let body = "";
        req.setEncoding("utf8").on("data", chunk => { body += chunk; }).on("end", () => {
          void captureConsoleVisual(profile, origin, "tasks", screenshot, JSON.parse(body)).then(
            () => res.writeHead(204).end(),
            error => res.writeHead(500).end(error instanceof Error ? error.message : String(error)),
          );
        });
        return;
      }
      switch (req.url) {
        case "/console.css": res.writeHead(200, { "Content-Type": "text/css" }).end(consoleCss); break;
        case "/xterm.css": res.writeHead(200, { "Content-Type": "text/css" }).end(xtermCss); break;
        case "/fixture.js": res.writeHead(200, { "Content-Type": "text/javascript" }).end(script); break;
        case "/api/tasks/generation/prompt-blocks/0":
          res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
            ordinal: 0, blockId: "task-statement", contentHash: "fixture-hash", content: "fixture retained prompt",
          }));
          break;
        case "/api/tasks/docker-source/session/open":
          void dockerOpenReleased.then(() => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
            taskId: "docker-session", session: { id: "fixture-docker-session", status: "OPEN", expiresAt: "2030-01-01T00:00:00Z" },
          })));
          break;
        case "/release-docker-open":
          releaseDockerOpen();
          res.writeHead(204).end();
          break;
        case "/confirm-docker-turn": {
          if (!dockerConfirmation) { res.writeHead(409).end(); break; }
          dockerConfirmation.send(JSON.stringify({ type: "confirmed-completed-turn", approvalId: approvedTurn }));
          res.writeHead(204).end();
          break;
        }
        case "/release-replay":
        case "/release-prompt":
        case "/finish-turn":
        case "/release-status-update":
        case "/finish-next-turn":
        case "/show-multiline-edit":
        case "/echo-up":
        case "/echo-down":
        case "/confirm-completion":
        case "/echo-paste":
        case "/echo-above":
        case "/finish-submitted-turn":
        case "/release-live-output": {
          if (!replaySocket) { res.writeHead(409).end(); break; }
          const footer = "\x1b[38;100Hmodel and cwd\x1b[39;100Hshortcut hints";
          const replayPackets: Record<string, string> = {
            "/release-replay": Array.from({ length: 80 }, (_, index) => `delayed replay ${index}\r\n`).join(""),
            "/release-prompt": "\x1b[40;100Hdelayed prompt> ",
            // The native completion redraw moves the caret up four rows
            // and leaves six rows of recent output above it.
            "/finish-turn": "\x1b[37;1H\x1b[J\x1b[31;100Hfresh answer\x1b[33;100HWorked for 1s" + footer + "\x1b[36;100Hfinished prompt> ",
            "/release-status-update": "\x1b7\x1b[34;100Hstatus updated\x1b8",
            "/finish-next-turn": "\x1b[35;1H\x1b[J\x1b[29;100Hsecond answer\x1b[31;100HWorked for 1s" + footer + "\x1b[34;100Hnext prompt> ",
            "/show-multiline-edit": "\x1b[33;100Hedit first row\x1b[36;100Hlater input line",
            "/echo-up": "\x1b[33;100Hmoved up",
            "/echo-down": "\x1b[33;100Hmoved down\x1b[36;116H",
            "/confirm-completion": "\x1b[33;100Hcompletion chosen",
            "/echo-paste": "\x1b[36;1H\x1b[J\x1b[38;100Hlater input line\x1b[39;100Hmodel and cwd\x1b[40;100Hshortcut hints" +
              "\x1b[33;100Hfirst pasted row\x1b[34;100Hsecond pasted row",
            "/echo-above": "\x1b[24;100Hearlier draft",
            "/finish-submitted-turn": "\x1b[29;1H\x1b[J\x1b[29;100Hsubmit answer\x1b[31;100HWorked for 1s" + footer + "\x1b[34;100Hnew prompt> ",
            "/release-live-output": "\x1b[40;1Hnew live output arrived\r\n",
          };
          const data = replayPackets[req.url]!;
          replaySocket.send(JSON.stringify({ type: "data", data }));
          res.writeHead(204).end();
          break;
        }
        case "/result": {
          let body = "";
          req.setEncoding("utf8").on("data", chunk => { body += chunk; }).on("end", () => {
            res.end();
            try { report(JSON.parse(body)); } catch { report({ error: "invalid fixture result" }); }
          });
          break;
        }
        default: res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(html); break;
      }
    });
    const sockets = new WebSocketServer({ server, path: "/api/tasks/fixture/session" });
    const packets: unknown[] = [];
    const dockerTurnPackets: unknown[] = [];
    const resizeRequests: boolean[] = [];
    const acknowledgedConnections = new Set<number>();
    const nativeGeometry: Array<{ cols: number; rows: number }> = [];
    let connectionCount = 0;
    sockets.on("connection", (socket: {
      protocol: string; on(event: "message", callback: (data: Buffer) => void): void;
      send(data: string): void; close(code: number, reason: string): void;
    }, request: { url?: string }) => {
      if (socket.protocol !== SESSION_TERMINAL_PROTOCOL) return;
      const connection = ++connectionCount;
      resizeRequests.push(Boolean(request.url?.includes("terminalResize=1")));
      if (connection === 2) { socket.close(1011, "Session attach failed"); return; }
      const resize = connection === 4 || connection === 5 || connection >= 8;
      socket.on("message", data => {
        const packet = JSON.parse(data.toString());
        if (resize && packet.type === "resize") {
          const { sequence, cols, rows } = packet;
          socket.send(JSON.stringify({ type: "resized", sequence, cols, rows }));
          acknowledgedConnections.add(connection);
          if (connection === 4) {
            const prompt = rows < (nativeGeometry[0]?.rows ?? rows) ? "native resized prompt>" : "native fixture prompt>";
            nativeGeometry.push({ cols, rows });
            socket.send(JSON.stringify({ type: "data", data: `\x1b[${rows};1H${prompt} ` }));
          }
        } else if (connection === 9 && packet.type === "select-completed-turn") {
          dockerTurnPackets.push(packet);
          socket.send(JSON.stringify({ type: "completed-turn", turnId: nativeTurn,
            preview: { text: "fixture input <em>literal</em>", answer: "fixture answer" } }));
        } else if (connection === 9 && packet.type === "confirm-completed-turn") {
          dockerTurnPackets.push(packet);
          dockerConfirmation = socket;
          socket.send(JSON.stringify({ type: "data", data: "\r\nfixture confirmation requested" }));
        } else packets.push(packet);
      });
      socket.send(JSON.stringify({
        type: "ready", resize: resize && Boolean(request.url?.includes("terminalResize=1")),
        ...(connection >= 8 ? { selectCompletedTurn: true } : {}),
        ...(connection >= 9 ? { confirmCompletedTurn: true } : {}),
      }));
      if (connection === 3 && !request.url?.includes("terminalResize")) { replaySocket = socket; return; }
      const past = Array.from({ length: 60 }, (_, index) => `previous ${index}\r\n`).join("");
      socket.send(JSON.stringify({ type: "data", data: past + "\x1b[40;100Hfixture prompt> " }));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No fixture socket");
    const origin = `http://127.0.0.1:${address.port}`;
    const child = spawn(browser!, ["--headless", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage",
      "--no-first-run", "--window-size=1360,1000", ...consoleVisualChromeArgs, `--user-data-dir=${profile}`, origin],
    { stdio: "ignore" });
    const browserClosed = once(child, "close");
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const observed = await Promise.race([
        result,
        browserClosed.then(([code]) => { throw new Error(`Chromium exited early (${code})`); }),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("No browser layout receipt")), 30_000); }),
      ]);
      console.log("Task detail WebTTY browser receipt", { ...(observed as object), resizeRequests, acknowledgedConnections: [...acknowledgedConnections] });
      expect(observed).toMatchObject({
        taskDetails: [720, 390, 320].map(width => ({ width, spacing: 10 })),
        dockerConsoleOpen: { taskId: "docker-session", detailRefreshes: 0 },
        observed: [720, 600].map(height => ({ height, overflow: "auto", promptReachable: true, focused: true })),
        axDetailRefreshes: 1, dockerDetailRefreshes: 1, fixedOnOpen: true, canConnect: true, canClose: true, historyPreserved: true, resumedAfterInput: true,
        overviewStartsAtTop: true, terminalVisibleAgain: true, overviewRestoresScroll: true,
        anotherTaskStartsAtTop: true, transcriptStartsAtTop: true, ordinaryTabRestoresScroll: true, dockerResizeConfirmed: true, dockerUsedGitLabLogin: true,
        legacyDockerHidesTurnSelection: true, dockerPreviewVisible: true, dockerWaitedForApproval: true,
        dockerReconnectedWithoutSelection: true, manualCommandReadOnly: true, copied: [`/ask approved-terminal-turn=${approvedTurn}\nfixture follow-up question`],
        reconnectToolbarVisible: true, fixedToolbarVisible: true, readyBeforeReplay: true,
        replayedCursorVisibleWithoutInput: true, answerAndCaretVisible: true, manualPositionPreserved: true, returnedToLiveFollow: true, preservesLaterInput: true, completionPreservesDraft: true, pastePreservesMovedDraft: true, prioritizesOffscreenCaret: true, followsAfterSubmission: true, replayHistoryPreserved: true,
      });
      expect(resizeRequests).toEqual([false, true, false, true, true, true, false, true, true, true]);
      expect([...acknowledgedConnections]).toEqual([4, 5, 8, 9, 10]);
      expect(dockerTurnPackets).toEqual([{ type: "select-completed-turn" }, { type: "confirm-completed-turn", turnId: nativeTurn }]);
      expect(nativeGeometry.length).toBeGreaterThan(1);
      expect(nativeGeometry.at(-1)?.cols).toBe(nativeGeometry[0]?.cols);
      expect(nativeGeometry.at(-1)!.rows).toBeLessThan(nativeGeometry[0]!.rows);
      expect(packets).toEqual([
        { type: "input", data: "\r" }, { type: "input", data: "\x1b[A" }, { type: "input", data: "\x1b[B" },
        { type: "input", data: "\x1b[A" }, { type: "input", data: "\r" }, { type: "input", data: "paste one\rpaste two" },
        { type: "input", data: "\x1b[A" },
        { type: "input", data: "\r" },
      ]);
      const { observed: [, short] } = observed as {
        observed: Array<{ cardWidth: number; cardHeight: number; frameHeight: number; detailScroll: number; frameScroll: number; horizontalScroll: number }>;
      };
      expect(short!.cardWidth).toBeGreaterThan(350);
      expect(short!.cardWidth).toBeLessThan(410);
      expect(short!.horizontalScroll).toBeGreaterThan(0);
      expect(short!.cardHeight).toBeGreaterThan(short!.frameHeight);
      expect(short!.frameHeight).toBeGreaterThanOrEqual(260);
      expect(short!.detailScroll).toBeGreaterThan(0);
    } finally {
      clearTimeout(timer);
      child.kill();
      await browserClosed.catch(() => {});
      for (const socket of sockets.clients) socket.terminate();
      sockets.close();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 35_000);
});
