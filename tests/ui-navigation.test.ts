import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";

import { describe, expect, it } from "vitest";

import { RawLogStream, TranscriptStream } from "../apps/web/src/App.tsx";

const require = createRequire(import.meta.url);
const { createElement } = require("../apps/web/node_modules/react/index.js") as {
  createElement: (type: unknown, props: Record<string, unknown>) => unknown;
};
const { renderToStaticMarkup } = require("../apps/web/node_modules/react-dom/server.node.js") as {
  renderToStaticMarkup: (element: unknown) => string;
};

const appSource = webSourceFiles(new URL("../apps/web/src/", import.meta.url))
  .map((fileUrl) => readFileSync(fileUrl, "utf8"))
  .join("\n");
const appComponentSource = readFileSync(new URL("../apps/web/src/App.tsx", import.meta.url), "utf8");
const taskQueueSource = readFileSync(new URL("../apps/web/src/use-task-groups.ts", import.meta.url), "utf8");
const cssSource = readFileSync(new URL("../apps/web/src/styles.css", import.meta.url), "utf8");

describe("global documentation navigation", () => {
  it("opens the runtime documentation URL as an accessible external link", () => {
    const docsLink = appComponentSource.slice(
      appComponentSource.indexOf("aria-label={docsLabel}"),
      appComponentSource.indexOf('<button className="icon-button" onClick={() => void refreshAll()}'),
    );
    expect(appComponentSource).toContain('en ? "Documentation (opens in a new tab)" : "文档（在新标签页打开）"');
    expect(docsLink).toContain("title={docsLabel}");
    expect(docsLink).toContain('className="text-button topbar-docs"');
    expect(docsLink).toMatch(/>\s*\{pages\.docs\}\s*<ExternalLink aria-hidden="true" size=\{12\}/);
    expect(appComponentSource).toContain('href={auth.docsUrl}');
    expect(appComponentSource).toContain('target="_blank"');
    expect(docsLink).toContain('rel="noopener noreferrer"');
    expect(appComponentSource).not.toContain('path={auth.docsUrl}');
    expect(appComponentSource).not.toContain("github.com");
  });
});

