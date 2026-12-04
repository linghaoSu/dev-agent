import { createHash, randomBytes } from "node:crypto";
import { readFile, rm, stat } from "node:fs/promises";
import path from "node:path";

import { serializeFileWrites, writeSecretFile } from "./file-write-queue.ts";
import type { AppConfig } from "./config.ts";
import { decrypt, encrypt, MissingEncryptionKeyError } from "./token-cipher.ts";
import type { AgentCredentialStore } from "./store.ts";

/**
 * Authentication for model providers used by the agent CLIs.
 *
 * - GitHub Copilot authenticates with a GitHub device-flow OAuth token that is
 *   exchanged for a ~30-minute Copilot bearer. Runner tasks routinely outlive
 *   that bearer, so the CLIs never hold it — they talk to this server's
 *   pass-through proxy (http/provider-proxy.ts), which refreshes the bearer
 *   per request. No wire-format conversion is needed: api.githubcopilot.com
 *   natively serves Anthropic /v1/messages (Claude models) and OpenAI
 *   /chat/completions.
 * - "default" means the agent's native credentials (agent-auth.ts) — OpenAI /
 *   ChatGPT for Codex, Anthropic for Claude Code.
 *
 * Everything in this module only touches the server-mounted secret dirs and
 * never returns token values to the console.
 */

export type ProviderName = "default" | "copilot" | "custom";

export type ProviderConfigurableAgent = "codex" | "claude";

/**
 * Only Codex and Claude Code can be routed through the Copilot proxy. opencode
 * and Cursor manage their own credentials and always run "default".
 */
export function isProviderConfigurableAgent(agent: string): agent is ProviderConfigurableAgent {
  return agent === "codex" || agent === "claude";
}

/** GitHub OAuth client id (VS Code) — pre-registered for the Copilot device flow. */
const GITHUB_CLIENT_ID = "Iv1.b507a08c87ecfe98";

const GITHUB_DOMAIN = "github.com";

/** Headers Copilot's API requires on both token exchange and inference calls. */
export const COPILOT_EDITOR_VERSION = "vscode/1.110.1";
export const COPILOT_INTEGRATION_ID = "vscode-chat";
export const COPILOT_USER_AGENT = "GitHubCopilotChat/0.32.4";

export const COPILOT_API_BASE = "https://api.githubcopilot.com";

/** Refresh the Copilot bearer this many ms before its reported expiry. */
const TOKEN_REFRESH_BUFFER_MS = 60_000;

const CREDENTIALS_FILE = "github-copilot.json";
const PROXY_TOKEN_FILE = "proxy-token";

/** GitHub could not be reached or answered 429/5xx — distinct from a bad token. */
export class CopilotUnreachableError extends Error {
  readonly statusCode = 503;
  constructor(message: string) {
    super(message);
    this.name = "CopilotUnreachableError";
  }
}

/**
 * Broken ciphertext, a missing/rotated encryption key, or a row that carries no
 * material at all: a permanent per-credential fault, NOT a GitHub-side outage.
 * `session.ts`'s `copilotBearerUsable()` keys off that distinction, so this must
 * not be folded into `CopilotUnreachableError`. Single-argument like it, and
 * deliberately not a `ProviderAuthError` subclass: that one takes a status as
 * its first argument, and a subclass pinning it to 503 makes the pair's shape
 * inconsistent.
 */
export class CopilotCredentialUnusableError extends Error {
  readonly statusCode = 503;
  constructor(message: string) {
    super(message);
    this.name = "CopilotCredentialUnusableError";
  }
}

/**
 * The credential exists but is not a Copilot credential (consolidation-plan-2026-11 phase 2 2.8 N5): a per-task token
 * issued for a custom gateway credential presented to `/proxy/copilot`. A subclass with the same message and status, so
 * every other caller of getBearerForCredential sees exactly what it saw before; only http/provider-proxy.ts tells it
 * apart, answering the route's own 401 (the token is not one this route accepts) instead of auditing an unusable credential.
 */
export class CopilotCredentialMethodMismatchError extends CopilotCredentialUnusableError {}

const TOKEN_EXCHANGE_TIMEOUT_MS = 15_000;

export class ProviderAuthError extends Error {
  constructor(readonly statusCode: number, message: string) {
    super(message);
    this.name = "ProviderAuthError";
  }
}

export interface CopilotDeviceFlowStart {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  intervalSeconds: number;
  expiresInSeconds: number;
}

export interface CopilotStatus {
  connected: boolean;
  login?: string;
  /** When the currently cached short-lived bearer expires; absent when idle. */
  tokenExpiresAt?: string;
  connectedAt?: string;
}

/** One model Copilot's catalog offers; `id` is what a CLI must be pinned to. */
export interface CopilotCatalogModel {
  id: string;
  name?: string;
  vendor?: string;
  supportedEndpoints?: string[];
  reasoningEfforts?: string[];
}

export interface CopilotModelCatalog {
  models: CopilotCatalogModel[];
  fetchedAt: string;
}

/** Successful catalog reads are reusable for this long. */
const CATALOG_TTL_MS = 10 * 60_000;
/**
 * Failures are cached too, but briefly: the console polls GET /api/auth-sources
 * and an upstream 401/outage would otherwise turn every poll into a GitHub
 * round-trip.
 */
const CATALOG_FAILURE_TTL_MS = 60_000;

interface StoredCopilotCredential {
  githubToken: string;
  login?: string;
  connectedAt: string;
}

type Fetcher = typeof fetch;

