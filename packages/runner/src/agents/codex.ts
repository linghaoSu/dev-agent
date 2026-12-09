import { finalAssistantMessage, parseAgentTranscript } from "@ci-agent/shared";
import type { BatchExecutionContinuation } from "../agent-runner.ts";
import type { AgentModelPreference, RunnerCommandOptions } from "../commands.ts";

export function codexModelOverrides({ model, effort }: AgentModelPreference): string[] {
  const overrides: string[] = [];
  if (model) overrides.push(`model=${model}`);
  if (effort) overrides.push(`model_reasoning_effort=${effort}`);
  return overrides;
}

export function codexEvidenceAnswer(stdout: string): string | undefined {
  const logs = stdout.split("\n").map(message => ({ stream: "stdout" as const, timestamp: "", message }));
  return finalAssistantMessage(parseAgentTranscript(logs));
}

/** Codex emits upstream model rejections as plain text. */
export function codexModelFailureHint(line: string): string | undefined {
  const lower = line.toLowerCase();
  if (lower.includes("model") && (lower.includes("not found") || lower.includes("unsupported") || lower.includes("does not exist"))) {
    return line;
  }
  return undefined;
}

export const CODEX_EVIDENCE_MODEL = "gpt-6.2-sol";

/** A noninteractive evidence-only question, fed on stdin with no file or shell tool. */
export function buildCodexEvidenceCommand(input: {
  executable?: string; workspace: string; config?: string[];
  /** The server builds these after checking the task token and the fixed provider route. */
  gatewayOverrides?: string[];
}): string[] {
  const config = input.config ?? [];
  const model = CODEX_EVIDENCE_MODEL;
  if (config.some(value => /^\s*model\s*=/.test(value) &&
      value !== `model="${model}"` && value !== `model=${model}`)) {
    throw new Error("AX evidence-only questions require the verified Codex model");
  }
  const overrides = config.filter(value => /^model_reasoning_effort=(?:"[A-Za-z0-9_./:-]+"|[A-Za-z0-9_./:-]+)$/.test(value))
    .flatMap(value => ["-c", value]);
  const gateway = (input.gatewayOverrides ?? []).flatMap(value => ["-c", value]);
  return [input.executable ?? "codex", "-a", "never", "-c", `model="${model}"`, ...overrides, ...gateway,
    "--disable", "shell_tool", "--disable", "unified_exec", "--disable", "view_image",
    "--disable", "image_generation",
    "--disable", "multi_agent", "--disable", "multi_agent_v2", "--disable", "skill_mcp_dependency_install",
    "--disable", "apps", "--disable", "plugins", "--disable", "in_app_browser",
    "-c", 'web_search="disabled"', "-c", "mcp_servers={}", "-c", "check_for_update_on_startup=false",
    "exec", "--sandbox", "read-only", "--ephemeral", "--skip-git-repo-check",
    "--ignore-user-config", "--ignore-rules", "--json", "-C", input.workspace, "-"];
}

export function codexCommandOverrides(
  options: Pick<RunnerCommandOptions, "commandConfig" | "codexConfigOverrides">,
): string[] | undefined {
  return options.commandConfig?.agent === "codex" ? options.commandConfig.overrides : options.codexConfigOverrides;
}

export function buildCodexCommand(options: RunnerCommandOptions, continuation?: BatchExecutionContinuation): string[] {
  const executable = options.executable ?? "codex";
  // Config overrides and --yolo are root-level flags.
  const overrides = (codexCommandOverrides(options) ?? []).flatMap(pair => ["-c", pair]);
  const legacy = options.supportsYolo === false;
  // A managed daemon can outlive the TUI and keep writing session history.
  const processFlags = options.mode === "interactive" && options.interactiveSingleProcess ? ["--no-daemon"] : [];
  const prefix = [executable, ...processFlags, ...(legacy ? [] : ["--yolo"]), ...overrides];
  const bypass = legacy ? ["--dangerously-bypass-approvals-and-sandbox", "-s", "danger-full-access", "-a", "never"] : [];
  const workspace = ["-C", options.workspace];
  if (options.mode === "interactive") {
    if (options.codexInteractiveFresh) return [...prefix, ...bypass, ...workspace];
    return [...prefix, "resume", ...bypass, options.codexResumeSessionId || "--last", "--include-non-interactive", ...workspace];
  }

  const exec = [...prefix, "exec", ...bypass];
  // -C belongs to exec rather than resume/fork. A requested resume takes precedence over a fork.
  if (continuation) return [...exec, ...workspace, continuation.kind, continuation.id, "--json", "-"];
  return [...exec, "--json", ...workspace, "-"];
}

export function buildCodexAuthCheckCommand(executable = "codex"): string[] {
  return [executable, "login", "status"];
}

/** Exit status of {@link CODEX_LIVE_AUTH_CHECK_SCRIPT}: the provider refused the login. */
export const CODEX_LIVE_AUTH_REJECTED_EXIT = 3;
/** Exit status of {@link CODEX_LIVE_AUTH_CHECK_SCRIPT}: no verdict (network, provider outage, protocol drift, probe fault). */
export const CODEX_LIVE_AUTH_UNCONFIRMED_EXIT = 4;
/**
 * Line prefix the live check prints when `auth.json` changed while it ran,
 * followed by the before/after fingerprints. Same formula as the server's
 * `credentialFingerprintForFiles("codex", …)`, so the server can tell Codex's
 * own token refresh (synced back through the RW mount or the AX writeback)
 * from somebody else overwriting the credential mid-probe.
 */
export const CODEX_LIVE_AUTH_REFRESHED_MARKER = "ci-agent-codex-auth-refreshed";

