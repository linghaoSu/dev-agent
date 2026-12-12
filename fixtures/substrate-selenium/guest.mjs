import { execFile } from "node:child_process";
import { readFile, rename, rm, symlink, truncate } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const marker = process.env.FIXTURE_MARKER;
if (!/^substrate-selenium-[0-9]+-[0-9]+$/.test(marker)) throw new Error("Expected the hosted fixture marker");

if (process.env.FIXTURE_MODE === "page") {
  createServer((_request, response) => {
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    response.end(`<!doctype html><title>Substrate Selenium fixture</title><div id="proof" style="width:96px;height:64px;background:#1257b0;color:white">${marker}</div>`);
  }).listen(80, "0.0.0.0");
} else {
  const executionId = "agent-" + "a".repeat(64);
  const artifactRoot = `/workspace/.ci-agent-runtime/.ci-agent/executions/${executionId}/browser-artifacts`;
  const helper = (id = executionId) => run(process.execPath, ["/fixture/ax-browser-screenshot.mjs", id], {
    encoding: "buffer", maxBuffer: 128 * 1024, timeout: 5000,
  });
  const refused = async (id) => {
    const result = await helper(id).then(() => undefined, (error) => error);
    if (result?.code !== 1 || result.stdout?.length !== 0) throw new Error("Guest reader did not refuse unsafe evidence");
  };

  const remote = process.env.SELENIUM_REMOTE_URL;
  if (!/^http:\/\/(?:[0-9]+\.){3}[0-9]+:4444\/[a-f0-9]{48}\/wd\/hub$/.test(remote)) throw new Error("Expected the disposable browser grant");
  let started = false;
  let active;
  const invoke = async (dir, ...args) => (await run(process.execPath, ["/fixture/ci-agent-selenium.mjs", ...args], {
    env: {
      ...process.env, BROWSER_SESSION_ID: marker, BROWSER_TASK_ARTIFACT_DIR: dir,
      BROWSER_RECORDING_ENABLED: "1", SELENIUM_REQUEST_TIMEOUT_MS: "8000",
    },
    timeout: 13000,
  })).stdout.trim();

  const finish = async ({ dir, session }) => {
    // The recorder's output belongs to the hosted runner, not the Guest.
    await invoke(dir, "end");
    const ended = await fetch(`${remote}/session/${session}/url`, { signal: AbortSignal.timeout(4000) });
    if (ended.status !== 404 || (await ended.json()).value?.error !== "invalid session id") {
      throw new Error("Selenium session remained live");
    }
    await rm(dir, { recursive: true, force: true });
  };

  createServer(async (request, response) => {
    if (request.method === "GET" && request.url === "/readyz") return response.writeHead(200).end();
    if (request.method === "POST" && request.url === "/end" && active) {
      try {
        await finish(active);
        const { session } = active;
        active = undefined;
        return response.writeHead(200, { "X-Fixture-Session": session }).end();
      } catch {
        return response.writeHead(502).end("Selenium Guest fixture failed at cleanup");
      }
    }
    if (request.method !== "POST" || request.url !== "/screenshot" || started) return response.writeHead(404).end();
    started = true;
    const dir = artifactRoot;
    let stage = "broker";
    try {
      const ready = await fetch(`${remote}/status`, { signal: AbortSignal.timeout(4000) });
      if (!ready.ok || !(await ready.json()).value?.ready) throw new Error("Broker could not reach Grid");
      const direct = await fetch(`${process.env.GRID_DIRECT_URL}/status`, { signal: AbortSignal.timeout(2000) })
        .then(() => true, () => false);
      if (direct) throw new Error("Guest could reach Grid directly");
      stage = "start";
      const session = JSON.parse(await invoke(dir, "start", "http://substrate-selenium-page/")).seleniumSessionId;
      if (!/^[a-f0-9]{32}$/.test(session)) throw new Error("Selenium returned no session");
      active = { dir, session };
      stage = "cross-task";
      const other = new URL(remote);
      other.pathname = `/${process.env.OTHER_TASK_GRANT}/wd/hub/session/${session}`;
      const foreign = await fetch(other, { method: "DELETE", signal: AbortSignal.timeout(4000) });
      if (foreign.status !== 404 || (await foreign.json()).value?.error !== "invalid session id") {
        throw new Error("Another task could address the current session");
      }
      stage = "page";
      if (await invoke(dir, "text", "#proof") !== marker) throw new Error("Selenium did not see the test page marker");
      stage = "screenshot";
      const result = JSON.parse(await invoke(dir, "shot", "guest-proof", "--selector", "#proof"));
      if (result.sessionId !== session || !/^sessions\/[a-z0-9-]+\/screenshots\/[a-z0-9_-]+-element\.png$/i.test(result.screenshotPath)) {
        throw new Error("Unexpected screenshot receipt");
      }
      const pathname = path.join(dir, result.screenshotPath);
      const expected = await readFile(pathname);
      stage = "safe-reader";
      const { stdout: png } = await helper();
      if (!Buffer.isBuffer(png) || !png.equals(expected)) throw new Error("Guest reader changed screenshot bytes");
      await refused("../outside");
      // Keep the original around for end/cleanup. Every unsafe probe must
      // return a refusal and zero screenshot bytes.
      const saved = pathname + ".original";
      await rename(pathname, saved);
      try {
        await symlink(saved, pathname);
        await refused();
        await rm(pathname);
        await run("mkfifo", [pathname]);
        await refused();
        await rm(pathname);
        await truncate(saved, 8 * 1024 * 1024 + 1);
        await rename(saved, pathname);
        await refused();
      } finally {
        await rm(pathname, { force: true });
        await rm(saved, { force: true });
      }
      response.writeHead(200, {
        "Content-Type": "image/png", "X-Fixture-Marker": marker, "X-Fixture-Session": session,
        "X-Fixture-Grid-Access": "broker-only", "X-Fixture-Foreign-Delete": "denied",
      });
      response.end(png);
    } catch {
      if (active) {
        try {
          await finish(active);
          active = undefined;
        } catch {
          // The hosted Grid container is also removed by the workflow.
        }
      } else {
        await rm(dir, { recursive: true, force: true });
      }
      response.writeHead(502).end(`Selenium Guest fixture failed at ${stage}`);
    }
  }).listen(80, "0.0.0.0");
}
