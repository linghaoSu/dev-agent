import { createRequire } from "node:module";
import { readFileSync } from "node:fs";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  PROJECT_CONNECT_STATUS_BATCH,
  ProjectConnectApiError,
  connectProjects,
  disconnectProjects,
  fetchProjectConnectCandidates,
  fetchProjectConnectConfig,
  fetchProjectConnectStatus,
  type ProjectConnectCandidates,
  type ProjectConnectPreviewItem,
  type ProjectConnectResult,
  type ProjectDisconnectResult,
} from "../apps/web/src/api.ts";

// React is a dependency of the web workspace only; a root-level import would
// rely on accidental hoisting and fail on a clean install.
const require = createRequire(import.meta.url);
const { createElement } = require("../apps/web/node_modules/react/index.js") as {
  createElement: (type: unknown, props?: Record<string, unknown> | null) => unknown;
};
const { renderToStaticMarkup } = require("../apps/web/node_modules/react-dom/server.node.js") as {
  renderToStaticMarkup: (element: unknown) => string;
};

const sectionSource = readFileSync(new URL("../apps/web/src/components/ProjectConnectSection.tsx", import.meta.url), "utf8");
const apiSource = readFileSync(new URL("../apps/web/src/api.ts", import.meta.url), "utf8");
const projectPageSource = readFileSync(new URL("../apps/web/src/views/settings/ProjectManagement.tsx", import.meta.url), "utf8");
const appComponentSource = readFileSync(new URL("../apps/web/src/App.tsx", import.meta.url), "utf8");
const cssSource = readFileSync(new URL("../apps/web/src/styles.css", import.meta.url), "utf8");

const candidates: ProjectConnectCandidates = {
  pattern: "fe/*",
  botUsername: "dev-agent-bot",
  webhookUrl: "https://ci.example/gitlab/webhook",
  sslVerification: true,
  requiredEvents: ["merge_requests_events", "issues_events", "note_events", "pipeline_events"],
  projects: [
    { id: 1, pathWithNamespace: "fe/alpha", webUrl: "https://gitlab.example/fe/alpha" },
    { id: 2, pathWithNamespace: "fe/beta", webUrl: "https://gitlab.example/fe/beta" },
    { id: 3, pathWithNamespace: "fe/gamma", webUrl: "https://gitlab.example/fe/gamma" },
  ],
  truncated: false,
};

const statusItems: ProjectConnectPreviewItem[] = [
  { id: 1, pathWithNamespace: "fe/alpha", webUrl: "https://gitlab.example/fe/alpha", status: "configured", missing: [], botAccessLevel: 30 },
  { id: 2, pathWithNamespace: "fe/beta", webUrl: "https://gitlab.example/fe/beta", status: "partial", missing: ["issue_event", "ssl_verification"], botAccessLevel: 40 },
  { id: 3, pathWithNamespace: "", webUrl: "", status: "unknown", missing: [], botAccessLevel: 0, code: "insufficient_permission" },
];

afterEach(() => {
  vi.restoreAllMocks();
});

