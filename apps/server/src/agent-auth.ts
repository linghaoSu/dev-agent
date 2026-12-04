import { readFile, stat } from "node:fs/promises";
import path from "node:path";

import {
  AUTH_CONFIGURABLE_AGENTS,
  AgentAuthError,
  CURSOR_AUTH_FILE,
  CURSOR_API_KEY_FILE,
  OPENCODE_AUTH_FILE,
  writeCredentialMaterial,
  type AuthConfigurableAgent,
} from "./credential-storage.ts";
import { serializeFileWrites } from "./file-write-queue.ts";
import type { AppConfig } from "./config.ts";

// The on-disk layout, its writers and the error type live in
// `credential-storage.ts`, which knows only about directories; this module
// keeps the deployment-global directories and the HTTP-facing status/update
// API on top of it. Re-exported so the existing import sites keep working.
export { AUTH_CONFIGURABLE_AGENTS, AgentAuthError, CURSOR_AUTH_FILE, CURSOR_API_KEY_FILE, OPENCODE_AUTH_FILE, type AuthConfigurableAgent };

/**
 * Console-managed agent credentials.
 *
 * The deployment already bind-mounts the agent secret directories into BOTH
 * the server and every runner container (see deploy/docker-compose.yml:
 * CODEX_HOME_HOST → CODEX_HOME, CLAUDE_CONFIG_HOST → CLAUDE_CONFIG_DIR), so a
 * file written here by the server is immediately visible to the next runner
 * without any restart. This module only ever REPORTS whether credentials
 * exist and which method they use — the secret values themselves never leave
 * the filesystem through this API.
 */

/**
 * `apiKey` — a bare API key the console turned into the agent's on-disk
 *            format (Codex auth.json OPENAI_API_KEY / Claude settings.json
 *            env.ANTHROPIC_API_KEY).
 * `oauth`  — a pasted login artifact (Codex ChatGPT tokens / Claude
 *            .credentials.json).
 * `unknown`— a credential file exists but matches neither shape; still
 *            reported as configured because the CLI may well accept it.
 */
export type AgentAuthMethod = "apiKey" | "oauth" | "unknown";

export interface AgentAuthStatus {
  agent: AuthConfigurableAgent;
  configured: boolean;
  method?: AgentAuthMethod;
  /** mtime of the newest credential file, ISO — never the file content. */
  updatedAt?: string;
}

export type AgentAuthUpdateInput =
  | { agent: AuthConfigurableAgent; method: "apiKey"; value: string }
  | { agent: AuthConfigurableAgent; method: "json"; value: string };

const MAX_CREDENTIAL_BYTES = 64 * 1024;

type AgentDirConfig = Pick<AppConfig, "codexHome" | "claudeConfigDir" | "opencodeConfigDir" | "cursorConfigDir">;

/** Directory holding the given agent's credentials, from the server's view. */
function agentDir(config: AgentDirConfig, agent: AuthConfigurableAgent): string {
  const dir = agent === "codex"
    ? config.codexHome
    : agent === "claude"
      ? config.claudeConfigDir
      : agent === "opencode"
        ? config.opencodeConfigDir
        : config.cursorConfigDir;
  if (!dir) {
    throw new AgentAuthError(503, `${agent} credential directory is not configured on this deployment`);
  }
  return dir;
}

export async function getAgentAuthStatuses(config: AgentDirConfig): Promise<AgentAuthStatus[]> {
  return Promise.all(AUTH_CONFIGURABLE_AGENTS.map((agent) => getAgentAuthStatus(config, agent)));
}

async function getAgentAuthStatus(config: AgentDirConfig, agent: AuthConfigurableAgent): Promise<AgentAuthStatus> {
  let dir: string;
  try {
    dir = agentDir(config, agent);
  } catch {
    return { agent, configured: false };
  }
  if (agent === "codex") return codexStatus(dir);
  if (agent === "claude") return claudeStatus(dir);
  if (agent === "opencode") return opencodeStatus(dir);
  return cursorStatus(dir);
}

