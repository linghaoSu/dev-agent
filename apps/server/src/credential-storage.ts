import { isCodingAgentAddon, type AgentName } from "@ci-agent/shared";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";

import { credentialServerDir } from "./credential-dirs.ts";
import { writeSecretFile } from "./file-write-queue.ts";
import { readPrivateSourceFile } from "./private-source-file.ts";
import type { AppConfig } from "./config.ts";

/**
 * Per-credential storage: the on-disk layout of one credential's directory,
 * plus the three things every caller needs from it — write the material, hash
 * it, and read back the token values for redaction.
 *
 * Everything here takes a DIRECTORY, never a credential id and never the
 * database: the migration (P1-4) stages a copy in a temp directory before it
 * lands, and the redactor (P2-5) only ever has a resolved path. The one
 * exception is `removeCredentialDir`, which re-derives its own path on purpose
 * (see below).
 */

export type AuthConfigurableAgent = AgentName;

export const AUTH_CONFIGURABLE_AGENTS: readonly AuthConfigurableAgent[] = ["codex", "claude", "opencode"];

/**
 * opencode's credential store lives under XDG_DATA_HOME, not its config dir.
 * The runner entrypoint links `$OPENCODE_CONFIG_DIR/data` to
 * `~/.local/share/opencode`, so this is the path both sides agree on.
 */
export const OPENCODE_AUTH_FILE = path.join("data", "auth.json");

export class AgentAuthError extends Error {
  constructor(readonly statusCode: number, message: string) {
    super(message);
    this.name = "AgentAuthError";
  }
}

/** copilot credentials never touch the filesystem — their token is a DB column. */
export type CredentialStorageMethod = "apiKey" | "json";

/**
 * The files this agent's credential consists of, relative to its directory.
 * The order is the fingerprint order and must not change: it is what makes a
 * hash comparable across the migration's source and target directories.
 */
export function credentialFilesFor(agent: AuthConfigurableAgent): readonly string[] {
  if (agent === "codex" || isCodingAgentAddon(agent)) return ["auth.json"];
  if (agent === "claude") return [".credentials.json", "settings.json"];
  return [OPENCODE_AUTH_FILE];
}

/**
 * Writes one credential's material into its own directory.
 *
 * NOT serialised: the caller owns the lock. Taking `serializeFileWrites(dir)`
 * here as well would deadlock every caller that already holds it — the queue
 * registers its tail synchronously, so the inner call would wait on the outer
 * one that is waiting on it.
 */
/**
 * Directory only, no files: for a row whose material will be written by the
 * interactive-login container. Same 0700 rule as `writeCredentialMaterial`.
 */
export async function prepareCredentialDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
}

export async function writeCredentialMaterial(
  dir: string,
  agent: AuthConfigurableAgent,
  method: CredentialStorageMethod,
  value: string,
): Promise<void> {
  // Only new directories get 0700 — mkdir leaves an existing one's mode alone,
  // and tightening directories that predate per-credential storage belongs to
  // the migration, not to a routine credential save.
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (agent === "codex") {
    await writeCodexAuth(dir, method, value);
  } else if (isCodingAgentAddon(agent)) {
    const content = method === "apiKey" ? { apiKey: assertBareSecret(value) } : addonSecrets(value);
    await writeSecretFile(path.join(dir, "auth.json"), JSON.stringify(content) + "\n");
  } else if (agent === "claude") {
    await writeClaudeAuth(dir, method, value);
  } else {
    await writeOpencodeAuth(dir, method, value);
  }
}

// Adapter-owned key names. Every value is secret and must enter literal redaction.
function addonSecrets(value: string): Record<string, string> {
  const data = assertJsonObject(value);
  const values = Object.values(data);
  if (!values.length || !values.every(item => typeof item === "string" && item.trim())) {
    throw new AgentAuthError(400, "Addon auth.json must contain non-empty string values");
  }
  return data as Record<string, string>;
}

export async function readAddonAuth(dir: string): Promise<Record<string, string> | undefined> {
  const data = await readPrivateSourceFile(dir, "auth.json");
  return data ? addonSecrets(data.toString("utf8")) : undefined;
}

export async function readAddonSecrets(dir: string): Promise<string[]> {
  return Object.values(await readAddonAuth(dir) ?? {});
}