describe("project connect API client", () => {
  it("reads deployment facts from the config endpoint instead of placeholders", async () => {
    const config = { gitlabUrl: "https://gitlab.example", publicBaseUrl: "https://ci.example", webhookUrl: "https://ci.example/gitlab/webhook", sslVerification: true, botUsername: "dev-agent-bot", requiredEvents: ["merge_requests_events"], oauthEnabled: true };
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json(config));
    await expect(fetchProjectConnectConfig()).resolves.toEqual(config);
    expect(fetchMock).toHaveBeenCalledWith("/api/gitlab/connect-config", { credentials: "same-origin" });
    expect(sectionSource).toContain("fetchProjectConnectConfig()");
    expect(sectionSource).not.toContain("${PUBLIC_BASE_URL}");
    expect(sectionSource).not.toContain("\"labmate\"");
  });

  it("lists candidates with an encoded pattern over a read-only GET", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json(candidates));
    await expect(fetchProjectConnectCandidates("fe/*")).resolves.toEqual(candidates);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/gitlab/projects/connect-candidates?pattern=fe%2F*",
      { credentials: "same-origin" },
    );
  });

  it("retries a transport failure once with the same project name and page", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce(Response.json(candidates));
    await expect(fetchProjectConnectCandidates("sample-ui", 1)).resolves.toEqual(candidates);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/gitlab/projects/connect-candidates?pattern=sample-ui&page=1");
    expect(fetchMock.mock.calls[1]).toEqual(fetchMock.mock.calls[0]);
  });

  it("stops after one retry and leaves HTTP rate limits alone", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("Failed to fetch"));
    await expect(fetchProjectConnectCandidates("sample-ui", 2)).rejects.toThrow("无法连接到服务");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    fetchMock.mockResolvedValueOnce(Response.json({}, { status: 429 }));
    await expect(fetchProjectConnectCandidates("sample-ui", 2)).rejects.toMatchObject({ status: 429 });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("probes a page of ids over connect-status", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ projects: statusItems }));
    await expect(fetchProjectConnectStatus([1, 2, 3])).resolves.toEqual({ projects: statusItems });
    expect(fetchMock).toHaveBeenCalledWith("/api/gitlab/projects/connect-status", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectIds: [1, 2, 3] }),
    });
    expect(PROJECT_CONNECT_STATUS_BATCH).toBe(20);
  });

  it("posts exactly the confirmed ids and nothing else", async () => {
    const results: ProjectConnectResult[] = [
      { id: 2, pathWithNamespace: "fe/beta", status: "ok", member: { action: "skipped" }, hook: { action: "updated" } },
    ];
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ results }));
    await expect(connectProjects([2, 3])).resolves.toEqual({ results });
    expect(fetchMock).toHaveBeenCalledWith("/api/gitlab/projects/connect", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectIds: [2, 3] }),
    });
  });

  it("disconnects by id over POST disconnect", async () => {
    const results: ProjectDisconnectResult[] = [
      { id: 1, pathWithNamespace: "fe/alpha", status: "ok", hook: { action: "removed" }, member: { action: "removed" }, audit: { recorded: true } },
    ];
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ results }));
    await expect(disconnectProjects([1])).resolves.toEqual({ results });
    expect(fetchMock).toHaveBeenCalledWith("/api/gitlab/projects/disconnect", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectIds: [1] }),
    });
  });

  it("keeps the server's code and limit so the notice can quote them", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({ error: "最多 20 个", code: "too_many_ids", limit: 20 }, { status: 400 }),
    );
    const error = await fetchProjectConnectStatus([1]).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProjectConnectApiError);
    expect(error).toMatchObject({ status: 400, code: "too_many_ids", limit: 20 });
  });

  it("no longer ships the removed preview route or the match cap", () => {
    for (const source of [apiSource, sectionSource]) {
      expect(source).not.toContain("connect-preview");
      expect(source).not.toContain("too_many_matches");
      expect(source).not.toContain("fetchProjectConnectPreview");
      expect(source).not.toContain("matchCount");
    }
  });
});

describe("preview gate", () => {
  it("refuses a second listing while one is outstanding, even after the operator abandons its result", async () => {
    const { createPreviewGate } = await import("../apps/web/src/components/ProjectConnectSection.tsx");
    const gate = createPreviewGate();
    expect(gate.begin()).toBe(true);
    // Operator edits the pattern: the RESULT is abandoned, but the server is still working.
    expect(gate.busy).toBe(true);
    expect(gate.begin()).toBe(false);
    expect(gate.begin()).toBe(false);
    // Only once the original request settles can the next one start.
    gate.end();
    expect(gate.busy).toBe(false);
    expect(gate.begin()).toBe(true);
    gate.end();
    // A stray extra end never goes negative and never unlocks a phantom slot.
    gate.end();
    expect(gate.begin()).toBe(true);
    expect(gate.begin()).toBe(false);
  });
});

describe("page chunking", () => {
  it("splits ids into connect-status sized batches", async () => {
    const { chunkIds } = await import("../apps/web/src/components/ProjectConnectSection.tsx");
    expect(chunkIds([], 20)).toEqual([]);
    expect(chunkIds([1, 2, 3], 2)).toEqual([[1, 2], [3]]);
    const many = Array.from({ length: 45 }, (_, index) => index + 1);
    const chunks = chunkIds(many);
    expect(chunks).toHaveLength(3);
    expect(chunks[0]).toHaveLength(PROJECT_CONNECT_STATUS_BATCH);
    expect(chunks[2]).toEqual([41, 42, 43, 44, 45]);
  });
});