describe("task detail transcript navigation", () => {
  it("renders a transcript-first task detail surface while keeping raw logs reachable", () => {
    expect(appSource).toMatch(/TranscriptPanel|AgentTranscript/);
    expect(appSource).toContain("运行过程");
    expect(appSource).toContain("原始日志");
    expect(appSource).toContain('aria-label="运行过程视图"');
    expect(appSource).toContain('aria-pressed={activeLogView === "transcript"}');
    expect(appSource).toContain('aria-pressed={activeLogView === "raw"}');
    expect(appSource).toContain("useAutoFollowScroll");
    expect(appSource).toContain("data-following={autoFollow ? String(scroll.following) : undefined}");
    expect(appSource).not.toContain("items.slice(-80)");
    expect(appSource).not.toContain("logs.slice(-80)");
    expect(appSource).not.toContain("trimLine(log.message)");
  });

  it("has stable transcript classes for desktop and mobile visual QA", () => {
    // The transcript rows themselves are styled with Tailwind utilities now,
    // so only the scroll containers and the a11y helper remain in styles.css.
    expect(cssSource).toContain(".transcript-stream");
    expect(cssSource).toContain(".log-stream");
    expect(cssSource).toContain(".visually-hidden");
    expect(cssSource).toContain("align-items: stretch");
    expect(cssSource).toContain("flex: 1");
    expect(cssSource).toContain("overflow-wrap: anywhere");
    expect(cssSource).toContain("white-space: pre-wrap");
  });

  /**
   * Behavioural, not source-text: the transcript now renders through the
   * vendored AI Elements components, so asserting on specific JSX strings
   * pinned markup that is expected to change. What must hold is that long
   * output stays fully present and readable, and that a command's outcome is
   * visible without interaction.
   */
  it("keeps full command output present and shows the exit status without a click", () => {
    const output = Array.from({ length: 200 }, (_, index) => `line ${index}`).join("\n");
    const html = renderToStaticMarkup(createElement(TranscriptStream, {
      items: [
        { kind: "command", command: "pnpm test", exitCode: 1, output, status: "failed", timestamp: "2026-05-27T00:00:00.000Z" },
      ],
    }));

    // Nothing is truncated away: the whole log is in the DOM, height-capped
    // and scrollable rather than clipped.
    expect(html).toContain("line 0");
    expect(html).toContain("line 199");
    expect(html).toContain("overflow-auto");
    // The outcome is on screen, not behind a disclosure.
    expect(html).toContain("exit 1");
  });

  it("keeps raw fallback rows readable rather than collapsing them to one line", () => {
    const html = renderToStaticMarkup(createElement(TranscriptStream, {
      items: [
        { kind: "raw", message: "a\nb", reason: "plain_text", stream: "stdout", timestamp: "2026-05-27T00:00:00.000Z" },
      ],
    }));

    expect(html).toContain("whitespace-pre-wrap");
    expect(html).toContain("a\nb");
  });

  it("keeps raw log rows untruncated in the raw log view", () => {
    const rawLogPreRule = cssBlock(".log-line pre");
    const message = Array.from({ length: 200 }, (_, index) => `完整日志 line ${index}`).join("\n");
    const html = renderToStaticMarkup(createElement(RawLogStream, {
      logs: [{ id: "raw-1", taskId: "task-1", stream: "stdout", timestamp: "2026-05-27T00:00:00.000Z",
        message: `\u001b[32m${message}\u001b[0m` }],
    }));

    expect(html).toContain(`<pre><code>${message}</code></pre>`);
    expect(html).not.toContain("\u001b");
    expect(cssSource).toContain(".log-line pre");
    expect(rawLogPreRule).not.toContain("text-overflow: ellipsis");
    expect(rawLogPreRule).not.toContain("white-space: nowrap");
  });

  it("exposes a guarded manual task rerun action in task detail", () => {
    expect(appSource).toContain("rerunTask");
    expect(appSource).toContain("重跑");
    expect(appSource).toContain("触发中");
    expect(appSource).toContain("canRerunTask");
    expect(appSource).toContain("onRerunTask");
    expect(cssSource).toContain(".text-button:disabled");
  });

  it("routes the project catalog and preserves profile deep links", () => {
    expect(appComponentSource).toContain('to: "/projects"');
    expect(appComponentSource).toContain('path="/projects" element={<ProjectsView key={auth.user?.id} />}');
    expect(appComponentSource).toContain('path="/profile/*" element={<ProjectProfileView');
  });

  it("exposes pending approvals and system settings navigation", () => {
    expect(appSource).toContain('"approvals"');
    expect(appSource).toContain("待审批");
    expect(appSource).toContain("ApprovalsView");
    expect(appSource).toContain("fetchApprovals");
    expect(appSource).toContain("Plannotator");
    expect(appSource).toContain("计划归档");
    expect(appSource).toContain("archiveApproval");
    expect(appSource).toContain("归档不会审批或发送反馈");
    expect(appSource).toContain("Plannotator 将不再恢复");
    expect(appSource).toContain("archiveDisabled={archivingId !== null}");
    expect(appSource).toContain("GitLab 目标");
    expect(appSource).toContain("系统管理");
    expect(appComponentSource).toContain('to="/settings/system"');
    expect(appSource).toContain('to="/projects/manage">管理项目与群组');
    expect(appComponentSource).toContain('to="/settings/personal#preferences"');
    expect(appComponentSource).toContain('to="/settings/credentials"');
    expect(appComponentSource).not.toContain("nav-settings-sub");
    expect(cssSource).toContain(".approvals-view");
    expect(cssSource).toContain(".approval-card");
  });

  it("exposes the token dashboard as a router view with polling", () => {
    expect(appSource).toContain('"dashboard"');
    expect(appSource).toContain("Token 消耗");
    expect(appSource).toContain("TokenUsageDashboardView");
    expect(appSource).toContain("fetchTokenUsageDashboard");
    expect(appComponentSource).toContain('path="/dashboard"');
    expect(appComponentSource).toContain('viewFromPath');
    expect(cssSource).toContain(".token-dashboard");
    expect(cssSource).toContain(".token-stack");
  });

  it("keeps approval notification settings local to the browser", () => {
    expect(appSource).toContain("APPROVAL_NOTIFICATION_KEY");
    expect(appSource).toContain("localStorage.getItem(APPROVAL_NOTIFICATION_KEY)");
    expect(appSource).toContain("localStorage.setItem(APPROVAL_NOTIFICATION_KEY");
    expect(appSource).toContain("Notification.requestPermission");
    expect(appSource).toContain("new Notification");
    expect(appSource).toContain("审批浏览器通知");
    expect(appSource).not.toContain("saveApprovalNotifications");
  });

  it("returns to login and stops polling when an API request loses authentication", () => {
    expect(appSource).toContain("loadError instanceof ApiError");
    expect(appSource).toContain("loadError.status !== 401");
    expect(appSource).toContain("setAuth(null)");
    // The grouped queue lives in its own hook; the 401 handler resets it.
    expect(appSource).toContain("resetQueueRef.current()");
    expect(appSource).toContain("setApprovals([])");
    expect(appSource).toContain("setDetail(null)");
    expect(appSource).toContain("enabled: Boolean(auth)");
    expect(appSource).toContain("enabled: Boolean(auth && selectedId");
  });

  it("refreshes active approvals sooner than background lists and active tasks every five seconds", () => {
    // Approvals and the dashboard poll from App; the task queue's head page
    // polls from its hook (docs/design/task-list-grouping.md).
    expect(appComponentSource).toContain('intervalMs: activeView === "approvals" ||');
    expect(appComponentSource).toContain("intervalMs: 60_000");
    expect(taskQueueSource).toContain("intervalMs: 60_000, load: loadHead");
    expect(appComponentSource).toContain("intervalMs: 5_000");
    expect(appComponentSource).toContain("!visibleDetail || !isTaskDetailStable(visibleDetail.task)");
    expect(appComponentSource).toContain("refreshTasks(),");
    expect(appComponentSource).toContain("refreshApprovals(),");
    expect(appComponentSource).toContain("refreshDetail(),");
  });

  it("ignores stale manual detail refresh responses after the selected task changes", () => {
    expect(appComponentSource).toContain("const taskId = selectedId;");
    expect(appComponentSource).toMatch(/if \(selectedIdRef\.current === taskId\) \{\s*setDetail\(next\);\s*return next;/);
    expect(appComponentSource).toContain("if (handleUnauthorized(loadError) || handleMissingTask(loadError, taskId) || selectedIdRef.current !== taskId) return;");
  });

  it("clears stale detail immediately when the selected task changes", () => {
    // The terminal tab drops a stale attach token whenever the task or session
    // identity changes; the AX console also keys it on the logged-in user.
    expect(appSource).toContain("JSON.stringify([selectedTask.id, session?.id, session?.status, currentUsername])");
    expect(appSource).toContain("}, [identity]);");
    expect(appSource).toMatch(/useEffect\(\(\) => \{\s*setDetail\(null\);\s*setDetailError\(null\);\s*\}, \[selectedId\]\)/);
  });

  it("resolves bare /settings to a sub-page instead of an empty outlet", () => {
    const block = appComponentSource.slice(
      appComponentSource.indexOf('path="/settings"'),
      appComponentSource.indexOf('<Route path="*" element={<Navigate to={{ pathname: "/tasks"'),
    );
    expect(block).toContain('<Route path="personal"');
    // A wildcard child does not match an empty remainder, so /settings itself
    // needs an index route; without it the layout renders with a blank body and
    // every old bookmark lands on it.
    expect(block).toMatch(/<Route\s+index\s+element=\{<Navigate to=\{\{ pathname: "\/settings\/personal"/);
    // The wildcard stays for unknown sub-paths; the two cover different inputs.
    expect(block).toMatch(/path="\*"\s+element=\{<Navigate to=\{\{ pathname: "\/settings\/personal"/);
  });
});

function cssBlock(selector: string): string {
  const start = cssSource.indexOf(`${selector} {`);
  expect(start).toBeGreaterThanOrEqual(0);
  const end = cssSource.indexOf("}", start);
  expect(end).toBeGreaterThan(start);
  return cssSource.slice(start, end + 1);
}

function webSourceFiles(directory: URL): URL[] {
  return readdirSync(directory, { withFileTypes: true })
    .flatMap((entry) => {
      const entryUrl = new URL(entry.name, directory);
      if (entry.isDirectory()) {
        return webSourceFiles(new URL(`${entry.name}/`, directory));
      }
      return /\.tsx?$/.test(entry.name) ? [entryUrl] : [];
    })
    .sort((left, right) => left.href.localeCompare(right.href));
}
