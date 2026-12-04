import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const marker = process.env.FIXTURE_MARKER;
if (!/^ax-selenium-[0-9]+-[0-9]+$/.test(marker)) throw new Error("Expected the hosted fixture marker");

if (process.env.FIXTURE_MODE === "page") {
  createServer((_request, response) => {
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    response.end(`<!doctype html><title>AX Selenium fixture</title><div id="proof" style="width:96px;height:64px;background:#1257b0;color:white">${marker}</div>`);
  }).listen(80, "0.0.0.0");
} else {
  const remote = process.env.SELENIUM_REMOTE_URL;
  if (!/^http:\/\/(?:[0-9]+\.){3}[0-9]+:4444\/wd\/hub$/.test(remote)) throw new Error("Expected the disposable Grid address");
  let started = false;
  createServer(async (request, response) => {
    if (request.method === "GET" && request.url === "/readyz") return response.writeHead(200).end();
    if (request.method !== "POST" || request.url !== "/screenshot" || started) return response.writeHead(404).end();
    started = true;
    const dir = await mkdtemp(path.join(tmpdir(), "ax-selenium-"));
    const invoke = async (...args) => (await run(process.execPath, ["/fixture/ci-agent-selenium.mjs", ...args], {
      env: {
        ...process.env, BROWSER_SESSION_ID: marker, BROWSER_TASK_ARTIFACT_DIR: dir,
        BROWSER_RECORDING_ENABLED: "0", SELENIUM_REQUEST_TIMEOUT_MS: "8000",
      },
      timeout: 13000,
    })).stdout.trim();
    let stage = "start";
    let session;
    try {
      session = JSON.parse(await invoke("start", "http://ax-selenium-page/")).seleniumSessionId;
      if (!/^[a-f0-9]{32}$/.test(session)) throw new Error("Selenium returned no session");
      stage = "page";
      if (await invoke("text", "#proof") !== marker) throw new Error("Selenium did not see the test page marker");
      stage = "screenshot";
      const result = JSON.parse(await invoke("shot", "guest-proof", "--selector", "#proof"));
      if (result.sessionId !== session || !/^sessions\/[a-z0-9-]+\/screenshots\/[a-z0-9_-]+-element\.png$/i.test(result.screenshotPath)) {
        throw new Error("Unexpected screenshot receipt");
      }
      const png = await readFile(path.join(dir, result.screenshotPath));
      stage = "cleanup";
      await invoke("end");
      const ended = await fetch(`${remote}/session/${session}/url`, { signal: AbortSignal.timeout(4000) });
      if (ended.status !== 404 || (await ended.json()).value?.error !== "invalid session id") {
        throw new Error("Selenium session remained live");
      }
      session = undefined;
      response.writeHead(200, { "Content-Type": "image/png", "X-Fixture-Marker": marker });
      response.end(png);
    } catch {
      response.writeHead(502).end(`Selenium Guest fixture failed at ${stage}`);
    } finally {
      if (session) await invoke("end").catch(() => {});
      await rm(dir, { recursive: true, force: true });
    }
  }).listen(80, "0.0.0.0");
}
