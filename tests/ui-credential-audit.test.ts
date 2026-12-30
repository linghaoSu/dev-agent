import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiError, fetchCredentialAudit, fetchCredentialUsage, type AuditEvent } from "../apps/web/src/api.ts";
import { CredentialUsageDetails } from "../apps/web/src/components/credentials/CredentialUsagePanel.tsx";
import {
  AUDIT_PAGE_SIZE,
  CredentialAuditPanel,
  UNATTRIBUTED_NOTE,
  UNBOUND_NOTE,
  nextPageOptions,
  taskPath,
} from "../apps/web/src/components/credentials/CredentialAuditDrawer.tsx";

const require = createRequire(import.meta.url);
const { createElement } = require("../apps/web/node_modules/react/index.js") as {
  createElement: (type: unknown, props?: Record<string, unknown> | null) => unknown;
};
const { renderToStaticMarkup } = require("../apps/web/node_modules/react-dom/server.node.js") as {
  renderToStaticMarkup: (element: unknown) => string;
};

const drawerSource = readFileSync(
  new URL("../apps/web/src/components/credentials/CredentialAuditDrawer.tsx", import.meta.url),
  "utf8",
);

afterEach(() => {
  vi.unstubAllGlobals();
});

function panel(props: Record<string, unknown>): string {
  return renderToStaticMarkup(createElement(CredentialAuditPanel, {
    events: [],
    state: "loaded",
    hasMore: false,
    loadingMore: false,
    onLoadMore: () => {},
    onSelectTask: () => {},
    ...props,
  }));
}

const usedEvent: AuditEvent = {
  id: "a1",
  action: "credential_used",
  source: "system",
  result: JSON.stringify({ origin: "container_label" }),
  taskId: "task-9",
  credentialId: "cred-1",
  createdAt: "2026-01-01T00:00:00.000Z",
};

describe("CredentialAuditPanel", () => {
  it("shows the loading state before the first page arrives, then the timeline", () => {
    expect(panel({ state: "loading" })).toContain("加载中…");
    const loaded = panel({ events: [usedEvent] });
    expect(loaded).toContain("使用凭证");
    expect(loaded).not.toContain("暂无记录");
  });

  /**
   * The note is the whole answer to "my credential was never used, why is this
   * list empty" — so it must be there whether or not the list has rows.
   */
  it("always renders the unattributed-denial note, empty list or not", () => {
    expect(panel({})).toContain(UNATTRIBUTED_NOTE);
    expect(panel({ events: [usedEvent] })).toContain(UNATTRIBUTED_NOTE);
    expect(panel({})).toContain("暂无记录");
  });

  it("tells an unbound credential's owner why nothing was ever recorded", () => {
    expect(panel({ bindingCount: 0 })).toContain(UNBOUND_NOTE);
    expect(panel({ bindingCount: 2 })).not.toContain(UNBOUND_NOTE);
    // A credential whose binding count was not supplied must not be accused.
    expect(panel({})).not.toContain(UNBOUND_NOTE);
  });

  it("renders the error text instead of an empty list when the request failed", () => {
    const html = panel({ state: "error", error: "加载使用历史失败" });
    expect(html).toContain("加载使用历史失败");
    expect(html).not.toContain("暂无记录");
  });

  /**
   * A failed 「加载更多」 keeps the rows already fetched, so it never reaches the
   * "error" state; if the error row hung off that state the list would simply
   * stop with no signal and read as "no more records".
   */
  it("still renders the error when a later page failed on top of a loaded list", () => {
    const html = panel({ events: [usedEvent], state: "loaded", error: "网络错误", hasMore: true });
    expect(html).toContain("网络错误");
    expect(html).toContain("使用凭证");
    expect(html).toContain("加载更多");
  });

  it("offers 加载更多 only while a further page exists", () => {    expect(panel({ events: [usedEvent], hasMore: true })).toContain("加载更多");
    expect(panel({ events: [usedEvent], hasMore: false })).not.toContain("加载更多");
  });
});

