import path from "node:path";
import { mkdir, mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { expect, it, vi } from "vitest";
import type { Task } from "../packages/shared/src/types.ts";
import { importAxBrowserScreenshot } from "../apps/server/src/ax-browser-artifact.ts";
import { browserArtifactsWithUrls, openBrowserArtifactFile, readBrowserArtifacts } from "../apps/server/src/browser-artifacts.ts";

it("publishes one PNG for the exact AX claim through the existing browser artifact reader", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ax-browser-evidence-"));
  try {
    const executionId = `agent-${"a".repeat(64)}`;
    const directory = `/workspace/.ci-agent-runtime/.ci-agent/executions/${executionId}`;
    const execution = {
      executionId, directory, requestPath: `${directory}/request.json`, requestHash: "request-hash",
      task: { atespace: "test", name: "test-actor" },
    };
    const task = {
      id: "test-task", project: { id: 7 } as Task["project"], mergeRequest: { iid: 5 } as Task["mergeRequest"], status: "RUNNING", runOwner: "owner", runClaimUntil: "2025-01-01T00:00:01.000Z",
      runnerExecution: { backend: "ax", revision: 1, execution, phase: "exited", exitCode: 0, offsets: { stdout: 0, stderr: 0 } },
    } satisfies Pick<Task, "id" | "project" | "mergeRequest" | "status" | "runOwner" | "runClaimUntil" | "runnerExecution">;
    const row = {
      ...task, runClaimUntil: new Date(task.runClaimUntil), runnerExecutionJson: task.runnerExecution,
    };
    let databaseNow = new Date("2025-01-01T00:00:00.000Z");
    const db = {
      $queryRaw: async () => [{ now: databaseNow }],
      $transaction: async (callback: (tx: unknown) => Promise<void>) => {
        const staging = (await readdir(root)).filter((name) => name.startsWith(".ax-screenshot-"));
        expect(staging).toHaveLength(1);
        expect((await stat(path.join(root, staging[0]!))).mode & 0o777).toBe(0o700);
        const mrEntries = await readdir(path.join(root, "mr", "7", "5"));
        expect(mrEntries.every((entry) => entry === task.id)).toBe(true);
        return callback({
          $queryRaw: async () => [{ now: databaseNow }],
          task: { findUnique: async () => row },
        });
      },
    } as unknown as Parameters<typeof importAxBrowserScreenshot>[0]["db"];
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR1sAAAAASUVORK5CYII=", "base64");
    const startProcess = vi.fn().mockResolvedValue({ processId: "collector" });
    const followProcess = vi.fn<Parameters<typeof importAxBrowserScreenshot>[0]["guest"]["followProcess"]>()
      .mockImplementation(async (_task, _id, options) => {
        await options.onOutput?.("stdout", png, { stdout: png.length, stderr: 0 });
        return { process: { processId: "collector", state: "PROCESS_STATE_EXITED", exitCode: 0 }, offsets: { stdout: png.length, stderr: 0 } };
      });
    const input = {
      task: task as Task, config: { browserArtifactRoot: root, seleniumRemoteUrl: "http://selenium.test" },
      guest: { startProcess, followProcess }, db, store: { getTask: async () => task as Task },
      execution, runOwner: task.runOwner,
    };
    const dir = path.join(root, "mr", "7", "5", task.id);
    await mkdir(dir, { recursive: true });
    databaseNow = new Date(task.runClaimUntil);
    await importAxBrowserScreenshot(input);
    expect(startProcess).not.toHaveBeenCalled();
    databaseNow = new Date("2025-01-01T00:00:00.000Z");
    row.runOwner = "replacement";
    await importAxBrowserScreenshot(input);
    expect((await readBrowserArtifacts(dir)).available).toBe(false);
    expect(await readdir(dir)).toEqual([]);

    row.runOwner = task.runOwner;
    await importAxBrowserScreenshot(input);
    const preview = await browserArtifactsWithUrls(dir, await readBrowserArtifacts(dir), (relative) => relative);
    expect(preview.operations).toHaveLength(1);
    const relative = preview.operations[0]?.screenshotUrl;
    expect(relative).toBe("sessions/ax/screenshots/screenshot.png");
    const opened = await openBrowserArtifactFile(dir, relative!);
    expect(opened).toBeDefined();
    try {
      expect(await opened!.file.readFile()).toEqual(png);
    } finally {
      await opened?.file.close();
    }
    expect(await readFile(path.join(dir, "manifest.json"), "utf8")).toBe(`{"sessions":["ax"]}`);
    expect(await openBrowserArtifactFile(dir, "sessions/ax/session.json")).toBeUndefined();
    await expect(importAxBrowserScreenshot(input)).rejects.toMatchObject({ code: expect.stringMatching(/^(EEXIST|ENOTEMPTY)$/) });
    expect(await readFile(path.join(dir, relative!))).toEqual(png);
    expect((await readdir(root)).filter((name) => name.startsWith(".ax-screenshot-"))).toEqual([]);
    expect(startProcess).toHaveBeenCalledWith(execution.task, expect.objectContaining({
      command: ["/usr/local/bin/node", "/opt/ci-agent/ax-browser-screenshot.mjs", execution.executionId],
    }), undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