async function cursorStatus(dir: string): Promise<AgentAuthStatus> {
  const browserLogin = await readJsonFile(path.join(dir, CURSOR_AUTH_FILE));
  if (browserLogin) {
    const hasOauth = [browserLogin.record.accessToken, browserLogin.record.refreshToken]
      .some((value) => typeof value === "string" && value.length > 0);
    if (hasOauth) {
      return { agent: "cursor", configured: true, method: "oauth", updatedAt: browserLogin.mtime };
    }
    if (typeof browserLogin.record.apiKey === "string" && browserLogin.record.apiKey) {
      return { agent: "cursor", configured: true, method: "apiKey", updatedAt: browserLogin.mtime };
    }
  }
  try {
    const info = await stat(path.join(dir, CURSOR_API_KEY_FILE));
    return { agent: "cursor", configured: true, method: "apiKey", updatedAt: info.mtime.toISOString() };
  } catch {
    return { agent: "cursor", configured: false };
  }
}

/**
 * opencode's auth.json is `{ [providerId]: { type: "api" | "oauth" | "wellknown", ... } }`
 * as written by `opencode auth login`. One file holds every provider, so the
 * reported method summarises the set: any OAuth entry counts as oauth, all-API
 * entries as apiKey, and an empty object is not configured at all.
 */
async function opencodeStatus(dir: string): Promise<AgentAuthStatus> {
  const parsed = await readJsonFile(path.join(dir, OPENCODE_AUTH_FILE));
  if (!parsed) {
    return { agent: "opencode", configured: false };
  }
  const entries = Object.values(parsed.record).filter(
    (entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object" && !Array.isArray(entry),
  );
  if (entries.length === 0) {
    return { agent: "opencode", configured: false };
  }
  const types = entries.map((entry) => entry.type);
  const method: AgentAuthMethod = types.some((type) => type === "oauth")
    ? "oauth"
    : types.every((type) => type === "api")
      ? "apiKey"
      : "unknown";
  return { agent: "opencode", configured: true, method, updatedAt: parsed.mtime };
}

async function codexStatus(dir: string): Promise<AgentAuthStatus> {
  const file = path.join(dir, "auth.json");
  const parsed = await readJsonFile(file);
  if (!parsed) {
    return { agent: "codex", configured: false };
  }
  const method: AgentAuthMethod = typeof parsed.record.OPENAI_API_KEY === "string" && parsed.record.OPENAI_API_KEY
    ? "apiKey"
    : parsed.record.tokens
      ? "oauth"
      : "unknown";
  return { agent: "codex", configured: true, method, updatedAt: parsed.mtime };
}

async function claudeStatus(dir: string): Promise<AgentAuthStatus> {
  const credentials = await readJsonFile(path.join(dir, ".credentials.json"));
  if (credentials) {
    return { agent: "claude", configured: true, method: "oauth", updatedAt: credentials.mtime };
  }
  const settings = await readJsonFile(path.join(dir, "settings.json"));
  if (settings) {
    const env = settings.record.env;
    const hasKey = Boolean(
      env && typeof env === "object" && !Array.isArray(env) &&
      typeof (env as Record<string, unknown>).ANTHROPIC_API_KEY === "string" &&
      (env as Record<string, unknown>).ANTHROPIC_API_KEY,
    );
    const hasHelper = typeof settings.record.apiKeyHelper === "string" && settings.record.apiKeyHelper;
    if (hasKey || hasHelper) {
      return { agent: "claude", configured: true, method: "apiKey", updatedAt: settings.mtime };
    }
  }
  return { agent: "claude", configured: false };
}

export async function updateAgentAuth(config: AgentDirConfig, input: AgentAuthUpdateInput): Promise<AgentAuthStatus> {
  const dir = agentDir(config, input.agent);
  const value = input.value.trim();
  if (!value) {
    throw new AgentAuthError(400, "value must not be empty");
  }
  if (Buffer.byteLength(value, "utf8") > MAX_CREDENTIAL_BYTES) {
    throw new AgentAuthError(400, "credential payload is too large");
  }

  // The whole multi-file update runs under a per-directory lock (a previous review
  // review): claude's method switch touches BOTH settings.json and
  // .credentials.json, and two interleaved switches could otherwise delete
  // each other's artifact and leave no credential at all.
  await serializeFileWrites(dir, () => writeCredentialMaterial(dir, input.agent, input.method, value));
  return getAgentAuthStatus(config, input.agent);
}

async function readJsonFile(
  file: string,
): Promise<{ record: Record<string, unknown>; mtime: string } | undefined> {
  try {
    const [raw, info] = await Promise.all([readFile(file, "utf8"), stat(file)]);
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return undefined;
    }
    return { record: parsed as Record<string, unknown>, mtime: info.mtime.toISOString() };
  } catch {
    return undefined;
  }
}
