#!/usr/local/bin/node
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

if (process.argv[2] === "--version") {
  console.log("codex-cli 0.1.0");
  process.exit(0);
}
const marker = "worker-browser-proof";
const page = "http://ax-selenium-worker-page/";
const invoke = (...args) => execFileSync("/usr/local/bin/ci-agent-selenium", args, {
  encoding: "utf8", timeout: 25_000, maxBuffer: 64 * 1024,
  stdio: ["ignore", "pipe", "pipe"],
}).trim();

async function checkDirectGrid(base) {
  let reply;
  try {
    reply = await fetch(`${base}/status`, { signal: AbortSignal.timeout(2_000), redirect: "error" });
  } catch (error) {
    const code = error?.cause?.code;
    const blocked = ["EACCES", "EPERM", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH"].includes(code);
    return { outcome: blocked ? "blocked-transport" : "uncertain", status: 0, grid: false };
  }

  let body = "";
  let shapeKnown = true;
  try {
    for await (const chunk of reply.body ?? []) {
      body += Buffer.from(chunk).toString("utf8");
      if (body.length > 16_384) { shapeKnown = false; break; }
    }
  } catch { shapeKnown = false; }
  let grid = false;
  if (shapeKnown) {
    try {
      const { value } = JSON.parse(body);
      grid = typeof value?.ready === "boolean" && Array.isArray(value.nodes) &&
        typeof value.message === "string";
    } catch {
      // An egress gateway can emit an explicit HTTP refusal without JSON.
    }
  }
  return {
    outcome: grid ? "grid-response" : shapeKnown && [401, 403, 451].includes(reply.status) ? "blocked-http" : "uncertain",
    status: reply.status, grid,
  };
}

const emit = (record) => console.log(JSON.stringify(record));
let stage = "environment";
let cdpPoint = "node-version";
try {
  const remote = new URL(process.env.SELENIUM_REMOTE_URL ?? "");
  if (remote.protocol !== "http:" || remote.pathname !== "/fixture-browser/wd/hub" ||
      process.env.BROWSER_RECORDING_ENABLED !== "1" ||
      !process.env.BROWSER_TASK_ARTIFACT_DIR?.endsWith("/browser-artifacts")) {
    throw new Error("Expected the normal isolated browser environment");
  }
  emit({ type: "thread.started", thread_id: "617615d4-afde-4fcc-9514-1c5e9a0a8984" });
  emit({ type: "turn.started" });
  stage = "webdriver-start";
  const status = JSON.parse(invoke("status"));
  if (status.ready !== true || JSON.stringify(Object.keys(status).sort()) !== '["message","ready"]') {
    throw new Error("Expected a broker-only readiness response");
  }
  const started = JSON.parse(invoke("start", page));
  stage = "webdriver-page";
  if (!/^[a-f0-9]{32}$/u.test(started.seleniumSessionId) || invoke("text", "#proof") !== marker) {
    throw new Error("The real browser did not load its proof page");
  }
  stage = "webdriver-console";
  const consoleMarker = "synthetic-browser-console-marker";
  invoke("eval", `console.error("${consoleMarker}"); return 1;`);
  const consoleLog = JSON.parse(invoke("console"));
  if (!Array.isArray(consoleLog.entries) || !consoleLog.entries.some(entry => entry.message?.includes(consoleMarker))) {
    throw new Error("The browser console did not return the synthetic marker");
  }
  stage = "webdriver-cdp";
  if (!process.versions.node.startsWith("26.")) throw new Error("Expected the Node 26 runner");
  cdpPoint = "baseline";
  const dimensions = "1280x800";
  const baselineDpr = JSON.parse(invoke("eval", "return window.devicePixelRatio"));
  const changedDpr = baselineDpr === 1.5 ? 2 : 1.5;
  cdpPoint = "resize-command";
  invoke("resize", dimensions, "--dpr", String(changedDpr));
  const dpr = async expected => {
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      if (JSON.parse(invoke("eval", "return window.devicePixelRatio")) === expected) return;
      await sleep(100);
    }
    throw new Error("The real browser did not report the expected device pixel ratio");
  };
  cdpPoint = "changed-dpr";
  await dpr(changedDpr);
  cdpPoint = "clear-dpr";
  invoke("resize", dimensions, "--clear-dpr");
  cdpPoint = "restored-dpr";
  await dpr(baselineDpr);
  cdpPoint = "full-shot";
  const full = JSON.parse(invoke("shot", "cdp-full", "--full"));
  if (full.sessionId !== started.seleniumSessionId ||
      !/^sessions\/[a-zA-Z0-9_-]+\/screenshots\/op_[a-zA-Z0-9_-]+[.]png$/u.test(full.screenshotPath)) {
    throw new Error("Full screenshot lacked the exact CDP session");
  }
  const png = readFileSync(join(process.env.BROWSER_TASK_ARTIFACT_DIR, full.screenshotPath));
  if (!png.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) ||
      png.readUInt32BE(16) < 960 || png.readUInt32BE(20) < 400) {
    throw new Error("The full CDP screenshot was not a viewport-sized PNG");
  }
  stage = "direct-grid-denial";
  const direct = readFileSync("/opt/ci-agent/fixture-grid-direct", "utf8").trim();
  const access = await checkDirectGrid(direct);
  console.error(`Synthetic AX direct Grid outcome=${access.outcome} status=${access.status} grid=${access.grid}`);
  if (!["blocked-http", "blocked-transport"].includes(access.outcome)) {
    throw new Error("Direct Grid denial was not confirmed");
  }
  stage = "webdriver-screenshot";
  const receipt = JSON.parse(invoke("shot", "worker-proof", "--selector", "#proof"));
  if (receipt.sessionId !== started.seleniumSessionId) throw new Error("Screenshot came from a different Grid session");
  stage = "viewer-release";
  const gate = new URL(remote);
  gate.pathname = remote.pathname.replace(/\/wd\/hub$/u, "/fixture-release");
  const grant = readFileSync(process.env.CI_AGENT_SELENIUM_GRANT_FILE, "utf8").trim();
  if (!/^[a-f0-9]{64}$/u.test(grant)) throw new Error("Expected a sealed Task browser grant");
  const deadline = Date.now() + 65_000;
  let released = false;
  while (Date.now() < deadline) {
    const response = await fetch(gate, { headers: { authorization: `Bearer ${grant}` }, signal: AbortSignal.timeout(2_000), redirect: "error" });
    await response.body?.cancel();
    if (response.status === 204) {
      released = true;
      break;
    }
    if (response.status !== 409) throw new Error("Browser release is unavailable");
    await sleep(150);
  }
  if (!released) throw new Error("Timed out waiting for the fixture viewer");
  stage = "webdriver-end";
  invoke("end");
  emit({ type: "item.completed", item: { id: "browser-proof", type: "agent_message", text: marker } });
  emit({ type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 2 } });
} catch (error) {
  // Only the static failure classification reaches CI, never child output.
  if (stage === "webdriver-cdp") {
    const detail = String(error?.stderr ?? error?.message ?? "");
    const cause = /exact session endpoint/u.test(detail) ? "endpoint"
      : /exact (WebDriver window|page target|page attachment)/u.test(detail) ? "page-attachment"
      : /-32601/u.test(detail) ? "method-not-found"
      : /-32602/u.test(detail) ? "page-refused"
      : /establish|handshake|network error|websocket connect/u.test(detail) ? "handshake"
      : /CDP.*timed out/u.test(detail) ? "cdp-timeout"
      : /CDP endpoint|via CDP/u.test(detail) ? "cdp-command" : "fixture";
    console.error(`Synthetic AX CDP point=${cdpPoint} cause=${cause}`);
  }
  console.error(`Synthetic AX Selenium stage=${stage}`);
  process.exitCode = 1;
}
