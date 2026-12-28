#!/usr/local/bin/node
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

const google = "https://generativelanguage.googleapis.com";
const [command, ...args] = process.argv.slice(2);
const nativeTerminal = command === "session" && process.env.CI_AGENT_AGY_SESSION === "1";
const reviewGateway = process.env.DEV_AGENT_AGY_REVIEW_GATEWAY;
const reviewToken = process.env.DEV_AGENT_AGY_REVIEW_TOKEN;

function credentials() {
  const { DEV_AGENT_AUTH_DIR: dir, ANTHROPIC_BASE_URL: gateway, ANTHROPIC_AUTH_TOKEN: token } = process.env;
  if (reviewGateway !== undefined || reviewToken !== undefined) {
    if (command !== "run" || dir || process.env.DEV_AGENT_AGY_PROPOSAL === "1" ||
        !/^ci-agent-task-[A-Za-z0-9_-]{43}$/.test(reviewToken ?? "")) throw new Error();
    const url = new URL(reviewGateway);
    if (!["https:", "http:"].includes(url.protocol) || url.search || url.hash || url.username || url.password ||
        !url.pathname.endsWith("/proxy/gemini")) throw new Error();
    return { GEMINI_API_KEY: reviewToken, GOOGLE_GEMINI_BASE_URL: reviewGateway };
  }
  if (dir && !nativeTerminal) {
    const { apiKey } = JSON.parse(readFileSync(join(dir, "auth.json"), "utf8"));
    if (typeof apiKey !== "string" || !/^\S+$/.test(apiKey)) throw new Error();
    return { GEMINI_API_KEY: apiKey, GOOGLE_GEMINI_BASE_URL: google };
  }
  // Both native roles receive a non-secret placeholder. The egress policy
  // authenticates the caller and the server checks its distinct audience.
  if (dir || (command !== "run" && !nativeTerminal) || token !== "substrate-egress-placeholder" ||
      !/^https:\/\/[a-zA-Z0-9][a-zA-Z0-9.-]*(?::\d+)?\/internal\/substrate\/claude$/.test(gateway)) throw new Error();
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

function result(output, apiKey) {
  // Discard intermediate tool output. Only one completed turn can be published.
  const lines = output.trimEnd().split("\n").filter(Boolean);
  const last = JSON.parse(lines.pop());
  for (const line of lines) {
    const { event } = JSON.parse(line);
    if (typeof event !== "string" || event === "result" || event === "error") throw new Error();
  }
  const { status, response, error } = last.result;
  if (last.event !== "result" || status !== "SUCCESS" || error || typeof response !== "string" ||
      !response.trim() || response.includes(apiKey) || Buffer.byteLength(response) > 1024 * 1024) throw new Error();
  return { type: "result", subtype: "success", is_error: false, result: response };
}

function launch(auth, home) {
  const { values: { model, effort } } = parseArgs({ args, options: { model: { type: "string" }, effort: { type: "string" } } });
  // Reject custom model URLs, which could route the mounted key to a different host.
  if (model !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(model)) throw new Error();
  if (effort !== undefined && !["none", "low", "medium", "high", "xhigh", "max"].includes(effort)) throw new Error();
  const flags = ["--no-server", "--log-file", "/dev/null", "--settings", '{"modelProvider":"gemini"}'];
  if (model) flags.push("--model", model);
  if (effort) flags.push("--effort", effort);
  const env = { HOME: home, PATH: "/pnpm:/usr/local/bin:/usr/bin:/bin", SHELL: "/bin/bash", LANG: "C.UTF-8", ...auth };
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
    // Docker tasks can edit the checkout even when the CLI's terminal sandbox is unavailable.
    if ((process.env.DEV_AGENT_AUTH_DIR || reviewGateway) && process.env.DEV_AGENT_AGY_PROPOSAL !== "1") flags.push("--mode", "accept-edits");
    flags.push("--disable-slash-commands", "--input-format", "stream-json", "--output-format", "stream-json");
    io = {
      stdio: ["pipe", "pipe", "ignore"], encoding: "utf8", maxBuffer: 16 * 1024 * 1024, killSignal: "SIGKILL",
      input: JSON.stringify({ event: "user", message: { content } }) + "\n",
    };
  }
  // The native PTY owns the temporary home and must reap AGY itself before removing it.
  const cli = "/usr/local/bin/agy";
  if (nativeTerminal) return process.execve(cli, [cli, ...flags], env);
  const child = spawnSync(cli, flags, { env, ...io });
  if (child.error || child.status !== 0) throw new Error();
  if (command === "run") return result(child.stdout, auth.GEMINI_API_KEY);
}

try {
  if (command === "auth" && args.length === 1 && args[0] === "check") {
    await check(credentials().GEMINI_API_KEY);
  } else if (command === "run" || command === "session") {
    const auth = credentials();
    const home = mkdtempSync(nativeTerminal ? join(process.env.HOME, "agy-") : "/tmp/dev-agent-agy-");
    let frame;
    try { frame = launch(auth, home); }
    finally { rmSync(home, { recursive: true, force: true }); }
    if (frame) console.log(JSON.stringify(frame));
  } else throw new Error();
} catch {
  console.error(command === "auth" ? "Antigravity API key verification failed" : "Antigravity did not complete successfully");
  process.exitCode = 1;
}
