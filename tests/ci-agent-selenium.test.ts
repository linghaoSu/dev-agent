import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { promisify } from "node:util";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

// @ts-expect-error CLI helper is exported from a plain Node .mjs script.
import * as seleniumHelper from "../docker/ci-agent-selenium.mjs";

const {
  chromeArguments,
  mergeManifestSessions,
  moveVideo,
  wd,
  findElement,
  readText,
  evaluateScript,
  wrapScript,
  interact,
  recordingEnabled,
  sessionCapabilities,
  timelineEntry,
  exitCodeFor,
  failureLine,
  noSuchElement,
  capture,
  parseCommandArgs,
} = seleniumHelper;

const execFileAsync = promisify(execFile);

const ELEMENT_KEY = "element-6066-11e4-a52e-4f735466cecf";

type Call = { method: string; route: string; body?: unknown };

/**
 * In-memory WebDriver stand-in used in place of `wd`. Routes are matched on the
 * exact `<METHOD> <route>` string so a wrong path — the most likely typo in a
 * new command — fails rather than falling through to a permissive prefix match.
 */
function mockDriver(routes: Record<string, unknown>) {
  const calls: Call[] = [];
  const request = async (method: string, route: string, body?: unknown) => {
    calls.push({ method, route, body });
    const key = `${method} ${route}`;
    if (!(key in routes)) {
      throw Object.assign(new Error(`unrouted: ${key}`), { webdriverError: "unknown command" });
    }
    const value = routes[key];
    if (value instanceof Error) {
      throw value;
    }
    return value;
  };
  return { request, calls };
}

/** Minimal `fetch` stand-in so `wd`'s own transport contract can be pinned. */
function mockFetch(status: number, payload: unknown) {
  return async () => ({
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(payload),
  });
}

const session = { seleniumSessionId: "sel-1", sessionName: "session-1", startedAt: Date.now() };

describe("ci-agent-selenium wd transport", () => {
  it("unwraps the WebDriver value envelope", async () => {
    await expect(wd("GET", "/status", undefined, mockFetch(200, { value: { ready: true } }))).resolves.toEqual({ ready: true });
  });

  it("returns null rather than the envelope when a script legitimately returns null", async () => {
    // Regression guard: `json.value ?? json` used to leak `{value:null}`, which
    // made a `querySelector` miss parse as a truthy object.
    await expect(wd("POST", "/x", {}, mockFetch(200, { value: null }))).resolves.toBeNull();
    await expect(wd("POST", "/x", {}, mockFetch(200, { value: "" }))).resolves.toBe("");
    await expect(wd("POST", "/x", {}, mockFetch(200, { value: false }))).resolves.toBe(false);
    await expect(wd("POST", "/x", {}, mockFetch(200, { value: 0 }))).resolves.toBe(0);
  });

  it("lifts the WebDriver error fields off a failed response instead of dumping the body", async () => {
    const body = {
      value: {
        error: "no such element",
        message: "no such element: Unable to locate element: {\"selector\":\".x\"}",
        stacktrace: "#0 0x55\n#1 0x55\n#2 0x55",
      },
    };
    const error = await wd("POST", "/session/s/element", {}, mockFetch(404, body)).catch((caught: Error) => caught);
    expect((error as { webdriverError?: string }).webdriverError).toBe("no such element");
    expect((error as { status?: number }).status).toBe(404);
    // The stacktrace must not reach the message — that is the token cost this
    // whole change exists to avoid.
    expect((error as Error).message).not.toContain("stacktrace");
    expect((error as Error).message).not.toContain("#0 0x55");
  });

  it("still reports an unstructured HTTP failure", async () => {
    await expect(wd("GET", "/status", undefined, mockFetch(500, { oops: 1 }))).rejects.toThrow(/failed: 500/);
  });
});

