import { createRequire } from "node:module";
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { AuditTimeline } from "../apps/web/src/components/AuditTimeline.tsx";
import { extractedReviewComments } from "../apps/web/src/components/TaskSummary.tsx";
import type { AgentLog, AuditEvent } from "../apps/web/src/api.ts";

// Resolved from the web package so the hoisted and per-package layouts both work.
const require = createRequire(new URL("../apps/web/package.json", import.meta.url));
const { createElement } = require("react") as {
  createElement: (type: unknown, props: Record<string, unknown>) => unknown;
};
const { renderToStaticMarkup } = require("react-dom/server") as {
  renderToStaticMarkup: (element: unknown) => string;
};

const cssSource = readFileSync(new URL("../apps/web/src/styles.css", import.meta.url), "utf8");

function event(partial: Partial<AuditEvent> & Pick<AuditEvent, "action" | "result">): AuditEvent {
  return { id: `${partial.action}-${partial.result}`, source: "system", createdAt: "2026-09-11T06:02:13.000Z", ...partial };
}

describe("overview lifecycle timeline", () => {
  it("renders lifecycle events as sentences and operator actions as actor triples", () => {
    const html = renderToStaticMarkup(createElement(AuditTimeline, {
      events: [
        event({ action: "assign_review", result: "reserved", source: "gitlab", actor: { gitlabUserId: 1, username: "wangyu" }, detail: "收到 webhook：MR_ASSIGNED_REVIEW · a3f9c21" }),
        event({ action: "container_started", result: "ok", detail: "dkr-7f3a91c2 · sample-infra/cli/ci-agent @ a3f9c21" }),
        event({ action: "task_superseded", result: "SUPERSEDED", detail: "代次 2 · Superseded by newer merge request head" }),
        event({ action: "runner_auth_checked", result: "ok", detail: "codex 认证检查通过（2.1s）" }),
        event({ action: "phase_entered", result: "EXECUTING", detail: "/review --scope diff" }),
        event({ action: "runner_auth_checked", result: "failed", detail: "codex auth check 退出码 1（0.4s）" }),
      ],
    }));
    expect(html).toContain("<b>@wangyu</b> · 指派评审 · reserved · 收到 webhook：MR_ASSIGNED_REVIEW · a3f9c21");
    expect(html).toContain("拉起容器 <b>dkr-7f3a91c2 · sample-infra/cli/ci-agent @ a3f9c21</b>");
    expect(html).toContain("代次 2 · Superseded by newer merge request head，任务标记 <b>SUPERSEDED</b>");
    expect(html).toContain("codex 认证检查通过（2.1s）");
    expect(html).toContain("进入 <b>EXECUTING</b>：/review --scope diff");
    // Failure keeps the warning dot; milestones read as progress.
    expect(html.match(/class="warn"/g)?.length).toBe(1);
    expect(html.match(/class="ok"/g)?.length).toBe(4);
  });

  it("escapes server-written detail instead of rendering it as markup", () => {
    const html = renderToStaticMarkup(createElement(AuditTimeline, {
      events: [event({ action: "phase_entered", result: "PREPARING", detail: "<img src=x onerror=alert(1)>" })],
    }));
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img");
  });

  it("styles the extracted-comments block", () => {
    expect(cssSource).toMatch(/\.extracted-comments li \{/);
  });
});

describe("extractedReviewComments", () => {
  const log = (message: string, timestamp: string): AgentLog =>
    ({ id: timestamp, taskId: "t", stream: "stdout", message, timestamp }) as AgentLog;

  it("returns the findings of the latest review payload in the log", () => {
    const early = JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify({ changeSummary: "v1", comments: [{ body: "old", severity: "low" }] }) } });
    const late = JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify({ changeSummary: "v2", comments: [{ body: "token 过期未处理", severity: "high", path: "apps/server/src/auth.ts", line: 42 }] }) } });
    const comments = extractedReviewComments([
      log(early, "2026-09-11T06:03:00.000Z"),
      log(late, "2026-09-11T06:05:00.000Z"),
    ], true);
    expect(comments).toEqual([{ body: "token 过期未处理", severity: "high", path: "apps/server/src/auth.ts", line: 42 }]);
  });

  it("honours a later payload that withdraws every finding", () => {
    const findings = JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify({ changeSummary: "v1", comments: [{ body: "old", severity: "low" }] }) } });
    const clean = JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify({ changeSummary: "clean", comments: [] }) } });
    expect(extractedReviewComments([
      log(findings, "2026-09-11T06:03:00.000Z"),
      log(clean, "2026-09-11T06:05:00.000Z"),
    ], true)).toEqual([]);
  });

  it("extracts findings when an agent prefixes the final payload with prose", () => {
    const message = [
      "Review complete.",
      JSON.stringify({ changeSummary: "v1", comments: [{ body: "需补充校验", severity: "medium" }] }),
    ].join("\n");
    const completed = JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: message } });

    expect(extractedReviewComments([
      log(completed, "2026-09-11T06:03:00.000Z"),
    ], true)).toEqual([{ body: "需补充校验", severity: "medium" }]);
  });

  it("is empty while the agent has only produced prose", () => {
    const prose = JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "reviewing hunk 12/17" } });
    expect(extractedReviewComments([log(prose, "2026-09-11T06:03:00.000Z")], true)).toEqual([]);
  });
});
