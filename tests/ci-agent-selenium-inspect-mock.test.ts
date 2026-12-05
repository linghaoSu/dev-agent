import { execFile } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

// @ts-expect-error CLI helper is exported from a plain Node .mjs script.
import * as seleniumHelper from "../docker/ci-agent-selenium.mjs";

const { parseInspectArgs, validateFixtures, deriveCdpUrl, resolveCdpUrl, matchesFixture, loadWebSocket } = seleniumHelper;

const execFileAsync = promisify(execFile);
const CLI = path.resolve(import.meta.dirname, "..", "docker", "ci-agent-selenium.mjs");

describe("parseInspectArgs", () => {
  it("parses a bare selector with defaults", () => {
    const parsed = parseInspectArgs([".btn"]);
    expect(parsed.selector).toBe(".btn");
    expect(parsed.all).toBe(false);
    expect(parsed.styles).toContain("color");
    expect(parsed.styles).toContain("border-left-color");
    expect(parsed.styles).toHaveLength(25);
  });

  it("parses --styles overrides with trimming and empty dropping", () => {
    expect(parseInspectArgs([".btn", "--styles", " color , , font-size "]).styles).toEqual(["color", "font-size"]);
  });

  it("parses --all", () => {
    expect(parseInspectArgs([".btn", "--all"]).all).toBe(true);
  });

  it("rejects missing selector, empty styles list, and unknown flags", () => {
    expect(() => parseInspectArgs([])).toThrow(/selector/);
    expect(() => parseInspectArgs(["--all"])).toThrow(/selector/);
    expect(() => parseInspectArgs([".btn", "--styles", " , "])).toThrow(/no CSS properties/);
    expect(() => parseInspectArgs([".btn", "--styles"])).toThrow(/comma-separated/);
    expect(() => parseInspectArgs([".btn", "--bogus"])).toThrow(/Unknown inspect option/);
  });
});

describe("validateFixtures", () => {
  it("normalizes a valid fixture list with defaults", () => {
    expect(validateFixtures([
      { urlPattern: "*/api/users*", method: "get", body: { ok: true } },
      { urlPattern: "*/health", body: "up", status: 503, contentType: "text/x-health" },
    ])).toEqual([
      { urlPattern: "*/api/users*", method: "GET", status: 200, body: '{"ok":true}', contentType: "application/json" },
      { urlPattern: "*/health", status: 503, body: "up", contentType: "text/x-health" },
    ]);
  });

  it("rejects invalid shapes with indexed messages", () => {
    expect(() => validateFixtures({} as unknown)).toThrow(/JSON array/);
    expect(() => validateFixtures(["nope"])).toThrow(/fixture\[0\]: must be an object/);
    expect(() => validateFixtures([{ body: "x" }])).toThrow(/fixture\[0\]: urlPattern/);
    expect(() => validateFixtures([{ urlPattern: "*", body: "x" }, { urlPattern: "*" }])).toThrow(/fixture\[1\]: body is required/);
    expect(() => validateFixtures([{ urlPattern: "*", body: 5 }])).toThrow(/fixture\[0\]: body must be a string/);
    expect(() => validateFixtures([{ urlPattern: "*", body: "x", status: 42 }])).toThrow(/fixture\[0\]: status/);
    expect(() => validateFixtures([{ urlPattern: "*", body: "x", status: 200.5 }])).toThrow(/fixture\[0\]: status/);
    expect(() => validateFixtures([{ urlPattern: "*", body: "x", method: "" }])).toThrow(/fixture\[0\]: method/);
    expect(() => validateFixtures([{ urlPattern: "*", body: "x", contentType: "" }])).toThrow(/fixture\[0\]: contentType/);
  });
});

describe("CDP url resolution", () => {
  it("derives ws url from http remote and strips /wd/hub", () => {
    expect(deriveCdpUrl("http://selenium:4444/wd/hub", "abc")).toBe("ws://selenium:4444/session/abc/se/cdp");
  });

  it("derives wss url from https remote", () => {
    expect(deriveCdpUrl("https://grid.example.com/wd/hub/", "abc")).toBe("wss://grid.example.com/session/abc/se/cdp");
  });

  it("handles remotes without /wd/hub", () => {
    expect(deriveCdpUrl("http://localhost:4444", "s1")).toBe("ws://localhost:4444/session/s1/se/cdp");
  });

  it("prefers the persisted se:cdp capability", () => {
    const session = { seleniumSessionId: "s1", sessionName: "n", startedAt: 0, cdpUrl: "ws://node:4444/session/s1/se/cdp" };
    expect(resolveCdpUrl(session, "http://hub:4444/wd/hub")).toBe("ws://node:4444/session/s1/se/cdp");
    expect(resolveCdpUrl({ seleniumSessionId: "s1" }, "http://hub:4444/wd/hub")).toBe("ws://hub:4444/session/s1/se/cdp");
  });
});