describe("ci-agent-selenium element lookup", () => {
  it("accepts the W3C element key and the legacy one", async () => {
    const w3c = mockDriver({ "POST /session/sel-1/element": { [ELEMENT_KEY]: "el-1" } });
    await expect(findElement("sel-1", ".a", w3c.request)).resolves.toBe("el-1");
    const legacy = mockDriver({ "POST /session/sel-1/element": { ELEMENT: "el-2" } });
    await expect(findElement("sel-1", ".a", legacy.request)).resolves.toBe("el-2");
  });

  it("collapses a Grid 404 into a message naming the selector", async () => {
    // A real Grid answers a miss with HTTP 404, so this is the path that
    // actually runs in production — not the 200-with-empty-body case.
    const driver = mockDriver({
      "POST /session/sel-1/element": Object.assign(new Error("no such element: Unable to locate element"), {
        webdriverError: "no such element",
      }),
    });
    const error = await findElement("sel-1", ".missing", driver.request).catch((caught: Error) => caught);
    expect((error as Error).message).toBe("element not found: .missing");
    expect(exitCodeFor(error)).toBe(3);
  });

  it("rethrows an unrelated Grid error untouched", async () => {
    const driver = mockDriver({
      "POST /session/sel-1/element": Object.assign(new Error("invalid session id"), { webdriverError: "invalid session id" }),
    });
    await expect(findElement("sel-1", ".a", driver.request)).rejects.toThrow("invalid session id");
  });
});

describe("ci-agent-selenium text command", () => {
  it("reads an element's text through the W3C routes", async () => {
    const driver = mockDriver({
      "POST /session/sel-1/element": { [ELEMENT_KEY]: "el-1" },
      "GET /session/sel-1/element/el-1/text": "Saved",
    });
    await expect(readText("sel-1", ".toast", driver.request)).resolves.toBe("Saved");
    expect(driver.calls).toEqual([
      { method: "POST", route: "/session/sel-1/element", body: { using: "css selector", value: ".toast" } },
      { method: "GET", route: "/session/sel-1/element/el-1/text", body: undefined },
    ]);
  });

  it("coerces a non-string text payload to an empty string, never to [object Object]", async () => {
    const driver = mockDriver({
      "POST /session/sel-1/element": { [ELEMENT_KEY]: "el-1" },
      "GET /session/sel-1/element/el-1/text": null,
    });
    await expect(readText("sel-1", ".x", driver.request)).resolves.toBe("");
  });
});

describe("ci-agent-selenium eval command", () => {
  it("wraps a bare expression so it is not silently evaluated to null", async () => {
    // execute/sync runs the script as a function body, so an unwrapped bare
    // expression returns null — the single most likely agent mistake.
    expect(wrapScript("document.title")).toBe("return (document.title\n)");
    expect(wrapScript("const x = 1; return x")).toBe("const x = 1; return x");
    // A `return` inside a string/attribute must not confuse the detection.
    expect(wrapScript("document.querySelector('[data-return]')")).toContain("return (document.querySelector");
    // #62 adversarial review: a trailing semicolon is how anyone used to a JS
    // console writes an expression, but `return (document.title;)` does not
    // parse. Without stripping it the probe falls through to the function-body
    // path and the command prints `null` with exit 0 — an assertion failure
    // that reads like a real value.
    expect(wrapScript("document.title;")).toBe("return (document.title\n)");
    expect(wrapScript("document.querySelector('.ok') !== null;  ")).toBe(
      "return (document.querySelector('.ok') !== null\n)",
    );
    // Stripping the semicolon must not turn a statement body into an expression.
    expect(wrapScript("const x = 1; return x;")).toBe("const x = 1; return x;");
  });

  it("sends the wrapped script and returns the raw value", async () => {
    const driver = mockDriver({ "POST /session/sel-1/execute/sync": 3 });
    await expect(evaluateScript("sel-1", "document.querySelectorAll('li').length", driver.request)).resolves.toBe(3);
    expect(driver.calls[0]!.body).toEqual({
      script: "return (document.querySelectorAll('li').length\n)",
      args: [],
    });
  });

  it("preserves falsy return values distinctly and normalizes undefined to null", async () => {
    for (const value of [null, "", 0, false]) {
      const driver = mockDriver({ "POST /session/sel-1/execute/sync": value });
      await expect(evaluateScript("sel-1", "x", driver.request)).resolves.toBe(value);
    }
    const undef = mockDriver({ "POST /session/sel-1/execute/sync": undefined });
    await expect(evaluateScript("sel-1", "x", undef.request)).resolves.toBeNull();
  });

  it("classifies an in-page script error as exit code 4", async () => {
    const driver = mockDriver({
      "POST /session/sel-1/execute/sync": Object.assign(new Error("javascript error: x is not defined"), {
        webdriverError: "javascript error",
        webdriverMessage: "javascript error: x is not defined\n  (Session info: chrome=131)",
      }),
    });
    const error = await evaluateScript("sel-1", "x.y", driver.request).catch((caught: Error) => caught);
    expect(exitCodeFor(error)).toBe(4);
    expect(failureLine(error)).toBe("javascript error: x is not defined");
  });
});