describe("已接入 scan cache", () => {
  const item = (id: number): ProjectConnectPreviewItem => ({ id, pathWithNamespace: `fe/r${id}`, webUrl: "", status: "configured", missing: [], botAccessLevel: 30 });
  function memoryStorage() {
    const map = new Map<string, string>();
    return { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => { map.set(k, v); }, removeItem: (k: string) => { map.delete(k); }, map };
  }

  it("is keyed per signed-in user and absent without one", async () => {
    const { scanCacheKey } = await import("../apps/web/src/components/ProjectConnectSection.tsx");
    expect(scanCacheKey(42)).toBe("ci-agent.repo-scan.42");
    expect(scanCacheKey(undefined)).toBeNull();
  });

  it("round-trips a finished scan, marks the restored copy, and drops in-flight ones", async () => {
    const { readScanCache, writeScanCache } = await import("../apps/web/src/components/ProjectConnectSection.tsx");
    const storage = memoryStorage();
    const done = { phase: "done" as const, checked: 2, total: 2, truncated: false, items: [item(1), item(2)], finishedAt: "2026-09-15T01:00:00.000Z" };
    writeScanCache("k", storage, done);
    const restored = readScanCache("k", storage);
    expect(restored).toMatchObject({ phase: "done", checked: 2, items: done.items, restoredAt: done.finishedAt });
    // A running scan cannot be resumed after reload, so it clears the slot.
    writeScanCache("k", storage, { ...done, phase: "running" });
    expect(readScanCache("k", storage)).toBeNull();
    // A stopped scan is partial but still meaningful — kept, labelled by phase.
    writeScanCache("k", storage, { ...done, phase: "stopped", checked: 1 });
    expect(readScanCache("k", storage)?.phase).toBe("stopped");
    // Garbage never throws.
    storage.setItem("k", "{not json");
    expect(readScanCache("k", storage)).toBeNull();
    expect(readScanCache(null, storage)).toBeNull();
  });

  it("stamps the restored hint relative to now", async () => {
    const { formatScanAge } = await import("../apps/web/src/components/ProjectConnectSection.tsx");
    const now = Date.parse("2026-09-15T10:00:00");
    expect(formatScanAge("2026-09-15T09:59:40", now)).toBe("刚刚");
    expect(formatScanAge("2026-09-15T09:45:00", now)).toBe("15 分钟前");
    expect(formatScanAge("2026-09-15T07:05:00", now)).toBe("今天 07:05");
    expect(formatScanAge("2026-09-14T22:05:00", now)).toBe("9/14 22:05");
    expect(formatScanAge("garbage", now)).toBe("");
    // The component reads the cache at mount and labels it; a fresh scan clears the label.
    expect(sectionSource).toContain("readScanCache(scanKey,");
    expect(sectionSource).toContain("显示的是上次扫描的记录");
  });
});

describe("carried-over failure count", () => {
  it("counts by id so an audit-failed AND non-ok project does not mask a genuinely carried failure", async () => {
    const { carriedOverFailures } = await import("../apps/web/src/components/ProjectConnectSection.tsx");
    // Retained failures: 7 (from an earlier batch, untouched) and 9 (this batch: partial + audit failed).
    expect(carriedOverFailures([7, 9], [9])).toBe(1);
    // Everything failing belongs to this batch: nothing carried.
    expect(carriedOverFailures([9, 11], [9, 11])).toBe(0);
    // Clean batch, two earlier failures still pending.
    expect(carriedOverFailures([7, 8], [])).toBe(2);
  });
});

describe("project connect section", () => {
  it("renders the toolbar, folds and hint before any data arrives", async () => {
    // Static render never runs effects, so this is the pre-fetch frame.
    vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json(candidates));
    const { ProjectConnectSection } = await import("../apps/web/src/components/ProjectConnectSection.tsx");
    const html = renderToStaticMarkup(createElement(ProjectConnectSection, null));
    expect(html).toContain("搜索项目");
    expect(html).toContain(">搜索</button>");
    expect(html).toContain("已接入的仓库");
    // No automatic catalog scan: the fold offers an explicit button instead.
    expect(html).toContain("扫描已接入");
    expect(html).toContain("未扫描");
    expect(html).not.toContain("获取中…");
    expect(html).toContain("接入会做什么");
    expect(html).toContain("aria-live=\"polite\"");
    // No table and no confirm dialog until the operator matches.
    expect(html).not.toContain("<table");
    expect(html).not.toContain("<dialog");
  });
});

