import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchWorkerPool, stopWorkerAssignment, type WorkerPool } from "../apps/web/src/api.ts";
import { WorkerDetails } from "../apps/web/src/components/WorkerAssignments.tsx";

const require = createRequire(import.meta.url);
const { createElement } = require("../apps/web/node_modules/react/index.js");
const { renderToStaticMarkup } = require("../apps/web/node_modules/react-dom/server.node.js");
const { MemoryRouter } = require("../apps/web/node_modules/react-router-dom/dist/main.js");

afterEach(() => vi.unstubAllGlobals());

const resources = { cpuMillicores: 1500, memoryBytes: 2 ** 31 };
const snapshot: WorkerPool = {
  observedAt: "2026-12-12T03:05:00Z", stale: false,
  pool: { name: "pilot", desiredReplicas: 1, readyReplicas: 1 },
  workers: [{
    uid: "uid", name: "worker-1", node: "node-a", state: "WORKER_STATE_ACTIVE",
    capacity: { cpuMillicores: 4500, memoryBytes: 7 * 2 ** 30 },
    available: resources, allocated: { actors: 2, cpuMillicores: 3000, memoryBytes: 2 ** 32 },
    assignments: ["alice", "bob"].map((owner, index) => ({
      actorUid: "actor-" + owner, runId: "run-" + owner, request: resources,
      createdAt: "2026-12-12T03:00:00Z", sessionId: index ? "session" : null,
      stopKey: "d".repeat(64),
      task: { id: owner, projectPath: "test/service", mergeRequestIid: 17 + index, trigger: "SLASH_REVIEW", status: "RUNNING", owner },
    })),
    templates: [{ name: "review", slots: 1, request: resources }],
  }],
};

function render(data: WorkerPool) {
  return renderToStaticMarkup(createElement(MemoryRouter, null, createElement(WorkerDetails, {
    snapshot: data, busy: false, onStop: vi.fn(),
  })));
}

describe("Worker assignments within Runner status", () => {
  it("shows multiple Actors on one Worker with distinct task and session actions", () => {
    const html = render(snapshot);
    expect(html).toContain("2 个 Actor");
    expect(html).toContain("1500m CPU · 2048 MiB · 1 个");
    expect(html).toContain("@alice");
    expect(html).toContain("@bob");
    expect(html).toContain("终止任务");
    expect(html).toContain("关闭会话");
    expect(html).not.toContain("d".repeat(64));
    const stale = render({ ...snapshot, stale: true });
    expect(stale).toContain("已过期");
    expect(stale).not.toContain("@alice");
    expect(stale).not.toContain("终止任务");
    expect(stale).not.toContain("关闭会话");
  });

  it("omits unconfigured deployments and never retries a stop on a changed assignment", async () => {
    const request = vi.fn().mockResolvedValueOnce(Response.json({ configured: false }))
      .mockResolvedValueOnce(Response.json({}, { status: 409 }));
    vi.stubGlobal("fetch", request);
    await expect(fetchWorkerPool(new AbortController().signal)).resolves.toBeNull();
    const stopKey = "a".repeat(64);
    await expect(stopWorkerAssignment(stopKey)).rejects.toMatchObject({ status: 409 });
    expect(request).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenLastCalledWith("/api/system/substrate/worker-pool/stop",
      expect.objectContaining({ method: "POST", credentials: "same-origin", body: JSON.stringify({ stopKey }) }));
  });
});