describe("ci-agent-selenium click and fill", () => {
  it("clicks and writes exactly one timeline entry", async () => {
    const driver = mockDriver({
      "POST /session/sel-1/element": { [ELEMENT_KEY]: "el-1" },
      "GET /session/sel-1/url": "https://example.test/form",
      "POST /session/sel-1/element/el-1/click": null,
    });
    const appended: unknown[] = [];
    const result = await interact(session, "click", "#save", undefined, false, {
      request: driver.request,
      appendTimeline: async (_s: unknown, entry: unknown) => void appended.push(entry),
    });
    expect(driver.calls.map((call) => call.route)).toEqual([
      "/session/sel-1/element",
      "/session/sel-1/url",
      // Best-effort scrollIntoView (design-verification set); the stub has no
      // route for it and rejects, which must not disturb the click.
      "/session/sel-1/execute/sync",
      "/session/sel-1/element/el-1/click",
    ]);
    expect(appended).toHaveLength(1);
    expect(appended[0]).toMatchObject({
      action: "click #save",
      url: "https://example.test/form",
      status: "ok",
    });
    expect(result).toMatchObject({ sessionId: "sel-1" });
  });

  it("clears the field before typing so a second fill does not append", async () => {
    const driver = mockDriver({
      "POST /session/sel-1/element": { [ELEMENT_KEY]: "el-1" },
      "GET /session/sel-1/url": "https://example.test/form",
      "POST /session/sel-1/element/el-1/clear": null,
      "POST /session/sel-1/element/el-1/value": null,
    });
    await interact(session, "fill", "#q", "beta", false, {
      request: driver.request,
      appendTimeline: async () => {},
    });
    expect(driver.calls.map((call) => call.route)).toEqual([
      "/session/sel-1/element",
      "/session/sel-1/url",
      "/session/sel-1/element/el-1/clear",
      "/session/sel-1/element/el-1/value",
    ]);
    expect(driver.calls[3]!.body).toEqual({ text: "beta", value: ["b", "e", "t", "a"] });
  });

  it("keeps astral characters intact in the legacy per-character value form", async () => {
    const driver = mockDriver({
      "POST /session/sel-1/element": { [ELEMENT_KEY]: "el-1" },
      "GET /session/sel-1/url": "https://example.test/form",
      "POST /session/sel-1/element/el-1/clear": null,
      "POST /session/sel-1/element/el-1/value": null,
    });
    await interact(session, "fill", "#q", "a😀", false, { request: driver.request, appendTimeline: async () => {} });
    expect((driver.calls[3]!.body as { value: string[] }).value).toEqual(["a", "😀"]);
  });

  it("delegates to capture on --shot, still producing exactly one timeline row", async () => {
    const driver = mockDriver({
      "POST /session/sel-1/element": { [ELEMENT_KEY]: "el-1" },
      "GET /session/sel-1/url": "https://example.test/form",
      "POST /session/sel-1/element/el-1/click": null,
    });
    const appended: unknown[] = [];
    let captured: string | undefined;
    let capturedUrl: string | undefined;
    const result = await interact(session, "click", "#save", undefined, true, {
      request: driver.request,
      appendTimeline: async (_s: unknown, entry: unknown) => void appended.push(entry),
      capture: async (_s: unknown, action: string, url: string) => {
        captured = action;
        capturedUrl = url;
        return { sessionId: "sel-1", operationId: "op_1", screenshotPath: "p.png" };
      },
    });
    expect(captured).toBe("click #save");
    expect(capturedUrl).toBe("https://example.test/form");
    // capture() owns the row in this path; interact must not write a second one.
    expect(appended).toHaveLength(0);
    expect(result).toMatchObject({ screenshotPath: "p.png" });
  });

  it("keeps the interaction's timeline row when the --shot screenshot fails", async () => {
    // The click already landed and is NOT idempotent. If the screenshot failure
    // propagated, the command would exit non-zero with no timeline row and the
    // agent would retry — duplicate submit / create / delete.
    //
    // This drives the REAL capture() through interact's own default binding —
    // no injected `capture` — so the assertion covers the production wiring:
    // if interact stopped passing tolerateScreenshotFailure, this goes red.
    const driver = mockDriver({
      "POST /session/sel-1/element": { [ELEMENT_KEY]: "el-1" },
      "GET /session/sel-1/url": "https://example.test/form",
      "POST /session/sel-1/element/el-1/click": null,
      "POST /session/sel-1/execute/sync": "complete",
      "GET /session/sel-1/screenshot": new Error("GET /session/sel-1/screenshot failed: 404 no such window"),
    });
    const appended: Record<string, unknown>[] = [];
    const result = await interact(session, "click", "#save", undefined, true, {
      request: driver.request,
      appendTimeline: async (_s: unknown, entry: Record<string, unknown>) => void appended.push(entry),
    });
    // Exactly one row, and it records the interaction as having happened.
    expect(appended).toHaveLength(1);
    expect(appended[0]).toMatchObject({
      action: "click #save",
      url: "https://example.test/form",
    });
    expect(appended[0]!.screenshotError).toContain("no such window");
    // A row must never point at a PNG that was never written.
    expect(appended[0]!.screenshotPath).toBeUndefined();
    // The caller resolves (exit 0) so the click is never retried; the degraded
    // evidence is surfaced instead of being reported as a failed interaction.
    expect(result).toMatchObject({ operationId: appended[0]!.operationId });
    expect(result.screenshotError).toContain("no such window");
    expect(result.screenshotPath).toBeUndefined();
  });

  it("still fails a plain shot whose screenshot fails, since the image is the deliverable", async () => {
    // The tolerance must be scoped to the interaction path only. For `shot` /
    // `open` there is no non-idempotent action to protect, and a silently
    // missing screenshot would be a false-green validation.
    const driver = mockDriver({
      "POST /session/sel-1/execute/sync": "complete",
      "GET /session/sel-1/screenshot": new Error("boom"),
    });
    const appended: unknown[] = [];
    await expect(capture(session, "shot", undefined, {
      request: driver.request,
      appendTimeline: async (_s: unknown, entry: unknown) => void appended.push(entry),
    })).rejects.toThrow("boom");
    expect(appended).toEqual([]);
  });

  it("writes no timeline entry when the element is missing", async () => {
    const driver = mockDriver({
      "POST /session/sel-1/element": Object.assign(new Error("no such element"), { webdriverError: "no such element" }),
    });
    const appended: unknown[] = [];
    await expect(interact(session, "click", "#gone", undefined, false, {
      request: driver.request,
      appendTimeline: async (_s: unknown, entry: unknown) => void appended.push(entry),
    })).rejects.toThrow("element not found: #gone");
    // An artifact claiming an interaction that never happened is worse than none.
    expect(appended).toEqual([]);
  });

  it("writes no timeline entry when the element goes stale mid-interaction", async () => {
    const driver = mockDriver({
      "POST /session/sel-1/element": { [ELEMENT_KEY]: "el-1" },
      "GET /session/sel-1/url": "https://example.test/form",
      "POST /session/sel-1/element/el-1/click": Object.assign(new Error("stale element reference"), {
        webdriverError: "stale element reference",
      }),
    });
    const appended: unknown[] = [];
    await expect(interact(session, "click", "#x", undefined, false, {
      request: driver.request,
      appendTimeline: async (_s: unknown, entry: unknown) => void appended.push(entry),
    })).rejects.toThrow("stale element reference");
    expect(appended).toEqual([]);
  });
});