describe("project connect source contract", () => {
  it("searches one page at a time and never scans the catalog on mount", () => {
    expect(sectionSource).toContain("void fetchProjectConnectCandidates(next, 1)");
    expect(sectionSource).toContain("window.setTimeout(() => load(next), 300)");
    expect(sectionSource).toContain("fetchProjectConnectCandidates(candidates.pattern, candidates.nextPage)");
    expect(sectionSource).toContain("onClick={() => load(pattern)}");
    expect(sectionSource).toContain('if (event.key === "Enter")');
    expect(sectionSource).toContain("if (!next || cooling || !previewGate.current.begin()) return;");
    expect(sectionSource).toContain("if (loading) { requestSeq.current += 1; setLoading(false); }");
    expect(sectionSource).toContain('list = await fetchProjectConnectCandidates("*");');
    expect(sectionSource).toContain("if (candidates && text.trim() !== candidates.pattern && !running) {");
  });

  it("pages 20 per page and probes lazily per page with an id cache", () => {
    expect(sectionSource).toContain("const PAGE_SIZE = PROJECT_CONNECT_STATUS_BATCH;");
    expect(sectionSource).toContain("第 {safePage + 1} 页 · 已加载 {counts.total} 项");
    expect(sectionSource).toContain(">上一页</button>");
    expect(sectionSource).toContain("void loadMore()");
    expect(sectionSource).toContain("const CANDIDATE_LIMIT = 2000;");
    // Only ids missing from the cache (and not in flight) are requested when a page shows.
    expect(sectionSource).toContain("pageCandidates.filter((candidate) => !statuses.has(candidate.id) && !probing.has(candidate.id))");
    expect(sectionSource).toContain("await fetchProjectConnectStatus(chunk.map((candidate) => candidate.id));");
    expect(sectionSource).toContain("for (const chunk of chunkIds(list)) {");
    // Unprobed rows are a skeleton; unknown rows get a per-row retry that drops the cache entry.
    expect(sectionSource).toContain("检测中…");
    expect(sectionSource).toContain("\"检测失败\"");
    expect(sectionSource).toContain("onClick={onRetry} type=\"button\">重试</button>");
    expect(sectionSource).toContain("setStatuses((current) => { const next = new Map(current); next.delete(id); return next; });");
  });

  it("shows all four states, missing chips and the bot level", () => {
    for (const label of ["已配置", "部分配置", "未配置", "检测失败"]) expect(sectionSource).toContain(label);
    for (const label of ["机器人权限", "Webhook", "MR 事件", "Issue 事件", "Note 事件", "Pipeline 事件", "SSL 校验", "Webhook 已被禁用"]) {
      expect(sectionSource).toContain(label);
    }
    expect(sectionSource).toContain("ACCESS_LABELS[item.botAccessLevel]");
    expect(sectionSource).toContain("其中 {connectedItems.length} 个已接入");
    expect(cssSource).toContain(".st.unknown");
  });

  it("limits per-page selection to connectable rows and confirms eligible IDs across pages", () => {
    expect(sectionSource).toContain("const MAX_CONNECT_PROJECTS = 100;");
    expect(sectionSource).toContain("probedItems.filter((item) => item.status === \"unconfigured\" || item.status === \"partial\")");
    expect(sectionSource).toContain("const visibleItems = connectableItems;");
    expect(sectionSource).toContain("const selectedItems = [...selected.values()];");
    expect(sectionSource).toContain("statuses.get(id) ?? selected.get(id)");
    expect(sectionSource).toContain("setConfirm({ ids: selectedItems.map((item) => item.id), retry: false })");
    expect(sectionSource).toContain("disabled={selectedItems.length === 0 || overSelect || running || previewBusy}");
    // A fresh search drops stale probes while retaining explicitly selected IDs.
    expect(sectionSource).toContain("setStatuses(new Map());\n        setProbing(new Set());");
    // 仅重试失败项目 accumulates across pages; the server caps one request at
    // 100, so run() must chunk rather than let a 120-id retry 400.
    expect(sectionSource).toContain("for (let start = 0; start < ids.length; start += MAX_CONNECT_PROJECTS)");
    // Each chunk is merged as it arrives; a later chunk failing keeps the
    // earlier chunks' outcomes and reports only the unsent remainder.
    expect(sectionSource).toContain("for (const [id, item] of applyConnectResults(chunkResults)) merged.set(id, item);");
    expect(sectionSource).toContain("unsent = ids.slice(start);");
    expect(sectionSource).toContain("个未提交：${failure}");
    // The retry entry must survive a run whose FIRST chunk failed (no
    // runSummary): it is rendered from `failedIds` inside the error notice too.
    expect(sectionSource).toContain("{!runSummary && failedIds.length > 0 ? retryButton : null}");
    // A superseded probe must neither wipe the newer request's in-flight marker
    // nor leave rows stuck at 检测中: release is generation-gated and the
    // per-page effect re-runs when `probing` changes.
    expect(sectionSource).toContain("if (seq === requestSeq.current) {\n        setProbing(");
    expect(sectionSource).toContain("}, [pageCandidates, statuses, probing, probe]);");
  });

  it("confirms in a <dialog> listing exact paths and count; only the confirm button posts", () => {
    expect(sectionSource).toContain("<dialog");
    expect(sectionSource).toContain("showModal()");
    expect(sectionSource).not.toContain("window.confirm(");
    expect(sectionSource).toContain("`接入 ${n} 个仓库？`");
    expect(sectionSource).toContain("`确认接入 ${n} 个`");
    expect(sectionSource).toContain("不会重新展开通配符");
    expect(sectionSource.match(/\bconnectProjects\(/g)).toHaveLength(1);
    expect(sectionSource).toContain("onClick={() => onConfirm(items.map((item) => item.id))}");
    // Escape / backdrop / cancel close without posting and restore focus.
    expect(sectionSource).toContain("onCancel={(event) => { event.preventDefault(); onClose(); }}");
    expect(sectionSource).toContain("(confirm.retry ? retryRef : connectRef).current?.focus({ preventScroll: true });");
  });

  it("offers 解除接入 on configured/partial rows behind a confirm dialog and re-probes the row", () => {
    expect(sectionSource).toContain("解除接入");
    expect(sectionSource).toContain("确认解除接入");
    expect(sectionSource.match(/disconnectProjects\(/g)).toHaveLength(1);
    expect(sectionSource).toContain("disconnectProjects([item.id])");
    // Exact copy from the spec; names what is deleted and what is not touched.
    expect(sectionSource).toContain("将删除 CI Agent 的 Webhook，并移除机器人");
    expect(sectionSource).toContain("的直接成员身份（继承的群组权限不会改动）。该项目上正在运行的任务不受影响，但之后不再接收事件。");
    expect(sectionSource).toContain("item.status === \"configured\" || item.status === \"partial\" ? (");
    // Row refresh is a real re-probe, not a local guess.
    expect(sectionSource).toContain("const [fresh] = await probeStatuses([candidate]);");
    // Per-step outcome lines and audit naming for the disconnect action.
    expect(sectionSource).toContain("\"repo_disconnect\"");
    expect(sectionSource).toContain("inherited_skipped");
    expect(sectionSource).toContain("的权限继承自群组，未改动");
  });

  it("renders per-project step lines and offers a retry limited to failed projects", () => {
    for (const k of ["\"权限\"", "\"成员\"", "\"Webhook\"", "\"审计\""]) expect(sectionSource).toContain(k);
    expect(sectionSource).toContain("已写入审计（repo_connect）");
    expect(sectionSource).toContain(".filter((item) => item.status !== \"ok\" || item.audit?.recorded === false)");
    expect(sectionSource).toContain("仅重试失败项目 ({failedIds.length})");
    expect(sectionSource).toContain("setConfirm({ ids: failedIds, retry: true })");
  });

  it("covers loading, empty, truncated, permission, OAuth-missing and API error states", () => {
    expect(sectionSource).toContain("repo-skel-row");
    expect(sectionSource).toContain("没有匹配的项目");
    expect(sectionSource).toContain("scan?.truncated ? (");
    expect(sectionSource).toContain("failure.code === \"invalid_pattern\" || failure.status === 404 || failure.status === 403");
    expect(sectionSource).toContain("当前部署为全开放模式");
    expect(sectionSource).toContain("role=\"alert\"");
  });

  it("treats only an explicit oauth_required as OAuth-off; other 503s stay retryable", () => {
    expect(sectionSource).toContain("failure.status === 503 && failure.code === \"oauth_required\"");
    expect(sectionSource).toContain("connectConfig?.oauthEnabled === false || isOauthRequired(configError) || isOauthRequired(error)");
    expect(sectionSource).toContain('otherError.code === "gitlab_unavailable"');
  });

  it("bases the result tone and retry count on all retained results, not only the last batch", () => {
    expect(sectionSource).toContain("repo-results${failedIds.length > 0 ? \" warning\" : \" success\"}");
    expect(sectionSource).toContain("个此前失败的项目未重试");
    expect(sectionSource).toContain("本次 {runSummary.total} 个项目");
  });

  it("scans 已接入 only on demand, in 20-id batches, with progress and 停止; cached per user for the session", () => {
    expect(sectionSource).toContain("扫描已接入");
    expect(sectionSource).toContain(">停止</button>");
    expect(sectionSource).toContain("`已检查 ${scan.checked}/${scan.total}`");
    expect(sectionSource).toContain("<progress aria-label=\"扫描进度\"");
    expect(sectionSource).toContain("() => scanStopRef.current || seq !== scanSeq.current,");
    // 已接入 list = configured / partial, plus a row whose 解除接入 just left it
    // `unknown` (kept so its 解除步骤 / 原因 stay visible instead of vanishing).
    expect(sectionSource).toContain("item.status === \"configured\" || item.status === \"partial\" || (item.status === \"unknown\" && disconnectResults.has(item.id)))");
    // Scan-list rows render the 解除 outcome and a scan-scoped failure notice,
    // independent of the matched table (which may not be on screen).
    expect(sectionSource).toContain("disconnectStepsFor(disconnectResults.get(item.id)!, botUsername)");
    expect(sectionSource).toContain("setDisconnectTarget({ item, source: \"scan\" })");
    expect(sectionSource).toContain("disconnectError?.source === \"scan\"");
    expect(sectionSource).toContain("else setDisconnectError({ source, message });");
    // Session-scoped, never localStorage: the cache must not outlive the login.
    expect(sectionSource).not.toContain("localStorage");
    expect(sectionSource).toContain("window.sessionStorage");
    // Group heading: empty until a scan has checked something, then 已配置 ok/N.
    expect(sectionSource).toContain("onSummary(\"\");");
    expect(sectionSource).toContain("onSummary(`已配置 ${ok}/${scan.checked}");
  });

  it("names the select-all scope honestly when 已配置 rows are folded", () => {
    expect(sectionSource).toContain("aria-label=\"全选本页可接入的项目（已配置与检测失败的项目不包含）\"");
    expect(sectionSource).toContain("const visibleItems = connectableItems;");
  });

  it("keeps prior failure state when a retry request itself fails", () => {
    // No pre-delete of results before the response: a transport failure must not erase the retry entry.
    expect(sectionSource).not.toContain("for (const id of ids) next.delete(id);");
    expect(sectionSource).toContain("Earlier results stay in place until a response arrives");
    expect(sectionSource).toContain("const merged = new Map(results ?? []);");
    expect(sectionSource).toContain("running={inFlight.has(item.id)}");
    expect(sectionSource).toContain("setInFlight(new Set(ids));");
  });

  it("states the audit outcome per project instead of an unconditional 已写入", () => {
    expect(sectionSource).toContain("if (result.audit?.recorded === false) {");
    expect(sectionSource).toContain("本次操作无审计记录");
    expect(sectionSource).toContain("服务端未返回审计状态");
    expect(sectionSource).toContain("个项目审计写入失败");
    expect(sectionSource).not.toMatch(/text: "已写入 repo_connect/);
  });

  it("never reclassifies a non-ok run as configured", () => {
    expect(sectionSource).toContain("const status: ProjectConnectStatus = outcome.status === \"ok\" && missing.size === 0");
    expect(sectionSource).toContain("if (!memberDone) missing.add(\"bot_access\");");
    expect(sectionSource).toContain("return item.status === \"configured\" ? { ...item, status: \"partial\", missing: [\"webhook\"] } : item;");
  });

  it("is mounted in the project management directory", () => {
    expect(projectPageSource).toContain('<h3 id="connection-title">仓库接入</h3>');
    expect(projectPageSource).toContain('aria-labelledby="connection-title"');
    expect(projectPageSource).toContain("<ProjectConnectSection onSummary={setRepoSummary} {...(gitlabUserId !== undefined ? { gitlabUserId } : {})} />");
    expect(appComponentSource).toContain('path="/projects/manage" element={<ProjectManagement');
    for (const selector of [".repo-card", ".repo-table", ".st.connected", ".st.partial", ".st.unknown", ".repo-step", ".rc-list", ".sc-fold", ".repo-pager", ".repo-scan-progress"]) {
      expect(cssSource).toContain(selector);
    }
  });
});
