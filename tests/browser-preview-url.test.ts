import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../apps/server/src/config.ts";
import { runnerEnvForTask } from "../apps/server/src/runner-options.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import type { TaskQueueAdapter } from "../apps/server/src/task-queue.ts";
import type { AgentRunner } from "../packages/runner/src/index.ts";
import { createEnforceServerApp } from "./helpers/enforce-app.ts";
import { browserPreviewUrlForTask } from "../apps/server/src/browser-artifacts.ts";

describe("the preview link for a task", () => {
  const publicBaseUrl = "https://console.example.test";
  const page = `${publicBaseUrl}/web/browser-preview/vnc.html`;

  it("binds the same-origin preview page to the current task's socket", () => {
    const url = new URL(browserPreviewUrlForTask({
      publicBaseUrl, seleniumPreviewUrl: page + "?path=old&host=old.example.test#old",
    }, "task-001")!);
    expect(url.origin + url.pathname).toBe(page);
    expect(url.hash).toBe("");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      autoconnect: "1", view_only: "1", reconnect: "1", path: "web/browser-preview/task-001/websockify",
    });
  });

  it("preserves the existing deployment URL and rejects an invalid task path for the relay", () => {
    const legacy = "http://legacy.example.test:7900";
    expect(browserPreviewUrlForTask({ publicBaseUrl, seleniumPreviewUrl: legacy }, "task-001")).toBe(legacy);
    expect(browserPreviewUrlForTask({ publicBaseUrl, seleniumPreviewUrl: legacy }, "task-001", true)).toBeUndefined();
    expect(browserPreviewUrlForTask({ publicBaseUrl, seleniumPreviewUrl: page }, "../other")).toBeUndefined();
    expect(browserPreviewUrlForTask({ publicBaseUrl }, "task-001")).toBeUndefined();
  });

  it.each([page, "http://legacy.example.test:7900/custom-vnc"])("uses the same task URL for task details and the runner (%s)", async (configured) => {
    const config = loadConfig({ PUBLIC_BASE_URL: publicBaseUrl, SELENIUM_PREVIEW_URL: configured });
    const store = new InMemoryStore();
    const pending = await store.createTask({
      trigger: "SLASH_REVIEW", agent: "codex", project: { id: 123, pathWithNamespace: "test/preview" }, payload: {},
    });
    const task = await store.updateTask(pending.id, { status: "RUNNING" });
    const app = await createEnforceServerApp({
      config, store, runner: {} as AgentRunner, queue: {} as TaskQueueAdapter,
    });
    try {
      const response = await app.inject({ method: "GET", url: `/api/tasks/${task.id}` });
      expect(response.statusCode).toBe(200);
      const preview = response.json().browserPreviewUrl;
      expect(runnerEnvForTask(task, config).SELENIUM_PREVIEW_URL).toBe(preview);
      if (configured === page) {
        expect(new URL(preview).searchParams.get("path")).toBe(`web/browser-preview/${task.id}/websockify`);
      } else {
        expect(preview).toBe(configured);
      }
      await store.updateTask(task.id, { status: "COMPLETED" });
      const completed = await app.inject({ method: "GET", url: `/api/tasks/${task.id}` });
      expect(completed.json().browserPreviewUrl).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it("shows pending until the registered AX preview store confirms the current task", async () => {
    const config = loadConfig({ PUBLIC_BASE_URL: publicBaseUrl, SELENIUM_PREVIEW_URL: page });
    const store = new InMemoryStore();
    const task = await store.createTask({
      trigger: "SLASH_REVIEW", agent: "codex", project: { id: 123, pathWithNamespace: "test/preview" },
      payload: { runnerRoute: "ax" },
    });
    await store.updateTask(task.id, { status: "RUNNING" });
    const axBrowserSessions = {
      previewStatus: vi.fn().mockResolvedValueOnce(undefined).mockResolvedValueOnce("pending").mockResolvedValueOnce("ready"),
    };
    const app = await createEnforceServerApp({
      config, store, axBrowserSessions, runner: {} as AgentRunner, queue: {} as TaskQueueAdapter,
    });
    try {
      const url = `/api/tasks/${task.id}`;
      const absent = (await app.inject({ method: "GET", url })).json();
      expect(absent.browserPreviewStatus).toBeUndefined();
      expect(absent.browserPreviewUrl).toBeUndefined();
      const pending = (await app.inject({ method: "GET", url })).json();
      expect(pending.browserPreviewStatus).toBe("pending");
      expect(pending.browserPreviewUrl).toBeUndefined();
      const ready = (await app.inject({ method: "GET", url })).json();
      expect(ready.browserPreviewStatus).toBe("ready");
      expect(new URL(ready.browserPreviewUrl).searchParams.get("path")).toBe(`web/browser-preview/${task.id}/websockify`);
      await store.updateTask(task.id, { status: "CANCELLED" });
      const cancelled = (await app.inject({ method: "GET", url })).json();
      expect(cancelled.browserPreviewStatus).toBeUndefined();
      expect(cancelled.browserPreviewUrl).toBeUndefined();
      expect(axBrowserSessions.previewStatus).toHaveBeenCalledTimes(3);
    } finally {
      await app.close();
    }
  });

});