describe("ci-agent-selenium failure reporting", () => {
  it("maps WebDriver error kinds to stable exit codes", () => {
    expect(exitCodeFor(noSuchElement(".x"))).toBe(3);
    expect(exitCodeFor(Object.assign(new Error("s"), { webdriverError: "stale element reference" }))).toBe(3);
    expect(exitCodeFor(Object.assign(new Error("j"), { webdriverError: "javascript error" }))).toBe(4);
    expect(exitCodeFor(new Error("fetch failed"))).toBe(1);
  });

  it("prints one line, dropping any stacktrace tail", () => {
    expect(failureLine(Object.assign(new Error("boom"), {
      webdriverError: "javascript error",
      webdriverMessage: "javascript error: x is not defined\n#0 0x55\n#1 0x55",
    }))).toBe("javascript error: x is not defined");
    expect(failureLine(new Error("fetch failed"))).toBe("fetch failed");
  });
});

describe("ci-agent-selenium recording toggle", () => {
  it("defaults to enabled when the env var is absent or empty", () => {
    // runner-options.ts omits the key entirely unless the config is defined, so
    // absent MUST keep recording on or behaviour changes silently.
    expect(recordingEnabled(undefined)).toBe(true);
    expect(recordingEnabled("")).toBe(true);
    expect(recordingEnabled("1")).toBe(true);
    expect(recordingEnabled("true")).toBe(true);
  });

  it("disables only on an explicit off-ish value", () => {
    for (const raw of ["0", "false", "no", "off", " OFF ", "False"]) {
      expect(recordingEnabled(raw)).toBe(false);
    }
  });

  it("sends se:recordVideo as an explicit boolean, never omitting it", () => {
    expect(sessionCapabilities(undefined, true)).toMatchObject({ "se:recordVideo": true });
    // Grid 4.27's video sidecar only treats an EXPLICIT false as "do not
    // record"; omitting the capability leaves recording on, so a deployment
    // with BROWSER_RECORDING_ENABLED=0 would still produce orphan videos.
    expect("se:recordVideo" in sessionCapabilities(undefined, false)).toBe(true);
    expect(sessionCapabilities(undefined, false)["se:recordVideo"]).toBe(false);
    // The rest of the capability object must be unaffected either way.
    expect(sessionCapabilities("/p", false)).toMatchObject({ browserName: "chrome", acceptInsecureCerts: true });
  });

  it("persists the recording flag into session.json for the server's cleanup", async () => {
    // The server's terminal cleanup reads this field. Without it, a cancelled
    // or crashed task with recording off makes browser-cleanup.ts poll the full
    // 60s stability timeout for a video that was never recorded. Driving the
    // real `start` command (against a stub Grid) proves the field is actually
    // written, not merely computable.
    const root = await mkdtemp(path.join(os.tmpdir(), "ci-agent-selenium-"));
    const grid = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => {
        capturedCapabilities = body ? JSON.parse(body).capabilities?.alwaysMatch : undefined;
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ value: { sessionId: "sel-e2e" } }));
      });
    });
    let capturedCapabilities: Record<string, unknown> | undefined;
    await new Promise<void>((resolve) => grid.listen(0, "127.0.0.1", resolve));
    const port = (grid.address() as { port: number }).port;
    const markerPath = path.join(root, "sessions", "session-e2e", "session.json");
    await mkdir(path.dirname(markerPath), { recursive: true });
    await writeFile(markerPath, "");
    const previousMarker = await stat(markerPath);
    try {
      await execFileAsync(process.execPath, ["docker/ci-agent-selenium.mjs", "start"], {
        cwd: path.resolve(import.meta.dirname, ".."),
        env: {
          ...process.env,
          BROWSER_TASK_ARTIFACT_DIR: root,
          BROWSER_SESSION_ID: "session-e2e",
          SELENIUM_REMOTE_URL: `http://127.0.0.1:${port}`,
          BROWSER_RECORDING_ENABLED: "0",
        },
      });
      const written = JSON.parse(await readFile(markerPath, "utf8"));
      expect(written.recording).toBe(false);
      expect((await stat(markerPath)).ino).not.toBe(previousMarker.ino);
      // ...and the Grid was told explicitly not to record, rather than the key
      // being omitted (which Grid 4.27 reads as "record").
      expect(capturedCapabilities?.["se:recordVideo"]).toBe(false);
    } finally {
      await new Promise<void>((resolve) => grid.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  });

  it("skips the video scan entirely when recording is disabled", async () => {
    // SELENIUM_VIDEO_DIR points at a real staged video; with recording off
    // moveVideo must still return immediately rather than moving it.
    const root = await mkdtemp(path.join(os.tmpdir(), "ci-agent-selenium-"));
    const videoDir = path.join(root, ".videos");
    process.env.SELENIUM_VIDEO_DIR = videoDir;
    try {
      await mkdir(videoDir, { recursive: true });
      await writeFile(path.join(videoDir, "sel-1x.mp4"), "video");
      await expect(moveVideo(session, root, false)).resolves.toBeUndefined();
      await expect(access(path.join(videoDir, "sel-1x.mp4"))).resolves.toBeUndefined();
    } finally {
      delete process.env.SELENIUM_VIDEO_DIR;
      await rm(root, { recursive: true, force: true });
    }
  });

  it("omits videoPath from timeline entries when recording is disabled", () => {
    expect(timelineEntry(session, { action: "click #a" }, true)).toMatchObject({
      videoPath: "sessions/session-1/videos/session.mp4",
    });
    expect("videoPath" in timelineEntry(session, { action: "click #a" }, false)).toBe(false);
  });
});

