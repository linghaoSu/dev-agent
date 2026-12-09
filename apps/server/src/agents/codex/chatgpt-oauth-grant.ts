import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { AgentCredentialRecord, AgentCredentialStore } from "../../store.ts";
import { decrypt, encrypt } from "../../token-cipher.ts";

const TOKEN_URL = "https://auth.openai.com/api/accounts/oauth/token";
const DIRECT_SCOPE = "chatgpt.tokens.use.direct";
const REFRESH_WINDOW_MS = 60_000;
const EXCHANGE_TIMEOUT_MS = 10_000;

type GrantStore = Pick<AgentCredentialStore, "getCredential" | "updateCredential">;

export interface ChatGptOAuthGrant {
  version: 1;
  accessToken: string;
  expiresAt: string;
  scopes: string[];
  clientId: string;
  refreshToken: string;
  hostId: string;
  earliestRefreshAt?: string | number;
  refreshStartedAt?: string;
}

function token(value: unknown): value is string {
  return typeof value === "string" && /^[!-~]{1,16384}$/.test(value);
}

export function parseChatGptOAuthGrant(value: unknown): ChatGptOAuthGrant | undefined {
  if (!value || typeof value !== "object") return;
  const row = value as Partial<ChatGptOAuthGrant>;
  const { version, accessToken, expiresAt, scopes, clientId, refreshToken, hostId, earliestRefreshAt, refreshStartedAt } = row;
  if (version !== 1 || !token(accessToken) || !token(refreshToken) || !token(clientId) ||
      clientId === "dynamic_agent_client" || !token(hostId) || typeof expiresAt !== "string" ||
      !Number.isFinite(Date.parse(expiresAt)) || !Array.isArray(scopes) ||
      !scopes.every(scope => typeof scope === "string") || !scopes.includes(DIRECT_SCOPE)) return;
  return { version, accessToken, expiresAt, scopes, clientId, refreshToken, hostId,
    ...(typeof earliestRefreshAt === "string" || typeof earliestRefreshAt === "number" ? { earliestRefreshAt } : {}),
    ...(typeof refreshStartedAt === "string" ? { refreshStartedAt } : {}) };
}

export function encodeChatGptOAuthGrant(grant: ChatGptOAuthGrant, encryptionKey: Buffer): Uint8Array {
  return Buffer.from(encrypt(JSON.stringify(grant), encryptionKey));
}

function readGrant(credential: AgentCredentialRecord | undefined, encryptionKey: Buffer): ChatGptOAuthGrant | undefined {
  if (credential?.agent !== "codex" || credential.method !== "chatgpt_oauth" ||
      credential.disabledReason !== undefined || !credential.encryptedMaterial) return;
  try {
    return parseChatGptOAuthGrant(JSON.parse(decrypt(Buffer.from(credential.encryptedMaterial).toString(), encryptionKey)));
  } catch {
    return undefined;
  }
}

export function createChatGptOAuthAccess(store: GrantStore, fetcher: typeof fetch = fetch) {
  async function renew(credential: AgentCredentialRecord, grant: ChatGptOAuthGrant, encryptionKey: Buffer) {
    const claimed = await store.updateCredential(credential.id, {
      fingerprint: randomUUID(),
      encryptedMaterial: encodeChatGptOAuthGrant({ ...grant, refreshStartedAt: new Date().toISOString() }, encryptionKey),
    }, credential);
    if (!claimed) return;

    const response = await fetcher(TOKEN_URL, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(EXCHANGE_TIMEOUT_MS),
      body: new URLSearchParams({ grant_type: "refresh_token", client_id: grant.clientId,
        refresh_token: grant.refreshToken, resource: "https://api.openai.com/v1" }),
    }).catch(() => undefined);
    if (response?.status === 429) {
      const delay = Number(response.headers.get("retry-after"));
      const retrySeconds = Number.isFinite(delay) && delay > 0 ? delay : 60;
      await store.updateCredential(credential.id, { fingerprint: randomUUID(),
        encryptedMaterial: encodeChatGptOAuthGrant({ ...grant, earliestRefreshAt: Date.now() / 1000 + retrySeconds }, encryptionKey),
      }, claimed);
      return;
    }
    // A lost response may already have rotated the token. Preserve the claim
    // so an old generation is never submitted a second time.
    if (!response?.ok) return;
    const body = await response.json().catch(() => undefined) as {
      access_token?: unknown; refresh_token?: unknown; expires_in?: unknown; scope?: unknown; earliest_refresh_at?: unknown;
    } | undefined;
    if (!token(body?.access_token) || !token(body?.refresh_token) ||
        typeof body?.expires_in !== "number" || !Number.isSafeInteger(body.expires_in) || body.expires_in <= 0) return;
    const current = parseChatGptOAuthGrant({ ...grant, accessToken: body.access_token, refreshToken: body.refresh_token,
      expiresAt: new Date(Date.now() + body.expires_in * 1000).toISOString(),
      scopes: typeof body.scope === "string" ? body.scope.split(/\s+/) : grant.scopes,
      earliestRefreshAt: body.earliest_refresh_at, refreshStartedAt: undefined });
    if (!current) return;
    const saved = await store.updateCredential(credential.id, {
      fingerprint: randomUUID(), encryptedMaterial: encodeChatGptOAuthGrant(current, encryptionKey),
    }, claimed);
    return saved ? current.accessToken : undefined;
  }

  return async (initial: AgentCredentialRecord, encryptionKey: Buffer | undefined): Promise<string | undefined> => {
    if (!encryptionKey) return;
    const until = Date.now() + EXCHANGE_TIMEOUT_MS;
    let credential: AgentCredentialRecord | undefined = initial;
    while (credential && Date.now() < until) {
      const grant = readGrant(credential, encryptionKey);
      if (!grant) return;
      const remaining = Date.parse(grant.expiresAt) - Date.now();
      const allowedRefresh = typeof grant.earliestRefreshAt === "number" ? grant.earliestRefreshAt * 1000
        : Date.parse(grant.earliestRefreshAt ?? "");
      if (allowedRefresh > Date.now()) return remaining > 0 ? grant.accessToken : undefined;
      if (remaining > REFRESH_WINDOW_MS || (remaining > 0 && grant.refreshStartedAt)) return grant.accessToken;
      if (!grant.refreshStartedAt) {
        const refreshed = await renew(credential, grant, encryptionKey);
        if (refreshed) return refreshed;
      } else if (Date.now() - Date.parse(grant.refreshStartedAt) >= EXCHANGE_TIMEOUT_MS) {
        return;
      }
      await sleep(100);
      credential = await store.getCredential(initial.id);
    }
  };
}
