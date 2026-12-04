import { execFile } from "node:child_process";
import http from "node:http";
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, describe, expect, it } from "vitest";
// @ts-expect-error the ws dependency ships no type declarations in this repo.
import { WebSocketServer } from "ws";

// @ts-expect-error CLI helper is exported from a plain Node .mjs script.
import * as seleniumHelper from "../docker/ci-agent-selenium.mjs";

const { resolveKey, parseResizeArgs, parseShotArgs, parseScrollArgs, interact } = seleniumHelper;

const execFileAsync = promisify(execFile);
const CLI = path.resolve(import.meta.dirname, "..", "docker", "ci-agent-selenium.mjs");
const ELEMENT_KEY = "element-6066-11e4-a52e-4f735466cecf";

describe("resolveKey", () => {
  it("maps friendly names to WebDriver codepoints", () => {
    expect(resolveKey("Enter")).toBe("");
    expect(resolveKey("Escape")).toBe("");
    expect(resolveKey("Tab")).toBe("");
    expect(resolveKey("Backspace")).toBe("");
    expect(resolveKey("Delete")).toBe("");
    expect(resolveKey("ArrowUp")).toBe("");
    expect(resolveKey("ArrowDown")).toBe("");
    expect(resolveKey("ArrowLeft")).toBe("");
    expect(resolveKey("ArrowRight")).toBe("");
    expect(resolveKey("Space")).toBe("");
    expect(resolveKey("Home")).toBe("");
    expect(resolveKey("End")).toBe("");
    expect(resolveKey("PageUp")).toBe("");
    expect(resolveKey("PageDown")).toBe("");
  });

  it("passes single characters through", () => {
    expect(resolveKey("a")).toBe("a");
    expect(resolveKey("敲")).toBe("敲");
  });

  it("rejects unknown multi-char names and empty input", () => {
    expect(() => resolveKey("Bogus")).toThrow(/Unknown key name/);
    expect(() => resolveKey("")).toThrow(/key name/);
  });
});

describe("parseResizeArgs", () => {
  it("parses <w>x<h>", () => {
    expect(parseResizeArgs(["1280x720"])).toEqual({ width: 1280, height: 720, dpr: undefined, clearDpr: false });
  });

  it("parses --dpr and --clear-dpr", () => {
    expect(parseResizeArgs(["800x600", "--dpr", "2"]).dpr).toBe(2);
    expect(parseResizeArgs(["800x600", "--clear-dpr"]).clearDpr).toBe(true);
  });

  it("rejects bad sizes, bad dpr, unknown flags, and dpr conflicts", () => {
    expect(() => parseResizeArgs([])).toThrow(/width>x<height/);
    expect(() => parseResizeArgs(["800"])).toThrow(/width>x<height/);
    expect(() => parseResizeArgs(["800x600", "--dpr", "-1"])).toThrow(/positive number/);
    expect(() => parseResizeArgs(["800x600", "--bogus"])).toThrow(/Unknown resize option/);
    expect(() => parseResizeArgs(["800x600", "--dpr", "2", "--clear-dpr"])).toThrow(/mutually exclusive/);
  });
});

describe("parseShotArgs", () => {
  it("parses plain, label-only, and flag forms", () => {
    expect(parseShotArgs([])).toEqual({ label: undefined, selector: undefined, full: false });
    expect(parseShotArgs(["after-fix"])).toEqual({ label: "after-fix", selector: undefined, full: false });
    expect(parseShotArgs(["--selector", ".btn"])).toMatchObject({ selector: ".btn", full: false });
    expect(parseShotArgs(["crop", "--selector", ".btn"])).toMatchObject({ label: "crop", selector: ".btn" });
    expect(parseShotArgs(["--full"])).toMatchObject({ full: true });
    expect(parseShotArgs(["page", "--full"])).toMatchObject({ label: "page", full: true });
  });

  it("rejects --selector without value, extra positionals, and flag conflicts", () => {
    expect(() => parseShotArgs(["--selector"])).toThrow(/--selector requires/);
    expect(() => parseShotArgs(["a", "b"])).toThrow(/Unknown shot option/);
    expect(() => parseShotArgs(["--selector", ".btn", "--full"])).toThrow(/mutually exclusive/);
  });
});