describe("ci-agent-selenium usage", () => {
  /** Runs the CLI and returns the failure, asserting it did not exit 0. */
  async function expectFailure(argv: string[]): Promise<{ code: number; stderr: string }> {
    try {
      await execFileAsync(process.execPath, ["docker/ci-agent-selenium.mjs", ...argv], {
        cwd: path.resolve(import.meta.dirname, ".."),
        env: { ...process.env, BROWSER_TASK_ARTIFACT_DIR: "/tmp" },
      });
    } catch (error) {
      return error as { code: number; stderr: string };
    }
    throw new Error(`expected a non-zero exit for: ${argv.join(" ")}`);
  }

  it("rejects an unknown command and lists every supported one", async () => {
    const failure = await expectFailure(["bogus"]);
    expect(failure.code).toBe(2);
    for (const name of ["text <css>", "eval <script>", "click <css>", "fill <css> <value>"]) {
      expect(failure.stderr).toContain(name);
    }
  });

  it("rejects a selector-taking command with no selector, and fill with no value", async () => {
    for (const argv of [["text"], ["click"], ["click", "--shot"], ["fill", "#q"]]) {
      const failure = await expectFailure(argv);
      expect(failure.code, `expected usage exit for: ${argv.join(" ")}`).toBe(2);
    }
  });

  it("treats --shot as a trailing interaction flag only after required values", () => {
    expect(parseCommandArgs("fill", ["#field", "--shot"])).toEqual({
      positionals: ["#field", "--shot"],
      wantsShot: false,
    });
    expect(parseCommandArgs("fill", ["#field", "--shot", "--shot"])).toEqual({
      positionals: ["#field", "--shot"],
      wantsShot: true,
    });
    expect(parseCommandArgs("click", ["#save", "--shot"])).toEqual({
      positionals: ["#save"],
      wantsShot: true,
    });
    expect(parseCommandArgs("click", ["--shot"])).toEqual({
      positionals: [],
      wantsShot: true,
    });
    expect(parseCommandArgs("eval", ["--shot"])).toEqual({
      positionals: ["--shot"],
      wantsShot: false,
    });
  });

  it("rejects an empty first argument instead of validating the wrong page", async () => {
    // #62 adversarial review: `open ""` (an unset shell variable) used to pass
    // a `=== undefined` check, then skip navigation because the guard is falsy
    // — screenshotting whatever page was already open and exiting 0, recording
    // a stale or error page as a passing validation.
    for (const argv of [["open", ""], ["text", ""], ["click", ""], ["eval", ""], ["fill", "", "v"]]) {
      const failure = await expectFailure(argv);
      expect(failure.code, `expected usage exit for empty arg: ${argv.join(" ")}`).toBe(2);
    }
  });
});

