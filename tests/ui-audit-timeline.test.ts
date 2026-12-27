import { createRequire } from "node:module";

import { describe, expect, it } from "vitest";

import { AuditTimeline } from "../apps/web/src/components/AuditTimeline.tsx";
import type { AuditEvent } from "../apps/web/src/api.ts";

const require = createRequire(import.meta.url);
const { createElement } = require("../apps/web/node_modules/react/index.js") as {
  createElement: (type: unknown, props: Record<string, unknown>) => unknown;
};
const { renderToStaticMarkup } = require("../apps/web/node_modules/react-dom/server.node.js") as {
  renderToStaticMarkup: (element: unknown) => string;
};

function render(events: AuditEvent[], onSelectTask?: (taskId: string) => void): string {
  return renderToStaticMarkup(createElement(AuditTimeline, {
    events,
    ...(onSelectTask ? { onSelectTask } : {}),
  }));
}

function event(patch: Partial<AuditEvent>): AuditEvent {
  return {
    id: "a1",
    action: "approve",
    source: "console",
    result: "success",
    createdAt: "2026-01-01T00:00:00.000Z",
    ...patch,
  };
}

describe("AuditTimeline", () => {
  it("distinguishes temporary token revocation from deleting an account credential", () => {
    const actor = { username: "alice" };
    const html = render([
      event({ id: "task", actor, action: "task_token_revoke", taskId: "one", result: "ok", detail: "25" }),
      event({ id: "account", actor, action: "task_token_revoke", credentialId: "two", result: "failed" }),
      event({ id: "delete", actor, action: "credential_delete", credentialId: "two", result: "apikey:codex" }),
    ]);
    expect(html).toContain("@alice");
    expect(html).toContain("本任务的临时令牌 · 已撤销 25 个");
    expect(html).toContain("该凭证签发的临时任务令牌 · 撤销未确认");
    expect(html).toContain("删除账号凭证");
    expect(html).toContain('class="warn"');
  });
  /**
   * The credential writers store `result` as a JSON object, so without a
   * dedicated branch the timeline would print the serialized payload verbatim.
   */
  it("renders the reason of a credential_denied event instead of its JSON", () => {
    const html = render([event({
      action: "credential_denied",
      source: "system",
      result: JSON.stringify({ mode: "enforce", reason: "no_binding", retryable: false, via: "pre-resolve" }),
    })]);

    expect(html).toContain("拒绝凭证");
    expect(html).toContain("没有可用的凭证绑定");
    expect(html).not.toContain("no_binding");
    expect(html).not.toContain("pre-resolve");
  });

  it("renders the disabledReason of a credential_disabled event", () => {
    const html = render([event({
      action: "credential_disabled",
      source: "system",
      result: JSON.stringify({ via: "owner-sweep", disabledReason: "owner_deleted", ownerGitlabUserId: 7 }),
    })]);

    expect(html).toContain("停用凭证");
    expect(html).toContain("所有者已注销");
    expect(html).not.toContain("owner-sweep");
  });

  it("renders the hit layer of a credential_used event", () => {
    const html = render([event({
      action: "credential_used",
      source: "system",
      result: JSON.stringify({ mode: "enforce", source: "project", ownerUsername: "alice", agent: "codex" }),
    })]);

    expect(html).toContain("使用凭证");
    expect(html).toContain("来源 project");
    expect(html).not.toContain("alice");
  });

  /**
   * 失效器写的 result 一个 reason/disabledReason/source 都没有，会落到
   * `RESULT_LABELS[result] ?? result` 把整段 JSON 打进时间线；而这条审计是运维
   * 发现「有容器没停掉」的唯一渠道。
   */
  it("summarizes a credential_containers_invalidated event and tones it as a warning", () => {
    const html = render([event({
      action: "credential_containers_invalidated",
      source: "system",
      result: JSON.stringify({
        via: "credential-container-invalidation",
        trigger: "unbind",
        lifecycles: 3,
        stopped: 2,
        stopFailures: 1,
        cancelFailures: 0,
      }),
    })]);

    expect(html).toContain("失效凭证容器");
    expect(html).toContain("因解绑停止 2 个容器，1 个失败");
    expect(html).not.toContain("credential-container-invalidation");
    expect(html).toContain('class="warn"');
  });

  /**
   * P3-4：路由阶段的三个原因来自 credential-gate.ts，不在解析层联合里，但同样
   * 经这张表渲染。copilot_unreachable 的文案不得表述为「失效/吊销」——那会把
   * 运维引向删凭证重连这条错误处置。
   */
  it("renders the three route-stage reasons in Chinese, unreachable without 失效/吊销", () => {
    for (const [reason, label] of [
      ["proxy_unavailable", "Copilot 代理不可用"],
      ["copilot_token_invalid", "Copilot 令牌已失效"],
      ["copilot_unreachable", "暂时无法连接 GitHub Copilot"],
    ] as const) {
      const html = render([event({
        action: "credential_denied",
        result: JSON.stringify({ mode: "enforce", reason, retryable: reason === "copilot_unreachable", via: "copilot_route" }),
      })]);

      expect(html, reason).toContain(label);
      expect(html, reason).not.toContain(reason);
      expect(html, reason).not.toContain("copilot_route");
    }
    const unreachable = render([event({
      action: "credential_denied",
      result: JSON.stringify({ reason: "copilot_unreachable" }),
    })]);
    expect(unreachable).not.toContain("吊销");
  });

  // A future reason code must still print something, not blank the row.
  it("falls back to the raw reason code when it has no Chinese label", () => {
    const html = render([event({
      action: "credential_denied",
      result: JSON.stringify({ reason: "some_future_reason" }),
    })]);

    expect(html).toContain("some_future_reason");
  });

  it("leaves non-credential events on the plain word mapping", () => {
    expect(render([event({ action: "approve", result: "success" })])).toContain("成功");
    expect(render([event({ action: "credential_verify", result: "failure" })])).toContain("失败");
  });

  it("tones denied and disabled rows as warnings despite the object result", () => {
    const html = render([
      event({ id: "a1", action: "credential_denied", result: JSON.stringify({ reason: "no_binding" }) }),
      event({ id: "a2", action: "credential_disabled", result: JSON.stringify({ disabledReason: "owner_blocked" }) }),
    ]);

    expect(html.match(/class="warn"/g)).toHaveLength(2);
  });

  /**
   * `injectionCause` is a separate vocabulary from `reason`
   * (MissingCredentialInjectionCause vs CredentialDeniedReason); without its own
   * lookup the row would print the raw enum.
   */
  it("renders the Chinese label of an injectionCause", () => {
    const html = render([event({
      action: "credential_denied",
      result: JSON.stringify({ injectionCause: "root-host-unset", mode: "enforce" }),
    })]);

    expect(html).toContain("未配置 CREDENTIALS_ROOT_HOST");
    expect(html).not.toContain("root-host-unset");
  });

  it("labels the proxy audit closure's credential_unusable reason", () => {
    expect(render([event({
      action: "credential_denied",
      result: JSON.stringify({ reason: "credential_unusable" }),
    })])).toContain("代理凭证不可用");
  });

  /**
   * The task detail view is already showing the task, so it passes no handler
   * and must keep rendering exactly as before.
   */
  it("offers 查看任务 only when a handler and a taskId are both present", () => {
    const withTask = event({ taskId: "task-9" });
    expect(render([withTask], () => {})).toContain("查看任务");
    expect(render([withTask])).not.toContain("查看任务");
    expect(render([event({})], () => {})).not.toContain("查看任务");
  });
});