export async function readAddonApiKey(dir: string): Promise<string | undefined> {
  const key = (await readAddonAuth(dir))?.apiKey;
  return key ? assertBareSecret(key) : undefined;
}

async function writeCodexAuth(dir: string, method: CredentialStorageMethod, value: string): Promise<void> {
  const content = method === "apiKey"
    ? JSON.stringify({ OPENAI_API_KEY: assertBareSecret(value) }, null, 2)
    : JSON.stringify(assertJsonObject(value), null, 2);
  await writeSecretFile(path.join(dir, "auth.json"), `${content}\n`);
}

/**
 * opencode has no single "the" API key: credentials are per provider. The
 * console's API-key field therefore has no unambiguous target and only the
 * pasted-JSON method is accepted — the operator pastes the auth.json that
 * `opencode auth login` produced (or a hand-written provider map).
 */
async function writeOpencodeAuth(dir: string, method: CredentialStorageMethod, value: string): Promise<void> {
  if (method !== "json") {
    throw new AgentAuthError(400, "opencode credentials are per provider; paste the auth.json object instead of a bare API key");
  }
  const content = JSON.stringify(assertJsonObject(value), null, 2);
  const file = path.join(dir, OPENCODE_AUTH_FILE);
  // opencode is the only agent with a nested layout, and the atomic write
  // would create `data/` with the default 0755. Create it here so every
  // directory under a credential root carries the same owner-only mode.
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await writeSecretFile(file, `${content}\n`);
}

/**
 * The two native methods are MUTUALLY EXCLUSIVE. `getAgentAuthStatus` reads
 * `.credentials.json` first, so leaving it in place after an API-key write
 * would pin the reported method to "oauth" forever and the console would keep
 * showing a source the operator just replaced. Each write therefore removes
 * the other method's artifact.
 */
async function writeClaudeAuth(dir: string, method: CredentialStorageMethod, value: string): Promise<void> {
  const settingsFile = path.join(dir, "settings.json");
  const credentialsFile = path.join(dir, ".credentials.json");
  if (method === "json") {
    const content = JSON.stringify(assertJsonObject(value), null, 2);
    // Read settings.json STRICTLY before touching anything: a corrupt or
    // unreadable file would let removeClaudeApiKey() silently skip the
    // cleanup, leaving the old API key to win over the OAuth credential the
    // console then reports (a previous review review). ENOENT is fine — nothing to
    // clean. The strict read happening BEFORE the credentials write keeps
    // the switch atomic-ish: on failure neither file has changed.
    const settings = await readJsonFileStrict(settingsFile);
    await writeSecretFile(credentialsFile, `${content}\n`);
    if (settings) {
      await removeClaudeApiKeyFrom(settingsFile, settings.record);
    }
    return;
  }
  // Merge into settings.json rather than replacing it: the same file also
  // carries deployment-authored model/permission settings for the runner.
  assertBareSecret(value);
  // The merge base must be trustworthy: a corrupt or unreadable settings.json
  // read as {} would let a routine key save atomically ERASE deployment-
  // authored model/permission config (a previous review review). Only a genuinely
  // absent file starts from empty.
  const existing = (await readJsonFileStrict(settingsFile))?.record ?? {};
  const env = existing.env && typeof existing.env === "object" && !Array.isArray(existing.env)
    ? (existing.env as Record<string, unknown>)
    : {};
  const next = { ...existing, env: { ...env, ANTHROPIC_API_KEY: value } };
  await writeSecretFile(settingsFile, `${JSON.stringify(next, null, 2)}\n`);
  await rm(credentialsFile, { force: true });
}

/** Strips only the API key from an already-read settings.json record. */
async function removeClaudeApiKeyFrom(settingsFile: string, existing: Record<string, unknown>): Promise<void> {
  const env = existing.env && typeof existing.env === "object" && !Array.isArray(existing.env)
    ? { ...(existing.env as Record<string, unknown>) }
    : undefined;
  const hadHelper = typeof existing.apiKeyHelper === "string" && existing.apiKeyHelper;
  if ((!env || !("ANTHROPIC_API_KEY" in env)) && !hadHelper) {
    return;
  }
  if (env) {
    delete env.ANTHROPIC_API_KEY;
  }
  const next: Record<string, unknown> = { ...existing };
  delete next.apiKeyHelper;
  if (env) {
    next.env = env;
  }
  await writeSecretFile(settingsFile, `${JSON.stringify(next, null, 2)}\n`);
}