describe("parseScrollArgs", () => {
  it("parses selector and --to coordinates", () => {
    expect(parseScrollArgs([".footer"])).toEqual({ selector: ".footer" });
    expect(parseScrollArgs(["--to", "100,400"])).toEqual({ to: { x: 100, y: 400 } });
  });

  it("rejects malformed coordinates and missing selector", () => {
    expect(() => parseScrollArgs(["--to", "100"])).toThrow(/<x>,<y>/);
    expect(() => parseScrollArgs([])).toThrow(/selector or --to/);
  });
});

describe("click scroll-into-view", () => {
  const session = { seleniumSessionId: "sel-1", sessionName: "session-1", startedAt: Date.now() };

  function driver(routes: Record<string, unknown>) {
    const calls: Array<{ method: string; route: string; body?: unknown }> = [];
    const request = async (method: string, route: string, body?: unknown) => {
      calls.push({ method, route, body });
      const key = `${method} ${route}`;
      if (!(key in routes)) {
        throw Object.assign(new Error(`unrouted: ${key}`), { webdriverError: "unknown command" });
      }
      if (routes[key] instanceof Error) {
        throw routes[key];
      }
      return routes[key];
    };
    return { request, calls };
  }

  it("centres the element via execute/sync with the W3C element ref before the click", async () => {
    const d = driver({
      "POST /session/sel-1/element": { [ELEMENT_KEY]: "el-1" },
      "GET /session/sel-1/url": "https://example.test/",
      "POST /session/sel-1/execute/sync": null,
      "POST /session/sel-1/element/el-1/click": null,
    });
    await interact(session, "click", "#save", undefined, false, { request: d.request, appendTimeline: async () => {} });
    const scroll = d.calls.find((call) => call.route.endsWith("/execute/sync"));
    expect(scroll!.body).toEqual({
      script: 'arguments[0].scrollIntoView({block:"center"})',
      args: [{ [ELEMENT_KEY]: "el-1" }],
    });
    expect(d.calls.findIndex((call) => call.route.endsWith("/execute/sync")))
      .toBeLessThan(d.calls.findIndex((call) => call.route.endsWith("/click")));
  });

  it("is best-effort: a failed scroll never turns a successful click into a failure", async () => {
    // WebDriver's own click algorithm scrolls into view, so the pre-scroll is
    // only a nicety for sticky chrome. A driver that rejects execute/sync must
    // not make click exit non-zero (the agent would retry a landed click).
    const d = driver({
      "POST /session/sel-1/element": { [ELEMENT_KEY]: "el-1" },
      "GET /session/sel-1/url": "https://example.test/",
      "POST /session/sel-1/element/el-1/click": null,
    });
    const appended: unknown[] = [];
    await expect(interact(session, "click", "#save", undefined, false, {
      request: d.request,
      appendTimeline: async (_s: unknown, entry: unknown) => void appended.push(entry),
    })).resolves.toMatchObject({ sessionId: "sel-1" });
    expect(appended).toHaveLength(1);
  });
});

