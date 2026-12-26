import { execFile } from "node:child_process";
import { access, mkdir, readFile, rename, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { promisify } from "node:util";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { cleanupTerminalBrowserResources, waitForStableVideo } from "../apps/server/src/browser-cleanup.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import { cancelTaskIfActive } from "../apps/server/src/http/task-enqueue.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import type { DockerAgentRunner } from "../packages/runner/src/index.ts";

function mp4Box(type: string, body: string): Buffer {
  const data = Buffer.from(body);
  const header = Buffer.alloc(8);
  header.writeUInt32BE(header.length + data.length);
  header.write(type, 4, "ascii");
  return Buffer.concat([header, data]);
}

const finalizedMp4 = Buffer.concat([mp4Box("ftyp", "isom"), mp4Box("mdat", "video"), mp4Box("moov", "index")]);

describe("terminal browser resource cleanup", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("waits for complete MP4 boxes after the recorder temporarily stops writing", async () => {
    const videoDir = await mkdtemp(path.join(tmpdir(), "ci-agent-browser-finalization-"));
    const source = path.join(videoDir, "selenium-1.mp4");
    const ftyp = mp4Box("ftyp", "isom".padEnd(24));
    const unfinishedMedia = Buffer.alloc(8);
    unfinishedMedia.write("mdat", 4, "ascii");
    await writeFile(source, Buffer.concat([ftyp, mp4Box("free", ""), unfinishedMedia]));
    await expect(waitForStableVideo(videoDir, "selenium-1", 1200)).resolves.toBeUndefined();

    await writeFile(source, finalizedMp4.subarray(0, -1));
    await expect(waitForStableVideo(videoDir, "selenium-1", 1200)).resolves.toBeUndefined();

    await writeFile(source, finalizedMp4);
    await expect(waitForStableVideo(videoDir, "selenium-1", 2500)).resolves.toBe(source);
  }, 8000);

  it("ends an isolated runner session and leaves its video for the server to collect", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "ci-agent-browser-cleanup-"));
    const videoDir = path.join(root, ".videos");
    const sessionDir = path.join(root, "task-1", "sessions", "session-1");
    await mkdir(videoDir, { recursive: true });
    await mkdir(sessionDir, { recursive: true });
    await writeFile(path.join(sessionDir, "session.json"), JSON.stringify({
      sessionName: "session-1",
      seleniumSessionId: "selenium-1",
      startedAt: Date.now(),
      recording: true,
    }));
    const requests: string[] = [];
    const grid = createServer((req, res) => {
      requests.push(`${req.method} ${req.url}`);
      res.writeHead(requests.length === 1 ? 200 : 404).end("{}");
    });
    await new Promise<void>(resolve => grid.listen(0, "127.0.0.1", resolve));
    const seleniumRemoteUrl = `http://127.0.0.1:${(grid.address() as { port: number }).port}/wd/hub`;
    await writeFile(path.join(videoDir, "selenium-1.mp4"), finalizedMp4);
    try {
      const { stderr } = await promisify(execFile)(process.execPath, ["docker/ci-agent-selenium.mjs", "end"], {
        env: { PATH: process.env.PATH, SELENIUM_REMOTE_URL: seleniumRemoteUrl,
          BROWSER_TASK_ARTIFACT_DIR: path.join(root, "task-1"), SELENIUM_VIDEO_DIR: path.join(root, "not-mounted") },
        timeout: 10_000,
      });
      expect(stderr).toContain("deferred to server cleanup");
      expect(requests).toEqual(["DELETE /wd/hub/session/selenium-1"]);
      await cleanupTerminalBrowserResources({ id: "task-1" }, {
        browserArtifactRoot: root, seleniumRemoteUrl, seleniumVideoDir: videoDir,
      });
      expect(requests).toEqual(["DELETE /wd/hub/session/selenium-1", "DELETE /wd/hub/session/selenium-1"]);
    } finally {
      grid.close();
    }
    await expect(access(path.join(videoDir, "selenium-1.mp4"))).rejects.toThrow();
    await expect(readFile(path.join(sessionDir, "videos", "session.mp4"))).resolves.toEqual(finalizedMp4);
    await expect(readFile(path.join(sessionDir, "session.json"), "utf8")).resolves.toBe("");
  });

  // a previous review review round 5 (medium, upgraded to resource exhaustion): the entry
  // guard demanded seleniumVideoDir, so a BROWSER_RECORDING_ENABLED=0
  // deployment that reasonably omits SELENIUM_VIDEO_DIR returned BEFORE the
  // recording flag was ever read. The Grid session was never DELETEd and
  // session.json never cleared, so Chrome/Grid slots accumulated after every
  // cancelled or crashed task until concurrency was exhausted.
  it.each([
    ["recording is off", false],
    ["recording was on for the session", undefined],
  ] as const)("releases the Grid session when no video dir is configured and %s", async (_label, recording) => {
    const root = await mkdtemp(path.join(tmpdir(), "ci-agent-browser-cleanup-"));
    const sessionDir = path.join(root, "task-1", "sessions", "session-1");
    await mkdir(sessionDir, { recursive: true });
    await writeFile(path.join(sessionDir, "session.json"), JSON.stringify({
      sessionName: "session-1",
      seleniumSessionId: "selenium-1",
      ...(recording === undefined ? {} : { recording }),
    }));
    const fetch = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetch);

    await cleanupTerminalBrowserResources({ id: "task-1" }, {
      browserArtifactRoot: root,
      seleniumRemoteUrl: "http://selenium:4444/wd/hub",
    });

    expect(fetch).toHaveBeenCalledWith("http://selenium:4444/wd/hub/session/selenium-1", expect.objectContaining({
      method: "DELETE",
    }));
    // The marker is retired too, so a later pass does not rediscover a session
    // that no longer exists on the Grid.
    await expect(readFile(path.join(sessionDir, "session.json"), "utf8")).resolves.toBe("");
  }, 5_000);

  // The guard is still a guard: without a Selenium URL there is nothing to
  // release, so nothing is touched.
  it("still does nothing when no Selenium URL is configured", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "ci-agent-browser-cleanup-"));
    const sessionDir = path.join(root, "task-1", "sessions", "session-1");
    await mkdir(sessionDir, { recursive: true });
    await writeFile(path.join(sessionDir, "session.json"), JSON.stringify({
      sessionName: "session-1",
      seleniumSessionId: "selenium-1",
      recording: false,
    }));
    const fetch = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetch);

    await cleanupTerminalBrowserResources({ id: "task-1" }, { browserArtifactRoot: root });

    expect(fetch).not.toHaveBeenCalled();
    await expect(access(path.join(sessionDir, "session.json"))).resolves.toBeUndefined();
  });

  it("skips the video wait entirely when the session recorded nothing", async () => {
    // Recording was off for this session and the agent never ran `end`, so
    // session.json survives. Without the per-session `recording` flag the
    // cleanup would poll waitForStableVideo for the full 60s and then fail the
    // whole task's cleanup; this test's 5s budget is what catches that.
    const root = await mkdtemp(path.join(tmpdir(), "ci-agent-browser-cleanup-"));
    const videoDir = path.join(root, ".videos");
    const sessionDir = path.join(root, "task-1", "sessions", "session-1");
    await mkdir(videoDir, { recursive: true });
    await mkdir(sessionDir, { recursive: true });
    await writeFile(path.join(sessionDir, "session.json"), JSON.stringify({
      sessionName: "session-1",
      seleniumSessionId: "selenium-1",
      recording: false,
    }));
    const fetch = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetch);

    await cleanupTerminalBrowserResources({ id: "task-1" }, {
      browserArtifactRoot: root,
      seleniumRemoteUrl: "http://selenium:4444/wd/hub",
      seleniumVideoDir: videoDir,
    });

    // The Grid session is still released, and the marker file is retired so a
    // later cleanup pass does not rediscover it.
    expect(fetch).toHaveBeenCalledWith("http://selenium:4444/wd/hub/session/selenium-1", expect.objectContaining({
      method: "DELETE",
    }));
    await expect(readFile(path.join(sessionDir, "session.json"), "utf8")).resolves.toBe("");
    await expect(access(path.join(sessionDir, "videos", "session.mp4"))).rejects.toThrow();
  }, 5_000);

  it("still waits for the video when the session record omits the recording flag", async () => {
    // Sessions written before the flag existed must keep recording-on
    // behaviour: absent is not false.
    const root = await mkdtemp(path.join(tmpdir(), "ci-agent-browser-cleanup-"));
    const videoDir = path.join(root, ".videos");
    const sessionDir = path.join(root, "task-1", "sessions", "session-1");
    await mkdir(videoDir, { recursive: true });
    await mkdir(sessionDir, { recursive: true });
    await writeFile(path.join(sessionDir, "session.json"), JSON.stringify({
      sessionName: "session-1",
      seleniumSessionId: "selenium-1",
    }));
    await writeFile(path.join(videoDir, "selenium-1.mp4"), finalizedMp4);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));

    await cleanupTerminalBrowserResources({ id: "task-1" }, {
      browserArtifactRoot: root,
      seleniumRemoteUrl: "http://selenium:4444/wd/hub",
      seleniumVideoDir: videoDir,
    });

    await expect(readFile(path.join(sessionDir, "videos", "session.mp4"))).resolves.toEqual(finalizedMp4);
  });

  it("treats an already moved video as cleaned", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "ci-agent-browser-cleanup-"));
    const videoDir = path.join(root, ".videos");
    const sessionDir = path.join(root, "task-1", "sessions", "session-1");
    await mkdir(path.join(sessionDir, "videos"), { recursive: true });
    await writeFile(path.join(sessionDir, "session.json"), JSON.stringify({
      sessionName: "session-1",
      seleniumSessionId: "selenium-1",
    }));
    await writeFile(path.join(sessionDir, "videos", "session.mp4"), "video");
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));

    await cleanupTerminalBrowserResources({ id: "task-1" }, {
      browserArtifactRoot: root,
      seleniumRemoteUrl: "http://selenium:4444/wd/hub",
      seleniumVideoDir: videoDir,
    });

    await expect(readFile(path.join(sessionDir, "videos", "session.mp4"), "utf8")).resolves.toBe("video");
    await expect(readFile(path.join(sessionDir, "session.json"), "utf8")).resolves.toBe("");
  });

  it("moves a video whose filename starts with the Selenium session id", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "ci-agent-browser-cleanup-"));
    const videoDir = path.join(root, ".videos");
    const sessionDir = path.join(root, "task-1", "sessions", "session-1");
    await mkdir(videoDir, { recursive: true });
    await mkdir(sessionDir, { recursive: true });
    await writeFile(path.join(sessionDir, "session.json"), JSON.stringify({
      sessionName: "session-1",
      seleniumSessionId: "selenium-1",
    }));
    await writeFile(path.join(videoDir, "selenium-1nullnull.mp4"), finalizedMp4);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));

    await cleanupTerminalBrowserResources({ id: "task-1" }, {
      browserArtifactRoot: root,
      seleniumRemoteUrl: "http://selenium:4444/wd/hub",
      seleniumVideoDir: videoDir,
    });

    await expect(access(path.join(videoDir, "selenium-1nullnull.mp4"))).rejects.toThrow();
    await expect(readFile(path.join(sessionDir, "videos", "session.mp4"))).resolves.toEqual(finalizedMp4);
  });

  it("cleans resources from the merge-request-scoped task directory", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "ci-agent-browser-cleanup-"));
    const videoDir = path.join(root, ".videos");
    const sessionDir = path.join(root, "mr", "7", "11", "task-1", "sessions", "session-1");
    await mkdir(path.join(sessionDir, "videos"), { recursive: true });
    await writeFile(path.join(sessionDir, "session.json"), JSON.stringify({
      sessionName: "session-1",
      seleniumSessionId: "selenium-1",
    }));
    await writeFile(path.join(sessionDir, "videos", "session.mp4"), "video");
    const fetch = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetch);

    await cleanupTerminalBrowserResources({
      id: "task-1",
      project: { id: 7, pathWithNamespace: "group/project" },
      mergeRequest: { iid: 11, sourceBranch: "feature", targetBranch: "main" },
    }, {
      browserArtifactRoot: root,
      seleniumRemoteUrl: "http://selenium:4444/wd/hub",
      seleniumVideoDir: videoDir,
    });

    expect(fetch).toHaveBeenCalledWith("http://selenium:4444/wd/hub/session/selenium-1", expect.objectContaining({
      method: "DELETE",
    }));
    await expect(readFile(path.join(sessionDir, "videos", "session.mp4"), "utf8")).resolves.toBe("video");
    await expect(readFile(path.join(sessionDir, "session.json"), "utf8")).resolves.toBe("");
  });

  it("does not release Grid sessions named in Docker Playwright MR artifacts", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "ci-agent-browser-cleanup-"));
    const dir = path.join(root, "task-1", "sessions", "session-1");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "session.json"), JSON.stringify({
      sessionName: "session-1", seleniumSessionId: "another-session", recording: false,
    }));
    const fetch = vi.fn(async () => new Response("{}"));
    vi.stubGlobal("fetch", fetch);
    await cleanupTerminalBrowserResources({
      id: "task-1", payload: { dockerPlaywrightReview: "task-1" },
      project: { id: 7, pathWithNamespace: "group/project" },
      mergeRequest: { iid: 11, sourceBranch: "feature", targetBranch: "main" },
    }, { browserArtifactRoot: root, seleniumRemoteUrl: "http://selenium:4444/wd/hub" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("falls back to the legacy root-level directory for an existing MR task", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "ci-agent-browser-cleanup-"));
    const videoDir = path.join(root, ".videos");
    const sessionDir = path.join(root, "task-1", "sessions", "session-1");
    await mkdir(path.join(sessionDir, "videos"), { recursive: true });
    await writeFile(path.join(sessionDir, "session.json"), JSON.stringify({
      sessionName: "session-1",
      seleniumSessionId: "selenium-1",
    }));
    await writeFile(path.join(sessionDir, "videos", "session.mp4"), "video");
    const fetch = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetch);

    await cleanupTerminalBrowserResources({
      id: "task-1",
      project: { id: 7, pathWithNamespace: "group/project" },
      mergeRequest: { iid: 11, sourceBranch: "feature", targetBranch: "main" },
    }, {
      browserArtifactRoot: root,
      seleniumRemoteUrl: "http://selenium:4444/wd/hub",
      seleniumVideoDir: videoDir,
    });

    expect(fetch).toHaveBeenCalledTimes(1);
    await expect(readFile(path.join(sessionDir, "session.json"), "utf8")).resolves.toBe("");
  });

  it("rejects a session.json name that does not match its enumerated directory", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "ci-agent-browser-cleanup-"));
    const videoDir = path.join(root, ".videos");
    const sessionDir = path.join(root, "task-1", "sessions", "session-1");
    const outsideDir = path.join(root, "outside");
    await mkdir(sessionDir, { recursive: true });
    await mkdir(path.join(outsideDir, "videos"), { recursive: true });
    await writeFile(path.join(sessionDir, "session.json"), JSON.stringify({
      sessionName: "../../outside",
      seleniumSessionId: "selenium-1",
    }));
    await writeFile(path.join(outsideDir, "videos", "session.mp4"), "video");
    await writeFile(path.join(outsideDir, "session.json"), "must-remain");
    const fetch = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetch);

    await cleanupTerminalBrowserResources({ id: "task-1" }, {
      browserArtifactRoot: root,
      seleniumRemoteUrl: "http://selenium:4444/wd/hub",
      seleniumVideoDir: videoDir,
    });

    expect(fetch).not.toHaveBeenCalled();
    await expect(readFile(path.join(outsideDir, "session.json"), "utf8")).resolves.toBe("must-remain");
  });

  it("rejects a symlinked sessions directory without touching its target", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "ci-agent-browser-cleanup-"));
    const taskDir = path.join(root, "task-1");
    const outsideSession = path.join(root, "outside", "session-1");
    await mkdir(taskDir, { recursive: true });
    await mkdir(path.join(outsideSession, "videos"), { recursive: true });
    await writeFile(path.join(outsideSession, "session.json"), JSON.stringify({
      sessionName: "session-1",
      seleniumSessionId: "selenium-1",
    }));
    await writeFile(path.join(outsideSession, "videos", "session.mp4"), "outside-video");
    await symlink(path.join(root, "outside"), path.join(taskDir, "sessions"));
    const fetch = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetch);

    await expect(cleanupTerminalBrowserResources({ id: "task-1" }, {
      browserArtifactRoot: root,
      seleniumRemoteUrl: "http://selenium:4444/wd/hub",
      seleniumVideoDir: path.join(root, ".videos"),
    })).rejects.toThrow("Unsafe browser artifact directory");

    expect(fetch).not.toHaveBeenCalled();
    await expect(readFile(path.join(outsideSession, "session.json"), "utf8")).resolves.toContain("selenium-1");
  });

  it("does not remove another session marker when the directory changes during Grid cleanup", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "ci-agent-browser-cleanup-"));
    const sessionDir = path.join(root, "task-1", "sessions", "session-1");
    const movedSessionDir = path.join(root, "task-1", "sessions", "session-1-moved");
    const victimDir = path.join(root, "victim");
    await mkdir(sessionDir, { recursive: true });
    await mkdir(victimDir, { recursive: true });
    await writeFile(path.join(sessionDir, "session.json"), JSON.stringify({
      sessionName: "session-1",
      seleniumSessionId: "selenium-1",
      recording: false,
    }));
    await writeFile(path.join(victimDir, "session.json"), "must-remain");

    let releaseFetch!: (response: Response) => void;
    let markFetchStarted!: () => void;
    const fetchStarted = new Promise<void>((resolve) => {
      markFetchStarted = resolve;
    });
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => {
      releaseFetch = resolve;
      markFetchStarted();
    })));

    const cleanup = cleanupTerminalBrowserResources({ id: "task-1" }, {
      browserArtifactRoot: root,
      seleniumRemoteUrl: "http://selenium:4444/wd/hub",
    });
    await fetchStarted;
    await rename(sessionDir, movedSessionDir);
    await symlink(victimDir, sessionDir);
    releaseFetch(new Response("{}", { status: 200 }));

    await expect(cleanup).rejects.toThrow("Failed to clean 1 browser session(s)");
    await expect(readFile(path.join(victimDir, "session.json"), "utf8")).resolves.toBe("must-remain");
    await expect(readFile(path.join(movedSessionDir, "session.json"), "utf8")).resolves.toContain("selenium-1");
  });

  it("does not accept a symlink as a staged Selenium video", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "ci-agent-browser-cleanup-"));
    const videoDir = path.join(root, ".videos");
    const outsideVideo = path.join(root, "outside.mp4");
    await mkdir(videoDir, { recursive: true });
    await writeFile(outsideVideo, "outside-video");
    await symlink(outsideVideo, path.join(videoDir, "selenium-1.mp4"));

    await expect(waitForStableVideo(videoDir, "selenium-1", 5)).resolves.toBeUndefined();
    await expect(readFile(outsideVideo, "utf8")).resolves.toBe("outside-video");
  });

  it("rejects empty and path-like Selenium session ids", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "ci-agent-browser-cleanup-"));
    const videoDir = path.join(root, ".videos");
    const first = path.join(root, "task-1", "sessions", "session-1");
    const second = path.join(root, "task-1", "sessions", "session-2");
    await mkdir(first, { recursive: true });
    await mkdir(second, { recursive: true });
    await writeFile(path.join(first, "session.json"), JSON.stringify({
      sessionName: "session-1",
      seleniumSessionId: "",
    }));
    await writeFile(path.join(second, "session.json"), JSON.stringify({
      sessionName: "session-2",
      seleniumSessionId: "../status",
    }));
    const fetch = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetch);

    await cleanupTerminalBrowserResources({ id: "task-1" }, {
      browserArtifactRoot: root,
      seleniumRemoteUrl: "http://selenium:4444/wd/hub",
      seleniumVideoDir: videoDir,
    });

    expect(fetch).not.toHaveBeenCalled();
  });

  it("cleans the Grid session when an external cancel terminalizes a running task", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "ci-agent-browser-cancel-"));
    const videoDir = path.join(root, ".videos");
    const store = new InMemoryStore();
    const task = await store.createTask({
      trigger: "SLASH_FIX",
      project: { id: 7, pathWithNamespace: "group/project" },
      mergeRequest: { iid: 11, sourceBranch: "feature", targetBranch: "main" },
      agent: "codex",
      payload: {},
    });
    await store.updateTask(task.id, { status: "RUNNING" });
    const sessionDir = path.join(root, "mr", "7", "11", task.id, "sessions", "session-1");
    await mkdir(path.join(sessionDir, "videos"), { recursive: true });
    await writeFile(path.join(sessionDir, "session.json"), JSON.stringify({
      sessionName: "session-1",
      seleniumSessionId: "selenium-1",
    }));
    await writeFile(path.join(sessionDir, "videos", "session.mp4"), "video");
    const fetch = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    const runner = { cancelTask: vi.fn(async () => undefined) } as unknown as DockerAgentRunner;
    const config = {
      browserArtifactRoot: root,
      seleniumRemoteUrl: "http://selenium:4444/wd/hub",
      seleniumVideoDir: videoDir,
    } as AppConfig;

    await expect(cancelTaskIfActive(
      task.id,
      store,
      "cancelled by test",
      undefined,
      undefined,
      runner,
      config,
    )).resolves.toBe(true);

    expect(runner.cancelTask).toHaveBeenCalledWith(task.id, "cancelled by test");
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    await vi.waitFor(async () => {
      await expect(readFile(path.join(sessionDir, "session.json"), "utf8")).resolves.toBe("");
    });
  });
});
