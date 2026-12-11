import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";
import type { Task, TaskDetail } from "../apps/web/src/api.ts";
import { CliAttachDeadline, TerminalTab } from "../apps/web/src/components/TerminalTab.tsx";
import { formatTimestamp } from "../apps/web/src/components/shared.ts";

vi.mock("../apps/web/src/components/TerminalPanel.tsx", () => ({ TerminalPanel: () => null }));

const require = createRequire(import.meta.url);
const { createElement } = require("../apps/web/node_modules/react/index.js");
const { renderToStaticMarkup } = require("../apps/web/node_modules/react-dom/server.node.js");

function task(patch: Partial<Task> = {}): Task {
  return { id: "task", agent: "codex", status: "COMPLETED", project: { id: 1, path: "project" },
    createdAt: "2026-10-04T00:00:00Z", runnerExecution: { backend: "ax", phase: "exited", revision: 1,
      offsets: { stdout: 0, stderr: 0 }, exitCode: 0,
      execution: { task: { name: "saved-route", atespace: "test" }, executionId: "execution",
        requestHash: "a".repeat(64), requestPath: "/input/request.json", directory: "/execution" } },
    ...patch } as Task;
}

function detail(value: Task, session?: TaskDetail["session"]): TaskDetail {
  return { task: value, session, logs: [], auditEvents: [], skills: [] };
}

function render(selectedTask: Task, value: TaskDetail, currentUsername = "owner", connectAfterOpen = false): string {
  return renderToStaticMarkup(createElement(TerminalTab, {
    selectedTask, detail: value, currentUsername, connectAfterOpen, onSessionChange: async () => undefined,
  }));
}

const session = { id: "current-session", status: "OPEN" as const, expiresAt: "2030-01-01T00:00:00Z", gitlabUsername: "owner" };

describe("AX console task sessions", () => {
  it("uses the fresh detail task to expose the AX entry when the task list lags", () => {
    expect(render(task({ status: "RUNNING" }), detail(task()))).toContain("打开终端");
    expect(render(task(), detail(task({ status: "RUNNING" })))).not.toContain(">打开终端<");
  });

  it.each(["prepared", "running", "unconfirmed"] as const)("does not offer open for a %s execution", (phase) => {
    const value = task();
    value.runnerExecution = { ...value.runnerExecution!, phase };
    expect(render(value, detail(value))).not.toContain(">打开终端<");
  });

  it("offers no console action for a Docker task without a workspace hint", () => {
    const docker = task({ runnerExecution: undefined });
    const runningDocker = task({ status: "RUNNING", runnerExecution: undefined });
    expect(render(runningDocker, detail(runningDocker))).toContain("/session open");
    const html = render(docker, detail(docker, { ...session, status: "CLOSED" }));
    expect(html).toContain("/session open");
    expect(html).not.toContain(">打开终端<");
    expect(html).not.toContain(formatTimestamp(session.expiresAt));
    expect(html).not.toContain("过期");
  });

  it.each([
    { status: "SUPERSEDED" as const }, { status: "BLOCKED_AUTH" as const },
    { trigger: "SESSION_OPEN" as const }, { runOwner: "ax-retirement-owner" },
  ])("does not advertise an ineligible AX entry: %j", (patch) => {
    const value = task(patch);
    expect(render(value, detail(value))).not.toContain(">打开终端<");
  });

  it("shows continuation, attach tools, and reopen in their respective states", () => {
    const open = render(task(), detail(task(), session));
    expect(open).toContain("已有终端会话");
    expect(open).toContain("继续连接");
    expect(open).not.toContain("关闭会话");
    // The connected close control lives in TaskDetail's portal. The browser
    // fixture verifies the actual dock is visible, hit-testable and connected.
    const connected = render(task(), detail(task(), session), "owner", true);
    expect(connected).not.toContain("继续连接");
    expect(connected).toContain("生成 CLI / iTerm 令牌");
    expect(open).toContain(`会话最晚于 ${formatTimestamp(session.expiresAt)} 到期。GitLab 登录凭证可能更早到期。`);
    const closed = render(task(), detail(task(), { ...session, status: "CLOSED" }));
    expect(closed).toContain("会话已关闭");
    expect(closed).toContain(">打开终端<");
    expect(closed).not.toContain(formatTimestamp(session.expiresAt));
    expect(closed).not.toContain("过期");
  });

  it("asks for refresh when a still-open session passes its upper bound", () => {
    const html = render(task(), detail(task(), { ...session, expiresAt: "2000-01-01T00:00:00Z" }));
    expect(html).toContain("会话时限已到，请刷新确认状态。");
    expect(html).not.toContain("会话已关闭");
  });

  it("uses the generated CLI token’s own deadline and identifies single use", () => {
    const tokenTime = "2030-01-01T00:05:00Z";
    const html = renderToStaticMarkup(createElement(CliAttachDeadline, { expiresAt: tokenTime }));
    expect(html).toContain(`CLI 一次性接入令牌最晚于 ${formatTimestamp(tokenTime)} 到期，首次验证接入身份后即失效。`);
  });

  it("does not expose an old task's session while the next task detail is loading", () => {
    const html = render(task({ id: "next-task" }), detail(task(), session));
    expect(html).not.toContain("关闭会话");
    expect(html).not.toContain("@owner");
    expect(html).not.toContain("生成 CLI / iTerm 令牌");
  });

  it("shows ownership without attach or close controls for another user", () => {
    const html = render(task(), detail(task(), session), "other-user");
    expect(html).toContain("会话已由其他用户打开");
    expect(html).not.toContain(">继续连接<");
    expect(html).not.toContain(">打开终端<");
    expect(html).not.toContain("关闭会话");
    expect(html).not.toContain("生成 CLI / iTerm 令牌");
  });
});