describe("browser commands process-level", () => {
  let server: http.Server;
  let remoteUrl: string;
  const seleniumSessionId = "stub-session-2";
  const elementId = "elem-77";
  // Mutable record of what the stub saw, inspected by tests.
  const seen: Array<{ method: string; url: string; body?: unknown }> = [];
  // Scripts return values keyed by a marker the test controls.
  let waitPresent = false;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => { raw += chunk; });
      req.on("end", () => {
        const body = raw ? JSON.parse(raw) : undefined;
        seen.push({ method: req.method!, url: req.url!, body });
        const respond = (value: unknown) => {
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ value }));
        };
        const base = `/wd/hub/session/${seleniumSessionId}`;
        if (req.method === "GET" && req.url === `${base}/url`) {
          respond("http://app/");
          return;
        }
        if (req.method === "GET" && req.url === `${base}/title`) {
          respond("Stub Title");
          return;
        }
        if (req.method === "GET" && req.url === `${base}/source`) {
          respond("<html><body>src</body></html>");
          return;
        }
        if (req.method === "GET" && req.url === `${base}/element/${elementId}/screenshot`) {
          respond(Buffer.from("element-png").toString("base64"));
          return;
        }
        if (req.method === "POST" && req.url === `${base}/element`) {
          if (body.value === ".missing") {
            // WebDriver-shaped miss, exactly as a real Grid answers it.
            res.statusCode = 404;
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify({ value: { error: "no such element", message: "no such element: Unable to locate element: .missing\n  (Session info: chrome=131)" } }));
            return;
          }
          respond({ [ELEMENT_KEY]: elementId });
          return;
        }
        if (req.method === "POST" && [`${base}/element/${elementId}/click`, `${base}/element/${elementId}/clear`, `${base}/element/${elementId}/value`, `${base}/actions`, `${base}/window/rect`, `${base}/cookie`].includes(req.url!)) {
          respond(null);
          return;
        }
        if (req.method === "DELETE" && req.url === `${base}/cookie`) {
          respond(null);
          return;
        }
        if (req.method === "POST" && req.url === `${base}/se/log`) {
          respond([{ level: "SEVERE", message: "boom" }]);
          return;
        }
        if (req.method === "POST" && req.url === `${base}/execute/sync`) {
          const script: string = body.script;
          if (script === "return document.readyState") {
            respond("complete");
          } else if (script.startsWith("return !!document.querySelector")) {
            respond(waitPresent);
          } else if (script.includes("select.tagName")) {
            respond({ value: "b", text: "Beta" });
          } else if (script.includes("attribute.name")) {
            respond({ id: "x", class: "btn primary" });
          } else if (script.includes("outerHTML")) {
            respond("<button id=\"x\">Go</button>");
          } else {
            respond(null);
          }
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ value: { error: "unknown command", message: `unknown command: ${req.url}` } }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    remoteUrl = `http://127.0.0.1:${port}/wd/hub`;
  });

  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  async function makeArtifactRoot(extraSession: Record<string, unknown> = {}): Promise<string> {
    const root = await mkdtemp(path.join(os.tmpdir(), "ci-agent-browser-"));
    const session = { seleniumSessionId, sessionName: "stub", startedAt: Date.now(), ...extraSession };
    await mkdir(path.join(root, "sessions", "stub"), { recursive: true });
    await writeFile(path.join(root, "sessions", "stub", "session.json"), JSON.stringify(session));
    return root;
  }

  function env(root: string, extra: Record<string, string> = {}) {
    return { ...process.env, BROWSER_TASK_ARTIFACT_DIR: root, SELENIUM_REMOTE_URL: remoteUrl, BROWSER_SESSION_ID: "stub", ...extra };
  }

  async function timelineEntries(root: string) {
    const text = await readFile(path.join(root, "sessions", "stub", "timeline.jsonl"), "utf8");
    return text.trim().split("\n").map((line) => JSON.parse(line));
  }

  async function run(root: string, args: string[], extra: Record<string, string> = {}) {
    return execFileAsync(process.execPath, [CLI, ...args], { env: env(root, extra) });
  }

  async function runFailing(root: string, args: string[], extra: Record<string, string> = {}) {
    const failure = await run(root, args, extra).then(() => undefined, (error) => error as { code: number; stderr: string });
    if (!failure) {
      throw new Error(`expected a non-zero exit for: ${args.join(" ")}`);
    }
    return failure;
  }

  it("hover moves the pointer onto the element and records the page url", async () => {
    const root = await makeArtifactRoot();
    try {
      seen.length = 0;
      const { stdout } = await run(root, ["hover", ".btn"]);
      expect(JSON.parse(stdout)).toEqual({ hovered: ".btn" });
      const actions = seen.find((call) => call.url.endsWith("/actions"));
      expect((actions!.body as { actions: Array<{ actions: Array<{ origin: unknown }> }> }).actions[0]!.actions[0]!.origin)
        .toEqual({ [ELEMENT_KEY]: elementId });
      const entries = await timelineEntries(root);
      expect(entries.at(-1)).toMatchObject({ action: "hover .btn", status: "ok", url: "http://app/" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("focus resolves the element through WebDriver and focuses it in-page", async () => {
    const root = await makeArtifactRoot();
    try {
      seen.length = 0;
      const { stdout } = await run(root, ["focus", "#name"]);
      expect(JSON.parse(stdout)).toEqual({ focused: "#name" });
      const focusCall = seen.find((call) => call.url.endsWith("/execute/sync"));
      expect(focusCall!.body).toEqual({ script: "arguments[0].focus()", args: [{ [ELEMENT_KEY]: elementId }] });
      expect((await timelineEntries(root)).at(-1)).toMatchObject({ action: "focus #name", url: "http://app/" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("press sends a keyDown/keyUp pair with the resolved codepoint", async () => {
    const root = await makeArtifactRoot();
    try {
      seen.length = 0;
      const { stdout } = await run(root, ["press", "Enter"]);
      expect(JSON.parse(stdout)).toEqual({ pressed: "Enter" });
      const actions = seen.find((call) => call.url.endsWith("/actions"));
      expect((actions!.body as { actions: Array<{ actions: unknown[] }> }).actions[0]!.actions).toEqual([
        { type: "keyDown", value: "" },
        { type: "keyUp", value: "" },
      ]);
      expect((await timelineEntries(root)).at(-1)).toMatchObject({ action: "press Enter", url: "http://app/" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("press rejects an unknown key name with exit 2", async () => {
    const root = await makeArtifactRoot();
    try {
      const failure = await runFailing(root, ["press", "Bogus"]);
      expect(failure.code).toBe(2);
      expect(failure.stderr).toContain("Unknown key name");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("select picks an option and reports the chosen value/text", async () => {
    const root = await makeArtifactRoot();
    try {
      const { stdout } = await run(root, ["select", "#kind", "Beta"]);
      expect(JSON.parse(stdout)).toEqual({ selector: "#kind", selected: { value: "b", text: "Beta" } });
      expect((await timelineEntries(root)).at(-1)).toMatchObject({ action: "select #kind", value: "b", url: "http://app/" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("scroll centres a selector or scrolls to coordinates", async () => {
    const root = await makeArtifactRoot();
    try {
      seen.length = 0;
      expect(JSON.parse((await run(root, ["scroll", ".footer"])).stdout)).toEqual({ scrolled: ".footer" });
      const bySelector = seen.find((call) => call.url.endsWith("/execute/sync"));
      expect((bySelector!.body as { script: string }).script).toContain("scrollIntoView");
      seen.length = 0;
      expect(JSON.parse((await run(root, ["scroll", "--to", "0,400"])).stdout)).toEqual({ scrolled: { x: 0, y: 400 } });
      const byCoords = seen.find((call) => call.url.endsWith("/execute/sync"));
      expect(byCoords!.body).toEqual({ script: "window.scrollTo(arguments[0], arguments[1])", args: [0, 400] });
      expect((await timelineEntries(root)).map((entry) => entry.action)).toEqual(["scroll .footer", "scroll --to 0,400"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("exits 3 with one stderr line and no ok row when the element is missing", async () => {
    // Every selector-taking command routes through findElement, so a Grid 404
    // must collapse to the same retryable exit code as upstream's click/text.
    const root = await makeArtifactRoot();
    try {
      for (const argv of [["hover", ".missing"], ["focus", ".missing"], ["attrs", ".missing"], ["scroll", ".missing"], ["dom", ".missing"], ["shot", "--selector", ".missing"]]) {
        const failure = await runFailing(root, argv);
        expect(failure.code, `exit for ${argv.join(" ")}`).toBe(3);
        expect(failure.stderr.trim()).toBe("no such element: element not found: .missing");
      }
      const entries = await timelineEntries(root);
      expect(entries.every((entry) => entry.status === "error")).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("wait succeeds when the selector is present", async () => {
    const root = await makeArtifactRoot();
    try {
      waitPresent = true;
      const { stdout } = await run(root, ["wait", ".ready"]);
      expect(JSON.parse(stdout)).toEqual({ selector: ".ready", present: true });
      const entries = await timelineEntries(root);
      expect(entries.at(-1)).toMatchObject({ action: "wait .ready", status: "ok" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("wait --gone succeeds when the selector is absent", async () => {
    const root = await makeArtifactRoot();
    try {
      waitPresent = false;
      const { stdout } = await run(root, ["wait", ".spinner", "--gone"]);
      expect(JSON.parse(stdout)).toEqual({ selector: ".spinner", present: false });
      const entries = await timelineEntries(root);
      expect(entries.at(-1)).toMatchObject({ action: "wait .spinner --gone", status: "ok" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("wait exits 1 with a timeline error on timeout", async () => {
    const root = await makeArtifactRoot();
    try {
      waitPresent = false;
      const failure = await runFailing(root, ["wait", ".never", "--timeout", "600"]);
      expect(failure.code).toBe(1);
      expect(failure.stderr.trim()).toBe("wait timed out after 600ms: .never did not appear");
      const entries = await timelineEntries(root);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({ action: "wait .never", status: "error" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 15000);

  it("wait rejects a bad flag with exit 2", async () => {
    const root = await makeArtifactRoot();
    try {
      expect((await runFailing(root, ["wait", ".x", "--bogus"])).code).toBe(2);
      expect((await runFailing(root, ["wait", ".x", "--timeout", "soon"])).code).toBe(2);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("attrs and dom read through the element ref; dom truncates at --max-bytes", async () => {
    const root = await makeArtifactRoot();
    try {
      expect(JSON.parse((await run(root, ["attrs", "#x"])).stdout)).toEqual({ selector: "#x", attrs: { id: "x", class: "btn primary" } });
      const full = JSON.parse((await run(root, ["dom", "#x"])).stdout);
      expect(full).toEqual({ bytes: 26, truncated: false, html: "<button id=\"x\">Go</button>" });
      const truncated = JSON.parse((await run(root, ["dom", "#x", "--max-bytes", "7"])).stdout);
      expect(truncated).toMatchObject({ truncated: true, html: "<button\n<!-- truncated -->" });
      const page = JSON.parse((await run(root, ["dom"])).stdout);
      expect(page.html).toBe("<html><body>src</body></html>");
      expect((await runFailing(root, ["dom", "--max-bytes", "0"])).code).toBe(2);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("resize without --dpr posts window rect only", async () => {
    const root = await makeArtifactRoot();
    try {
      seen.length = 0;
      const { stdout } = await run(root, ["resize", "1280x720"]);
      expect(JSON.parse(stdout)).toEqual({ width: 1280, height: 720 });
      const rect = seen.find((call) => call.url.endsWith("/window/rect"));
      expect(rect!.body).toEqual({ width: 1280, height: 720 });
      const entries = await timelineEntries(root);
      expect(entries.at(-1)).toMatchObject({ action: "resize 1280x720", status: "ok", url: "http://app/" });
      expect((await runFailing(root, ["resize", "wide"])).code).toBe(2);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("cookie set redacts the value in stdout and timeline", async () => {
    const root = await makeArtifactRoot();
    try {
      seen.length = 0;
      const { stdout } = await run(root, ["cookie", "set", "auth", "super-secret-token", "--domain", "app.local"]);
      expect(JSON.parse(stdout)).toEqual({ name: "auth", value: "<redacted>" });
      expect(stdout).not.toContain("super-secret-token");
      const post = seen.find((call) => call.method === "POST" && call.url.endsWith("/cookie"));
      expect(post!.body).toEqual({ cookie: { name: "auth", value: "super-secret-token", domain: "app.local", path: "/" } });
      const raw = await readFile(path.join(root, "sessions", "stub", "timeline.jsonl"), "utf8");
      expect(raw).not.toContain("super-secret-token");
      const entries = raw.trim().split("\n").map((line) => JSON.parse(line));
      expect(entries.at(-1)).toMatchObject({ action: "cookie set auth", valueRedacted: true, url: "http://app/" });
      expect(JSON.parse((await run(root, ["cookie", "clear"])).stdout)).toEqual({ cleared: true });
      expect((await runFailing(root, ["cookie", "set", "auth"])).code).toBe(2);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("storage set redacts the value in stdout and timeline", async () => {
    const root = await makeArtifactRoot();
    try {
      const { stdout } = await run(root, ["storage", "set", "local", "token", "another-secret"]);
      expect(JSON.parse(stdout)).toEqual({ area: "local", key: "token", value: "<redacted>" });
      expect(stdout).not.toContain("another-secret");
      const raw = await readFile(path.join(root, "sessions", "stub", "timeline.jsonl"), "utf8");
      expect(raw).not.toContain("another-secret");
      const entries = raw.trim().split("\n").map((line) => JSON.parse(line));
      expect(entries.at(-1)).toMatchObject({ action: "storage set local token", valueRedacted: true, url: "http://app/" });
      expect(JSON.parse((await run(root, ["storage", "clear", "session"])).stdout)).toEqual({ cleared: "session" });
      expect((await runFailing(root, ["storage", "set", "cloud", "k", "v"])).code).toBe(2);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("url and title read back from the hub", async () => {
    const root = await makeArtifactRoot();
    try {
      const { stdout: urlOut } = await run(root, ["url"]);
      expect(JSON.parse(urlOut)).toEqual({ url: "http://app/" });
      const { stdout: titleOut } = await run(root, ["title"]);
      expect(JSON.parse(titleOut)).toEqual({ title: "Stub Title" });
      const entries = await timelineEntries(root);
      expect(entries.map((entry) => entry.action)).toEqual(["url", "title"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("console fetches browser log entries via /se/log", async () => {
    const root = await makeArtifactRoot();
    try {
      const { stdout } = await run(root, ["console"]);
      expect(JSON.parse(stdout)).toEqual({ entries: [{ level: "SEVERE", message: "boom" }] });
      const entries = await timelineEntries(root);
      expect(entries.at(-1)).toMatchObject({ action: "console", entryCount: 1 });
      expect(JSON.parse((await run(root, ["console", "--clear"])).stdout)).toEqual({ cleared: true, drained: 1 });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("force-state fails with exit 1 and the ws URL when CDP is unreachable", async () => {
    const root = await makeArtifactRoot();
    try {
      const failure = await runFailing(root, ["force-state", ".btn", "hover"], { CDP_CONNECT_TIMEOUT_MS: "2000" });
      expect(failure.code).toBe(1);
      const wsUrl = `${remoteUrl.replace("http:", "ws:").replace(/\/wd\/hub$/, "")}/session/${seleniumSessionId}/se/cdp`;
      expect(failure.stderr).toContain(wsUrl);
      const entries = await timelineEntries(root);
      expect(entries.at(-1)).toMatchObject({ action: "force-state .btn hover", status: "error" });
      expect((await runFailing(root, ["force-state", ".btn", "glowing"])).code).toBe(2);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 20000);

  it("shot --selector writes the element screenshot and records the url", async () => {
    const root = await makeArtifactRoot();
    try {
      const { stdout } = await run(root, ["shot", "crop", "--selector", ".btn"]);
      const parsed = JSON.parse(stdout);
      expect(parsed.screenshotPath).toMatch(/^sessions\/stub\/screenshots\/op_.*-element\.png$/);
      expect((await readFile(path.join(root, parsed.screenshotPath), "utf8"))).toBe("element-png");
      expect((await timelineEntries(root)).at(-1)).toMatchObject({
        action: "shot crop --selector .btn",
        screenshotPath: parsed.screenshotPath,
        url: "http://app/",
      });
      expect((await runFailing(root, ["shot", "--selector", ".btn", "--full"])).code).toBe(2);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("shot --full captures via a CDP stub and writes the png", async () => {
    // 1x1 transparent PNG.
    const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
    const cdp = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((resolve) => cdp.once("listening", resolve));
    cdp.on("connection", (socket: { on: (event: string, handler: (data: Buffer) => void) => void; send: (text: string) => void }) => {
      socket.on("message", (data: Buffer) => {
        const message = JSON.parse(data.toString());
        const result = message.method === "Page.captureScreenshot" ? { data: pngBase64 } : {};
        socket.send(JSON.stringify({ id: message.id, result }));
      });
    });
    const cdpUrl = `ws://127.0.0.1:${(cdp.address() as AddressInfo).port}/cdp`;
    const root = await makeArtifactRoot({ cdpUrl });
    try {
      const { stdout } = await run(root, ["shot", "landing", "--full"]);
      const parsed = JSON.parse(stdout);
      expect(parsed.screenshotPath).toMatch(/^sessions\/stub\/screenshots\/op_.*\.png$/);
      const written = await readFile(path.join(root, parsed.screenshotPath));
      expect(written.equals(Buffer.from(pngBase64, "base64"))).toBe(true);
      const entries = await timelineEntries(root);
      expect(entries.at(-1)).toMatchObject({ action: "shot landing --full", screenshotPath: parsed.screenshotPath, url: "http://app/" });
    } finally {
      await rm(root, { recursive: true, force: true });
      await new Promise<void>((resolve) => cdp.close(() => resolve()));
    }
  }, 20000);

  it("shot --full works when the CLI runs outside the repo without node_modules (runner image layout)", async () => {
    // Mirror the Runner image's /usr/local/bin: the CLI and local MP4 helper,
    // without node_modules. CDP commands must use Node's built-in WebSocket.
    const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
    const cdp = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((resolve) => cdp.once("listening", resolve));
    cdp.on("connection", (socket: { on: (event: string, handler: (data: Buffer) => void) => void; send: (text: string) => void }) => {
      socket.on("message", (data: Buffer) => {
        const message = JSON.parse(data.toString());
        const result = message.method === "Page.captureScreenshot" ? { data: pngBase64 } : {};
        socket.send(JSON.stringify({ id: message.id, result }));
      });
    });
    const cdpUrl = `ws://127.0.0.1:${(cdp.address() as AddressInfo).port}/cdp`;
    const root = await makeArtifactRoot({ cdpUrl });
    // realpath: on macOS os.tmpdir() is a symlink (/tmp -> /private/tmp) and the
    // CLI's `process.argv[1] === fileURLToPath(import.meta.url)` entrypoint guard
    // compares resolved paths; /usr/local/bin in the runner image is not a symlink.
    const binDir = await realpath(await mkdtemp(path.join(os.tmpdir(), "ci-agent-selenium-bin-")));
    const detachedCli = path.join(binDir, "ci-agent-selenium");
    try {
      await copyFile(CLI, detachedCli);
      await copyFile(path.join(path.dirname(CLI), "selenium-mp4.mjs"), path.join(binDir, "selenium-mp4.mjs"));
      const { stdout } = await execFileAsync(process.execPath, [detachedCli, "shot", "detached", "--full"], {
        cwd: binDir,
        env: env(root),
      });
      const parsed = JSON.parse(stdout);
      const written = await readFile(path.join(root, parsed.screenshotPath));
      expect(written.equals(Buffer.from(pngBase64, "base64"))).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(binDir, { recursive: true, force: true });
      await new Promise<void>((resolve) => cdp.close(() => resolve()));
    }
  }, 20000);

  it("resize --dpr verifies the override over CDP and holds it in a dpr daemon", async () => {
    const methods: string[] = [];
    const cdp = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((resolve) => cdp.once("listening", resolve));
    cdp.on("connection", (socket: { on: (event: string, handler: (data: Buffer) => void) => void; send: (text: string) => void }) => {
      socket.on("message", (data: Buffer) => {
        const message = JSON.parse(data.toString());
        methods.push(message.method);
        socket.send(JSON.stringify({ id: message.id, result: {} }));
      });
    });
    const cdpUrl = `ws://127.0.0.1:${(cdp.address() as AddressInfo).port}/cdp`;
    const root = await makeArtifactRoot({ cdpUrl });
    try {
      const { stdout } = await run(root, ["resize", "800x600", "--dpr", "2"]);
      expect(JSON.parse(stdout)).toEqual({ width: 800, height: 600, dpr: 2 });
      expect(methods).toContain("Emulation.setDeviceMetricsOverride");
      const state = JSON.parse(await readFile(path.join(root, "sessions", "stub", "dpr.json"), "utf8"));
      expect(state).toMatchObject({ width: 800, height: 600, dpr: 2, cdpUrl });
      expect(typeof state.pid).toBe("number");
      expect((await timelineEntries(root)).at(-1)).toMatchObject({ action: "resize 800x600", dpr: 2, url: "http://app/" });
      // --clear-dpr stops the daemon and removes its state file.
      const cleared = JSON.parse((await run(root, ["resize", "800x600", "--clear-dpr"])).stdout);
      expect(cleared).toEqual({ width: 800, height: 600, clearedDpr: true });
      await expect(readFile(path.join(root, "sessions", "stub", "dpr.json"))).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
      await new Promise<void>((resolve) => cdp.close(() => resolve()));
    }
  }, 20000);
});