export interface CopilotAuthManagerOptions {
  /** Directory holding provider credentials; must be server-writable. */
  dir: string | undefined;
  fetcher?: Fetcher;
  /** File reader seam for tests exercising the load/disconnect race. */
  readCredentialFile?: (file: string) => Promise<string>;
  /**
   * Injected by the API and the worker's per-credential catalog preflight.
   * Legacy bearer self-checks leave these out; without a store there is no
   * per-credential path.
   */
  store?: Pick<AgentCredentialStore, "getCredential" | "updateCredential" | "listCredentialBindingsByTarget">;
  /** 32-byte token-cipher key. Absent ⇒ every per-credential method fails closed. */
  encryptionKey?: Buffer;
}

/** How long a `getBearer()` fallback remembers which system-bound row it picked. */
const SYSTEM_PICK_TTL_MS = 30_000;

/** A pending device-flow row (no ciphertext yet) is never usable; same text everywhere. */
const CREDENTIAL_PENDING_MESSAGE = "该凭证尚未完成 GitHub 授权";
const ENCRYPTION_KEY_MISSING_MESSAGE = "本部署未配置凭证加密密钥，无法使用该凭证";

/**
 * RFC 8628 device-flow errors, in Chinese. The raw OAuth codes are English
 * identifiers with no action in them; the personal flow's dialog is Chinese
 * throughout and must not end on `access_denied`.
 */
function deviceFlowErrorMessage(error: string): string {
  switch (error) {
    case "access_denied":
      return "你在 GitHub 上取消了本次授权，请重新发起连接";
    case "expired_token":
      return "授权码已过期，请重新发起连接";
    case "incorrect_device_code":
      return "授权码无效，请重新发起连接";
    default:
      return "GitHub 授权失败，请重新发起连接";
  }
}

/**
 * GitHub Copilot credential manager: device-flow connect, on-demand bearer
 * exchange with caching, and disk persistence (0600, atomic replace — the
 * same write discipline as agent-auth.ts).
 */
export class CopilotAuthManager {
  private readonly fetcher: Fetcher;
  private readonly readCredentialFile: (file: string) => Promise<string>;
  private readonly dir?: string;
  private cachedBearer?: { token: string; expiresAtMs: number; obtainedAt: string };
  private credential?: StoredCopilotCredential | null;
  /**
   * Bumped by every disconnect. A device-flow poll snapshots it before its
   * network round-trips and persist() refuses to write when it moved: without
   * this, a poll that fetched a token just before an admin's 断开 would write
   * the credential back and silently undo the disconnect (a previous review review).
   */
  private disconnectEpoch = 0;
  /** Catalog memo; `error` entries expire much sooner than successes. */
  private catalogCache?: { expiresAtMs: number; catalog?: CopilotModelCatalog; error?: unknown };
  /** Personal Copilot accounts can expose different catalogs; never share their memo. */
  private readonly credentialCatalogs = new Map<
    string,
    { expiresAtMs: number; catalog?: CopilotModelCatalog; error?: unknown }
  >();
  private readonly credentialCatalogRefreshes = new Map<string, Promise<CopilotModelCatalog>>();
  /**
   * Only exchanges performed for a real inference/verify path. The catalog
   * fetch is excluded: it is a background convenience the console triggers on
   * every poll, and counting it would let the overview claim the route was
   * "verified just now" without anyone having probed it.
   */
  private lastTrackedExchangeAt?: string;
  private readonly store?: CopilotAuthManagerOptions["store"];
  private readonly encryptionKey?: Buffer;
  /** Bearer cache per credential id; never shared with the legacy file's cache. */
  private readonly credentialBearers = new Map<string, { token: string; expiresAtMs: number; obtainedAt: string }>();
  /** Per-credential counterpart of `disconnectEpoch`; bumped by `forgetCredential`. */
  private readonly credentialEpochs = new Map<string, number>();
  /**
   * Memo for the enforce-only fallback below. `/proxy/copilot` calls getBearer()
   * once per upstream request, and without this each one would add a binding
   * query. Also gives "one task does not swap credentials mid-run" a weak
   * guarantee. Dies with the fallback itself in P3-2.
   */
  private systemCopilotPick?: { credentialId: string; expiresAtMs: number };

  constructor(options: CopilotAuthManagerOptions) {
    this.dir = options.dir;
    this.fetcher = options.fetcher ?? fetch;
    this.readCredentialFile = options.readCredentialFile ?? ((file) => readFile(file, "utf8"));
    this.store = options.store;
    this.encryptionKey = options.encryptionKey;
  }

