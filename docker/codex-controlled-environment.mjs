import { createHash } from "node:crypto";
import path from "node:path";

const MAX_BYTES = 256 * 1024;
const allowed = new Set([
  "GITLAB_TOKEN", "GITLAB_FE_PR_TOKEN", "GITLAB_FE_PR_TOKEN_NAME", "GITLAB_URL", "GITLAB_HOST", "GL_HOST", "GLAB_NO_PROMPT", "GITLAB_PROJECT", "GITLAB_PROJECT_BRANCH",
  "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL",
  "GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0", "GIT_TERMINAL_PROMPT",
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy",
  "AGENT_CAPABILITIES_FILE", "PNPM_STORE_DIR", "NPM_CONFIG_STORE_DIR",
  "CODEGRAPH_TELEMETRY", "CODEGRAPH_INSTALL_ENABLED", "CODEGRAPH_INIT_ENABLED",
  "SELENIUM_REMOTE_URL", "SELENIUM_PREVIEW_URL", "SELENIUM_VIDEO_DIR", "SELENIUM_OPEN_WAIT_MS",
  "BROWSER_ARTIFACT_ROOT", "BROWSER_TASK_ARTIFACT_DIR", "BROWSER_RECORDING_ENABLED",
  "BACKEND_TEST_BASE_URL", "BACKEND_TEST_TOKEN", "VUE_APP_API_URL", "VUE_APP_AUTH",
  "CI_AGENT_PROXY_TOKEN_FILE", "CI_AGENT_PROXY_TOKEN_ENV", "OPENAI_API_KEY", "OPENAI_BASE_URL", "CI_AGENT_AX_SOCKS_PROXY_FILE",
]);
const legacyDirectories = new Set(["CODEX_HOME", "CLAUDE_CONFIG_DIR", "OPENCODE_CONFIG_DIR", "CURSOR_CONFIG_DIR"]);
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const fail = () => { throw new Error("invalid_controlled_task_environment"); };
const exact = (value, keys) => object(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const canonical = value => JSON.stringify(value, (_, item) => object(item)
  ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);

function scope(input) {
  if (!exact(input, ["bindingHash", "home"]) || !/^[a-f0-9]{64}$/.test(input.bindingHash)
    || typeof input.home !== "string" || !/^\/(?:[^\x00-\x1f\x7f/]+\/)*[^\x00-\x1f\x7f/]+$/.test(input.home)
    || input.home.split("/").some(part => part === "." || part === "..")) fail();
}

/** Only the trusted Worker builds this private file. No public env-bag API. */
export function createCodexControlledEnvironment(source, input) {
  scope(input);
  if (!object(source) || Object.keys(source).length > 64) fail();
  const env = Object.create(null);
  for (const [key, value] of Object.entries(source)) {
    // Legacy credential mounts are deliberately replaced by this execution's
    // private HOME; never expose other agents' shared credential directories.
    if (legacyDirectories.has(key)) continue;
    if (!allowed.has(key)) fail();
    env[key] = value;
  }
  Object.assign(env, { HOME: input.home, CODEX_HOME: `${input.home}/.codex`, CI_AGENT_RUNNER_AGENT: "codex" });
  const capsule = { version: 1, bindingHash: input.bindingHash, env };
  validateCodexControlledEnvironment(capsule, input);
  return Object.freeze({ ...capsule, env: Object.freeze({ ...env }) });
}

/** Validate sealed bytes at launch and when recovering credential baselines. */
export function validateCodexControlledEnvironment(capsule, input) {
  scope(input);
  if (!exact(capsule, ["version", "bindingHash", "env"]) || capsule.version !== 1 || capsule.bindingHash !== input.bindingHash
    || !object(capsule.env) || Object.keys(capsule.env).length > 64) fail();
  const env = capsule.env;
  if (env.HOME !== input.home || env.CODEX_HOME !== `${input.home}/.codex` || env.CI_AGENT_RUNNER_AGENT !== "codex") fail();
  if (env.CI_AGENT_AX_SOCKS_PROXY_FILE !== undefined && env.CI_AGENT_AX_SOCKS_PROXY_FILE !== `${path.posix.dirname(input.home)}/network/socks-proxy-url`) fail();
  for (const [key, value] of Object.entries(env)) {
    if (!allowed.has(key) && !["HOME", "CODEX_HOME", "CI_AGENT_RUNNER_AGENT"].includes(key)) fail();
    if (typeof value !== "string" || value.includes("\0") || Buffer.byteLength(value) > 64 * 1024) fail();
  }
  if (Buffer.byteLength(canonical(capsule)) > MAX_BYTES) fail();
  return Object.freeze({ ...env });
}

/** Select the execution wrapper's dynamically allocated broker, never inherit
 * the daemon's general environment or a proxy from an unrelated process. */
export function codexControlledTaskChildEnvironment(capsule, input, brokerEnvironment = {}) {
  const env = { ...validateCodexControlledEnvironment(capsule, input) };
  if (env.CI_AGENT_AX_SOCKS_PROXY_FILE !== undefined) {
    const keys = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"];
    const endpoint = brokerEnvironment.HTTP_PROXY;
    if (typeof endpoint !== "string" || !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(endpoint)
      || Number(new URL(endpoint).port) > 65535 || keys.some(key => brokerEnvironment[key] !== endpoint)) fail();
    for (const key of keys) env[key] = endpoint;
    // The sealed task selects its bypass list. The wrapper supplies a fallback
    // only for tasks that did not configure one.
    if (env.NO_PROXY === undefined) env.NO_PROXY = env.no_proxy ?? `localhost,127.0.0.1,${env.GITLAB_HOST ?? ""}`;
    if (env.no_proxy === undefined) env.no_proxy = env.NO_PROXY;
  }
  delete env.CI_AGENT_AX_SOCKS_PROXY_FILE;
  return Object.freeze(env);
}

export function codexControlledTransportEnvironment(capsule, input) {
  const env = validateCodexControlledEnvironment(capsule, input);
  if (env.CI_AGENT_AX_SOCKS_PROXY_FILE === undefined) return undefined;
  // The marker belongs only to the sealed capsule. The execution request
  // carries the hash of its separate SOCKS input, never the marker or URL.
  const keys = ["NO_PROXY", "GITLAB_HOST"].filter(key => env[key] !== undefined);
  return keys.length ? Object.freeze(Object.fromEntries(keys.map(key => [key, env[key]]))) : undefined;
}

export function validateCodexControlledTransportEnvironment(transport, capsule, input) {
  const expected = codexControlledTransportEnvironment(capsule, input);
  if (expected === undefined) {
    if (transport !== undefined && (!object(transport) || Object.keys(transport).length)) fail();
  } else if (!object(transport) || canonical(transport) !== canonical(expected)) fail();
}

export function codexControlledEnvironmentFile(capsule) {
  const content = canonical(capsule) + "\n";
  if (Buffer.byteLength(content) > MAX_BYTES) fail();
  return { path: "bridge/task-env.json", content, sha256: createHash("sha256").update(content).digest("hex") };
}