/**
 * `codex login status` only reads `auth.json`: a ChatGPT login whose refresh
 * token was rotated away still reports "Logged in". This asks the provider
 * instead, through the CLI's own app-server so the request carries exactly the
 * auth a task would: `account/read`, then `account/rateLimits/read` — one
 * authenticated GET of the usage endpoint, no model call.
 *
 * Codex may refresh a stale token on the way. That is the same refresh a task
 * would do, written into CODEX_HOME by Codex itself; the caller must make sure
 * that directory is synced back (the Docker probe mounts the credential RW, the
 * AX probe writes the private copy back on stop). Codex's stderr is discarded
 * and only the error message of the failing request is printed: it is the
 * provider's response text, never a token.
 */
export const CODEX_LIVE_AUTH_CHECK_SCRIPT = `"use strict";
const { spawn } = require("node:child_process");
const { createHash } = require("node:crypto");
const { readFileSync } = require("node:fs");
const { homedir } = require("node:os");
const { join } = require("node:path");
const REJECTED = ${CODEX_LIVE_AUTH_REJECTED_EXIT}, UNCONFIRMED = ${CODEX_LIVE_AUTH_UNCONFIRMED_EXIT};
const authFile = join(process.env.CODEX_HOME || join(homedir(), ".codex"), "auth.json");
const fingerprint = () => {
  let content;
  try { content = readFileSync(authFile); } catch { content = undefined; }
  return createHash("sha256").update("auth.json\\0").update(content === undefined ? "auth.json\\0absent" : content).update("\\0").digest("hex");
};
const before = fingerprint();
// A 401 is the provider's verdict; the rest is Codex's wording for a refresh the provider refused.
const REFUSAL = /\\b401\\b|unauthorized|could not be refreshed|sign in again|refresh_token_(?:reused|expired|invalidated)/i;
const describe = (error) => String((error && error.message) || error || "unknown error").replace(/\\s+/g, " ").trim().slice(0, 300);
const child = spawn(process.argv[1], ["app-server", "--stdio"], { stdio: ["pipe", "pipe", "ignore"] });
let done = false;
const finish = (status, message) => {
  if (done) return;
  done = true;
  clearTimeout(deadline);
  let reported = false;
  const report = () => {
    if (reported) return;
    reported = true;
    const after = fingerprint();
    const marker = after === before ? "" : "${CODEX_LIVE_AUTH_REFRESHED_MARKER} " + before + " " + after + "\\n";
    process.stdout.write(marker + message + "\\n", () => process.exit(status));
  };
  // auth.json is final only once Codex has exited: a refresh may still be landing.
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return report();
  child.once("exit", report);
  child.kill("SIGTERM");
  setTimeout(() => { child.kill("SIGKILL"); setTimeout(report, 1000).unref(); }, 5000).unref();
};
const failed = (error, what) => REFUSAL.test(describe(error))
  ? finish(REJECTED, "codex: 上游拒绝了该登录（" + what + "）：" + describe(error))
  : finish(UNCONFIRMED, "codex: 未能确认上游是否接受该登录（" + what + "）：" + describe(error));
const deadline = setTimeout(() => finish(UNCONFIRMED, "codex: 等待上游响应超时"), 45000);
child.on("error", (error) => finish(UNCONFIRMED, "codex: 无法启动 app-server：" + describe(error)));
child.on("exit", (code, signal) => finish(UNCONFIRMED, "codex: app-server 意外退出（" + (signal || code) + "）"));
child.stdin.on("error", () => undefined);
const pending = new Map();
let nextId = 0, buffer = "";
child.stdout.setEncoding("utf8");
child.stdout.on("data", (chunk) => {
  buffer += chunk;
  for (let at = buffer.indexOf("\\n"); at >= 0; at = buffer.indexOf("\\n")) {
    const line = buffer.slice(0, at);
    buffer = buffer.slice(at + 1);
    let message;
    try { message = JSON.parse(line); } catch { continue; }
    // Server-initiated requests carry a method; only responses settle ours.
    const settle = message && message.method === undefined ? pending.get(message.id) : undefined;
    if (settle) { pending.delete(message.id); settle(message); }
  }
  if (buffer.length > 1048576) finish(UNCONFIRMED, "codex: app-server 输出异常");
});
const request = (method, params) => new Promise((resolve) => {
  const id = ++nextId;
  pending.set(id, resolve);
  child.stdin.write(JSON.stringify(params === undefined ? { id, method } : { id, method, params }) + "\\n");
});
(async () => {
  const initialized = await request("initialize", { clientInfo: { name: "ci_agent_auth_probe", version: "1" } });
  if (initialized.error) return finish(UNCONFIRMED, "codex: app-server 初始化失败：" + describe(initialized.error));
  child.stdin.write('{"method":"initialized","params":{}}\\n');
  const read = await request("account/read", { refreshToken: false });
  if (read.error) return failed(read.error, "account/read");
  const type = read.result && read.result.account ? read.result.account.type : undefined;
  // Also what Codex answers after the provider refused its refresh: it drops the login.
  if (!type) return finish(REJECTED, "codex: 未登录，或登录已被上游注销（account/read 未返回账号）");
  if (type !== "chatgpt") return finish(0, "codex: 非 ChatGPT 登录（" + type + "），未做上游校验");
  const usage = await request("account/rateLimits/read");
  if (usage.error) return failed(usage.error, "account/rateLimits/read");
  finish(0, "codex: ChatGPT 登录已被上游接受");
})().catch((error) => finish(UNCONFIRMED, "codex: 探针异常：" + describe(error)));
`;

/** Run the provider check with the executable at process.argv[1]. */
export function buildCodexLiveAuthCheckCommand(executable = "codex"): string[] {
  return ["node", "-e", CODEX_LIVE_AUTH_CHECK_SCRIPT, executable];
}
