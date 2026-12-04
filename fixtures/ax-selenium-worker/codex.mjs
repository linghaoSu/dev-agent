#!/usr/local/bin/node
import { readFileSync } from "node:fs";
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
  async function awaitRelease(url) {
    const deadline = Date.now() + 65_000;
    while (Date.now() < deadline) {
      const response = await fetch(url, { headers: { authorization: `Bearer ${grant}` },
        signal: AbortSignal.timeout(2_000), redirect: "error" });
      await response.body?.cancel();
      if (response.status === 204) return;
      if (response.status !== 409) throw new Error("Browser release is unavailable");
      await sleep(150);
    }
    throw new Error("Timed out waiting for exact browser release");
  }
  await awaitRelease(gate);
  stage = "webdriver-end";
  invoke("end");
  stage = "webdriver-reopen";
  gate.pathname = "/fixture-browser/fixture-reopen";
  await awaitRelease(gate);
  const reopened = JSON.parse(invoke("start", page));
  if (!/^[a-f0-9]{32}$/u.test(reopened.seleniumSessionId) || reopened.seleniumSessionId === started.seleniumSessionId) {
    throw new Error("The normal AX task did not get a distinct Grid session");
  }
  const second = JSON.parse(invoke("shot", "worker-reopen-proof", "--selector", "#proof"));
  if (second.sessionId !== reopened.seleniumSessionId) throw new Error("Reopened screenshot came from a different Grid session");
  invoke("end");
  emit({ type: "item.completed", item: { id: "browser-proof", type: "agent_message", text: marker } });
  emit({ type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 2 } });
} catch {
  // Error details can include driver endpoints or child environment.
  console.error(`Synthetic AX Selenium stage=${stage}`);
  process.exitCode = 1;
}
