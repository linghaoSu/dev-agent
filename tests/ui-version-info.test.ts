import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiError, fetchSystemVersionInfo, type SystemVersionInfo } from "../apps/web/src/api.ts";
import { VersionInfoSection, versionInfoRows, versionInfoText, webBuildCommit } from "../apps/web/src/components/VersionInfoSection.tsx";

/**
 * 系统设置 · 版本信息 (consolidation-plan-2026-11 exception, 内核 · 设置): only what the server
 * actually read is shown, and 复制全部 carries full values for pasting into an issue.
 */
// React from the web workspace, as the other ui-* suites load it (no hoisting assumptions).
const require = createRequire(import.meta.url);
const { createElement } = require("../apps/web/node_modules/react/index.js") as {
  createElement: (type: unknown, props?: Record<string, unknown> | null) => unknown;
};
const { renderToStaticMarkup } = require("../apps/web/node_modules/react-dom/server.node.js") as {
  renderToStaticMarkup: (element: unknown) => string;
};

afterEach(() => vi.restoreAllMocks());

const COMMIT = "0123456789abcdef0123456789abcdef01234567";

function info(overrides: Partial<SystemVersionInfo> = {}): SystemVersionInfo {
  return {
    server: { commit: COMMIT, builtAt: "2026-11-24T01:00:00Z", node: "v22.11.0", startedAt: "2026-11-24T02:00:00Z" },
    backend: "docker",
    database: { appliedCount: 82, latestApplied: "20261120100000_project_task_groups", latestBundled: "20261120100000_project_task_groups" },
    runners: (["codex", "claude", "opencode"] as const).map((agent) => ({
      agent,
      image: "registry/runner:0123456",
      imageId: "sha256:feedfacecafebeef0000",
      cliVersion: `${agent}-1.0`,
    })),
    codegraph: "1.1.1",
    gitlab: { version: "18.4.1-ee", revision: "1a2b3c" },
    ...overrides,
  };
}

const byLabel = (rows: ReturnType<typeof versionInfoRows>) => Object.fromEntries(rows.map((row) => [row.label, row.value]));