describe("matchesFixture", () => {
  it("matches CDP-style wildcards", () => {
    expect(matchesFixture({ urlPattern: "*/api/users*" }, { url: "http://x/api/users?id=1", method: "GET" })).toBe(true);
    expect(matchesFixture({ urlPattern: "*/api/users" }, { url: "http://x/api/users/extra", method: "GET" })).toBe(false);
    expect(matchesFixture({ urlPattern: "http://x/exact" }, { url: "http://x/exact", method: "GET" })).toBe(true);
    // Regex metacharacters in the pattern are literal.
    expect(matchesFixture({ urlPattern: "http://x/a.b" }, { url: "http://x/aXb", method: "GET" })).toBe(false);
  });

  it("filters by method when given", () => {
    expect(matchesFixture({ urlPattern: "*", method: "POST" }, { url: "http://x/", method: "post" })).toBe(true);
    expect(matchesFixture({ urlPattern: "*", method: "POST" }, { url: "http://x/", method: "GET" })).toBe(false);
    expect(matchesFixture({ urlPattern: "*" }, { url: "http://x/", method: "DELETE" })).toBe(true);
  });
});

// The ws dependency ships no type declarations in this repo.
// @ts-expect-error implicit any module
const wsPackage = async () => (await import("ws")).default;

describe("loadWebSocket", () => {
  it("prefers the Node built-in WebSocket so the runner image needs no node_modules", async () => {
    // The runner’s Node runtime exposes a global WebSocket; the CDP
    // helpers must not depend on the `ws` package being installed next to
    // the script in /usr/local/bin.
    expect(typeof globalThis.WebSocket).toBe("function");
    const Impl = await loadWebSocket();
    expect(Impl).not.toBe(await wsPackage());
    expect(typeof Impl.prototype.on).toBe("function");
    expect(typeof Impl.prototype.once).toBe("function");
    expect(typeof Impl.prototype.terminate).toBe("function");
  });

  it("sends a bearer header through the actual Node WebSocket upgrade", async () => {
    // @ts-expect-error ws is installed without declarations in this repository.
    const { WebSocketServer } = await import("ws");
    const listener = http.createServer();
    const upstream = new WebSocketServer({ noServer: true });
    const authorization = `Bearer ${"a".repeat(64)}`;
    const received: Array<string | undefined> = [];
    listener.on("upgrade", (request, socket, head) => {
      received.push(request.headers.authorization);
      if (request.headers.authorization !== authorization) {
        socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
        return;
      }
      upstream.handleUpgrade(request, socket, head, () => undefined);
    });
    listener.listen(0, "127.0.0.1");
    await once(listener, "listening");
    const url = `ws://127.0.0.1:${(listener.address() as AddressInfo).port}`;
    const Impl = await loadWebSocket();
    try {
      const connect = (headers?: { authorization: string }) => new Promise<boolean>((resolve, reject) => {
        const socket = new Impl(url, headers && { headers });
        const deadline = setTimeout(() => {
          socket.terminate();
          reject(new Error("Timed out waiting for the loopback upgrade"));
        }, 2_000);
        const finish = (opened: boolean) => {
          clearTimeout(deadline);
          socket.terminate();
          resolve(opened);
        };
        socket.once("open", () => finish(true));
        socket.once("error", () => finish(false));
      });
      expect(await connect()).toBe(false);
      expect(await connect({ authorization })).toBe(true);
      expect(received).toEqual([undefined, authorization]);
    } finally {
      for (const socket of upstream.clients) socket.terminate();
      await new Promise<void>(resolve => upstream.close(() => listener.close(() => resolve())));
    }
  });

  it("falls back to the ws package only when no global WebSocket exists", async () => {
    expect(await loadWebSocket(null)).toBe(await wsPackage());
  });
});