/**
 * Content hash of the files this agent's credential consists of. Hashing the
 * CONTENT rather than mtime+size makes the check insensitive to a rewrite that
 * produces an identical credential, which is not a change worth voiding a
 * probe over. Missing files hash as absent rather than throwing.
 *
 * Only the RELATIVE file name goes into the digest, so the same credential
 * hashes the same in the old global directory, in a migration staging
 * directory and under `CREDENTIALS_ROOT/<storageDir>`. The migration compares
 * source against target and the probe persists the value, so a hash that
 * changed with the mount path would be useless for both.
 */
export async function credentialFingerprintForDir(dir: string, agent: AuthConfigurableAgent): Promise<string> {
  const files = new Map<string, Buffer>();
  for (const name of credentialFilesFor(agent)) {
    try {
      const content = isCodingAgentAddon(agent) ? await readPrivateSourceFile(dir, name) : await readFile(path.join(dir, name));
      if (content) files.set(name, content);
    } catch { /* Existing fingerprint contract treats unreadable files as absent. */ }
  }
  return credentialFingerprintForFiles(agent, files);
}

/** Same fingerprint for a verified AX launch snapshot without staging secrets on disk. */
export function credentialFingerprintForFiles(agent: AuthConfigurableAgent, files: ReadonlyMap<string, Buffer>): string {
  const hash = createHash("sha256");
  for (const name of credentialFilesFor(agent)) {
    const content = files.get(name);
    // Preserve the historical missing-file fingerprint: the old chained read
    // updated this prefix before readFile rejected, then appended the marker.
    hash.update(name).update("\0");
    if (content === undefined) hash.update(name).update("\0absent");
    else hash.update(content);
    hash.update("\0");
  }
  return hash.digest("hex");
}

/**
 * Every token value stored in this credential's directory, for the task log
 * redactor. Never throws and never logs: a missing file, invalid JSON or an
 * absent field simply contributes nothing. Deduplicated, empty strings dropped.
 *
 * Best-effort, not exhaustive: an unobserved field name or a token too short
 * to pass the claude heuristic below contributes nothing, silently. Callers
 * must keep their own pattern-based fallback rather than treating this as the
 * complete set of secrets.
 */
export async function readCredentialTokenFields(dir: string, agent: AuthConfigurableAgent): Promise<string[]> {
  const found: string[] = [];
  if (isCodingAgentAddon(agent)) {
    const auth = await readAddonAuth(dir);
    found.push(...Object.values(auth ?? {}));
    // AGY unpacks its native credentials inside the runner. Scrub the individual tokens as well as the envelope.
    if (agent === "addon-agy" && auth?.agyOAuth) {
      try {
        const data = asRecord(JSON.parse(Buffer.from(auth.agyOAuth, "base64").toString("utf8")));
        const token = asRecord(data?.token);
        pushString(found, token?.access_token);
        pushString(found, token?.refresh_token);
        pushString(found, token?.id_token);
      } catch {
        // An incomplete login still contributes the original value.
      }
    }
  } else if (agent === "codex") {
    const record = await readJsonRecord(path.join(dir, "auth.json"));
    if (record) {
      pushString(found, record.OPENAI_API_KEY);
      const tokens = asRecord(record.tokens);
      if (tokens) {
        pushString(found, tokens.access_token);
        pushString(found, tokens.refresh_token);
        pushString(found, tokens.id_token);
      }
    }
  } else if (agent === "opencode") {
    const record = await readJsonRecord(path.join(dir, OPENCODE_AUTH_FILE));
    for (const entry of Object.values(record ?? {})) {
      const provider = asRecord(entry);
      if (!provider) continue;
      // Only the api (`key`) and oauth (`access`/`refresh`) shapes have been
      // observed in a real auth.json. The `wellknown` entry type exists in
      // opencode's union but its field names are unknown; extend here once
      // one turns up.
      pushString(found, provider.key);
      pushString(found, provider.access);
      pushString(found, provider.refresh);
    }
  } else if (agent === "claude") {
    const credentials = await readJsonRecord(path.join(dir, ".credentials.json"));
    if (credentials) {
      collectSecretLeaves(credentials, undefined, found);
    }
    const settings = await readJsonRecord(path.join(dir, "settings.json"));
    const env = asRecord(settings?.env);
    if (env) {
      pushString(found, env.ANTHROPIC_API_KEY);
    }
  }
  return [...new Set(found)];
}