describe("versionInfoRows", () => {
  it("shows every field the server read, commits shortened, one Runner image row when all agents share it", () => {
    const rows = byLabel(versionInfoRows(info(), COMMIT));
    expect(rows["控制台服务 commit"]).toBe("0123456789ab");
    expect(rows["前端 commit"]).toBe("0123456789ab");
    expect(rows["Node 版本"]).toBe("v22.11.0");
    expect(rows["运行后端"]).toBe("Docker");
    expect(rows).not.toHaveProperty("凭证模式");
    expect(rows["数据库迁移"]).toBe("已应用 82 个 · 最新 20261120100000_project_task_groups");
    expect(rows["Runner 镜像"]).toBe("registry/runner:0123456（本机 feedfacecafe）");
    expect(rows["Codex CLI"]).toBe("codex-1.0");
    expect(rows["CodeGraph"]).toBe("1.1.1");
    expect(rows["GitLab"]).toBe("18.4.1-ee（1a2b3c）");
    expect(Object.keys(rows).filter((label) => label.startsWith("Runner 镜像"))).toHaveLength(1);
  });

  it("says so when the browser runs a different build than the server, or a migration is pending", () => {
    const rows = byLabel(versionInfoRows(info({
      database: { appliedCount: 81, latestApplied: "20261110000000_a", latestBundled: "20261120100000_b" },
    }), "fedcba9876543210fedcba9876543210fedcba98"));
    expect(rows["前端 commit"]).toBe("fedcba987654（与服务端不一致）");
    expect(rows["数据库迁移"]).toBe("已应用 81 个 · 最新 20261110000000_a（镜像内最新为 20261120100000_b，有迁移未应用）");
  });

  it("does not call a rolled-back image's older migrations pending: the database is ahead", () => {
    const rows = byLabel(versionInfoRows(info({
      database: { appliedCount: 83, latestApplied: "20261125000000_newer", latestBundled: "20261120100000_project_task_groups" },
    }), COMMIT));
    expect(rows["数据库迁移"]).toBe("已应用 83 个 · 最新 20261125000000_newer（镜像内最新为 20261120100000_project_task_groups，数据库比镜像新，可能是回滚后的镜像）");
    expect(rows["数据库迁移"]).not.toContain("有迁移未应用");
  });

  it("gives each agent its own image row when they differ", () => {
    const base = info();
    const rows = byLabel(versionInfoRows({ ...base, runners: base.runners.map((runner) => (runner.agent === "claude" ? { agent: "claude" as const, image: "registry/claude:x" } : runner)) }, ""));
    expect(rows["Runner 镜像 · Claude Code"]).toBe("registry/claude:x");
    expect(rows["Runner 镜像 · Codex"]).toBe("registry/runner:0123456（本机 feedfacecafe）");
    expect(rows).not.toHaveProperty("Claude Code CLI");
  });

  it("has no row at all for what the server could not read — no placeholder", () => {
    const rows = versionInfoRows({
      server: { node: "v22.11.0", startedAt: "2026-11-24T02:00:00Z" },
      backend: "ax",
      runners: [{ agent: "codex", image: "registry/runner:0123456" }],
    }, "");
    expect(rows.map((row) => row.label)).toEqual(["Node 版本", "服务启动时间", "运行后端", "Runner 镜像"]);
    expect(rows.map((row) => row.value).join(" ")).not.toMatch(/—|未知|undefined/);
  });

  it("copies full values, one `label: value` line per shown row", () => {
    const text = versionInfoText(versionInfoRows(info(), COMMIT));
    expect(text).toContain(`控制台服务 commit: ${COMMIT}`);
    expect(text).toContain(`前端 commit: ${COMMIT}`);
    expect(text).toContain("服务构建时间: 2026-11-24T01:00:00Z");
    expect(text).toContain("Runner 镜像: registry/runner:0123456（本机 sha256:feedfacecafebeef0000）");
    expect(text.split("\n")).toHaveLength(versionInfoRows(info(), COMMIT).length);
  });

  it("reads no commit where vite's define did not run", () => {
    expect(webBuildCommit()).toBe("");
  });
});

describe("VersionInfoSection", () => {
  it("renders nothing for a non-manager, and a loading line before the first answer", () => {
    expect(renderToStaticMarkup(createElement(VersionInfoSection, { canManage: false }))).toBe("");
    const html = renderToStaticMarkup(createElement(VersionInfoSection, { canManage: true }));
    expect(html).toContain("<h3>版本信息</h3>");
    expect(html).toContain("仅管理员可见");
    expect(html).toContain("正在读取版本信息…");
    expect(html).toContain("复制全部");
    expect(html).toMatch(/<button[^>]+data-testid="version-info-copy"[^>]+disabled/);
  });

  it("sits after 部署变量 on the system page, behind the same manager gate", () => {
    const page = readFileSync(new URL("../apps/web/src/views/settings/SystemSettingsPage.tsx", import.meta.url), "utf8");
    expect(page).toContain("<VersionInfoSection canManage={canManageAgentAuth} />");
    expect(page.indexOf("<VersionInfoSection")).toBeGreaterThan(page.indexOf("<DeploymentVariablesSection"));
    expect(page.indexOf("<VersionInfoSection")).toBeLessThan(page.indexOf("<AdminCredentialsSection"));
  });
});

describe("fetchSystemVersionInfo", () => {
  it("reads the manager-only endpoint with the session cookie and surfaces a refusal", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json(info()));
    expect(await fetchSystemVersionInfo()).toMatchObject({ backend: "docker" });
    expect(fetchSpy).toHaveBeenCalledWith("/api/system/version-info", { credentials: "same-origin" });

    fetchSpy.mockResolvedValueOnce(Response.json({ error: "需要凭证管理员权限" }, { status: 403 }));
    const refused = await fetchSystemVersionInfo().catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ApiError);
    expect(refused).toMatchObject({ status: 403 });
  });
});