describe("credential usage", () => {
  it("counts a shared task once, shows each actor's tokens and keeps retired tasks out of links", () => {
    const row = {
      taskId: "task 9", projectPath: "studio/example", reference: "!42", title: "Filtering",
      retained: true, lastUsedAt: "2026-01-01T01:02:00Z", actorUsername: "alice", totalTokens: 1234,
    };
    const html = renderToStaticMarkup(createElement(CredentialUsageDetails, {
      taskPath,
      report: {
        from: "2026-01-01", to: "2026-01-01", totalTokens: 1254, unallocatedTaskCount: 1,
        tasks: [{ ...row, planQuestionTokens: 1100 },
          { ...row, actorUsername: null, actorGitlabUserId: 9, totalTokens: 14, planQuestionTokens: 0 },
          { ...row, taskId: "retired", retained: false, actorUsername: null, totalTokens: 6 }],
      },
    }));
    for (const text of ["2 个任务", "@alice", "GitLab ID 9", "1,234", "1,254", "!42 Filtering", "未知使用人",
      "任务详情已清理", "用量无法分摊", 'href="/tasks?task=task%209"', 'target="_blank"']) {
      expect(html).toContain(text);
    }
    expect(html.match(/含「问一问」[\d,]+/g)).toEqual(["含「问一问」1,100"]);
    expect(html).toContain("「问一问」按提问人统计");
    expect(html).toContain("未上报 token 时，可到「操作记录」查看使用人和任务");
    expect(html).toContain("<b>1,234</b>");
    expect(html).not.toContain('href="/tasks?task=retired"');
  });

  it("separates two GitLab IDs asking about the same plan under a reused username", () => {
    const html = renderToStaticMarkup(createElement(CredentialUsageDetails, {
      taskPath,
      report: {
        from: "2026-01-01", to: "2026-01-01", totalTokens: 30, unallocatedTaskCount: 0,
        tasks: [{ id: 11, tokens: 10 }, { id: 22, tokens: 20 }].map(({ id, tokens }) => ({
          taskId: "plan", projectPath: "studio/example", retained: true, lastUsedAt: "2026-01-01T01:02:00Z",
          actorUsername: "alice", actorGitlabUserId: id, totalTokens: tokens, planQuestionTokens: tokens,
        })),
      },
    }));
    expect(html.match(/@alice \(ID 11\)/g)).toHaveLength(2);
    expect(html.match(/@alice \(ID 22\)/g)).toHaveLength(2);
    expect(html).toContain("<b>20</b>");
    expect(html).toContain("<b>10</b>");
    expect(html).not.toContain("2 个任务");
  });

  it("uses the server's default dates and reports errors instead of empty usage", async () => {
    const fetcher = vi.fn(async () => Response.json({ error: "unavailable" }, { status: 503 }));
    vi.stubGlobal("fetch", fetcher);
    await expect(fetchCredentialUsage("a/b")).rejects.toBeInstanceOf(ApiError);
    expect(fetcher).toHaveBeenCalledWith("/api/credentials/a%2Fb/usage", expect.anything());
  });
});

describe("credential audit paging", () => {
  it("replays the first page's window on the follow-up request", () => {
    const options = nextPageOptions({
      nextCursor: { before: "2026-01-01T00:00:00.000Z", beforeId: "a1" },
      window: { from: "2025-12-01T00:00:00.000Z", to: "2026-01-05T00:00:00.000Z" },
    });
    expect(options).toEqual({
      limit: AUDIT_PAGE_SIZE,
      cursor: { before: "2026-01-01T00:00:00.000Z", beforeId: "a1" },
      from: "2025-12-01T00:00:00.000Z",
      to: "2026-01-05T00:00:00.000Z",
    });
  });

  it("has nothing to request once the server stopped offering a cursor", () => {
    expect(nextPageOptions({ window: { from: "2025-12-01T00:00:00.000Z" } })).toBeUndefined();
  });

  it("sends the cursor and window through to the query string", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string) => {
      urls.push(String(input));
      return new Response(JSON.stringify({ events: [], window: {} }), { status: 200 });
    }));

    await fetchCredentialAudit("cred-1", {
      limit: 100,
      cursor: { before: "2026-01-01T00:00:00.000Z", beforeId: "a1" },
      from: "2025-12-01T00:00:00.000Z",
    });

    const url = urls[0] ?? "";
    expect(url).toContain("/api/credentials/cred-1/audit?");
    expect(url).toContain("limit=100");
    expect(url).toContain("beforeId=a1");
    expect(url).toContain(`from=${encodeURIComponent("2025-12-01T00:00:00.000Z")}`);
  });

  it("raises a coded error the caller can route to the re-login path", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response(JSON.stringify({ error: "GitLab authentication required", code: "unauthorized" }), { status: 401 })));

    await expect(fetchCredentialAudit("cred-1")).rejects.toBeInstanceOf(ApiError);
  });
});

describe("CredentialAuditDrawer wiring", () => {
  it("navigates to the task within the SPA rather than reloading the page", () => {
    expect(taskPath("task 9")).toBe("/tasks?task=task%209");
    expect(drawerSource).toContain("useNavigate");
    // A full reload would throw away the rest of the settings page's state.
    expect(drawerSource).not.toContain("location.assign");
    expect(drawerSource).not.toContain("location.href");
  });

  it("closes the drawer before navigating, so the dialog cannot outlive the route", () => {
    expect(drawerSource).toMatch(/onClose\(\);\s*\n\s*\/\/[\s\S]*?navigate\(taskPath/);
  });

  it("hands a 401 to onUnauthorized on both the first page and 加载更多", () => {
    expect(drawerSource.match(/onUnauthorized\?\.\(caught\)/g)).toHaveLength(2);
  });
});