const SECRET_KEY_PATTERN = /token|key|secret|credential/i;
/** Keys that match SECRET_KEY_PATTERN yet never hold a secret. */
const SECRET_KEY_DENYLIST = new Set(["expiresAt", "subscriptionType", "scopes", "type", "subscription"]);

/**
 * Claude's `.credentials.json` has no documented schema and the CLI has
 * changed field names before, so the OAuth tokens are found by shape instead
 * of a hard-coded path. The three gates matter in both directions: a missed
 * token leaks into task logs, but an over-eager match ("max", a scope name, an
 * ISO timestamp) turns every ordinary occurrence of that word in the log into
 * `[REDACTED]` and leaves the operator unable to tell redaction from data.
 */
function collectSecretLeaves(value: unknown, key: string | undefined, into: string[]): void {
  if (Array.isArray(value)) {
    for (const item of value) collectSecretLeaves(item, key, into);
    return;
  }
  const record = asRecord(value);
  if (record) {
    for (const [childKey, child] of Object.entries(record)) collectSecretLeaves(child, childKey, into);
    return;
  }
  if (typeof value !== "string" || key === undefined) return;
  if (!SECRET_KEY_PATTERN.test(key) || SECRET_KEY_DENYLIST.has(key)) return;
  if (value.length < 32 || /\s/.test(value) || /^\d{4}-\d{2}-\d{2}T/.test(value)) return;
  into.push(value);
}

/**
 * Deletes `CREDENTIALS_ROOT/<storageDir>`. Takes the name rather than a path
 * so the recursion target is derived here: an irreversible `rm -r` must not
 * trust a directory string assembled by the caller.
 */
export async function removeCredentialDir(
  config: RemoveCredentialDirConfig,
  storageDir: string,
): Promise<void> {
  const dir = credentialServerDir(config, storageDir);
  const root = path.dirname(dir);
  if (dir === root || !dir.startsWith(`${root}${path.sep}`)) {
    // Unreachable while assertCredentialStorageDir keeps its whitelist; kept
    // so relaxing that pattern cannot silently turn into an escaping delete.
    throw new AgentAuthError(400, "refusing to delete a directory outside the credentials root");
  }
  // 迁移只 copy 不删：全局目录仍是 legacy 部署的唯一凭证来源，一次错误的
  // storageDir 指到它们身上会把整个部署的凭证删空。前三项与
  // credential-migration.ts 的 sourceDirFor 同源（server 命名空间，即这里 rm 真正
  // 作用到的命名空间）；*Host 是宿主侧路径，仅作两侧同名部署的冗余保险。
  for (const legacy of [
    config.codexHome,
    config.claudeConfigDir,
    config.opencodeConfigDir,
    config.credentialsRoot,
    config.codexHomeHost,
    config.claudeConfigHost,
    config.opencodeConfigHost,
    config.credentialsRootHost,
  ]) {
    if (!legacy) continue;
    const resolved = path.resolve(legacy);
    if (resolved === dir || resolved.startsWith(`${dir}${path.sep}`)) {
      throw new AgentAuthError(400, "refusing to delete a directory that holds legacy global credentials");
    }
  }
  await rm(dir, { recursive: true, force: true });
}

export type RemoveCredentialDirConfig = Pick<
  AppConfig,
  | "credentialsRoot"
  | "codexHome"
  | "claudeConfigDir"
  | "opencodeConfigDir"
  | "codexHomeHost"
  | "claudeConfigHost"
  | "opencodeConfigHost"
  | "credentialsRootHost"
>;