describe("inspect / mock process-level", () => {
  let server: http.Server;
  let remoteUrl: string;
  const seleniumSessionId = "stub-session-1";
  const cannedMatches = [
    { rect: { x: 1, y: 2, width: 30, height: 40 }, styles: { color: "rgb(0, 0, 0)" } },
  ];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const respond = (value: unknown) => {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ value }));
      };
      if (req.method === "GET" && req.url === `/wd/hub/session/${seleniumSessionId}/url`) {
        respond("http://app/");
        return;
      }
      if (req.method === "POST" && req.url === `/wd/hub/session/${seleniumSessionId}/execute/sync`) {
        let body = "";
        req.on("data", (chunk) => { body += chunk; });
        req.on("end", () => {
          const parsed = JSON.parse(body);
          if (parsed.script === "return document.readyState") {
            respond("complete");
            return;
          }
          if (parsed.args?.[0] === ".missing") {
            respond({ matches: [] });
            return;
          }
          respond({ matches: cannedMatches });
        });
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ value: { error: "unknown command", message: `unknown command: ${req.url}` } }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    remoteUrl = `http://127.0.0.1:${port}/wd/hub`;
  });

  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  async function makeArtifactRoot(): Promise<string> {
    const root = await mkdtemp(path.join(os.tmpdir(), "ci-agent-inspect-"));
    const session = { seleniumSessionId, sessionName: "stub", startedAt: Date.now() };
    await mkdir(path.join(root, "sessions", "stub"), { recursive: true });
    await writeFile(path.join(root, "sessions", "stub", "session.json"), JSON.stringify(session));
    return root;
  }

  function env(root: string, extra: Record<string, string> = {}) {
    return { ...process.env, BROWSER_TASK_ARTIFACT_DIR: root, SELENIUM_REMOTE_URL: remoteUrl, BROWSER_SESSION_ID: "stub", ...extra };
  }

  it("runs inspect against a stub hub, printing matches and appending a timeline entry", async () => {
    const root = await makeArtifactRoot();
    try {
      const { stdout } = await execFileAsync(process.execPath, [CLI, "inspect", ".btn"], { env: env(root) });
      expect(JSON.parse(stdout)).toEqual({ selector: ".btn", matches: cannedMatches });
      const [line] = (await readFile(path.join(root, "sessions", "stub", "timeline.jsonl"), "utf8")).trim().split("\n");
      expect(JSON.parse(line)).toMatchObject({ action: "inspect .btn", matchCount: 1, status: "ok" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reports zero matches as data (exit 0), so an agent can assert absence", async () => {
    const root = await makeArtifactRoot();
    try {
      const { stdout } = await execFileAsync(process.execPath, [CLI, "inspect", ".missing", "--all"], { env: env(root) });
      expect(JSON.parse(stdout)).toEqual({ selector: ".missing", matches: [] });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("exits 2 on an unknown inspect flag without touching the session", async () => {
    const root = await makeArtifactRoot();
    try {
      const failure = await execFileAsync(process.execPath, [CLI, "inspect", ".btn", "--bogus"], { env: env(root) })
        .then(() => undefined, (error) => error as { code?: number; stderr?: string });
      expect(failure!.code).toBe(2);
      expect(failure!.stderr).toContain("Unknown inspect option");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("fails mock with exit 1, the attempted ws URL, and an error row when the CDP endpoint is unreachable", async () => {
    const root = await makeArtifactRoot();
    const fixturesFile = path.join(root, "fixtures.json");
    await writeFile(fixturesFile, JSON.stringify([{ urlPattern: "*/api/*", body: { ok: true } }]));
    try {
      const result = await execFileAsync(process.execPath, [CLI, "mock", fixturesFile], {
        env: env(root, { CDP_CONNECT_TIMEOUT_MS: "2000" }),
      }).then(() => undefined, (error) => error as { code?: number; stderr?: string });
      expect(result).toBeDefined();
      expect(result!.code).toBe(1);
      const wsUrl = `${remoteUrl.replace("http:", "ws:").replace(/\/wd\/hub$/, "")}/session/${seleniumSessionId}/se/cdp`;
      expect(result!.stderr).toContain(wsUrl);
      // One line on stderr: no stacktrace, no JSON body dump.
      expect(result!.stderr!.trim().split("\n")).toHaveLength(1);
      const [line] = (await readFile(path.join(root, "sessions", "stub", "timeline.jsonl"), "utf8")).trim().split("\n");
      expect(JSON.parse(line)).toMatchObject({ action: "mock", status: "error" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 20000);

  it("rejects malformed fixtures with exit 1 before touching CDP", async () => {
    const root = await makeArtifactRoot();
    const fixturesFile = path.join(root, "fixtures.json");
    await writeFile(fixturesFile, JSON.stringify([{ urlPattern: "*" }]));
    try {
      const result = await execFileAsync(process.execPath, [CLI, "mock", fixturesFile], { env: env(root) })
        .then(() => undefined, (error) => error as { code?: number; stderr?: string });
      expect(result!.code).toBe(1);
      expect(result!.stderr).toContain("mock fixtures rejected");
      expect(result!.stderr).toContain("fixture[0]: body is required");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("mock --clear with no daemon state warns and exits 0 without creating a session", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ci-agent-inspect-"));
    try {
      // No session.json at all: clearing must not POST /session to the Grid.
      const { stderr } = await execFileAsync(process.execPath, [CLI, "mock", "--clear"], { env: env(root) });
      expect(stderr).toContain("nothing to clear");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
