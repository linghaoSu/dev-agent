import { crc32 } from "node:zlib";
import path from "node:path";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { expect, it, vi } from "vitest";
import type { Task } from "../packages/shared/src/types.ts";
import { importAxBrowserScreenshot } from "../apps/server/src/runtime/ax/browser-artifact.ts";
import { stageAxPlaywrightTimeline } from "../apps/server/src/runtime/ax/playwright-timeline.ts";
import { browserArtifactsWithUrls, openBrowserArtifactFile, readBrowserArtifacts } from "../apps/server/src/browser-artifacts.ts";

it.each([false, true])("publishes a pinned AX PNG on the legacy helper (Playwright: %s)", async playwright => {
  const root = await mkdtemp(path.join(tmpdir(), "ax-browser-evidence-"));
  try {
    const executionId = `agent-${"a".repeat(64)}`;
    const directory = `/workspace/.ci-agent-runtime/.ci-agent/executions/${executionId}`;
    const execution = {
      executionId, directory, requestPath: `${directory}/request.json`, requestHash: "request-hash",
      task: { atespace: "test", name: "test-actor" },
      ...(playwright ? { playwright: true as const } : {}),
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
    const startProcess = vi.fn<Parameters<typeof importAxBrowserScreenshot>[0]["guest"]["startProcess"]>()
      .mockImplementation(async (_task, options) => {
        const processId = options.command.at(-1) === "playwright-v2" ? "v2-collector" : "collector";
        return { processId } as Awaited<ReturnType<Parameters<typeof importAxBrowserScreenshot>[0]["guest"]["startProcess"]>>;
      });
    const followProcess = vi.fn<Parameters<typeof importAxBrowserScreenshot>[0]["guest"]["followProcess"]>()
      .mockImplementation(async (_task, processId, options) => {
        if (processId === "v2-collector") {
          const diagnostics = Buffer.from("AX browser screenshot unavailable\n");
          const offsets = { stdout: 0, stderr: diagnostics.length };
          await options.onOutput?.("stderr", diagnostics, offsets);
          return { process: { processId, state: "PROCESS_STATE_EXITED", exitCode: 1 }, offsets };
        }
        const header = Buffer.alloc(8);
        header.writeUInt32BE(png.length);
        const payload = playwright ? Buffer.concat([header, png]) : png;
        const offsets = { stdout: payload.length, stderr: 0 };
        await options.onOutput?.("stdout", payload, offsets);
        return { process: { processId, state: "PROCESS_STATE_EXITED", exitCode: 0 }, offsets };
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
      command: ["/usr/local/bin/node", "/opt/ci-agent/ax-browser-screenshot.mjs", execution.executionId, ...(playwright ? ["playwright"] : [])],
    }), undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("stages only bound AX timeline paths and sanitizes the original operation metadata", async () => {
  const stage = await mkdtemp(path.join(tmpdir(), "ax-browser-timeline-"));
  const receipt = path.join(stage, ".receipt");
  function entry(session: string, name: string, data: Buffer) {
    const header = Buffer.from(JSON.stringify({ session, name, size: data.length }));
    const length = Buffer.alloc(4);
    length.writeUInt32BE(header.length);
    return Buffer.concat([length, header, data]);
  }
  try {
    const timeline = Buffer.from(JSON.stringify({
      operationId: "fill", action: "fill", videoTimeMs: 50, status: "ok",
      url: "https://example.invalid/form?secret=removed",
      screenshotPath: "sessions/other/screenshots/fill.png", videoPath: "sessions/first/videos/session.webm",
    }) + "\n" + JSON.stringify({
      operationId: "full-page", action: "shot", screenshotPath: "sessions/first/screenshots/full-page.png",
    }) + "\n");
    await writeFile(receipt, entry("first", "../escaped.txt", timeline));
    await expect(stageAxPlaywrightTimeline(receipt, stage)).rejects.toThrow("Invalid AX Playwright file identity");
    expect(await readdir(stage)).toEqual([".receipt"]);
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR1sAAAAASUVORK5CYII=", "base64");
    // A valid PNG ancillary chunk brings the fixture above the legacy 8 MiB limit.
    const textChunk = Buffer.alloc(9 * 1024 * 1024 + 12, 0x61);
    textChunk.writeUInt32BE(textChunk.length - 12);
    textChunk.write("tEXtfixture\0", 4);
    textChunk.writeUInt32BE(crc32(textChunk.subarray(4, -4)), textChunk.length - 4);
    const fullPage = Buffer.concat([png.subarray(0, -12), textChunk, png.subarray(-12)]);
    await writeFile(receipt, Buffer.concat([
      entry("first", "timeline.jsonl", timeline),
      entry("first", "screenshots/full-page.png", fullPage),
      entry("first", "screenshots/fill.png", png),
      entry("first", "videos/session.webm", Buffer.from("1a45dfa300000000", "hex")),
    ]));
    expect(await stageAxPlaywrightTimeline(receipt, stage)).toBe(true);
    const published = await browserArtifactsWithUrls(stage, await readBrowserArtifacts(stage), value => value);
    expect(published.operations).toMatchObject([{
      operationId: "fill", action: "fill", videoTimeMs: 50, status: "ok", url: "https://example.invalid/form",
      screenshotUrl: undefined, videoUrl: "sessions/first/videos/session.webm",
    }, {
      operationId: "full-page", screenshotUrl: "sessions/first/screenshots/full-page.png",
    }]);
    await expect(readFile(path.join(stage, "sessions/first/screenshots/fill.png"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(receipt)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
});
