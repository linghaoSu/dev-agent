import { closeSync, constants, lstatSync, openSync, readSync } from "node:fs";

const originalFetch = globalThis.fetch;
globalThis.fetch = async (url, options) => {
  const request = new URL(url);
  const service = request.port === "8091" ? "runner" : "intake";
  try {
    const response = await originalFetch(url, options);
    console.error("profile-proof-http", service, options?.method ?? "GET", response.status);
    return response;
  } catch (error) {
    const code = error.cause?.code;
    console.error("profile-proof-http", service, options?.method ?? "GET", typeof code === "string" && /^[A-Z_]+$/.test(code) ? code : "unavailable");
    throw error;
  }
};

function bounded(path) {
  const fd = openSync(path, constants.O_NOFOLLOW | constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const buffer = Buffer.alloc(8192);
    const bytes = readSync(fd, buffer);
    return buffer.toString("utf8", 0, bytes);
  } finally { closeSync(fd); }
}

process.once("beforeExit", () => {
  try {
    const { state } = JSON.parse(bounded("/run/ci-agent-checkout/checkout.json"));
    console.error("profile-proof-checkout", ["ready", "failed"].includes(state) ? state : "invalid");
  } catch { console.error("profile-proof-checkout", "missing"); }
  try {
    const info = lstatSync("/run/ci-agent-project-input/change-notice.json");
    console.error("profile-proof-input", info.isFile(), info.uid, info.mode & 0o777);
  } catch { console.error("profile-proof-input", "missing"); }
  try {
    const { state, exitCode, error } = JSON.parse(bounded("/run/ci-agent-output/result.json"));
    console.error("profile-proof-runner", ["running", "exited", "failed", "cancelled"].includes(state) ? state : "unknown",
      Number.isSafeInteger(exitCode) ? exitCode : "unavailable", ["runner_restarted", "agent_start_failed", "result_unavailable"].includes(error) ? error : "none");
    const stderr = bounded("/run/ci-agent-output/stderr.log");
    const phase = stderr.match(/^profile-synthetic-phase=[a-z-]+ code=[A-Z_]+$/m)?.[0];
    if (phase) console.error(phase);
    else if (stderr.includes("SyntaxError")) console.error("profile-synthetic-child-syntax-error");
  } catch { console.error("profile-proof-runner", "missing"); }
});