describe("ci-agent-selenium manifest merging", () => {
  it("deduplicates sessions by session id while preserving other manifest fields", () => {
    expect(mergeManifestSessions({
      version: 1,
      sessions: [
        { sessionId: "keep", seleniumSessionId: "old" },
        { browserSessionId: "replace", seleniumSessionId: "stale" },
      ],
    }, {
      sessionId: "replace",
      browserSessionId: "replace",
      seleniumSessionId: "fresh",
    })).toEqual({
      version: 1,
      sessions: [
        { sessionId: "keep", seleniumSessionId: "old" },
        { sessionId: "replace", browserSessionId: "replace", seleniumSessionId: "fresh" },
      ],
    });
  });

  it("starts a sessions array when the existing manifest cannot provide one", () => {
    expect(mergeManifestSessions(null, { sessionId: "session-a" })).toEqual({
      sessions: [{ sessionId: "session-a" }],
    });
    expect(mergeManifestSessions({ sessions: "bad" }, { sessionId: "session-b" })).toEqual({
      sessions: [{ sessionId: "session-b" }],
    });
  });
});

describe("ci-agent-selenium chrome arguments", () => {
  it("adds an optional Chrome profile directory when configured", () => {
    expect(chromeArguments("/tmp/browser-profile")).toContain(
      "--user-data-dir=/tmp/browser-profile",
    );
    expect(chromeArguments(undefined).some((argument: string) => argument.startsWith("--user-data-dir="))).toBe(false);
  });
});