function pushString(into: string[], value: unknown): void {
  if (typeof value === "string" && value) into.push(value);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Read just the native Codex API key; OAuth access tokens cannot stand in for it. */
export async function readNativeCodexApiKey(dir: string): Promise<string | undefined> {
  const content = await readPrivateSourceFile(dir, "auth.json");
  const record = content ? asRecord(JSON.parse(content.toString("utf8")) as unknown) : undefined;
  return typeof record?.OPENAI_API_KEY === "string" ? assertBareSecret(record.OPENAI_API_KEY) : undefined;
}

const CODEX_PLAN_TYPE_PATTERN = /^[a-z0-9_-]{1,64}$/;

function planTypeFromJwt(token: unknown): string | undefined {
  if (typeof token !== "string") return undefined;
  const payload = token.split(".")[1];
  if (!payload) return undefined;
  try {
    const claims = asRecord(JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as unknown);
    const authClaim = asRecord(claims?.["https://api.openai.com/auth"]);
    const raw = authClaim?.chatgpt_plan_type ?? claims?.chatgpt_plan_type;
    if (typeof raw !== "string") return undefined;
    const normalized = raw.trim().toLowerCase();
    return CODEX_PLAN_TYPE_PATTERN.test(normalized) ? normalized : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Failure-free read of the ChatGPT subscription plan type (`plus`, `pro`,
 * `prolite`, `team`, etc.) from Codex's local `auth.json` JWT claims.
 * Never returns or logs any secret token or account identifier.
 */
export async function readCodexPlanType(dir: string): Promise<string | undefined> {
  const record = await readJsonRecord(path.join(dir, "auth.json"));
  const tokens = asRecord(record?.tokens);
  if (!tokens) return undefined;
  return planTypeFromJwt(tokens.id_token) ?? planTypeFromJwt(tokens.access_token);
}

/** The native Claude API-key form stores only a key for Anthropic's own API. */
export async function readNativeClaudeApiKey(dir: string): Promise<string | undefined> {
  const content = await readPrivateSourceFile(dir, "settings.json");
  const record = content ? asRecord(JSON.parse(content.toString("utf8")) as unknown) : undefined;
  const env = asRecord(record?.env);
  const base = env?.ANTHROPIC_BASE_URL;
  if (typeof base === "string" && base.trim() && base.trim().replace(/\/$/, "") !== "https://api.anthropic.com") {
    return undefined;
  }
  return typeof env?.ANTHROPIC_API_KEY === "string" ? assertBareSecret(env.ANTHROPIC_API_KEY) : undefined;
}

/** Read-only, failure-free counterpart of readJsonFileStrict. */
async function readJsonRecord(file: string): Promise<Record<string, unknown> | undefined> {
  try {
    return asRecord(JSON.parse(await readFile(file, "utf8")) as unknown);
  } catch {
    return undefined;
  }
}

/** A pasted credential blob must be a JSON object, not a scalar or array. */
function assertJsonObject(value: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new AgentAuthError(400, "value must be valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new AgentAuthError(400, "value must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

/**
 * A bare API key must be a single token: rejecting whitespace/control chars
 * catches the classic mistake of pasting a whole JSON blob (or a key with a
 * trailing newline) into the API-key field, and blocks header/file injection.
 */
function assertBareSecret(value: string): string {
  if (/[\s"\\]/.test(value) || [...value].some((char) => char.charCodeAt(0) < 0x20)) {
    throw new AgentAuthError(400, "API key must be a single token without spaces or quotes");
  }
  return value;
}

/**
 * Like a plain JSON read, but only ENOENT maps to "no file". Corruption or I/O
 * failures throw a 409/503 so the caller never merges onto a false empty.
 */
async function readJsonFileStrict(
  file: string,
): Promise<{ record: Record<string, unknown>; mtime: string } | undefined> {
  let raw: string;
  let mtime: string;
  try {
    const [content, info] = await Promise.all([readFile(file, "utf8"), stat(file)]);
    raw = content;
    mtime = info.mtime.toISOString();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw new AgentAuthError(503, `settings.json is unreadable (${(error as NodeJS.ErrnoException).code ?? "unknown"}); credential not saved`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new AgentAuthError(409, "settings.json is corrupt; fix or remove it before saving a credential (nothing was overwritten)");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new AgentAuthError(409, "settings.json is not a JSON object; fix it before saving a credential (nothing was overwritten)");
  }
  return { record: parsed as Record<string, unknown>, mtime };
}
