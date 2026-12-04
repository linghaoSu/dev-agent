import { readFileSync } from "node:fs";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  deleteArtifactSource,
  fetchArtifactSources,
  garbageCollectArtifacts,
  syncArtifactSource,
  upsertArtifactSource,
  type ArtifactSource,
} from "../apps/web/src/api.ts";

const appSource = readFileSync(new URL("../apps/web/src/App.tsx", import.meta.url), "utf8");
const viewSource = readFileSync(new URL("../apps/web/src/views/ArtifactSourcesView.tsx", import.meta.url), "utf8");
const cssSource = readFileSync(new URL("../apps/web/src/styles.css", import.meta.url), "utf8");

const source: ArtifactSource = {
  sourceId: "design.main",
  kind: "design-source",
  format: "sketch",
  url: "https://artifacts.example/main.sketch",
  aliases: ["550e8400-e29b-41d4-a716-446655440000"],
  checkMethod: "etag",
  intervalMs: 3_600_000,
  enabled: true,
  generation: 0,
  currentDigest: null,
  lastCheckedAt: null,
  lastSyncedAt: null,
  lastError: null,
  createdAt: "2026-08-20T00:00:00.000Z",
  updatedAt: "2026-08-20T00:00:00.000Z",
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("artifact source API client", () => {
  it("loads the manager-only source list with the OAuth session cookie", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ sources: [source] }));

    await expect(fetchArtifactSources()).resolves.toEqual([source]);
    expect(fetchMock).toHaveBeenCalledWith("/api/artifacts/v1/sources", { credentials: "same-origin" });
  });

  it("upserts and syncs sources through the audited management endpoints", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json(source, { status: 201 }))
      .mockResolvedValueOnce(Response.json(source));
    const input = {
      sourceId: source.sourceId,
      kind: source.kind,
      format: source.format,
      url: source.url,
      aliases: source.aliases,
      checkMethod: source.checkMethod,
      intervalMs: source.intervalMs,
      enabled: source.enabled,
    };

    await expect(upsertArtifactSource(input)).resolves.toEqual(source);
    expect(fetchMock).toHaveBeenNthCalledWith(1, "/api/artifacts/v1/sources", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    });

    await expect(syncArtifactSource(source.sourceId)).resolves.toEqual(source);
    expect(fetchMock).toHaveBeenNthCalledWith(2, "/api/artifacts/v1/sources/design.main/sync", {
      method: "POST",
      credentials: "same-origin",
    });
  });

  it("deletes only the registry source and sends an explicit GC dry-run flag", async () => {
    const gc = {
      dryRun: true,
      snapshotHash: "snapshot-1",
      scanned: { count: 3, bytes: 300 },
      retained: { count: 2, bytes: 200 },
      orphaned: { count: 1, bytes: 100 },
      deleted: { count: 0, bytes: 0 },
      failed: { count: 0, bytes: 0 },
      capabilities: {
        scanned: { count: 2, bytes: 80 },
        retained: { count: 1, bytes: 40 },
        orphaned: { count: 1, bytes: 40 },
        deleted: { count: 0, bytes: 0 },
        failed: { count: 0, bytes: 0 },
      },
      failures: [],
    };
    const executed = {
      ...gc,
      dryRun: false,
      deleted: { count: 1, bytes: 100 },
      capabilities: { ...gc.capabilities, deleted: { count: 1, bytes: 40 } },
    };
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ deleted: source }))
      .mockResolvedValueOnce(Response.json(gc))
      .mockResolvedValueOnce(Response.json(executed));

    await expect(deleteArtifactSource("design/main")).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenNthCalledWith(1, "/api/artifacts/v1/sources/design%2Fmain", {
      method: "DELETE",
      credentials: "same-origin",
    });

    await expect(garbageCollectArtifacts(true)).resolves.toEqual(gc);
    expect(fetchMock).toHaveBeenNthCalledWith(2, "/api/artifacts/v1/gc", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ dryRun: true }),
    });

    await expect(garbageCollectArtifacts(false, gc.snapshotHash)).resolves.toEqual(executed);
    expect(fetchMock).toHaveBeenNthCalledWith(3, "/api/artifacts/v1/gc", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ dryRun: false, expectedSnapshot: gc.snapshotHash }),
    });
  });

  it("surfaces the artifact API message field", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json(
      { code: "conflict", message: "source is being synchronized" },
      { status: 409 },
    ));

    await expect(syncArtifactSource("main")).rejects.toMatchObject({
      status: 409,
      message: "source is being synchronized",
    });
  });
});

describe("artifact source management UI contract", () => {
  it("only mounts the navigation and route for an artifact manager", () => {
    expect(appSource).toContain("auth.canManageArtifacts");
    expect(appSource).toContain('item.to !== "/sources" || auth.canManageArtifacts');
    expect(appSource).toContain('path="/sources"');
    expect(appSource).toContain("<ArtifactSourcesView");
  });

  it("does not let a stale source-list response overwrite a newer mutation", () => {
    expect(viewSource).toContain("const requestEpoch = ++sourceStateEpoch.current");
    expect(viewSource).toContain("requestEpoch !== sourceStateEpoch.current");
    expect(viewSource).toContain("sourceStateEpoch.current += 1");
    expect(viewSource).toContain("sources === null || pendingAction !== null");
  });

  it("covers source lifecycle operations without implying that delete removes blobs", () => {
    expect(viewSource).toContain("新增制品源");
    expect(viewSource).toContain("立即同步");
    expect(viewSource).toContain("启用任务匹配");
    expect(viewSource).toContain("编辑");
    expect(viewSource).toContain("deleteArtifactSource");
    expect(viewSource).toContain("不会立即删除已下载的 blob");
    expect(viewSource).toContain("blob 尚未清理");
  });

  it("requires a GC dry-run preview before the destructive request", () => {
    expect(viewSource).toContain("garbageCollectArtifacts(true)");
    expect(viewSource).toContain("garbageCollectArtifacts(false, gcPreview.snapshotHash)");
    expect(viewSource).toContain("只分析 blob 与 capability 目录的引用关系，尚未删除任何文件");
    expect(viewSource).toContain("此操作不可撤销");
    expect(viewSource).toContain("确认执行 GC");
    expect(viewSource).toContain("TaskStore 中已不存在任务的 capability 目录");
  });

  it("reports partial GC failures instead of claiming full success", () => {
    expect(viewSource).toContain("failureCount > 0");
    expect(viewSource).toContain('tone: "warning"');
    expect(viewSource).toContain("GC 部分完成");
    expect(viewSource).toContain("删除失败详情");
    expect(viewSource).toContain("failedCapabilities");
    expect(viewSource).toContain("safeFailureText(failure.id, 96)");
    expect(viewSource).toContain("safeFailureText(failure.message, 180)");
    expect(cssSource).toContain(".gc-failures");
  });

  it("keeps the source-version trajectory responsive and keyboard accessible", () => {
    expect(viewSource).toContain('aria-label={`${source.sourceId} 版本状态`}');
    expect(viewSource).toContain('aria-describedby="source-alias-help"');
    expect(viewSource).toContain('role="alert"');
    expect(cssSource).toContain(".source-version-rail");
    expect(cssSource).toContain(".source-field textarea");
    expect(cssSource).toContain(".source-version-rail::before");
    expect(cssSource).toContain("grid-template-columns: 1fr");
  });
});
