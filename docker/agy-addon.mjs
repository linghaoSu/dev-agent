#!/usr/local/bin/node
import { spawnSync } from "node:child_process";
import { chownSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";

const google = "https://generativelanguage.googleapis.com";
const cli = "/usr/local/bin/agy";
const [command, ...args] = process.argv.slice(2);
const issuePlan = command === "run" && process.env.DEV_AGENT_AGY_ISSUE_PLAN === "1";
let failure = "agy-unknown";
const nativeTerminal = command === "session" && process.env.CI_AGENT_AGY_SESSION === "1";
const nativeOAuth = process.env.CI_AGENT_AGY_OAUTH === "1";
const authDir = process.env.DEV_AGENT_AUTH_DIR;
const reviewGateway = process.env.DEV_AGENT_AGY_REVIEW_GATEWAY;
const reviewToken = process.env.DEV_AGENT_AGY_REVIEW_TOKEN;

class NativeGrantError extends Error {
  constructor(status) {
    const reason = {
      401: "Actor authentication failed",
      403: "Actor lease or credential is no longer valid",
      404: "gateway route not found",
      503: "credential service unavailable",
    }[status] ?? "credential request failed";
    super(`Antigravity OAuth HTTP ${status} (${reason})`);
    this.status = status;
  }
}

// Only move AGY's token file between disposable homes. Settings and history stay local.
function tokenPath(home, unified) {
  return join(home, ".gemini", "antigravity-cli", unified ? "antigravity-oauth-token-unified" : "antigravity-oauth-token");
}

function oauthProfile(bytes) {
  const profile = JSON.parse(bytes.toString("utf8"));
  if (typeof profile.token?.refresh_token !== "string" || !profile.token.refresh_token) throw new Error();
  return profile;
}

function login(home, env) {
  if (!authDir || nativeOAuth || reviewGateway !== undefined || reviewToken !== undefined) throw new Error();
  // The login container owns this PTY. Do not echo the pasted code into the console backlog.
  if (process.stdin.isTTY && spawnSync("stty", ["-echo"], { stdio: "inherit" }).status !== 0) throw new Error();
  const child = spawnSync(cli, ["login", "--no-browser"], { cwd: home, env, stdio: "inherit" });
  if (child.status !== 0) throw new Error();
  const unified = existsSync(tokenPath(home, true) + "-session");
  const bytes = readFileSync(tokenPath(home, unified));
  oauthProfile(bytes);
  const candidate = join(authDir, ".auth.json.tmp");
  writeFileSync(candidate, JSON.stringify({ agyOAuth: bytes.toString("base64") }) + "\n", { flag: "wx", mode: 0o600 });
  try {
    const { uid, gid } = statSync(authDir);
    if (process.getuid() === 0) chownSync(candidate, uid, gid);
    renameSync(candidate, join(authDir, "auth.json"));
  } finally { rmSync(candidate, { force: true }); }
}

async function credentials() {
  const { DEV_AGENT_AUTH_DIR: dir, ANTHROPIC_BASE_URL: gateway, ANTHROPIC_AUTH_TOKEN: token } = process.env;
  if (reviewGateway !== undefined || reviewToken !== undefined) {
    if (command !== "run" || dir || nativeOAuth || process.env.DEV_AGENT_AGY_PROPOSAL === "1" ||
        !/^ci-agent-task-[A-Za-z0-9_-]{43}$/.test(reviewToken ?? "")) throw new Error();
    const url = new URL(reviewGateway);
    if (!["https:", "http:"].includes(url.protocol) || url.search || url.hash || url.username || url.password ||
        !url.pathname.endsWith("/proxy/gemini")) throw new Error();
    return { GEMINI_API_KEY: reviewToken, GOOGLE_GEMINI_BASE_URL: reviewGateway };
  }
  if (dir && !nativeTerminal && !nativeOAuth) {
    const { apiKey, agyOAuth } = JSON.parse(readFileSync(join(dir, "auth.json"), "utf8"));
    if (agyOAuth !== undefined) {
      if (apiKey !== undefined) throw new Error();
      return { agyOAuth };
    }
    if (typeof apiKey !== "string" || !/^\S+$/.test(apiKey)) throw new Error();
    return { GEMINI_API_KEY: apiKey, GOOGLE_GEMINI_BASE_URL: google };
  }
  // Both native roles receive a non-secret placeholder. The egress policy
  // authenticates the caller and the server checks its distinct audience.
  if (dir || (command !== "run" && !nativeTerminal) || token !== "substrate-egress-placeholder" ||
      !/^https:\/\/[a-zA-Z0-9][a-zA-Z0-9.-]*(?::\d+)?\/internal\/substrate\/claude$/.test(gateway)) throw new Error();
  if (nativeOAuth) {
    const response = await fetch(gateway + "/agy/auth", {
      headers: { authorization: "Bearer " + token }, redirect: "error", signal: AbortSignal.timeout(10_000),
    });
    if (response.status !== 200) throw new NativeGrantError(response.status);
    failure = "agy-oauth-profile";
    const { agyOAuth } = await response.json();
    return { agyOAuth };
  }
  return {
    GEMINI_API_KEY: token, GOOGLE_GEMINI_BASE_URL: gateway,
    SSL_CERT_FILE: process.env.SSL_CERT_FILE, NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS,
  };
}

async function check(apiKey) {
  const response = await fetch(google + "/v1beta/models?pageSize=1", {
    headers: { "x-goog-api-key": apiKey }, redirect: "error", signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error();
  const { models } = await response.json();
  if (!Array.isArray(models) || !models.length) throw new Error();
}

function planUsage(usage) {
  // AGY 1.6.4 excludes cache reads from input and total. Output already includes thinking.
  const { input_tokens, output_tokens, cache_read_tokens = 0 } = usage ?? {};
  if (![input_tokens, output_tokens, cache_read_tokens].every(n => Number.isSafeInteger(n) && n >= 0)) return;
  const total = input_tokens + cache_read_tokens + output_tokens;
  if (!Number.isSafeInteger(total) || total === 0) return;
  return { input_tokens: input_tokens + cache_read_tokens, cached_input_tokens: cache_read_tokens, output_tokens };
}

function result(output, secrets, accountPlan) {
  // Discard intermediate tool output. Only one completed turn can be published.
  const lines = output.trimEnd().split("\n").filter(Boolean);
  const last = JSON.parse(lines.pop());
  for (const line of lines) {
    const { event } = JSON.parse(line);
    if (typeof event !== "string" || event === "result" || event === "error") throw new Error();
  }
  const { status, response, error } = last.result;
  if (last.event !== "result" || status !== "SUCCESS" || error || typeof response !== "string" ||
      !response.trim() || secrets.some(value => value && response.includes(value)) || Buffer.byteLength(response) > 1024 * 1024) throw new Error();
  const usage = accountPlan && planUsage(last.result.usage);
  return { type: "result", subtype: "success", is_error: false, result: response, ...(usage && { usage }) };
}

function cliFailure(child) {
  if (child.error?.code === "ENOBUFS") return "agy-output-limit";
  if (child.error && !child.pid) return "agy-cli-start";
  if (child.signal) return "agy-cli-signal";
  // Only inspect structured terminal errors. Never classify prompt, tool or response text.
  for (const stream of ["stdout", "stderr"]) {
    const output = child[stream]?.trimEnd();
    if (!output) continue;
    let frame;
    try { frame = JSON.parse(output.slice(output.lastIndexOf("\n") + 1)); }
    catch { continue; }
    if (frame?.event !== "result" && frame?.event !== "error" && !(stream === "stderr" && frame?.event === undefined)) continue;
    const error = frame?.event === "result" ? frame.result?.error : frame?.error;
    if (error === "invalid_grant" || error?.error === "invalid_grant") return "agy-oauth-rejected";
    if (error?.status === "RESOURCE_EXHAUSTED" || error?.status === "UNAVAILABLE") return "agy-upstream";
  }
  if (child.status === 0) return "agy-no-plan";
  return child.status === null ? "agy-unknown" : "agy-cli-exit";
}

function launch(env, secrets) {
  failure = "agy-unknown";
  const { values: { model, effort } } = parseArgs({ args, options: { model: { type: "string" }, effort: { type: "string" } } });
  // Reject custom model URLs, which could route the mounted key to a different host.
  if (model !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(model)) throw new Error();
  if (effort !== undefined && !["none", "low", "medium", "high", "xhigh", "max"].includes(effort)) throw new Error();
  const flags = ["--no-server", "--log-file", "/dev/null"];
  if (env.GEMINI_API_KEY) flags.push("--settings", '{"modelProvider":"gemini"}');
  if (model && (env.GEMINI_API_KEY || model !== "agy-default")) flags.push("--model", model);
  if (effort) flags.push("--effort", effort);
  const integration = new Set(JSON.parse(process.env.CI_AGENT_INTEGRATION_KEYS ?? "[]"));
  for (const [name, value] of Object.entries(process.env)) {
    if (integration.has(name) && !Object.hasOwn(env, name) &&
        !/^(?:AGY_|ANTIGRAVITY_|GOOGLE_|GEMINI_|DEV_AGENT_|SSL_|NODE_|BROWSER_|SELENIUM_|(?:HTTP|HTTPS|ALL|NO)_PROXY$)/i.test(name)) env[name] = value;
    if (/^(TERM$|COLORTERM$|GIT_|GITLAB_|GL_|GLAB_|CI_AGENT_|AGENT_|CODEGRAPH_|PNPM_|NPM_CONFIG_|BROWSER_TASK_ARTIFACT_DIR$|PLAYWRIGHT_)/.test(name)) env[name] = value;
  }
  let io = { stdio: "inherit" };
  if (command === "run") {
    const content = readFileSync(0, "utf8");
    if (!content.trim()) throw new Error();
    // An Issue plan is the final answer. Keep the planning turn read-only on both backends.
    if (issuePlan) {
      flags.push("--mode", "plan");
      // The read-only checkout can have a different owner on both runners.
      // Append the actual working directory without replacing core.hooksPath.
      const index = Number(env.GIT_CONFIG_COUNT ?? 0);
      env["GIT_CONFIG_KEY_" + index] = "safe.directory";
      env["GIT_CONFIG_VALUE_" + index] = process.cwd();
      env.GIT_CONFIG_COUNT = String(index + 1);
    } else {
      if ((process.env.DEV_AGENT_AUTH_DIR || reviewGateway) && process.env.DEV_AGENT_AGY_PROPOSAL !== "1") flags.push("--mode", "accept-edits");
      // AGY 1.6.4 implements plan mode by expanding its built-in /plan command.
      flags.push("--disable-slash-commands");
    }
    flags.push("--input-format", "stream-json", "--output-format", "stream-json");
    io = {
      stdio: ["pipe", "pipe", issuePlan ? "pipe" : "ignore"], encoding: "utf8", maxBuffer: 16 * 1024 * 1024, killSignal: "SIGKILL",
      input: JSON.stringify({ event: "user", message: { content } }) + "\n",
    };
  }
  // The native PTY owns the temporary home and must reap AGY itself before removing it.
  if (nativeTerminal) return process.execve(cli, [cli, ...flags], env);
  const child = spawnSync(cli, flags, { env, ...io });
  try {
    if (child.error || child.status !== 0) throw new Error();
    if (command === "run") return result(child.stdout, secrets, issuePlan && !env.GEMINI_API_KEY);
  } catch (error) {
    if (issuePlan) failure = cliFailure(child);
    throw error;
  }
}

async function main(home) {
  const env = { HOME: home, PATH: "/pnpm:/usr/local/bin:/usr/bin:/bin", SHELL: "/bin/bash", LANG: "C.UTF-8" };
  const signingIn = command === "auth" && args.length === 1 && args[0] === "login";
  const probing = command === "auth" && args.length === 1 && args[0] === "check";
  if (!signingIn && !probing && command !== "run" && command !== "session") throw new Error();
  failure = "agy-credential";
  const auth = signingIn ? undefined : await credentials();
  if (auth?.GEMINI_API_KEY) {
    if (probing) return check(auth.GEMINI_API_KEY);
    return launch({ ...env, ...auth }, [auth.GEMINI_API_KEY]);
  }
  env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = "1";
  env.SSL_CERT_FILE = process.env.SSL_CERT_FILE;
  if (signingIn) return login(home, env);
  failure = "agy-oauth-profile";
  const bytes = Buffer.from(auth.agyOAuth, "base64");
  const { token, unified } = oauthProfile(bytes);
  failure = "agy-unknown";
  const path = tokenPath(home, unified);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, bytes, { mode: 0o600 });
  // AGY 1.6.4 selects the unified profile by this empty sibling file.
  if (unified) writeFileSync(path + "-session", "", { mode: 0o600 });
  if (probing) {
    const status = spawnSync(cli, ["login", "--status"], { env, cwd: home, stdio: "ignore", timeout: 30_000 });
    if (status.status !== 0) throw new Error();
    return;
  }
  return launch(env, [auth.agyOAuth, token.access_token, token.refresh_token, token.id_token]);
}

try {
  const home = mkdtempSync(nativeTerminal ? join(process.env.HOME, "agy-") : "/tmp/dev-agent-agy-");
  let frame;
  try { frame = await main(home); }
  finally { rmSync(home, { recursive: true, force: true }); }
  if (frame) console.log(JSON.stringify(frame));
} catch (error) {
  if (issuePlan) {
    if (error instanceof NativeGrantError && [401, 403].includes(error.status)) failure = "agy-grant-denied";
    if (error?.name === "TimeoutError" || ["ENOTFOUND", "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT"].includes(error?.cause?.code)) {
      failure = "agy-network";
    }
    console.log(JSON.stringify({ type: "turn.failed", error: { code: failure } }));
  } else console.error(error instanceof NativeGrantError ? error.message :
    command === "auth" ? "Antigravity authentication failed" : "Antigravity did not complete successfully");
  process.exitCode = 1;
}
