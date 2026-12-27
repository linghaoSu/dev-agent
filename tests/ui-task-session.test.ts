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
    createdAt: "2026-10-04T00:00:00Z", ...patch } as Task;
}

function detail(value: Task, session?: TaskDetail["session"]): TaskDetail {
  return { task: value, session, logs: [], auditEvents: [], skills: [] };
}

function render(selectedTask: Task, value: TaskDetail, currentUsername = "owner"): string {
  return renderToStaticMarkup(createElement(TerminalTab, {
    selectedTask, detail: value, currentUsername, onSessionChange: async () => undefined,
  }));
}

const session = { id: "current-session", status: "OPEN" as const, expiresAt: "2030-01-01T00:00:00Z", gitlabUsername: "owner" };

function terminalDetail(value: Task, session?: TaskDetail["session"]): TaskDetail {
  return { ...detail(value, session), sessionTerminalOpen: true };
}

describe("console task sessions", () => {
  it("shows session controls only with server confirmation for the selected task", () => {
    expect(render(task({ status: "RUNNING" }), terminalDetail(task()))).toContain(">开启会话<");
    expect(render(task(), detail(task()))).not.toContain(">开启会话<");
    expect(render(task(), terminalDetail(task({ id: "another" })))).not.toContain(">开启会话<");
  });

  it("does not suggest attaching another Runner to an unavailable native review", () => {
    for (const active of [undefined, { ...session, status: "CLOSED" as const }]) {
      const html = render(task(), { ...detail(task(), active), sessionTerminalOpen: false });
      expect(html).toContain("当前无法");
      expect(html).not.toContain("/session open");
    }
    expect(render(task(), detail(task({ id: "previous" })))).not.toContain("/session open");
  });

  it("keeps the existing slash-command flow without task terminal support", () => {
    const docker = task({ runnerExecution: undefined });
    const runningDocker = task({ status: "RUNNING", runnerExecution: undefined });
    expect(render(runningDocker, detail(runningDocker))).toContain("/session open");
    const html = render(docker, detail(docker, { ...session, status: "CLOSED" }));
    expect(html).toContain("/session open");
    expect(html).not.toContain("重新开启会话");
    expect(html).not.toContain(formatTimestamp(session.expiresAt));
    expect(html).not.toContain("过期");
  });

  it("offers close for the current open session and reopen after closing", () => {
    const open = render(task(), terminalDetail(task(), session));
    expect(open).toContain("关闭会话");
    expect(open).toContain(`会话最晚于 ${formatTimestamp(session.expiresAt)} 到期。GitLab 登录凭证可能更早到期。`);
    const closed = render(task(), terminalDetail(task(), { ...session, status: "CLOSED" }));
    expect(closed).toContain("重新开启会话");
    expect(closed).not.toContain(formatTimestamp(session.expiresAt));
    expect(closed).not.toContain("过期");
  });

  it("asks for refresh when a still-open session passes its upper bound", () => {
    const html = render(task(), terminalDetail(task(), { ...session, expiresAt: "2000-01-01T00:00:00Z" }));
    expect(html).toContain("会话时限已到，请刷新确认状态。");
    expect(html).not.toContain("会话已关闭");
    expect(html).not.toContain("生成 CLI / iTerm 令牌");
    expect(html).toContain("继续观察");
  });

  it("uses the generated CLI token’s own deadline and identifies single use", () => {
    const tokenTime = "2030-01-01T00:05:00Z";
    const html = renderToStaticMarkup(createElement(CliAttachDeadline, { expiresAt: tokenTime }));
    expect(html).toContain(`CLI 一次性接入令牌最晚于 ${formatTimestamp(tokenTime)} 到期，首次验证接入身份后即失效。`);
  });

  it("does not expose an old task's session while the next task detail is loading", () => {
    const html = render(task({ id: "next-task" }), terminalDetail(task(), session));
    expect(html).not.toContain("关闭会话");
    expect(html).not.toContain("@owner");
    expect(html).not.toContain("生成 CLI / iTerm 令牌");
  });

  it("does not expose recovery, CLI tokens, or close after an owner or capability change", () => {
    for (const html of [
      render(task(), terminalDetail(task(), session), "other-user"),
      render(task(), { ...detail(task(), session), sessionTerminalOpen: false }),
    ]) {
      expect(html).toContain("当前无法");
      expect(html).not.toContain("关闭会话");
      expect(html).not.toContain("生成 CLI / iTerm 令牌");
      expect(html).not.toContain("@owner");
    }
  });
});
