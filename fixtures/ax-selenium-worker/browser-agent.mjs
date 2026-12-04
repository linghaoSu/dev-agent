import { execFileSync } from "node:child_process";
import { constants, closeSync, openSync, readFileSync, readSync, realpathSync } from "node:fs";
import path from "node:path";

// Invoked only inside the already running synthetic task Actor. The caller
// supplies the Worker checkpoint's process birth, never an arbitrary PID.
const [pid, startTicks, bootId, workspace, executionDir, brokerUrl, pageUrl, mode] = process.argv.slice(2);
function checkBirth() {
  if (!/^[1-9][0-9]+$/.test(pid) || !/^[0-9]+$/.test(startTicks) ||
      !/^[a-f0-9-]{36}$/.test(bootId)) throw new Error("Missing native process identity");
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  if (stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] !== startTicks ||
      readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() !== bootId ||
      realpathSync(`/proc/${pid}/cwd`) !== workspace) throw new Error("Native process birth or workspace changed");
}

function readBrowserEnv() {
  const keys = new Set(["SELENIUM_REMOTE_URL", "BROWSER_RECORDING_ENABLED", "BROWSER_TASK_ARTIFACT_DIR", "BROWSER_TASK_ID", "BROWSER_SESSION_ID", "SELENIUM_REQUEST_TIMEOUT_MS"]);
  const fd = openSync(`/proc/${pid}/environ`, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const buffer = Buffer.alloc(64 * 1024);
    const size = readSync(fd, buffer, 0, buffer.length);
    if (size === buffer.length) throw new Error("Native environment exceeded its bound");
    const result = {};
    for (const entry of buffer.subarray(0, size).toString().split("\0")) {
      const boundary = entry.indexOf("=");
      const key = entry.slice(0, boundary);
      if (keys.has(key)) result[key] = entry.slice(boundary + 1);
    }
    buffer.fill(0);
    return result;
  } finally {
    closeSync(fd);
  }
}

try {
  checkBirth();
  const identity = readFileSync(`/proc/${pid}/status`, "utf8");
  const uid = Number(identity.match(/^Uid:\s+\d+\s+(\d+)/m)?.[1]);
  const gid = Number(identity.match(/^Gid:\s+\d+\s+(\d+)/m)?.[1]);
  const groups = identity.match(/^Groups:[ \t]*([^\n]*)/m)?.[1]?.trim().split(/[ \t]+/).filter(Boolean).map(Number);
  if (!Number.isSafeInteger(uid) || !Number.isSafeInteger(gid) || !uid || !gid ||
      !groups || groups.some(group => !Number.isSafeInteger(group) || group < 0)) throw new Error("Expected unprivileged native identity");
  const env = readBrowserEnv();
  if (env.SELENIUM_REMOTE_URL !== brokerUrl || env.BROWSER_RECORDING_ENABLED !== "1" ||
      env.BROWSER_TASK_ARTIFACT_DIR !== path.posix.join(executionDir, "browser-artifacts")) throw new Error("Browser delegation does not match the sealed execution");
  checkBirth();
  if (process.getuid() === 0) {
    process.setgroups(groups);
    process.setgid(gid);
    process.setuid(uid);
  }
  if (process.getuid() !== uid || process.getgid() !== gid ||
      process.getgroups().some(group => group !== gid && !groups.includes(group))) throw new Error("Native identity cannot be reproduced");
  const invoke = (...args) => execFileSync("/usr/local/bin/ci-agent-selenium", args, {
    env: { ...env, HOME: workspace, PATH: "/usr/local/bin:/usr/bin:/bin", LANG: "C" },
    cwd: workspace, timeout: 15_000, encoding: "utf8", maxBuffer: 64 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

  if (mode === "open") {
    const opened = JSON.parse(invoke("start", pageUrl));
    const png = JSON.parse(invoke("shot", "worker-preview", "--selector", "#proof"));
    if (!/^[a-f0-9]{32}$/.test(opened.seleniumSessionId) || png.sessionId !== opened.seleniumSessionId) {
      throw new Error("Browser operation did not match the created session");
    }
    console.log(JSON.stringify({ session: opened.seleniumSessionId, screenshot: true }));
  } else if (mode === "close") {
    invoke("end");
    console.log(JSON.stringify({ closed: true }));
  } else throw new Error("Unknown synthetic browser action");
} catch {
  // Never serialize execFile's stderr, agent environment or shell arguments.
  console.error("Synthetic Worker browser operation failed");
  process.exitCode = 1;
}