  /**
   * Deliberately no `assertConfigured()`: the device flow is two GitHub HTTP
   * calls and has nothing to do with the provider directory. Only the paths
   * that actually write `github-copilot.json` (pollDeviceFlow / persist /
   * disconnect) assert it, so a deployment with no PROVIDER_AUTH_DIR can still
   * complete the database-backed flow (#82 P3-1).
   */
  async startDeviceFlow(): Promise<CopilotDeviceFlowStart> {
    const response = await this.fetcher(`https://${GITHUB_DOMAIN}/login/device/code`, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify({ client_id: GITHUB_CLIENT_ID, scope: "read:user" }),
      signal: AbortSignal.timeout(TOKEN_EXCHANGE_TIMEOUT_MS),
    });
    const body = await asJson(response, "GitHub device code request failed");
    const deviceCode = stringField(body, "device_code");
    const userCode = stringField(body, "user_code");
    const verificationUri = stringField(body, "verification_uri");
    if (!deviceCode || !userCode || !verificationUri) {
      throw new ProviderAuthError(502, "GitHub device code response is incomplete");
    }
    return {
      deviceCode,
      userCode,
      verificationUri,
      intervalSeconds: numberField(body, "interval") ?? 5,
      expiresInSeconds: numberField(body, "expires_in") ?? 900,
    };
  }

  /**
   * One poll step of the device flow. Returns the updated status on success
   * and `undefined` while authorization is still pending; other OAuth errors
   * throw so the console shows why the flow died (expired code, denied, …).
   */
  async pollDeviceFlow(deviceCode: string): Promise<CopilotStatus | { pending: true; slowDown: boolean } | undefined> {
    this.assertConfigured();
    const epochAtStart = this.disconnectEpoch;
    const response = await this.fetcher(`https://${GITHUB_DOMAIN}/login/oauth/access_token`, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify({
        client_id: GITHUB_CLIENT_ID,
        device_code: deviceCode,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      }),
      signal: AbortSignal.timeout(TOKEN_EXCHANGE_TIMEOUT_MS),
    });
    const body = await asJson(response, "GitHub token poll failed");
    const error = stringField(body, "error");
    if (error === "authorization_pending" || error === "slow_down") {
      // RFC 8628 §3.5: slow_down means this and all subsequent polls must add
      // 5 seconds to the interval; surfaced so the client can back off.
      return { pending: true, slowDown: error === "slow_down" };
    }
    if (error) {
      throw new ProviderAuthError(400, `GitHub authorization failed: ${error}`);
    }
    const githubToken = stringField(body, "access_token");
    if (!githubToken) {
      throw new ProviderAuthError(502, "GitHub token response is incomplete");
    }
    const login = await this.fetchLogin(githubToken);
    const credential: StoredCopilotCredential = {
      githubToken,
      login,
      connectedAt: new Date().toISOString(),
    };
    const persisted = await this.persist(credential, epochAtStart);
    if (!persisted) {
      // An admin disconnected while this poll was in flight; their explicit
      // revocation wins over the late-arriving authorization.
      throw new ProviderAuthError(409, "连接已被断开操作取消，请重新发起连接");
    }
    this.credential = credential;
    // Every bearer-scoped fact belongs to the account that was replaced here:
    // a new link must not inherit its bearer, its verification instant or its
    // entitled model list.
    this.cachedBearer = undefined;
    this.lastTrackedExchangeAt = undefined;
    this.catalogCache = undefined;
    return this.status();
  }

  async disconnect(): Promise<void> {
    this.assertConfigured();
    this.disconnectEpoch += 1;
    this.credential = null;
    // The catalog is an account-scoped fact; a reconnected (possibly different)
    // account must not inherit the previous one's model list.
    this.catalogCache = undefined;
    // Same reasoning for the verification instant: it proves the *old*
    // credential worked, so it must not survive into the next connection.
    this.lastTrackedExchangeAt = undefined;
    // The cached bearer is deliberately KEPT (a previous review review): in-flight
    // copilot-routed tasks authenticate per request through the proxy, and
    // dropping the bearer here would fail them mid-run. The bearer is already
    // minted and self-expires within ~30 minutes; no new one can be exchanged
    // once the GitHub credential below is gone. Revoking the GitHub token
    // upstream remains the hard-cutoff path.
    const file = path.join(this.dir!, CREDENTIALS_FILE);
    await serializeFileWrites(file, () => rm(file, { force: true }));
  }

  /**
   * When the last real bearer exchange with GitHub completed, or `null` when
   * this process has not performed one (e.g. right after a restart). Never
   * falls back to `connectedAt`: linking an account is not a proof that the
   * token still works.
   */
  lastBearerAt(): string | null {
    return this.lastTrackedExchangeAt ?? null;
  }

  async status(): Promise<CopilotStatus> {
    const credential = await this.load();
    if (!credential) {
      return { connected: false };
    }
    return {
      connected: true,
      login: credential.login,
      connectedAt: credential.connectedAt,
      ...(this.cachedBearer && this.cachedBearer.expiresAtMs > Date.now()
        ? { tokenExpiresAt: new Date(this.cachedBearer.expiresAtMs).toISOString() }
        : {}),
    };
  }

  /**
   * Short-lived Copilot bearer for an upstream call, cached until shortly
   * before expiry. Every proxy request goes through here, which is what lets
   * tasks run past the ~30-minute bearer lifetime.
   *
   * `forceRefresh` bypasses the cache. The verify action uses it so that the
   * timestamp it records corresponds to an exchange that actually happened
   * just now, rather than to a token minted up to half an hour earlier.
   */
  async getBearer(options: { forceRefresh?: boolean; untracked?: boolean } = {}): Promise<string> {
    if (
      !options.forceRefresh
      && this.cachedBearer
      && this.cachedBearer.expiresAtMs - TOKEN_REFRESH_BUFFER_MS > Date.now()
    ) {
      // A cache hit still means this call was served by a bearer that GitHub
      // minted for this credential; reporting only exchange calls would let the
      // console show "never verified" while tasks run off a warm bearer.
      if (!options.untracked) this.lastTrackedExchangeAt = this.cachedBearer.obtainedAt;
      return this.cachedBearer.token;
    }
    const credential = await this.load();
    if (!credential) {
      const fallback = await this.bearerFromSystemBinding(options);
      if (fallback !== undefined) return fallback;
      throw new ProviderAuthError(503, "GitHub Copilot is not connected");
    }
    const exchanged = await this.exchangeBearer(credential.githubToken);
    this.cachedBearer = exchanged;
    if (!options.untracked) {
      this.lastTrackedExchangeAt = this.cachedBearer.obtainedAt;
    }
    return exchanged.token;
  }

  /**
   * The GitHub token → Copilot bearer round-trip, with nothing cached and no
   * instance state touched: both the legacy file path and the per-credential
   * path mint bearers through here, and the 401/403 (revoked) vs 429/5xx
   * (outage) split must stay one piece of code.
   */
  private async exchangeBearer(
    githubToken: string,
  ): Promise<{ token: string; expiresAtMs: number; obtainedAt: string }> {
    let response: Response;
    try {
      // Bounded: worker/session launch paths and the proxy all await this
      // while holding task/workspace/MR leases — a hung exchange must not pin
      // them past the runner's own timeouts (a previous review review).
      response = await this.fetcher("https://api.github.com/copilot_internal/v2/token", {
        headers: {
          authorization: `token ${githubToken}`,
          accept: "application/json",
          "editor-version": COPILOT_EDITOR_VERSION,
          "user-agent": COPILOT_USER_AGENT,
        },
        signal: AbortSignal.timeout(TOKEN_EXCHANGE_TIMEOUT_MS),
      });
    } catch (error) {
      throw new CopilotUnreachableError(
        error instanceof Error && error.name === "TimeoutError"
          ? `Copilot token exchange timed out after ${TOKEN_EXCHANGE_TIMEOUT_MS}ms`
          : `Copilot token exchange failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (response.status === 401 || response.status === 403) {
      throw new ProviderAuthError(503, "GitHub token was revoked; reconnect GitHub Copilot from the settings page");
    }
    if (response.status === 429 || response.status >= 500) {
      // Rate limit / GitHub outage: NOT evidence the token is bad.
      throw new CopilotUnreachableError(`Copilot token exchange unavailable: HTTP ${response.status}`);
    }
    const body = await asJson(response, "Copilot token exchange failed");
    const token = stringField(body, "token");
    const expiresAt = numberField(body, "expires_at");
    if (!token) {
      throw new ProviderAuthError(502, "Copilot token response is incomplete");
    }
    return {
      token,
      // expires_at is unix seconds; fall back to 25 minutes when absent.
      expiresAtMs: expiresAt ? expiresAt * 1000 : Date.now() + 25 * 60_000,
      // The only honest "last verified" instant for a Copilot-routed agent:
      // an exchange that actually round-tripped to GitHub just now.
      obtainedAt: new Date().toISOString(),
    };
  }

  /**
   * Step 2 of the no-argument `getBearer()` fallback order (#82 P3-1, zero-downtime
   * requirement 1): the legacy file wins, and only when it is absent AND the
   * deployment is on `enforce` may a system-bound credential row take over the
   * proxy. Under legacy this returns without touching the store at all,
   * so a row created by the new personal flow is stored and nothing else.
   *
   * Reachability: `resolveProviderForLaunch` still gates task routing on the
   * legacy file existing, so this is only the fallback for a container that
   * already holds a proxy token. P3-4 retires that gate.
   */
  private async bearerFromSystemBinding(
    options: { forceRefresh?: boolean; untracked?: boolean },
  ): Promise<string | undefined> {
    if (!this.store) return undefined;
    const remembered = this.systemCopilotPick;
    if (remembered && remembered.expiresAtMs > Date.now()) {
      return this.getBearerForCredential(remembered.credentialId, options);
    }
    // Store order is boundAt-descending, so the first match is the newest bind.
    const bindings = await this.store.listCredentialBindingsByTarget("system");
    for (const binding of bindings) {
      if (binding.credential.method !== "copilot") continue;
      if (binding.credential.disabledReason !== undefined) continue;
      // A row with no ciphertext is a pending device flow. It must never fall
      // through to the deployment-level token: that would silently serve
      // somebody else's Copilot seat under this person's credential id.
      const row = await this.store.getCredential(binding.credentialId);
      if (!row?.encryptedMaterial) continue;
      this.systemCopilotPick = { credentialId: binding.credentialId, expiresAtMs: Date.now() + SYSTEM_PICK_TTL_MS };
      return this.getBearerForCredential(binding.credentialId, options);
    }
    return undefined;
  }

  /**
   * The short-lived bearer for ONE credential row, cached per id.
   *
   * Fails closed in every direction: a missing row, a row with no ciphertext, a
   * disabled row, an absent key and a ciphertext that will not decrypt all raise
   * `CopilotCredentialUnusableError` without a single network call — never a
   * fallback to `github-copilot.json` and never to the agent's native auth
   * (v3 决策 6). The message is always Chinese: `MissingEncryptionKeyError`'s
   * English text names an env var and must not reach a user-facing response.
   *
   * `lastTrackedExchangeAt` and `catalogCache` stay untouched on purpose: both
   * are instance-wide single values describing "the deployment-level Copilot
   * link", and writing them from a personal credential's exchange would
   * misattribute the verdict. `untracked` is accepted only so the signature
   * matches `getBearer`; its value is ignored.
   */
  async getBearerForCredential(
    credentialId: string,
    options: { forceRefresh?: boolean; untracked?: boolean } = {},
  ): Promise<string> {
    if (!this.store) {
      throw new CopilotCredentialUnusableError("本部署未启用按凭证的 Copilot 连接");
    }
    const row = await this.store.getCredential(credentialId);
    if (!row) {
      throw new CopilotCredentialUnusableError("凭证不存在或不是 Copilot 凭证");
    }
    if (row.method !== "copilot") {
      throw new CopilotCredentialMethodMismatchError("凭证不存在或不是 Copilot 凭证");
    }
    if (row.disabledReason !== undefined) {
      throw new CopilotCredentialUnusableError("该凭证已被停用");
    }
    if (!row.encryptedMaterial) {
      throw new CopilotCredentialUnusableError(CREDENTIAL_PENDING_MESSAGE);
    }
    // Cache consulted only AFTER the row cleared: disabling a credential
    // (owner sweep, admin PATCH) means "unusable now", and a cache checked
    // first would keep serving it for up to the bearer's remaining lifetime.
    const cached = this.credentialBearers.get(credentialId);
    if (!options.forceRefresh && cached && cached.expiresAtMs - TOKEN_REFRESH_BUFFER_MS > Date.now()) {
      return cached.token;
    }
    let githubToken: string;
    try {
      githubToken = decrypt(Buffer.from(row.encryptedMaterial).toString("utf8"), this.encryptionKey);
    } catch (error) {
      throw new CopilotCredentialUnusableError(
        error instanceof MissingEncryptionKeyError
          ? ENCRYPTION_KEY_MISSING_MESSAGE
          : "该凭证的密文无法解密，请删除后重新连接",
      );
    }
    const epochAtStart = this.credentialEpochs.get(credentialId) ?? 0;
    const exchanged = await this.exchangeBearer(githubToken);
    // Same discipline as persist(): a delete that landed mid-flight wins, so a
    // late bearer never repopulates the cache of a credential that is gone.
    if ((this.credentialEpochs.get(credentialId) ?? 0) !== epochAtStart) {
      throw new CopilotCredentialUnusableError("凭证已在验证过程中被删除");
    }
    this.credentialBearers.set(credentialId, exchanged);
    return exchanged.token;
  }

  /**
   * One device-flow poll that lands in the credential row rather than in the
   * shared file. Same race discipline as `pollDeviceFlow`: the epoch is
   * snapshotted before the network round-trips and re-checked before the write,
   * so a delete during the flow is not undone by the late authorization.
   */
  async pollDeviceFlowForCredential(
    credentialId: string,
    deviceCode: string,
  ): Promise<
    | { pending: true; slowDown: boolean }
    | { pending: false; login?: string; connectedAt: string; fingerprint: string }
  > {
    if (!this.store) {
      throw new CopilotCredentialUnusableError("本部署未启用按凭证的 Copilot 连接");
    }
    const epochAtStart = this.credentialEpochs.get(credentialId) ?? 0;
    const response = await this.fetcher(`https://${GITHUB_DOMAIN}/login/oauth/access_token`, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify({
        client_id: GITHUB_CLIENT_ID,
        device_code: deviceCode,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      }),
      signal: AbortSignal.timeout(TOKEN_EXCHANGE_TIMEOUT_MS),
    });
    const body = await asJson(response, "GitHub token poll failed");
    const error = stringField(body, "error");
    if (error === "authorization_pending" || error === "slow_down") {
      return { pending: true, slowDown: error === "slow_down" };
    }
    if (error) {
      throw new ProviderAuthError(400, deviceFlowErrorMessage(error));
    }
    const githubToken = stringField(body, "access_token");
    if (!githubToken) {
      throw new ProviderAuthError(502, "GitHub 返回的授权响应不完整，请重新发起连接");
    }
    // Encrypt before the login lookup so a key problem is reported without a
    // round-trip, and so the plaintext's lifetime stays as short as possible.
    let ciphertext: string;
    try {
      ciphertext = encrypt(githubToken, this.encryptionKey);
    } catch (cause) {
      throw new CopilotCredentialUnusableError(
        cause instanceof MissingEncryptionKeyError
          ? ENCRYPTION_KEY_MISSING_MESSAGE
          : "凭证加密失败，请联系管理员",
      );
    }
    const login = await this.fetchLogin(githubToken);
    const connectedAt = new Date().toISOString();
    const fingerprint = copilotTokenFingerprint(githubToken);
    if ((this.credentialEpochs.get(credentialId) ?? 0) !== epochAtStart) {
      throw new ProviderAuthError(409, "连接已被删除操作取消，请重新发起连接");
    }
    const updated = await this.store.updateCredential(credentialId, {
      encryptedMaterial: Buffer.from(ciphertext, "utf8"),
      fingerprint,
      verifiedOk: true,
      verifiedAt: connectedAt,
      verificationCode: "ok",
      disabledReason: null,
    });
    if (!updated) {
      throw new ProviderAuthError(409, "连接已被删除操作取消，请重新发起连接");
    }
    // The pick memo may be holding a stale "no usable row" decision.
    this.systemCopilotPick = undefined;
    this.credentialBearers.delete(credentialId);
    this.credentialCatalogs.delete(credentialId);
    this.credentialCatalogRefreshes.delete(credentialId);
    return { pending: false, ...(login ? { login } : {}), connectedAt, fingerprint };
  }

  /**
   * Called on delete: bumps this id's epoch (so an in-flight poll or exchange
   * refuses to write) and drops its cached bearer. The legacy file and its
   * cache are untouched — deleting a personal credential must not disconnect
   * the deployment.
   */
  forgetCredential(credentialId: string): void {
    this.credentialEpochs.set(credentialId, (this.credentialEpochs.get(credentialId) ?? 0) + 1);
    this.credentialBearers.delete(credentialId);
    this.credentialCatalogs.delete(credentialId);
    this.credentialCatalogRefreshes.delete(credentialId);
    if (this.systemCopilotPick?.credentialId === credentialId) {
      this.systemCopilotPick = undefined;
    }
  }

  /**
   * The models this Copilot account may pin an agent to. Fetched from the same
   * API base the proxy forwards inference to, so the ids are exactly what a
   * CLI must send. Memoised because the console polls the overview.
   */
  async listModels(options: { forceRefresh?: boolean } = {}): Promise<CopilotModelCatalog> {
    if (!options.forceRefresh && this.catalogCache && this.catalogCache.expiresAtMs > Date.now()) {
      if (this.catalogCache.error) throw this.catalogCache.error;
      return this.catalogCache.catalog!;
    }
    try {
      const catalog = await this.fetchModels();
      this.catalogCache = { expiresAtMs: Date.now() + CATALOG_TTL_MS, catalog };
      return catalog;
    } catch (error) {
      this.catalogCache = { expiresAtMs: Date.now() + CATALOG_FAILURE_TTL_MS, error };
      throw error;
    }
  }

  async listModelsForCredential(
    credentialId: string,
    options: { forceRefresh?: boolean } = {},
  ): Promise<CopilotModelCatalog> {
    const cached = this.credentialCatalogs.get(credentialId);
    if (!options.forceRefresh && cached && cached.expiresAtMs > Date.now()) {
      if ("error" in cached) throw cached.error;
      return cached.catalog!;
    }
    const existingRefresh = this.credentialCatalogRefreshes.get(credentialId);
    if (existingRefresh) return existingRefresh;

    const refresh: Promise<CopilotModelCatalog> = this.fetchModels(credentialId).then(
      (catalog) => {
        if (this.credentialCatalogRefreshes.get(credentialId) === refresh) {
          this.credentialCatalogs.set(credentialId, { expiresAtMs: Date.now() + CATALOG_TTL_MS, catalog });
        }
        return catalog;
      },
      (error: unknown) => {
        if (this.credentialCatalogRefreshes.get(credentialId) === refresh) {
          this.credentialCatalogs.set(credentialId, {
            expiresAtMs: Date.now() + CATALOG_FAILURE_TTL_MS,
            catalog: cached?.catalog,
            error,
          });
        }
        throw error;
      },
    ).finally(() => {
      if (this.credentialCatalogRefreshes.get(credentialId) === refresh) {
        this.credentialCatalogRefreshes.delete(credentialId);
      }
    });
    this.credentialCatalogRefreshes.set(credentialId, refresh);
    return refresh;
  }

  /** Only routing metadata can be stale; the proxy authenticates every inference separately. */
  async modelsForInference(credentialId: string): Promise<CopilotModelCatalog | undefined> {
    const cached = this.credentialCatalogs.get(credentialId);
    if (cached?.catalog) {
      if (cached.expiresAtMs <= Date.now()) {
        void this.listModelsForCredential(credentialId).catch(() => undefined);
      }
      return cached.catalog;
    }
    return this.listModelsForCredential(credentialId).catch(() => undefined);
  }

  /** Shared by task and interactive launches: unknown is distinct from empty. */
  async catalogIdsForLaunch(credentialId?: string): Promise<string[] | undefined> {
    try {
      const catalog = credentialId
        ? await this.listModelsForCredential(credentialId)
        : await this.listModels();
      return catalog.models.map((model) => model.id);
    } catch {
      // Keep the existing best-effort preflight when the catalog cannot be
      // read. A successful response with no chat models stays an empty array.
      return undefined;
    }
  }

  /**
   * project-profile-design §2.2.10: the embedding models of this Copilot
   * account — the catalog entries `fetchModels` leaves out for the agent CLIs
   * (`capabilities.type === "embeddings"`). Not memoised: only the profile's
   * settings page asks.
   */
  async listEmbeddingModels(credentialId?: string): Promise<CopilotModelCatalog> {
    return this.fetchModels(credentialId, "embeddings");
  }

  /**
   * `POST {COPILOT_API_BASE}/embeddings` with the same bearer and editor
   * headers as the proxy's inference calls (OpenAI request and response
   * shape). `credentialId` absent = the deployment-level link. Errors keep the
   * same split as the bearer exchange: unreachable vs unusable.
   */
  async createEmbeddings(input: {
    credentialId?: string;
    model: string;
    input: readonly string[];
    timeoutMs?: number;
  }): Promise<{ data: number[][]; promptTokens: number; model: string }> {
    const bearer = input.credentialId
      ? await this.getBearerForCredential(input.credentialId, { untracked: true })
      : await this.getBearer({ untracked: true });
    let response: Response;
    try {
      response = await this.fetcher(`${COPILOT_API_BASE}/embeddings`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${bearer}`,
          accept: "application/json",
          "content-type": "application/json",
          "editor-version": COPILOT_EDITOR_VERSION,
          "copilot-integration-id": COPILOT_INTEGRATION_ID,
          "user-agent": COPILOT_USER_AGENT,
        },
        body: JSON.stringify({ model: input.model, input: [...input.input] }),
        redirect: "error",
        signal: AbortSignal.timeout(input.timeoutMs ?? TOKEN_EXCHANGE_TIMEOUT_MS),
      });
    } catch (error) {
      throw new CopilotUnreachableError(
        error instanceof Error && error.name === "TimeoutError"
          ? `Copilot embeddings timed out after ${input.timeoutMs ?? TOKEN_EXCHANGE_TIMEOUT_MS}ms`
          : `Copilot embeddings failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (response.status === 429 || response.status >= 500) {
      throw new CopilotUnreachableError(`Copilot embeddings unavailable: HTTP ${response.status}`);
    }
    if (!response.ok) {
      const detail = (await response.text().catch(() => "")).slice(0, 300);
      throw new ProviderAuthError(502, `Copilot embeddings HTTP ${response.status}${detail ? `: ${detail}` : ""}`);
    }
    const body = await asJson(response, "Copilot embeddings failed");
    return parseEmbeddingResponse(body, input.model, input.input.length);
  }

  private async fetchModels(credentialId?: string, kind: "chat" | "embeddings" = "chat"): Promise<CopilotModelCatalog> {
    // The bearer exchange's own message names the revocation remedy and is
    // written for the manager-only verify response; the catalog error is served
    // by the open GET, so it is reduced to a status here.
    let bearer: string;
    try {
      bearer = credentialId
        ? await this.getBearerForCredential(credentialId, { untracked: true })
        : await this.getBearer({ untracked: true });
    } catch (error) {
      throw error instanceof CopilotUnreachableError
        ? new CopilotUnreachableError("GitHub 暂时不可达")
        : new ProviderAuthError(503, "凭证不可用");
    }
    let response: Response;
    try {
      response = await this.fetcher(`${COPILOT_API_BASE}/models`, {
        headers: {
          authorization: `Bearer ${bearer}`,
          accept: "application/json",
          "editor-version": COPILOT_EDITOR_VERSION,
          "copilot-integration-id": COPILOT_INTEGRATION_ID,
          "user-agent": COPILOT_USER_AGENT,
        },
        signal: AbortSignal.timeout(TOKEN_EXCHANGE_TIMEOUT_MS),
      });
    } catch (error) {
      throw new CopilotUnreachableError(
        error instanceof Error && error.name === "TimeoutError"
          ? `Copilot model catalog timed out after ${TOKEN_EXCHANGE_TIMEOUT_MS}ms`
          : `Copilot model catalog failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (response.status === 401 || response.status === 403) {
      // Kept terse: the overview prefixes it with "无法获取 Copilot 模型目录：".
      throw new ProviderAuthError(503, `HTTP ${response.status}`);
    }
    if (response.status === 429 || response.status >= 500) {
      throw new CopilotUnreachableError(`Copilot model catalog unavailable: HTTP ${response.status}`);
    }
    const body = await asJson(response, "Copilot model catalog failed");
    const data = body.data;
    const models = new Map<string, CopilotCatalogModel>();
    if (Array.isArray(data)) {
      for (const raw of data) {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
        const entry = raw as Record<string, unknown>;
        const id = typeof entry.id === "string" ? entry.id.trim() : "";
        if (!id) continue;
        // Copilot lists embeddings alongside chat models; only chat ids are
        // pinnable by the agent CLIs. An absent type is assumed chat.
        const capabilities = entry.capabilities as { type?: unknown; supports?: { reasoning_effort?: unknown } } | undefined;
        const type = capabilities && typeof capabilities === "object" && !Array.isArray(capabilities)
          ? capabilities.type
          : undefined;
        if (kind === "chat" ? typeof type === "string" && type !== "chat" : type !== "embeddings") continue;
        if (models.has(id)) continue;
        const endpoints = Array.isArray(entry.supported_endpoints)
          ? entry.supported_endpoints.filter((value): value is string => typeof value === "string")
          : [];
        const rawEfforts = capabilities?.supports?.reasoning_effort;
        const efforts = Array.isArray(rawEfforts) ? rawEfforts.filter((value): value is string => typeof value === "string") : [];
        models.set(id, {
          id,
          ...(typeof entry.name === "string" && entry.name ? { name: entry.name } : {}),
          ...(typeof entry.vendor === "string" && entry.vendor ? { vendor: entry.vendor } : {}),
          ...(endpoints.length ? { supportedEndpoints: endpoints } : {}),
          ...(Array.isArray(rawEfforts) ? { reasoningEfforts: efforts } : {}),
        });
      }
    }
    return {
      models: [...models.values()].sort((a, b) => a.id.localeCompare(b.id)),
      fetchedAt: new Date().toISOString(),
    };
  }

  private async fetchLogin(githubToken: string): Promise<string | undefined> {
    try {
      const response = await this.fetcher("https://api.github.com/user", {
        headers: {
          authorization: `token ${githubToken}`,
          accept: "application/json",
          "user-agent": COPILOT_USER_AGENT,
        },
        signal: AbortSignal.timeout(TOKEN_EXCHANGE_TIMEOUT_MS),
      });
      const body = await asJson(response, "GitHub user lookup failed");
      return stringField(body, "login");
    } catch {
      // The login is display metadata; a lookup failure must not lose the token.
      return undefined;
    }
  }

  private async load(): Promise<StoredCopilotCredential | undefined> {
    if (this.credential !== undefined) {
      return this.credential ?? undefined;
    }
    if (!this.dir) {
      return undefined;
    }
    // Snapshot before the await: a disconnect landing while the file is being
    // read has already deleted it, and caching the stale content would revive
    // the revoked token in memory (a previous review review).
    const epochAtStart = this.disconnectEpoch;
    try {
      const raw = await this.readCredentialFile(path.join(this.dir, CREDENTIALS_FILE));
      if (this.disconnectEpoch !== epochAtStart) {
        return this.credential ?? undefined;
      }
      const parsed = JSON.parse(raw) as StoredCopilotCredential;
      this.credential = typeof parsed.githubToken === "string" && parsed.githubToken ? parsed : null;
    } catch (error) {
      if (this.disconnectEpoch !== epochAtStart) {
        return this.credential ?? undefined;
      }
      // Only a definitive "no credential" may be cached: an EIO/EACCES blip on
      // a shared mount must not pin this long-lived manager to disconnected
      // until restart (a previous review review). Corrupt JSON is treated as absent —
      // it cannot become valid without a write, which resets the cache.
      if ((error as NodeJS.ErrnoException).code === "ENOENT" || error instanceof SyntaxError) {
        this.credential = null;
      } else {
        this.credential = undefined;
        throw new CopilotUnreachableError(
          `Copilot credential store unreadable (${(error as NodeJS.ErrnoException).code ?? "unknown"}); will retry`,
        );
      }
    }
    return this.credential ?? undefined;
  }

  /**
   * Writes the credential unless a disconnect happened after `epochAtStart`,
   * deciding under the same per-file lock disconnect() removes through.
   */
  private async persist(credential: StoredCopilotCredential, epochAtStart: number): Promise<boolean> {
    const file = path.join(this.dir!, CREDENTIALS_FILE);
    return serializeFileWrites(file, async () => {
      if (this.disconnectEpoch !== epochAtStart) {
        return false;
      }
      await writeSecretFile(file, `${JSON.stringify(credential, null, 2)}\n`);
      return true;
    });
  }

  private assertConfigured(): void {
    if (!this.dir) {
      throw new ProviderAuthError(503, "Provider credential directory is not configured on this deployment");
    }
  }
}

/**
 * Change-detection handle on a copilot credential's GitHub token: the first 16
 * hex digits of sha256(plaintext). One definition for the whole codebase
 * (#82 P3-1 §5) — it is NOT comparable with the native rows' fingerprint, which
 * hashes a credential directory's file names and contents. Any comparison must
 * group by `method` first.
 */
/**
 * The OpenAI embeddings response (`{ data: [{ index, embedding }], usage }`),
 * shared by Copilot and OpenAI-compatible gateways. Vectors come back in input
 * order whatever order `data` lists them in; a count or shape mismatch throws.
 */
export function parseEmbeddingResponse(
  body: Record<string, unknown>,
  model: string,
  expected: number,
): { data: number[][]; promptTokens: number; model: string } {
  const data = body.data;
  if (!Array.isArray(data) || data.length !== expected) {
    throw new ProviderAuthError(502, `embeddings 响应条数不符：期望 ${expected}，实际 ${Array.isArray(data) ? data.length : 0}`);
  }
  const vectors: number[][] = new Array(expected);
  data.forEach((raw, position) => {
    const entry = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
    const index = typeof entry.index === "number" && Number.isInteger(entry.index) ? entry.index : position;
    const embedding = entry.embedding;
    if (index < 0 || index >= expected || !Array.isArray(embedding) || embedding.length === 0 || !embedding.every((value) => typeof value === "number" && Number.isFinite(value))) {
      throw new ProviderAuthError(502, "embeddings 响应缺少有效的向量");
    }
    vectors[index] = embedding as number[];
  });
  if (vectors.some((vector) => vector === undefined)) throw new ProviderAuthError(502, "embeddings 响应缺少有效的向量");
  const dims = vectors[0]!.length;
  if (vectors.some((vector) => vector.length !== dims)) throw new ProviderAuthError(502, "embeddings 响应的向量维度不一致");
  const usage = body.usage && typeof body.usage === "object" && !Array.isArray(body.usage) ? body.usage as Record<string, unknown> : {};
  const promptTokens = typeof usage.prompt_tokens === "number" ? usage.prompt_tokens
    : typeof usage.total_tokens === "number" ? usage.total_tokens : 0;
  return { data: vectors, promptTokens: Math.max(0, Math.round(promptTokens)), model: typeof body.model === "string" && body.model ? body.model : model };
}

export function copilotTokenFingerprint(githubToken: string): string {
  return createHash("sha256").update(githubToken, "utf8").digest("hex").slice(0, 16);
}

/**
 * Stable per-deployment secret that gates the provider proxy. Runner CLIs
 * present it as their "API key" (Claude ANTHROPIC_AUTH_TOKEN / Codex
 * auth.json), and the proxy swaps it for a fresh Copilot bearer. Generated
 * once and persisted so retained runner containers survive server restarts.
 */
export async function ensureProviderProxyToken(dir: string | undefined): Promise<string | undefined> {
  if (!dir) {
    return undefined;
  }
  const file = path.join(dir, PROXY_TOKEN_FILE);
  try {
    const existing = (await readFile(file, "utf8")).trim();
    if (existing) {
      return existing;
    }
  } catch {
    // fall through to generation
  }
  const token = `ci-agent-proxy-${randomBytes(24).toString("base64url")}`;
  await writeSecretFile(file, `${token}\n`);
  return token;
}

export function providerAuthDir(config: Pick<AppConfig, "providerAuthDir">): string | undefined {
  return config.providerAuthDir;
}

async function asJson(response: Response, context: string): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new ProviderAuthError(502, `${context}: invalid response (${response.status})`);
  }
  if (!response.ok) {
    throw new ProviderAuthError(502, `${context}: HTTP ${response.status}`);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ProviderAuthError(502, `${context}: unexpected response shape`);
  }
  return body as Record<string, unknown>;
}

function stringField(body: Record<string, unknown>, key: string): string | undefined {
  const value = body[key];
  return typeof value === "string" && value ? value : undefined;
}

function numberField(body: Record<string, unknown>, key: string): number | undefined {
  const value = body[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export async function fileMtime(file: string): Promise<string | undefined> {
  try {
    return (await stat(file)).mtime.toISOString();
  } catch {
    return undefined;
  }
}