describe("ci-agent-selenium resource tracking", () => {
  it("writes a create event to resources.jsonl", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ci-agent-selenium-"));
    try {
      await execFileAsync(process.execPath, ["docker/ci-agent-selenium.mjs", "resource", "create", "user-a", "created"], {
        cwd: path.resolve(import.meta.dirname, ".."),
        env: { ...process.env, BROWSER_TASK_ARTIFACT_DIR: root },
      });

      const [line] = (await readFile(path.join(root, "resources.jsonl"), "utf8")).trim().split("\n");
      expect(JSON.parse(line)).toMatchObject({ event: "create", name: "user-a", note: "created" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("writes a cleanup event to resources.jsonl", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ci-agent-selenium-"));
    try {
      await execFileAsync(process.execPath, ["docker/ci-agent-selenium.mjs", "resource", "cleanup", "user-a", "removed"], {
        cwd: path.resolve(import.meta.dirname, ".."),
        env: { ...process.env, BROWSER_TASK_ARTIFACT_DIR: root },
      });

      const [line] = (await readFile(path.join(root, "resources.jsonl"), "utf8")).trim().split("\n");
      expect(JSON.parse(line)).toMatchObject({ event: "cleanup", name: "user-a", note: "removed" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("ci-agent-selenium video moving", () => {
  it("moves a video whose filename starts with the Selenium session id", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ci-agent-selenium-"));
    const videoDir = path.join(root, ".videos");
    const session = { seleniumSessionId: "selenium-1", sessionName: "session-1", startedAt: Date.now() };
    process.env.SELENIUM_VIDEO_DIR = videoDir;
    try {
      await mkdir(videoDir, { recursive: true });
      const video = Buffer.concat(["ftyp", "mdat", "moov"].map(kind => {
        const box = Buffer.alloc(9);
        box.writeUInt32BE(box.length);
        box.write(kind, 4, "ascii");
        box[8] = 1;
        return box;
      }));
      await writeFile(path.join(videoDir, `${session.seleniumSessionId}nullnull.mp4`), video);

      await expect(moveVideo(session, root)).resolves.toBe("sessions/session-1/videos/session.mp4");
      await expect(access(path.join(videoDir, `${session.seleniumSessionId}nullnull.mp4`))).rejects.toThrow();
      await expect(readFile(path.join(root, "sessions", "session-1", "videos", "session.mp4"))).resolves.toEqual(video);
    } finally {
      delete process.env.SELENIUM_VIDEO_DIR;
      await rm(root, { recursive: true, force: true });
    }
  });
});
