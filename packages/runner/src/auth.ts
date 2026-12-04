import path from "node:path";

import type { AgentName } from "@ci-agent/shared";

export interface CodexHomeInput {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  debugPromptInputJson?: string;
}

export function detectCodexHomeFromDebugPromptInput(raw: string): string | null {
  try {
    const parsed = JSON.parse(raw) as {
      environment_context?: { codex_home?: string };
    };
    return parsed.environment_context?.codex_home ?? null;
  } catch {
    return null;
  }
}

export function resolveCodexHome(input: CodexHomeInput = {}): string {
  const fromDebug = input.debugPromptInputJson
    ? detectCodexHomeFromDebugPromptInput(input.debugPromptInputJson)
    : null;
  if (fromDebug) {
    return fromDebug;
  }

  const env = input.env ?? process.env;
  if (env.CODEX_HOME) {
    return env.CODEX_HOME;
  }

  const homeDir = input.homeDir ?? env.HOME;
  if (!homeDir) {
    throw new Error("Cannot resolve CODEX_HOME because HOME is not set");
  }

  return path.join(homeDir, ".codex");
}

/**
 * opencode has no "am I logged in" command. `auth list` (alias of `providers
 * list`) prints the credential store and ends with `N credentials`; it exits 0
 * even when N is 0, so the check reads the count and fails on zero. This
 * proves a credential is SAVED — the first thing a task would fail on — not
 * that the upstream accepts it; validating that would cost a model call
 * against whichever of the per-provider keys the task ends up using.
 */
export const OPENCODE_AUTH_CHECK_SCRIPT = [
  'out="$("$0" auth list 2>&1)" || { printf "%s\\n" "$out" >&2; exit 1; }',
  'printf "%s\\n" "$out"',
  // BRE only (BSD/GNU sed): match "N credential" and let "credentials" ride on the trailing .*
  'count="$(printf "%s\\n" "$out" | sed -n "s/.*[^0-9]\\([0-9][0-9]*\\) credential.*/\\1/p" | tail -n 1)"',
  '[ -n "$count" ] && [ "$count" -gt 0 ] || { echo "opencode: no credentials saved in auth.json" >&2; exit 1; }',
].join("\n");

export function buildAuthCheckCommand(agent: "codex" | "claude" | "opencode" | "cursor", executable?: string): string[] {
  const command = executable ?? (agent === "cursor" ? "agent" : agent);
  if (agent === "codex") {
    return [command, "login", "status"];
  }
  if (agent === "claude") {
    return [command, "doctor"];
  }
  if (agent === "cursor") {
    // `status` exits 0 for "Not logged in" and ignores CURSOR_API_KEY. The
    // model catalog performs the CLI's real login/API-key validation without
    // making a billable model request.
    return [command, "--disable-auto-update", "models"];
  }
  // `sh -c SCRIPT NAME` makes `$0` the opencode executable inside the script.
  return ["sh", "-c", OPENCODE_AUTH_CHECK_SCRIPT, command];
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

/**
 * The provider-side check for a credential verify, or undefined when the agent
 * has none and the local {@link buildAuthCheckCommand} is all there is. Only
 * the per-credential verify asks for it: a task's preflight keeps the local
 * check, which costs no request and rotates nothing.
 */
export function buildLiveAuthCheckCommand(
  agent: "codex" | "claude" | "opencode" | "cursor",
  executable?: string,
): string[] | undefined {
  // `node -e SCRIPT ARG` puts ARG at process.argv[1].
  if (agent === "codex") return ["node", "-e", CODEX_LIVE_AUTH_CHECK_SCRIPT, executable ?? agent];
  return undefined;
}

/**
 * Command that prints the agent's model catalog, or undefined when the CLI has
 * none to print. Only opencode does: its ids are `provider/model` and an
 * operator cannot guess them, while codex/claude take a plain model id the
 * upstream validates (Copilot's catalog comes from the API, not the CLI).
 */
export function buildModelCatalogCommand(
  agent: "codex" | "claude" | "opencode" | "cursor",
  executable?: string,
): string[] | undefined {
  if (agent === "opencode") return [executable ?? agent, "models", "--verbose"];
  return undefined;
}

export type AgentProbeKind = "auth" | "models";

/** Select CLI capabilities separately from how a sandbox runs the probe. */
export function agentProbeCommand(input: {
  agent: AgentName;
  kind: AgentProbeKind;
  executable?: string;
  live?: boolean;
}): string[] {
  const { agent, executable } = input;
  if (input.kind === "auth") {
    return (input.live ? buildLiveAuthCheckCommand(agent, executable) : undefined) ?? buildAuthCheckCommand(agent, executable);
  }
  const command = buildModelCatalogCommand(agent, executable);
  if (!command) throw new Error(`${agent} has no model catalog command`);
  return command;
}
